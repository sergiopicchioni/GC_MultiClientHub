export const dynamicLookupUntrackedRule = {
  id: 'DYNAMIC_LOOKUP_UNTRACKED',
  category: 'DEPENDENCIES',
  defaultSeverity: 'WARNING',
  evaluate({ analyzedFlows }) {
    const findings = [];

    for (const { flow } of analyzedFlows) {
      const containerNames = new Map((flow.containers || []).map((c) => [c.id, c.name]));
      const nodeNames = new Map((flow.nodes || []).map((n) => [n.id, n]));

      for (const lookup of flow.dynamicLookups || []) {
        const node = nodeNames.get(lookup.nodeId);
        if (node?.isDisabled) continue;
        findings.push({
          ruleId: 'DYNAMIC_LOOKUP_UNTRACKED',
          category: 'DEPENDENCIES',
          severity: 'WARNING',
          title: `Lookup dinamico non tracciato (${lookup.fn})`,
          description: `Il nodo "${node?.name || lookup.nodeId}" usa ${lookup.fn}(${lookup.arg}). I lookup dinamici a runtime non compaiono nel Dependency Tracking ufficiale Genesys Cloud.`,
          remediation: 'Verificare manualmente che l\'oggetto cercato per nome esista con naming identico in tutti gli ambienti (DEV/UAT/PROD).',
          location: {
            flowId: flow.meta.id,
            flowName: flow.meta.name,
            containerName: containerNames.get(lookup.containerId) || lookup.containerId,
            nodeId: lookup.nodeId,
            trackingId: node?.trackingId || null
          }
        });
      }
    }

    return findings;
  }
};
