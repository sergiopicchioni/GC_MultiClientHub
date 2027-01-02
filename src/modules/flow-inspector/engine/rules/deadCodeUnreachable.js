export const deadCodeUnreachableRule = {
  id: 'FLOW_UNREACHABLE_CONTAINER',
  category: 'CONTROL_FLOW',
  defaultSeverity: 'WARNING',
  evaluate({ analyzedFlows, profile = 'standard' }) {
    const findings = [];
    const severity = profile === 'strict' ? 'BLOCKER' : 'WARNING';

    for (const { flow, cfg } of analyzedFlows) {
      if (!cfg || !cfg.reachabilityComplete) continue;

      for (const container of cfg.unreachableContainers || []) {
        findings.push({
          ruleId: 'FLOW_UNREACHABLE_CONTAINER',
          category: 'CONTROL_FLOW',
          severity,
          title: `${container.kind} non raggiungibile dallo startup`,
          description: `Il container "${container.name}" (${container.kind}) è definito in "${flow.meta.name}" ma non risulta raggiungibile dal punto di ingresso (${cfg.entryContainerId}).`,
          remediation: 'Verificare se il Task/Menu è codice morto da rimuovere oppure collegarlo tramite Jump/Menu Choice attivo.',
          location: {
            flowId: flow.meta.id,
            flowName: flow.meta.name,
            containerName: container.name,
            nodeId: container.actionIds?.[0] || container.id,
            trackingId: container.trackingId
          }
        });
      }
    }

    return findings;
  }
};
