export const depDeletedResourceRule = {
  id: 'DEP_DELETED_RESOURCE',
  category: 'DEPENDENCIES',
  defaultSeverity: 'BLOCKER',
  evaluate({ mergedGraph }) {
    const findings = [];
    for (const node of mergedGraph?.nodes || []) {
      if (!node.deleted) continue;
      findings.push({
        ruleId: 'DEP_DELETED_RESOURCE',
        category: 'DEPENDENCIES',
        severity: 'BLOCKER',
        title: `Risorsa eliminata referenziata (${node.type})`,
        description: `Il flusso consuma la risorsa "${node.name}" (${node.type}, ID: ${node.id}) a profondità ${node.depth}, che risulta eliminata nell'organizzazione.`,
        remediation: 'Sostituire il riferimento alla risorsa eliminata o rimuovere il ramo dal flusso prima di pubblicare.',
        location: {
          flowId: mergedGraph.rootFlowId,
          flowName: '',
          containerName: node.depth > 1 ? 'Dipendenza ereditata (Sub-Flow)' : 'Dipendenza diretta',
          nodeId: node.key,
          trackingId: null,
          resourceId: node.id,
          resourceType: node.type
        }
      });
    }
    return findings;
  }
};
