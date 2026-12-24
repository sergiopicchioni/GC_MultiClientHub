(function () {
  'use strict';

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  const opsState = {
    definitionsByClient: {}, // clientKey -> Map<id, def>
    events: [],
    filtered: [],
    activeClientKey: ''
  };

  const $ = (id) => document.getElementById(id);

  function setStatus(text, kind) {
    const s = $('opsStatus');
    s.textContent = text;
    s.className = 'pd-status' + (kind ? ` ${kind}` : '');
  }

  function escapeHtml(val) {
    if (val === null || val === undefined) return '';
    return String(val)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtDate(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    return isNaN(d) ? String(iso) : d.toLocaleString('it-IT');
  }

  function pad(n) {
    return String(n).padStart(2, '0');
  }

  function toLocalInput(d) {
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function getInterval() {
    const sel = $('opsPeriodSel').value;
    const now = Date.now();
    if (sel === 'custom') {
      const from = new Date($('opsPeriodFrom').value);
      const to = new Date($('opsPeriodTo').value);
      if (isNaN(from) || isNaN(to)) throw new Error('Compila le date Da / A.');
      if (from >= to) throw new Error('La data "Da" deve precedere la data "A".');
      return `${from.toISOString()}/${to.toISOString()}`;
    }
    const mapMs = {
      '6h': 6 * 3600000,
      '24h': 24 * 3600000,
      '3d': 3 * 86400000,
      '7d': 7 * 86400000
    };
    const span = mapMs[sel] || 24 * 3600000;
    return `${new Date(now - span).toISOString()}/${new Date(now).toISOString()}`;
  }

  async function ensureDefinitions(client) {
    if (opsState.definitionsByClient[client.key]) {
      return opsState.definitionsByClient[client.key];
    }
    const map = new Map();
    try {
      const res = await window.MultiClientApp.clientApiFetchFor(client, '/api/v2/usage/events/definitions?pageSize=200');
      const list = res.entities || res.definitions || (Array.isArray(res) ? res : []);
      list.forEach((d) => {
        if (d.id) map.set(d.id, d);
      });
    } catch {
      // Non bloccante se l'endpoint definitions non è accessibile
    }
    opsState.definitionsByClient[client.key] = map;
    return map;
  }

  async function queryOperationalEvents(client, interval, maxPages = 5) {
    const collected = [];
    let pageNumber = 1;
    let pageCount = 1;

    do {
      const res = await window.MultiClientApp.clientApiFetchFor(client, '/api/v2/usage/events/query', {
        method: 'POST',
        body: JSON.stringify({
          interval,
          pageSize: 100,
          pageNumber
        })
      });
      const list = res.entities || res.results || [];
      collected.push(...list);
      pageCount = res.pageCount || 1;
      pageNumber++;
    } while (pageNumber <= pageCount && pageNumber <= maxPages);

    return collected;
  }

  function extractEventMeta(ev, defsMap) {
    const defId = ev.eventDefinitionId || ev.definitionId || ev.code || '';
    const def = defsMap.get(defId) || {};
    const category = def.category || (defId.includes('-') ? defId.split('-')[0] : 'Other');
    const title = def.name || def.title || defId || 'Evento';
    const description = def.description || '';
    const convId = ev.conversationId || ev.conversation?.id || (ev.entityType === 'Conversation' ? ev.entityId : '') || '';
    const entityId = ev.entityId || ev.entity?.id || '';
    const entityName = ev.entityName || ev.entity?.name || '';
    const timestamp = ev.timestamp || ev.eventDate || ev.dateCreated || '';
    const message = ev.errorMessage || ev.message || ev.detail || '';

    return {
      defId,
      category,
      title,
      description,
      convId: UUID_RE.test(convId) ? convId : '',
      entityId: UUID_RE.test(entityId) ? entityId : '',
      entityName,
      timestamp,
      message,
      raw: ev
    };
  }

  function populateCategories(eventsMeta) {
    const sel = $('opsCategorySel');
    const prev = sel.value || 'ALL';
    const cats = new Set();
    eventsMeta.forEach((m) => { if (m.category) cats.add(m.category); });

    sel.innerHTML = '<option value="ALL">Tutte le categorie</option>';
    Array.from(cats).sort().forEach((c) => {
      const opt = document.createElement('option');
      opt.value = c;
      opt.textContent = c;
      sel.appendChild(opt);
    });
    if (Array.from(sel.options).some((o) => o.value === prev)) sel.value = prev;
  }

  function applyFiltersAndRender() {
    const cat = $('opsCategorySel').value;
    const term = $('opsFilterInput').value.trim().toLowerCase();

    const filtered = opsState.events.filter((m) => {
      if (cat !== 'ALL' && m.category !== cat) return false;
      if (term) {
        const hay = [
          m.defId, m.category, m.title, m.entityId, m.entityName, m.convId, m.message,
          JSON.stringify(m.raw)
        ].join(' ').toLowerCase();
        if (!hay.includes(term)) return false;
      }
      return true;
    });

    opsState.filtered = filtered;
    renderKpis(filtered);
    renderTable(filtered);
  }

  function renderKpis(list) {
    $('opsKpiTotal').textContent = String(list.length);
    $('opsExportCsvBtn').disabled = list.length === 0;
    $('opsExportJsonBtn').disabled = list.length === 0;

    if (!list.length) {
      $('opsKpiCodes').textContent = '0';
      $('opsKpiTop').textContent = '—';
      $('opsKpiLast').textContent = '—';
      return;
    }

    const counts = {};
    list.forEach((m) => {
      const k = m.defId || 'N/D';
      counts[k] = (counts[k] || 0) + 1;
    });
    const sortedCodes = Object.entries(counts).sort((a, b) => b[1] - a[1]);
    $('opsKpiCodes').textContent = String(sortedCodes.length);
    $('opsKpiTop').textContent = `${sortedCodes[0][0]} (${sortedCodes[0][1]})`;

    const latest = list.slice().sort((a, b) => new Date(b.timestamp || 0) - new Date(a.timestamp || 0))[0];
    $('opsKpiLast').textContent = fmtDate(latest.timestamp);
  }

  function openEventDetail(meta) {
    $('detailModalTitle').textContent = `Operational Event · ${meta.defId || meta.title}`;
    $('detailModalBody').innerHTML = `
      <div class="detail-kv-grid">
        <div class="detail-kv"><span>Codice</span><div class="mono">${escapeHtml(meta.defId || '—')}</div></div>
        <div class="detail-kv"><span>Categoria</span><div>${escapeHtml(meta.category || '—')}</div></div>
        <div class="detail-kv"><span>Data / Ora</span><div>${escapeHtml(fmtDate(meta.timestamp))}</div></div>
        <div class="detail-kv"><span>Entità</span><div>${escapeHtml(meta.entityName || meta.entityId || '—')}</div></div>
        <div class="detail-kv"><span>Conversation ID</span><div class="mono">${escapeHtml(meta.convId || '—')}</div></div>
      </div>
      ${meta.description ? `<div class="alert alert-info" style="margin-bottom: 12px;"><span>${escapeHtml(meta.description)}</span></div>` : ''}
      <div style="margin-bottom: 8px; font-weight: 700; font-size: 13px;">Payload JSON</div>
      <pre class="json-pre">${escapeHtml(JSON.stringify(meta.raw, null, 2))}</pre>
    `;
    $('detailModal').classList.remove('hidden');
  }

  function renderTable(list) {
    const tbody = $('opsTbody');
    tbody.textContent = '';

    if (!list.length) {
      $('opsTableWrap').classList.add('hidden');
      $('opsEmptyState').classList.remove('hidden');
      return;
    }

    $('opsTableWrap').classList.remove('hidden');
    $('opsEmptyState').classList.add('hidden');

    list
      .slice()
      .sort((a, b) => new Date(b.timestamp || 0) - new Date(a.timestamp || 0))
      .forEach((m) => {
        const tr = document.createElement('tr');
        const msgText = m.message || m.description || '';

        tr.innerHTML = `
          <td><div class="date-main">${escapeHtml(fmtDate(m.timestamp))}</div></td>
          <td>
            <div><strong class="mono">${escapeHtml(m.defId || '—')}</strong></div>
            <div class="date-sub">${escapeHtml(m.category)}</div>
          </td>
          <td>
            <div>${escapeHtml(m.entityName || '—')}</div>
            <div class="date-sub mono">${escapeHtml(m.entityId || m.convId || '')}</div>
          </td>
          <td><div class="helper-text" style="color:inherit;">${escapeHtml(msgText.length > 140 ? msgText.slice(0, 140) + '…' : (msgText || m.title))}</div></td>
          <td style="text-align: right;">
            <div class="action-group" style="justify-content: flex-end; flex-wrap: wrap;"></div>
          </td>
        `;

        const grp = tr.querySelector('.action-group');
        if (m.convId) {
          const btnPd = document.createElement('button');
          btnPd.type = 'button';
          btnPd.className = 'gc-btn gc-btn-secondary btn-xs';
          btnPd.textContent = 'Participant Data';
          btnPd.addEventListener('click', () => {
            window.dispatchEvent(new CustomEvent('mc:open-participant', { detail: { conversationId: m.convId } }));
          });
          grp.appendChild(btnPd);
        }
        if (m.entityId && m.entityId !== m.convId) {
          const btnAudit = document.createElement('button');
          btnAudit.type = 'button';
          btnAudit.className = 'gc-btn gc-btn-secondary btn-xs';
          btnAudit.textContent = 'Audit';
          btnAudit.addEventListener('click', () => {
            window.dispatchEvent(new CustomEvent('mc:open-audit', { detail: { guid: m.entityId } }));
          });
          grp.appendChild(btnAudit);
        }

        const btnDet = document.createElement('button');
        btnDet.type = 'button';
        btnDet.className = 'gc-btn gc-btn-secondary btn-xs';
        btnDet.textContent = 'Dettagli';
        btnDet.addEventListener('click', () => openEventDetail(m));
        grp.appendChild(btnDet);

        tbody.appendChild(tr);
      });
  }

  async function runSingleClientSearch() {
    const app = window.MultiClientApp;
    const client = app.getActiveClient();
    if (!client) {
      app.showAlert('Seleziona e connetti un cliente nella barra superiore.', 'warning');
      return;
    }

    let interval;
    try {
      interval = getInterval();
    } catch (err) {
      setStatus(err.message, 'err');
      return;
    }

    const btn = $('opsSearchBtn');
    btn.disabled = true;
    btn.textContent = 'Caricamento...';
    setStatus(`Interrogazione Operational Console su ${client.clientName}...`, 'busy');

    try {
      const defsMap = await ensureDefinitions(client);
      const rawEvents = await queryOperationalEvents(client, interval, 5);
      opsState.activeClientKey = client.key;
      opsState.events = rawEvents.map((ev) => extractEventMeta(ev, defsMap));

      populateCategories(opsState.events);
      $('opsResultSubtitle').textContent = `Cliente: ${client.clientName} (${client.region}) · Finestra: ${$('opsPeriodSel').selectedOptions[0].textContent}`;
      $('opsResultCard').classList.remove('hidden');

      applyFiltersAndRender();
      setStatus(`Caricati ${opsState.events.length} eventi.`, 'ok');
    } catch (err) {
      setStatus(`Errore: ${err.message}`, 'err');
      app.showAlert(`Errore Operational Console: ${err.message}`, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Carica Eventi';
    }
  }

  async function queryClient24hSummary(client, interval) {
    try {
      const agg = await window.MultiClientApp.clientApiFetchFor(client, '/api/v2/usage/events/aggregates/query', {
        method: 'POST',
        body: JSON.stringify({
          interval,
          groupBy: ['eventDefinitionId']
        })
      });
      const results = agg.results || [];
      let total = 0;
      const counts = {};
      results.forEach((grp) => {
        const code = (grp.group && grp.group.eventDefinitionId) || 'N/D';
        let cnt = 0;
        (grp.data || []).forEach((d) => {
          (d.metrics || []).forEach((m) => {
            cnt += Number(m.stats && m.stats.count != null ? m.stats.count : 0);
          });
        });
        if (cnt > 0) {
          total += cnt;
          counts[code] = (counts[code] || 0) + cnt;
        }
      });
      const top = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
      return { total, top };
    } catch (aggErr) {
      if (aggErr.status === 403) throw aggErr;
      // Fallback a query dettagli se aggregates non supportato
      const events = await queryOperationalEvents(client, interval, 2);
      const counts = {};
      events.forEach((ev) => {
        const code = ev.eventDefinitionId || ev.definitionId || 'N/D';
        counts[code] = (counts[code] || 0) + 1;
      });
      const top = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
      return { total: events.length, top };
    }
  }

  async function runMultiClientScan() {
    const app = window.MultiClientApp;
    const clients = app.getClients();
    if (!clients.length) {
      app.showAlert('Nessun cliente attivo disponibile nella Data Table.', 'warning');
      return;
    }

    const btn = $('opsScanAllBtn');
    btn.disabled = true;
    btn.textContent = 'Scan in corso...';
    setStatus(`Scan 24h su ${clients.length} clienti (3 in parallelo)...`, 'busy');

    const now = Date.now();
    const interval = `${new Date(now - 24 * 3600000).toISOString()}/${new Date(now).toISOString()}`;
    const tbody = $('opsMultiTbody');
    tbody.textContent = '';
    $('opsMultiCard').classList.remove('hidden');

    const rowsByKey = {};
    clients.forEach((client) => {
      const tr = document.createElement('tr');
      const envCls = (client.env || '').toLowerCase();
      tr.innerHTML = `
        <td><strong>${escapeHtml(client.clientName)}</strong></td>
        <td><span class="env-badge ${escapeHtml(envCls)}">${escapeHtml(client.env || '—')}</span></td>
        <td class="mono">${escapeHtml(client.region || '—')}</td>
        <td class="scan-count">In coda...</td>
        <td class="scan-top mono">—</td>
        <td class="scan-act"></td>
      `;
      tbody.appendChild(tr);
      rowsByKey[client.key] = tr;
    });

    let cursor = 0;
    const CONCURRENCY = Math.min(3, clients.length);

    async function worker() {
      while (cursor < clients.length) {
        const client = clients[cursor++];
        const tr = rowsByKey[client.key];
        tr.querySelector('.scan-count').textContent = 'In corso...';

        try {
          const { total, top } = await queryClient24hSummary(client, interval);
          const pill = document.createElement('span');
          pill.className = 'gc-pill ' + (total === 0 ? 'gc-pill-online' : (total < 10 ? 'gc-pill-warning' : 'gc-pill-offline'));
          pill.textContent = String(total);
          tr.querySelector('.scan-count').textContent = '';
          tr.querySelector('.scan-count').appendChild(pill);
          tr.querySelector('.scan-top').textContent = top ? `${top[0]} (${top[1]})` : '—';

          const openBtn = document.createElement('button');
          openBtn.type = 'button';
          openBtn.className = 'gc-btn gc-btn-secondary btn-xs';
          openBtn.textContent = 'Apri';
          openBtn.addEventListener('click', () => {
            app.selectClientByKey(client.key);
            $('opsPeriodSel').value = '24h';
            $('opsCustomPeriod').classList.add('hidden');
            runSingleClientSearch();
          });
          tr.querySelector('.scan-act').appendChild(openBtn);
        } catch (err) {
          const errPill = document.createElement('span');
          errPill.className = 'gc-pill gc-pill-offline';
          errPill.textContent = 'Errore';
          errPill.title = err.message;
          tr.querySelector('.scan-count').textContent = '';
          tr.querySelector('.scan-count').appendChild(errPill);
          tr.querySelector('.scan-top').textContent = err.message;
        }
      }
    }

    await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

    setStatus('Scan multi-cliente completato.', 'ok');
    btn.disabled = false;
    btn.textContent = 'Scan tutti i clienti (24h)';
  }

  function downloadBlob(content, mime, filename) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  function exportCsv() {
    if (!opsState.filtered.length) return;
    const headers = ['Timestamp', 'Code', 'Category', 'EntityName', 'EntityId', 'ConversationId', 'Message'];
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = opsState.filtered.map((m) => [
      m.timestamp, m.defId, m.category, m.entityName, m.entityId, m.convId, m.message || m.title
    ].map(esc).join(','));
    downloadBlob('\uFEFF' + [headers.join(','), ...rows].join('\r\n'), 'text/csv;charset=utf-8;', `ops_events_${opsState.activeClientKey || 'client'}.csv`);
  }

  function exportJson() {
    if (!opsState.filtered.length) return;
    downloadBlob(JSON.stringify(opsState.filtered.map((m) => m.raw), null, 2), 'application/json', `ops_events_${opsState.activeClientKey || 'client'}.json`);
  }

  function initOpsTool() {
    const now = new Date();
    $('opsPeriodTo').value = toLocalInput(now);
    $('opsPeriodFrom').value = toLocalInput(new Date(now.getTime() - 24 * 3600000));

    $('opsPeriodSel').addEventListener('change', () => {
      $('opsCustomPeriod').classList.toggle('hidden', $('opsPeriodSel').value !== 'custom');
    });

    $('opsSearchBtn').addEventListener('click', runSingleClientSearch);
    $('opsScanAllBtn').addEventListener('click', runMultiClientScan);
    $('opsCategorySel').addEventListener('change', applyFiltersAndRender);
    $('opsFilterInput').addEventListener('input', applyFiltersAndRender);
    $('opsExportCsvBtn').addEventListener('click', exportCsv);
    $('opsExportJsonBtn').addEventListener('click', exportJson);
  }

  document.addEventListener('DOMContentLoaded', initOpsTool);
})();
