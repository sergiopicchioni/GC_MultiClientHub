/**
 * Dependency Tracking repository and recursive cycle-safe resolver.
 * Supports graceful degradedMode on 403 (missing architect:dependencyTracking:view),
 * Common Module & In-Queue Call Flow recursion (MAX_DEPTH = 5), shared module caching,
 * and on-demand reverse impact lookup (consumingresources).
 */

import { extractStatus } from './genesysGateway.js';

export const DEFAULT_MAX_DEPTH = 5;

const EXPANDABLE_FLOW_TYPES = new Set([
  'COMMONMODULEFLOW',
  'INQUEUECALLFLOW',
  'INBOUNDCALLFLOW'
]);

const OBJECT_TYPE_MAP = {
  INBOUNDCALL: 'INBOUNDCALLFLOW',
  INBOUNDCALLFLOW: 'INBOUNDCALLFLOW',
  COMMONMODULE: 'COMMONMODULEFLOW',
  COMMONMODULEFLOW: 'COMMONMODULEFLOW',
  INQUEUECALL: 'INQUEUECALLFLOW',
  INQUEUECALLFLOW: 'INQUEUECALLFLOW',
  INBOUNDEMAIL: 'INBOUNDEMAILFLOW',
  INBOUNDCHAT: 'INBOUNDCHATFLOW',
  INBOUNDSHORTMESSAGE: 'INBOUNDSHORTMESSAGEFLOW',
  OUTBOUNDCALL: 'OUTBOUNDCALLFLOW',
  WORKFLOW: 'WORKFLOW',
  BOT: 'BOTFLOW',
  BOTFLOW: 'BOTFLOW',
  DIGITALBOT: 'DIGITALBOTFLOW',
  DIGITALBOTFLOW: 'DIGITALBOTFLOW',
  VOICEMAIL: 'VOICEMAILFLOW'
};

export function toDependencyObjectType(flowType) {
  if (!flowType) return 'INBOUNDCALLFLOW';
  const upper = String(flowType).trim().toUpperCase();
  if (OBJECT_TYPE_MAP[upper]) return OBJECT_TYPE_MAP[upper];
  return upper.endsWith('FLOW') ? upper : `${upper}FLOW`;
}

export function normalizeResourceType(type) {
  if (!type) return 'UNKNOWN';
  return String(type).trim().toUpperCase();
}

export function makeNodeKey(type, id) {
  return `${normalizeResourceType(type)}:${String(id || '')}`;
}

export function createDependencyRepository(gateway, flowRepository = null) {
  async function fetchConsumedResources({ id, version, objectType, client, signal, skipCache = false }) {
    const res = await gateway.getAllPages('/api/v2/architect/dependencytracking/consumedresources', {
      query: {
        id,
        version: version || '1',
        objectType: toDependencyObjectType(objectType)
      },
      pageSize: 100,
      maxPages: 25,
      signal,
      skipCache,
      client
    });
    return res.entities || [];
  }

  /**
   * Targeted lookup for flows that reference deleted or updated resources.
   * Uses objectType filtering to avoid scanning non-flow objects across huge orgs.
   */
  async function fetchConsumerAuditFlags({ flowIds = [], client, signal, skipCache = false } = {}) {
    const targetIds = new Set(flowIds.filter(Boolean));
    const deletedConsumers = new Set();
    const updatedConsumers = new Set();
    let accessDenied = false;

    const objectTypes = ['INBOUNDCALLFLOW', 'COMMONMODULEFLOW', 'INQUEUECALLFLOW'];

    const scanEndpoint = async (endpoint, targetSet) => {
      try {
        const res = await gateway.getAllPages(endpoint, {
          query: { objectType: objectTypes },
          pageSize: 100,
          maxPages: 10,
          signal,
          skipCache,
          client
        });
        for (const item of res.entities || []) {
          if (item?.id && (targetIds.size === 0 || targetIds.has(item.id))) {
            targetSet.add(item.id);
          }
        }
      } catch (err) {
        if (err && err.name === 'AbortError') throw err;
        const status = extractStatus(err);
        if (status === 403 || status === 401) {
          accessDenied = true;
        }
      }
    };

    await Promise.all([
      scanEndpoint('/api/v2/architect/dependencytracking/deletedresourceconsumers', deletedConsumers),
      scanEndpoint('/api/v2/architect/dependencytracking/updatedresourceconsumers', updatedConsumers)
    ]);

    return { accessDenied, deletedConsumers, updatedConsumers };
  }

  /**
   * On-demand reverse impact lookup ("Usato anche da...") for a single dependency node.
   */
  async function getConsumingResources({ id, objectType, version, client, signal } = {}) {
    if (!id || !objectType) return [];
    const res = await gateway.getAllPages('/api/v2/architect/dependencytracking/consumingresources', {
      query: {
        id,
        objectType: normalizeResourceType(objectType),
        ...(version ? { version } : {})
      },
      pageSize: 100,
      maxPages: 10,
      signal,
      client
    });
    return res.entities || [];
  }

  /**
   * Recursively resolves the dependency tree of a root flow.
   * Prevents infinite loops with activePath DFS stack and caps depth at MAX_DEPTH.
   */
  async function resolveDependencyGraph({
    rootFlowMeta,
    rootVersion,
    includeCommonModules = true,
    includeQueueFlows = true,
    maxDepth = DEFAULT_MAX_DEPTH,
    client,
    signal,
    skipCache = false,
    onProgress = null
  }) {
    const rootType = toDependencyObjectType(rootFlowMeta?.type || 'INBOUNDCALL');
    const rootKey = makeNodeKey(rootType, rootFlowMeta.id);

    const nodesMap = new Map();
    const edgesMap = new Map();
    const cycles = [];
    const expandedSubFlows = new Map(); // flowId -> { meta, configuration, resolvedCommitVersion, objectType, depth }
    const visitedFlowCache = new Set(); // flowKey already expanded

    let degradedMode = false;
    let maxDepthReached = false;

    const upsertNode = ({ id, name, type, version, deleted = false, updatedStale = false, depth = 1, source = 'API' }) => {
      const normType = normalizeResourceType(type);
      const key = makeNodeKey(normType, id);
      const existing = nodesMap.get(key);
      if (!existing) {
        nodesMap.set(key, {
          key,
          id: String(id || ''),
          name: name || id || '(Senza nome)',
          type: normType,
          version: version ? String(version) : null,
          deleted: Boolean(deleted),
          updatedStale: Boolean(updatedStale),
          depth,
          source
        });
      } else {
        existing.deleted = existing.deleted || Boolean(deleted);
        existing.updatedStale = existing.updatedStale || Boolean(updatedStale);
        existing.depth = Math.min(existing.depth, depth);
        if (existing.name === existing.id && name) existing.name = name;
        if (!existing.version && version) existing.version = String(version);
      }
      return key;
    };

    const addEdge = (fromKey, toKey, relation = 'CONSUMES') => {
      const edgeId = `${fromKey}->${toKey}:${relation}`;
      if (!edgesMap.has(edgeId)) {
        edgesMap.set(edgeId, { from: fromKey, to: toKey, relation });
      }
    };

    // Root node at depth 0
    nodesMap.set(rootKey, {
      key: rootKey,
      id: rootFlowMeta.id,
      name: rootFlowMeta.name || rootFlowMeta.id,
      type: rootType,
      version: rootVersion ? String(rootVersion) : null,
      deleted: Boolean(rootFlowMeta.deleted),
      updatedStale: false,
      depth: 0,
      source: 'API'
    });

    async function walkFlow({ flowId, flowName, objectType, version, depth, activePath }) {
      if (signal && signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }

      const currentKey = makeNodeKey(objectType, flowId);
      if (visitedFlowCache.has(currentKey)) return;
      visitedFlowCache.add(currentKey);

      if (onProgress) {
        onProgress({ phase: `Dipendenze: ${flowName || flowId}`, completed: visitedFlowCache.size, total: visitedFlowCache.size + 1 });
      }

      let resources = [];
      try {
        resources = await fetchConsumedResources({
          id: flowId,
          version,
          objectType,
          client,
          signal,
          skipCache
        });
      } catch (err) {
        if (err && err.name === 'AbortError') throw err;
        const status = extractStatus(err);
        if (status === 403 || status === 401) {
          degradedMode = true;
          return;
        }
        throw err;
      }

      // Optionally load child flow configuration for deep static analysis
      if (depth > 0 && includeCommonModules && flowRepository && !expandedSubFlows.has(flowId)) {
        try {
          const versionMode = version ? 'EXPLICIT_OR_LATEST' : 'LATEST';
          const childMeta = await flowRepository.getFlow(flowId, { client, signal, skipCache });
          const targetVersionId =
            childMeta?.publishedVersion?.commitVersion === version
              ? childMeta.publishedVersion.id
              : childMeta?.checkedInVersion?.commitVersion === version
                ? childMeta.checkedInVersion.id
                : null;
          const cfgResult = await flowRepository.getFlowConfiguration(flowId, {
            flowMeta: childMeta,
            versionId: targetVersionId,
            versionMode: versionMode === 'LATEST' ? 'LATEST' : 'PUBLISHED',
            client,
            signal,
            skipCache
          });
          expandedSubFlows.set(flowId, {
            flowMeta: cfgResult.flowMeta || childMeta,
            configuration: cfgResult.configuration,
            resolvedCommitVersion: cfgResult.resolvedCommitVersion || version,
            objectType,
            depth
          });
        } catch (err) {
          if (err && err.name === 'AbortError') throw err;
          // Non-fatal: deleted/unreadable child flow still stays in graph
        }
      }

      const childExpandTasks = [];
      for (const res of resources) {
        if (!res) continue;
        const resType = normalizeResourceType(res.type || res.objectType);
        const resId = res.id || res.name;
        if (!resId) continue;

        const childKey = upsertNode({
          id: resId,
          name: res.name || resId,
          type: resType,
          version: res.version,
          deleted: Boolean(res.deleted),
          updatedStale: Boolean(res.updated),
          depth: depth + 1,
          source: 'API'
        });
        addEdge(currentKey, childKey, 'CONSUMES');

        const isExpandable = EXPANDABLE_FLOW_TYPES.has(resType);
        const shouldExpand =
          isExpandable &&
          !res.deleted &&
          (resType === 'COMMONMODULEFLOW' ? includeCommonModules : resType === 'INQUEUECALLFLOW' ? includeQueueFlows : false);

        if (shouldExpand) {
          if (activePath.includes(childKey)) {
            const cycleStart = activePath.indexOf(childKey);
            cycles.push([...activePath.slice(cycleStart), childKey]);
            continue;
          }
          if (depth + 1 >= maxDepth) {
            maxDepthReached = true;
            continue;
          }
          childExpandTasks.push({
            flowId: resId,
            flowName: res.name || resId,
            objectType: resType,
            version: res.version || '1',
            depth: depth + 1,
            activePath: [...activePath, childKey]
          });
        }
      }

      if (childExpandTasks.length > 0) {
        await Promise.all(childExpandTasks.map((t) => walkFlow(t)));
      }
    }

    await walkFlow({
      flowId: rootFlowMeta.id,
      flowName: rootFlowMeta.name,
      objectType: rootType,
      version: rootVersion || '1',
      depth: 0,
      activePath: [rootKey]
    });

    // Resolve queue -> queueFlow (In-Queue Call Flow) if enabled
    if (includeQueueFlows && flowRepository) {
      const queueNodes = Array.from(nodesMap.values()).filter(
        (n) => n.type === 'QUEUE' && !n.deleted && n.id
      );
      if (queueNodes.length > 0) {
        const { queuesById } = await flowRepository.getQueueDetails(
          queueNodes.map((q) => q.id),
          { client, signal }
        );
        for (const qNode of queueNodes) {
          const qObj = queuesById[qNode.id];
          const inQueueFlow = qObj?.queueFlow;
          if (inQueueFlow?.id) {
            const iqKey = upsertNode({
              id: inQueueFlow.id,
              name: inQueueFlow.name || inQueueFlow.id,
              type: 'INQUEUECALLFLOW',
              version: null,
              deleted: false,
              updatedStale: false,
              depth: qNode.depth + 1,
              source: 'API'
            });
            addEdge(qNode.key, iqKey, 'USES_INQUEUE_FLOW');

            if (!degradedMode && qNode.depth + 1 < maxDepth && !visitedFlowCache.has(iqKey)) {
              try {
                const iqMeta = await flowRepository.getFlow(inQueueFlow.id, { client, signal, skipCache });
                const iqVer = iqMeta?.publishedVersion?.commitVersion || iqMeta?.checkedInVersion?.commitVersion || '1';
                await walkFlow({
                  flowId: inQueueFlow.id,
                  flowName: iqMeta?.name || inQueueFlow.name,
                  objectType: 'INQUEUECALLFLOW',
                  version: iqVer,
                  depth: qNode.depth + 1,
                  activePath: [rootKey, qNode.key, iqKey]
                });
              } catch (err) {
                if (err && err.name === 'AbortError') throw err;
              }
            }
          }
        }
      }
    }

    // Check deleted/updated consumer index if dependency tracking API is available
    let consumerAudit = { accessDenied: degradedMode, deletedConsumers: new Set(), updatedConsumers: new Set() };
    if (!degradedMode) {
      const flowIdsInTree = [rootFlowMeta.id, ...Array.from(expandedSubFlows.keys())];
      consumerAudit = await fetchConsumerAuditFlags({
        flowIds: flowIdsInTree,
        client,
        signal,
        skipCache
      });
      if (consumerAudit.accessDenied) {
        // Keep degradedMode false if consumedresources worked, only note partial audit if needed
      } else {
        for (const node of nodesMap.values()) {
          if (consumerAudit.updatedConsumers.has(node.id)) {
            node.updatedStale = true;
          }
        }
      }
    }

    return {
      dependencyGraph: {
        rootFlowId: rootFlowMeta.id,
        degradedMode,
        maxDepthReached,
        nodes: Array.from(nodesMap.values()),
        edges: Array.from(edgesMap.values()),
        cycles,
        updatedConsumerFlowIds: Array.from(consumerAudit.updatedConsumers),
        deletedConsumerFlowIds: Array.from(consumerAudit.deletedConsumers)
      },
      expandedSubFlows
    };
  }

  return {
    fetchConsumedResources,
    fetchConsumerAuditFlags,
    getConsumingResources,
    resolveDependencyGraph
  };
}
