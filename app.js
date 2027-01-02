(function () {
  'use strict';

  // =========================================================================
  // CONFIGURAZIONE & REGIONS
  // =========================================================================
  const REGIONS = [
    { domain: 'mypurecloud.ie',     label: 'mypurecloud.ie (EU West 1 - Ireland)' },
    { domain: 'euw2.pure.cloud',    label: 'euw2.pure.cloud (EU West 2 - London)' },
    { domain: 'mypurecloud.de',     label: 'mypurecloud.de (EU Central 1 - Frankfurt)' },
    { domain: 'euc2.pure.cloud',    label: 'euc2.pure.cloud (EU Central 2 - Zurich)' },
    { domain: 'mypurecloud.com',    label: 'mypurecloud.com (US East 1 - Virginia)' },
    { domain: 'usw2.pure.cloud',    label: 'usw2.pure.cloud (US West 2 - Oregon)' },
    { domain: 'cac1.pure.cloud',    label: 'cac1.pure.cloud (Canada Central)' },
    { domain: 'sae1.pure.cloud',    label: 'sae1.pure.cloud (South America East)' },
    { domain: 'mypurecloud.com.au', label: 'mypurecloud.com.au (AP Southeast 2 - Sydney)' },
    { domain: 'mypurecloud.jp',     label: 'mypurecloud.jp (AP Northeast 1 - Tokyo)' },
    { domain: 'apne2.pure.cloud',   label: 'apne2.pure.cloud (AP Northeast 2 - Seoul)' },
    { domain: 'aps1.pure.cloud',    label: 'aps1.pure.cloud (AP South 1 - Mumbai)' }
  ];

  const DT_STORAGE_KEY = 'gc_multiclient_dt_id_v1';
  const PROXY_STORAGE_KEY = 'gc_multiclient_proxy_url_v1';
  const THEME_STORAGE_KEY = 'gc_multiclient_theme_v1';
  const MASTER_PASS_SESSION_KEY = 'gc_multiclient_master_pass_v1';
  const RECENT_CLIENTS_KEY = 'gc_multiclient_recent_clients_v1';
  const MAX_RECENT_CLIENTS = 6;

  const gcAuth = window.GCAuth.createClient({
    appKey: 'multiclient_hub',
    defaultClientId: '',
    defaultRegion: 'mypurecloud.ie'
  });

  // =========================================================================
  // STATO APPLICAZIONE
  // =========================================================================
  const state = {
    authenticated: false,
    me: null,
    org: null,
    datatableId: '',
    proxyUrl: '',
    allClients: [],       // tutte le righe della Data Table (per Admin)
    clients: [],          // solo righe attive (per selettore operativo)
    selectedClient: null, // riga cliente selezionata
    clientTokens: {},     // key -> { token, expiresAt, region, clientId }
    userCacheByClient: {},  // clientKey -> { userId: userObj }
    queueCacheByClient: {}, // clientKey -> { queueId: queueObj }
    wrapupCacheByClient: {}, // clientKey -> { wrapupId: wrapupObj }
    editingKey: null,     // key in modifica nel tab Admin
    activeTab: 'tab-participant'
  };

  function $(id) {
    return document.getElementById(id);
  }

  // =========================================================================
  // ALERT HELPERS
  // =========================================================================
  function clearAlerts() {
    $('alertContainer').textContent = '';
  }

  function showAlert(message, type = 'info', durationMs = null) {
    const box = document.createElement('div');
    box.className = `alert alert-${type}`;

    const span = document.createElement('span');
    span.textContent = message;

    let timerId = null;
    const dismiss = () => {
      if (timerId) {
        clearTimeout(timerId);
        timerId = null;
      }
      if (!box.parentNode) return;
      box.classList.add('alert-leaving');
      setTimeout(() => box.remove(), 260);
    };

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'alert-close';
    btn.textContent = '×';
    btn.addEventListener('click', dismiss);

    box.appendChild(span);
    box.appendChild(btn);
    $('alertContainer').appendChild(box);

    const ttl = durationMs !== null
      ? durationMs
      : (type === 'warning' || type === 'error' ? 6500 : 4500);
    if (ttl > 0) {
      timerId = setTimeout(dismiss, ttl);
      box.addEventListener('mouseenter', () => {
        if (timerId) {
          clearTimeout(timerId);
          timerId = null;
        }
      });
      box.addEventListener('mouseleave', () => {
        if (!timerId && box.parentNode && !box.classList.contains('alert-leaving')) {
          timerId = setTimeout(dismiss, 2500);
        }
      });
    }
  }

  // =========================================================================
  // API ORG INTERNA (PKCE)
  // =========================================================================
  async function internalApiFetch(path, options = {}) {
    const res = await gcAuth.apiFetch(path, options);
    const text = await res.text();
    let data = null;
    if (text) {
      try { data = JSON.parse(text); } catch { data = text; }
    }
    if (!res.ok) {
      const msg = (data && (data.message || data.error_description || data.error)) || `HTTP ${res.status}`;
      const err = new Error(msg);
      err.status = res.status;
      err.body = data;
      const retryAfterRaw = res.headers && res.headers.get ? res.headers.get('Retry-After') : null;
      if (retryAfterRaw) {
        const parsedRa = Number(retryAfterRaw);
        if (Number.isFinite(parsedRa)) err.retryAfter = parsedRa;
      }
      throw err;
    }
    return data;
  }

  function openGearLayer(focusPassphrase = false) {
    const modal = $('gearLayerModal');
    if (!modal) return;
    syncSettingsUI();
    modal.classList.remove('hidden');
    if (focusPassphrase && $('masterKeyInput')) {
      setTimeout(() => $('masterKeyInput').focus(), 30);
    }
  }

  function closeGearLayer() {
    const modal = $('gearLayerModal');
    if (modal) modal.classList.add('hidden');
  }

  function updateGearPassDot() {
    const dot = $('gearPassDot');
    if (!dot) return;
    const hasPass = Boolean($('masterKeyInput') && $('masterKeyInput').value);
    dot.classList.toggle('hidden', !hasPass);
  }

  function saveSessionPassphrase(pass) {
    try {
      if (pass) sessionStorage.setItem(MASTER_PASS_SESSION_KEY, pass);
      else sessionStorage.removeItem(MASTER_PASS_SESSION_KEY);
    } catch {}
    updateGearPassDot();
  }

  function loadSessionPassphrase() {
    let saved = '';
    try { saved = sessionStorage.getItem(MASTER_PASS_SESSION_KEY) || ''; } catch {}
    if (saved) {
      if ($('masterKeyInput')) $('masterKeyInput').value = saved;
      if ($('admPassphrase')) $('admPassphrase').value = saved;
    }
    updateGearPassDot();
  }

  // =========================================================================
  // CRYPTO HELPERS (AES-256-GCM + PBKDF2 via Web Crypto API)
  // =========================================================================
  function bytesToB64(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }

  function b64ToBytes(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  async function deriveAesKey(passphrase, salt, usage) {
    const enc = new TextEncoder();
    const baseKey = await window.crypto.subtle.importKey(
      'raw',
      enc.encode(passphrase),
      'PBKDF2',
      false,
      ['deriveKey']
    );
    return window.crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations: 120000, hash: 'SHA-256' },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      [usage]
    );
  }

  async function encryptSecret(plainText, passphrase) {
    if (!passphrase) throw new Error('Inserisci la Master Passphrase per cifrare il secret.');
    const salt = window.crypto.getRandomValues(new Uint8Array(16));
    const iv = window.crypto.getRandomValues(new Uint8Array(12));
    const key = await deriveAesKey(passphrase, salt, 'encrypt');
    const cipherBuf = await window.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      key,
      new TextEncoder().encode(plainText)
    );
    return `v1:${bytesToB64(salt)}:${bytesToB64(iv)}:${bytesToB64(new Uint8Array(cipherBuf))}`;
  }

  async function decryptSecret(encValue, passphrase) {
    if (!passphrase) throw new Error('Inserisci la Master Passphrase per decifrare il secret del cliente.');
    const parts = String(encValue || '').split(':');
    if (parts.length !== 4 || (parts[0] !== 'v1' && parts[0] !== 'enc')) {
      throw new Error('Formato secret cifrato non riconosciuto.');
    }
    const salt = b64ToBytes(parts[1]);
    const iv = b64ToBytes(parts[2]);
    const cipherBytes = b64ToBytes(parts[3]);
    const key = await deriveAesKey(passphrase, salt, 'decrypt');
    try {
      const plainBuf = await window.crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipherBytes);
      return new TextDecoder().decode(plainBuf);
    } catch {
      throw new Error('Passphrase errata o secret corrotto.');
    }
  }

  // =========================================================================
  // CONFIGURAZIONE & SETTINGS DRAWER
  // =========================================================================
  function populateRegions() {
    ['cfgRegion', 'admRegion'].forEach((id) => {
      const sel = $(id);
      if (!sel) return;
      sel.textContent = '';
      REGIONS.forEach((r) => {
        const opt = document.createElement('option');
        opt.value = r.domain;
        opt.textContent = r.label;
        sel.appendChild(opt);
      });
    });
  }

  function loadDatatableIdSetting() {
    const sp = new URLSearchParams(window.location.search);
    const fromUrl = (sp.get('datatableId') || sp.get('dtId') || '').trim();
    if (fromUrl) {
      try { localStorage.setItem(DT_STORAGE_KEY, fromUrl); } catch {}
      state.datatableId = fromUrl;
      return fromUrl;
    }
    let saved = '';
    try { saved = localStorage.getItem(DT_STORAGE_KEY) || ''; } catch {}
    state.datatableId = saved;
    return saved;
  }

  function saveDatatableIdSetting(id) {
    state.datatableId = String(id || '').trim();
    try {
      if (state.datatableId) localStorage.setItem(DT_STORAGE_KEY, state.datatableId);
      else localStorage.removeItem(DT_STORAGE_KEY);
    } catch {}
  }

  function loadProxyUrlSetting() {
    const sp = new URLSearchParams(window.location.search);
    const fromUrl = (sp.get('proxyUrl') || sp.get('tokenProxy') || '').trim().replace(/\/+$/, '');
    if (fromUrl) {
      try { localStorage.setItem(PROXY_STORAGE_KEY, fromUrl); } catch {}
      state.proxyUrl = fromUrl;
      return fromUrl;
    }
    let saved = '';
    try { saved = localStorage.getItem(PROXY_STORAGE_KEY) || ''; } catch {}
    state.proxyUrl = saved;
    return saved;
  }

  function saveProxyUrlSetting(url) {
    state.proxyUrl = String(url || '').trim().replace(/\/+$/, '');
    try {
      if (state.proxyUrl) localStorage.setItem(PROXY_STORAGE_KEY, state.proxyUrl);
      else localStorage.removeItem(PROXY_STORAGE_KEY);
    } catch {}
  }

  function syncSettingsUI() {
    const cfg = gcAuth.getConfig();
    const dtId = state.datatableId || loadDatatableIdSetting();
    const proxyUrl = state.proxyUrl || loadProxyUrlSetting();

    $('cfgRegion').value = cfg.region || 'mypurecloud.ie';
    $('cfgClientId').value = cfg.clientId || '';
    $('cfgScope').value = cfg.scope || '';
    $('cfgDatatableId').value = dtId;
    $('cfgProxyUrl').value = proxyUrl;

    $('regionPill').textContent = `Region: ${cfg.region}`;
    $('authPreviewRegion').textContent = cfg.region;
    $('authPreviewClientId').textContent = cfg.clientId || '(non configurato)';
    $('authPreviewDtId').textContent = dtId || '(mancante: passa ?datatableId=... nell\'URL)';
    $('authPreviewRedirect').textContent = cfg.redirectUri;
  }

  function toggleSettings(open) {
    const modal = $('gearLayerModal');
    if (!modal) return;
    const shouldOpen = open !== undefined ? open : modal.classList.contains('hidden');
    if (shouldOpen) openGearLayer(false);
    else closeGearLayer();
  }

  // =========================================================================
  // AUTH UI & BOOTSTRAP
  // =========================================================================
  function updateAuthUI() {
    const badge = $('authBadge');
    if (state.authenticated) {
      badge.className = 'gc-pill gc-pill-online';
      badge.textContent = 'Connesso (Org Interna)';
      $('loginHeaderBtn').classList.add('hidden');
      $('logoutBtn').classList.remove('hidden');
      $('authCard').classList.add('hidden');
      $('workspace').classList.remove('hidden');
    } else {
      badge.className = 'gc-pill gc-pill-warning';
      badge.textContent = 'Non autenticato';
      $('loginHeaderBtn').classList.remove('hidden');
      $('logoutBtn').classList.add('hidden');
      $('authCard').classList.remove('hidden');
      $('workspace').classList.add('hidden');
      $('userPill').textContent = 'Utente: —';
      $('orgPill').textContent = 'Org Interna: —';
    }
    syncSettingsUI();
  }

  async function onAuthenticatedBootstrap() {
    state.authenticated = true;
    updateAuthUI();

    try {
      const [me, org] = await Promise.all([
        internalApiFetch('/api/v2/users/me'),
        internalApiFetch('/api/v2/organizations/me')
      ]);
      state.me = me;
      state.org = org;
      $('userPill').textContent = `Utente: ${me.name || me.email || me.id}`;
      $('orgPill').textContent = `Org Interna: ${org?.name || '—'}`;
    } catch (err) {
      showAlert(`Connesso, ma impossibile leggere profilo/org interna: ${err.message}`, 'warning');
    }

    if (state.datatableId) {
      await loadClientsFromDatatable();
    } else {
      showAlert('Parametro datatableId mancante. Passalo in querystring (?datatableId=...).', 'warning');
    }
  }

  // =========================================================================
  // LETTURA DATA TABLE CLIENTI (ORG INTERNA)
  // =========================================================================

  const REGION_ALIASES = {
    'eu-west-1': 'mypurecloud.ie',
    'eu-west-2': 'euw2.pure.cloud',
    'eu-central-1': 'mypurecloud.de',
    'eu-central-2': 'euc2.pure.cloud',
    'us-east-1': 'mypurecloud.com',
    'us-west-2': 'usw2.pure.cloud',
    'ca-central-1': 'cac1.pure.cloud',
    'sa-east-1': 'sae1.pure.cloud',
    'ap-southeast-2': 'mypurecloud.com.au',
    'ap-northeast-1': 'mypurecloud.jp',
    'ap-northeast-2': 'apne2.pure.cloud',
    'ap-south-1': 'aps1.pure.cloud'
  };

  function normalizeRegion(raw) {
    let r = String(raw || '').trim().toLowerCase();
    r = r.replace(/^https?:\/\//, '').replace(/^(api|login|apps)\./, '').replace(/\/.*$/, '');
    return REGION_ALIASES[r] || r;
  }

  function normalizeClientRow(row) {
    const region = normalizeRegion(row.region || row.Region || row.domain || '');
    const clientId = (row.clientId || row.client_id || row.ClientId || '').trim();
    const clientSecret = (row.clientSecretEnc || row.clientSecret || row.secret || row.client_secret || '').trim();
    const clientName = (row.clientName || row.name || row.ClientName || row.key || '').trim();
    const env = (row.env || row.environment || row.Env || '').trim();
    const active = row.active === undefined ? true : Boolean(row.active);

    return {
      key: String(row.key || ''),
      clientName,
      env,
      region,
      clientId,
      clientSecret,
      isEncrypted: clientSecret.startsWith('enc:') || clientSecret.startsWith('v1:'),
      active,
      raw: row
    };
  }

  async function loadClientsFromDatatable() {
    if (!state.datatableId) {
      showAlert('Nessuna Data Table configurata. Aprila dalle Impostazioni.', 'warning');
      return;
    }

    const sel = $('clientSelect');
    sel.disabled = true;
    sel.textContent = '';
    const loadingOpt = document.createElement('option');
    loadingOpt.value = '';
    loadingOpt.textContent = 'Caricamento clienti dalla Data Table...';
    sel.appendChild(loadingOpt);

    try {
      const rows = [];
      let pageNumber = 1;
      let pageCount = 1;

      do {
        const res = await internalApiFetch(
          `/api/v2/flows/datatables/${encodeURIComponent(state.datatableId)}/rows?showbrief=false&pageSize=100&pageNumber=${pageNumber}`
        );
        (res.entities || []).forEach((r) => rows.push(normalizeClientRow(r)));
        pageCount = res.pageCount || 1;
        pageNumber++;
      } while (pageNumber <= pageCount && pageNumber <= 20);

      state.allClients = rows;
      state.clients = rows.filter((c) => c.active);
      renderClientSelect();
      renderAdminTable();
    } catch (err) {
      sel.textContent = '';
      const errOpt = document.createElement('option');
      errOpt.value = '';
      errOpt.textContent = 'Errore caricamento Data Table';
      sel.appendChild(errOpt);
      showAlert(`Errore lettura righe Data Table: ${err.message}`, 'error');
    } finally {
      sel.disabled = false;
    }
  }

  function renderClientSelect() {
    const sel = $('clientSelect');
    sel.textContent = '';

    const first = document.createElement('option');
    first.value = '';
    first.textContent = state.clients.length
      ? `— Seleziona un cliente (${state.clients.length} disponibili) —`
      : '— Nessun cliente attivo nella Data Table —';
    sel.appendChild(first);

    state.clients
      .slice()
      .sort((a, b) => a.clientName.localeCompare(b.clientName))
      .forEach((c) => {
        const opt = document.createElement('option');
        opt.value = c.key;
        const envTag = c.env ? ` [${c.env.toUpperCase()}]` : '';
        opt.textContent = `${c.clientName}${envTag} — ${c.region || 'region mancante'}`;
        sel.appendChild(opt);
      });

    updateSelectedClientUI();
    renderRecentClients();
  }

  function loadRecentClientKeys() {
    try {
      const raw = localStorage.getItem(RECENT_CLIENTS_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter((k) => typeof k === 'string') : [];
    } catch {
      return [];
    }
  }

  function recordRecentClient(client) {
    if (!client || !client.key) return;
    const list = loadRecentClientKeys().filter((k) => k !== client.key);
    list.unshift(client.key);
    try {
      localStorage.setItem(RECENT_CLIENTS_KEY, JSON.stringify(list.slice(0, MAX_RECENT_CLIENTS)));
    } catch {}
    renderRecentClients();
  }

  function removeRecentClient(key) {
    if (!key) return;
    const list = loadRecentClientKeys().filter((k) => k !== key);
    try {
      localStorage.setItem(RECENT_CLIENTS_KEY, JSON.stringify(list));
    } catch {}
    renderRecentClients();
  }

  function renderRecentClients() {
    const wrap = $('recentClientsWrap');
    const grid = $('recentClientsGrid');
    if (!wrap || !grid) return;

    const keys = loadRecentClientKeys();
    const recentClients = keys
      .map((k) => state.clients.find((c) => c.key === k))
      .filter(Boolean);

    if (!recentClients.length) {
      wrap.classList.add('hidden');
      grid.textContent = '';
      return;
    }

    wrap.classList.remove('hidden');
    grid.textContent = '';

    recentClients.forEach((c) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      const isSelected = Boolean(state.selectedClient && state.selectedClient.key === c.key);
      const isConnected = Boolean(getCachedClientToken(c));
      btn.className = 'recent-client-card'
        + (isSelected ? ' active' : '')
        + (isConnected ? ' connected' : '');
      btn.title = `Seleziona e connetti a ${c.clientName} (${c.region || ''})`;

      const nameEl = document.createElement('div');
      nameEl.className = 'recent-client-name';
      nameEl.textContent = c.clientName;

      const metaEl = document.createElement('div');
      metaEl.className = 'recent-client-meta';

      const envSpan = document.createElement('span');
      envSpan.className = 'env-badge ' + (c.env || '').toLowerCase();
      envSpan.textContent = c.env || 'N/D';

      const regSpan = document.createElement('span');
      regSpan.className = 'mono';
      regSpan.textContent = c.region || '';

      metaEl.appendChild(envSpan);
      metaEl.appendChild(regSpan);

      const rmBtn = document.createElement('span');
      rmBtn.className = 'recent-client-remove';
      rmBtn.title = 'Rimuovi dai recenti';
      rmBtn.setAttribute('aria-label', `Rimuovi ${c.clientName} dai recenti`);
      rmBtn.textContent = '×';
      rmBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        removeRecentClient(c.key);
      });

      btn.appendChild(rmBtn);
      btn.appendChild(nameEl);
      btn.appendChild(metaEl);

      btn.addEventListener('click', async () => {
        $('clientSelect').value = c.key;
        updateSelectedClientUI();
        if (getCachedClientToken(c)) {
          recordRecentClient(c);
          return;
        }
        if (c.isEncrypted && (!$('masterKeyInput') || !$('masterKeyInput').value)) {
          openGearLayer(true);
          showAlert('Inserisci la Master Passphrase per connetterti al cliente.', 'warning');
          return;
        }
        $('connectClientBtn').click();
      });

      grid.appendChild(btn);
    });
  }

  function updateSelectedClientUI() {
    const prevKey = state.selectedClient ? state.selectedClient.key : '';
    const key = $('clientSelect').value;
    const client = state.clients.find((c) => c.key === key) || null;
    state.selectedClient = client;

    if (prevKey !== key) {
      window.dispatchEvent(new CustomEvent('mc:client-changed', { detail: { client, prevKey, nextKey: key } }));
    }

    $('corsBanner').classList.add('hidden');
    $('connectClientBtn').disabled = !client;

    if (!client) {
      $('activeClientPill').className = 'gc-pill';
      $('activeClientPill').textContent = 'Cliente: Nessuno selezionato';
      $('pdClientGuardPill').className = 'gc-pill';
      $('pdClientGuardPill').textContent = 'Richiede connessione cliente';
      renderRecentClients();
      return;
    }

    const cached = getCachedClientToken(client);
    if (cached) {
      setClientConnectedUI(client, true);
    } else {
      setClientConnectedUI(client, false);
    }
    renderRecentClients();
  }

  function setClientConnectedUI(client, connected) {
    const envTag = client.env ? ` [${client.env.toUpperCase()}]` : '';
    if (connected) {
      $('activeClientPill').className = 'gc-pill gc-pill-online';
      $('activeClientPill').textContent = `Cliente: ${client.clientName}${envTag}`;
      $('pdClientGuardPill').className = 'gc-pill gc-pill-online';
      $('pdClientGuardPill').textContent = `Pronto su ${client.clientName}`;
      window.dispatchEvent(new CustomEvent('mc:client-connected', { detail: { client } }));
    } else {
      $('activeClientPill').className = 'gc-pill gc-pill-warning';
      $('activeClientPill').textContent = `Cliente selezionato: ${client.clientName}${envTag} (non connesso)`;
      $('pdClientGuardPill').className = 'gc-pill gc-pill-warning';
      $('pdClientGuardPill').textContent = 'Premi "Connetti al Cliente"';
    }
  }

  // =========================================================================
  // CLIENT CREDENTIALS TOKEN & API CLIENTE (usato da tutti i tab/tool)
  // =========================================================================
  function getCachedClientToken(client) {
    if (!client) return null;
    const entry = state.clientTokens[client.key];
    if (entry && entry.token && entry.expiresAt > Date.now() + 10000) {
      return entry.token;
    }
    return null;
  }

  async function resolveClientSecret(client) {
    if (client.isEncrypted) {
      const passphrase = $('masterKeyInput').value;
      return decryptSecret(client.clientSecret, passphrase);
    }
    return client.clientSecret;
  }

  async function getClientTokenFor(client, force = false) {
    if (!client) throw new Error('Nessun cliente selezionato.');
    if (!client.region || !client.clientId || !client.clientSecret) {
      throw new Error('Configurazione cliente incompleta nella Data Table (region, clientId o secret mancanti).');
    }

    if (!force) {
      const cached = getCachedClientToken(client);
      if (cached) return cached;
    }

    const secret = await resolveClientSecret(client);
    $('corsBanner').classList.add('hidden');

    let resp;
    const tokenEndpoint = state.proxyUrl
      ? `${state.proxyUrl}?region=${encodeURIComponent(client.region)}`
      : `https://login.${client.region}/oauth/token`;
    try {
      resp = await fetch(tokenEndpoint, {
        method: 'POST',
        headers: {
          'Authorization': 'Basic ' + btoa(`${client.clientId}:${secret}`),
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: 'grant_type=client_credentials'
      });
    } catch (networkErr) {
      $('corsBanner').classList.remove('hidden');
      throw new Error(`Richiesta token fallita verso ${tokenEndpoint} (${networkErr.message}). Verifica Proxy URL / CORS Unblock.`);
    }

    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.access_token) {
      throw new Error(data.error_description || data.error || `OAuth cliente fallito (HTTP ${resp.status})`);
    }

    state.clientTokens[client.key] = {
      token: data.access_token,
      expiresAt: Date.now() + ((Number(data.expires_in) || 3600) * 1000),
      region: client.region,
      clientId: client.clientId
    };

    if (state.selectedClient && state.selectedClient.key === client.key) {
      setClientConnectedUI(client, true);
    }
    recordRecentClient(client);
    return data.access_token;
  }

  async function getClientToken(force = false) {
    return getClientTokenFor(state.selectedClient, force);
  }

  async function clientApiFetchFor(client, path, options = {}) {
    if (!client) throw new Error('Seleziona e connetti un cliente prima di eseguire il tool.');

    let token = await getClientTokenFor(client, false);
    const headers = Object.assign(
      options.body ? { 'Content-Type': 'application/json' } : {},
      options.headers || {},
      { 'Authorization': `Bearer ${token}` }
    );

    const buildApiUrl = () => {
      if (state.proxyUrl) {
        const sep = path.includes('?') ? '&' : '?';
        return `${state.proxyUrl}${path}${sep}region=${encodeURIComponent(client.region)}`;
      }
      return `https://api.${client.region}${path}`;
    };

    const apiUrl = buildApiUrl();
    let res;
    try {
      res = await fetch(apiUrl, Object.assign({}, options, { headers }));
    } catch (networkErr) {
      throw new Error(`Errore di rete/CORS verso ${apiUrl}: ${networkErr.message}`);
    }

    // Retry una volta in caso di 401
    if (res.status === 401) {
      token = await getClientTokenFor(client, true);
      headers.Authorization = `Bearer ${token}`;
      try {
        res = await fetch(apiUrl, Object.assign({}, options, { headers }));
      } catch (networkErr) {
        throw new Error(`Errore di rete/CORS verso ${apiUrl}: ${networkErr.message}`);
      }
    }

    const text = await res.text();
    let data = null;
    if (text) {
      try { data = JSON.parse(text); } catch { data = text; }
    }
    if (!res.ok) {
      let msg = (data && (data.message || data.error)) || `HTTP ${res.status}`;
      if (res.status === 403) {
        const permHint = inferPermissionHint(path);
        msg = `Permesso mancante (403 Forbidden) su "${client.clientName}": ${msg}${permHint ? ` — Verifica sul ruolo OAuth del cliente: ${permHint}` : ''}`;
      }
      const err = new Error(msg);
      err.status = res.status;
      err.body = data;
      const retryAfterRaw = res.headers && res.headers.get ? res.headers.get('Retry-After') : null;
      if (retryAfterRaw) {
        const parsedRa = Number(retryAfterRaw);
        if (Number.isFinite(parsedRa)) err.retryAfter = parsedRa;
      }
      throw err;
    }
    return data;
  }

  function inferPermissionHint(path) {
    const p = String(path || '').toLowerCase();
    if (p.includes('/api/v2/conversations/')) return 'conversation:communication:view';
    if (p.includes('/api/v2/analytics/conversations/')) return 'analytics:conversationDetail:view';
    if (p.includes('/api/v2/analytics/ratelimits/')) return 'analytics:rateLimitAggregate:view';
    if (p.includes('/api/v2/audits/')) return 'audits:audit:view';
    if (p.includes('/api/v2/usage/events')) return 'usage:event:view (Operational Console)';
    if (p.includes('/api/v2/routing/queues')) return 'routing:queue:view';
    if (p.includes('/api/v2/routing/wrapupcodes')) return 'routing:wrapupcode:view';
    if (p.includes('/api/v2/architect/dependencytracking')) return 'architect:dependencyTracking:view';
    if (p.includes('/api/v2/architect/ivrs')) return 'routing:callRoute:view';
    if (p.includes('/api/v2/architect/prompts')) return 'architect:userPrompt:view';
    if (p.includes('/api/v2/flows')) return 'architect:flow:view';
    if (p.includes('/api/v2/users')) return 'directory:user:view';
    return '';
  }

  async function resolveUserNames(client, ids = []) {
    if (!client) return {};
    if (!state.userCacheByClient[client.key]) state.userCacheByClient[client.key] = {};
    const cache = state.userCacheByClient[client.key];
    const missing = Array.from(new Set(ids.filter((id) => id && !cache[id])));

    for (let i = 0; i < missing.length; i += 40) {
      const batch = missing.slice(i, i + 40);
      try {
        const data = await clientApiFetchFor(client, `/api/v2/users?id=${batch.join(',')}&state=any&pageSize=50`);
        (data.entities || []).forEach((u) => { cache[u.id] = u; });
      } catch {}
    }
    return cache;
  }

  async function resolveQueueNames(client, ids = []) {
    if (!client) return {};
    if (!state.queueCacheByClient[client.key]) state.queueCacheByClient[client.key] = {};
    const cache = state.queueCacheByClient[client.key];
    const missing = Array.from(new Set(ids.filter((id) => id && !cache[id])));

    for (let i = 0; i < missing.length; i += 20) {
      const batch = missing.slice(i, i + 20);
      try {
        const data = await clientApiFetchFor(client, `/api/v2/routing/queues?id=${batch.join(',')}&pageSize=50`);
        (data.entities || []).forEach((q) => { cache[q.id] = q; });
      } catch {}
    }
    return cache;
  }

  async function resolveWrapupNames(client, ids = []) {
    if (!client) return {};
    if (!state.wrapupCacheByClient[client.key]) state.wrapupCacheByClient[client.key] = {};
    const cache = state.wrapupCacheByClient[client.key];
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const missing = Array.from(new Set(ids.filter((id) => id && uuidRe.test(id) && !cache[id])));

    await Promise.all(missing.map(async (id) => {
      try {
        const w = await clientApiFetchFor(client, `/api/v2/routing/wrapupcodes/${encodeURIComponent(id)}`);
        if (w && w.id) cache[w.id] = w;
      } catch {}
    }));
    return cache;
  }

  function escapeHtml(str) {
    return String(str === undefined || str === null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function csvEscape(value) {
    let s = String(value === undefined || value === null ? '' : value);
    if (/^[=+\-@\t\r]/.test(s)) {
      s = "'" + s;
    }
    return `"${s.replace(/"/g, '""')}"`;
  }

  function downloadBlob(content, filename, mimeType) {
    const blob = new Blob([content], { type: mimeType || 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function sleepWithAbort(ms, signal) {
    if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
    if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
    return new Promise((resolve, reject) => {
      const id = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      function onAbort() {
        clearTimeout(id);
        reject(new DOMException('Aborted', 'AbortError'));
      }
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  async function clientApiFetchWithRetry(clientOrPath, pathOrOptions, maybeOptions = {}, retryCfg = {}) {
    let client = state.selectedClient;
    let path = clientOrPath;
    let options = pathOrOptions || {};
    let cfg = maybeOptions || {};
    if (typeof clientOrPath === 'object' && clientOrPath !== null && typeof pathOrOptions === 'string') {
      client = clientOrPath;
      path = pathOrOptions;
      options = maybeOptions || {};
      cfg = retryCfg || {};
    }
    const maxRetries = Number.isFinite(cfg.maxRetries) ? cfg.maxRetries : 4;
    const signal = options.signal || cfg.signal || null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (signal && signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      try {
        return await clientApiFetchFor(client, path, options);
      } catch (err) {
        if (err && err.name === 'AbortError') throw err;
        if (err && err.status === 429 && attempt < maxRetries) {
          let waitMs = Math.min(15000, 1800 * Math.pow(2, attempt)) + Math.floor(Math.random() * 450);
          const ra = err.retryAfter;
          if (ra && Number.isFinite(ra) && ra > 0) {
            waitMs = Math.min(30000, ra * 1000 + 200);
          }
          await sleepWithAbort(waitMs, signal);
          continue;
        }
        throw err;
      }
    }
  }

  async function clientApiFetch(path, options = {}) {
    return clientApiFetchFor(state.selectedClient, path, options);
  }

  // =========================================================================
  // ADMIN DATA TABLE (Setup One-Step + CRUD Clienti Cifrati)
  // =========================================================================
  async function createClientsDatatable() {
    const defaultName = 'MultiClient_OAuth_Registry';
    const name = window.prompt('Nome della nuova Architect Data Table sull\'org interna:', defaultName);
    if (!name || !name.trim()) return;

    clearAlerts();
    const btn = $('btnCreateDatatable');
    btn.disabled = true;
    btn.textContent = 'Creazione...';

    try {
      const payload = {
        name: name.trim(),
        description: 'Registro OAuth clienti per Genesys Cloud Multi-Client Hub (secret cifrati AES-GCM).',
        schema: {
          $schema: 'http://json-schema.org/draft-04/schema#',
          type: 'object',
          required: ['key'],
          additionalProperties: false,
          properties: {
            key: { type: 'string', title: 'Key', minLength: 1, maxLength: 256, displayOrder: 0 },
            clientName: { type: 'string', title: 'Nome Cliente', maxLength: 256, displayOrder: 1 },
            env: { type: 'string', title: 'Ambiente', maxLength: 32, displayOrder: 2 },
            region: { type: 'string', title: 'Region', maxLength: 128, displayOrder: 3 },
            clientId: { type: 'string', title: 'Client ID', maxLength: 128, displayOrder: 4 },
            clientSecretEnc: { type: 'string', title: 'Client Secret (Cifrato)', maxLength: 1024, displayOrder: 5 },
            active: { type: 'boolean', title: 'Attivo', default: true, displayOrder: 6 }
          }
        }
      };

      const created = await internalApiFetch('/api/v2/flows/datatables', {
        method: 'POST',
        body: JSON.stringify(payload)
      });

      saveDatatableIdSetting(created.id);
      syncSettingsUI();
      await loadClientsFromDatatable();
      showAlert(`Data Table "${created.name}" creata e collegata (${created.id}).`, 'success');
    } catch (err) {
      showAlert(`Errore creazione Data Table: ${err.message}`, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = '+ Crea nuova Data Table (Setup One-Step)';
    }
  }

  function renderAdminTable() {
    const tbody = $('adminClientsTbody');
    if (!tbody) return;
    tbody.textContent = '';

    if (!state.allClients.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 8;
      td.className = 'empty-cell';
      td.textContent = state.datatableId
        ? 'Nessuna riga presente nella Data Table.'
        : 'Configura o crea una Data Table per gestire i clienti.';
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }

    state.allClients
      .slice()
      .sort((a, b) => a.clientName.localeCompare(b.clientName))
      .forEach((c) => {
        const tr = document.createElement('tr');

        const tdKey = document.createElement('td');
        tdKey.className = 'mono';
        tdKey.textContent = c.key;

        const tdName = document.createElement('td');
        tdName.textContent = c.clientName;

        const tdEnv = document.createElement('td');
        const envBadge = document.createElement('span');
        envBadge.className = 'env-badge ' + (c.env || '').toLowerCase();
        envBadge.textContent = c.env || '—';
        tdEnv.appendChild(envBadge);

        const tdRegion = document.createElement('td');
        tdRegion.className = 'mono';
        tdRegion.textContent = c.region || '—';

        const tdCid = document.createElement('td');
        tdCid.className = 'mono';
        tdCid.textContent = c.clientId || '—';

        const tdSec = document.createElement('td');
        const secPill = document.createElement('span');
        secPill.className = 'gc-pill ' + (c.isEncrypted ? 'gc-pill-online' : 'gc-pill-warning');
        secPill.textContent = !c.clientSecret ? 'Mancante' : (c.isEncrypted ? 'Cifrato AES' : 'In chiaro');
        tdSec.appendChild(secPill);

        const tdActive = document.createElement('td');
        tdActive.textContent = c.active ? 'Attivo' : 'Disattivo';

        const tdAct = document.createElement('td');
        const grp = document.createElement('div');
        grp.className = 'action-group';

        const btnEdit = document.createElement('button');
        btnEdit.type = 'button';
        btnEdit.className = 'gc-btn gc-btn-secondary btn-sm';
        btnEdit.textContent = 'Modifica';
        btnEdit.addEventListener('click', () => startEditAdminRow(c));

        const btnDel = document.createElement('button');
        btnDel.type = 'button';
        btnDel.className = 'gc-btn gc-btn-danger btn-sm';
        btnDel.textContent = 'Elimina';
        btnDel.addEventListener('click', () => deleteAdminRow(c.key));

        grp.appendChild(btnEdit);
        grp.appendChild(btnDel);
        tdAct.appendChild(grp);

        [tdKey, tdName, tdEnv, tdRegion, tdCid, tdSec, tdActive, tdAct].forEach((td) => tr.appendChild(td));
        tbody.appendChild(tr);
      });
  }

  function startEditAdminRow(client) {
    state.editingKey = client.key;
    $('adminFormTitle').textContent = `Modifica Cliente: ${client.key}`;
    $('admKey').value = client.key;
    $('admKey').readOnly = true;
    $('admClientName').value = client.clientName;
    $('admEnv').value = client.env || 'PROD';
    $('admRegion').value = client.region || 'mypurecloud.ie';
    $('admClientId').value = client.clientId;
    $('admClientSecret').value = '';
    $('admActive').checked = Boolean(client.active);
    $('btnAdminCancelEdit').classList.remove('hidden');
    $('admClientName').focus();
  }

  function resetAdminForm() {
    state.editingKey = null;
    $('adminFormTitle').textContent = 'Aggiungi / Aggiorna Cliente';
    $('admKey').value = '';
    $('admKey').readOnly = false;
    $('admClientName').value = '';
    $('admEnv').value = 'PROD';
    $('admRegion').value = 'mypurecloud.ie';
    $('admClientId').value = '';
    $('admClientSecret').value = '';
    $('admActive').checked = true;
    $('btnAdminCancelEdit').classList.add('hidden');
  }

  async function saveAdminRow() {
    if (!state.datatableId) {
      showAlert('Configura o crea prima una Data Table.', 'warning');
      return;
    }
    const key = $('admKey').value.trim();
    const clientName = $('admClientName').value.trim();
    const env = $('admEnv').value;
    const region = $('admRegion').value;
    const clientId = $('admClientId').value.trim();
    const rawSecret = $('admClientSecret').value.trim();
    const passphrase = $('admPassphrase').value;
    const active = $('admActive').checked;

    if (!key || !clientName || !region || !clientId) {
      showAlert('Compila tutti i campi obbligatori (Key, Nome Cliente, Region, Client ID).', 'warning');
      return;
    }

    const existing = state.allClients.find((c) => c.key === state.editingKey);
    if (!existing && !rawSecret) {
      showAlert('Inserisci il Client Secret per il nuovo cliente.', 'warning');
      return;
    }

    const btn = $('btnAdminSaveRow');
    btn.disabled = true;
    btn.textContent = 'Salvataggio...';

    try {
      let secretEnc = existing ? existing.clientSecret : '';
      if (rawSecret) {
        secretEnc = await encryptSecret(rawSecret, passphrase);
        $('masterKeyInput').value = passphrase;
        saveSessionPassphrase(passphrase);
      }

      const rowPayload = {
        key,
        clientName,
        env,
        region,
        clientId,
        clientSecretEnc: secretEnc,
        active
      };

      const dtEncoded = encodeURIComponent(state.datatableId);
      if (state.editingKey) {
        await internalApiFetch(`/api/v2/flows/datatables/${dtEncoded}/rows/${encodeURIComponent(state.editingKey)}`, {
          method: 'PUT',
          body: JSON.stringify(rowPayload)
        });
        showAlert(`Cliente "${clientName}" aggiornato nella Data Table.`, 'success');
      } else {
        await internalApiFetch(`/api/v2/flows/datatables/${dtEncoded}/rows`, {
          method: 'POST',
          body: JSON.stringify(rowPayload)
        });
        showAlert(`Cliente "${clientName}" aggiunto nella Data Table.`, 'success');
      }

      resetAdminForm();
      await loadClientsFromDatatable();
    } catch (err) {
      showAlert(`Errore salvataggio riga: ${err.message}`, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Salva nella Data Table';
    }
  }

  async function deleteAdminRow(key) {
    if (!state.datatableId) return;
    if (!window.confirm(`Eliminare il cliente "${key}" dalla Data Table?`)) return;

    try {
      await internalApiFetch(
        `/api/v2/flows/datatables/${encodeURIComponent(state.datatableId)}/rows/${encodeURIComponent(key)}`,
        { method: 'DELETE' }
      );
      if (state.editingKey === key) resetAdminForm();
      showAlert(`Cliente "${key}" eliminato.`, 'info');
      await loadClientsFromDatatable();
    } catch (err) {
      showAlert(`Errore eliminazione riga: ${err.message}`, 'error');
    }
  }

  async function rotateAdminPassphrase() {
    if (!state.datatableId) {
      showAlert('Configura o crea prima una Data Table.', 'warning');
      return;
    }

    const oldPass = $('rotOldPass').value;
    const newPass = $('rotNewPass').value;
    const confirmPass = $('rotConfirmPass').value;

    if (!oldPass || !newPass) {
      showAlert('Inserisci sia la vecchia che la nuova passphrase.', 'warning');
      return;
    }
    if (newPass !== confirmPass) {
      showAlert('La nuova passphrase e la conferma non coincidono.', 'warning');
      return;
    }
    if (oldPass === newPass) {
      showAlert('La nuova passphrase deve essere diversa dalla precedente.', 'warning');
      return;
    }

    const targets = state.allClients.filter((c) => c.clientSecret && c.isEncrypted);
    if (!targets.length) {
      showAlert('Nessun secret cifrato trovato nella Data Table da ruotare.', 'info');
      return;
    }

    if (!window.confirm(`Vuoi ricifrare ${targets.length} client${targets.length === 1 ? 'e' : 'i'} nella Data Table con la nuova passphrase?`)) {
      return;
    }

    const btn = $('btnRotatePassphrase');
    btn.disabled = true;
    btn.textContent = 'Verifica in corso...';
    clearAlerts();

    try {
      // Fase 1: verifica preventiva decifrando tutte le righe prima di scrivere
      const decryptedRows = [];
      for (const c of targets) {
        try {
          const plain = await decryptSecret(c.clientSecret, oldPass);
          decryptedRows.push({ client: c, plain });
        } catch {
          throw new Error(`Impossibile decifrare la riga "${c.key}" (${c.clientName}): vecchia passphrase errata. Nessuna modifica effettuata.`);
        }
      }

      // Fase 2: ricifratura e aggiornamento su Data Table
      btn.textContent = `Aggiornamento (0/${decryptedRows.length})...`;
      const dtEncoded = encodeURIComponent(state.datatableId);

      for (let i = 0; i < decryptedRows.length; i++) {
        const { client, plain } = decryptedRows[i];
        const newEnc = await encryptSecret(plain, newPass);
        await internalApiFetch(`/api/v2/flows/datatables/${dtEncoded}/rows/${encodeURIComponent(client.key)}`, {
          method: 'PUT',
          body: JSON.stringify({
            key: client.key,
            clientName: client.clientName,
            env: client.env,
            region: client.region,
            clientId: client.clientId,
            clientSecretEnc: newEnc,
            active: client.active
          })
        });
        btn.textContent = `Aggiornamento (${i + 1}/${decryptedRows.length})...`;
      }

      $('masterKeyInput').value = newPass;
      $('admPassphrase').value = newPass;
      saveSessionPassphrase(newPass);
      $('rotOldPass').value = '';
      $('rotNewPass').value = '';
      $('rotConfirmPass').value = '';

      await loadClientsFromDatatable();
      showAlert(`Rotazione completata: ${decryptedRows.length} client${decryptedRows.length === 1 ? 'e aggiornato' : 'i aggiornati'} con la nuova passphrase.`, 'success');
    } catch (err) {
      showAlert(err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Ruota Passphrase su tutte le righe';
    }
  }

  // =========================================================================
  // MULTI-TAB NAVIGATION
  // =========================================================================
  function switchTab(tabId) {
    state.activeTab = tabId;
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      const active = btn.dataset.tab === tabId;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    document.querySelectorAll('.tab-panel').forEach((panel) => {
      const active = panel.id === tabId;
      panel.classList.toggle('active', active);
      panel.classList.toggle('hidden', !active);
    });
    window.dispatchEvent(new CustomEvent('mc:tab-changed', { detail: { tabId } }));
  }

  // =========================================================================
  // TEMA CHIARO / SCURO
  // =========================================================================
  const SUN_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="5"></circle><line x1="12" y1="1" x2="12" y2="3"></line><line x1="12" y1="21" x2="12" y2="23"></line><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"></line><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"></line><line x1="1" y1="12" x2="3" y2="12"></line><line x1="21" y1="12" x2="23" y2="12"></line><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"></line><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"></line></svg>';
  const MOON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"></path></svg>';

  function applyTheme(theme) {
    const isDark = theme === 'dark';
    document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'light');
    const btn = $('toggleThemeBtn');
    if (btn) {
      btn.innerHTML = isDark ? SUN_SVG : MOON_SVG;
      btn.title = isDark ? 'Passa a tema chiaro' : 'Passa a tema scuro';
    }
  }

  function initTheme() {
    let saved = '';
    try { saved = localStorage.getItem(THEME_STORAGE_KEY) || ''; } catch {}
    if (!saved && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
      saved = 'dark';
    }
    applyTheme(saved === 'dark' ? 'dark' : 'light');
  }

  // =========================================================================
  // EVENTI & INIT
  // =========================================================================
  function bindEvents() {
    $('toggleThemeBtn').addEventListener('click', () => {
      const current = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
      const next = current === 'dark' ? 'light' : 'dark';
      applyTheme(next);
      try { localStorage.setItem(THEME_STORAGE_KEY, next); } catch {}
      window.dispatchEvent(new CustomEvent('mc:theme-changed', { detail: { theme: next } }));
    });
    $('authOpenSettingsBtn').addEventListener('click', () => toggleSettings(true));

    $('saveSettingsBtn').addEventListener('click', async () => {
      gcAuth.setConfig({
        region: $('cfgRegion').value,
        clientId: $('cfgClientId').value.trim(),
        scope: $('cfgScope').value.trim()
      });
      saveProxyUrlSetting($('cfgProxyUrl').value);
      syncSettingsUI();
      toggleSettings(false);
      showAlert('Impostazioni salvate.', 'success');
    });

    $('resetSettingsBtn').addEventListener('click', () => {
      gcAuth.setConfig({ region: 'mypurecloud.ie', clientId: '', scope: '' });
      saveProxyUrlSetting('');
      syncSettingsUI();
      showAlert('Impostazioni ripristinate ai valori predefiniti.', 'info');
    });

    const doLogin = async () => {
      clearAlerts();
      const cfg = gcAuth.getConfig();
      if (!cfg.clientId) {
        showAlert('Inserisci prima il Client ID OAuth PKCE nelle Impostazioni.', 'warning');
        toggleSettings(true);
        return;
      }
      try {
        if (gcAuth.isInsideIframe()) {
          await gcAuth.loginWithPopup();
          await onAuthenticatedBootstrap();
        } else {
          await gcAuth.loginWithRedirect();
        }
      } catch (err) {
        showAlert(`Login fallito: ${err.message}`, 'error');
      }
    };

    $('authSignInBtn').addEventListener('click', doLogin);
    $('loginHeaderBtn').addEventListener('click', doLogin);

    $('logoutBtn').addEventListener('click', () => {
      gcAuth.clearToken();
      saveSessionPassphrase('');
      $('masterKeyInput').value = '';
      updateGearPassDot();
      $('admPassphrase').value = '';
      state.authenticated = false;
      state.me = null;
      state.org = null;
      state.clients = [];
      state.selectedClient = null;
      state.clientTokens = {};
      updateAuthUI();
      showAlert('Disconnesso dall\'org interna.', 'info');
    });

    $('clientSelect').addEventListener('change', updateSelectedClientUI);
    $('reloadClientsBtn').addEventListener('click', loadClientsFromDatatable);

    $('masterKeyInput').addEventListener('input', () => {
      const val = $('masterKeyInput').value;
      saveSessionPassphrase(val);
      if ($('admPassphrase') && !$('admPassphrase').value) $('admPassphrase').value = val;
    });
    $('admPassphrase').addEventListener('input', () => {
      const val = $('admPassphrase').value;
      if (val) {
        saveSessionPassphrase(val);
        if ($('masterKeyInput') && !$('masterKeyInput').value) $('masterKeyInput').value = val;
      }
    });

    $('connectClientBtn').addEventListener('click', async () => {
      clearAlerts();
      const btn = $('connectClientBtn');
      btn.disabled = true;
      btn.textContent = 'Connessione...';
      try {
        await getClientToken(true);
        const org = await clientApiFetch('/api/v2/organizations/me');
        showAlert(`Connesso a "${state.selectedClient.clientName}" (Org: ${org.name || org.id}).`, 'success');
      } catch (err) {
        showAlert(`Connessione al cliente fallita: ${err.message}`, 'error');
      } finally {
        btn.disabled = !state.selectedClient;
        btn.textContent = 'Connetti al Cliente';
      }
    });

    // Layer Ingranaggio (Master Passphrase + Admin Data Table + Impostazioni)
    if ($('clientGearBtn')) {
      $('clientGearBtn').addEventListener('click', () => openGearLayer(false));
    }
    if ($('gearLayerCloseBtn')) {
      $('gearLayerCloseBtn').addEventListener('click', closeGearLayer);
    }
    if ($('gearLayerModal')) {
      $('gearLayerModal').addEventListener('click', (e) => {
        if (e.target === $('gearLayerModal')) closeGearLayer();
      });
    }
    if ($('gearOpenAdminBtn')) {
      $('gearOpenAdminBtn').addEventListener('click', () => {
        closeGearLayer();
        switchTab('tab-admin');
      });
    }
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && $('gearLayerModal') && !$('gearLayerModal').classList.contains('hidden')) {
        closeGearLayer();
      }
    });

    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    // Admin events
    $('btnCreateDatatable').addEventListener('click', createClientsDatatable);
    $('btnAdminSaveRow').addEventListener('click', saveAdminRow);
    $('btnAdminCancelEdit').addEventListener('click', resetAdminForm);
    $('btnAdminRefresh').addEventListener('click', loadClientsFromDatatable);
    $('btnRotatePassphrase').addEventListener('click', rotateAdminPassphrase);
  }

  function attachJsonCopyButtons(root = document) {
    const pres = root.querySelectorAll ? root.querySelectorAll('pre.json-pre') : [];
    pres.forEach((pre) => {
      if (pre.dataset.copyBound === '1') return;
      pre.dataset.copyBound = '1';

      const wrap = document.createElement('div');
      wrap.className = 'json-pre-wrap';
      if (pre.parentNode) {
        pre.parentNode.insertBefore(wrap, pre);
      }
      wrap.appendChild(pre);

      const txt = (pre.textContent || '').trim();
      const isJson = txt.startsWith('{') || txt.startsWith('[');
      const defaultLabel = isJson ? 'Copia JSON' : 'Copia';

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'json-copy-btn';
      btn.textContent = defaultLabel;
      btn.addEventListener('click', async () => {
        const content = pre.textContent || '';
        let ok = false;
        try {
          await navigator.clipboard.writeText(content);
          ok = true;
        } catch {
          try {
            const ta = document.createElement('textarea');
            ta.value = content;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            ok = document.execCommand('copy');
            document.body.removeChild(ta);
          } catch {}
        }
        if (ok) {
          btn.textContent = 'Copiato!';
          btn.classList.add('copied');
          setTimeout(() => {
            btn.textContent = defaultLabel;
            btn.classList.remove('copied');
          }, 1800);
        } else {
          showAlert('Impossibile copiare negli appunti.', 'warning');
        }
      });

      wrap.appendChild(btn);
    });
  }

  function initJsonCopyObserver() {
    attachJsonCopyButtons(document);
    const obs = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.addedNodes && m.addedNodes.length) {
          m.addedNodes.forEach((n) => {
            if (n.nodeType === 1) attachJsonCopyButtons(n);
          });
        }
      }
    });
    obs.observe(document.body, { childList: true, subtree: true });
  }

  async function initApp() {
    initTheme();
    initJsonCopyObserver();
    populateRegions();
    loadDatatableIdSetting();
    loadProxyUrlSetting();
    loadSessionPassphrase();
    bindEvents();
    syncSettingsUI();

    const sp = new URLSearchParams(window.location.search);
    const envParam = sp.get('pcEnvironment') || sp.get('environment') || sp.get('region');
    if (envParam) {
      const cleanEnv = envParam.replace(/^https?:\/\//i, '').replace(/^(apps|login|api)\./i, '').trim();
      if (cleanEnv) gcAuth.setConfig({ region: cleanEnv });
    }

    try {
      const cb = await gcAuth.handleCallback();
      if (cb.handled) {
        if (cb.isPopup) return;
        if (cb.error) showAlert(`Errore autenticazione OAuth: ${cb.error}`, 'error');
      }
    } catch (err) {
      showAlert(`Errore callback OAuth: ${err.message}`, 'error');
    }

    if (gcAuth.isAuthenticated()) {
      await onAuthenticatedBootstrap();
      return;
    }

    if (gcAuth.isInsideIframe()) {
      const auto = await gcAuth.autoLoginIfIframe();
      if (auto.token) {
        await onAuthenticatedBootstrap();
        return;
      }
      if (auto.error) showAlert(auto.error, 'warning');
    }

    state.authenticated = false;
    updateAuthUI();
  }

  // API pubblica interna per i tab/tool
  window.MultiClientApp = {
    getActiveClient: () => state.selectedClient,
    getClients: () => state.clients.slice(),
    selectClientByKey: (key) => {
      $('clientSelect').value = key;
      updateSelectedClientUI();
    },
    switchTab,
    getActiveTab: () => state.activeTab,
    hasClientToken: (client) => Boolean(getCachedClientToken(client || state.selectedClient)),
    getDatatableId: () => state.datatableId,
    getClientToken,
    clientApiFetch,
    clientApiFetchFor,
    clientApiFetchWithRetry,
    resolveUserNames,
    resolveQueueNames,
    resolveWrapupNames,
    internalApiFetch,
    reloadClients: loadClientsFromDatatable,
    showAlert,
    escapeHtml,
    csvEscape,
    downloadBlob,
    sleepWithAbort
  };

  document.addEventListener('DOMContentLoaded', initApp);
})();
