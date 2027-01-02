import { escapeHtml } from '../utils/dom.js';

export function renderFlowStructureView(state) {
  const audit = state.auditResult;
  if (!audit) return '';

  const flowsList = [
    { flow: audit.rootFlow, cfg: audit.rootCfg, label: `Inbound: ${audit.rootFlow.meta.name}` },
    ...(audit.subFlows || []).map((s) => ({
      flow: s.normalizedFlow,
      cfg: s.cfg,
      label: `${s.objectType.replace('FLOW', '')} (d=${s.depth}): ${s.normalizedFlow.meta.name}`
    }))
  ];

  const activeFlowId = state.selectedStructureFlowId || audit.rootFlow.meta.id;
  const activeEntry = flowsList.find((x) => x.flow.meta.id === activeFlowId) || flowsList[0];
  const activeFlow = activeEntry.flow;
  const activeCfg = activeEntry.cfg;

  const findingsByNodeId = new Map();
  for (const f of audit.findings || []) {
    if (f.location?.flowId !== activeFlow.meta.id || !f.location?.nodeId) continue;
    if (!findingsByNodeId.has(f.location.nodeId)) findingsByNodeId.set(f.location.nodeId, []);
    findingsByNodeId.get(f.location.nodeId).push(f);
  }

  const nodeMap = new Map((activeFlow.nodes || []).map((n) => [n.id, n]));
  const selectedNode = nodeMap.get(state.selectedStructureNodeId) || activeFlow.nodes[0] || null;

  const treeHtml = (activeFlow.containers || []).map((c) => {
    const isStart = c.id === activeFlow.entryNodeId;
    const isReachable = activeCfg?.reachableContainerIds?.has(c.id);
    const actionsHtml = (c.actionIds || []).map((aid) => {
      const n = nodeMap.get(aid);
      if (!n) return '';
      const nodeFindings = findingsByNodeId.get(n.id) || [];
      const hasBlocker = nodeFindings.some((x) => x.severity === 'BLOCKER');
      const hasWarn = nodeFindings.some((x) => x.severity === 'WARNING');
      const isSelected = selectedNode && selectedNode.id === n.id;

      return `
        <button type="button" class="fi-tree-action${isSelected ? ' is-selected' : ''}${n.isDisabled ? ' is-disabled' : ''}" data-action="select-structure-node" data-flow-id="${escapeHtml(activeFlow.meta.id)}" data-node-id="${escapeHtml(n.id)}">
          <span class="fi-tree-act-type">${escapeHtml(n.actionType)}</span>
          <span class="fi-tree-act-name">${escapeHtml(n.name)}</span>
          ${n.trackingId ? `<span class="fi-muted-xs">#${escapeHtml(n.trackingId)}</span>` : ''}
          ${n.isDisabled ? '<span class="fi-badge fi-badge-neutral">OFF</span>' : ''}
          ${hasBlocker ? '<span class="fi-sev-pill fi-sev-blocker">BLOCKER</span>' : hasWarn ? '<span class="fi-sev-pill fi-sev-warn">WARN</span>' : ''}
        </button>
      `;
    }).join('');

    return `
      <details class="fi-tree-container" open>
        <summary class="fi-tree-summary">
          <div>
            <span class="fi-badge fi-badge-blue">${escapeHtml(c.kind)}</span>
            <strong>${escapeHtml(c.name)}</strong>
            ${isStart ? '<span class="fi-sev-pill fi-sev-pass">START</span>' : ''}
            ${activeCfg?.reachabilityComplete && !isReachable && !c.isDisabled ? '<span class="fi-sev-pill fi-sev-warn">UNREACHABLE</span>' : ''}
          </div>
          <span class="fi-muted-xs">${(c.actionIds || []).length} azioni</span>
        </summary>
        <div class="fi-tree-actions-list">
          ${actionsHtml || '<div class="fi-muted-xs" style="padding:6px 10px;">Nessuna azione nel container.</div>'}
        </div>
      </details>
    `;
  }).join('');

  let inspectorHtml = '<div class="fi-empty-box">Seleziona un nodo nell\'albero per ispezionarne rami, espressioni e risorse.</div>';
  if (selectedNode) {
    const nodeFindings = findingsByNodeId.get(selectedNode.id) || [];
    const outputsHtml = (selectedNode.outputs || []).length === 0
      ? '<div class="fi-muted-xs">Nessun ramo di uscita esplicito.</div>'
      : selectedNode.outputs.map((o) => `
          <div class="fi-output-row">
            <span class="fi-badge ${o.isEmpty || o.isDisabled ? 'fi-badge-warn' : 'fi-badge-neutral'}">${escapeHtml(o.label || o.branch)}</span>
            <span class="fi-muted-xs">${o.isDisabled ? 'Disabilitato' : o.isEmpty ? 'Vuoto (fall-through)' : `→ ${escapeHtml(o.nextNodeId || o.targetContainerId || 'Inline')}`}</span>
          </div>
        `).join('');

    const exprHtml = (selectedNode.expressions || []).length === 0
      ? '<div class="fi-muted-xs">Nessuna espressione rilevata.</div>'
      : selectedNode.expressions.map((e) => `
          <div class="fi-expr-item">
            <div class="fi-muted-xs">${escapeHtml(e.field)}</div>
            <code class="mono">${escapeHtml(e.raw)}</code>
          </div>
        `).join('');

    const refsHtml = (selectedNode.referencedResources || []).length === 0
      ? '<div class="fi-muted-xs">Nessuna risorsa esterna diretta.</div>'
      : selectedNode.referencedResources.map((r) => `
          <span class="fi-badge fi-badge-neutral">${escapeHtml(r.type)}: ${escapeHtml(r.name)}</span>
        `).join(' ');

    inspectorHtml = `
      <div class="fi-inspector-head">
        <div>
          <span class="fi-badge fi-badge-blue">${escapeHtml(selectedNode.actionType)}</span>
          <h4>${escapeHtml(selectedNode.name)}</h4>
          <div class="fi-muted-xs mono">ID: ${escapeHtml(selectedNode.id)}${selectedNode.trackingId ? ` · #${escapeHtml(selectedNode.trackingId)}` : ''}</div>
        </div>
        <button type="button" class="gc-btn gc-btn-secondary btn-sm" data-action="open-raw-modal" data-flow-id="${escapeHtml(activeFlow.meta.id)}" data-node-id="${escapeHtml(selectedNode.id)}">
          Visualizza JSON Raw
        </button>
      </div>

      ${nodeFindings.length > 0 ? `
        <div class="fi-inspector-section">
          <h5>Finding su questo nodo (${nodeFindings.length})</h5>
          ${nodeFindings.map((nf) => `<div class="fi-alert fi-alert-warn"><strong>${escapeHtml(nf.severity)}:</strong> ${escapeHtml(nf.title)}</div>`).join('')}
        </div>
      ` : ''}

      <div class="fi-inspector-section">
        <h5>Rami di uscita (${(selectedNode.outputs || []).length})</h5>
        ${outputsHtml}
      </div>

      <div class="fi-inspector-section">
        <h5>Espressioni</h5>
        ${exprHtml}
      </div>

      <div class="fi-inspector-section">
        <h5>Risorse referenziate</h5>
        <div class="fi-refs-wrap">${refsHtml}</div>
      </div>
    `;
  }

  return `
    <div>
      <div class="fi-toolbar-filters">
        <label class="fi-inline-label">
          <span>Flusso ispezionato:</span>
          <select class="form-select" data-action="select-structure-flow">
            ${flowsList.map((item) => `<option value="${escapeHtml(item.flow.meta.id)}"${item.flow.meta.id === activeFlow.meta.id ? ' selected' : ''}>${escapeHtml(item.label)}</option>`).join('')}
          </select>
        </label>
        <button type="button" class="gc-btn gc-btn-secondary btn-sm" data-action="open-raw-modal" data-flow-id="${escapeHtml(activeFlow.meta.id)}">
          JSON Config Completa
        </button>
      </div>

      <div class="fi-structure-split">
        <div class="fi-structure-tree">
          ${treeHtml || '<div class="fi-empty-box">Nessun container disponibile.</div>'}
        </div>
        <div class="fi-structure-inspector">
          ${inspectorHtml}
        </div>
      </div>
    </div>
  `;
}
