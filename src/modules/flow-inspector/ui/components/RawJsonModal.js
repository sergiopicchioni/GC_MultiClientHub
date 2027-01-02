import { escapeHtml } from '../utils/dom.js';

export function renderRawJsonModal(state) {
  if (!state.rawModalOpen || !state.auditResult) return '';

  const audit = state.auditResult;
  const targetFlowId = state.rawModalTargetFlowId || audit.rootFlow.meta.id;
  const flowObj = targetFlowId === audit.rootFlow.meta.id
    ? audit.rootFlow
    : (audit.subFlows || []).find((s) => s.normalizedFlow.meta.id === targetFlowId)?.normalizedFlow || audit.rootFlow;

  let payload = flowObj.rawConfig || {};
  let subtitle = `Configurazione completa — ${flowObj.meta.name}`;

  if (state.selectedStructureNodeId && targetFlowId === (state.selectedStructureFlowId || audit.rootFlow.meta.id)) {
    const node = (flowObj.nodes || []).find((n) => n.id === state.selectedStructureNodeId);
    if (node?.raw && state.rawModalNodeOnly) {
      payload = node.raw;
      subtitle = `Nodo "${node.name}" (${node.actionType})`;
    }
  }

  const pretty = JSON.stringify(payload, null, 2) || '{}';
  const query = (state.rawModalSearch || '').trim().toLowerCase();
  let displayText = pretty;
  let matchInfo = '';

  if (query) {
    const lines = pretty.split('\n');
    const matched = lines.filter((l) => l.toLowerCase().includes(query));
    matchInfo = `${matched.length} righe corrispondenti`;
    displayText = matched.length > 0 ? matched.join('\n') : '(Nessuna riga corrispondente alla ricerca)';
  }

  return `
    <div class="fi-modal-backdrop" data-action="close-raw-backdrop" role="dialog" aria-modal="true" aria-label="JSON Raw Configuration">
      <div class="fi-modal-dialog">
        <div class="fi-modal-head">
          <div>
            <h3>JSON Raw Configuration</h3>
            <div class="fi-muted-xs">${escapeHtml(subtitle)}</div>
          </div>
          <button type="button" class="gc-btn gc-btn-secondary btn-sm" data-action="close-raw-modal">Chiudi</button>
        </div>
        <div class="fi-modal-search">
          <input type="search" class="form-input" data-field="rawModalSearch" value="${escapeHtml(state.rawModalSearch)}" placeholder="Filtra righe JSON (es. CallDataAction, Prompt, Queue)..." />
          ${matchInfo ? `<span class="fi-muted-xs">${escapeHtml(matchInfo)}</span>` : ''}
        </div>
        <div class="fi-modal-body">
          <pre class="json-pre">${escapeHtml(displayText)}</pre>
        </div>
      </div>
    </div>
  `;
}
