(function () {
  'use strict';

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const POLL_TIMEOUT_MS = 180000;

  const PURPOSES = {
    customer: 'Cliente',
    agent: 'Agente',
    user: 'Utente',
    acd: 'Coda (ACD)',
    ivr: 'IVR',
    workflow: 'Flusso (Architect)',
    external: 'Esterno',
    voicemail: 'Voicemail',
    station: 'Stazione',
    fax: 'Fax',
    ach: 'ACH',
    manager: 'Supervisore',
    api: 'API'
  };

  const pdState = {
    running: false,
    cancel: false,
    conversation: null,
    source: '',
    userMap: {},
    queueMap: {},
    wrapupMap: {}
  };

  function $(id) {
    return document.getElementById(id);
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function el(tag, props, children) {
    const n = document.createElement(tag);
    if (props) {
      Object.keys(props).forEach((k) => {
        if (k === 'class') n.className = props[k];
        else if (k === 'text') n.textContent = props[k];
        else n.setAttribute(k, props[k]);
      });
    }
    (children || []).forEach((c) => {
      if (c != null) n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return n;
  }

  function setStatus(text, kind) {
    const s = $('pdJobStatus');
    s.textContent = text;
    s.className = 'pd-status' + (kind ? ` ${kind}` : '');
  }

  function fmtDate(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    return isNaN(d) ? String(iso) : d.toLocaleString('it-IT');
  }

  function fmtDuration(ms) {
    if (ms == null || isNaN(ms) || ms < 0) return '—';
    const s = Math.round(ms / 1000);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    return (h ? `${h}h ` : '') + (h || m ? `${m}m ` : '') + `${sec}s`;
  }

  function daysInterval(fromDaysAgo, toDaysAgo) {
    const now = Date.now();
    const to = new Date(now - toDaysAgo * 86400000);
    const from = new Date(now - fromDaysAgo * 86400000);
    return `${from.toISOString()}/${to.toISOString()}`;
  }

  function getConfiguredInterval() {
    const sel = $('pdPeriodSel').value;
    if (sel === 'auto') return null;
    if (sel === 'custom') {
      const from = new Date($('pdPeriodFrom').value);
      const to = new Date($('pdPeriodTo').value);
      if (isNaN(from) || isNaN(to)) throw new Error('Compila le date Da / A del periodo personalizzato.');
      if (from >= to) throw new Error('La data "Da" deve precedere la data "A".');
      return `${from.toISOString()}/${to.toISOString()}`;
    }
    const [toDays, fromDays] = sel.split('-').map(Number);
    return daysInterval(fromDays, toDays);
  }

  function checkCancel() {
    if (pdState.cancel) {
      const e = new Error('Ricerca annullata');
      e.cancelled = true;
      throw e;
    }
  }

  function hasAnyAttributes(conv) {
    return (conv.participants || []).some((p) => p.attributes && Object.keys(p.attributes).length > 0);
  }

  // Normalizza la risposta di GET /api/v2/conversations/{id} nel formato analytics-like
  function normalizeRealtimeConversation(raw) {
    let firstDirection = '';
    const participants = (raw.participants || []).map((p) => {
      const sessions = [];
      const wrapup = p.wrapup || {};
      const pDisconnect = p.disconnectType || '';
      const pQueueId = p.queueId || (p.queue && p.queue.id) || null;
      const pQueueName = p.queueName || (p.queue && p.queue.name) || '';

      ['calls', 'chats', 'emails', 'messages', 'callbacks', 'videos'].forEach((mediaListKey) => {
        (p[mediaListKey] || []).forEach((m) => {
          if (!firstDirection && m.direction) firstDirection = m.direction;
          const mWrap = m.wrapup || {};
          sessions.push({
            mediaType: mediaListKey.replace(/s$/, ''),
            direction: m.direction || '',
            ani: m.self && m.self.addressNormalized ? m.self.addressNormalized : (p.ani || ''),
            dnis: m.other && m.other.addressNormalized ? m.other.addressNormalized : (p.dnis || ''),
            remote: (m.other && (m.other.name || m.other.addressDisplayable)) || '',
            segments: [{
              segmentStart: m.connectedTime || m.startHoldTime || p.startTime,
              segmentEnd: m.disconnectedTime || p.endTime,
              queueId: pQueueId,
              disconnectType: m.disconnectType || pDisconnect,
              wrapUpCode: mWrap.code || wrapup.code || '',
              wrapUpName: mWrap.name || wrapup.name || '',
              wrapUpNote: mWrap.notes || wrapup.notes || '',
              wrapUpTags: mWrap.tags || wrapup.tags || []
            }]
          });
        });
      });
      if (!sessions.length && (p.startTime || p.endTime || pQueueId || pDisconnect || wrapup.code || wrapup.name)) {
        sessions.push({
          mediaType: p.mediaType || '',
          direction: '',
          ani: p.ani || '',
          dnis: p.dnis || '',
          segments: [{
            segmentStart: p.startTime,
            segmentEnd: p.endTime,
            queueId: pQueueId,
            disconnectType: pDisconnect,
            wrapUpCode: wrapup.code || '',
            wrapUpName: wrapup.name || '',
            wrapUpNote: wrapup.notes || '',
            wrapUpTags: wrapup.tags || []
          }]
        });
      }

      return {
        participantId: p.id,
        participantName: p.name || p.participantName || '',
        purpose: p.purpose,
        userId: p.userId || (p.user && p.user.id) || '',
        queueName: pQueueName,
        disconnectType: pDisconnect,
        attributes: p.attributes || {},
        sessions
      };
    });

    const startCandidates = [raw.startTime].concat((raw.participants || []).map((p) => p.startTime)).filter(Boolean).sort();
    const firstStart = startCandidates[0] || null;
    return {
      conversationId: raw.id,
      externalTag: raw.externalTag || '',
      conversationStart: firstStart,
      conversationEnd: raw.endTime || null,
      originatingDirection: raw.originatingDirection || firstDirection || '',
      participants,
      _rawRealtime: raw
    };
  }

  async function fetchRealtime(convId) {
    setStatus('Step 1: Ricerca immediata (Real-time API)...', 'busy');
    const raw = await window.MultiClientApp.clientApiFetch(`/api/v2/conversations/${encodeURIComponent(convId)}`);
    return normalizeRealtimeConversation(raw);
  }

  // Query sincrona su ultimi 30 gg (copre chiamate chiuse oggi / intra-day prima che il Data Lake consolidi)
  async function fetchAnalyticsSync30Days(convId) {
    setStatus('Step 2: Ricerca sincrona ultimi 30 giorni...', 'busy');
    const res = await window.MultiClientApp.clientApiFetch('/api/v2/analytics/conversations/details/query', {
      method: 'POST',
      body: JSON.stringify({
        interval: daysInterval(30, 0),
        paging: { pageSize: 10, pageNumber: 1 },
        conversationFilters: [{
          type: 'and',
          predicates: [{ type: 'dimension', dimension: 'conversationId', operator: 'matches', value: convId }]
        }]
      })
    });
    const list = res.conversations || [];
    return list.find((c) => String(c.conversationId).toLowerCase() === convId.toLowerCase()) || null;
  }

  async function fetchAnalyticsJob(convId, interval, label = '') {
    const api = window.MultiClientApp.clientApiFetch;
    setStatus(`Step 3: Creazione job storico ${label}...`, 'busy');

    const job = await api('/api/v2/analytics/conversations/details/jobs', {
      method: 'POST',
      body: JSON.stringify({
        interval,
        order: 'asc',
        conversationFilters: [{
          type: 'and',
          predicates: [{ type: 'dimension', dimension: 'conversationId', operator: 'matches', value: convId }]
        }]
      })
    });

    const jobId = job && job.jobId;
    if (!jobId) throw new Error('Risposta Analytics senza jobId.');

    const started = Date.now();
    let tries = 0;
    while (true) {
      checkCancel();
      const j = await api(`/api/v2/analytics/conversations/details/jobs/${encodeURIComponent(jobId)}`);
      const st = (j && j.state) || '';
      const secs = Math.round((Date.now() - started) / 1000);
      setStatus(`Job storico ${label} (${jobId.slice(0, 8)}...) — stato: ${st} (${secs}s)`, 'busy');

      if (st === 'FULFILLED') break;
      if (st === 'FAILED' || st === 'CANCELLED' || st === 'EXPIRED') {
        throw new Error(`Job terminato con stato ${st}${j.errorMessage ? `: ${j.errorMessage}` : ''}`);
      }
      if (Date.now() - started > POLL_TIMEOUT_MS) {
        throw new Error(`Timeout job Analytics dopo ${POLL_TIMEOUT_MS / 1000}s (stato: ${st}).`);
      }
      tries++;
      await sleep(tries < 10 ? 2000 : 4000);
    }

    setStatus('Lettura risultati Job storico...', 'busy');
    const found = [];
    let cursor = null;
    let pages = 0;
    do {
      checkCancel();
      const q = `?pageSize=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const r = await api(`/api/v2/analytics/conversations/details/jobs/${encodeURIComponent(jobId)}/results${q}`);
      (r.conversations || []).forEach((c) => found.push(c));
      cursor = r.cursor || null;
      pages++;
    } while (cursor && pages < 50);

    return found.find((c) => String(c.conversationId).toLowerCase() === convId.toLowerCase()) || null;
  }

  async function runSearch() {
    if (pdState.running) return;
    const app = window.MultiClientApp;
    const client = app.getActiveClient();
    if (!client) {
      app.showAlert('Seleziona un cliente dalla barra superiore prima di cercare.', 'warning');
      return;
    }

    const convId = $('pdConvId').value.trim();
    if (!UUID_RE.test(convId)) {
      setStatus('Conversation ID non valido (atteso UUID).', 'err');
      return;
    }

    const mode = $('pdModeSel').value;
    let customInterval = null;
    if (mode !== 'realtime') {
      try {
        customInterval = getConfiguredInterval();
      } catch (err) {
        setStatus(err.message, 'err');
        return;
      }
    }

    pdState.running = true;
    pdState.cancel = false;
    $('pdSearchBtn').disabled = true;
    $('pdCancelBtn').classList.remove('hidden');
    $('pdResultCard').classList.add('hidden');
    pdState.conversation = null;

    try {
      let conv = null;
      let source = '';
      let derivedInterval = null;

      // 1. Real-time API (entro ~60gg)
      if (mode === 'realtime' || mode === 'auto') {
        try {
          const rtConv = await fetchRealtime(convId);
          if (mode === 'realtime' || hasAnyAttributes(rtConv)) {
            conv = rtConv;
            source = 'Real-time API';
          } else if (rtConv.conversationStart) {
            // Risposta senza attributes: usa startTime per costruire lo slot del Job
            const stMs = new Date(rtConv.conversationStart).getTime();
            if (!isNaN(stMs)) {
              derivedInterval = `${new Date(stMs - 3600000).toISOString()}/${new Date(stMs + 48 * 3600000).toISOString()}`;
            }
          }
        } catch (rtErr) {
          if (mode === 'realtime') throw rtErr;
        }
      }

      // 2. Sync Analytics Query (ultimi 30 giorni)
      if (!conv && mode === 'auto' && !derivedInterval) {
        checkCancel();
        try {
          const syncConv = await fetchAnalyticsSync30Days(convId);
          if (syncConv) {
            conv = syncConv;
            source = 'Analytics Sync (ultimi 30 gg)';
          }
        } catch {
          // Procedi col job asincrono se sync fallisce
        }
      }

      // 3. Analytics Details Job (storico)
      if (!conv && (mode === 'analytics' || mode === 'auto')) {
        checkCancel();
        if (derivedInterval) {
          conv = await fetchAnalyticsJob(convId, derivedInterval, '(slot da startTime)');
          if (conv) source = 'Analytics Details Job (slot automatico)';
        } else if (customInterval) {
          conv = await fetchAnalyticsJob(convId, customInterval, '');
          if (conv) source = 'Analytics Details Job';
        } else {
          // Scansione automatica finestre storiche
          const windows = [
            { label: '30–180 gg fa', interval: daysInterval(180, 30) },
            { label: '180–365 gg fa', interval: daysInterval(365, 180) }
          ];
          for (const w of windows) {
            checkCancel();
            conv = await fetchAnalyticsJob(convId, w.interval, w.label);
            if (conv) {
              source = `Analytics Details Job (${w.label})`;
              break;
            }
          }
        }
      }

      if (!conv) {
        setStatus('Nessuna conversazione trovata negli ultimi 365 giorni (usa "Opzioni avanzate" per periodi > 1 anno).', 'err');
        return;
      }

      pdState.conversation = conv;
      pdState.source = source;
      setStatus('Risoluzione nomi code, utenti e wrap-up...', 'busy');
      const uIds = [];
      const qIds = [];
      const wIds = [];
      (conv.participants || []).forEach((p) => {
        if (p.userId) uIds.push(p.userId);
        (p.sessions || []).forEach((s) => (s.segments || []).forEach((seg) => {
          if (seg.queueId) qIds.push(seg.queueId);
          if (seg.wrapUpCode && !seg.wrapUpName && UUID_RE.test(seg.wrapUpCode)) wIds.push(seg.wrapUpCode);
        }));
      });
      const [uMap, qMap, wMap] = await Promise.all([
        app.resolveUserNames(client, uIds),
        app.resolveQueueNames(client, qIds),
        app.resolveWrapupNames(client, wIds)
      ]);
      pdState.userMap = uMap || {};
      pdState.queueMap = qMap || {};
      pdState.wrapupMap = wMap || {};

      setStatus(`Conversazione trovata (${source}).`, 'ok');
      renderResult();
    } catch (e) {
      if (e.cancelled) {
        setStatus('Ricerca annullata.', '');
      } else {
        setStatus(`Errore: ${e.message}`, 'err');
        app.showAlert(`Errore Analisi Interazione: ${e.message}`, 'error');
      }
    } finally {
      pdState.running = false;
      $('pdSearchBtn').disabled = false;
      $('pdCancelBtn').classList.add('hidden');
    }
  }

  // =========================================================================
  // RENDERING RISULTATI
  // =========================================================================
  function attrEntries(p) {
    const a = p.attributes || {};
    return Object.keys(a).sort((x, y) => x.localeCompare(y)).map((k) => [k, a[k]]);
  }

  function purposeLabel(p) {
    return PURPOSES[p] || p || 'sconosciuto';
  }

  function purposeClass(p) {
    return ['customer', 'agent', 'user', 'acd', 'ivr', 'workflow'].includes(p) ? p : 'other';
  }

  function highlight(text, term) {
    const frag = document.createDocumentFragment();
    if (!term) {
      frag.appendChild(document.createTextNode(text));
      return frag;
    }
    const lower = text.toLowerCase();
    let i = 0;
    let idx;
    while ((idx = lower.indexOf(term, i)) !== -1) {
      if (idx > i) frag.appendChild(document.createTextNode(text.slice(i, idx)));
      frag.appendChild(el('mark', { text: text.slice(idx, idx + term.length) }));
      i = idx + term.length;
    }
    if (i < text.length) frag.appendChild(document.createTextNode(text.slice(i)));
    return frag;
  }

  function valueNode(v, term) {
    const s = v == null ? '' : String(v);
    const t = s.trim();
    if (t && (t[0] === '{' || t[0] === '[')) {
      try {
        const pretty = JSON.stringify(JSON.parse(t), null, 2);
        const pre = el('pre');
        pre.appendChild(highlight(pretty, term));
        return pre;
      } catch {}
    }
    return highlight(s, term);
  }

  function matches(k, v, term) {
    if (!term) return true;
    return String(k).toLowerCase().includes(term) || String(v == null ? '' : v).toLowerCase().includes(term);
  }

  function participantRange(p) {
    let min = null;
    let max = null;
    (p.sessions || []).forEach((s) => (s.segments || []).forEach((seg) => {
      if (seg.segmentStart && (!min || seg.segmentStart < min)) min = seg.segmentStart;
      if (seg.segmentEnd && (!max || seg.segmentEnd > max)) max = seg.segmentEnd;
    }));
    return { start: min, end: max };
  }

  function sessionLines(p) {
    const lines = [];
    (p.sessions || []).forEach((s) => {
      const parts = [];
      if (s.mediaType) parts.push(s.mediaType);
      if (s.direction) parts.push(s.direction);
      let line = parts.join(' · ');
      if (s.ani || s.dnis) line += `${line ? ' · ' : ''}${s.ani || '?'} → ${s.dnis || '?'}`;
      if (s.flow && s.flow.flowName) line += `${line ? ' · ' : ''}flow: ${s.flow.flowName}`;
      if (line) lines.push(line);
    });
    const queues = [];
    (p.sessions || []).forEach((s) => (s.segments || []).forEach((seg) => {
      if (seg.queueId && !queues.includes(seg.queueId)) queues.push(seg.queueId);
    }));
    if (queues.length) {
      const qLabels = queues.map((qid) => {
        const q = pdState.queueMap[qid];
        return q && q.name ? `${q.name} (${qid})` : qid;
      });
      lines.push(`Code: ${qLabels.join(', ')}`);
    }
    return lines;
  }

  const MEDIA_LABELS = {
    voice: 'Call',
    call: 'Call',
    chat: 'Chat',
    email: 'Email',
    message: 'Message',
    callback: 'Callback',
    video: 'Video',
    cobrowse: 'Co-browse',
    screenshare: 'Screen Share'
  };

  function mediaTypeLabel(m) {
    if (!m) return '';
    const k = String(m).toLowerCase();
    return MEDIA_LABELS[k] || (k.charAt(0).toUpperCase() + k.slice(1));
  }

  function formatCamelOrSlug(v) {
    if (!v) return '';
    const s = String(v).trim();
    if (!s) return '';
    return s
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .replace(/[_-]+/g, ' ')
      .replace(/\b\w/g, (ch) => ch.toUpperCase());
  }

  function participantDisconnectReason(p) {
    let reason = '';
    (p.sessions || []).forEach((s) => (s.segments || []).forEach((seg) => {
      if (seg.disconnectType) reason = seg.disconnectType;
    }));
    return formatCamelOrSlug(reason || p.disconnectType || '');
  }

  function participantDisplayName(p, fallbackDirection) {
    if (p.userId && pdState.userMap[p.userId] && pdState.userMap[p.userId].name) {
      return pdState.userMap[p.userId].name;
    }
    if (p.participantName) return p.participantName;
    for (const s of (p.sessions || [])) {
      if (s.remoteNameDisplayable) return s.remoteNameDisplayable;
      if (s.remote) return s.remote;
      if (fallbackDirection === 'inbound' && s.ani) return s.ani;
      if (fallbackDirection === 'outbound' && s.dnis) return s.dnis;
      if (s.ani) return s.ani;
      if (s.dnis) return s.dnis;
    }
    return purposeLabel(p.purpose);
  }

  function participantWrapups(p) {
    const out = [];
    const seen = new Set();
    (p.sessions || []).forEach((s) => (s.segments || []).forEach((seg) => {
      const code = seg.wrapUpCode || '';
      const resolved = seg.wrapUpName || (pdState.wrapupMap[code] && pdState.wrapupMap[code].name) || '';
      const note = seg.wrapUpNote || '';
      const tags = Array.isArray(seg.wrapUpTags) ? seg.wrapUpTags.filter(Boolean) : [];
      if (!code && !resolved && !note && !tags.length) return;
      const key = `${code}|${resolved}|${note}|${tags.join(',')}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({
        code,
        label: resolved || code || '—',
        note,
        tags
      });
    }));
    return out;
  }

  function extractInteractionMeta(conv) {
    const parts = conv.participants || [];
    const mediaTypes = [];
    const queues = [];
    let dir = conv.originatingDirection || '';

    parts.forEach((p) => {
      (p.sessions || []).forEach((s) => {
        const ml = mediaTypeLabel(s.mediaType);
        if (ml && !mediaTypes.includes(ml)) mediaTypes.push(ml);
        if (!dir && s.direction) dir = s.direction;
        (s.segments || []).forEach((seg) => {
          if (seg.queueId) {
            const q = pdState.queueMap[seg.queueId];
            const qLabel = (q && q.name) || p.queueName || seg.queueId;
            if (qLabel && !queues.includes(qLabel)) queues.push(qLabel);
          }
        });
      });
      if (!queues.length && p.queueName && !queues.includes(p.queueName)) {
        queues.push(p.queueName);
      }
    });

    const dirLower = String(dir || '').toLowerCase();
    const internalParticipants = [];
    const externalParticipants = [];
    const wrapups = [];

    parts.forEach((p) => {
      const name = participantDisplayName(p, dirLower);
      const disconnectReason = participantDisconnectReason(p);

      if (p.purpose === 'agent' || p.purpose === 'user') {
        internalParticipants.push({ name, disconnectReason });
      } else if (p.purpose === 'customer' || p.purpose === 'external') {
        externalParticipants.push({ name, disconnectReason });
      }

      participantWrapups(p).forEach((w) => {
        wrapups.push({
          participantName: name,
          label: w.label,
          code: w.code,
          note: w.note,
          tags: w.tags
        });
      });
    });

    return {
      interactionType: mediaTypes.length ? mediaTypes.join(', ') : '—',
      direction: dir ? formatCamelOrSlug(dir) : '—',
      queues: queues.length ? queues.join(', ') : '—',
      externalTag: conv.externalTag || '',
      internalParticipants,
      externalParticipants,
      wrapups
    };
  }

  function makeSummaryItem(label, value, copyValue) {
    const valChildren = [el('span', { text: String(value || '—') })];
    if (copyValue) {
      const btn = el('button', {
        type: 'button',
        class: 'pd-copy-inline',
        title: `Copia ${label}`,
        'aria-label': `Copia ${label}`,
        text: 'Copia'
      });
      btn.addEventListener('click', () => copyText(String(copyValue), `${label} copiato.`));
      valChildren.push(btn);
    }
    return el('div', { class: 'item' }, [
      el('div', { class: 'k', text: label }),
      el('div', { class: copyValue ? 'v v-row' : 'v' }, valChildren)
    ]);
  }

  function renderParticipantSummaryList(entries) {
    if (!entries.length) return el('div', { class: 'pd-info-empty', text: '—' });
    const list = el('div', { class: 'pd-info-list' });
    entries.forEach((entry) => {
      const children = [el('div', { class: 'pd-info-main', text: entry.name })];
      if (entry.disconnectReason) {
        children.push(el('div', { class: 'pd-info-sub', text: `Disconnect Reason: ${entry.disconnectReason}` }));
      }
      list.appendChild(el('div', { class: 'pd-info-entry' }, children));
    });
    return list;
  }

  function renderSummary(conv) {
    const parts = conv.participants || [];
    const withData = parts.filter((p) => attrEntries(p).length > 0).length;
    const dur = (conv.conversationStart && conv.conversationEnd)
      ? fmtDuration(new Date(conv.conversationEnd) - new Date(conv.conversationStart))
      : '—';
    const meta = extractInteractionMeta(conv);

    const box = $('pdSummary');
    box.textContent = '';
    box.appendChild(makeSummaryItem('Tipo Interazione', meta.interactionType));
    box.appendChild(makeSummaryItem('Interaction ID', conv.conversationId, conv.conversationId));
    box.appendChild(makeSummaryItem('External Tag', meta.externalTag || '—', meta.externalTag || null));
    box.appendChild(makeSummaryItem('Direzione', meta.direction));
    box.appendChild(makeSummaryItem('Coda', meta.queues));
    box.appendChild(makeSummaryItem('Inizio', fmtDate(conv.conversationStart)));
    box.appendChild(makeSummaryItem('Fine', fmtDate(conv.conversationEnd)));
    box.appendChild(makeSummaryItem('Durata', dur));
    box.appendChild(makeSummaryItem('Partecipanti', `${parts.length} (${withData} con participant data)`));

    const sections = $('pdHeaderSections');
    sections.textContent = '';

    const participantsBox = el('div', { class: 'pd-info-box' }, [
      el('div', { class: 'pd-info-title', text: 'Partecipanti & Disconnect Reason' }),
      el('div', { class: 'pd-info-row' }, [
        el('div', { class: 'pd-info-label', text: 'Internal Participant(s)' }),
        renderParticipantSummaryList(meta.internalParticipants)
      ]),
      el('div', { class: 'pd-info-row' }, [
        el('div', { class: 'pd-info-label', text: 'External Participant(s)' }),
        renderParticipantSummaryList(meta.externalParticipants)
      ])
    ]);

    const wrapupBox = el('div', { class: 'pd-info-box' }, [
      el('div', { class: 'pd-info-title', text: 'Wrap-up Information' })
    ]);
    if (meta.wrapups.length) {
      meta.wrapups.forEach((w) => {
        wrapupBox.appendChild(el('div', { class: 'pd-info-row' }, [
          el('div', { class: 'pd-info-label', text: 'Name' }),
          el('div', { class: 'pd-info-main', text: w.participantName })
        ]));
        const codeChildren = [el('div', { class: 'pd-info-main mono', text: w.label })];
        if (w.note) codeChildren.push(el('div', { class: 'pd-info-sub', text: `Note: ${w.note}` }));
        if (w.tags && w.tags.length) codeChildren.push(el('div', { class: 'pd-info-sub', text: `Tag: ${w.tags.join(', ')}` }));
        wrapupBox.appendChild(el('div', { class: 'pd-info-row' }, [
          el('div', { class: 'pd-info-label', text: 'Code' }),
          el('div', { class: 'pd-info-list' }, codeChildren)
        ]));
      });
    } else {
      wrapupBox.appendChild(el('div', { class: 'pd-info-empty', text: 'Nessun wrap-up registrato.' }));
    }

    sections.appendChild(participantsBox);
    sections.appendChild(wrapupBox);
    sections.classList.remove('hidden');
  }

  function renderParticipants() {
    const conv = pdState.conversation;
    const box = $('pdParticipants');
    box.textContent = '';
    if (!conv) return;

    const term = $('pdFilterInput').value.trim().toLowerCase();
    const only = $('pdOnlyWithData').checked;
    const view = $('pdViewSel').value;
    const parts = conv.participants || [];

    const rows = [];
    let shown = 0;

    parts.forEach((p) => {
      const all = attrEntries(p);
      const entries = all.filter(([k, v]) => matches(k, v, term));
      if (only && all.length === 0) return;
      if (term && entries.length === 0) return;
      shown++;

      const label = p.participantName || purposeLabel(p.purpose);
      entries.forEach(([k, v]) => rows.push({ who: label, purpose: p.purpose, key: k, value: v }));
      if (view === 'table') return;

      const range = participantRange(p);
      const head = el('div', { class: 'pd-head' }, [
        el('span', { class: `pd-role-pill ${purposeClass(p.purpose)}`, text: purposeLabel(p.purpose) }),
        el('span', { class: 'pd-pname', text: p.participantName || '(senza nome)' }),
        el('span', { class: 'pd-spacer' })
      ]);

      if (all.length) {
        const copyBtn = el('button', { type: 'button', class: 'gc-btn gc-btn-secondary btn-sm', text: 'Copia attributi' });
        copyBtn.addEventListener('click', () => copyText(JSON.stringify(p.attributes, null, 2), `Attributi di ${label} copiati.`));
        head.appendChild(copyBtn);
      }

      const meta = el('div', { class: 'pd-meta' });
      meta.appendChild(el('div', { text: `Participant ID: ${p.participantId || '—'}` }));
      if (p.userId) {
        const u = pdState.userMap[p.userId];
        const uLabel = u && u.name ? `${u.name}${u.email ? ` <${u.email}>` : ''} (${p.userId})` : p.userId;
        meta.appendChild(el('div', { text: `Utente: ${uLabel}` }));
      }
      if (range.start) meta.appendChild(el('div', { text: `Attivo dal ${fmtDate(range.start)}${range.end ? ` al ${fmtDate(range.end)}` : ''}` }));
      const disc = participantDisconnectReason(p);
      if (disc) meta.appendChild(el('div', { text: `Disconnect Reason: ${disc}` }));
      const wraps = participantWrapups(p);
      if (wraps.length) {
        meta.appendChild(el('div', { text: `Wrap-up: ${wraps.map((w) => w.label + (w.note ? ` (${w.note})` : '')).join(', ')}` }));
      }
      sessionLines(p).forEach((l) => meta.appendChild(el('div', { text: l })));

      const card = el('div', { class: 'pd-card' }, [head, meta]);

      if (entries.length) {
        const tbody = el('tbody');
        entries.forEach(([k, v]) => {
          const kt = el('td', { class: 'key' });
          kt.appendChild(highlight(k, term));
          const vt = el('td', { class: 'val' });
          vt.appendChild(valueNode(v, term));
          tbody.appendChild(el('tr', null, [kt, vt]));
        });
        card.appendChild(el('table', { class: 'pd-attr-table' }, [
          el('thead', null, [el('tr', null, [el('th', { text: 'Attributo' }), el('th', { text: 'Valore' })])]),
          tbody
        ]));
      } else {
        card.appendChild(el('div', { class: 'pd-empty', text: 'Nessun participant data per questo partecipante.' }));
      }
      box.appendChild(card);
    });

    if (view === 'table') {
      if (rows.length) {
        const tbody = el('tbody');
        rows.forEach((r) => {
          const wt = el('td', null, [
            el('span', { class: `pd-role-pill ${purposeClass(r.purpose)}`, text: purposeLabel(r.purpose) }),
            ` ${r.who}`
          ]);
          const kt = el('td', { class: 'key' });
          kt.appendChild(highlight(r.key, term));
          const vt = el('td', { class: 'val' });
          vt.appendChild(valueNode(r.value, term));
          tbody.appendChild(el('tr', null, [wt, kt, vt]));
        });
        box.appendChild(el('table', { class: 'pd-attr-table' }, [
          el('thead', null, [el('tr', null, [el('th', { text: 'Partecipante' }), el('th', { text: 'Attributo' }), el('th', { text: 'Valore' })])]),
          tbody
        ]));
      } else {
        box.appendChild(el('div', { class: 'pd-empty', text: term ? 'Nessun attributo corrisponde al filtro.' : 'Nessun participant data in questa conversazione.' }));
      }
    } else if (!shown) {
      box.appendChild(el('div', { class: 'pd-empty', text: term ? 'Nessun partecipante corrisponde al filtro.' : 'Nessun partecipante da mostrare.' }));
    }
  }

  function renderResult() {
    const conv = pdState.conversation;
    const client = window.MultiClientApp.getActiveClient();
    $('pdSourceLabel').textContent = `Fonte: ${pdState.source} · Cliente: ${client ? client.clientName : '—'}`;
    if (client && client.region) {
      $('pdOpenGenesysLink').href = `https://apps.${client.region}/directory/#/engage/admin/interactions/${encodeURIComponent(conv.conversationId)}`;
      $('pdOpenGenesysLink').classList.remove('hidden');
    } else {
      $('pdOpenGenesysLink').classList.add('hidden');
    }

    renderSummary(conv);
    renderParticipants();
    $('pdRawJson').textContent = JSON.stringify(conv, null, 2);
    $('pdResultCard').classList.remove('hidden');
    $('pdResultCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  async function copyText(text, okMsg) {
    try {
      await navigator.clipboard.writeText(text);
      window.MultiClientApp.showAlert(okMsg, 'success');
    } catch {
      window.MultiClientApp.showAlert('Copia negli appunti non riuscita.', 'warning');
    }
  }

  function downloadJson() {
    if (!pdState.conversation) return;
    const blob = new Blob([JSON.stringify(pdState.conversation, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `conversation-${pdState.conversation.conversationId}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  function pad(n) {
    return String(n).padStart(2, '0');
  }

  function toLocalInput(d) {
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function initParticipantTool() {
    const now = new Date();
    $('pdPeriodTo').value = toLocalInput(now);
    $('pdPeriodFrom').value = toLocalInput(new Date(now.getTime() - 7 * 86400000));

    $('pdModeSel').addEventListener('change', () => {
      const isRt = $('pdModeSel').value === 'realtime';
      $('pdPeriodWrap').classList.toggle('hidden', isRt);
      if (isRt) $('pdCustomPeriod').classList.add('hidden');
      else $('pdCustomPeriod').classList.toggle('hidden', $('pdPeriodSel').value !== 'custom');
    });

    $('pdPeriodSel').addEventListener('change', () => {
      $('pdCustomPeriod').classList.toggle('hidden', $('pdPeriodSel').value !== 'custom');
    });

    $('pdSearchBtn').addEventListener('click', runSearch);
    $('pdConvId').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') runSearch();
    });
    $('pdCancelBtn').addEventListener('click', () => {
      pdState.cancel = true;
    });

    $('pdFilterInput').addEventListener('input', renderParticipants);
    $('pdViewSel').addEventListener('change', renderParticipants);
    $('pdOnlyWithData').addEventListener('change', renderParticipants);

    $('pdCopyJsonBtn').addEventListener('click', () => {
      if (pdState.conversation) copyText(JSON.stringify(pdState.conversation, null, 2), 'JSON della conversazione copiato.');
    });
    $('pdDownloadJsonBtn').addEventListener('click', downloadJson);

    window.addEventListener('mc:open-participant', (e) => {
      const convId = e.detail && e.detail.conversationId;
      if (!convId) return;
      $('pdConvId').value = convId;
      window.MultiClientApp.switchTab('tab-participant');
      runSearch();
    });
  }

  document.addEventListener('DOMContentLoaded', initParticipantTool);
})();
