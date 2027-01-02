/**
 * Merges official Dependency Tracking API resources with references extracted
 * directly from NormalizedFlow configuration JSON (including deep sub-flows).
 * Highlights unindexed/dynamic references and ensures degradedMode still yields a full dependency map.
 */

import { makeNodeKey, normalizeResourceType } from '../services/dependencyRepository.js';

export function mergeDependencies({
  dependencyGraph,
  rootFlow,
  subFlows = []
}) {
  const nodesMap = new Map(
    (dependencyGraph?.nodes || []).map((n) => [n.key, { ...n }])
  );
  const edges = [...(dependencyGraph?.edges || [])];
  const edgeKeys = new Set(edges.map((e) => `${e.from}->${e.to}:${e.relation}`));
  const apiOnlyKeys = new Set(nodesMap.keys());
  const configUnindexed = [];

  const processFlowRefs = (flow, depth, parentObjectType) => {
    if (!flow) return;
    const parentKey = makeNodeKey(parentObjectType, flow.meta.id);

    for (const ref of flow.referencedResources || []) {
      const normType = normalizeResourceType(ref.type);
      const refKey = makeNodeKey(normType, ref.id);
      const existing = nodesMap.get(refKey);

      if (!existing) {
        const newNode = {
          key: refKey,
          id: String(ref.id),
          name: ref.name || String(ref.id),
          type: normType,
          version: null,
          deleted: false,
          updatedStale: false,
          depth,
          source: 'CONFIG_PARSE'
        };
        nodesMap.set(refKey, newNode);
        if (!dependencyGraph?.degradedMode) {
          configUnindexed.push({ node: newNode, flowId: flow.meta.id, flowName: flow.meta.name });
        }
      } else {
        if (apiOnlyKeys.has(refKey)) {
          existing.source = 'BOTH';
        }
        if (existing.name === existing.id && ref.name) {
          existing.name = ref.name;
        }
      }

      const edgeSig = `${parentKey}->${refKey}:CONSUMES`;
      if (!edgeKeys.has(edgeSig)) {
        edgeKeys.add(edgeSig);
        edges.push({ from: parentKey, to: refKey, relation: 'CONSUMES' });
      }
    }
  };

  const rootObjectType = rootFlow?.meta?.type?.endsWith('FLOW')
    ? rootFlow.meta.type
    : `${rootFlow?.meta?.type || 'INBOUNDCALL'}FLOW`;

  processFlowRefs(rootFlow, 1, rootObjectType);
  for (const sub of subFlows) {
    processFlowRefs(sub.normalizedFlow, (sub.depth || 1) + 1, sub.objectType || 'COMMONMODULEFLOW');
  }

  return {
    mergedGraph: {
      ...dependencyGraph,
      nodes: Array.from(nodesMap.values()),
      edges
    },
    configUnindexed
  };
}
