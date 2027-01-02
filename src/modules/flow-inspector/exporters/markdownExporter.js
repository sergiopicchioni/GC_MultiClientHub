/**
 * Exports a pre-release Quality Gate review report and dependency checklist in Markdown.
 */

function mdEscape(val) {
  return String(val ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

export function exportMarkdownReport(auditResult, clientInfo = null) {
  const { rootFlow, dependencyGraph, findings, qualityGate, analyzedAt, versionMode } = auditResult;
  const meta = rootFlow?.meta || {};
  const deps = (dependencyGraph?.nodes || []).filter((n) => n.depth > 0);
  const lines = [];

  lines.push(`# Sanity Check Report — ${meta.name || meta.id}`);
  lines.push('');
  lines.push(`- **Cliente / Org:** ${clientInfo?.clientName || clientInfo?.orgName || '—'} (${clientInfo?.region || '—'})`);
  lines.push(`- **Flow ID:** \`${meta.id || '—'}\``);
  lines.push(`- **Divisione:** ${meta.division?.name || 'Home'}`);
  lines.push(`- **Modalità Versione:** ${versionMode || meta.versionMode || 'LATEST'} (Analizzata: \`${meta.analyzedVersion || '—'}\` | Pubblicata: \`${meta.publishedVersion || 'Mai pubblicato'}\`)`);
  lines.push(`- **DNIS collegati:** ${(meta.linkedDnis || []).length > 0 ? meta.linkedDnis.join(', ') : 'Nessuno rilevato'}`);
  lines.push(`- **Data Audit:** ${analyzedAt || new Date().toISOString()}`);
  lines.push(`- **Quality Gate:** **${qualityGate.verdict}** (Blocker: ${qualityGate.blockers}, Warning: ${qualityGate.warnings}, Info: ${qualityGate.infos})`);
  if (dependencyGraph?.degradedMode) {
    lines.push('- **Modalità Degradata:** `architect:dependencyTracking:view` non disponibile; dipendenze estratte dal solo JSON configurazione.');
  }
  lines.push('');

  lines.push('## Finding Quality Gate');
  lines.push('');
  if (!findings || findings.length === 0) {
    lines.push('_Nessun finding rilevato._');
  } else {
    lines.push('| Severità | Regola | Flusso / Container | Titolo | Remediation |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const f of findings) {
      const loc = [f.location?.flowName, f.location?.containerName].filter(Boolean).join(' / ');
      lines.push(`| **${f.severity}** | \`${f.ruleId}\` | ${mdEscape(loc)} | ${mdEscape(f.title)} | ${mdEscape(f.remediation)} |`);
    }
  }
  lines.push('');

  lines.push('## Checklist Dipendenze Pre-Rilascio');
  lines.push('');
  if (deps.length === 0) {
    lines.push('_Nessuna dipendenza esterna rilevata._');
  } else {
    lines.push('| Check | Tipo | Nome | ID | Profondità | Sorgente | Stato |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- |');
    for (const d of deps) {
      const status = d.deleted ? 'ELIMINATA' : d.updatedStale ? 'AGGIORNATA' : 'OK';
      lines.push(`| [ ] | \`${d.type}\` | ${mdEscape(d.name)} | \`${d.id}\` | ${d.depth} | ${d.source} | **${status}** |`);
    }
  }
  lines.push('');

  return lines.join('\n');
}
