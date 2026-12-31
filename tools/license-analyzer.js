/* ==========================================================================
   License & Access Analyzer — UI, API Orchestration & ECharts
   ========================================================================== */
(function () {
  'use strict';

  const RATE_CARD_STORAGE_KEY = 'gc_license_ratecard_v1';
  const DEFAULT_RATE_CARD = {
    CX4: { named: 155, concurrent: 225, hourly: 1.55 },
    CX3: { named: 115, concurrent: 167, hourly: 1.15 },
    CX2: { named: 95, concurrent: 138, hourly: 0.95 },
    CX1: { named: 75, concurrent: 109, hourly: 0.75 }
  };

  const MAX_CHUNK_DAYS = 31;
  const CHUNK_MS = MAX_CHUNK_DAYS * 86400000;

  const state = {
    cacheByClient: {}, // clientKey -> { windowStartMs, windowEndMs, usersMeta, divisions, roles, presenceByUser, interactingByUser, dataAvailabilityDate }
    activeClientKey: '',
    abortCtrl: null,
    worker: null,
    workerFailed: false,
    reqSeq: 0,
    pendingReqs: new Map(),
    lastResult: null,
    rateCard: loadRateCard(),
    userSearch: '',
    userSort: { col: 'interactingHoursBilled', dir: 'desc' },
    charts: {
      trend: null,
      duration: null,
      heatmap: null,
      cost: null
    },
    resizeObserver: null
  };

  const $ = (id) => document.getElementById(id);

  function loadRateCard() {
    try {
      const raw = localStorage.getItem(RATE_CARD_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.CX1 && parsed.CX2 && parsed.CX3 && parsed.CX4) {
          return parsed;
        }
      }
    } catch {}
    return JSON.parse(JSON.stringify(DEFAULT_RATE_CARD));
  }

  function saveRateCard() {
    try {
      localStorage.setItem(RATE_CARD_STORAGE_KEY, JSON.stringify(state.rateCard));
    } catch {}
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

  function setStatus(text, kind) {
    const el = $('licStatus');
    if (!el) return;
    el.textContent = text;
    el.className = 'pd-status' + (kind ? ` ${kind}` : '');
  }

  function setProgress(pct, show) {
    const wrap = $('licProgressWrap');
    const fill = $('licProgressFill');
    const lbl = $('licProgressPct');
    if (!wrap) return;
    if (!show) {
      wrap.classList.add('hidden');
      return;
    }
    wrap.classList.remove('hidden');
    const clamped = Math.max(0, Math.min(100, Math.round(pct)));
    fill.style.width = `${clamped}%`;
    lbl.textContent = `${clamped}%`;
  }

  function setRunningUI(running) {
    $('licRunBtn').disabled = running;
    $('licRunBtn').classList.toggle('hidden', running);
    $('licCancelBtn').classList.toggle('hidden', !running);
  }

  function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        const err = new Error('Operazione annullata');
        err.name = 'AbortError';
        return reject(err);
      }
      const timer = setTimeout(() => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      function onAbort() {
        clearTimeout(timer);
        const err = new Error('Operazione annullata');
        err.name = 'AbortError';
        reject(err);
      }
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  async function apiFetchWithRetry(client, path, options = {}, signal = null) {
    const maxAttempts = 5;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (signal && signal.aborted) {
        const err = new Error('Operazione annullata');
        err.name = 'AbortError';
        throw err;
      }
      try {
        return await window.MultiClientApp.clientApiFetchFor(
          client,
          path,
          Object.assign({}, options, signal ? { signal } : {})
        );
      } catch (err) {
        if (signal && signal.aborted) {
          const abErr = new Error('Operazione annullata');
          abErr.name = 'AbortError';
          throw abErr;
        }
        if (err && err.name === 'AbortError') throw err;
        const status = err && err.status;
        const isRetryable = status === 429 || status === 502 || status === 503 || status === 504;
        if (!isRetryable || attempt === maxAttempts) throw err;

        let waitMs = Math.min(30000, 1000 * Math.pow(2, attempt - 1)) + Math.floor(Math.random() * 400);
        if (status === 429 && err.retryAfter) {
          const sec = parseInt(err.retryAfter, 10);
          if (!isNaN(sec) && sec > 0) waitMs = (sec * 1000) + 250;
        }
        setStatus(`Rate limit (${status}), attesa ${Math.round(waitMs / 1000)}s (tentativo ${attempt}/${maxAttempts})...`, '');
        await sleep(waitMs, signal);
      }
    }
  }

  async function fetchAllPages(client, basePath, signal) {
    const entities = [];
    let page = 1;
    let pageCount = 1;
    do {
      const sep = basePath.includes('?') ? '&' : '?';
      const data = await apiFetchWithRetry(client, `${basePath}${sep}pageSize=100&pageNumber=${page}`, {}, signal);
      if (Array.isArray(data.entities)) {
        for (let i = 0; i < data.entities.length; i++) entities.push(data.entities[i]);
      } else if (Array.isArray(data)) {
        for (let i = 0; i < data.length; i++) entities.push(data[i]);
        break;
      }
      pageCount = data.pageCount || 1;
      page++;
    } while (page <= pageCount);
    return entities;
  }

  function classifyLicenseTier(defId, defName) {
    const s = `${defId || ''} ${defName || ''}`.toLowerCase();
    if (s.includes('cx4') || s.includes('cloudcx4')) return 'CX4';
    if (s.includes('cx3') || s.includes('cloudcx3')) return 'CX3';
    if (s.includes('cx2') || s.includes('cloudcx2')) return 'CX2';
    if (s.includes('cx1') || s.includes('cloudcx1')) return 'CX1';
    return 'NON_CX';
  }

  function isHourlyDefinition(defId, defName) {
    const s = `${defId || ''} ${defName || ''}`.toLowerCase();
    return s.includes('hourly') && (s.includes('interact') || s.includes('cx'));
  }

  const TIER_RANK = { CX4: 4, CX3: 3, CX2: 2, CX1: 1, NON_CX: 0 };

  function buildMonthAlignedChunks(startMs, endMs) {
    const chunks = [];
    let cur = startMs;
    while (cur < endMs) {
      const d = new Date(cur);
      const nextMonth = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, 0, 0, 0, 0);
      let chunkEnd = Math.min(endMs, nextMonth);
      if (chunkEnd - cur > CHUNK_MS) {
        chunkEnd = cur + CHUNK_MS;
      }
      if (chunkEnd <= cur) chunkEnd = Math.min(endMs, cur + CHUNK_MS);
      chunks.push({ startMs: cur, endMs: chunkEnd });
      cur = chunkEnd;
    }
    return chunks;
  }

  function getSelectedWindowMs() {
    const sel = $('licPeriodSel').value;
    const now = Date.now();
    if (sel === 'custom') {
      const from = new Date($('licDateFrom').value);
      const to = new Date($('licDateTo').value);
      if (isNaN(from) || isNaN(to)) throw new Error('Compila le date Da / A.');
      if (from >= to) throw new Error('La data "Da" deve precedere la data "A".');
      return { windowStartMs: from.getTime(), windowEndMs: to.getTime() };
    }
    if (sel === 'prev_month') {
      const d = new Date();
      const start = new Date(d.getFullYear(), d.getMonth() - 1, 1, 0, 0, 0, 0).getTime();
      const end = new Date(d.getFullYear(), d.getMonth(), 1, 0, 0, 0, 0).getTime();
      return { windowStartMs: start, windowEndMs: end };
    }
    const daysMap = { '7d': 7, '14d': 14, '30d': 30, '60d': 60, '90d': 90 };
    const days = daysMap[sel] || 30;
    return { windowStartMs: now - days * 86400000, windowEndMs: now };
  }

  function resolveBucketMs(windowStartMs, windowEndMs) {
    const val = $('licGranularity').value;
    const spanDays = (windowEndMs - windowStartMs) / 86400000;
    if (val === 'auto') {
      if (spanDays <= 3) return 300000; // 5m
      if (spanDays <= 14) return 900000; // 15m
      if (spanDays <= 45) return 3600000; // 1h
      return 86400000; // 1d
    }
    const ms = parseInt(val, 10) || 3600000;
    // Protect ECharts from >15k points per series on long periods
    if (ms === 300000 && spanDays > 14) return 3600000;
    if (ms === 900000 && spanDays > 45) return 3600000;
    return ms;
  }

  function getTzOffsetMin() {
    if ($('licTzSel').value === 'utc') return 0;
    return -new Date().getTimezoneOffset();
  }

  async function runAnalysis() {
    const client = window.MultiClientApp.getActiveClient();
    if (!client) {
      setStatus('Seleziona e connetti un cliente prima di avviare l\'analisi.', 'err');
      return;
    }

    let windowRange;
    try {
      windowRange = getSelectedWindowMs();
    } catch (err) {
      setStatus(err.message, 'err');
      return;
    }

    const { windowStartMs, windowEndMs } = windowRange;
    if (state.abortCtrl) state.abortCtrl.abort();
    const abortCtrl = new AbortController();
    state.abortCtrl = abortCtrl;
    const signal = abortCtrl.signal;

    setRunningUI(true);
    setProgress(2, true);
    $('licBillableNote').classList.add('hidden');

    try {
      // 1. Metadata: Divisions, Roles, License Definitions, License Users, Users
      setStatus('1/4 Scaricamento anagrafiche (Divisioni, Ruoli, Licenze, Utenti)...', '');

      const [divisionsList, rolesList, licDefsRes, licUsersList, usersList] = await Promise.all([
        fetchAllPages(client, '/api/v2/authorization/divisions', signal),
        fetchAllPages(client, '/api/v2/authorization/roles', signal),
        apiFetchWithRetry(client, '/api/v2/license/definitions', {}, signal),
        fetchAllPages(client, '/api/v2/license/users', signal),
        fetchAllPages(client, '/api/v2/users?state=any&expand=authorization', signal)
      ]);

      const divisionMap = new Map();
      divisionsList.forEach((d) => { if (d.id) divisionMap.set(d.id, d.name || d.id); });

      const roleMap = new Map();
      rolesList.forEach((r) => { if (r.id) roleMap.set(r.id, r.name || r.id); });

      const defsArray = Array.isArray(licDefsRes) ? licDefsRes : (licDefsRes.entities || licDefsRes.definitions || []);
      const defTierMap = new Map();
      const defHourlySet = new Set();
      defsArray.forEach((d) => {
        if (!d.id) return;
        defTierMap.set(d.id, classifyLicenseTier(d.id, d.name));
        if (isHourlyDefinition(d.id, d.name)) defHourlySet.add(d.id);
      });

      const userLicenseMap = new Map(); // userId -> { tier, hasHourlyAddon }
      licUsersList.forEach((lu) => {
        const uid = lu.id || (lu.user && lu.user.id);
        if (!uid) return;
        const licenses = lu.licenses || [];
        let bestTier = 'NON_CX';
        let hasHourly = false;
        licenses.forEach((licId) => {
          const idStr = typeof licId === 'string' ? licId : (licId && licId.id);
          if (!idStr) return;
          const t = defTierMap.get(idStr) || classifyLicenseTier(idStr, '');
          if (TIER_RANK[t] > TIER_RANK[bestTier]) bestTier = t;
          if (defHourlySet.has(idStr) || isHourlyDefinition(idStr, '')) hasHourly = true;
        });
        userLicenseMap.set(uid, { tier: bestTier, hasHourlyAddon: hasHourly });
      });

      const usersMeta = [];
      const userIndexById = new Map();
      usersList.forEach((u) => {
        if (!u.id) return;
        const licInfo = userLicenseMap.get(u.id) || { tier: 'NON_CX', hasHourlyAddon: false };
        const divId = (u.division && u.division.id) || '';
        const divName = (u.division && u.division.name) || divisionMap.get(divId) || 'Home';
        const authRoles = (u.authorization && u.authorization.roles) || [];
        const roleIds = [];
        const roleNames = [];
        authRoles.forEach((r) => {
          if (!r || !r.id) return;
          roleIds.push(r.id);
          roleNames.push(r.name || roleMap.get(r.id) || r.id);
        });

        const meta = {
          id: u.id,
          name: u.name || u.email || u.id,
          email: u.email || '',
          state: u.state || 'active',
          tier: licInfo.tier,
          isCxUser: licInfo.tier !== 'NON_CX',
          hasHourlyAddon: licInfo.hasHourlyAddon,
          divisionId: divId,
          divisionName: divName,
          roleIds,
          roleNames,
          hasOpenSession: false
        };
        userIndexById.set(u.id, meta);
        usersMeta.push(meta);
      });

      setProgress(18, true);

      // Optional best-effort Billable Usage check
      try {
        const sDate = new Date(windowStartMs).toISOString().slice(0, 10);
        const eDate = new Date(windowEndMs).toISOString().slice(0, 10);
        const billRes = await apiFetchWithRetry(
          client,
          `/api/v2/billing/reports/billableusage?startDate=${sDate}&endDate=${eDate}`,
          {},
          signal
        );
        const pill = $('licBillableNote');
        if (billRes && (billRes.totalCount !== undefined || Array.isArray(billRes.usage))) {
          const countInfo = billRes.totalCount !== undefined ? billRes.totalCount : billRes.usage.length;
          pill.textContent = `Billable API: ${countInfo} record rilevati`;
          pill.className = 'gc-pill';
          pill.classList.remove('hidden');
        }
      } catch (billErr) {
        if (billErr && billErr.name === 'AbortError') throw billErr;
        if (billErr && billErr.status === 403) {
          const pill = $('licBillableNote');
          pill.textContent = 'Billable API: permesso opzionale assente (403)';
          pill.className = 'gc-pill gc-pill-warning';
          pill.classList.remove('hidden');
        }
      }

      // 2. Async Jobs in chunks <= 31 days
      const chunks = buildMonthAlignedChunks(windowStartMs, windowEndMs);
      const presenceByUser = {};
      const interactingByUser = {};
      let dataAvailabilityDate = '';
      const nowMs = Date.now();

      for (let c = 0; c < chunks.length; c++) {
        const ch = chunks[c];
        const basePct = 20 + (c / chunks.length) * 70;
        const chunkSpanPct = 70 / chunks.length;
        const intervalStr = `${new Date(ch.startMs).toISOString()}/${new Date(ch.endMs).toISOString()}`;

        setStatus(`2/4 Avvio Analytics Job chunk ${c + 1}/${chunks.length}...`, '');
        const jobRes = await apiFetchWithRetry(
          client,
          '/api/v2/analytics/users/details/jobs',
          { method: 'POST', body: JSON.stringify({ interval: intervalStr }) },
          signal
        );
        const jobId = jobRes && jobRes.jobId;
        if (!jobId) throw new Error('Job ID non restituito da Genesys Cloud.');

        // Poll job status until FULFILLED
        let jobState = String(jobRes.state || 'PENDING').toUpperCase();
        let pollAttempts = 0;
        const maxPolls = 150;
        while (jobState !== 'FULFILLED') {
          if (jobState === 'FAILED' || jobState === 'CANCELLED' || jobState === 'EXPIRED' || jobState === 'ERROR') {
            throw new Error(`Analytics Job terminato con stato ${jobState}`);
          }
          pollAttempts++;
          if (pollAttempts > maxPolls) {
            throw new Error(`Timeout polling Analytics Job (${jobState}).`);
          }
          setStatus(`2/4 Job ${c + 1}/${chunks.length} in esecuzione (${jobState}, poll #${pollAttempts})...`, '');
          await sleep(Math.min(4000, 1200 + pollAttempts * 300), signal);
          const statusRes = await apiFetchWithRetry(client, `/api/v2/analytics/users/details/jobs/${jobId}`, {}, signal);
          jobState = String(statusRes.state || '').toUpperCase();
          if (statusRes.dataAvailabilityDate) dataAvailabilityDate = statusRes.dataAvailabilityDate;
          if (jobState === 'FAILED' || jobState === 'CANCELLED' || jobState === 'EXPIRED' || jobState === 'ERROR') {
            throw new Error(`Analytics Job terminato con stato ${jobState}${statusRes.errorMessage ? ': ' + statusRes.errorMessage : ''}`);
          }
        }
        setProgress(basePct + chunkSpanPct * 0.25, true);

        // Stream pages & compact immediately
        let cursor = null;
        let pageNum = 0;
        do {
          pageNum++;
          setStatus(`3/4 Download & compattazione chunk ${c + 1}/${chunks.length} (pagina ${pageNum})...`, '');
          const q = cursor
            ? `/api/v2/analytics/users/details/jobs/${jobId}/results?pageSize=1000&cursor=${encodeURIComponent(cursor)}`
            : `/api/v2/analytics/users/details/jobs/${jobId}/results?pageSize=1000`;
          const pageData = await apiFetchWithRetry(client, q, {}, signal);
          if (pageData.dataAvailabilityDate) dataAvailabilityDate = pageData.dataAvailabilityDate;

          const details = pageData.userDetails || [];
          for (let i = 0; i < details.length; i++) {
            const ud = details[i];
            const uid = ud.userId;
            if (!uid) continue;
            const meta = userIndexById.get(uid);

            const presList = ud.primaryPresence || [];
            for (let p = 0; p < presList.length; p++) {
              const rec = presList[p];
              if (!rec.systemPresence || rec.systemPresence === 'OFFLINE') continue;
              const sMs = Date.parse(rec.startTime);
              let eMs = rec.endTime ? Date.parse(rec.endTime) : Math.min(nowMs, ch.endMs);
              if (!rec.endTime && meta) meta.hasOpenSession = true;
              if (isNaN(sMs) || isNaN(eMs)) continue;
              const cs = Math.max(windowStartMs, sMs);
              const ce = Math.min(windowEndMs, eMs);
              if (ce > cs) {
                if (!presenceByUser[uid]) presenceByUser[uid] = [];
                presenceByUser[uid].push([cs, ce]);
              }
            }

            const routList = ud.routingStatus || [];
            for (let r = 0; r < routList.length; r++) {
              const rec = routList[r];
              if (rec.routingStatus !== 'INTERACTING' && rec.routingStatus !== 'COMMUNICATING') continue;
              const sMs = Date.parse(rec.startTime);
              const eMs = rec.endTime ? Date.parse(rec.endTime) : Math.min(nowMs, ch.endMs);
              if (isNaN(sMs) || isNaN(eMs)) continue;
              const cs = Math.max(windowStartMs, sMs);
              const ce = Math.min(windowEndMs, eMs);
              if (ce > cs) {
                if (!interactingByUser[uid]) interactingByUser[uid] = [];
                interactingByUser[uid].push([cs, ce]);
              }
            }
          }

          cursor = pageData.cursor || null;
          setProgress(Math.min(90, basePct + chunkSpanPct * (0.25 + Math.min(0.7, pageNum * 0.1))), true);
        } while (cursor);
      }

      // Save compact session cache for this client
      state.cacheByClient[client.key] = {
        windowStartMs,
        windowEndMs,
        usersMeta,
        divisions: divisionsList,
        roles: rolesList,
        presenceByUser,
        interactingByUser,
        dataAvailabilityDate
      };
      state.activeClientKey = client.key;

      populateFilterDropdowns(usersMeta);
      updateAvailabilityPill(dataAvailabilityDate);

      setStatus('4/4 Calcolo metriche e scenari nel Web Worker...', '');
      setProgress(95, true);

      await triggerCompute();
      setProgress(100, false);
    } catch (err) {
      setProgress(0, false);
      if (err && err.name === 'AbortError') {
        setStatus('Analisi annullata dall\'operatore.', '');
      } else {
        setStatus(`Errore: ${err && err.message ? err.message : String(err)}`, 'err');
      }
    } finally {
      setRunningUI(false);
      state.abortCtrl = null;
    }
  }

  function updateAvailabilityPill(iso) {
    const pill = $('licDataAvailPill');
    if (!iso) {
      pill.classList.add('hidden');
      return;
    }
    const d = new Date(iso);
    pill.textContent = `Data Lake: ${isNaN(d) ? iso : d.toLocaleString('it-IT')}`;
    pill.classList.remove('hidden');
  }

  function populateFilterDropdowns(usersMeta) {
    const divSel = $('licFilterDivision');
    const roleSel = $('licFilterRole');
    const divMap = new Map();
    const roleMap = new Map();

    usersMeta.forEach((u) => {
      if (u.divisionId) divMap.set(u.divisionId, u.divisionName);
      for (let i = 0; i < u.roleIds.length; i++) {
        roleMap.set(u.roleIds[i], u.roleNames[i] || u.roleIds[i]);
      }
    });

    const sortedDivs = Array.from(divMap.entries()).sort((a, b) => a[1].localeCompare(b[1]));
    divSel.innerHTML = '<option value="ALL">Tutte le Divisioni</option>' +
      sortedDivs.map(([id, name]) => `<option value="${escapeHtml(id)}">${escapeHtml(name)}</option>`).join('');

    const sortedRoles = Array.from(roleMap.entries()).sort((a, b) => a[1].localeCompare(b[1]));
    roleSel.innerHTML = '<option value="ALL">Tutti i Ruoli</option>' +
      sortedRoles.map(([id, name]) => `<option value="${escapeHtml(id)}">${escapeHtml(name)}</option>`).join('');
  }

  function ensureWorker() {
    if (state.worker || state.workerFailed) return state.worker;
    try {
      const w = new Worker('./tools/license-analyzer.worker.js');
      w.onmessage = (ev) => {
        const msg = ev.data || {};
        const pending = state.pendingReqs.get(msg.reqId);
        if (!pending) return;
        state.pendingReqs.delete(msg.reqId);
        if (msg.type === 'ERROR') pending.reject(new Error(msg.error));
        else pending.resolve(msg.payload);
      };
      w.onerror = () => {
        state.workerFailed = true;
        state.worker = null;
      };
      state.worker = w;
      return w;
    } catch {
      state.workerFailed = true;
      return null;
    }
  }

  function ensureFallbackEngine() {
    if (window.LicenseAnalyzerEngine) return Promise.resolve(window.LicenseAnalyzerEngine);
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = './tools/license-analyzer.worker.js?v=20261231-1';
      s.onload = () => {
        if (window.LicenseAnalyzerEngine) resolve(window.LicenseAnalyzerEngine);
        else reject(new Error('Impossibile caricare il motore di calcolo.'));
      };
      s.onerror = () => reject(new Error('Errore caricamento fallback engine.'));
      document.head.appendChild(s);
    });
  }

  async function runInWorker(type, payload) {
    const w = ensureWorker();
    if (w && !state.workerFailed) {
      const reqId = ++state.reqSeq;
      return new Promise((resolve, reject) => {
        state.pendingReqs.set(reqId, { resolve, reject });
        w.postMessage({ type, reqId, payload });
      });
    }
    const engine = await ensureFallbackEngine();
    return new Promise((resolve, reject) => {
      setTimeout(() => {
        try {
          if (type === 'COMPUTE') resolve(engine.compute(payload));
          else if (type === 'OPTIMIZE_HYBRID_CONCURRENT') resolve(engine.optimizeHybridConcurrent(payload));
        } catch (e) {
          reject(e);
        }
      }, 0);
    });
  }

  function buildComputePayload() {
    const client = window.MultiClientApp.getActiveClient();
    const key = client ? client.key : state.activeClientKey;
    const cached = state.cacheByClient[key];
    if (!cached) return null;

    const zombieToggle = $('licZombieToggle').checked;
    const zombieHours = zombieToggle ? Math.max(1, parseFloat($('licZombieHours').value) || 14) : 0;

    return {
      windowStartMs: cached.windowStartMs,
      windowEndMs: cached.windowEndMs,
      tzOffsetMin: getTzOffsetMin(),
      bucketMs: resolveBucketMs(cached.windowStartMs, cached.windowEndMs),
      usersMeta: cached.usersMeta,
      presenceByUser: cached.presenceByUser,
      interactingByUser: cached.interactingByUser,
      filters: {
        onlyCx: $('licOnlyCxChk').checked,
        tier: $('licFilterTier').value,
        divisionId: $('licFilterDivision').value,
        roleId: $('licFilterRole').value
      },
      groupBy: $('licGroupBy').value,
      zombieCapHours: zombieHours,
      roundingMode: $('licRoundingMode').value,
      rateCard: state.rateCard,
      namedBasis: $('licNamedBasis').value,
      minCommit: Math.max(0, parseFloat($('licMinCommit').value) || 0),
      hybridConcurrentMaxHours: parseInt($('licHMaxSlider').value, 10) || 40
    };
  }

  async function triggerCompute() {
    const payload = buildComputePayload();
    if (!payload) return;

    const result = await runInWorker('COMPUTE', payload);
    state.lastResult = result;
    renderResults(result);
    setStatus(`Analisi completata (${result.kpis.namedActive} utenti attivi su ${result.kpis.provisionedActive} provisionati).`, 'ok');
  }

  async function triggerOptimize() {
    const payload = buildComputePayload();
    if (!payload) return;
    $('licOptimizeBtn').disabled = true;
    try {
      const opt = await runInWorker('OPTIMIZE_HYBRID_CONCURRENT', payload);
      $('licHMaxSlider').value = String(opt.bestHMax);
      $('licHMaxVal').textContent = String(opt.bestHMax);
      $('licOptimizeInfo').textContent = `Soglia ottima trovata: ${opt.bestHMax} h/mese (~${opt.bestCost.toLocaleString('it-IT', { style: 'currency', currency: 'EUR' })}/mese)`;
      await triggerCompute();
    } finally {
      $('licOptimizeBtn').disabled = false;
    }
  }

  function renderResults(res) {
    $('licFiltersCard').classList.remove('hidden');
    $('licChartsCard').classList.remove('hidden');
    $('licEconomicsCard').classList.remove('hidden');
    $('licDetailsCard').classList.remove('hidden');

    const k = res.kpis;
    $('licComputeTimePill').textContent = `Calcolo Worker: ${res.computeTimeMs} ms`;

    const exclPill = $('licExcludedPill');
    exclPill.textContent = `Esclusi Non-CX: ${k.excludedNonCx}`;
    exclPill.classList.toggle('hidden', !$('licOnlyCxChk').checked);

    $('licRoleWarningBadge').classList.toggle('hidden', $('licGroupBy').value !== 'ROLE');

    $('licZombieInfo').textContent = $('licZombieToggle').checked
      ? `(${k.totalZombieSessions} sessioni troncate su ${k.totalZombieUsers} utenti)`
      : '';

    // KPI Strip
    $('licKpiProvisioned').textContent = String(k.provisionedActive);
    $('licKpiInactiveSub').textContent = k.inactiveWithActivity > 0 ? `+${k.inactiveWithActivity} inattivi/eliminati con attività` : 'Solo utenti active';
    $('licKpiNamedActive').textContent = `${k.namedActive} (${k.dormantPct}% dorm.)`;
    $('licKpiDormantSub').textContent = `${k.dormantCount} licenze a 0 accessi`;
    $('licKpiPeakAbs').textContent = String(k.peakAbsolute);
    $('licKpiPeakAbsSub').textContent = `Su finestra ${k.windowDays} gg`;
    $('licKpiPeak30m').textContent = String(k.peakBillable30m);
    $('licKpiPeak30mSub').textContent = k.monthsCount > 1
      ? `Max mensile: ${k.peakMonthlyMax30m} | Media: ${k.peakMonthlyAvg30m}`
      : 'Soglia ≥30 min non contigui';
    $('licKpiRatio').textContent = `${k.concurrencyRatioPct}%`;
    $('licKpiRatioSub').textContent = 'Picco 30m / Named Attivi';
    $('licKpiInteracting').textContent = `${k.totalInteractingHours} h`;
    $('licKpiInteractingSub').textContent = `Media ${k.avgInteractingPerActive} h / attivo`;

    const divNote = $('licDiversificationNote');
    if (res.timeSeries.isStackable && $('licGroupBy').value !== 'TOTAL' && k.sumGroupPeaks30m > k.peakBillable30m) {
      divNote.textContent = `Effetto diversificazione picchi: Σ picchi gruppi = ${k.sumGroupPeaks30m} vs picco globale = ${k.peakBillable30m}`;
    } else {
      divNote.textContent = '';
    }

    $('licProjectionBadge').classList.toggle('hidden', !k.isProjected30d);

    renderCharts(res);
    renderScenariosTable(res.economics);
    renderAggTable(res.groupSummary);
    renderUsersTable(res.userRows);
    renderAnomaliesTable(res.anomalies);
  }

  function getThemeColors() {
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    return {
      isDark,
      text: isDark ? '#cbd5e1' : '#475569',
      title: isDark ? '#f1f5f9' : '#0f172a',
      grid: isDark ? 'rgba(148, 163, 184, 0.16)' : 'rgba(148, 163, 184, 0.25)',
      bg: 'transparent'
    };
  }

  function ensureChart(key, elId) {
    if (typeof window.echarts === 'undefined') return null;
    if (!state.charts[key]) {
      const el = $(elId);
      if (!el) return null;
      state.charts[key] = window.echarts.init(el);
    }
    return state.charts[key];
  }

  function renderCharts(res) {
    const tc = getThemeColors();
    const k = res.kpis;

    // 1. Trend Concorrenza
    const trendChart = ensureChart('trend', 'licTrendChart');
    if (trendChart) {
      const stackName = res.timeSeries.isStackable && res.timeSeries.series.length > 1 ? 'total' : undefined;
      const series = res.timeSeries.series.map((s) => ({
        name: s.name,
        type: 'line',
        smooth: false,
        showSymbol: false,
        stack: stackName,
        areaStyle: { opacity: stackName ? 0.35 : 0.18 },
        data: s.data
      }));

      if (series.length) {
        series[0].markLine = {
          silent: true,
          symbol: 'none',
          label: { color: tc.text, fontSize: 11 },
          data: [
            { yAxis: k.peakBillable30m, name: 'Picco 30m', lineStyle: { color: '#ef4444', type: 'dashed' }, label: { formatter: `Picco 30m: ${k.peakBillable30m}` } },
            { yAxis: k.namedActive, name: 'Named Attivi', lineStyle: { color: '#3b82f6', type: 'dotted' }, label: { formatter: `Named Attivi: ${k.namedActive}` } }
          ]
        };
      }

      trendChart.setOption({
        backgroundColor: tc.bg,
        tooltip: { trigger: 'axis' },
        legend: { top: 0, textStyle: { color: tc.text }, type: 'scroll' },
        grid: { left: 48, right: 24, top: 36, bottom: 56 },
        xAxis: { type: 'time', axisLabel: { color: tc.text }, splitLine: { show: false } },
        yAxis: { type: 'value', name: 'Utenti', nameTextStyle: { color: tc.text }, axisLabel: { color: tc.text }, splitLine: { lineStyle: { color: tc.grid } } },
        dataZoom: [
          { type: 'inside' },
          { type: 'slider', height: 22, bottom: 8, textStyle: { color: tc.text } }
        ],
        series
      }, true);
    }

    // 2. Load Duration Curve
    const durChart = ensureChart('duration', 'licDurationChart');
    if (durChart) {
      durChart.setOption({
        backgroundColor: tc.bg,
        tooltip: {
          trigger: 'axis',
          formatter: (params) => {
            const p = params[0];
            if (!p) return '';
            return `Concorrenti ≥ <b>${p.data[1]}</b><br/>Durata cumulata: <b>${p.data[0]} min</b>`;
          }
        },
        grid: { left: 48, right: 24, top: 24, bottom: 42 },
        xAxis: {
          type: 'value',
          name: 'Minuti cumulati',
          nameLocation: 'middle',
          nameGap: 25,
          nameTextStyle: { color: tc.text },
          axisLabel: { color: tc.text },
          splitLine: { lineStyle: { color: tc.grid } }
        },
        yAxis: {
          type: 'value',
          name: 'Utenti',
          nameTextStyle: { color: tc.text },
          axisLabel: { color: tc.text },
          splitLine: { lineStyle: { color: tc.grid } }
        },
        series: [{
          type: 'line',
          step: 'end',
          showSymbol: false,
          areaStyle: { opacity: 0.2 },
          data: res.loadDurationCurve,
          markLine: {
            silent: true,
            symbol: 'none',
            data: [{
              xAxis: 30,
              lineStyle: { color: '#ef4444', type: 'dashed' },
              label: { formatter: 'Soglia 30m', color: '#ef4444' }
            }]
          }
        }]
      }, true);
    }

    // 3. Heatmap 7x24
    const heatChart = ensureChart('heatmap', 'licHeatmapChart');
    if (heatChart) {
      const days = ['Lun', 'Mar', 'Mer', 'Gio', 'Ven', 'Sab', 'Dom'];
      const hours = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0'));
      const maxVal = Math.max(1, k.peakAbsolute);

      heatChart.setOption({
        backgroundColor: tc.bg,
        tooltip: {
          position: 'top',
          formatter: (p) => `${days[p.data[1]]} ore ${hours[p.data[0]]}:00 — Max <b>${p.data[2]}</b> concorrenti`
        },
        grid: { left: 48, right: 20, top: 14, bottom: 48 },
        xAxis: { type: 'category', data: hours, axisLabel: { color: tc.text, fontSize: 10 }, splitArea: { show: true } },
        yAxis: { type: 'category', data: days, inverse: true, axisLabel: { color: tc.text }, splitArea: { show: true } },
        visualMap: {
          min: 0,
          max: maxVal,
          calculable: true,
          orient: 'horizontal',
          left: 'center',
          bottom: 0,
          itemHeight: 120,
          textStyle: { color: tc.text, fontSize: 11 }
        },
        series: [{
          name: 'Picco',
          type: 'heatmap',
          data: res.heatmapMatrix
        }]
      }, true);
    }

    // 4. Economics Bar Chart
    const costChart = ensureChart('cost', 'licCostChart');
    if (costChart) {
      const sc = res.economics.scenarios.slice().reverse();
      costChart.setOption({
        backgroundColor: tc.bg,
        tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
        grid: { left: 170, right: 30, top: 16, bottom: 32 },
        xAxis: {
          type: 'value',
          axisLabel: { color: tc.text, formatter: '€{value}' },
          splitLine: { lineStyle: { color: tc.grid } }
        },
        yAxis: {
          type: 'category',
          data: sc.map((s) => s.name),
          axisLabel: { color: tc.text, fontSize: 11 }
        },
        series: [{
          type: 'bar',
          data: sc.map((s) => ({
            value: s.monthlyCost,
            itemStyle: { color: s.isBest ? '#10b981' : '#3b82f6' }
          })),
          label: {
            show: true,
            position: 'right',
            color: tc.text,
            formatter: (p) => `€${Number(p.value).toLocaleString('it-IT')}`
          }
        }]
      }, true);
    }
  }

  function renderRateCardInputs() {
    const tbody = $('licRateCardTbody');
    const tiers = ['CX4', 'CX3', 'CX2', 'CX1'];
    tbody.innerHTML = tiers.map((t) => {
      const rc = state.rateCard[t];
      return `<tr>
        <td><strong>${t}</strong></td>
        <td><input type="number" class="form-input lic-rc-input" data-tier="${t}" data-field="named" value="${rc.named}" min="0" step="1" /></td>
        <td><input type="number" class="form-input lic-rc-input" data-tier="${t}" data-field="concurrent" value="${rc.concurrent}" min="0" step="1" /></td>
        <td><input type="number" class="form-input lic-rc-input" data-tier="${t}" data-field="hourly" value="${rc.hourly}" min="0" step="0.05" /></td>
      </tr>`;
    }).join('');
  }

  function fmtEur(v) {
    return Number(v || 0).toLocaleString('it-IT', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 });
  }

  function renderScenariosTable(econ) {
    const tbody = $('licScenariosTbody');
    tbody.innerHTML = econ.scenarios.map((s) => {
      const rowCls = s.isBest ? 'lic-row-best' : '';
      const badge = s.isBest ? ' <span class="gc-pill gc-pill-success">Ottimo</span>' : '';
      const delta = s.isBest ? '—' : `+${fmtEur(s.deltaVsBest)}/m`;
      return `<tr class="${rowCls}">
        <td><strong>${escapeHtml(s.name)}</strong>${badge}</td>
        <td class="mono">${fmtEur(s.monthlyCost)}</td>
        <td class="mono">${fmtEur(s.annualCost)}</td>
        <td class="mono">${delta}</td>
        <td>${escapeHtml(s.note)}</td>
      </tr>`;
    }).join('');
  }

  function renderAggTable(rows) {
    const tbody = $('licAggTbody');
    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="7" class="empty-cell">Nessun dato nel filtro corrente.</td></tr>';
      return;
    }
    tbody.innerHTML = rows.map((r) => `<tr>
      <td><strong>${escapeHtml(r.label)}</strong></td>
      <td class="mono">${r.provisioned}</td>
      <td class="mono">${r.active}</td>
      <td class="mono">${r.dormant}</td>
      <td class="mono">${r.peakAbsolute}</td>
      <td class="mono"><strong>${r.peakBillable30m}</strong></td>
      <td class="mono">${r.interactingHours} h</td>
    </tr>`).join('');
  }

  function badgeForRec(rec) {
    const map = {
      Hourly: 'lic-badge-hourly',
      Named: 'lic-badge-named',
      Dormiente: 'lic-badge-dormant',
      'Admin/Non-Eligible': 'lic-badge-admin',
      'Non-CX': 'lic-badge-noncx'
    };
    const cls = map[rec] || '';
    return `<span class="lic-badge ${cls}">${escapeHtml(rec)}</span>`;
  }

  function renderUsersTable(rows) {
    const q = state.userSearch.trim().toLowerCase();
    let filtered = rows;
    if (q) {
      filtered = rows.filter((u) =>
        u.name.toLowerCase().includes(q) ||
        u.email.toLowerCase().includes(q) ||
        u.divisionName.toLowerCase().includes(q) ||
        u.roleNames.toLowerCase().includes(q)
      );
    }

    const { col, dir } = state.userSort;
    const mult = dir === 'asc' ? 1 : -1;
    const sorted = filtered.slice().sort((a, b) => {
      const va = a[col];
      const vb = b[col];
      if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * mult;
      return String(va || '').localeCompare(String(vb || '')) * mult;
    });

    $('licUserCountNote').textContent = `${sorted.length} utenti visualizzati`;
    const maxRender = 500;
    const slice = sorted.slice(0, maxRender);
    const tbody = $('licUsersTbody');

    if (!slice.length) {
      tbody.innerHTML = '<tr><td colspan="10" class="empty-cell">Nessun utente trovato.</td></tr>';
      return;
    }

    tbody.innerHTML = slice.map((u) => `<tr>
      <td><strong>${escapeHtml(u.name)}</strong><div class="lic-sub-email">${escapeHtml(u.email)}</div></td>
      <td><span class="type-chip">${escapeHtml(u.tier)}</span></td>
      <td>${escapeHtml(u.divisionName)}</td>
      <td class="lic-roles-cell">${escapeHtml(u.roleNames || '—')}</td>
      <td>${escapeHtml(u.state)}</td>
      <td class="mono">${u.activeDays}</td>
      <td class="mono">${u.onlineHours}</td>
      <td class="mono">${u.maxSessionHours}</td>
      <td class="mono">${u.interactingHoursBilled}</td>
      <td>${badgeForRec(u.recommendation)}</td>
    </tr>`).join('');
  }

  function renderAnomaliesTable(anomalies) {
    const tbody = $('licAnomaliesTbody');
    if (!anomalies.length) {
      tbody.innerHTML = '<tr><td colspan="5" class="empty-cell">Nessuna anomalia rilevata.</td></tr>';
      return;
    }
    tbody.innerHTML = anomalies.slice(0, 500).map((a) => `<tr>
      <td><strong>${escapeHtml(a.name)}</strong></td>
      <td>${escapeHtml(a.tier)}</td>
      <td>${escapeHtml(a.divisionName)}</td>
      <td><span class="lic-badge ${a.type === 'Dormiente' ? 'lic-badge-dormant' : 'lic-badge-zombie'}">${escapeHtml(a.type)}</span></td>
      <td>${escapeHtml(a.detail)}</td>
    </tr>`).join('');
  }

  function csvEscape(v) {
    const s = String(v === null || v === undefined ? '' : v);
    if (s.includes(';') || s.includes('"') || s.includes('\n')) {
      return `"${s.replace(/"/g, '""')}"`;
    }
    return s;
  }

  function downloadBlob(filename, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function exportSummaryCsv() {
    if (!state.lastResult) return;
    const header = ['Gruppo', 'Provisionati', 'Attivi', 'Dormienti', 'Picco Assoluto', 'Picco Billable 30m', 'Ore Interacting'];
    const lines = [header.join(';')];
    state.lastResult.groupSummary.forEach((r) => {
      lines.push([r.label, r.provisioned, r.active, r.dormant, r.peakAbsolute, r.peakBillable30m, r.interactingHours].map(csvEscape).join(';'));
    });
    downloadBlob('license-summary.csv', '\uFEFF' + lines.join('\r\n'), 'text/csv;charset=utf-8');
  }

  function exportUsersCsv() {
    if (!state.lastResult) return;
    const header = ['Utente', 'Email', 'Tier', 'Division', 'Ruoli', 'Stato', 'Giorni Attivi', 'Ore Online', 'Max Sessione', 'Ore Interacting Fatturate', 'Eleggibile Hourly', 'Raccomandazione'];
    const lines = [header.join(';')];
    state.lastResult.userRows.forEach((u) => {
      lines.push([
        u.name, u.email, u.tier, u.divisionName, u.roleNames, u.state,
        u.activeDays, u.onlineHours, u.maxSessionHours, u.interactingHoursBilled,
        u.hourlyEligible ? 'SI' : 'NO', u.recommendation
      ].map(csvEscape).join(';'));
    });
    downloadBlob('license-users.csv', '\uFEFF' + lines.join('\r\n'), 'text/csv;charset=utf-8');
  }

  function exportJson() {
    if (!state.lastResult) return;
    downloadBlob('license-analysis.json', JSON.stringify(state.lastResult, null, 2), 'application/json;charset=utf-8');
  }

  function resizeAllCharts() {
    Object.values(state.charts).forEach((ch) => {
      if (ch) ch.resize();
    });
  }

  function bindEvents() {
    renderRateCardInputs();

    $('licPeriodSel').addEventListener('change', () => {
      $('licCustomDatesRow').classList.toggle('hidden', $('licPeriodSel').value !== 'custom');
    });

    $('licRunBtn').addEventListener('click', runAnalysis);
    $('licCancelBtn').addEventListener('click', () => {
      if (state.abortCtrl) state.abortCtrl.abort();
    });

    // Reactive zero-API filter controls
    const reactiveIds = [
      'licOnlyCxChk', 'licTzSel', 'licFilterTier', 'licFilterDivision',
      'licFilterRole', 'licGroupBy', 'licGranularity', 'licRoundingMode',
      'licZombieToggle', 'licZombieHours', 'licNamedBasis', 'licMinCommit'
    ];
    reactiveIds.forEach((id) => {
      $(id).addEventListener('change', () => { if (state.lastResult) triggerCompute(); });
    });

    $('licHMaxSlider').addEventListener('input', () => {
      $('licHMaxVal').textContent = $('licHMaxSlider').value;
    });
    $('licHMaxSlider').addEventListener('change', () => {
      if (state.lastResult) triggerCompute();
    });
    $('licOptimizeBtn').addEventListener('click', triggerOptimize);

    $('licRateCardTbody').addEventListener('change', (e) => {
      const inp = e.target.closest('.lic-rc-input');
      if (!inp) return;
      const tier = inp.getAttribute('data-tier');
      const field = inp.getAttribute('data-field');
      const val = Math.max(0, parseFloat(inp.value) || 0);
      state.rateCard[tier][field] = val;
      saveRateCard();
      if (state.lastResult) triggerCompute();
    });

    $('licApplyMultiplierBtn').addEventListener('click', () => {
      const mult = Math.max(1, parseFloat($('licConcMultiplier').value) || 1.45);
      ['CX4', 'CX3', 'CX2', 'CX1'].forEach((t) => {
        state.rateCard[t].concurrent = Math.round(state.rateCard[t].named * mult);
      });
      saveRateCard();
      renderRateCardInputs();
      if (state.lastResult) triggerCompute();
    });

    $('licResetRatesBtn').addEventListener('click', () => {
      state.rateCard = JSON.parse(JSON.stringify(DEFAULT_RATE_CARD));
      saveRateCard();
      renderRateCardInputs();
      if (state.lastResult) triggerCompute();
    });

    // Subtabs
    document.querySelectorAll('.lic-subtab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.getAttribute('data-subtab');
        document.querySelectorAll('.lic-subtab-btn').forEach((b) => {
          const active = b === btn;
          b.classList.toggle('active', active);
          b.classList.toggle('gc-btn-primary', active);
          b.classList.toggle('gc-btn-secondary', !active);
        });
        $('licSubtabAgg').classList.toggle('hidden', target !== 'agg');
        $('licSubtabUsers').classList.toggle('hidden', target !== 'users');
        $('licSubtabAnomalies').classList.toggle('hidden', target !== 'anomalies');
      });
    });

    // Users search & sort
    $('licUserSearch').addEventListener('input', (e) => {
      state.userSearch = e.target.value;
      if (state.lastResult) renderUsersTable(state.lastResult.userRows);
    });

    $('licUsersTable').querySelectorAll('th.lic-sortable').forEach((th) => {
      th.addEventListener('click', () => {
        const col = th.getAttribute('data-sort');
        if (state.userSort.col === col) {
          state.userSort.dir = state.userSort.dir === 'asc' ? 'desc' : 'asc';
        } else {
          state.userSort.col = col;
          state.userSort.dir = col === 'name' || col === 'divisionName' ? 'asc' : 'desc';
        }
        if (state.lastResult) renderUsersTable(state.lastResult.userRows);
      });
    });

    // Exports
    $('licExportSummaryCsv').addEventListener('click', exportSummaryCsv);
    $('licExportUsersCsv').addEventListener('click', exportUsersCsv);
    $('licExportJson').addEventListener('click', exportJson);

    // Theme & Tab resize
    window.addEventListener('mc:theme-changed', () => {
      if (state.lastResult) renderCharts(state.lastResult);
    });

    window.addEventListener('mc:client-changed', (ev) => {
      const client = ev.detail && ev.detail.client;
      if (state.abortCtrl) state.abortCtrl.abort();
      if (!client || client.key !== state.activeClientKey) {
        state.lastResult = null;
        $('licFiltersCard').classList.add('hidden');
        $('licChartsCard').classList.add('hidden');
        $('licEconomicsCard').classList.add('hidden');
        $('licDetailsCard').classList.add('hidden');
        $('licDataAvailPill').classList.add('hidden');
        $('licExcludedPill').classList.add('hidden');
        $('licBillableNote').classList.add('hidden');
        setStatus(client ? `Cliente "${client.clientName}" selezionato. Premi Avvia Analisi.` : 'Seleziona un cliente connesso e avvia l\'analisi.', '');
      }
    });

    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.getAttribute('data-tab') === 'tab-licensing') {
          setTimeout(resizeAllCharts, 40);
        }
      });
    });

    if (typeof ResizeObserver !== 'undefined') {
      state.resizeObserver = new ResizeObserver(() => resizeAllCharts());
      ['licTrendChart', 'licDurationChart', 'licHeatmapChart', 'licCostChart'].forEach((id) => {
        const el = $(id);
        if (el) state.resizeObserver.observe(el);
      });
    }
  }

  document.addEventListener('DOMContentLoaded', bindEvents);
})();
