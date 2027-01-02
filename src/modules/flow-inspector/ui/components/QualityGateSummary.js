import { escapeHtml } from '../utils/dom.js';

export function renderQualityGateSummary(state) {
  const audit = state.auditResult;
  if (!audit) {
    return '<div class="fi-empty-panel">Seleziona un Inbound Call Flow dalla barra laterale per avviare il Sanity Check.</div>';
  }

  const { qualityGate, findings, dependencyGraph, rootFlow, subFlows } = audit;
  const depsCount = (dependencyGraph?.nodes || []).filter((n) => n.depth > 0).length;
  const moduleCount = (dependencyGraph?.nodes || []).filter((n) => n.type === 'COMMONMODULEFLOW').length;

  const verdictMap = {
    FAIL: { label: 'FAIL — Rilevati errori bloccanti', cls: 'fi-gate-fail' },
    PASS_WITH_WARNINGS: { label: 'PASS WITH WARNINGS — Verificare avvisi pre-rilascio', cls: 'fi-gate-warn' },
    PASS: { label: 'PASS — Nessuna criticità rilevata', cls: 'fi-gate-pass' }
  };
  const vInfo = verdictMap[qualityGate.verdict] || verdictMap.PASS;

  const fFilters = state.findingFilters;
  const categories = Array.from(new Set(findings.map((f) => f.category))).sort();
  const filteredFindings = findings.filter((f) => {
    if (fFilters.severity !== 'ALL' && f.severity !== fFilters.severity) return false;
    if (fFilters.category !== 'ALL' && f.category !== fFilters.category) return false;
    if (fFilters.flowScope === 'ROOT' && f.location?.flowId !== rootFlow.meta.id) return false;
    if (fFilters.flowScope === 'SUBFLOWS' && f.location?.flowId === rootFlow.meta.id) return false;
    return true;
  });

  const warningsBanner = [];
  if (dependencyGraph?.degradedMode) {
    if (dependencyGraph.degradedReason === 'NOT_INDEXED') {
      warningsBanner.push(
        `<div class="fi-alert fi-alert-warn"><strong>Modalità Degradata (Indice Dependency Tracking assente / 404):</strong> questa versione del flusso (es. flusso mai pubblicato o indice dependency tracking da rigenerare in Architect) non è indicizzata dalle API. L'analisi statica e l'estrazione delle dipendenze dal JSON di configurazione sono comunque state completate.${dependencyGraph.degradedDetail ? ` <span class="fi-muted-xs">(${escapeHtml(dependencyGraph.degradedDetail)})</span>` : ''}</div>`
      );
    } else {
      warningsBanner.push(
        '<div class="fi-alert fi-alert-warn"><strong>Modalità Degradata (403 Dependency Tracking):</strong> il ruolo OAuth non possiede <code>architect:dependencyTracking:view</code>. Le dipendenze sono estratte dal parsing del JSON di configurazione (flag <code>deleted</code> / <code>updated</code> da API non disponibili).</div>'
      );
    }
  }
  if (dependencyGraph?.versionFallbackNote) {
    warningsBanner.push(
      `<div class="fi-alert fi-alert-info">${escapeHtml(dependencyGraph.versionFallbackNote)}</div>`
    );
  }
  if (dependencyGraph?.unindexedFlowNotes?.length > 0) {
    warningsBanner.push(
      `<div class="fi-alert fi-alert-info">Alcuni sub-flow (${dependencyGraph.unindexedFlowNotes.length}) non risultano indicizzati nel Dependency Tracking API e sono stati analizzati solo tramite configurazione JSON.</div>`
    );
  }
  if (dependencyGraph?.maxDepthReached) {
    warningsBanner.push(
      '<div class="fi-alert fi-alert-info">Raggiunta la profondità massima di ricorsione (5 livelli) su alcuni rami.</div>'
    );
  }
  if (rootFlow?.parseWarnings?.length > 0) {
    warningsBanner.push(
      `<div class="fi-alert fi-alert-info">Note normalizer (${rootFlow.parseWarnings.length}): ${escapeHtml(rootFlow.parseWarnings.map((w) => w.message).slice(0, 2).join(' | '))}</div>`
    );
  }

  const findingsHtml = filteredFindings.length === 0
    ? '<div class="fi-empty-box">Nessun finding per i filtri selezionati.</div>'
    : filteredFindings.map((f) => {
        const sevCls = f.severity === 'BLOCKER' ? 'fi-sev-blocker' : f.severity === 'WARNING' ? 'fi-sev-warn' : 'fi-sev-info';
        const locText = [
          f.location?.flowName || 'Flow',
          f.location?.containerName,
          f.location?.trackingId ? `#${f.location.trackingId}` : null
        ].filter(Boolean).join(' › ');
        const canJumpDep = f.category === 'DEPENDENCIES' && f.location?.nodeId && String(f.location.nodeId).includes(':');
        const canJumpNode = Boolean(f.location?.nodeId) && !canJumpDep;
        const auditTargetId = f.location?.resourceId || f.location?.flowId;

        return `
          <div class="fi-finding-card ${sevCls}">
            <div class="fi-finding-head">
              <div class="fi-finding-badges">
                <span class="fi-sev-pill ${sevCls}">${escapeHtml(f.severity)}</span>
                <span class="fi-badge fi-badge-neutral">${escapeHtml(f.category)}</span>
                <code class="fi-rule-id">${escapeHtml(f.ruleId)}</code>
              </div>
              <div class="fi-finding-actions">
                ${canJumpDep ? `<button type="button" class="gc-btn gc-btn-secondary btn-sm" data-action="jump-dep" data-node-key="${escapeHtml(f.location.nodeId)}">Vai al grafo</button>` : ''}
                ${canJumpNode ? `<button type="button" class="gc-btn gc-btn-secondary btn-sm" data-action="jump-structure" data-flow-id="${escapeHtml(f.location.flowId)}" data-node-id="${escapeHtml(f.location.nodeId)}">Vai al nodo</button>` : ''}
                ${auditTargetId ? `<button type="button" class="gc-btn gc-btn-secondary btn-sm" data-action="open-audit" data-guid="${escapeHtml(auditTargetId)}" title="Apri questo oggetto in Audit Explorer">Audit ↗</button>` : ''}
              </div>
            </div>
            <h4 class="fi-finding-title">${escapeHtml(f.title)}</h4>
            <div class="fi-finding-loc">${escapeHtml(locText)}</div>
            <p class="fi-finding-desc">${escapeHtml(f.description)}</p>
            <div class="fi-finding-rem"><strong>Remediation:</strong> ${escapeHtml(f.remediation)}</div>
          </div>
        `;
      }).join('');

  return `
    <div class="fi-qg-wrap">
      ${warningsBanner.join('')}

      <div class="fi-gate-banner ${vInfo.cls}">
        <div>
          <div class="fi-gate-title">${escapeHtml(vInfo.label)}</div>
          <div class="fi-muted-xs">
            Flusso: <strong>${escapeHtml(rootFlow.meta.name)}</strong> · Versione analizzata: <code>${escapeHtml(rootFlow.meta.analyzedVersion || 'latest')}</code> (${escapeHtml(audit.versionMode)})
            ${rootFlow.meta.linkedDnis?.length ? ` · DNIS: ${escapeHtml(rootFlow.meta.linkedDnis.slice(0, 3).join(', '))}${rootFlow.meta.linkedDnis.length > 3 ? ` (+${rootFlow.meta.linkedDnis.length - 3})` : ''}` : ''}
          </div>
        </div>
        <div class="fi-gate-crosslinks">
          <button type="button" class="gc-btn gc-btn-secondary btn-sm" data-action="open-audit" data-guid="${escapeHtml(rootFlow.meta.id)}">Audit Flow ↗</button>
          <button type="button" class="gc-btn gc-btn-secondary btn-sm" data-action="open-ops" data-entity-id="${escapeHtml(rootFlow.meta.id)}">Errori Ops ↗</button>
        </div>
      </div>

      <div class="fi-kpi-row">
        <div class="fi-kpi-card"><span class="fi-kpi-label">Blocker</span><strong class="fi-kpi-val fi-text-danger">${qualityGate.blockers}</strong></div>
        <div class="fi-kpi-card"><span class="fi-kpi-label">Warning</span><strong class="fi-kpi-val fi-text-warn">${qualityGate.warnings}</strong></div>
        <div class="fi-kpi-card"><span class="fi-kpi-label">Info</span><strong class="fi-kpi-val">${qualityGate.infos}</strong></div>
        <div class="fi-kpi-card"><span class="fi-kpi-label">Dipendenze Totali</span><strong class="fi-kpi-val">${depsCount}</strong></div>
        <div class="fi-kpi-card"><span class="fi-kpi-label">Common Module</span><strong class="fi-kpi-val">${moduleCount}</strong></div>
        <div class="fi-kpi-card"><span class="fi-kpi-label">Sub-Flow Analizzati</span><strong class="fi-kpi-val">${subFlows.length}</strong></div>
      </div>

      <div class="fi-toolbar-filters">
        <select class="form-select" data-finding-filter="severity">
          <option value="ALL"${fFilters.severity === 'ALL' ? ' selected' : ''}>Severità: Tutte</option>
          <option value="BLOCKER"${fFilters.severity === 'BLOCKER' ? ' selected' : ''}>Solo Blocker</option>
          <option value="WARNING"${fFilters.severity === 'WARNING' ? ' selected' : ''}>Solo Warning</option>
          <option value="INFO"${fFilters.severity === 'INFO' ? ' selected' : ''}>Solo Info</option>
        </select>
        <select class="form-select" data-finding-filter="category">
          <option value="ALL"${fFilters.category === 'ALL' ? ' selected' : ''}>Categoria: Tutte</option>
          ${categories.map((c) => `<option value="${escapeHtml(c)}"${fFilters.category === c ? ' selected' : ''}>${escapeHtml(c)}</option>`).join('')}
        </select>
        <select class="form-select" data-finding-filter="flowScope">
          <option value="ALL"${fFilters.flowScope === 'ALL' ? ' selected' : ''}>Ambito: Inbound + Sub-Flow</option>
          <option value="ROOT"${fFilters.flowScope === 'ROOT' ? ' selected' : ''}>Solo Inbound principale</option>
          <option value="SUBFLOWS"${fFilters.flowScope === 'SUBFLOWS' ? ' selected' : ''}>Solo Common Module / In-Queue</option>
        </select>
        <span class="fi-muted-xs">${filteredFindings.length} finding mostrati</span>
      </div>

      <div class="fi-findings-list">
        ${findingsHtml}
      </div>
    </div>
  `;
}
