import { escapeHtml } from '../utils/dom.js';
import { hasUnpublishedChanges, normalizeVersionLabel } from '../../services/flowRepository.js';

export function renderFlowCatalogPanel(state) {
  const flows = state.flows || [];
  const ivrsByFlowId = state.ivrsByFlowId || {};
  const divisions = Array.from(
    new Set(flows.map((f) => f.division?.name || 'Home'))
  ).sort((a, b) => a.localeCompare(b));

  const q = (state.searchQuery || '').trim().toLowerCase();
  const filtered = flows.filter((f) => {
    const divName = f.division?.name || 'Home';
    if (state.filters.divisionId !== 'ALL' && divName !== state.filters.divisionId) return false;
    const hasPub = Boolean(f.publishedVersion);
    const draftAhead = hasUnpublishedChanges(f);
    if (state.filters.publishState === 'PUBLISHED' && (!hasPub || draftAhead)) return false;
    if (state.filters.publishState === 'DRAFT' && !draftAhead) return false;
    const isLocked = Boolean(f.lockedUser || f.lockedBy);
    if (state.filters.lockState === 'LOCKED' && !isLocked) return false;
    if (state.filters.lockState === 'UNLOCKED' && isLocked) return false;

    if (!q) return true;
    const dnisList = ivrsByFlowId[f.id]?.dnis || [];
    return (
      (f.name || '').toLowerCase().includes(q) ||
      divName.toLowerCase().includes(q) ||
      (f.id || '').toLowerCase().includes(q) ||
      dnisList.some((d) => d.toLowerCase().includes(q))
    );
  });

  const divisionOptions = [
    '<option value="ALL">Tutte le divisioni</option>',
    ...divisions.map((d) => `<option value="${escapeHtml(d)}"${state.filters.divisionId === d ? ' selected' : ''}>${escapeHtml(d)}</option>`)
  ].join('');

  let listHtml = '';
  if (!state.activeClient) {
    listHtml = '<div class="fi-empty-box">Seleziona e connetti un cliente nella barra superiore per caricare gli Inbound Call Flow.</div>';
  } else if (state.loadingFlows) {
    listHtml = '<div class="fi-empty-box">Caricamento catalogo Inbound Call Flow...</div>';
  } else if (state.flowsError) {
    listHtml = `<div class="fi-alert fi-alert-danger">${escapeHtml(state.flowsError)}</div>`;
  } else if (flows.length === 0) {
    listHtml = '<div class="fi-empty-box">Premi <strong>Carica / Aggiorna Flussi</strong> per recuperare gli Inbound Call Flow dell\'org.</div>';
  } else if (filtered.length === 0) {
    listHtml = '<div class="fi-empty-box">Nessun flusso corrisponde ai filtri attuali.</div>';
  } else {
    listHtml = filtered.map((f) => {
      const selected = state.selectedFlowId === f.id;
      const divName = f.division?.name || 'Home';
      const verLabel = normalizeVersionLabel(f);
      const isLocked = Boolean(f.lockedUser || f.lockedBy);
      const draftAhead = hasUnpublishedChanges(f);
      const dnisCount = ivrsByFlowId[f.id]?.dnis?.length || 0;

      return `
        <button type="button" class="fi-flow-card${selected ? ' is-selected' : ''}" data-action="select-flow" data-flow-id="${escapeHtml(f.id)}">
          <div class="fi-flow-card-top">
            <span class="fi-flow-name" title="${escapeHtml(f.name)}">${escapeHtml(f.name)}</span>
            ${isLocked ? `<span class="fi-lock-badge" title="Bloccato da ${escapeHtml(f.lockedUser?.name || f.lockedBy || 'utente')}">🔒</span>` : ''}
          </div>
          <div class="fi-flow-card-meta">
            <span class="fi-badge fi-badge-neutral">${escapeHtml(divName)}</span>
            <span class="fi-badge ${f.publishedVersion ? 'fi-badge-blue' : 'fi-badge-warn'}">${escapeHtml(verLabel)}</span>
            ${draftAhead && f.publishedVersion ? '<span class="fi-badge fi-badge-warn">Bozza</span>' : ''}
            ${dnisCount > 0 ? `<span class="fi-badge fi-badge-teal">${dnisCount} DNIS</span>` : ''}
          </div>
        </button>
      `;
    }).join('');
  }

  return `
    <aside class="fi-sidebar">
      <div class="fi-sidebar-header">
        <div>
          <h3 class="fi-sidebar-title">Inbound Call Flow</h3>
          <span class="fi-muted-xs">${filtered.length} / ${flows.length} flussi</span>
        </div>
        <button type="button" class="gc-btn gc-btn-secondary btn-sm" data-action="refresh-flows" ${!state.activeClient || state.loadingFlows ? 'disabled' : ''}>
          ${state.loadingFlows ? 'Carico...' : 'Aggiorna'}
        </button>
      </div>

      <div class="fi-sidebar-controls">
        <input type="search" class="form-input" data-field="searchQuery" value="${escapeHtml(state.searchQuery)}" placeholder="Cerca nome, divisione, DNIS, ID..." />

        <div class="fi-filter-row">
          <select class="form-select" data-filter="divisionId" aria-label="Filtra per divisione">
            ${divisionOptions}
          </select>
          <select class="form-select" data-filter="publishState" aria-label="Filtra per stato pubblicazione">
            <option value="ALL"${state.filters.publishState === 'ALL' ? ' selected' : ''}>Tutti gli stati</option>
            <option value="PUBLISHED"${state.filters.publishState === 'PUBLISHED' ? ' selected' : ''}>Solo pubblicati allineati</option>
            <option value="DRAFT"${state.filters.publishState === 'DRAFT' ? ' selected' : ''}>Con bozza / non pubb.</option>
          </select>
        </div>

        <div class="fi-filter-row">
          <select class="form-select" data-filter="lockState" aria-label="Filtra per lock">
            <option value="ALL"${state.filters.lockState === 'ALL' ? ' selected' : ''}>Lock: Tutti</option>
            <option value="LOCKED"${state.filters.lockState === 'LOCKED' ? ' selected' : ''}>Solo bloccati (locked)</option>
            <option value="UNLOCKED"${state.filters.lockState === 'UNLOCKED' ? ' selected' : ''}>Solo sbloccati</option>
          </select>
          <select class="form-select" data-option="versionMode" title="Scegli quale configurazione scaricare e allineare con il dependency tracking">
            <option value="LATEST"${state.options.versionMode === 'LATEST' ? ' selected' : ''}>Analizza: Ultima (Latest)</option>
            <option value="PUBLISHED"${state.options.versionMode === 'PUBLISHED' ? ' selected' : ''}>Analizza: Pubblicata (Live)</option>
          </select>
        </div>

        <label class="fi-toggle-line">
          <input type="checkbox" data-option-check="includeCommonModules"${state.options.includeCommonModules ? ' checked' : ''} />
          <span>Analisi profonda Common Module</span>
        </label>
        <label class="fi-toggle-line">
          <input type="checkbox" data-option-check="includeQueueFlows"${state.options.includeQueueFlows ? ' checked' : ''} />
          <span>Risolvi In-Queue Flow delle Code</span>
        </label>
        <label class="fi-toggle-line">
          <input type="checkbox" data-option-check="checkPromptAudio"${state.options.checkPromptAudio ? ' checked' : ''} />
          <span>Verifica audio/TTS User Prompt</span>
        </label>
      </div>

      <div class="fi-flow-list">
        ${listHtml}
      </div>
    </aside>
  `;
}
