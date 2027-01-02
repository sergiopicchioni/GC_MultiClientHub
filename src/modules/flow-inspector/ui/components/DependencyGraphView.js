import { escapeHtml, getResourceStyle } from '../utils/dom.js';

/**
 * Pure SVG interactive hierarchical Left-to-Right DAG view (100% CSP-safe, zero CDN dependencies).
 */
export function renderDependencyGraphView(state) {
  const audit = state.auditResult;
  if (!audit) return '';

  const graph = audit.dependencyGraph;
  const nodes = graph?.nodes || [];
  const edges = graph?.edges || [];
  const selectedKey = state.selectedDepNodeKey;
  const selectedNode = nodes.find((n) => n.key === selectedKey) || null;

  // Group nodes into depth columns
  const columns = new Map();
  for (const n of nodes) {
    const col = n.depth || 0;
    if (!columns.has(col)) columns.set(col, []);
    columns.get(col).push(n);
  }
  const sortedDepths = Array.from(columns.keys()).sort((a, b) => a - b);

  const NODE_W = 210;
  const NODE_H = 54;
  const COL_GAP = 95;
  const ROW_GAP = 22;
  const PAD_X = 28;
  const PAD_Y = 28;

  const positions = new Map();
  let maxRows = 1;
  for (const d of sortedDepths) {
    const colNodes = columns.get(d);
    colNodes.sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name));
    maxRows = Math.max(maxRows, colNodes.length);
  }

  const svgHeight = Math.max(340, PAD_Y * 2 + maxRows * (NODE_H + ROW_GAP));
  const svgWidth = Math.max(680, PAD_X * 2 + sortedDepths.length * NODE_W + Math.max(0, sortedDepths.length - 1) * COL_GAP);

  sortedDepths.forEach((d, colIdx) => {
    const colNodes = columns.get(d);
    const colTotalH = colNodes.length * NODE_H + Math.max(0, colNodes.length - 1) * ROW_GAP;
    const startY = Math.max(PAD_Y, (svgHeight - colTotalH) / 2);
    const x = PAD_X + colIdx * (NODE_W + COL_GAP);

    colNodes.forEach((n, rowIdx) => {
      const y = startY + rowIdx * (NODE_H + ROW_GAP);
      positions.set(n.key, { x, y, cx: x + NODE_W / 2, cy: y + NODE_H / 2 });
    });
  });

  const cyclePairs = new Set();
  for (const cycle of graph?.cycles || []) {
    for (let i = 0; i < cycle.length - 1; i++) {
      cyclePairs.add(`${cycle[i]}->${cycle[i + 1]}`);
    }
  }

  const edgesSvg = edges.map((e) => {
    const fromPos = positions.get(e.from);
    const toPos = positions.get(e.to);
    if (!fromPos || !toPos) return '';
    const isCycle = cyclePairs.has(`${e.from}->${e.to}`);
    const isBack = fromPos.x >= toPos.x;

    const x1 = isBack ? fromPos.cx : fromPos.x + NODE_W;
    const y1 = isBack ? fromPos.y : fromPos.cy;
    const x2 = isBack ? toPos.cx : toPos.x;
    const y2 = isBack ? toPos.y : toPos.cy;
    const dx = Math.max(40, Math.abs(x2 - x1) * 0.5);
    const pathD = isBack
      ? `M ${x1} ${y1} C ${x1} ${y1 - 70}, ${x2} ${y2 - 70}, ${x2} ${y2}`
      : `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;

    const stroke = isCycle ? '#dc2626' : (e.relation === 'USES_INQUEUE_FLOW' ? '#0284c7' : '#94a3b8');
    const dash = e.relation === 'USES_INQUEUE_FLOW' || isCycle ? '5 4' : '';
    return `<path d="${pathD}" fill="none" stroke="${stroke}" stroke-width="${isCycle ? 2.5 : 1.6}" ${dash ? `stroke-dasharray="${dash}"` : ''} marker-end="${isCycle ? 'url(#fi-arrow-red)' : 'url(#fi-arrow)'}" />`;
  }).join('');

  const nodesSvg = nodes.map((n) => {
    const pos = positions.get(n.key);
    if (!pos) return '';
    const st = getResourceStyle(n.type);
    const isSelected = n.key === selectedKey;
    const stroke = n.deleted ? '#ef4444' : n.updatedStale ? '#f59e0b' : (isSelected ? '#38bdf8' : st.stroke);
    const dash = n.deleted ? 'stroke-dasharray="5 3"' : '';
    const titleShort = (n.name || n.id).length > 26 ? `${(n.name || n.id).slice(0, 24)}…` : (n.name || n.id);
    const subLabel = `${st.tag}${n.deleted ? ' · ELIMINATA' : n.updatedStale ? ' · AGGIORNATA' : ''}`;

    return `
      <g class="fi-svg-node${isSelected ? ' is-selected' : ''}" data-action="select-dep-node" data-node-key="${escapeHtml(n.key)}" transform="translate(${pos.x}, ${pos.y})">
        <rect width="${NODE_W}" height="${NODE_H}" rx="8" fill="${st.fill}" stroke="${stroke}" stroke-width="${n.deleted || isSelected ? 2.8 : 1.4}" ${dash} />
        <text x="10" y="21" fill="${st.text}" font-size="12" font-weight="700">${escapeHtml(titleShort)}</text>
        <text x="10" y="39" fill="${st.text}" fill-opacity="0.88" font-size="10.5">${escapeHtml(subLabel)}</text>
      </g>
    `;
  }).join('');

  let drawerHtml = '';
  if (selectedNode) {
    const cr = state.consumingResourcesState || { loading: false, error: null, items: [] };
    drawerHtml = `
      <div class="fi-dep-drawer">
        <div class="fi-dep-drawer-head">
          <div>
            <span class="fi-badge fi-badge-blue">${escapeHtml(selectedNode.type)}</span>
            <h4>${escapeHtml(selectedNode.name)}</h4>
          </div>
          <button type="button" class="gc-btn gc-btn-secondary btn-sm" data-action="close-dep-drawer">×</button>
        </div>
        <div class="fi-prop-grid">
          <div><span>ID</span><code class="mono">${escapeHtml(selectedNode.id)}</code></div>
          <div><span>Versione</span><code>${escapeHtml(selectedNode.version || '—')}</code></div>
          <div><span>Profondità</span><strong>${selectedNode.depth}</strong></div>
          <div><span>Sorgente</span><strong>${escapeHtml(selectedNode.source)}</strong></div>
          <div><span>Stato</span><strong>${selectedNode.deleted ? 'ELIMINATA' : selectedNode.updatedStale ? 'AGGIORNATA' : 'OK'}</strong></div>
        </div>
        <div class="fi-dep-drawer-actions">
          <button type="button" class="gc-btn gc-btn-secondary btn-sm" data-action="load-consuming" data-node-key="${escapeHtml(selectedNode.key)}" ${cr.loading ? 'disabled' : ''}>
            ${cr.loading ? 'Caricamento...' : 'Usato anche da...'}
          </button>
          <button type="button" class="gc-btn gc-btn-secondary btn-sm" data-action="open-audit" data-guid="${escapeHtml(selectedNode.id)}">
            Apri in Audit ↗
          </button>
        </div>
        ${cr.error ? `<div class="fi-alert fi-alert-warn">${escapeHtml(cr.error)}</div>` : ''}
        ${cr.items.length > 0 ? `
          <div class="fi-consuming-list">
            <div class="fi-muted-xs"><strong>Consumato da (${cr.items.length}):</strong></div>
            ${cr.items.slice(0, 20).map((item) => `
              <div class="fi-consuming-item">
                <span>${escapeHtml(item.name || item.id)}</span>
                <span class="fi-badge fi-badge-neutral">${escapeHtml(item.type || item.objectType || 'FLOW')}</span>
              </div>
            `).join('')}
          </div>
        ` : ''}
      </div>
    `;
  }

  return `
    <div class="fi-graph-shell">
      <div class="fi-graph-canvas-wrap">
        <div class="fi-graph-legend">
          <span><i style="background:#1e40af"></i> Inbound</span>
          <span><i style="background:#7c3aed"></i> Common Module</span>
          <span><i style="background:#0284c7"></i> In-Queue</span>
          <span><i style="background:#0d9488"></i> Queue</span>
          <span><i style="background:#d97706"></i> Data Action</span>
          <span><i style="background:#4f46e5"></i> Data Table</span>
          <span><i style="background:#ec4899"></i> Prompt</span>
          <span class="fi-legend-del">Tratteggio rosso = Eliminata / Ciclo</span>
        </div>
        <div class="fi-svg-scroll">
          <svg class="fi-dep-svg" width="${svgWidth}" height="${svgHeight}" viewBox="0 0 ${svgWidth} ${svgHeight}">
            <defs>
              <marker id="fi-arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
                <path d="M0,1 L7,4 L0,7 Z" fill="#94a3b8" />
              </marker>
              <marker id="fi-arrow-red" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
                <path d="M0,1 L7,4 L0,7 Z" fill="#dc2626" />
              </marker>
            </defs>
            ${edgesSvg}
            ${nodesSvg}
          </svg>
        </div>
      </div>
      ${drawerHtml}
    </div>
  `;
}
