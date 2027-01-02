const GUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

export const hardcodedIdsRule = {
  id: 'HARDCODED_GUID_IN_EXPR',
  category: 'GOVERNANCE',
  defaultSeverity: 'WARNING',
  evaluate({ analyzedFlows }) {
    const findings = [];

    for (const { flow } of analyzedFlows) {
      const containerNames = new Map((flow.containers || []).map((c) => [c.id, c.name]));

      for (const node of flow.nodes || []) {
        if (node.isDisabled) continue;
        const matchedGuids = new Set();

        for (const expr of node.expressions || []) {
          if (!expr?.raw) continue;
          const matches = expr.raw.match(GUID_RE);
          if (matches) {
            matches.forEach((m) => matchedGuids.add(m.toLowerCase()));
          }
        }

        if (matchedGuids.size > 0) {
          const sample = Array.from(matchedGuids).slice(0, 3).join(', ');
          findings.push({
            ruleId: 'HARDCODED_GUID_IN_EXPR',
            category: 'GOVERNANCE',
            severity: 'WARNING',
            title: 'GUID letterale hardcoded in espressione',
            description: `Il nodo "${node.name}" contiene UUID/GUID letterali nelle espressioni (${sample}). Gli ID cambiano tra DEV, UAT e PROD.`,
            remediation: 'Sostituire i GUID hardcoded con lookup da Data Table, parametri configurabili o riferimenti nativi di Architect.',
            location: {
              flowId: flow.meta.id,
              flowName: flow.meta.name,
              containerName: containerNames.get(node.containerId) || node.containerId,
              nodeId: node.id,
              trackingId: node.trackingId
            }
          });
        }
      }
    }

    return findings;
  }
};
