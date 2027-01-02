/**
 * Generates Mermaid flowchart LR diagrams for Dependency Graph and Flow Logic Structure.
 */

function sanitizeMermaidId(raw) {
  return 'n_' + String(raw || '').replace(/[^a-zA-Z0-9_]/g, '_');
}

function escapeMermaidLabel(raw) {
  return String(raw || '')
    .replace(/"/g, "'")
    .replace(/[[\]()<>]/g, ' ')
    .replace(/\r?\n/g, ' ')
    .trim();
}

export function exportMermaidDiagram(auditResult) {
  const { rootFlow, dependencyGraph } = auditResult;
  const lines = [];

  lines.push('%% Diagramma 1: Grafo Dipendenze');
  lines.push('flowchart LR');
  lines.push('  classDef root fill:#1e40af,color:#fff,stroke:#1e3a8a,stroke-width:2px;');
  lines.push('  classDef module fill:#7c3aed,color:#fff,stroke:#5b21b6;');
  lines.push('  classDef deleted fill:#fef2f2,color:#b91c1c,stroke:#dc2626,stroke-dasharray: 5 5;');
  lines.push('  classDef updated fill:#fffbeb,color:#b45309,stroke:#f59e0b;');
  lines.push('  classDef resource fill:#eff6ff,color:#1e3a8a,stroke:#3b82f6;');

  const nodeClassMap = new Map();
  for (const node of dependencyGraph?.nodes || []) {
    const mid = sanitizeMermaidId(node.key);
    const label = escapeMermaidLabel(`${node.type}: ${node.name}`);
    lines.push(`  ${mid}["${label}"]`);

    if (node.depth === 0) nodeClassMap.set(mid, 'root');
    else if (node.deleted) nodeClassMap.set(mid, 'deleted');
    else if (node.updatedStale) nodeClassMap.set(mid, 'updated');
    else if (node.type.includes('MODULE') || node.type.includes('FLOW')) nodeClassMap.set(mid, 'module');
    else nodeClassMap.set(mid, 'resource');
  }

  const cyclePairs = new Set();
  for (const cycle of dependencyGraph?.cycles || []) {
    for (let i = 0; i < cycle.length - 1; i++) {
      cyclePairs.add(`${cycle[i]}->${cycle[i + 1]}`);
    }
  }

  for (const edge of dependencyGraph?.edges || []) {
    const fromId = sanitizeMermaidId(edge.from);
    const toId = sanitizeMermaidId(edge.to);
    const isCycle = cyclePairs.has(`${edge.from}->${edge.to}`);
    const arrow = isCycle ? '-. CYCLE .->' : (edge.relation === 'USES_INQUEUE_FLOW' ? '-. in-queue .->' : '-->');
    lines.push(`  ${fromId} ${arrow} ${toId}`);
  }

  for (const [mid, cls] of nodeClassMap.entries()) {
    lines.push(`  class ${mid} ${cls};`);
  }

  if (rootFlow?.containers?.length > 0) {
    lines.push('');
    lines.push('%% Diagramma 2: Struttura Logica Container (States / Menus / Tasks)');
    lines.push('flowchart TD');
    for (const c of rootFlow.containers) {
      const cid = sanitizeMermaidId(`c_${c.id}`);
      const tag = c.id === rootFlow.entryNodeId ? ' [START]' : '';
      lines.push(`  ${cid}["${escapeMermaidLabel(`${c.kind}: ${c.name}${tag}`)}"]`);
    }

    const edgeSet = new Set();
    for (const c of rootFlow.containers) {
      const fromCid = sanitizeMermaidId(`c_${c.id}`);
      for (const mj of c.menuJumps || []) {
        if (mj.isDisabled || !mj.targetContainerId) continue;
        const toCid = sanitizeMermaidId(`c_${mj.targetContainerId}`);
        const sig = `${fromCid}->${toCid}:${mj.digit}`;
        if (!edgeSet.has(sig)) {
          edgeSet.add(sig);
          lines.push(`  ${fromCid} -->|"${escapeMermaidLabel(mj.digit ? `${mj.digit}: ${mj.label}` : mj.label)}"| ${toCid}`);
        }
      }
    }

    for (const node of rootFlow.nodes || []) {
      if (node.isDisabled || !node.targetContainerId) continue;
      const fromCid = sanitizeMermaidId(`c_${node.containerId}`);
      const toCid = sanitizeMermaidId(`c_${node.targetContainerId}`);
      const sig = `${fromCid}->${toCid}:${node.actionType}`;
      if (!edgeSet.has(sig)) {
        edgeSet.add(sig);
        lines.push(`  ${fromCid} -->|"${escapeMermaidLabel(node.name)}"| ${toCid}`);
      }
    }
  }

  return lines.join('\n');
}
