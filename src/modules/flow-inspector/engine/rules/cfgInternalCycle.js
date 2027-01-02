export const cfgInternalCycleRule = {
  id: 'CFG_INTERNAL_CYCLE',
  category: 'CONTROL_FLOW',
  defaultSeverity: 'WARNING',
  evaluate({ analyzedFlows }) {
    const findings = [];

    for (const { flow, cfg } of analyzedFlows) {
      for (const cycle of cfg?.internalCycles || []) {
        const chain = cycle.map((c) => c.name).join(' -> ');
        findings.push({
          ruleId: 'CFG_INTERNAL_CYCLE',
          category: 'CONTROL_FLOW',
          severity: 'WARNING',
          title: 'Ciclo nel Control Flow Graph tra Task/Menu/State',
          description: `Rilevato percorso ciclico interno in "${flow.meta.name}": ${chain}.`,
          remediation: 'Verificare che esista un contatore di retry o una condizione di uscita garantita per evitare loop infiniti in chiamata.',
          location: {
            flowId: flow.meta.id,
            flowName: flow.meta.name,
            containerName: cycle[0]?.name || 'CFG',
            nodeId: cycle[0]?.id || null,
            trackingId: null
          }
        });
      }
    }

    return findings;
  }
};
