import { escapeHtml } from '../utils/dom.js';

export function renderDependencyTableView(state) {
  const audit = state.auditResult;
  if (!audit) return '';

  const deps = (audit.dependencyGraph?.nodes || []).filter((n) => n.depth > 0);
  const f = state.dependencyFilters;
  const types = Array.from(new Set(deps.map((d) => d.type))).sort();

  const filtered = deps.filter((d) => {
    if (f.type !== 'ALL' && d.type !== f.type) return false;
    if (f.depth === 'DIRECT' && d.depth !== 1) return false;
    if (f.depth === 'INHERITED' && d.depth <= 1) return false;
    if (f.status === 'DELETED' && !d.deleted) return false;
    if (f.status === 'UPDATED' && !d.updatedStale) return false;
    if (f.status === 'OK' && (d.deleted || d.updatedStale)) return false;
    return true;
  });

  const rowsHtml = filtered.length === 0
    ? '<tr><td colspan="7" class="empty-cell">Nessuna dipendenza trovata con questi filtri.</td></tr>'
    : filtered.map((d) => {
        const statusBadge = d.deleted
          ? '<span class="fi-sev-pill fi-sev-blocker">ELIMINATA</span>'
          : d.updatedStale
            ? '<span class="fi-sev-pill fi-sev-warn">AGGIORNATA</span>'
            : '<span class="fi-sev-pill fi-sev-pass">OK</span>';
        return `
          <tr>
            <td><span class="fi-badge fi-badge-neutral">${escapeHtml(d.type)}</span></td>
            <td><strong>${escapeHtml(d.name)}</strong></td>
            <td class="mono">${escapeHtml(d.id)}</td>
            <td>${d.depth === 1 ? 'Diretta (1)' : `Ereditata (${d.depth})`}</td>
            <td><code>${escapeHtml(d.source)}</code></td>
            <td>${statusBadge}</td>
            <td style="text-align:right; white-space:nowrap;">
              <button type="button" class="gc-btn gc-btn-secondary btn-sm" data-action="select-dep-and-graph" data-node-key="${escapeHtml(d.key)}">Dettagli</button>
              <button type="button" class="gc-btn gc-btn-secondary btn-sm" data-action="open-audit" data-guid="${escapeHtml(d.id)}">Audit ↗</button>
            </td>
          </tr>
        `;
      }).join('');

  return `
    <div>
      <div class="fi-toolbar-filters">
        <select class="form-select" data-dep-filter="type">
          <option value="ALL"${f.type === 'ALL' ? ' selected' : ''}>Tipo: Tutti</option>
          ${types.map((t) => `<option value="${escapeHtml(t)}"${f.type === t ? ' selected' : ''}>${escapeHtml(t)}</option>`).join('')}
        </select>
        <select class="form-select" data-dep-filter="depth">
          <option value="ALL"${f.depth === 'ALL' ? ' selected' : ''}>Profondità: Tutte</option>
          <option value="DIRECT"${f.depth === 'DIRECT' ? ' selected' : ''}>Solo Dirette (1)</option>
          <option value="INHERITED"${f.depth === 'INHERITED' ? ' selected' : ''}>Solo Ereditate (≥2)</option>
        </select>
        <select class="form-select" data-dep-filter="status">
          <option value="ALL"${f.status === 'ALL' ? ' selected' : ''}>Stato: Tutti</option>
          <option value="DELETED"${f.status === 'DELETED' ? ' selected' : ''}>Solo Eliminate</option>
          <option value="UPDATED"${f.status === 'UPDATED' ? ' selected' : ''}>Solo Aggiornate</option>
          <option value="OK"${f.status === 'OK' ? ' selected' : ''}>Solo OK</option>
        </select>
        <div class="fi-dep-table-export">
          <button type="button" class="gc-btn gc-btn-secondary btn-sm" data-action="export-csv">Esporta CSV</button>
          <button type="button" class="gc-btn gc-btn-secondary btn-sm" data-action="export-md">Esporta Markdown</button>
        </div>
      </div>

      <div class="table-scroll">
        <table class="data-table">
          <thead>
            <tr>
              <th>Tipo</th>
              <th>Nome</th>
              <th>ID</th>
              <th>Profondità</th>
              <th>Sorgente</th>
              <th>Stato</th>
              <th style="text-align:right;">Azioni</th>
            </tr>
          </thead>
          <tbody>
            ${rowsHtml}
          </tbody>
        </table>
      </div>
    </div>
  `;
}
