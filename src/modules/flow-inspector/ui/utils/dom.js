export function escapeHtml(str) {
  return String(str === undefined || str === null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function downloadFile(content, filename, mimeType = 'text/plain;charset=utf-8') {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function copyTextToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

export function getResourceStyle(type) {
  const t = String(type || '').toUpperCase();
  if (t.includes('INBOUNDCALL')) return { fill: '#1e40af', stroke: '#1e3a8a', text: '#ffffff', tag: 'Inbound Flow' };
  if (t.includes('COMMONMODULE')) return { fill: '#7c3aed', stroke: '#5b21b6', text: '#ffffff', tag: 'Common Module' };
  if (t.includes('INQUEUE')) return { fill: '#0284c7', stroke: '#0369a1', text: '#ffffff', tag: 'In-Queue Flow' };
  if (t === 'QUEUE') return { fill: '#0d9488', stroke: '#0f766e', text: '#ffffff', tag: 'Queue' };
  if (t === 'DATAACTION') return { fill: '#d97706', stroke: '#b45309', text: '#ffffff', tag: 'Data Action' };
  if (t === 'DATATABLE') return { fill: '#4f46e5', stroke: '#4338ca', text: '#ffffff', tag: 'Data Table' };
  if (t.includes('PROMPT')) return { fill: '#ec4899', stroke: '#be185d', text: '#ffffff', tag: 'Prompt' };
  if (t.includes('SCHEDULE') || t.includes('EMERGENCY')) return { fill: '#059669', stroke: '#047857', text: '#ffffff', tag: 'Schedule' };
  if (t.includes('BOT')) return { fill: '#9333ea', stroke: '#7e22ce', text: '#ffffff', tag: 'Bot Flow' };
  return { fill: '#475569', stroke: '#334155', text: '#ffffff', tag: t || 'Risorsa' };
}

export function slugifyFilename(name) {
  return String(name || 'flow')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'flow';
}
