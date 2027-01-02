const BUILTIN_SCOPES = new Set(['Call', 'System', 'Session', 'Message', 'Email', 'Chat']);
const BUILTIN_ERROR_VAR_RE = /\.(errorType|errorMessage|errorCode|errorStatus)$/i;

export const variableIntegrityRule = {
  id: 'VAR_UNUSED_OR_READ_ONLY',
  category: 'VARIABLES',
  defaultSeverity: 'WARNING',
  evaluate({ analyzedFlows }) {
    const findings = [];

    for (const { flow } of analyzedFlows) {
      for (const v of flow.variables || []) {
        if (!v || !v.name) continue;
        if (BUILTIN_SCOPES.has(v.scope)) continue;
        if (BUILTIN_ERROR_VAR_RE.test(v.name)) continue;

        if (v.reads > 0 && v.writes === 0 && !v.isInput) {
          findings.push({
            ruleId: 'VAR_UNUSED_OR_READ_ONLY',
            category: 'VARIABLES',
            severity: 'WARNING',
            title: `Variabile letta senza assegnazione (${v.name})`,
            description: `La variabile "${v.name}" è letta ${v.reads} volte in "${flow.meta.name}" ma non risulta mai scritta (UpdateData / Output binding / Input modulo). Rischio runtime NOT_SET.`,
            remediation: `Inizializzare "${v.name}" o verificare che venga valorizzata con IsSet() / IsNotSetOrEmpty() prima dell'uso.`,
            location: {
              flowId: flow.meta.id,
              flowName: flow.meta.name,
              containerName: 'Variabili',
              nodeId: null,
              trackingId: null
            }
          });
        } else if (v.writes > 0 && v.reads === 0 && !v.isOutput && !v.hasInitialValue) {
          findings.push({
            ruleId: 'VAR_UNUSED_OR_READ_ONLY',
            category: 'VARIABLES',
            severity: 'WARNING',
            title: `Variabile scritta ma mai utilizzata (${v.name})`,
            description: `La variabile "${v.name}" riceve ${v.writes} assegnazioni in "${flow.meta.name}" ma non viene mai letta in espressioni, decisioni o prompt.`,
            remediation: 'Verificare se è un refuso di refactoring o una dimenticanza in una condizione/Data Action.',
            location: {
              flowId: flow.meta.id,
              flowName: flow.meta.name,
              containerName: 'Variabili',
              nodeId: null,
              trackingId: null
            }
          });
        }
      }
    }

    return findings;
  }
};
