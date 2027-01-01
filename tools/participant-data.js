(function () {
  'use strict';

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const UUID_EXTRACT_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
  const POLL_TIMEOUT_MS = 180000;

  function extractConversationGuid(raw) {
    const s = String(raw || '').trim();
    const m = s.match(UUID_EXTRACT_RE);
    return m ? m[0] : s;
  }

  const PURPOSES = {
    customer: 'Cliente',
    agent: 'Agente',
    user: 'Utente',
    acd: 'Coda (ACD)',
    ivr: 'IVR',
    workflow: 'Flusso (Architect)',
    bot: 'Bot',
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
    searchGen: 0,
    guideGen: 0,
    compareGen: 0,
    transcriptGen: 0,
    jsonPrettyCache: new Map(),
    conversation: null,
    source: '',
    userMap: {},
    queueMap: {},
    wrapupMap: {},
    skillMap: {},
    skillCacheByClient: {},
    baseline: null,
    diffTarget: null,
    journeyView: 'step',
    ganttScaleMode: 'auto',
    selectedParticipantId: null,
    overwriteMap: {}
  };

  function getParticipantKey(p, idx) {
    return (p && p.participantId) ? p.participantId : `idx-${idx + 1}`;
  }

  function extractSkillIds(rawVal) {
    if (rawVal == null) return [];
    const matches = String(rawVal).match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi);
    return matches ? Array.from(new Set(matches.map((x) => x.toLowerCase()))) : [];
  }

  async function resolveSkillNames(client, ids = []) {
    if (!client) return {};
    if (!pdState.skillCacheByClient[client.key]) pdState.skillCacheByClient[client.key] = {};
    const cache = pdState.skillCacheByClient[client.key];
    const missing = Array.from(new Set(ids.filter((id) => id && UUID_RE.test(id) && !cache[id.toLowerCase()])));

    await Promise.all(missing.map(async (id) => {
      try {
        const sk = await window.MultiClientApp.clientApiFetchFor(client, `/api/v2/routing/skills/${encodeURIComponent(id)}`);
        if (sk && sk.id) cache[sk.id.toLowerCase()] = sk;
      } catch (err) {
        if (err && err.status !== 404) {
          console.warn(`Skill lookup failed (${id}):`, err.message);
        }
      }
    }));
    return cache;
  }

  function collectConversationSkillIds(conv) {
    const ids = [];
    (conv.participants || []).forEach((p) => {
      const attrs = p.attributes || {};
      Object.keys(attrs).forEach((k) => {
        if (k.toLowerCase() === 'ivr.skills') {
          extractSkillIds(attrs[k]).forEach((id) => {
            if (!ids.includes(id)) ids.push(id);
          });
        }
      });
    });
    return ids;
  }

  function formatResolvedSkills(rawVal) {
    const ids = extractSkillIds(rawVal);
    if (!ids.length) return [];
    return ids.map((id) => {
      const sk = pdState.skillMap[id];
      return sk && sk.name ? { id, name: sk.name } : { id, name: '' };
    });
  }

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

      let participantWrapupEmitted = false;
      ['calls', 'chats', 'emails', 'messages', 'callbacks', 'videos'].forEach((mediaListKey) => {
        (p[mediaListKey] || []).forEach((m) => {
          if (!firstDirection && m.direction) firstDirection = m.direction;
          const mWrap = m.wrapup || {};
          const mSegments = [];
          const mDisc = m.disconnectType || pDisconnect;
          const wCode = mWrap.code || wrapup.code || '';
          const wName = mWrap.name || wrapup.name || '';
          const wNote = mWrap.notes || wrapup.notes || '';
          const wTags = mWrap.tags || wrapup.tags || [];

          if (p.startTime && m.connectedTime && new Date(m.connectedTime) > new Date(p.startTime)) {
            mSegments.push({
              segmentType: 'alert',
              segmentStart: p.startTime,
              segmentEnd: m.connectedTime,
              queueId: pQueueId
            });
          }

          if (m.startHoldTime && m.endHoldTime) {
            mSegments.push({
              segmentType: 'interact',
              segmentStart: m.connectedTime || p.startTime,
              segmentEnd: m.startHoldTime,
              queueId: pQueueId
            });
            mSegments.push({
              segmentType: 'hold',
              segmentStart: m.startHoldTime,
              segmentEnd: m.endHoldTime,
              queueId: pQueueId
            });
            mSegments.push({
              segmentType: 'interact',
              segmentStart: m.endHoldTime,
              segmentEnd: m.disconnectedTime || p.endTime,
              queueId: pQueueId,
              disconnectType: mDisc,
              wrapUpCode: wCode,
              wrapUpName: wName,
              wrapUpNote: wNote,
              wrapUpTags: wTags
            });
          } else if (m.startHoldTime && !m.endHoldTime) {
            mSegments.push({
              segmentType: 'interact',
              segmentStart: m.connectedTime || p.startTime,
              segmentEnd: m.startHoldTime,
              queueId: pQueueId
            });
            mSegments.push({
              segmentType: 'hold',
              segmentStart: m.startHoldTime,
              segmentEnd: m.disconnectedTime || p.endTime || new Date().toISOString(),
              queueId: pQueueId,
              disconnectType: mDisc,
              wrapUpCode: wCode,
              wrapUpName: wName,
              wrapUpNote: wNote,
              wrapUpTags: wTags
            });
          } else {
            mSegments.push({
              segmentType: p.purpose === 'ivr' ? 'ivr' : (p.purpose === 'acd' ? 'acd' : 'interact'),
              segmentStart: m.connectedTime || m.startHoldTime || p.startTime,
              segmentEnd: m.disconnectedTime || p.endTime,
              queueId: pQueueId,
              disconnectType: mDisc,
              wrapUpCode: wCode,
              wrapUpName: wName,
              wrapUpNote: wNote,
              wrapUpTags: wTags
            });
          }

          if (!participantWrapupEmitted && wrapup.endTime && wrapup.durationSeconds) {
            const wEndMs = new Date(wrapup.endTime).getTime();
            if (!isNaN(wEndMs)) {
              participantWrapupEmitted = true;
              mSegments.push({
                segmentType: 'wrapup',
                segmentStart: new Date(wEndMs - wrapup.durationSeconds * 1000).toISOString(),
                segmentEnd: wrapup.endTime,
                queueId: pQueueId,
                wrapUpCode: wCode,
                wrapUpName: wName,
                wrapUpNote: wNote,
                wrapUpTags: wTags
              });
            }
          }

          const flowObj = m.flow || p.flow || null;
          sessions.push({
            mediaType: mediaListKey.replace(/s$/, ''),
            direction: m.direction || '',
            ani: m.self && m.self.addressNormalized ? m.self.addressNormalized : (p.ani || ''),
            dnis: m.other && m.other.addressNormalized ? m.other.addressNormalized : (p.dnis || ''),
            remote: (m.other && (m.other.name || m.other.addressDisplayable)) || '',
            flow: flowObj ? {
              flowId: flowObj.flowId || flowObj.id || '',
              flowName: flowObj.flowName || flowObj.name || '',
              flowType: flowObj.flowType || flowObj.type || ''
            } : undefined,
            segments: mSegments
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

    const startCandidates = [raw.startTime].concat((raw.participants || []).map((p) => p.startTime))
      .filter(Boolean)
      .sort((a, b) => (Date.parse(a) || 0) - (Date.parse(b) || 0));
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

  async function fetchRealtime(convId, opts = {}) {
    const statusFn = opts.statusFn || setStatus;
    const client = opts.client || window.MultiClientApp.getActiveClient();
    statusFn('Step 1: Ricerca immediata (Real-time API)...', 'busy');
    const raw = await window.MultiClientApp.clientApiFetchFor(client, `/api/v2/conversations/${encodeURIComponent(convId)}`);
    return normalizeRealtimeConversation(raw);
  }

  // Query sincrona su ultimi 30 gg (copre chiamate chiuse oggi / intra-day prima che il Data Lake consolidi)
  async function fetchAnalyticsSync30Days(convId, opts = {}) {
    const statusFn = opts.statusFn || setStatus;
    const client = opts.client || window.MultiClientApp.getActiveClient();
    statusFn('Step 2: Ricerca sincrona ultimi 30 giorni...', 'busy');
    const res = await window.MultiClientApp.clientApiFetchFor(client, '/api/v2/analytics/conversations/details/query', {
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

  async function fetchAnalyticsJob(convId, interval, label = '', opts = {}) {
    const app = window.MultiClientApp;
    const client = opts.client || app.getActiveClient();
    const statusFn = opts.statusFn || setStatus;
    const cancelCheck = opts.checkCancel || checkCancel;
    statusFn(`Step 3: Creazione job storico ${label}...`, 'busy');

    const job = await app.clientApiFetchFor(client, '/api/v2/analytics/conversations/details/jobs', {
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
      cancelCheck();
      const j = await app.clientApiFetchFor(client, `/api/v2/analytics/conversations/details/jobs/${encodeURIComponent(jobId)}`);
      const st = (j && j.state) || '';
      const secs = Math.round((Date.now() - started) / 1000);
      statusFn(`Job storico ${label} (${jobId.slice(0, 8)}...) — stato: ${st} (${secs}s)`, 'busy');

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

    statusFn('Lettura risultati Job storico...', 'busy');
    const found = [];
    let cursor = null;
    let pages = 0;
    do {
      cancelCheck();
      const q = `?pageSize=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const r = await app.clientApiFetchFor(client, `/api/v2/analytics/conversations/details/jobs/${encodeURIComponent(jobId)}/results${q}`);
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

    const convId = extractConversationGuid($('pdConvId').value);
    if (convId && convId !== $('pdConvId').value.trim()) {
      $('pdConvId').value = convId;
    }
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
    const myGen = ++pdState.searchGen;
    const isStale = () => pdState.cancel || myGen !== pdState.searchGen;
    const localCheckCancel = () => {
      if (isStale()) {
        const err = new Error('Ricerca annullata.');
        err.cancelled = true;
        throw err;
      }
    };
    $('pdSearchBtn').disabled = true;
    $('pdCancelBtn').classList.remove('hidden');
    $('pdResultCard').classList.add('hidden');
    pdState.conversation = null;

    try {
      let conv = null;
      let source = '';
      let derivedInterval = null;
      let fallbackRtConv = null;

      // 1. Real-time API (entro ~60gg)
      if (mode === 'realtime' || mode === 'auto') {
        try {
          const rtConv = await fetchRealtime(convId, { client });
          localCheckCancel();
          if (mode === 'realtime' || hasAnyAttributes(rtConv)) {
            conv = rtConv;
            source = 'Real-time API';
          } else {
            fallbackRtConv = rtConv;
            if (rtConv.conversationStart) {
              // Risposta senza attributes: usa startTime per costruire lo slot del Job
              const stMs = new Date(rtConv.conversationStart).getTime();
              if (!isNaN(stMs)) {
                derivedInterval = `${new Date(stMs - 3600000).toISOString()}/${new Date(stMs + 48 * 3600000).toISOString()}`;
              }
            }
          }
        } catch (rtErr) {
          if (rtErr.cancelled) throw rtErr;
          if (mode === 'realtime') throw rtErr;
        }
      }

      // 2. Sync Analytics Query (ultimi 30 giorni)
      if (!conv && mode === 'auto') {
        localCheckCancel();
        try {
          const syncConv = await fetchAnalyticsSync30Days(convId, { client });
          localCheckCancel();
          if (syncConv) {
            conv = syncConv;
            source = 'Analytics Sync (ultimi 30 gg)';
          }
        } catch (syncErr) {
          if (syncErr.cancelled) throw syncErr;
          // Procedi col job asincrono se sync fallisce
        }
      }

      // 3. Analytics Details Job (storico)
      if (!conv && (mode === 'analytics' || mode === 'auto')) {
        localCheckCancel();
        if (derivedInterval) {
          conv = await fetchAnalyticsJob(convId, derivedInterval, '(slot da startTime)', { client, checkCancel: localCheckCancel });
          if (conv) source = 'Analytics Details Job (slot automatico)';
        } else if (customInterval) {
          conv = await fetchAnalyticsJob(convId, customInterval, '', { client, checkCancel: localCheckCancel });
          if (conv) source = 'Analytics Details Job';
        } else {
          // Scansione automatica finestre storiche
          const windows = [
            { label: '30–180 gg fa', interval: daysInterval(180, 30) },
            { label: '180–365 gg fa', interval: daysInterval(365, 180) }
          ];
          let lastJobErr = null;
          for (const w of windows) {
            localCheckCancel();
            try {
              conv = await fetchAnalyticsJob(convId, w.interval, w.label, { client, checkCancel: localCheckCancel });
              if (conv) {
                source = `Analytics Details Job (${w.label})`;
                break;
              }
            } catch (wErr) {
              if (wErr.cancelled) throw wErr;
              lastJobErr = wErr;
            }
          }
          if (!conv && lastJobErr) throw lastJobErr;
        }
      }

      localCheckCancel();

      if (!conv && fallbackRtConv) {
        conv = fallbackRtConv;
        source = 'Real-time API (nessun participant data)';
      }

      if (!conv) {
        setStatus('Nessuna conversazione trovata negli ultimi 365 giorni (usa "Opzioni avanzate" per periodi > 1 anno).', 'err');
        return;
      }

      pdState.conversation = conv;
      pdState.source = source;
      setStatus('Risoluzione nomi code, utenti, wrap-up e skill...', 'busy');
      const uSet = new Set();
      const qSet = new Set();
      const wSet = new Set();
      (conv.participants || []).forEach((p) => {
        if (p.userId) uSet.add(p.userId);
        (p.sessions || []).forEach((s) => (s.segments || []).forEach((seg) => {
          if (seg.queueId) qSet.add(seg.queueId);
          if (seg.wrapUpCode && !seg.wrapUpName && UUID_RE.test(seg.wrapUpCode)) wSet.add(seg.wrapUpCode);
        }));
      });
      const sIds = collectConversationSkillIds(conv);
      const [uMap, qMap, wMap, sMap] = await Promise.all([
        app.resolveUserNames(client, Array.from(uSet)),
        app.resolveQueueNames(client, Array.from(qSet)),
        app.resolveWrapupNames(client, Array.from(wSet)),
        resolveSkillNames(client, sIds)
      ]);
      localCheckCancel();
      pdState.userMap = uMap || {};
      pdState.queueMap = qMap || {};
      pdState.wrapupMap = wMap || {};
      pdState.skillMap = sMap || {};

      setStatus(`Conversazione trovata (${source}).`, 'ok');
      renderResult();
    } catch (e) {
      if (e.cancelled || myGen !== pdState.searchGen) {
        if (myGen === pdState.searchGen) setStatus('Ricerca annullata.', '');
      } else {
        setStatus(`Errore: ${e.message}`, 'err');
        app.showAlert(`Errore Analisi Interazione: ${e.message}`, 'error');
      }
    } finally {
      if (myGen === pdState.searchGen) {
        pdState.running = false;
        $('pdSearchBtn').disabled = false;
        $('pdCancelBtn').classList.add('hidden');
      }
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
    return ['customer', 'agent', 'user', 'acd', 'ivr', 'workflow', 'bot'].includes(p) ? p : 'other';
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

  function valueNode(v, term, keyName) {
    const s = v == null ? '' : String(v);
    const t = s.trim();
    let mainNode;
    if (t && (t[0] === '{' || t[0] === '[')) {
      let pretty = pdState.jsonPrettyCache.get(t);
      if (pretty === undefined) {
        try {
          pretty = JSON.stringify(JSON.parse(t), null, 2);
          if (pdState.jsonPrettyCache.size > 500) pdState.jsonPrettyCache.clear();
          pdState.jsonPrettyCache.set(t, pretty);
        } catch {
          pretty = null;
        }
      }
      if (pretty !== null) {
        const pre = el('pre');
        pre.appendChild(highlight(pretty, term));
        mainNode = pre;
      }
    }
    if (!mainNode) mainNode = highlight(s, term);

    if (keyName && String(keyName).toLowerCase() === 'ivr.skills') {
      const resolved = formatResolvedSkills(s).filter((x) => x.name);
      if (resolved.length) {
        const wrap = el('div');
        wrap.appendChild(mainNode);
        const badgeBox = el('div', { class: 'pd-skill-resolved' });
        resolved.forEach((sk, idx) => {
          if (idx > 0) badgeBox.appendChild(document.createTextNode(', '));
          const pill = el('span', { class: 'pd-skill-chip', title: sk.id });
          pill.appendChild(highlight(sk.name, term));
          badgeBox.appendChild(pill);
        });
        wrap.appendChild(badgeBox);
        return wrap;
      }
    }
    return mainNode;
  }

  function matches(k, v, term) {
    if (!term) return true;
    const keyStr = String(k).toLowerCase();
    if (keyStr.includes(term) || String(v == null ? '' : v).toLowerCase().includes(term)) return true;
    if (keyStr === 'ivr.skills') {
      return formatResolvedSkills(v).some((sk) => sk.name && sk.name.toLowerCase().includes(term));
    }
    return false;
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

  function openAuditGuid(guid) {
    if (!guid) return;
    window.dispatchEvent(new CustomEvent('mc:open-audit', { detail: { guid } }));
  }

  function openAuditFlowByName(flowName) {
    if (!flowName) return;
    window.dispatchEvent(new CustomEvent('mc:open-audit', { detail: { query: flowName, typeId: 'Flow' } }));
  }

  function shortWrapupLabel(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    if (/^ININ-SYSTEM-/i.test(s)) return s.replace(/^ININ-SYSTEM-/i, 'SYS:');
    if (/^ININ-/i.test(s)) return s.replace(/^ININ-/i, '');
    return s;
  }

  function appendSessionMeta(meta, p) {
    const flowsSeen = new Set();
    const queues = [];

    (p.sessions || []).forEach((s) => {
      const parts = [];
      if (s.mediaType) parts.push(s.mediaType);
      if (s.direction) parts.push(s.direction);
      let line = parts.join(' · ');
      if (s.ani || s.dnis) line += `${line ? ' · ' : ''}${s.ani || '?'} → ${s.dnis || '?'}`;
      const flowName = s.flow && s.flow.flowName;
      const flowId = s.flow && s.flow.flowId;
      if (line || flowName) {
        const row = el('div');
        if (line) row.appendChild(document.createTextNode(line));
        if (flowName || flowId) {
          if (line) row.appendChild(document.createTextNode(' · flow: '));
          else row.appendChild(document.createTextNode('flow: '));
          if (flowId && !flowsSeen.has(flowId)) {
            flowsSeen.add(flowId);
            const btn = el('button', {
              type: 'button',
              class: 'pd-audit-link',
              title: `Apri flow ${flowId} in Audit Explorer`,
              text: flowName || flowId
            });
            btn.addEventListener('click', () => openAuditGuid(flowId));
            row.appendChild(btn);
          } else {
            row.appendChild(document.createTextNode(flowName || flowId));
          }
        }
        meta.appendChild(row);
      }

      (s.segments || []).forEach((seg) => {
        if (seg.queueId && !queues.includes(seg.queueId)) queues.push(seg.queueId);
      });
    });

    if (queues.length) {
      const row = el('div', null, ['Code: ']);
      queues.forEach((qid, idx) => {
        if (idx > 0) row.appendChild(document.createTextNode(', '));
        const q = pdState.queueMap[qid];
        const label = q && q.name ? `${q.name} (${qid})` : qid;
        const btn = el('button', {
          type: 'button',
          class: 'pd-audit-link',
          title: `Apri coda ${qid} in Audit Explorer`,
          text: label
        });
        btn.addEventListener('click', () => openAuditGuid(qid));
        row.appendChild(btn);
      });
      meta.appendChild(row);
    }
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

  function extractConversationFlows(conv) {
    const seen = new Set();
    const flows = [];
    ((conv && conv.participants) || []).forEach((p) => {
      (p.sessions || []).forEach((s) => {
        if (s.flow && (s.flow.flowName || s.flow.flowId)) {
          const fid = s.flow.flowId || '';
          const fname = s.flow.flowName || fid;
          const key = fid || fname;
          if (!seen.has(key)) {
            seen.add(key);
            flows.push({ flowId: fid, flowName: fname });
          }
        }
      });
    });
    return flows;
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
    const flows = extractConversationFlows(conv);
    if (flows.length) {
      const flowItem = el('div', { class: 'item' }, [
        el('div', { class: 'k', text: flows.length > 1 ? 'Flussi coinvolti' : 'Flusso coinvolto' }),
        el('div', { class: 'v' }, flows.map((f, idx) => {
          const node = f.flowId
            ? el('button', {
              type: 'button',
              class: 'pd-header-link',
              title: `Apri flow ${f.flowId} in Audit Explorer`,
              text: f.flowName
            })
            : document.createTextNode(f.flowName);
          if (f.flowId) node.addEventListener('click', () => openAuditGuid(f.flowId));
          return idx > 0 ? [document.createTextNode(', '), node] : [node];
        }).flat())
      ]);
      box.appendChild(flowItem);
    }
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

  function makeAttrCopyBtn(key, val) {
    const btn = el('button', {
      type: 'button',
      class: 'gc-btn gc-btn-secondary btn-xs pd-attr-copy-btn',
      text: 'Copia',
      title: 'Copia attributo (nome e valore)'
    });
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const valStr = val === null || val === undefined
        ? ''
        : (typeof val === 'object' ? JSON.stringify(val, null, 2) : String(val));
      const text = `${key}: ${valStr}`;
      copyText(text, 'Attributo copiato.');
      btn.textContent = 'Copiato!';
      setTimeout(() => { btn.textContent = 'Copia'; }, 1500);
    });
    return btn;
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
    const selectedId = pdState.selectedParticipantId;

    if (selectedId) {
      const selP = parts.find((p, i) => getParticipantKey(p, i) === selectedId);
      const selName = selP ? participantDisplayName(selP, String(conv.originatingDirection || '').toLowerCase()) : selectedId;
      const clearBtn = el('button', { type: 'button', title: 'Rimuovi filtro partecipante', 'aria-label': 'Rimuovi filtro partecipante', text: '×' });
      clearBtn.addEventListener('click', () => {
        pdState.selectedParticipantId = null;
        renderJourneyStrip(conv);
        renderParticipants();
      });
      box.appendChild(el('div', { class: 'pd-filter-pill' }, [
        el('span', { text: `Filtro partecipante: ${selName}` }),
        clearBtn
      ]));
    }

    const rows = [];
    let shown = 0;

    parts.forEach((p, idx) => {
      const pid = getParticipantKey(p, idx);
      const all = attrEntries(p);
      const entries = all.filter(([k, v]) => matches(k, v, term));
      if (only && all.length === 0) return;
      if (term && entries.length === 0) return;
      if (view === 'table' && selectedId && pid !== selectedId) return;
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

      const overwrites = pdState.overwriteMap[pid] || [];
      if (overwrites.length) {
        head.appendChild(el('span', {
          class: 'pd-jbadge overwrite',
          title: `Chiavi sovrascritte: ${overwrites.join(', ')}`,
          text: `⚠ ${overwrites.length} overwrite`
        }));
      }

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
      appendSessionMeta(meta, p);

      const isSelectedCard = selectedId && pid === selectedId;
      const card = el('div', {
        class: `pd-card${isSelectedCard ? ' is-highlighted' : ''}`,
        id: `pd-card-${pid}`
      }, [head, meta]);

      if (entries.length) {
        const tbody = el('tbody');
        entries.forEach(([k, v]) => {
          const kt = el('td', { class: 'key' });
          kt.appendChild(highlight(k, term));
          const vt = el('td', { class: 'val' });
          vt.appendChild(valueNode(v, term, k));
          const ct = el('td', { style: 'width: 1%; text-align: right;' }, [makeAttrCopyBtn(k, v)]);
          tbody.appendChild(el('tr', null, [kt, vt, ct]));
        });
        card.appendChild(el('table', { class: 'pd-attr-table' }, [
          el('thead', null, [el('tr', null, [el('th', { text: 'Attributo' }), el('th', { text: 'Valore' }), el('th', { text: '' })])]),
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
          vt.appendChild(valueNode(r.value, term, r.key));
          const ct = el('td', { style: 'width: 1%; text-align: right;' }, [makeAttrCopyBtn(r.key, r.value)]);
          tbody.appendChild(el('tr', null, [wt, kt, vt, ct]));
        });
        box.appendChild(el('table', { class: 'pd-attr-table' }, [
          el('thead', null, [el('tr', null, [el('th', { text: 'Partecipante' }), el('th', { text: 'Attributo' }), el('th', { text: 'Valore' }), el('th', { text: '' })])]),
          tbody
        ]));
      } else {
        box.appendChild(el('div', { class: 'pd-empty', text: term || selectedId ? 'Nessun attributo corrisponde al filtro.' : 'Nessun participant data in questa conversazione.' }));
      }
    } else if (!shown) {
      box.appendChild(el('div', { class: 'pd-empty', text: term ? 'Nessun partecipante corrisponde al filtro.' : 'Nessun partecipante da mostrare.' }));
    }
  }

  function renderResult() {
    const conv = pdState.conversation;
    const client = window.MultiClientApp.getActiveClient();
    pdState.selectedParticipantId = null;
    pdState.ganttScaleMode = 'auto';
    pdState.overwriteMap = computeOverwrites(conv);

    if ($('pdTranscriptBtn')) {
      const mediaTypes = new Set();
      (conv.participants || []).forEach((p) => {
        if (Array.isArray(p.messages) && p.messages.length) mediaTypes.add('message');
        if (Array.isArray(p.chats) && p.chats.length) mediaTypes.add('chat');
        (p.sessions || []).forEach((s) => {
          if (s.mediaType) mediaTypes.add(String(s.mediaType).toLowerCase());
        });
      });
      const hasTextMedia = mediaTypes.has('message') || mediaTypes.has('chat')
        || mediaTypes.has('whatsapp') || mediaTypes.has('webmessaging') || mediaTypes.has('sms');
      $('pdTranscriptBtn').classList.toggle('hidden', !hasTextMedia);
      $('pdTranscriptBtn').dataset.mediaKind = mediaTypes.has('chat') && !mediaTypes.has('message') ? 'chat' : 'message';
    }

    $('pdSourceLabel').textContent = `Fonte: ${pdState.source} · Cliente: ${client ? client.clientName : '—'}`;
    if ($('pdOpenOpsBtn')) $('pdOpenOpsBtn').textContent = 'Ops (±5m) ↗';
    if (client && client.region) {
      $('pdOpenGenesysLink').href = `https://apps.${client.region}/directory/#/engage/admin/interactions/${encodeURIComponent(conv.conversationId)}`;
      $('pdOpenGenesysLink').classList.remove('hidden');
    } else {
      $('pdOpenGenesysLink').classList.add('hidden');
    }

    renderSummary(conv);
    renderBaselineBanner();
    renderJourneyStrip(conv);
    renderParticipants();
    $('pdRawJson').textContent = JSON.stringify(conv, null, 2);
    $('pdResultCard').classList.remove('hidden');
    $('pdResultCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // =========================================================================
  // MINI-TIMELINE PERCORSO CHIAMATA (STEP & GANTT) + OVERWRITE DETECTION
  // =========================================================================
  function fmtOffset(deltaMs) {
    if (deltaMs == null || isNaN(deltaMs) || deltaMs < 0) return '+00:00';
    const s = Math.floor(deltaMs / 1000);
    const m = Math.floor(s / 60);
    const sec = s % 60;
    return `+${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
  }

  function fmtAbsTime(ms) {
    if (!ms || isNaN(ms)) return '—';
    const d = new Date(ms);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}.${String(d.getMilliseconds()).padStart(3, '0')}`;
  }

  function disconnectTier(reason) {
    if (!reason) return '';
    const r = String(reason).toLowerCase().replace(/[\s_-]+/g, '');
    if (['error', 'system', 'uncallable', 'spam', 'transportfailure', 'transport.failure'].includes(r) || r.includes('error') || r.includes('failure')) {
      return 'disc-err';
    }
    if (['timeout', 'noanswer', 'transfernoanswer', 'noanswertransfer', 'notavailabletransfer'].includes(r)) {
      return 'disc-warn';
    }
    return 'disc-neutral';
  }

  function computeOverwrites(conv) {
    const parts = (conv.participants || []).map((p, idx) => {
      const range = participantRange(p);
      const startMs = range.start ? new Date(range.start).getTime() : Number.MAX_SAFE_INTEGER;
      return { p, pid: getParticipantKey(p, idx), startMs: isNaN(startMs) ? Number.MAX_SAFE_INTEGER : startMs, idx };
    });
    parts.sort((a, b) => a.startMs - b.startMs || a.idx - b.idx);

    const seen = {};
    const result = {};
    parts.forEach(({ p, pid }) => {
      const attrs = p.attributes || {};
      const changed = [];
      Object.keys(attrs).forEach((k) => {
        const val = attrs[k] == null ? '' : String(attrs[k]);
        if (Object.prototype.hasOwnProperty.call(seen, k) && seen[k] !== val) {
          changed.push(k);
        }
        seen[k] = val;
      });
      result[pid] = changed;
    });
    return result;
  }

  function collectSegmentsForParticipant(p) {
    const segs = [];
    const totals = { alert: 0, interact: 0, hold: 0, wrapup: 0 };
    const isCustomer = p.purpose === 'customer';
    let maxNonWrapupEndMs = NaN;
    let maxWrapupEndMs = NaN;

    (p.sessions || []).forEach((s) => (s.segments || []).forEach((seg) => {
      const st = seg.segmentStart ? new Date(seg.segmentStart).getTime() : NaN;
      const en = seg.segmentEnd ? new Date(seg.segmentEnd).getTime() : NaN;
      let type = String(seg.segmentType || '').toLowerCase();
      const dur = (!isNaN(st) && !isNaN(en)) ? (en - st) : NaN;

      // Scarta segmenti system/ivr/acd a durata 0ms (evita falsi Alert)
      if (['system', 'ivr', 'acd'].includes(type) && (isNaN(dur) || dur <= 0)) {
        return;
      }

      if (isCustomer && ['alert', 'ivr', 'acd', 'system'].includes(type)) {
        type = 'interact';
      }

      if (!isNaN(dur) && dur > 0) {
        if (type === 'alert') totals.alert += dur;
        else if (type === 'interact') totals.interact += dur;
        else if (type === 'hold') totals.hold += dur;
        else if (type === 'wrapup') totals.wrapup += dur;

        if (type === 'wrapup') {
          if (isNaN(maxWrapupEndMs) || en > maxWrapupEndMs) maxWrapupEndMs = en;
        } else {
          if (isNaN(maxNonWrapupEndMs) || en > maxNonWrapupEndMs) maxNonWrapupEndMs = en;
        }
      }

      const mapped = ['alert', 'interact', 'hold', 'wrapup', 'ivr', 'acd'].includes(type)
        ? type
        : (type === 'workflow' ? 'ivr' : 'other');
      segs.push({
        type: mapped,
        startMs: st,
        endMs: en,
        durMs: dur
      });
    }));

    const breakdownParts = [];
    if (totals.alert > 0) breakdownParts.push(`Alert ${fmtDuration(totals.alert)}`);
    if (totals.interact > 0) breakdownParts.push(`Talk ${fmtDuration(totals.interact)}`);
    if (totals.hold > 0) breakdownParts.push(`Hold ${fmtDuration(totals.hold)}`);
    if (totals.wrapup > 0) breakdownParts.push(`ACW ${fmtDuration(totals.wrapup)}`);

    return { segs, breakdown: breakdownParts.join(' · '), maxNonWrapupEndMs, maxWrapupEndMs };
  }

  function toggleParticipantFilter(pid) {
    const conv = pdState.conversation;
    if (!conv) return;
    const wasSelected = pdState.selectedParticipantId === pid;
    pdState.selectedParticipantId = wasSelected ? null : pid;
    renderJourneyStrip(conv);
    renderParticipants();

    if (!wasSelected && $('pdViewSel').value === 'cards') {
      const target = document.getElementById(`pd-card-${pid}`);
      if (target) {
        target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }
  }

  function renderJourneyStrip(conv) {
    const strip = $('pdJourneyStrip');
    if (!strip) return;
    strip.textContent = '';

    const parts = conv.participants || [];
    if (!parts.length) {
      strip.classList.add('hidden');
      return;
    }

    let minStart = conv.conversationStart ? new Date(conv.conversationStart).getTime() : NaN;
    let maxEnd = conv.conversationEnd ? new Date(conv.conversationEnd).getTime() : NaN;

    const enriched = parts.map((p, idx) => {
      const range = participantRange(p);
      const startMs = range.start ? new Date(range.start).getTime() : NaN;
      const endMs = range.end ? new Date(range.end).getTime() : NaN;
      if (!isNaN(startMs) && (isNaN(minStart) || startMs < minStart)) minStart = startMs;
      if (!isNaN(endMs) && (isNaN(maxEnd) || endMs > maxEnd)) maxEnd = endMs;

      let flowId = '';
      let flowName = '';
      let flowType = '';
      let queueId = '';
      let queueName = '';
      (p.sessions || []).forEach((s) => {
        if (s.flow) {
          if (!flowId && s.flow.flowId) flowId = s.flow.flowId;
          if (!flowName && s.flow.flowName) flowName = s.flow.flowName;
          if (!flowType && s.flow.flowType) flowType = s.flow.flowType;
        }
        (s.segments || []).forEach((seg) => {
          if (!queueId && seg.queueId) {
            queueId = seg.queueId;
            const q = pdState.queueMap[seg.queueId];
            queueName = (q && q.name) || p.queueName || seg.queueId;
          }
        });
      });

      let label = participantDisplayName(p, String(conv.originatingDirection || '').toLowerCase());
      if (p.purpose === 'acd' && queueName) label = queueName;
      else if ((p.purpose === 'ivr' || p.purpose === 'workflow' || p.purpose === 'bot') && flowName) label = flowName;

      const pid = getParticipantKey(p, idx);
      const { segs, breakdown, maxNonWrapupEndMs, maxWrapupEndMs } = collectSegmentsForParticipant(p);

      return {
        p,
        idx,
        pid,
        purpose: p.purpose,
        userId: p.userId || '',
        label,
        startMs,
        endMs,
        durMs: (!isNaN(startMs) && !isNaN(endMs) && endMs >= startMs) ? (endMs - startMs) : NaN,
        dur: (!isNaN(startMs) && !isNaN(endMs) && endMs >= startMs) ? fmtDuration(endMs - startMs) : (range.start ? 'in corso' : '—'),
        disconnect: participantDisconnectReason(p),
        wrapups: participantWrapups(p),
        attrCount: Object.keys(p.attributes || {}).length,
        overwrites: pdState.overwriteMap[pid] || [],
        queueId,
        flowId,
        flowName,
        flowType,
        segs,
        breakdown,
        maxNonWrapupEndMs,
        maxWrapupEndMs
      };
    });

    const callStartMs = isNaN(minStart) ? Date.now() : minStart;
    const callEndMs = (!isNaN(maxEnd) && maxEnd > callStartMs) ? maxEnd : (callStartMs + 1000);
    const totalDurMs = callEndMs - callStartMs;

    // Estrazione leg Customer (o primo external coincidente con inizio chiamata)
    let customerItem = enriched.find((item) => item.purpose === 'customer') || null;
    if (!customerItem) {
      customerItem = enriched.find((item) => item.purpose === 'external' && (isNaN(item.startMs) || Math.abs(item.startMs - callStartMs) <= 5000)) || null;
    }

    const stepItems = enriched
      .filter((item) => item !== customerItem)
      .sort((a, b) => (isNaN(a.startMs) ? Number.MAX_SAFE_INTEGER : a.startMs) - (isNaN(b.startMs) ? Number.MAX_SAFE_INTEGER : b.startMs) || a.idx - b.idx);

    // Header con toggle Step | Gantt
    const headRow = el('div', { class: 'pd-journey-head' }, [
      el('div', { class: 'pd-journey-title', text: 'Percorso chiamata (Call Journey)' })
    ]);
    const toggleWrap = el('div', { class: 'pd-view-toggle' });
    const btnStep = el('button', { type: 'button', class: `pd-view-btn${pdState.journeyView === 'step' ? ' active' : ''}`, text: 'Vista Step' });
    const btnGantt = el('button', { type: 'button', class: `pd-view-btn${pdState.journeyView === 'gantt' ? ' active' : ''}`, text: 'Vista Gantt' });
    btnStep.addEventListener('click', () => { pdState.journeyView = 'step'; renderJourneyStrip(conv); });
    btnGantt.addEventListener('click', () => { pdState.journeyView = 'gantt'; renderJourneyStrip(conv); });
    toggleWrap.appendChild(btnStep);
    toggleWrap.appendChild(btnGantt);
    headRow.appendChild(toggleWrap);
    strip.appendChild(headRow);

    // Header globale condiviso tra Vista Step e Vista Gantt
    const cSel = customerItem && pdState.selectedParticipantId === customerItem.pid;
    const cStrip = el('div', { class: `pd-customer-strip${cSel ? ' is-selected' : ''}` });
    if (customerItem) {
      cStrip.appendChild(el('span', { class: 'pd-role-pill customer', text: 'Cliente' }));
      cStrip.appendChild(el('strong', { text: customerItem.label }));
    }
    const startClock = fmtAbsTime(callStartMs).slice(0, 8);
    const endClock = fmtAbsTime(callEndMs).slice(0, 8);
    cStrip.appendChild(el('span', { text: `${startClock} → ${endClock}` }));
    cStrip.appendChild(el('span', { text: `· Durata: ${fmtDuration(totalDurMs)}` }));
    if (customerItem && customerItem.disconnect) {
      cStrip.appendChild(el('span', null, [
        '· Chiusura: ',
        el('span', { class: `pd-jbadge ${disconnectTier(customerItem.disconnect)}`, text: customerItem.disconnect })
      ]));
    }
    if (customerItem && customerItem.attrCount > 0) {
      const cAttrBtn = el('button', {
        type: 'button',
        class: 'pd-jbadge attr is-clickable',
        title: 'Filtra i Participant Data del Cliente',
        text: `${customerItem.attrCount} attr`
      });
      cAttrBtn.addEventListener('click', () => toggleParticipantFilter(customerItem.pid));
      cStrip.appendChild(cAttrBtn);
    }
    if (customerItem && customerItem.overwrites.length) {
      cStrip.appendChild(el('span', {
        class: 'pd-jbadge overwrite',
        title: `Chiavi sovrascritte: ${customerItem.overwrites.join(', ')}`,
        text: `⚠ ${customerItem.overwrites.length} overwrite`
      }));
    }

    const headerRight = el('div', { class: 'pd-customer-actions' });
    if (pdState.selectedParticipantId) {
      const selItem = enriched.find((x) => x.pid === pdState.selectedParticipantId);
      const clearBtn = el('button', { type: 'button', title: 'Rimuovi filtro partecipante', text: '×' });
      clearBtn.addEventListener('click', () => toggleParticipantFilter(pdState.selectedParticipantId));
      headerRight.appendChild(el('span', { class: 'pd-filter-pill', style: 'margin:0;padding:2px 9px;' }, [
        el('span', { text: `Filtro: ${selItem ? selItem.label : pdState.selectedParticipantId}` }),
        clearBtn
      ]));
    }
    const opsQuickBtn = el('button', {
      type: 'button',
      class: 'pd-jbadge audit',
      title: 'Apri Operational Console su [inizio - 5m, fine + 5m]',
      text: 'Ops (±5m) ↗'
    });
    opsQuickBtn.addEventListener('click', openOpsForConversation);
    headerRight.appendChild(opsQuickBtn);
    cStrip.appendChild(headerRight);
    strip.appendChild(cStrip);

    if (pdState.journeyView === 'gantt') {
      // VISTA GANTT: Calcolo Focus Chiamata vs Completa
      let nonWrapupEndMs = (customerItem && !isNaN(customerItem.endMs)) ? customerItem.endMs : callStartMs;
      enriched.forEach((item) => {
        if (!isNaN(item.maxNonWrapupEndMs) && item.maxNonWrapupEndMs > nonWrapupEndMs) {
          nonWrapupEndMs = item.maxNonWrapupEndMs;
        }
      });
      if (nonWrapupEndMs <= callStartMs) nonWrapupEndMs = callEndMs;

      const hasLongAcw = (callEndMs - nonWrapupEndMs) > (0.4 * totalDurMs);
      const effectiveMode = pdState.ganttScaleMode === 'auto' ? (hasLongAcw ? 'focus' : 'full') : pdState.ganttScaleMode;
      const scaleEndMs = effectiveMode === 'focus' ? Math.max(callStartMs + 1000, nonWrapupEndMs) : callEndMs;
      const scaleDurMs = scaleEndMs - callStartMs;

      const ganttItems = customerItem ? [customerItem, ...stepItems] : stepItems;
      const ganttWrap = el('div', { class: 'pd-gantt-wrap' });

      const scale = el('div', { class: 'pd-gantt-scale' }, [
        el('div', { class: 'pd-gantt-scale-spacer', text: 'Partecipante' }),
        el('div', { class: 'pd-gantt-scale-ticks' }, [
          el('span', { text: '0:00' }),
          el('span', { text: fmtDuration(scaleDurMs * 0.25) }),
          el('span', { text: fmtDuration(scaleDurMs * 0.5) }),
          el('span', { text: fmtDuration(scaleDurMs * 0.75) }),
          el('span', { text: fmtDuration(scaleDurMs) })
        ]),
        el('div', { class: 'pd-gantt-scale-right', text: 'Durata / Attr' })
      ]);
      ganttWrap.appendChild(scale);

      const custEndPct = (customerItem && !isNaN(customerItem.endMs) && customerItem.endMs < scaleEndMs && customerItem.endMs > callStartMs)
        ? ((customerItem.endMs - callStartMs) / scaleDurMs) * 100
        : null;

      ganttItems.forEach((st) => {
        const sMs = isNaN(st.startMs) ? callStartMs : Math.max(callStartMs, st.startMs);
        const rawEndMs = isNaN(st.endMs) ? callEndMs : Math.max(sMs, st.endMs);
        const clampedEndMs = Math.min(scaleEndMs, rawEndMs);
        const leftPct = Math.min(99, ((sMs - callStartMs) / scaleDurMs) * 100);
        const widthPct = Math.max(0.8, ((clampedEndMs - sMs) / scaleDurMs) * 100);

        const tipLines = [
          `${purposeLabel(st.purpose)}: ${st.label}`,
          `Inizio: ${fmtAbsTime(st.startMs)} | Fine: ${fmtAbsTime(st.endMs)}`,
          `Durata: ${st.dur}${st.disconnect ? ` | Chiusura: ${st.disconnect}` : ''}`
        ];
        if (st.breakdown) tipLines.push(st.breakdown);

        const isSel = Boolean(pdState.selectedParticipantId && pdState.selectedParticipantId === st.pid);
        const row = el('div', {
          class: `pd-gantt-row${isSel ? ' is-selected' : ''}`,
          tabindex: '0',
          title: tipLines.join('\n')
        });

        const lbl = el('div', { class: 'pd-gantt-label', title: st.label }, [
          el('span', { class: `pd-role-pill ${purposeClass(st.purpose)}`, text: purposeLabel(st.purpose) }),
          el('span', { class: 'pd-gantt-label-text', text: st.label })
        ]);

        const track = el('div', { class: 'pd-gantt-track' });
        [0, 25, 50, 75, 100].forEach((pct) => {
          const gl = el('div', { class: 'pd-gantt-gridline' });
          gl.style.left = `${pct}%`;
          track.appendChild(gl);
        });
        if (custEndPct !== null) {
          const marker = el('div', { class: 'pd-gantt-end-marker', title: `Fine Cliente: ${fmtAbsTime(customerItem.endMs)}` });
          marker.style.left = `${custEndPct.toFixed(2)}%`;
          track.appendChild(marker);
        }

        const bar = el('div', { class: 'pd-gantt-bar' });
        bar.style.left = `${leftPct.toFixed(2)}%`;
        bar.style.width = `${Math.min(100 - leftPct, widthPct).toFixed(2)}%`;

        const validSegs = st.segs.filter((sg) => !isNaN(sg.startMs) && !isNaN(sg.endMs) && sg.endMs > sg.startMs && sg.startMs < scaleEndMs);
        const barDur = Math.max(1, clampedEndMs - sMs);
        if (validSegs.length) {
          validSegs.forEach((sg) => {
            const segEnd = Math.min(scaleEndMs, sg.endMs);
            const segStart = Math.max(sMs, sg.startMs);
            if (segEnd <= segStart) return;
            const segPct = ((segEnd - segStart) / barDur) * 100;
            const segEl = el('div', { class: `gantt-seg gantt-seg--${sg.type}` });
            segEl.style.width = `${segPct.toFixed(2)}%`;
            bar.appendChild(segEl);
          });
        } else {
          const fallbackType = ['ivr', 'workflow', 'bot'].includes(st.purpose) ? 'ivr' : (st.purpose === 'acd' ? 'acd' : 'interact');
          const segEl = el('div', { class: `gantt-seg gantt-seg--${fallbackType}` });
          segEl.style.width = '100%';
          bar.appendChild(segEl);
        }
        track.appendChild(bar);

        if (effectiveMode === 'focus' && rawEndMs > scaleEndMs) {
          const overflowMs = rawEndMs - scaleEndMs;
          track.appendChild(el('span', {
            class: 'pd-gantt-trunc',
            title: `ACW prosegue oltre la fine chiamata per ${fmtDuration(overflowMs)}`,
            text: `ACW +${fmtDuration(overflowMs)} →`
          }));
        }

        const rightCol = el('div', { class: 'pd-gantt-right' }, [
          el('span', { text: st.dur }),
          st.attrCount > 0 ? el('span', { class: 'pd-jbadge attr', text: `${st.attrCount} attr` }) : null
        ]);

        row.appendChild(lbl);
        row.appendChild(track);
        row.appendChild(rightCol);
        row.addEventListener('click', () => toggleParticipantFilter(st.pid));
        row.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            toggleParticipantFilter(st.pid);
          }
        });
        ganttWrap.appendChild(row);
      });

      const legend = el('div', { class: 'pd-gantt-legend' }, [
        ['alert', 'Alert'],
        ['interact', 'Talk / Interact'],
        ['hold', 'Hold'],
        ['wrapup', 'ACW / Wrap-up'],
        ['ivr', 'IVR / Flow'],
        ['acd', 'Coda (ACD)']
      ].map(([cls, txt]) => el('span', { class: 'pd-gantt-legend-item' }, [
        el('span', { class: `gantt-swatch gantt-swatch--${cls}` }),
        txt
      ])));

      const scaleToggle = el('div', { class: 'pd-view-toggle' });
      const btnFocus = el('button', { type: 'button', class: `pd-view-btn${effectiveMode === 'focus' ? ' active' : ''}`, text: 'Focus Chiamata' });
      const btnFull = el('button', { type: 'button', class: `pd-view-btn${effectiveMode === 'full' ? ' active' : ''}`, text: 'Completa (incl. ACW)' });
      btnFocus.addEventListener('click', () => { pdState.ganttScaleMode = 'focus'; renderJourneyStrip(conv); });
      btnFull.addEventListener('click', () => { pdState.ganttScaleMode = 'full'; renderJourneyStrip(conv); });
      scaleToggle.appendChild(btnFocus);
      scaleToggle.appendChild(btnFull);

      ganttWrap.appendChild(el('div', { class: 'pd-gantt-footer' }, [legend, scaleToggle]));
      strip.appendChild(ganttWrap);
      strip.classList.remove('hidden');
      return;
    }

    // VISTA STEP: Catena sequenziale a frecce (solo leg di instradamento/gestione)
    const trackWrap = el('div', { class: 'pd-journey-track-wrap' });
    const track = el('div', { class: 'pd-journey-track' });
    track.addEventListener('wheel', (e) => {
      if (track.scrollWidth > track.clientWidth && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        e.preventDefault();
        track.scrollLeft += e.deltaY;
      }
    }, { passive: false });

    stepItems.forEach((st, i) => {
      if (i > 0) {
        track.appendChild(el('span', { class: 'pd-journey-arrow', text: '→' }));
      }
      const dTier = disconnectTier(st.disconnect);
      const isErrStep = dTier === 'disc-err';
      const isSel = Boolean(pdState.selectedParticipantId && pdState.selectedParticipantId === st.pid);
      const stepEl = el('div', {
        class: `pd-journey-step${isSel ? ' is-selected' : ''}${isErrStep ? ' is-error-step' : ''}`,
        tabindex: '0',
        title: 'Clicca per filtrare/evidenziare il partecipante'
      });

      const offsetTxt = !isNaN(st.startMs) ? fmtOffset(st.startMs - callStartMs) : '';
      const topRow = el('div', { class: 'pd-journey-step-top' }, [
        el('span', { class: `pd-role-pill ${purposeClass(st.purpose)}`, text: purposeLabel(st.purpose) }),
        el('span', { class: 'pd-journey-times' }, [
          offsetTxt ? el('span', {
            class: 'pd-journey-offset',
            title: `Ingresso: ${fmtAbsTime(st.startMs)}`,
            text: offsetTxt
          }) : null,
          el('span', { text: st.dur })
        ])
      ]);

      const nameRow = el('div', { class: 'pd-journey-name', title: st.label, text: st.label });
      stepEl.appendChild(topRow);
      stepEl.appendChild(nameRow);

      // Micro-breakdown segmenti (agent/user) o sottotipo flow (ivr/workflow)
      if ((st.purpose === 'agent' || st.purpose === 'user') && st.breakdown) {
        stepEl.appendChild(el('div', { class: 'pd-journey-sub', title: st.breakdown, text: st.breakdown }));
      } else if ((st.purpose === 'ivr' || st.purpose === 'workflow' || st.purpose === 'bot') && st.flowType) {
        stepEl.appendChild(el('div', { class: 'pd-journey-sub', text: st.flowType }));
      }

      const badges = el('div', { class: 'pd-journey-badges' });
      if (st.disconnect) {
        badges.appendChild(el('span', { class: `pd-jbadge ${dTier}`, text: st.disconnect }));
      }
      if (st.wrapups.length) {
        const rawWrap = st.wrapups[0].label;
        badges.appendChild(el('span', {
          class: 'pd-jbadge wrap',
          title: `Wrap-up: ${rawWrap}`,
          text: shortWrapupLabel(rawWrap)
        }));
      }
      if (st.attrCount > 0) {
        badges.appendChild(el('span', {
          class: 'pd-jbadge attr',
          text: `${st.attrCount} attr`
        }));
      }
      if (st.overwrites.length) {
        badges.appendChild(el('span', {
          class: 'pd-jbadge overwrite',
          title: `Chiavi sovrascritte: ${st.overwrites.join(', ')}`,
          text: `⚠ ${st.overwrites.length} overwrite`
        }));
      }

      // Cross-link contestuali per purpose (Audit Flow fallback anche per nome su IVR)
      if (st.purpose === 'ivr' || st.purpose === 'workflow' || st.purpose === 'bot') {
        if (st.flowId || st.flowName || st.label) {
          const fBtn = el('button', { type: 'button', class: 'pd-jbadge audit', text: 'Audit Flow ↗' });
          fBtn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            if (st.flowId) openAuditGuid(st.flowId);
            else openAuditFlowByName(st.flowName || st.label);
          });
          badges.appendChild(fBtn);
        }
      } else if (st.purpose === 'acd' && st.queueId) {
        const qBtn = el('button', { type: 'button', class: 'pd-jbadge audit', text: 'Audit Coda ↗' });
        qBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          openAuditGuid(st.queueId);
        });
        badges.appendChild(qBtn);
      } else if ((st.purpose === 'agent' || st.purpose === 'user') && st.userId) {
        const uBtn = el('button', { type: 'button', class: 'pd-jbadge audit', text: 'Audit Utente ↗' });
        uBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          openAuditGuid(st.userId);
        });
        badges.appendChild(uBtn);
      }

      if (badges.childNodes.length) stepEl.appendChild(badges);

      stepEl.addEventListener('click', () => toggleParticipantFilter(st.pid));
      stepEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          toggleParticipantFilter(st.pid);
        }
      });
      track.appendChild(stepEl);
    });

    trackWrap.appendChild(track);
    strip.appendChild(trackWrap);
    strip.classList.remove('hidden');

    requestAnimationFrame(() => {
      trackWrap.classList.toggle('has-overflow', track.scrollWidth > track.clientWidth + 2);
    });
  }

  // =========================================================================
  // RICERCA GUIDATA ("NON HAI L'UUID?")
  // =========================================================================
  function setGuideStatus(text, kind) {
    const s = $('pdGuideStatus');
    if (!s) return;
    s.textContent = text;
    s.className = 'pd-status' + (kind ? ` ${kind}` : '');
  }

  function buildPhonePredicates(dimension, rawVal) {
    const clean = rawVal.trim();
    const candidates = [clean];
    if (!clean.startsWith('tel:') && !clean.startsWith('sip:')) {
      candidates.push(`tel:${clean}`);
      if (!clean.startsWith('+') && /^\d+$/.test(clean)) {
        candidates.push(`tel:+${clean}`);
      }
    }
    const unique = Array.from(new Set(candidates));
    if (unique.length === 1) {
      return { isOr: false, filter: { type: 'dimension', dimension, operator: 'matches', value: unique[0] } };
    }
    return {
      isOr: true,
      filter: {
        type: 'or',
        predicates: unique.map((v) => ({ type: 'dimension', dimension, operator: 'matches', value: v }))
      }
    };
  }

  function getGuidedInterval() {
    const win = $('pdGuideWindow').value;
    if (win === 'day') {
      const dateStr = $('pdGuideDayDate').value;
      if (!dateStr) throw new Error('Seleziona un giorno specifico.');
      const tFrom = $('pdGuideDayFrom').value || '00:00';
      const tTo = $('pdGuideDayTo').value || '23:59';
      const from = new Date(`${dateStr}T${tFrom}:00`);
      const to = new Date(`${dateStr}T${tTo}:59.999`);
      if (isNaN(from.getTime()) || isNaN(to.getTime()) || from >= to) {
        throw new Error('Intervallo orario non valido ("Dalle" deve essere precedente ad "Alle").');
      }
      return `${from.toISOString()}/${to.toISOString()}`;
    }
    if (win === 'custom') {
      const fromVal = $('pdGuideFrom').value;
      const toVal = $('pdGuideTo').value;
      if (!fromVal || !toVal) throw new Error('Specifica sia "Da" che "A" per l\'intervallo personalizzato.');
      const from = new Date(fromVal);
      const to = new Date(toVal);
      if (isNaN(from.getTime()) || isNaN(to.getTime()) || from >= to) {
        throw new Error('Intervallo personalizzato non valido.');
      }
      return `${from.toISOString()}/${to.toISOString()}`;
    }
    const daysMap = { '24h': 1, '48h': 2, '72h': 3, '7d': 7 };
    return daysInterval(daysMap[win] || 1, 0);
  }

  async function runGuidedSearch(pageArg = 1) {
    const pageNumber = typeof pageArg === 'number' && pageArg >= 1 ? pageArg : 1;
    const pageSize = 25;
    const app = window.MultiClientApp;
    const client = app.getActiveClient();
    if (!client) {
      app.showAlert('Seleziona un cliente dalla barra superiore prima di cercare.', 'warning');
      return;
    }

    const ani = $('pdGuideAni').value.trim();
    const dnis = $('pdGuideDnis').value.trim();
    const userTxt = $('pdGuideUser').value.trim();
    const queueTxt = $('pdGuideQueue').value.trim();
    const mediaType = $('pdGuideMediaType') ? $('pdGuideMediaType').value : 'ALL';

    let interval;
    try {
      interval = getGuidedInterval();
    } catch (err) {
      setGuideStatus(err.message, 'err');
      return;
    }

    const btn = $('pdGuideSearchBtn');
    const resultsBox = $('pdGuideResults');
    const myGuideGen = ++pdState.guideGen;
    btn.disabled = true;
    if (pageNumber === 1) {
      resultsBox.classList.add('hidden');
      resultsBox.textContent = '';
    }

    try {
      const predicates = [];
      const orFilters = [];

      if (ani) {
        const resAni = buildPhonePredicates('ani', ani);
        if (resAni.isOr) orFilters.push(resAni.filter);
        else predicates.push(resAni.filter);
      }

      if (dnis) {
        const resDnis = buildPhonePredicates('dnis', dnis);
        if (resDnis.isOr) orFilters.push(resDnis.filter);
        else predicates.push(resDnis.filter);
      }

      if (userTxt) {
        if (UUID_RE.test(userTxt)) {
          predicates.push({ type: 'dimension', dimension: 'userId', operator: 'matches', value: userTxt });
        } else {
          setGuideStatus('Risoluzione utente...', 'busy');
          const uRes = await app.clientApiFetch('/api/v2/users/search', {
            method: 'POST',
            body: JSON.stringify({
              pageSize: 5,
              query: [{ type: 'QUERY_STRING', value: userTxt, fields: ['name', 'email'] }]
            })
          });
          const users = (uRes && uRes.results) || [];
          if (!users.length) {
            setGuideStatus(`Nessun utente trovato per "${userTxt}".`, 'err');
            return;
          }
          if (users.length === 1) {
            predicates.push({ type: 'dimension', dimension: 'userId', operator: 'matches', value: users[0].id });
          } else {
            orFilters.push({
              type: 'or',
              predicates: users.map((u) => ({ type: 'dimension', dimension: 'userId', operator: 'matches', value: u.id }))
            });
          }
        }
      }

      if (queueTxt) {
        if (UUID_RE.test(queueTxt)) {
          predicates.push({ type: 'dimension', dimension: 'queueId', operator: 'matches', value: queueTxt });
        } else {
          setGuideStatus('Risoluzione coda...', 'busy');
          const qRes = await app.clientApiFetch(`/api/v2/routing/queues?name=${encodeURIComponent(queueTxt)}&pageSize=10`);
          const queues = (qRes && qRes.entities) || [];
          if (!queues.length) {
            setGuideStatus(`Nessuna coda trovata per "${queueTxt}".`, 'err');
            return;
          }
          if (queues.length === 1) {
            predicates.push({ type: 'dimension', dimension: 'queueId', operator: 'matches', value: queues[0].id });
          } else {
            orFilters.push({
              type: 'or',
              predicates: queues.map((q) => ({ type: 'dimension', dimension: 'queueId', operator: 'matches', value: q.id }))
            });
          }
        }
      }

      if (mediaType && mediaType !== 'ALL') {
        predicates.push({ type: 'dimension', dimension: 'mediaType', operator: 'matches', value: mediaType });
      }

      const segmentFilters = [];
      if (predicates.length) segmentFilters.push({ type: 'and', predicates });
      orFilters.forEach((f) => segmentFilters.push(f));

      setGuideStatus(`Ricerca conversazioni su Analytics (pag. ${pageNumber})...`, 'busy');
      const queryPayload = {
        interval,
        order: 'desc',
        orderBy: 'conversationStart',
        paging: { pageSize, pageNumber }
      };
      if (segmentFilters.length) {
        queryPayload.segmentFilters = segmentFilters;
      }

      const res = await app.clientApiFetchFor(client, '/api/v2/analytics/conversations/details/query', {
        method: 'POST',
        body: JSON.stringify(queryPayload)
      });
      if (myGuideGen !== pdState.guideGen) return;

      const list = (res && res.conversations) || [];
      const totalHits = res && res.totalHits != null ? Number(res.totalHits) : null;
      if (!list.length) {
        setGuideStatus('Nessuna conversazione trovata nella finestra selezionata.', '');
        return;
      }

      const uSet = new Set();
      const qSet = new Set();
      list.forEach((c) => (c.participants || []).forEach((p) => {
        if (p.userId) uSet.add(p.userId);
        (p.sessions || []).forEach((s) => (s.segments || []).forEach((seg) => {
          if (seg.queueId) qSet.add(seg.queueId);
        }));
      }));
      const [uMap, qMap] = await Promise.all([
        app.resolveUserNames(client, Array.from(uSet)),
        app.resolveQueueNames(client, Array.from(qSet))
      ]);
      if (myGuideGen !== pdState.guideGen) return;

      const totalPages = totalHits != null ? Math.max(1, Math.ceil(totalHits / pageSize)) : null;
      const hitLabel = totalHits != null ? `${totalHits} totali` : `${list.length} in pagina`;
      setGuideStatus(`Trovate ${hitLabel} (pagina ${pageNumber}${totalPages ? ` di ${totalPages}` : ''}).`, 'ok');
      renderGuidedResults(list, uMap || {}, qMap || {}, { pageNumber, pageSize, totalHits, totalPages });
    } catch (e) {
      if (myGuideGen === pdState.guideGen) setGuideStatus(`Errore: ${e.message}`, 'err');
    } finally {
      if (myGuideGen === pdState.guideGen) btn.disabled = false;
    }
  }

  function renderGuidedResults(list, uMap, qMap, paging = null) {
    const box = $('pdGuideResults');
    box.textContent = '';

    const tbody = el('tbody');
    list.forEach((c) => {
      const dur = (c.conversationStart && c.conversationEnd)
        ? fmtDuration(new Date(c.conversationEnd) - new Date(c.conversationStart))
        : '—';

      let media = '';
      let aniVal = '';
      let dnisVal = '';
      const qNames = [];
      const agents = [];
      const flowNames = extractConversationFlows(c).map((f) => f.flowName);

      (c.participants || []).forEach((p) => {
        if ((p.purpose === 'agent' || p.purpose === 'user') && p.userId) {
          const u = uMap[p.userId];
          const nm = (u && u.name) || p.participantName || p.userId;
          if (!agents.includes(nm)) agents.push(nm);
        }
        (p.sessions || []).forEach((s) => {
          if (!media && s.mediaType) media = mediaTypeLabel(s.mediaType);
          if (!aniVal && s.ani) aniVal = s.ani;
          if (!dnisVal && s.dnis) dnisVal = s.dnis;
          (s.segments || []).forEach((seg) => {
            if (seg.queueId) {
              const q = qMap[seg.queueId];
              const qn = (q && q.name) || seg.queueId;
              if (!qNames.includes(qn)) qNames.push(qn);
            }
          });
        });
      });

      const pickBtn = el('button', { type: 'button', class: 'gc-btn gc-btn-primary btn-xs', text: 'Analizza' });
      const selectConv = () => {
        if ($('pdGuidedDetails')) $('pdGuidedDetails').open = false;
        $('pdConvId').value = c.conversationId;
        runSearch();
      };
      pickBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        selectConv();
      });

      const tr = el('tr', { class: 'pd-guide-row' }, [
        el('td', null, [
          el('div', { text: fmtDate(c.conversationStart) }),
          el('div', { class: 'mono pd-guide-id', text: c.conversationId })
        ]),
        el('td', { text: `${media || '—'} · ${formatCamelOrSlug(c.originatingDirection) || '—'}` }),
        el('td', { class: 'mono', text: `${aniVal || '—'} → ${dnisVal || '—'}` }),
        el('td', { text: qNames.join(', ') || '—' }),
        el('td', { text: flowNames.join(', ') || '—' }),
        el('td', { text: agents.join(', ') || '—' }),
        el('td', { text: dur }),
        el('td', null, [pickBtn])
      ]);
      tr.addEventListener('click', selectConv);
      tbody.appendChild(tr);
    });

    box.appendChild(el('table', { class: 'pd-attr-table' }, [
      el('thead', null, [el('tr', null, [
        el('th', { text: 'Inizio / ID' }),
        el('th', { text: 'Tipo / Dir' }),
        el('th', { text: 'ANI → DNIS' }),
        el('th', { text: 'Coda' }),
        el('th', { text: 'Flussi' }),
        el('th', { text: 'Agenti' }),
        el('th', { text: 'Durata' }),
        el('th', { text: '' })
      ])]),
      tbody
    ]));

    if (paging) {
      const { pageNumber, pageSize, totalHits, totalPages } = paging;
      const hasPrev = pageNumber > 1;
      const hasNext = totalPages ? pageNumber < totalPages : list.length >= pageSize;
      if (hasPrev || hasNext) {
        const infoText = totalPages
          ? `Pagina ${pageNumber} di ${totalPages} (${totalHits} conversazioni)`
          : `Pagina ${pageNumber}`;
        const prevBtn = el('button', { type: 'button', class: 'gc-btn gc-btn-secondary btn-sm', text: '← Precedente' });
        prevBtn.disabled = !hasPrev;
        prevBtn.addEventListener('click', () => runGuidedSearch(pageNumber - 1));

        const nextBtn = el('button', { type: 'button', class: 'gc-btn gc-btn-secondary btn-sm', text: 'Successiva →' });
        nextBtn.disabled = !hasNext;
        nextBtn.addEventListener('click', () => runGuidedSearch(pageNumber + 1));

        const pagBar = el('div', { class: 'ops-pagination-bar' }, [
          el('span', { class: 'helper-text', text: infoText }),
          el('div', { style: 'display:flex; gap:8px; align-items:center;' }, [prevBtn, nextBtn])
        ]);
        box.appendChild(pagBar);
      }
    }

    box.classList.remove('hidden');
  }

  // =========================================================================
  // CONFRONTO DIFF TRA 2 CONVERSAZIONI (ANCHE CROSS-AMBIENTE)
  // =========================================================================
  function captureCurrentSnapshot() {
    const client = window.MultiClientApp.getActiveClient();
    return {
      conv: pdState.conversation,
      source: pdState.source,
      clientName: client ? client.clientName : '—',
      region: client ? client.region : '',
      userMap: Object.assign({}, pdState.userMap),
      queueMap: Object.assign({}, pdState.queueMap),
      wrapupMap: Object.assign({}, pdState.wrapupMap)
    };
  }

  function renderBaselineBanner() {
    const bar = $('pdBaselineBar');
    if (!bar) return;
    bar.textContent = '';
    if (!pdState.baseline || !pdState.baseline.conv) {
      bar.classList.add('hidden');
      return;
    }

    const b = pdState.baseline;
    bar.appendChild(el('span', {
      class: 'pd-baseline-text',
      text: `Baseline (A) salvata: ${b.conv.conversationId} (${b.clientName})`
    }));

    const cmpBtn = el('button', { type: 'button', class: 'gc-btn gc-btn-primary btn-xs', text: 'Confronta con Baseline (A)' });
    cmpBtn.addEventListener('click', () => {
      if (!pdState.conversation) return;
      renderDiffPanel(pdState.baseline, captureCurrentSnapshot());
    });

    const clrBtn = el('button', { type: 'button', class: 'gc-btn gc-btn-secondary btn-xs', text: 'Rimuovi Baseline' });
    clrBtn.addEventListener('click', () => {
      pdState.baseline = null;
      $('pdDiffPanel').classList.add('hidden');
      renderBaselineBanner();
    });

    bar.appendChild(cmpBtn);
    bar.appendChild(clrBtn);
    bar.classList.remove('hidden');
  }

  async function fetchConversationSnapshotForCompare(convId, statusFn, myCompareGen) {
    const app = window.MultiClientApp;
    const client = app.getActiveClient();
    if (!client) throw new Error('Nessun cliente attivo.');
    const checkCompareCancel = () => {
      if (myCompareGen !== pdState.compareGen) {
        const err = new Error('Confronto annullato.');
        err.cancelled = true;
        throw err;
      }
    };

    let conv = null;
    let source = '';
    let derivedInterval = null;

    try {
      const rtConv = await fetchRealtime(convId, { client, statusFn });
      checkCompareCancel();
      if (hasAnyAttributes(rtConv)) {
        conv = rtConv;
        source = 'Real-time API';
      } else if (rtConv.conversationStart) {
        const stMs = new Date(rtConv.conversationStart).getTime();
        if (!isNaN(stMs)) {
          derivedInterval = `${new Date(stMs - 3600000).toISOString()}/${new Date(stMs + 48 * 3600000).toISOString()}`;
        }
      }
    } catch (err) {
      if (err.cancelled) throw err;
    }

    if (!conv && !derivedInterval) {
      try {
        const syncConv = await fetchAnalyticsSync30Days(convId, { client, statusFn });
        checkCompareCancel();
        if (syncConv) {
          conv = syncConv;
          source = 'Analytics Sync (ultimi 30 gg)';
        }
      } catch (err) {
        if (err.cancelled) throw err;
      }
    }

    if (!conv) {
      if (derivedInterval) {
        conv = await fetchAnalyticsJob(convId, derivedInterval, '(confronto)', { client, statusFn, checkCancel: checkCompareCancel });
        if (conv) source = 'Analytics Details Job';
      } else {
        conv = await fetchAnalyticsJob(convId, daysInterval(180, 0), '(confronto 180gg)', { client, statusFn, checkCancel: checkCompareCancel });
        if (conv) source = 'Analytics Details Job (180 gg)';
      }
    }

    checkCompareCancel();
    if (!conv) throw new Error(`Conversazione ${convId} non trovata.`);

    const uSet = new Set();
    const qSet = new Set();
    const wSet = new Set();
    (conv.participants || []).forEach((p) => {
      if (p.userId) uSet.add(p.userId);
      (p.sessions || []).forEach((s) => (s.segments || []).forEach((seg) => {
        if (seg.queueId) qSet.add(seg.queueId);
        if (seg.wrapUpCode && !seg.wrapUpName && UUID_RE.test(seg.wrapUpCode)) wSet.add(seg.wrapUpCode);
      }));
    });
    const [uMap, qMap, wMap] = await Promise.all([
      app.resolveUserNames(client, Array.from(uSet)),
      app.resolveQueueNames(client, Array.from(qSet)),
      app.resolveWrapupNames(client, Array.from(wSet))
    ]);
    checkCompareCancel();

    return {
      conv,
      source,
      clientName: client.clientName,
      region: client.region || '',
      userMap: uMap || {},
      queueMap: qMap || {},
      wrapupMap: wMap || {}
    };
  }

  async function runCompareById() {
    const targetId = extractConversationGuid($('pdCompareIdInput').value);
    if (targetId && targetId !== $('pdCompareIdInput').value.trim()) {
      $('pdCompareIdInput').value = targetId;
    }
    const statusEl = $('pdCompareStatus');
    if (!UUID_RE.test(targetId)) {
      statusEl.textContent = 'Inserisci un Conversation ID valido (UUID).';
      statusEl.className = 'pd-status err';
      return;
    }
    if (!pdState.conversation) return;

    const btn = $('pdCompareRunBtn');
    const myCompareGen = ++pdState.compareGen;
    const compareStatusFn = (txt, kind) => {
      if (myCompareGen !== pdState.compareGen) return;
      statusEl.textContent = txt;
      statusEl.className = 'pd-status' + (kind ? ` ${kind}` : '');
    };
    btn.disabled = true;
    compareStatusFn(`Caricamento ${targetId}...`, 'busy');

    try {
      const snapA = captureCurrentSnapshot();
      const snapB = await fetchConversationSnapshotForCompare(targetId, compareStatusFn, myCompareGen);
      if (myCompareGen !== pdState.compareGen) return;
      statusEl.textContent = '';
      statusEl.className = 'pd-status';
      $('pdCompareBar').classList.add('hidden');
      renderDiffPanel(snapA, snapB);
    } catch (e) {
      if (!e.cancelled && myCompareGen === pdState.compareGen) {
        statusEl.textContent = `Errore: ${e.message}`;
        statusEl.className = 'pd-status err';
      }
    } finally {
      if (myCompareGen === pdState.compareGen) btn.disabled = false;
    }
  }

  function flattenAttributesForDiff(conv) {
    const map = {};
    (conv.participants || []).forEach((p) => {
      const role = purposeLabel(p.purpose);
      const attrs = p.attributes || {};
      Object.keys(attrs).forEach((k) => {
        const compKey = `${role} :: ${k}`;
        map[compKey] = {
          role,
          purpose: p.purpose,
          key: k,
          val: attrs[k] == null ? '' : String(attrs[k])
        };
      });
    });
    return map;
  }

  function renderDiffPanel(snapA, snapB) {
    const panel = $('pdDiffPanel');
    panel.textContent = '';

    const mapA = flattenAttributesForDiff(snapA.conv);
    const mapB = flattenAttributesForDiff(snapB.conv);
    const allKeys = Array.from(new Set([...Object.keys(mapA), ...Object.keys(mapB)])).sort((a, b) => a.localeCompare(b));

    const diffs = allKeys.map((ck) => {
      const a = mapA[ck];
      const b = mapB[ck];
      if (a && !b) return { status: 'removed', role: a.role, key: a.key, valA: a.val, valB: '' };
      if (!a && b) return { status: 'added', role: b.role, key: b.key, valA: '', valB: b.val };
      if (a.val !== b.val) return { status: 'changed', role: a.role, key: a.key, valA: a.val, valB: b.val };
      return { status: 'same', role: a.role, key: a.key, valA: a.val, valB: b.val };
    });

    const counts = {
      changed: diffs.filter((d) => d.status === 'changed').length,
      added: diffs.filter((d) => d.status === 'added').length,
      removed: diffs.filter((d) => d.status === 'removed').length,
      same: diffs.filter((d) => d.status === 'same').length
    };

    const head = el('div', { class: 'pd-diff-head' }, [
      el('div', null, [
        el('div', { class: 'pd-info-title', style: 'border:0;margin:0;padding:0;', text: 'Confronto Diff Participant Data' }),
        el('div', {
          class: 'pd-info-sub',
          text: `A: ${snapA.conv.conversationId} (${snapA.clientName})  vs  B: ${snapB.conv.conversationId} (${snapB.clientName})`
        })
      ]),
      el('div', { class: 'pd-diff-badges' }, [
        el('span', { class: 'pd-diff-badge changed', text: `≠ Diverse: ${counts.changed}` }),
        el('span', { class: 'pd-diff-badge added', text: `+ Aggiunte in B: ${counts.added}` }),
        el('span', { class: 'pd-diff-badge removed', text: `- Mancanti in B: ${counts.removed}` }),
        el('span', { class: 'pd-diff-badge same', text: `= Identiche: ${counts.same}` })
      ])
    ]);

    const filterInput = el('input', { type: 'text', class: 'form-input', placeholder: 'Filtra chiavi o valori nel Diff...' });
    const showSameChk = el('input', { type: 'checkbox' });
    const copyDiffBtn = el('button', { type: 'button', class: 'gc-btn gc-btn-secondary btn-sm', text: 'Copia Diff JSON' });
    const closeBtn = el('button', { type: 'button', class: 'gc-btn gc-btn-secondary btn-sm', text: 'Chiudi Diff' });

    copyDiffBtn.addEventListener('click', () => {
      const onlyChanges = diffs.filter((d) => d.status !== 'same');
      copyText(JSON.stringify({ a: snapA.conv.conversationId, b: snapB.conv.conversationId, differences: onlyChanges }, null, 2), 'Diff JSON copiato.');
    });
    closeBtn.addEventListener('click', () => panel.classList.add('hidden'));

    const controls = el('div', { class: 'pd-toolbar', style: 'margin-top:10px;margin-bottom:10px;' }, [
      filterInput,
      el('label', { class: 'pd-chk' }, [showSameChk, el('span', { text: 'Mostra anche identiche' })]),
      copyDiffBtn,
      closeBtn
    ]);

    const tableWrap = el('div');

    const drawTable = () => {
      tableWrap.textContent = '';
      const term = filterInput.value.trim().toLowerCase();
      const showSame = showSameChk.checked;
      const visible = diffs.filter((d) => {
        if (!showSame && d.status === 'same') return false;
        if (!term) return true;
        return d.key.toLowerCase().includes(term) || d.role.toLowerCase().includes(term) || d.valA.toLowerCase().includes(term) || d.valB.toLowerCase().includes(term);
      });

      if (!visible.length) {
        tableWrap.appendChild(el('div', { class: 'pd-empty', text: 'Nessuna differenza trovata con i filtri correnti.' }));
        return;
      }

      const tbody = el('tbody');
      const labels = { changed: '≠ Diversa', added: '+ Aggiunta', removed: '- Mancante', same: '= Identica' };
      visible.forEach((d) => {
        const tr = el('tr', { class: `pd-diff-row ${d.status}` }, [
          el('td', null, [el('span', { class: `pd-diff-badge ${d.status}`, text: labels[d.status] })]),
          el('td', { class: 'key' }, [
            el('div', { text: d.key }),
            el('div', { class: 'pd-info-sub', text: d.role })
          ]),
          el('td', { class: 'val mono', text: d.valA || '—' }),
          el('td', { class: 'val mono', text: d.valB || '—' })
        ]);
        tbody.appendChild(tr);
      });

      tableWrap.appendChild(el('table', { class: 'pd-attr-table' }, [
        el('thead', null, [el('tr', null, [
          el('th', { text: 'Stato' }),
          el('th', { text: 'Attributo / Ruolo' }),
          el('th', { text: `Valore A (${snapA.clientName})` }),
          el('th', { text: `Valore B (${snapB.clientName})` })
        ])]),
        tbody
      ]));
    };

    filterInput.addEventListener('input', drawTable);
    showSameChk.addEventListener('change', drawTable);

    panel.appendChild(head);
    panel.appendChild(controls);
    panel.appendChild(tableWrap);
    drawTable();
    panel.classList.remove('hidden');
    panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  // =========================================================================
  // CROSS-LINK OPERATIONAL CONSOLE
  // =========================================================================
  async function loadAndRenderTranscript() {
    const conv = pdState.conversation;
    const btn = $('pdTranscriptBtn');
    const modal = $('detailModal');
    const modalTitle = $('detailModalTitle');
    const modalBody = $('detailModalBody');
    if (!conv || !btn || !modal || !modalBody) return;

    const convId = conv.id || conv.conversationId;
    if (!convId) return;

    const myTransGen = ++pdState.transcriptGen;
    const client = window.MultiClientApp.getActiveClient();
    btn.disabled = true;
    btn.textContent = 'Caricamento trascrizione...';
    if (modalTitle) modalTitle.textContent = `Trascrizione Interazione · ${convId}`;
    modalBody.textContent = '';
    modalBody.appendChild(el('div', { class: 'helper-text', text: 'Recupero messaggi della conversazione...' }));
    modal.classList.remove('hidden');

    try {
      const app = window.MultiClientApp;
      const items = [];
      const kind = btn.dataset.mediaKind || 'message';
      let rawTranscriptJson = null;

      if (kind === 'chat') {
        const allChatEntities = [];
        let pageNum = 1;
        let nextUri = `/api/v2/conversations/chats/${encodeURIComponent(convId)}/messages?pageSize=100`;
        while (nextUri && pageNum <= 25) {
          const res = await app.clientApiFetchFor(client, nextUri);
          if (myTransGen !== pdState.transcriptGen || modal.classList.contains('hidden')) return;
          const ents = (res && res.entities) || [];
          allChatEntities.push(...ents);
          nextUri = (res && res.nextUri) ? res.nextUri : null;
          pageNum++;
        }
        rawTranscriptJson = { entities: allChatEntities };
        allChatEntities.forEach((m) => {
          const senderName = (m.sender && m.sender.id) || m.senderType || 'Partecipante';
          const isOut = String(m.senderType || '').toLowerCase() === 'agent' || String(m.senderType || '').toLowerCase() === 'workflow';
          items.push({
            ts: m.timestamp || '',
            sender: senderName,
            dir: isOut ? 'outbound' : 'inbound',
            text: m.body || m.text || ''
          });
        });
      } else {
        const msgConv = await app.clientApiFetchFor(client, `/api/v2/conversations/messages/${encodeURIComponent(convId)}`);
        if (myTransGen !== pdState.transcriptGen || modal.classList.contains('hidden')) return;
        const metaById = new Map();
        const msgIds = [];
        (msgConv.participants || []).forEach((p) => {
          const role = purposeLabel(p.purpose || '');
          const sender = p.name || p.participantName || role || 'Partecipante';
          (p.messages || []).forEach((m) => {
            if (!m.messageId) return;
            msgIds.push(m.messageId);
            metaById.set(m.messageId, {
              sender: `${sender}${role && sender !== role ? ` (${role})` : ''}`,
              dir: String(m.direction || '').toLowerCase() === 'outbound' || p.purpose === 'agent' || p.purpose === 'workflow' || p.purpose === 'acd'
                ? 'outbound'
                : 'inbound',
              ts: m.messageTime || ''
            });
          });
        });

        const bulkAll = [];
        const uniqueIds = Array.from(new Set(msgIds));
        for (let i = 0; i < uniqueIds.length; i += 50) {
          const chunk = uniqueIds.slice(i, i + 50);
          const bulk = await app.clientApiFetchFor(client, `/api/v2/conversations/messages/${encodeURIComponent(convId)}/messages/bulk`, {
            method: 'POST',
            body: JSON.stringify(chunk)
          });
          if (myTransGen !== pdState.transcriptGen || modal.classList.contains('hidden')) return;
          const bulkEntities = (bulk && bulk.entities) || (Array.isArray(bulk) ? bulk : []);
          bulkAll.push(...bulkEntities);
          bulkEntities.forEach((d) => {
            const meta = metaById.get(d.id) || {};
            const norm = d.normalizedMessage || {};
            const text = d.textBody
              || norm.text
              || (Array.isArray(norm.content) ? norm.content.map((c) => c.attachment ? `[Allegato: ${c.attachment.filename || c.attachment.mediaType || 'file'}]` : (c.quickReply ? `[QuickReply: ${c.quickReply.text}]` : '')).filter(Boolean).join(' ') : '')
              || '[Messaggio senza testo]';
            items.push({
              ts: d.timestamp || meta.ts || '',
              sender: meta.sender || d.fromAddress || 'Partecipante',
              dir: meta.dir || (String(d.direction || '').toLowerCase() === 'outbound' ? 'outbound' : 'inbound'),
              text
            });
          });
        }
        rawTranscriptJson = { conversation: msgConv, messages: bulkAll };
      }

      items.sort((a, b) => (Date.parse(a.ts || '') || 0) - (Date.parse(b.ts || '') || 0));
      modalBody.textContent = '';

      const rawJsonStr = JSON.stringify(rawTranscriptJson, null, 2);
      const copyTopBtn = el('button', { type: 'button', class: 'gc-btn gc-btn-secondary btn-sm', text: 'Copia JSON' });
      copyTopBtn.addEventListener('click', () => {
        copyText(rawJsonStr, 'JSON trascrizione copiato.');
        copyTopBtn.textContent = 'Copiato!';
        setTimeout(() => { copyTopBtn.textContent = 'Copia JSON'; }, 1600);
      });

      modalBody.appendChild(el('div', { class: 'pd-transcript-head' }, [
        el('strong', { text: `${items.length} messaggi` }),
        copyTopBtn
      ]));

      if (!items.length) {
        modalBody.appendChild(el('div', { class: 'pd-empty', text: 'Nessun messaggio disponibile per questa conversazione.' }));
      } else {
        const listEl = el('div', { class: 'pd-transcript-list', style: 'margin-bottom: 14px;' });
        items.forEach((it) => {
          listEl.appendChild(el('div', { class: `pd-msg-bubble ${it.dir}` }, [
            el('div', { class: 'pd-msg-meta' }, [
              el('strong', { text: it.sender }),
              el('span', { text: it.ts ? fmtDate(it.ts) : '' })
            ]),
            el('div', { class: 'pd-msg-text', text: it.text })
          ]));
        });
        modalBody.appendChild(listEl);
      }

      const rawDetails = el('details', { class: 'pd-raw' }, [
        el('summary', { text: 'Mostra JSON grezzo trascrizione' }),
        el('pre', { class: 'json-pre', text: rawJsonStr })
      ]);
      modalBody.appendChild(rawDetails);
    } catch (err) {
      modalBody.textContent = '';
      modalBody.appendChild(el('div', { class: 'alert alert-warning', text: `Trascrizione non disponibile: ${err.message}` }));
    } finally {
      btn.disabled = false;
      btn.textContent = 'Visualizza Trascrizione';
    }
  }

  function openOpsForConversation() {
    const conv = pdState.conversation;
    if (!conv) return;
    const startMs = conv.conversationStart ? (new Date(conv.conversationStart).getTime() - 5 * 60000) : (Date.now() - 3600000);
    const endBase = conv.conversationEnd ? new Date(conv.conversationEnd).getTime() : Date.now();
    const endMs = endBase + 5 * 60000;

    const flowIds = [];
    (conv.participants || []).forEach((p) => (p.sessions || []).forEach((s) => {
      if (s.flow && s.flow.flowId && !flowIds.includes(s.flow.flowId)) flowIds.push(s.flow.flowId);
    }));

    window.dispatchEvent(new CustomEvent('mc:open-ops', {
      detail: {
        startMs,
        endMs,
        entityId: flowIds.length === 1 ? flowIds[0] : ''
      }
    }));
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
    $('pdGuideDayDate').value = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    $('pdGuideTo').value = toLocalInput(now);
    $('pdGuideFrom').value = toLocalInput(new Date(now.getTime() - 86400000));

    $('pdGuideWindow').addEventListener('change', () => {
      const val = $('pdGuideWindow').value;
      $('pdGuideDayBox').classList.toggle('hidden', val !== 'day');
      $('pdGuideCustomBox').classList.toggle('hidden', val !== 'custom');
    });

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
    ['pdConvId', 'pdCompareIdInput'].forEach((id) => {
      $(id).addEventListener('paste', () => {
        setTimeout(() => {
          const extracted = extractConversationGuid($(id).value);
          if (UUID_RE.test(extracted) && extracted !== $(id).value.trim()) {
            $(id).value = extracted;
          }
        }, 0);
      });
    });
    $('pdConvId').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') runSearch();
    });
    $('pdCancelBtn').addEventListener('click', () => {
      pdState.cancel = true;
    });

    let pdFilterTimer = null;
    $('pdFilterInput').addEventListener('input', () => {
      clearTimeout(pdFilterTimer);
      pdFilterTimer = setTimeout(renderParticipants, 180);
    });
    $('pdViewSel').addEventListener('change', renderParticipants);
    $('pdOnlyWithData').addEventListener('change', renderParticipants);

    $('pdCopyJsonBtn').addEventListener('click', () => {
      if (pdState.conversation) copyText(JSON.stringify(pdState.conversation, null, 2), 'JSON della conversazione copiato.');
    });
    $('pdDownloadJsonBtn').addEventListener('click', downloadJson);

    $('pdGuideSearchBtn').addEventListener('click', () => runGuidedSearch(1));
    ['pdGuideAni', 'pdGuideDnis', 'pdGuideUser', 'pdGuideQueue'].forEach((id) => {
      $(id).addEventListener('keydown', (e) => {
        if (e.key === 'Enter') runGuidedSearch(1);
      });
    });

    if ($('pdTranscriptBtn')) {
      $('pdTranscriptBtn').addEventListener('click', loadAndRenderTranscript);
    }
    $('pdOpenOpsBtn').addEventListener('click', openOpsForConversation);
    $('pdCompareBtn').addEventListener('click', () => {
      $('pdCompareBar').classList.toggle('hidden');
      if (!$('pdCompareBar').classList.contains('hidden')) $('pdCompareIdInput').focus();
    });
    $('pdCompareCloseBtn').addEventListener('click', () => $('pdCompareBar').classList.add('hidden'));
    $('pdCompareRunBtn').addEventListener('click', runCompareById);
    $('pdCompareIdInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') runCompareById();
    });
    $('pdSaveBaselineBtn').addEventListener('click', () => {
      if (!pdState.conversation) return;
      pdState.baseline = captureCurrentSnapshot();
      renderBaselineBanner();
      $('pdCompareBar').classList.add('hidden');
      window.MultiClientApp.showAlert('Baseline (A) salvata. Ora puoi cambiare cliente o cercare un altra chiamata e cliccare "Confronta con Baseline (A)".', 'success');
    });

    window.addEventListener('mc:client-changed', () => {
      pdState.cancel = true;
      pdState.searchGen++;
      pdState.guideGen++;
      pdState.compareGen++;
      pdState.transcriptGen++;
      pdState.conversation = null;
      $('pdResultCard').classList.add('hidden');
      if ($('detailModal') && !$('detailModal').classList.contains('hidden')) {
        $('detailModal').classList.add('hidden');
      }
      if ($('pdTranscriptBtn')) $('pdTranscriptBtn').classList.add('hidden');
      $('pdJobStatus').textContent = '';
      $('pdJobStatus').className = 'pd-status';
      $('pdGuideResults').textContent = '';
      $('pdGuideResults').classList.add('hidden');
      $('pdGuideStatus').textContent = '';
      $('pdGuideStatus').className = 'pd-status';
    });

    window.addEventListener('mc:open-participant', (e) => {
      const convId = e.detail && e.detail.conversationId;
      if (!convId) return;
      $('pdConvId').value = convId;
      window.MultiClientApp.switchTab('tab-participant');
      if (pdState.running) {
        pdState.cancel = true;
        pdState.running = false;
      }
      runSearch();
    });
  }

  document.addEventListener('DOMContentLoaded', initParticipantTool);
})();
