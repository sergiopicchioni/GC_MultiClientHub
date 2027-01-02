/**
 * Exports dependency inventory as UTF-8 BOM CSV with Excel formula-injection protection.
 */

export function csvEscape(value) {
  let s = String(value === undefined || value === null ? '' : value);
  if (/^[=+\-@\t\r]/.test(s)) {
    s = "'" + s;
  }
  return `"${s.replace(/"/g, '""')}"`;
}

export function exportDependenciesCsv(auditResult) {
  const { rootFlow, dependencyGraph } = auditResult;
  const deps = (dependencyGraph?.nodes || []).filter((n) => n.depth > 0);
  const headers = [
    'RootFlow',
    'RootFlowId',
    'TipoRisorsa',
    'NomeRisorsa',
    'IdRisorsa',
    'Versione',
    'Profondita',
    'OrigineRilevamento',
    'Stato'
  ];

  const rows = [headers.map(csvEscape).join(',')];
  for (const d of deps) {
    const status = d.deleted ? 'ELIMINATA' : d.updatedStale ? 'AGGIORNATA' : 'OK';
    rows.push([
      rootFlow?.meta?.name || '',
      rootFlow?.meta?.id || '',
      d.type,
      d.name,
      d.id,
      d.version || '',
      d.depth,
      d.source,
      status
    ].map(csvEscape).join(','));
  }

  return '\uFEFF' + rows.join('\r\n');
}
