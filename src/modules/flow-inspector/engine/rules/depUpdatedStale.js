export const depUpdatedStaleRule = {
  id: 'DEP_UPDATED_STALE',
  category: 'DEPENDENCIES',
  defaultSeverity: 'WARNING',
  evaluate({ mergedGraph, rootFlow, subFlows }) {
    const findings = [];
    const flowLookup = new Map([[rootFlow.meta.id, rootFlow.meta.name]]);
    for (const s of subFlows || []) {
      flowLookup.set(s.normalizedFlow.meta.id, s.normalizedFlow.meta.name);
    }

    const reportedFlowIds = new Set();
    for (const fid of mergedGraph?.updatedConsumerFlowIds || []) {
      if (!flowLookup.has(fid)) continue;
      reportedFlowIds.add(fid);
      const fname = flowLookup.get(fid);
      findings.push({
        ruleId: 'DEP_UPDATED_STALE',
        category: 'DEPENDENCIES',
        severity: 'WARNING',
        title: 'Dipendenza aggiornata dopo ultima pubblicazione',
        description: `Il flusso "${fname}" risulta nell'indice updatedresourceconsumers: almeno una risorsa consumata è stata modificata dopo l'ultima pubblicazione.`,
        remediation: 'Verificare la compatibilità delle modifiche (es. schemi Data Action/Data Table o output Common Module) e ripubblicare il flusso.',
        location: {
          flowId: fid,
          flowName: fname,
          containerName: 'Metadata Dipendenze',
          nodeId: null,
          trackingId: null
        }
      });
    }

    for (const node of mergedGraph?.nodes || []) {
      if (!node.updatedStale || node.deleted) continue;
      if (reportedFlowIds.has(node.id)) continue;
      findings.push({
        ruleId: 'DEP_UPDATED_STALE',
        category: 'DEPENDENCIES',
        severity: 'WARNING',
        title: `Risorsa aggiornata da verificare (${node.type})`,
        description: `La dipendenza "${node.name}" (${node.type}) risulta aggiornata rispetto allo stato indicizzato del flusso.`,
        remediation: 'Controllare la risorsa dipendente e validare/ripubblicare il flusso chiamante se necessario.',
        location: {
          flowId: rootFlow.meta.id,
          flowName: rootFlow.meta.name,
          containerName: 'Grafo Dipendenze',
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
