const ERROR_CHECK_TYPES = new Set([
  'CallDataAction',
  'DataTableLookup',
  'CallCommonModule',
  'TransferToAcd',
  'TransferToNumber',
  'TransferToUser'
]);

const CRITICAL_BRANCHES_BY_TYPE = {
  CallDataAction: new Set(['failure', 'timeout']),
  DataTableLookup: new Set(['failure']),
  CallCommonModule: new Set(['failure', 'timeout', 'error']),
  TransferToAcd: new Set(['failure']),
  TransferToNumber: new Set(['failure']),
  TransferToUser: new Set(['failure'])
};

export const actionMissingErrorPathRule = {
  id: 'ACTION_MISSING_ERROR_PATH',
  category: 'ERROR_HANDLING',
  defaultSeverity: 'BLOCKER',
  evaluate({ analyzedFlows, profile = 'standard' }) {
    const findings = [];

    for (const { flow, cfg } of analyzedFlows) {
      const containerNames = new Map((flow.containers || []).map((c) => [c.id, c.name]));
      const isInQueueFlow = String(flow.meta?.type || '').toUpperCase().includes('INQUEUE');
      const hasGlobalHandler = Boolean(flow.eventHandling);

      for (const node of flow.nodes || []) {
        if (node.isDisabled) continue;
        if (cfg && cfg.reachabilityComplete && !cfg.reachableNodeIds.has(node.id)) continue;
        if (!ERROR_CHECK_TYPES.has(node.actionType)) continue;

        const targetBranches = CRITICAL_BRANCHES_BY_TYPE[node.actionType] || new Set(['failure']);
        const allOutputs = node.outputs || [];
        const matchingOutputs = allOutputs.filter((o) => targetBranches.has(o.branch));

        if (node.actionType === 'CallCommonModule' && matchingOutputs.length === 0) {
          // Common Modules expose custom End Task outputs rather than built-in failure/timeout
          continue;
        }

        // In Architect, if ALL outputs of a DataAction/DataTableLookup are empty AND nextAction is wired,
        // the flow intentionally continues via nextAction for all outcomes (pass-through pattern).
        const allOutputsEmpty = allOutputs.length > 0 && allOutputs.every((o) => o.isEmpty && !o.isDisabled);
        if (
          (node.actionType === 'CallDataAction' || node.actionType === 'DataTableLookup') &&
          allOutputsEmpty &&
          node.fallThroughNodeId &&
          profile !== 'strict'
        ) {
          continue;
        }

        const missingOrDisabled = matchingOutputs.filter((o) => {
          if (!(o.isEmpty || o.isDisabled)) return false;
          // In Architect, TransferToAcd with an explicit nextAction falls through cleanly to the next action on failure
          if (node.actionType === 'TransferToAcd' && !o.isDisabled && node.fallThroughNodeId) return false;
          return true;
        });
        if (missingOrDisabled.length > 0) {
          const branchList = missingOrDisabled
            .map((o) => `${o.label || o.branch}${o.isDisabled ? ' (disabilitato)' : ' (vuoto)'}`)
            .join(', ');

          const anyDisabled = missingOrDisabled.some((o) => o.isDisabled);
          let severity = 'BLOCKER';
          if (!anyDisabled && profile !== 'strict') {
            if (node.actionType === 'TransferToAcd' || node.actionType === 'TransferToNumber' || node.actionType === 'TransferToUser') {
              severity = hasGlobalHandler ? 'INFO' : 'WARNING';
            } else if (isInQueueFlow) {
              severity = 'WARNING';
            }
          }

          findings.push({
            ruleId: 'ACTION_MISSING_ERROR_PATH',
            category: 'ERROR_HANDLING',
            severity,
            title: `Gestione errore/timeout mancante su ${node.actionType}`,
            description: `Il nodo "${node.name}" presenta rami critici non gestiti: ${branchList}. In Architect un ramo vuoto prosegue in fall-through con possibili variabili NOT_SET${hasGlobalHandler ? ' (presente comunque Event Handling globale)' : ''}.`,
            remediation: `Configurare esplicitamente azioni di logging, fallback o instradamento di emergenza sui rami ${branchList}.`,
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
