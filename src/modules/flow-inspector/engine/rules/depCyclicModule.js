export const depCyclicModuleRule = {
  id: 'DEP_CYCLIC_MODULE',
  category: 'DEPENDENCIES',
  defaultSeverity: 'BLOCKER',
  evaluate({ mergedGraph, rootFlow }) {
    const findings = [];
    const nodesByKey = new Map((mergedGraph?.nodes || []).map((n) => [n.key, n]));

    for (const cycle of mergedGraph?.cycles || []) {
      const chainText = cycle
        .map((key) => nodesByKey.get(key)?.name || key)
        .join(' -> ');

      findings.push({
        ruleId: 'DEP_CYCLIC_MODULE',
        category: 'DEPENDENCIES',
        severity: 'BLOCKER',
        title: 'Dipendenza circolare tra moduli / sub-flow',
        description: `Rilevato ciclo ricorsivo nella catena delle dipendenze: ${chainText}.`,
        remediation: 'Interrompere la ricorsione circolare tra Common Module / sub-flow estraendo la logica condivisa in un modulo foglia.',
        location: {
          flowId: rootFlow.meta.id,
          flowName: rootFlow.meta.name,
          containerName: 'Grafo Dipendenze',
          nodeId: cycle[0] || null,
          trackingId: null
        }
      });
    }
    return findings;
  }
};
