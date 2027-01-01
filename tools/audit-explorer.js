(function () {
  'use strict';

  const MAX_RETENTION_DAYS = 364;
  const CHUNK_DAYS = 30;

  const auditState = {
    loadedClientKey: '',
    asyncMapping: [],
    realtimeMapping: [],
    searchResults: [],
    selectedObject: null,
    auditEvents: [],
    filteredEvents: [],
    userCache: {},
    auditRunning: false,
    auditAbort: null
  };

  const $ = (id) => document.getElementById(id);

  function showAlert(msg, type) {
    window.MultiClientApp.showAlert(msg, type);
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

  function formatDateTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleString('it-IT', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    });
  }

  function formatDateShort(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleDateString('it-IT', { year: 'numeric', month: '2-digit', day: '2-digit' });
  }

  function toDatetimeLocalValue(date) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function updateStepper(step) {
    [$('stepper1'), $('stepper2'), $('stepper3')].forEach((el, idx) => {
      if (!el) return;
      el.classList.remove('active', 'done');
      const num = idx + 1;
      if (num < step) el.classList.add('done');
      else if (num === step) el.classList.add('active');
    });
  }

  async function copyToClipboard(text, label = 'Testo') {
    try {
      await navigator.clipboard.writeText(text);
      showAlert(`${label} copiato negli appunti.`, 'success');
    } catch {
      showAlert(`Impossibile copiare automaticamente. Valore: ${text}`, 'info');
    }
  }

  // =========================================================================
  // API CLIENTE CON GESTIONE 429 RATE-LIMIT & ABORT
  // =========================================================================
  async function gcFetchJson(path, options = {}, abortToken = null, clientOverride = null, retryCount = 0) {
    if (abortToken && abortToken.abort) throw new Error('ABORTED');
    const client = clientOverride || window.MultiClientApp.getActiveClient();
    try {
      return await window.MultiClientApp.clientApiFetchFor(client, path, options);
    } catch (err) {
      if (err && err.status === 429 && retryCount < 4) {
        const waitMs = (err.retryAfter && Number.isFinite(err.retryAfter) && err.retryAfter > 0)
          ? Math.min(30000, err.retryAfter * 1000 + 200)
          : 3000 * (retryCount + 1);
        const step = 250;
        for (let elapsed = 0; elapsed < waitMs; elapsed += step) {
          if (abortToken && abortToken.abort) throw new Error('ABORTED');
          await sleep(Math.min(step, waitMs - elapsed));
        }
        if (abortToken && abortToken.abort) throw new Error('ABORTED');
        return gcFetchJson(path, options, abortToken, client, retryCount + 1);
      }
      throw err;
    }
  }

  // =========================================================================
  // CATALOGO OGGETTI GENESYS CLOUD
  // =========================================================================
  function filterByName(list, query, fields = ['name']) {
    const needle = query.trim().toLowerCase();
    if (!needle) return list;
    return list.filter((item) =>
      fields.some((f) => item[f] && String(item[f]).toLowerCase().includes(needle))
    );
  }

  const OBJECT_TYPES = [
    {
      id: 'Queue',
      label: 'Queue (Coda)',
      hint: 'Cerca per nome coda (supporta match parziale). Audit su ContactCenter / Queue.',
      supportsDeleted: false,
      defaultServices: [{ serviceName: 'ContactCenter', entityType: 'Queue' }],
      entityAliases: ['Queue'],
      preferredServices: ['ContactCenter', 'Routing'],
      search: async (q) => {
        const pattern = q.includes('*') ? q : `*${q}*`;
        const data = await gcFetchJson(`/api/v2/routing/queues?name=${encodeURIComponent(pattern)}&pageSize=50`);
        let entities = data.entities || [];
        if (entities.length === 0) {
          const all = await gcFetchJson('/api/v2/routing/queues?pageSize=100');
          entities = filterByName(all.entities || [], q);
        }
        return entities.map((item) => normalizeObject('Queue', item, {
          extra: item.division ? `Division: ${item.division.name || item.division.id}` : '',
          detailPath: `/api/v2/routing/queues/${encodeURIComponent(item.id)}`
        }));
      }
    },
    {
      id: 'User',
      label: 'User (Utente / Agente)',
      hint: 'Cerca per nome, email o username. Audit su Directory & PeoplePermissions.',
      supportsDeleted: true,
      defaultServices: [
        { serviceName: 'Directory', entityType: 'User' },
        { serviceName: 'PeoplePermissions', entityType: 'User' }
      ],
      entityAliases: ['User'],
      preferredServices: ['Directory', 'PeoplePermissions'],
      search: async (q, includeDeleted) => {
        const states = includeDeleted ? ['active', 'inactive', 'deleted'] : ['active', 'inactive'];
        try {
          const body = {
            pageSize: 50,
            pageNumber: 1,
            sortOrder: 'ASC',
            sortBy: 'name',
            query: [
              { type: 'QUERY_STRING', fields: ['name', 'email', 'username'], value: q },
              { type: 'EXACT', fields: ['state'], values: states }
            ]
          };
          const data = await gcFetchJson('/api/v2/users/search', {
            method: 'POST',
            body: JSON.stringify(body)
          });
          const list = data.results || data.entities || [];
          return list.map((item) => normalizeObject('User', item, {
            extra: [item.email, item.division?.name].filter(Boolean).join(' · '),
            state: item.state,
            detailPath: `/api/v2/users/${encodeURIComponent(item.id)}?state=any`
          }));
        } catch {
          const stateParam = includeDeleted ? 'any' : 'active';
          const data = await gcFetchJson(`/api/v2/users?pageSize=100&state=${stateParam}`);
          return filterByName(data.entities || [], q, ['name', 'email', 'username']).map((item) =>
            normalizeObject('User', item, {
              extra: [item.email, item.division?.name].filter(Boolean).join(' · '),
              state: item.state,
              detailPath: `/api/v2/users/${encodeURIComponent(item.id)}?state=any`
            })
          );
        }
      }
    },
    {
      id: 'Flow',
      label: 'Architect Flow',
      hint: 'Cerca flussi Architect per nome o descrizione. Audit su Architect / Flow.',
      supportsDeleted: true,
      defaultServices: [{ serviceName: 'Architect', entityType: 'Flow' }],
      entityAliases: ['Flow'],
      preferredServices: ['Architect'],
      search: async (q, includeDeleted) => {
        const url = `/api/v2/flows?nameOrDescription=${encodeURIComponent(q)}&pageSize=50${includeDeleted ? '&deleted=true' : ''}`;
        const data = await gcFetchJson(url);
        return (data.entities || []).map((item) => normalizeObject('Flow', item, {
          dateCreated: item.dateCreated || item.createdDate || item.publishedVersion?.datePublished,
          extra: [item.type, item.division?.name].filter(Boolean).join(' · '),
          state: item.deleted ? 'deleted' : (item.publishedVersion ? 'published' : 'draft'),
          detailPath: `/api/v2/flows/${encodeURIComponent(item.id)}`
        }));
      }
    },
    {
      id: 'Datatable',
      label: 'Data Table (Architect)',
      hint: 'Cerca tabelle dati Architect per nome. Audit su Datatables / Architect.',
      supportsDeleted: false,
      defaultServices: [
        { serviceName: 'Datatables', entityType: 'Datatable' },
        { serviceName: 'Architect', entityType: 'DataTable' }
      ],
      entityAliases: ['Datatable', 'DataTable'],
      preferredServices: ['Datatables', 'Architect'],
      search: async (q) => {
        let data = await gcFetchJson(`/api/v2/flows/datatables?name=${encodeURIComponent(q)}&pageSize=50`);
        let entities = data.entities || [];
        if (entities.length === 0) {
          data = await gcFetchJson('/api/v2/flows/datatables?pageSize=100');
          entities = filterByName(data.entities || [], q);
        }
        return entities.map((item) => normalizeObject('Datatable', item, {
          extra: item.division ? `Division: ${item.division.name || item.division.id}` : (item.description || ''),
          detailPath: `/api/v2/flows/datatables/${encodeURIComponent(item.id)}`
        }));
      }
    },
    {
      id: 'Skill',
      label: 'ACD Skill',
      hint: 'Cerca competenze di routing per nome.',
      supportsDeleted: false,
      defaultServices: [
        { serviceName: 'ContactCenter', entityType: 'Skill' },
        { serviceName: 'Directory', entityType: 'Skill' }
      ],
      entityAliases: ['Skill', 'RoutingSkill'],
      preferredServices: ['ContactCenter', 'Directory', 'Routing'],
      search: async (q) => {
        let data = await gcFetchJson(`/api/v2/routing/skills?name=${encodeURIComponent(q)}&pageSize=50`);
        let entities = data.entities || [];
        if (entities.length === 0) {
          data = await gcFetchJson('/api/v2/routing/skills?pageSize=100');
          entities = filterByName(data.entities || [], q);
        }
        return entities.map((item) => normalizeObject('Skill', item, {
          state: item.state,
          extra: item.dateModified ? `Modificato: ${formatDateShort(item.dateModified)}` : ''
        }));
      }
    },
    {
      id: 'WrapUpCode',
      label: 'Wrap-up Code',
      hint: 'Cerca codici di fine chiamata per nome.',
      supportsDeleted: false,
      defaultServices: [{ serviceName: 'ContactCenter', entityType: 'WrapUpCode' }],
      entityAliases: ['WrapUpCode'],
      preferredServices: ['ContactCenter'],
      search: async (q) => {
        let data = await gcFetchJson(`/api/v2/routing/wrapupcodes?name=${encodeURIComponent(q)}&pageSize=50`);
        let entities = data.entities || [];
        if (entities.length === 0) {
          data = await gcFetchJson('/api/v2/routing/wrapupcodes?pageSize=100');
          entities = filterByName(data.entities || [], q);
        }
        return entities.map((item) => normalizeObject('WrapUpCode', item, {
          extra: item.division ? `Division: ${item.division.name || item.division.id}` : '',
          detailPath: `/api/v2/routing/wrapupcodes/${encodeURIComponent(item.id)}`
        }));
      }
    },
    {
      id: 'Group',
      label: 'Group (Gruppo)',
      hint: 'Cerca gruppi Directory per nome.',
      supportsDeleted: false,
      defaultServices: [{ serviceName: 'Directory', entityType: 'Group' }],
      entityAliases: ['Group'],
      preferredServices: ['Directory'],
      search: async (q) => {
        try {
          const data = await gcFetchJson('/api/v2/groups/search', {
            method: 'POST',
            body: JSON.stringify({
              pageSize: 50,
              pageNumber: 1,
              query: [{ type: 'CONTAINS', fields: ['name'], value: q }]
            })
          });
          return (data.results || data.entities || []).map((item) => normalizeObject('Group', item, {
            state: item.state,
            extra: item.type ? `Tipo: ${item.type} · Membri: ${item.memberCount ?? '?'}` : '',
            detailPath: `/api/v2/groups/${encodeURIComponent(item.id)}`
          }));
        } catch {
          const data = await gcFetchJson('/api/v2/groups?pageSize=100');
          return filterByName(data.entities || [], q).map((item) => normalizeObject('Group', item, {
            state: item.state,
            detailPath: `/api/v2/groups/${encodeURIComponent(item.id)}`
          }));
        }
      }
    },
    {
      id: 'Role',
      label: 'Role (Ruolo / Permessi)',
      hint: 'Cerca ruoli RBAC per nome. Audit su PeoplePermissions / Role.',
      supportsDeleted: false,
      defaultServices: [{ serviceName: 'PeoplePermissions', entityType: 'Role' }],
      entityAliases: ['Role'],
      preferredServices: ['PeoplePermissions'],
      search: async (q) => {
        let data = await gcFetchJson(`/api/v2/authorization/roles?name=${encodeURIComponent(q)}&pageSize=50`);
        let entities = data.entities || [];
        if (entities.length === 0) {
          data = await gcFetchJson('/api/v2/authorization/roles?pageSize=100');
          entities = filterByName(data.entities || [], q);
        }
        return entities.map((item) => normalizeObject('Role', item, {
          extra: item.description || '',
          detailPath: `/api/v2/authorization/roles/${encodeURIComponent(item.id)}`
        }));
      }
    },
    {
      id: 'Schedule',
      label: 'Schedule (Orario)',
      hint: 'Cerca pianificazioni orarie Architect per nome.',
      supportsDeleted: false,
      defaultServices: [{ serviceName: 'Architect', entityType: 'Schedule' }],
      entityAliases: ['Schedule'],
      preferredServices: ['Architect', 'Telephony'],
      search: async (q) => {
        let data = await gcFetchJson(`/api/v2/architect/schedules?name=${encodeURIComponent(q)}&pageSize=50`);
        let entities = data.entities || [];
        if (entities.length === 0) {
          data = await gcFetchJson('/api/v2/architect/schedules?pageSize=100');
          entities = filterByName(data.entities || [], q);
        }
        return entities.map((item) => normalizeObject('Schedule', item, {
          extra: item.division ? `Division: ${item.division.name || item.division.id}` : '',
          detailPath: `/api/v2/architect/schedules/${encodeURIComponent(item.id)}`
        }));
      }
    },
    {
      id: 'ScheduleGroup',
      label: 'Schedule Group',
      hint: 'Cerca gruppi di orari Architect per nome.',
      supportsDeleted: false,
      defaultServices: [{ serviceName: 'Architect', entityType: 'ScheduleGroup' }],
      entityAliases: ['ScheduleGroup'],
      preferredServices: ['Architect', 'Telephony'],
      search: async (q) => {
        let data = await gcFetchJson(`/api/v2/architect/schedulegroups?name=${encodeURIComponent(q)}&pageSize=50`);
        let entities = data.entities || [];
        if (entities.length === 0) {
          data = await gcFetchJson('/api/v2/architect/schedulegroups?pageSize=100');
          entities = filterByName(data.entities || [], q);
        }
        return entities.map((item) => normalizeObject('ScheduleGroup', item, {
          extra: item.division ? `Division: ${item.division.name || item.division.id}` : '',
          detailPath: `/api/v2/architect/schedulegroups/${encodeURIComponent(item.id)}`
        }));
      }
    },
    {
      id: 'Prompt',
      label: 'Architect Prompt',
      hint: 'Cerca prompt audio/TTS per nome o descrizione.',
      supportsDeleted: false,
      defaultServices: [{ serviceName: 'Architect', entityType: 'Prompt' }],
      entityAliases: ['Prompt'],
      preferredServices: ['Architect'],
      search: async (q) => {
        const data = await gcFetchJson(`/api/v2/architect/prompts?nameOrDescription=${encodeURIComponent(q)}&pageSize=50`);
        return (data.entities || []).map((item) => normalizeObject('Prompt', item, {
          extra: item.description || '',
          detailPath: `/api/v2/architect/prompts/${encodeURIComponent(item.id)}`
        }));
      }
    },
    {
      id: 'Integration',
      label: 'Integration',
      hint: 'Cerca integrazioni configurate per nome.',
      supportsDeleted: false,
      defaultServices: [{ serviceName: 'Integrations', entityType: 'Integration' }],
      entityAliases: ['Integration'],
      preferredServices: ['Integrations'],
      search: async (q) => {
        const data = await gcFetchJson('/api/v2/integrations?pageSize=100');
        return filterByName(data.entities || [], q).map((item) => normalizeObject('Integration', item, {
          state: item.intendedState,
          extra: item.integrationType?.id ? `Tipo: ${item.integrationType.id}` : '',
          detailPath: `/api/v2/integrations/${encodeURIComponent(item.id)}`
        }));
      }
    },
    {
      id: 'DataAction',
      label: 'Data Action',
      hint: 'Cerca Data Actions delle integrazioni per nome.',
      supportsDeleted: false,
      defaultServices: [{ serviceName: 'Integrations', entityType: 'Action' }],
      entityAliases: ['Action', 'DataAction'],
      preferredServices: ['Integrations'],
      search: async (q) => {
        let data = await gcFetchJson(`/api/v2/integrations/actions?name=${encodeURIComponent(q)}&pageSize=50`);
        let entities = data.entities || [];
        if (entities.length === 0) {
          data = await gcFetchJson('/api/v2/integrations/actions?pageSize=100');
          entities = filterByName(data.entities || [], q);
        }
        return entities.map((item) => normalizeObject('DataAction', item, {
          extra: item.category ? `Categoria: ${item.category}` : '',
          detailPath: `/api/v2/integrations/actions/${encodeURIComponent(item.id)}`
        }));
      }
    },
    {
      id: 'OAuthClient',
      label: 'OAuth Client',
      hint: 'Cerca OAuth Client configurati per nome.',
      supportsDeleted: false,
      defaultServices: [{ serviceName: 'PeoplePermissions', entityType: 'OAuthClient' }],
      entityAliases: ['OAuthClient', 'AuthClient'],
      preferredServices: ['PeoplePermissions'],
      search: async (q) => {
        const data = await gcFetchJson('/api/v2/oauth/clients');
        return filterByName(data.entities || [], q).map((item) => normalizeObject('OAuthClient', item, {
          state: item.state,
          extra: item.authorizedGrantType ? `Grant: ${item.authorizedGrantType}` : '',
          detailPath: `/api/v2/oauth/clients/${encodeURIComponent(item.id)}`
        }));
      }
    },
    {
      id: 'Campaign',
      label: 'Outbound Campaign',
      hint: 'Cerca campagne outbound per nome.',
      supportsDeleted: false,
      defaultServices: [{ serviceName: 'Outbound', entityType: 'Campaign' }],
      entityAliases: ['Campaign'],
      preferredServices: ['Outbound'],
      search: async (q) => {
        let data = await gcFetchJson(`/api/v2/outbound/campaigns?name=${encodeURIComponent(q)}&pageSize=50`);
        let entities = data.entities || [];
        if (entities.length === 0) {
          data = await gcFetchJson('/api/v2/outbound/campaigns?pageSize=100');
          entities = filterByName(data.entities || [], q);
        }
        return entities.map((item) => normalizeObject('Campaign', item, {
          state: item.campaignStatus,
          extra: item.division ? `Division: ${item.division.name || item.division.id}` : '',
          detailPath: `/api/v2/outbound/campaigns/${encodeURIComponent(item.id)}`
        }));
      }
    },
    {
      id: 'ContactList',
      label: 'Outbound Contact List',
      hint: 'Cerca liste contatti outbound per nome.',
      supportsDeleted: false,
      defaultServices: [{ serviceName: 'Outbound', entityType: 'ContactList' }],
      entityAliases: ['ContactList'],
      preferredServices: ['Outbound'],
      search: async (q) => {
        let data = await gcFetchJson(`/api/v2/outbound/contactlists?name=${encodeURIComponent(q)}&pageSize=50`);
        let entities = data.entities || [];
        if (entities.length === 0) {
          data = await gcFetchJson('/api/v2/outbound/contactlists?pageSize=100');
          entities = filterByName(data.entities || [], q);
        }
        return entities.map((item) => normalizeObject('ContactList', item, {
          extra: item.division ? `Division: ${item.division.name || item.division.id}` : '',
          detailPath: `/api/v2/outbound/contactlists/${encodeURIComponent(item.id)}`
        }));
      }
    },
    {
      id: 'Division',
      label: 'Division',
      hint: 'Cerca divisioni dell\'organizzazione per nome.',
      supportsDeleted: false,
      defaultServices: [{ serviceName: 'PeoplePermissions', entityType: 'Division' }],
      entityAliases: ['Division'],
      preferredServices: ['PeoplePermissions', 'Directory'],
      search: async (q) => {
        let data = await gcFetchJson(`/api/v2/authorization/divisions?name=${encodeURIComponent(q)}&pageSize=50`);
        let entities = data.entities || [];
        if (entities.length === 0) {
          data = await gcFetchJson('/api/v2/authorization/divisions?pageSize=100');
          entities = filterByName(data.entities || [], q);
        }
        return entities.map((item) => normalizeObject('Division', item, {
          extra: item.description || (item.homeDivision ? 'Home Division' : '')
        }));
      }
    },
    {
      id: 'Phone',
      label: 'Telephony Phone',
      hint: 'Cerca telefoni/WebRTC per nome.',
      supportsDeleted: false,
      defaultServices: [{ serviceName: 'Telephony', entityType: 'Phone' }],
      entityAliases: ['Phone'],
      preferredServices: ['Telephony'],
      search: async (q) => {
        let data = await gcFetchJson(`/api/v2/telephony/providers/edges/phones?name=${encodeURIComponent(q)}&pageSize=50`);
        let entities = data.entities || [];
        if (entities.length === 0) {
          data = await gcFetchJson('/api/v2/telephony/providers/edges/phones?pageSize=100');
          entities = filterByName(data.entities || [], q);
        }
        return entities.map((item) => normalizeObject('Phone', item, {
          state: item.state,
          extra: item.site?.name ? `Site: ${item.site.name}` : '',
          detailPath: `/api/v2/telephony/providers/edges/phones/${encodeURIComponent(item.id)}`
        }));
      }
    },
    {
      id: 'Site',
      label: 'Telephony Site',
      hint: 'Cerca siti di telefonia per nome.',
      supportsDeleted: false,
      defaultServices: [{ serviceName: 'Telephony', entityType: 'Site' }],
      entityAliases: ['Site'],
      preferredServices: ['Telephony'],
      search: async (q) => {
        let data = await gcFetchJson(`/api/v2/telephony/providers/edges/sites?name=${encodeURIComponent(q)}&pageSize=50`);
        let entities = data.entities || [];
        if (entities.length === 0) {
          data = await gcFetchJson('/api/v2/telephony/providers/edges/sites?pageSize=100');
          entities = filterByName(data.entities || [], q);
        }
        return entities.map((item) => normalizeObject('Site', item, {
          state: item.state,
          extra: item.primarySites?.length ? 'Primary Site' : '',
          detailPath: `/api/v2/telephony/providers/edges/sites/${encodeURIComponent(item.id)}`
        }));
      }
    },
    {
      id: 'DirectGuid',
      label: 'GUID diretto (qualsiasi oggetto / eliminato)',
      hint: 'Inserisci direttamente un UUID/GUID (es. oggetto già eliminato) e scegli eventualmente il servizio nelle opzioni.',
      supportsDeleted: false,
      defaultServices: [{ serviceName: 'ContactCenter', entityType: '' }],
      entityAliases: [],
      preferredServices: [],
      search: async (q) => {
        const clean = q.trim();
        return [{
          typeId: 'DirectGuid',
          typeLabel: 'GUID Diretto',
          id: clean,
          name: `GUID ${clean}`,
          dateCreated: null,
          dateModified: null,
          state: 'manual',
          extra: 'Inserimento manuale GUID (usa Opzioni Intervallo / Servizi se serve specificare il servizio)',
          detailPath: null,
          raw: { id: clean }
        }];
      }
    }
  ];

  function normalizeObject(typeId, item, extraOpts = {}) {
    const typeDef = OBJECT_TYPES.find((t) => t.id === typeId);
    return {
      typeId,
      typeLabel: typeDef ? typeDef.label : typeId,
      id: item.id,
      name: item.name || item.username || item.email || item.id,
      dateCreated: extraOpts.dateCreated || item.dateCreated || item.createdDate || null,
      dateModified: item.dateModified || item.modifiedDate || null,
      state: extraOpts.state || item.state || '',
      extra: extraOpts.extra || '',
      detailPath: extraOpts.detailPath || null,
      raw: item
    };
  }

  // =========================================================================
  // SERVICE MAPPING (PER CLIENTE ATTIVO)
  // =========================================================================
  function parseServiceMapping(raw) {
    const list = Array.isArray(raw?.services)
      ? raw.services
      : Array.isArray(raw?.entities)
        ? raw.entities
        : [];

    return list.map((svc) => {
      const name = svc.name || svc.serviceName || '';
      const rawTypes = Array.isArray(svc.entityTypes) ? svc.entityTypes : [];
      const entityTypes = rawTypes.map((et) => {
        if (typeof et === 'string') return { name: et, actions: svc.actions || [] };
        return { name: et.entityType || et.name || '', actions: et.actions || [] };
      }).filter((x) => x.name);
      return { name, entityTypes };
    }).filter((s) => s.name);
  }

  async function ensureServiceMappingsForClient(client) {
    if (auditState.loadedClientKey === client.key && auditState.asyncMapping.length > 0) return;

    if (auditState.loadedClientKey !== client.key) {
      auditState.userCache = {};
      auditState.searchResults = [];
      auditState.selectedObject = null;
      auditState.auditEvents = [];
      auditState.filteredEvents = [];
      $('step2Card').classList.add('hidden');
      $('step3Card').classList.add('hidden');
      updateStepper(1);
    }

    try {
      const [asyncRaw, rtRaw] = await Promise.all([
        gcFetchJson('/api/v2/audits/query/servicemapping'),
        gcFetchJson('/api/v2/audits/query/realtime/servicemapping').catch(() => null)
      ]);
      auditState.asyncMapping = parseServiceMapping(asyncRaw);
      auditState.realtimeMapping = rtRaw ? parseServiceMapping(rtRaw) : [];
      auditState.loadedClientKey = client.key;
      populateServiceOverrideSelect();
    } catch {
      auditState.asyncMapping = [];
      auditState.realtimeMapping = [];
      auditState.loadedClientKey = client.key;
      populateServiceOverrideSelect();
    }
  }

  function populateServiceOverrideSelect() {
    const sel = $('auditServiceOverride');
    const prev = sel.value || 'AUTO';
    sel.innerHTML = '<option value="AUTO">Automatico (tutti i servizi compatibili)</option>';
    const names = new Set();
    auditState.asyncMapping.forEach((s) => names.add(s.name));
    OBJECT_TYPES.forEach((t) => (t.defaultServices || []).forEach((d) => names.add(d.serviceName)));

    Array.from(names).sort().forEach((name) => {
      const opt = document.createElement('option');
      opt.value = name;
      opt.textContent = name;
      sel.appendChild(opt);
    });
    if (Array.from(sel.options).some((o) => o.value === prev)) {
      sel.value = prev;
    }
  }

  function findBestEntityTypeInMapping(serviceName, obj) {
    const typeDef = OBJECT_TYPES.find((t) => t.id === obj.typeId);
    const svc = auditState.asyncMapping.find((s) => s.name === serviceName);
    if (!svc || !typeDef) return typeDef?.defaultServices?.[0]?.entityType || '';
    const aliasesLower = (typeDef.entityAliases || []).map((a) => a.toLowerCase());
    const hit = svc.entityTypes.find((et) => aliasesLower.includes(et.name.toLowerCase()));
    return hit ? hit.name : '';
  }

  function findServicesForAliases(aliases = [], preferredServices = []) {
    if (!auditState.asyncMapping.length || !aliases.length) return [];
    const aliasSet = new Set(aliases.map((a) => a.toLowerCase()));
    const matches = [];
    for (const svc of auditState.asyncMapping) {
      for (const et of svc.entityTypes) {
        if (aliasSet.has(et.name.toLowerCase())) {
          matches.push({ serviceName: svc.name, entityType: et.name });
        }
      }
    }
    if (preferredServices.length > 0) {
      matches.sort((a, b) => {
        const ia = preferredServices.indexOf(a.serviceName);
        const ib = preferredServices.indexOf(b.serviceName);
        return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
      });
    }
    return matches;
  }

  function resolveServicePairsForObject(obj) {
    const overrideService = $('auditServiceOverride').value;
    const overrideEntity = $('auditEntityTypeOverride').value.trim();

    if (overrideService && overrideService !== 'AUTO') {
      return [{
        serviceName: overrideService,
        entityType: overrideEntity || findBestEntityTypeInMapping(overrideService, obj) || ''
      }];
    }

    const typeDef = OBJECT_TYPES.find((t) => t.id === obj.typeId);
    if (!typeDef) return [{ serviceName: 'ContactCenter', entityType: '' }];

    if (obj.typeId === 'DirectGuid') {
      if (overrideEntity) {
        const matched = findServicesForAliases([overrideEntity]);
        if (matched.length > 0) return matched;
      }
      if (auditState.asyncMapping.length > 0) {
        const core = ['ContactCenter', 'Architect', 'Directory', 'PeoplePermissions', 'Datatables', 'Telephony', 'Integrations', 'Outbound'];
        const found = core
          .filter((n) => auditState.asyncMapping.some((s) => s.name === n))
          .map((n) => ({ serviceName: n, entityType: overrideEntity || '' }));
        if (found.length > 0) return found;
      }
      return [{ serviceName: 'ContactCenter', entityType: overrideEntity || '' }];
    }

    const mapped = findServicesForAliases(typeDef.entityAliases, typeDef.preferredServices);
    if (mapped.length > 0) {
      return mapped.map((m) => ({
        serviceName: m.serviceName,
        entityType: overrideEntity || m.entityType
      }));
    }

    return (typeDef.defaultServices || []).map((d) => ({
      serviceName: d.serviceName,
      entityType: overrideEntity || d.entityType
    }));
  }

  // =========================================================================
  // STEP 1 & STEP 2: RICERCA OGGETTO E RISOLUZIONE GUID
  // =========================================================================
  function populateObjectTypeSelect() {
    const sel = $('objectTypeSelect');
    sel.innerHTML = '';
    OBJECT_TYPES.forEach((t) => {
      const opt = document.createElement('option');
      opt.value = t.id;
      opt.textContent = t.label;
      sel.appendChild(opt);
    });
    updateObjectTypeHint();
  }

  function updateObjectTypeHint() {
    const typeDef = OBJECT_TYPES.find((t) => t.id === $('objectTypeSelect').value);
    if (!typeDef) return;
    $('objectTypeHint').textContent = typeDef.hint;
    $('includeDeletedWrap').classList.toggle('hidden', !typeDef.supportsDeleted);
    if (typeDef.id === 'DirectGuid') {
      $('objectNameLabel').textContent = 'GUID / Entity ID *';
      $('objectNameInput').placeholder = 'Es. 9c49d4b6-cb49-4729-a148-d48ab47be7c0';
    } else {
      $('objectNameLabel').textContent = 'Nome Oggetto *';
      $('objectNameInput').placeholder = 'Es. Support_Queue, Mario Rossi, Main_IVR...';
    }
  }

  async function handleObjectSearch(e) {
    e.preventDefault();
    const client = window.MultiClientApp.getActiveClient();
    if (!client) {
      showAlert('Seleziona e connetti un cliente nella barra superiore prima di cercare.', 'warning');
      return;
    }

    const typeId = $('objectTypeSelect').value;
    const query = $('objectNameInput').value.trim();
    const includeDeleted = $('includeDeletedCheck').checked;
    const typeDef = OBJECT_TYPES.find((t) => t.id === typeId);

    if (!query) {
      showAlert('Inserisci il nome (o parte del nome) dell\'oggetto da cercare.', 'warning');
      $('objectNameInput').focus();
      return;
    }

    const btn = $('searchObjectBtn');
    btn.disabled = true;
    btn.textContent = 'Ricerca in corso...';

    try {
      await ensureServiceMappingsForClient(client);
      const results = await typeDef.search(query, includeDeleted);
      auditState.searchResults = results;
      auditState.selectedObject = null;
      auditState.auditEvents = [];
      auditState.filteredEvents = [];

      $('step2Card').classList.remove('hidden');
      $('selectedObjectBox').classList.add('hidden');
      $('step3Card').classList.add('hidden');
      updateStepper(2);

      renderSearchResults();

      if (results.length === 1) {
        await selectFoundObject(results[0]);
      } else if (results.length === 0) {
        showAlert(`Nessun oggetto "${query}" trovato per tipo ${typeDef.label}.`, 'warning');
      }
    } catch (err) {
      showAlert(`Errore durante la ricerca ${typeDef.label}: ${err.message}`, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Cerca Oggetto';
    }
  }

  function renderSearchResults() {
    const listEl = $('searchResultsList');
    const results = auditState.searchResults;
    $('searchResultsCount').textContent = `${results.length} oggett${results.length === 1 ? 'o' : 'i'} trovat${results.length === 1 ? 'o' : 'i'}`;

    if (results.length === 0) {
      listEl.innerHTML = '<div class="empty-state">Nessun risultato trovato. Prova con un termine diverso o seleziona un altro tipo oggetto.</div>';
      return;
    }

    listEl.innerHTML = '';
    results.forEach((obj) => {
      const card = document.createElement('div');
      const isSelected = auditState.selectedObject && auditState.selectedObject.id === obj.id;
      card.className = `result-item${isSelected ? ' selected' : ''}`;
      card.innerHTML = `
        <div class="result-top">
          <div>
            <div class="result-name">${escapeHtml(obj.name)}</div>
            <div class="result-sub">${escapeHtml(obj.extra || obj.typeLabel)}</div>
          </div>
          ${obj.state ? `<span class="state-chip">${escapeHtml(obj.state)}</span>` : ''}
        </div>
        <div class="result-guid-row">
          <code class="guid-code">${escapeHtml(obj.id)}</code>
          <span>${obj.dateCreated ? `Creato: ${escapeHtml(formatDateShort(obj.dateCreated))}` : 'Creazione: via dettaglio/retention'}</span>
        </div>
      `;
      card.addEventListener('click', () => selectFoundObject(obj));
      listEl.appendChild(card);
    });
  }

  async function selectFoundObject(obj) {
    let enriched = { ...obj };
    if (obj.detailPath && !obj.dateCreated) {
      try {
        const detail = await gcFetchJson(obj.detailPath);
        enriched.dateCreated = detail.dateCreated || detail.createdDate || enriched.dateCreated;
        enriched.dateModified = detail.dateModified || detail.modifiedDate || enriched.dateModified;
        if (!enriched.extra && detail.division) {
          enriched.extra = `Division: ${detail.division.name || detail.division.id}`;
        }
        enriched.raw = detail;
      } catch {}
    }

    auditState.selectedObject = enriched;
    renderSearchResults();
    renderSelectedObjectBox(enriched);
    updateStepper(2);
  }

  function renderSelectedObjectBox(obj) {
    $('selectedObjectBox').classList.remove('hidden');
    $('selObjName').textContent = obj.name;
    $('selObjType').textContent = obj.typeLabel;
    $('selObjGuid').textContent = obj.id;
    $('selObjExtra').textContent = obj.extra || '—';

    const stateChip = $('selObjState');
    if (obj.state) {
      stateChip.textContent = obj.state;
      stateChip.classList.remove('hidden');
    } else {
      stateChip.classList.add('hidden');
    }

    const now = new Date();
    const minRetentionDate = new Date(now.getTime() - MAX_RETENTION_DAYS * 86400000);
    let effectiveStart = minRetentionDate;
    const notice = $('retentionNotice');

    if (obj.dateCreated) {
      const created = new Date(obj.dateCreated);
      $('selObjCreated').textContent = formatDateTime(obj.dateCreated);
      if (!Number.isNaN(created.getTime())) {
        if (created.getTime() >= minRetentionDate.getTime()) {
          effectiveStart = new Date(created.getTime() - 5 * 60 * 1000);
          notice.className = 'alert alert-info';
          notice.innerHTML = `<div><strong>Copertura completa:</strong> oggetto creato il <strong>${escapeHtml(formatDateTime(obj.dateCreated))}</strong> (entro i 365 giorni di retention). Verrà estratto l'audit completo dalla creazione ad oggi.</div>`;
        } else {
          effectiveStart = minRetentionDate;
          notice.className = 'alert alert-warning';
          notice.innerHTML = `<div><strong>Nota retention 365 giorni:</strong> oggetto creato il <strong>${escapeHtml(formatDateTime(obj.dateCreated))}</strong>. Genesys Cloud conserva i log per massimo 365 giorni: la ricerca coprirà gli ultimi ${MAX_RETENTION_DAYS} giorni.</div>`;
        }
        notice.classList.remove('hidden');
      }
    } else {
      $('selObjCreated').textContent = 'Non esposta dall\'API (uso retention 365 gg)';
      notice.className = 'alert alert-info';
      notice.innerHTML = `<div><strong>Intervallo automatico:</strong> verrà interrogata l'intera finestra di retention disponibile (ultimi <strong>${MAX_RETENTION_DAYS} giorni</strong>).</div>`;
      notice.classList.remove('hidden');
    }

    $('auditStartInput').value = toDatetimeLocalValue(effectiveStart);
    $('auditEndInput').value = toDatetimeLocalValue(now);

    const pairs = resolveServicePairsForObject(obj);
    $('selObjServices').textContent = pairs
      .map((p) => (p.entityType ? `${p.serviceName} (${p.entityType})` : p.serviceName))
      .join(', ');
  }

  // =========================================================================
  // STEP 3: MOTORE AUDIT COMPLETO (ASYNC + REALTIME)
  // =========================================================================
  function buildTimeChunks(startDate, endDate, chunkDays = CHUNK_DAYS) {
    const chunks = [];
    const msPerChunk = chunkDays * 86400000;
    let cursorEnd = endDate.getTime();
    const minStart = startDate.getTime();

    while (cursorEnd > minStart) {
      const cursorStart = Math.max(minStart, cursorEnd - msPerChunk);
      chunks.push({ start: new Date(cursorStart), end: new Date(cursorEnd) });
      cursorEnd = cursorStart;
    }
    return chunks;
  }

  function updateProgress(doneSteps, totalSteps, text, subText = '') {
    const pct = totalSteps > 0 ? Math.min(100, Math.round((doneSteps / totalSteps) * 100)) : 0;
    $('auditProgressText').textContent = text;
    $('auditProgressPct').textContent = `${pct}%`;
    $('auditProgressBar').style.width = `${pct}%`;
    $('auditProgressSub').textContent = subText;
  }

  function filterEventsByGuid(events, guid) {
    if (!guid) return events;
    const g = guid.toLowerCase();
    return events.filter((ev) => {
      if (ev.entity?.id && String(ev.entity.id).toLowerCase() === g) return true;
      if (ev.entity?.selfUri && String(ev.entity.selfUri).toLowerCase().includes(g)) return true;
      if (ev.context && JSON.stringify(ev.context).toLowerCase().includes(g)) return true;
      if (ev.propertyChanges && JSON.stringify(ev.propertyChanges).toLowerCase().includes(g)) return true;
      return false;
    });
  }

  async function executeSingleAsyncAuditQuery(serviceName, entityType, guid, startDate, endDate, abortToken, options = {}) {
    const { useEntityIdFilter = true, useSort = true, client = null, warnings = null } = options;
    const filters = [];
    if (entityType) filters.push({ property: 'EntityType', value: entityType });
    if (useEntityIdFilter && guid) filters.push({ property: 'EntityId', value: guid });

    const payload = {
      interval: `${startDate.toISOString()}/${endDate.toISOString()}`,
      serviceName
    };
    if (filters.length > 0) payload.filters = filters;
    if (useSort) payload.sort = [{ name: 'Timestamp', sortOrder: 'descending' }];

    let tx;
    try {
      tx = await gcFetchJson('/api/v2/audits/query', {
        method: 'POST',
        body: JSON.stringify(payload)
      }, abortToken, client);
    } catch (err) {
      if (err.status === 400) {
        if (useSort) {
          return executeSingleAsyncAuditQuery(serviceName, entityType, guid, startDate, endDate, abortToken, {
            useEntityIdFilter,
            useSort: false,
            client,
            warnings
          });
        }
        if (useEntityIdFilter) {
          return executeSingleAsyncAuditQuery(serviceName, entityType, guid, startDate, endDate, abortToken, {
            useEntityIdFilter: false,
            useSort: false,
            client,
            warnings
          });
        }
      }
      throw err;
    }

    const txId = tx.id;
    let status = tx.state || 'Running';
    let pollDelay = 700;

    while (status === 'Running' || status === 'Queued' || status === 'Pending') {
      if (abortToken.abort) throw new Error('ABORTED');
      await sleep(pollDelay);
      if (abortToken.abort) throw new Error('ABORTED');
      const check = await gcFetchJson(`/api/v2/audits/query/${txId}`, {}, abortToken, client);
      status = check.state;
      pollDelay = Math.min(2500, pollDelay + 350);
    }

    if (status === 'Failed' || status === 'Cancelled') {
      throw new Error(`Query audit ${serviceName} terminata con stato: ${status}`);
    }

    const collected = [];
    let cursor = null;
    let guard = 0;

    do {
      if (abortToken.abort) throw new Error('ABORTED');
      const qs = new URLSearchParams({ pageSize: '500' });
      if (cursor) qs.set('cursor', cursor);
      const resData = await gcFetchJson(`/api/v2/audits/query/${txId}/results?${qs.toString()}`, {}, abortToken, client);
      const entities = Array.isArray(resData.entities) ? resData.entities : [];
      collected.push(...entities);
      cursor = resData.cursor || null;
      guard++;
    } while (cursor && guard < 40);

    if (cursor && warnings) {
      warnings.push(`Risultati troncati al limite di 20.000 eventi per ${serviceName}. Restringi l'intervallo temporale.`);
    }

    return filterEventsByGuid(collected, guid);
  }

  async function executeRealtimeAuditQuery(serviceName, entityType, guid, startDate, endDate, abortToken, client = null, warnings = null) {
    const now = new Date();
    const rtFloor = new Date(now.getTime() - (13 * 24 + 23) * 3600000);
    const effectiveStart = new Date(Math.max(startDate.getTime(), rtFloor.getTime()));
    if (effectiveStart.getTime() >= endDate.getTime()) return [];

    const filters = [];
    if (entityType) filters.push({ property: 'EntityType', value: entityType });
    if (guid) filters.push({ property: 'EntityId', value: guid });

    const collected = [];
    let pageNumber = 1;
    let pageCount = 1;

    do {
      if (abortToken.abort) throw new Error('ABORTED');
      const body = {
        interval: `${effectiveStart.toISOString()}/${endDate.toISOString()}`,
        serviceName,
        pageSize: 100,
        pageNumber,
        sort: [{ name: 'Timestamp', sortOrder: 'desc' }]
      };
      if (filters.length > 0) body.filters = filters;

      let resData;
      try {
        resData = await gcFetchJson('/api/v2/audits/query/realtime', {
          method: 'POST',
          body: JSON.stringify(body)
        }, abortToken, client);
      } catch (err) {
        if (err.status === 400 && filters.some((f) => f.property === 'EntityId')) {
          body.filters = filters.filter((f) => f.property !== 'EntityId');
          resData = await gcFetchJson('/api/v2/audits/query/realtime', {
            method: 'POST',
            body: JSON.stringify(body)
          }, abortToken, client);
        } else {
          throw err;
        }
      }

      const entities = Array.isArray(resData.entities) ? resData.entities : [];
      collected.push(...entities);
      pageCount = resData.pageCount || 1;
      pageNumber++;
    } while (pageNumber <= pageCount && pageNumber <= 20);

    if (pageNumber <= pageCount && warnings) {
      warnings.push(`Audit Real-Time troncato al limite di 2.000 eventi per ${serviceName}.`);
    }

    return filterEventsByGuid(collected, guid);
  }

  async function runFullAudit() {
    const obj = auditState.selectedObject;
    if (!obj) return;

    const client = window.MultiClientApp.getActiveClient();
    if (!client) {
      showAlert('Seleziona e connetti un cliente nella barra superiore.', 'warning');
      return;
    }

    const startVal = $('auditStartInput').value;
    const endVal = $('auditEndInput').value;
    const now = new Date();
    const minRetention = new Date(now.getTime() - MAX_RETENTION_DAYS * 86400000);

    let startDate = startVal ? new Date(startVal) : minRetention;
    let endDate = endVal ? new Date(endVal) : now;
    if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
      showAlert('Inserisci date valide per l\'intervallo di ricerca.', 'warning');
      return;
    }
    if (startDate.getTime() < minRetention.getTime()) startDate = minRetention;
    if (endDate.getTime() <= startDate.getTime()) {
      showAlert('La data di fine deve essere successiva alla data di inizio.', 'warning');
      return;
    }

    if (auditState.auditAbort) auditState.auditAbort.abort = true;
    const abortToken = { abort: false };
    auditState.auditAbort = abortToken;
    auditState.auditRunning = true;
    $('runAuditBtn').disabled = true;
    $('applyAdvancedAuditBtn').disabled = true;

    const pairs = resolveServicePairsForObject(obj);
    const chunks = buildTimeChunks(startDate, endDate, CHUNK_DAYS);
    const includeRealtime = $('includeRealtimeCheck').checked;

    $('step3Card').classList.remove('hidden');
    $('auditProgressBox').classList.remove('hidden');
    $('auditKpiGrid').classList.add('hidden');
    $('auditFilterBar').classList.add('hidden');
    $('auditTableWrap').classList.add('hidden');
    $('auditEmptyState').classList.add('hidden');
    $('exportCsvBtn').disabled = true;
    $('exportJsonBtn').disabled = true;
    updateStepper(3);

    const totalJobs = pairs.length * chunks.length + (includeRealtime ? pairs.length : 0);
    let completedJobs = 0;
    const eventMap = new Map();
    const warnings = [];

    const addEvents = (list) => {
      list.forEach((ev) => {
        const key = ev.id || `${ev.eventDate}_${ev.serviceName}_${ev.action}_${ev.entity?.id || ''}`;
        if (!eventMap.has(key)) eventMap.set(key, ev);
      });
    };

    try {
      for (const pair of pairs) {
        if (abortToken.abort) break;

        if (includeRealtime) {
          updateProgress(
            completedJobs,
            totalJobs,
            `Query Real-Time su ${pair.serviceName} (ultimi 14 giorni)...`,
            `EntityType: ${pair.entityType || 'Tutti'} · GUID: ${obj.id}`
          );
          try {
            const rtEvents = await executeRealtimeAuditQuery(
              pair.serviceName,
              pair.entityType,
              obj.id,
              startDate,
              endDate,
              abortToken,
              client,
              warnings
            );
            addEvents(rtEvents);
          } catch (err) {
            if (err.message === 'ABORTED') throw err;
            warnings.push(`Real-Time ${pair.serviceName}: ${err.message}`);
          }
          completedJobs++;
        }

        for (let i = 0; i < chunks.length; i++) {
          if (abortToken.abort) break;
          const chunk = chunks[i];
          updateProgress(
            completedJobs,
            totalJobs,
            `Audit storico ${pair.serviceName} (${i + 1}/${chunks.length})`,
            `Finestra: ${formatDateShort(chunk.start)} → ${formatDateShort(chunk.end)} · Eventi trovati: ${eventMap.size}`
          );

          try {
            const chunkEvents = await executeSingleAsyncAuditQuery(
              pair.serviceName,
              pair.entityType,
              obj.id,
              chunk.start,
              chunk.end,
              abortToken,
              { client, warnings }
            );
            addEvents(chunkEvents);
          } catch (err) {
            if (err.message === 'ABORTED') throw err;
            if (err.status === 400 && (chunk.end - chunk.start) > 8 * 86400000) {
              const subChunks = buildTimeChunks(chunk.start, chunk.end, 7);
              for (const sc of subChunks) {
                if (abortToken.abort) break;
                try {
                  const subEvents = await executeSingleAsyncAuditQuery(
                    pair.serviceName,
                    pair.entityType,
                    obj.id,
                    sc.start,
                    sc.end,
                    abortToken,
                    { client, warnings }
                  );
                  addEvents(subEvents);
                } catch (subErr) {
                  if (subErr.message === 'ABORTED') throw subErr;
                  warnings.push(`${pair.serviceName} (${formatDateShort(sc.start)}-${formatDateShort(sc.end)}): ${subErr.message}`);
                }
              }
            } else {
              warnings.push(`${pair.serviceName} (${formatDateShort(chunk.start)}-${formatDateShort(chunk.end)}): ${err.message}`);
            }
          }

          completedJobs++;
        }
      }

      if (abortToken.abort) throw new Error('ABORTED');

      updateProgress(totalJobs, totalJobs, 'Risoluzione nomi utenti e preparazione vista...', `Eventi raccolti: ${eventMap.size}`);

      auditState.auditEvents = Array.from(eventMap.values());
      await resolveAuditUserNames(auditState.auditEvents, client);

      $('auditProgressBox').classList.add('hidden');
      populateAuditFilters(auditState.auditEvents);
      applyAuditFiltersAndRender();

      if (warnings.length > 0 && auditState.auditEvents.length === 0) {
        showAlert(`Alcune query hanno restituito avvisi: ${warnings[0]}`, 'warning');
      } else if (warnings.length > 0) {
        showAlert(`Audit completato con ${auditState.auditEvents.length} eventi (avviso: ${warnings[0]})`, 'info');
      }
    } catch (err) {
      $('auditProgressBox').classList.add('hidden');
      if (err.message === 'ABORTED') {
        const activeNow = window.MultiClientApp.getActiveClient();
        if (activeNow && activeNow.key === client.key) {
          showAlert('Estrazione audit annullata dall\'utente.', 'info');
          if (eventMap.size > 0) {
            auditState.auditEvents = Array.from(eventMap.values());
            try { await resolveAuditUserNames(auditState.auditEvents, client); } catch {}
            populateAuditFilters(auditState.auditEvents);
            applyAuditFiltersAndRender();
          }
        }
      } else {
        showAlert(`Errore durante l'estrazione audit: ${err.message}`, 'error');
      }
    } finally {
      if (auditState.auditAbort === abortToken) {
        auditState.auditRunning = false;
        $('runAuditBtn').disabled = false;
        $('applyAdvancedAuditBtn').disabled = false;
      }
    }
  }

  async function resolveAuditUserNames(events, clientOverride = null) {
    const client = clientOverride || window.MultiClientApp.getActiveClient();
    if (!client) return;
    const ids = Array.from(new Set(events.map((ev) => ev.user?.id).filter(Boolean)));
    auditState.userCache = await window.MultiClientApp.resolveUserNames(client, ids);
  }

  // =========================================================================
  // RENDERING KPI, FILTRI & TABELLA AUDIT
  // =========================================================================
  function populateAuditFilters(events) {
    const actions = new Set();
    const services = new Set();
    events.forEach((ev) => {
      if (ev.action) actions.add(ev.action);
      if (ev.serviceName) services.add(ev.serviceName);
    });

    const actSel = $('filterActionSelect');
    actSel.innerHTML = '<option value="ALL">Tutte le azioni</option>';
    Array.from(actions).sort().forEach((a) => {
      const opt = document.createElement('option');
      opt.value = a;
      opt.textContent = a;
      actSel.appendChild(opt);
    });

    const svcSel = $('filterServiceSelect');
    svcSel.innerHTML = '<option value="ALL">Tutti i servizi</option>';
    Array.from(services).sort().forEach((s) => {
      const opt = document.createElement('option');
      opt.value = s;
      opt.textContent = s;
      svcSel.appendChild(opt);
    });
  }

  function formatUserDisplay(ev) {
    const uid = ev.user?.id;
    if (!uid) return ev.client?.name || ev.application || 'Sistema';
    const cached = auditState.userCache[uid];
    if (cached) {
      return cached.email ? `${cached.name} (${cached.email})` : cached.name;
    }
    return uid;
  }

  function applyAuditFiltersAndRender() {
    const text = $('filterTextInput').value.trim().toLowerCase();
    const actionFilter = $('filterActionSelect').value;
    const serviceFilter = $('filterServiceSelect').value;
    const sortOrder = $('sortOrderSelect').value;

    const filtered = auditState.auditEvents.filter((ev) => {
      if (actionFilter !== 'ALL' && ev.action !== actionFilter) return false;
      if (serviceFilter !== 'ALL' && ev.serviceName !== serviceFilter) return false;
      if (text) {
        if (!ev._searchHaystack) {
          const userLabel = formatUserDisplay(ev).toLowerCase();
          ev._searchHaystack = [
            ev.action,
            ev.serviceName,
            ev.entityType,
            ev.application,
            ev.status,
            userLabel,
            (ev.remoteIp || []).join(' '),
            JSON.stringify(ev.propertyChanges || []),
            JSON.stringify(ev.context || {})
          ].join(' ').toLowerCase();
        }
        if (!ev._searchHaystack.includes(text)) return false;
      }
      return true;
    });

    filtered.sort((a, b) => {
      const ta = new Date(a.eventDate || 0).getTime();
      const tb = new Date(b.eventDate || 0).getTime();
      return sortOrder === 'ASC' ? ta - tb : tb - ta;
    });

    auditState.filteredEvents = filtered;
    renderAuditKpis(filtered);
    renderAuditTable(filtered);
  }

  function renderAuditKpis(events) {
    $('auditKpiGrid').classList.remove('hidden');
    $('auditFilterBar').classList.remove('hidden');

    const total = events.length;
    $('kpiTotal').textContent = String(total);
    $('exportCsvBtn').disabled = total === 0;
    $('exportJsonBtn').disabled = total === 0;

    if (total === 0) {
      $('kpiFirst').textContent = '—';
      $('kpiLast').textContent = '—';
      $('kpiUsers').textContent = '0';
      $('kpiActions').textContent = '—';
      return;
    }

    const sortedAsc = [...events].sort((a, b) => new Date(a.eventDate) - new Date(b.eventDate));
    $('kpiFirst').textContent = formatDateTime(sortedAsc[0].eventDate);
    $('kpiLast').textContent = formatDateTime(sortedAsc[sortedAsc.length - 1].eventDate);

    const users = new Set(events.map((e) => e.user?.id).filter(Boolean));
    $('kpiUsers').textContent = String(users.size);

    const actionCounts = {};
    events.forEach((e) => {
      const act = e.action || 'Other';
      actionCounts[act] = (actionCounts[act] || 0) + 1;
    });
    $('kpiActions').textContent = Object.entries(actionCounts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([k, v]) => `${k}: ${v}`)
      .join(' · ') || '—';
  }

  function actionBadgeClass(action) {
    const a = String(action || '').toLowerCase();
    if (a.includes('create') || a.includes('add') || a.includes('publish')) return 'action-create';
    if (a.includes('delete') || a.includes('remove')) return 'action-delete';
    if (a.includes('update') || a.includes('edit') || a.includes('change')) return 'action-update';
    return 'action-other';
  }

  function truncateText(val, max = 90) {
    const s = typeof val === 'string' ? val : JSON.stringify(val);
    if (!s) return '';
    return s.length > max ? `${s.slice(0, max)}…` : s;
  }

  function renderPropertyChangesHtml(ev) {
    const changes = Array.isArray(ev.propertyChanges) ? ev.propertyChanges : [];
    const ctxEntries = ev.context ? Object.entries(ev.context) : [];

    if (changes.length === 0 && ctxEntries.length === 0) {
      return '<span class="helper-text">Nessuna proprietà modificata segnalata</span>';
    }

    const parts = [];
    changes.slice(0, 4).forEach((ch) => {
      const oldV = ch.oldValues ? ch.oldValues.join(', ') : (ch.oldValue ?? '∅');
      const newV = ch.newValues ? ch.newValues.join(', ') : (ch.newValue ?? '∅');
      parts.push(`
        <div class="diff-row">
          <span class="diff-prop">${escapeHtml(ch.property || 'property')}</span>:
          <span class="diff-old">${escapeHtml(truncateText(oldV, 80))}</span>
          &rarr;
          <span class="diff-new">${escapeHtml(truncateText(newV, 80))}</span>
        </div>
      `);
    });
    if (changes.length > 4) {
      parts.push(`<div class="helper-text">+ altre ${changes.length - 4} modifiche (vedi Dettagli)</div>`);
    }
    if (changes.length === 0 && ctxEntries.length > 0) {
      const summary = ctxEntries.slice(0, 3).map(([k, v]) => `${k}=${v}`).join(' · ');
      parts.push(`<div class="diff-row">${escapeHtml(truncateText(summary, 140))}</div>`);
    }

    return `<div class="diff-list">${parts.join('')}</div>`;
  }

  function renderAuditTable(events) {
    const tbody = $('auditTableBody');
    if (events.length === 0) {
      $('auditTableWrap').classList.add('hidden');
      $('auditEmptyState').classList.remove('hidden');
      return;
    }

    $('auditTableWrap').classList.remove('hidden');
    $('auditEmptyState').classList.add('hidden');

    tbody._auditEvents = events;
    if (!tbody._delegatedBound) {
      tbody._delegatedBound = true;
      tbody.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-audit-idx]');
        if (!btn) return;
        const idx = Number(btn.dataset.auditIdx);
        const ev = tbody._auditEvents && tbody._auditEvents[idx];
        if (ev) openDetailModal(ev);
      });
    }

    tbody.innerHTML = '';
    const frag = document.createDocumentFragment();
    events.forEach((ev, idx) => {
      const tr = document.createElement('tr');
      const userDisplay = formatUserDisplay(ev);
      const originMeta = [
        ev.application,
        ev.client?.name,
        Array.isArray(ev.remoteIp) && ev.remoteIp.length ? `IP: ${ev.remoteIp[0]}` : ''
      ].filter(Boolean).join(' · ');

      tr.innerHTML = `
        <td>
          <div class="date-main">${escapeHtml(formatDateTime(ev.eventDate))}</div>
          <div class="date-sub mono">${escapeHtml(ev.status || '')}</div>
        </td>
        <td>
          <div><strong>${escapeHtml(ev.serviceName || '—')}</strong></div>
          <div class="date-sub">${escapeHtml(ev.entityType || '—')}</div>
        </td>
        <td>
          <span class="action-badge ${actionBadgeClass(ev.action)}">${escapeHtml(ev.action || '—')}</span>
        </td>
        <td>
          <div>${escapeHtml(userDisplay)}</div>
          <div class="date-sub">${escapeHtml(originMeta)}</div>
        </td>
        <td>${renderPropertyChangesHtml(ev)}</td>
        <td style="text-align: right;">
          <button type="button" class="gc-btn gc-btn-secondary btn-xs" data-audit-idx="${idx}">Dettagli</button>
        </td>
      `;
      frag.appendChild(tr);
    });
    tbody.appendChild(frag);
  }

  function openDetailModal(ev) {
    const body = $('detailModalBody');
    $('detailModalTitle').textContent = `Evento Audit · ${ev.action || ''} (${ev.serviceName || ''})`;
    body.innerHTML = `
      <div class="detail-kv-grid">
        <div class="detail-kv"><span>Event ID</span><div class="mono">${escapeHtml(ev.id || '—')}</div></div>
        <div class="detail-kv"><span>Data / Ora</span><div>${escapeHtml(formatDateTime(ev.eventDate))}</div></div>
        <div class="detail-kv"><span>Servizio / Entità</span><div>${escapeHtml(ev.serviceName || '—')} / ${escapeHtml(ev.entityType || '—')}</div></div>
        <div class="detail-kv"><span>Azione / Stato</span><div>${escapeHtml(ev.action || '—')} (${escapeHtml(ev.status || '—')})</div></div>
        <div class="detail-kv"><span>Utente</span><div>${escapeHtml(formatUserDisplay(ev))}</div></div>
        <div class="detail-kv"><span>Applicazione / Client / IP</span><div>${escapeHtml([ev.application, ev.client?.name, (ev.remoteIp || []).join(', ')].filter(Boolean).join(' · ') || '—')}</div></div>
      </div>
      <div style="margin-bottom: 10px; font-weight: 700; font-size: 13px;">Payload Completo JSON</div>
      <pre class="json-pre">${escapeHtml(JSON.stringify(ev, null, 2))}</pre>
    `;
    $('detailModal').classList.remove('hidden');
  }

  function exportAuditCsv() {
    if (!auditState.filteredEvents.length) return;
    const headers = ['EventDate', 'ServiceName', 'EntityType', 'Action', 'Status', 'EntityId', 'EntityName', 'User', 'UserId', 'Application', 'RemoteIP', 'PropertyChanges', 'Context'];
    const csvEscape = window.MultiClientApp.csvEscape;
    const rows = auditState.filteredEvents.map((ev) => [
      ev.eventDate || '',
      ev.serviceName || '',
      ev.entityType || '',
      ev.action || '',
      ev.status || '',
      ev.entity?.id || '',
      ev.entity?.name || auditState.selectedObject?.name || '',
      formatUserDisplay(ev),
      ev.user?.id || '',
      ev.application || ev.client?.name || '',
      (ev.remoteIp || []).join('; '),
      JSON.stringify(ev.propertyChanges || []),
      JSON.stringify(ev.context || {})
    ].map(csvEscape).join(','));

    window.MultiClientApp.downloadBlob('\uFEFF' + [headers.join(','), ...rows].join('\r\n'), `audit_${auditState.selectedObject?.id || 'object'}.csv`, 'text/csv;charset=utf-8;');
  }

  function exportAuditJson() {
    if (!auditState.filteredEvents.length) return;
    const payload = {
      exportedAt: new Date().toISOString(),
      client: window.MultiClientApp.getActiveClient()?.clientName || null,
      object: auditState.selectedObject ? {
        id: auditState.selectedObject.id,
        name: auditState.selectedObject.name,
        type: auditState.selectedObject.typeId,
        dateCreated: auditState.selectedObject.dateCreated
      } : null,
      totalEvents: auditState.filteredEvents.length,
      events: auditState.filteredEvents
    };
    window.MultiClientApp.downloadBlob(JSON.stringify(payload, null, 2), `audit_${auditState.selectedObject?.id || 'object'}.json`, 'application/json');
  }

  // =========================================================================
  // INIT
  // =========================================================================
  function initAuditTool() {
    populateObjectTypeSelect();
    populateServiceOverrideSelect();

    $('objectTypeSelect').addEventListener('change', updateObjectTypeHint);
    $('objectSearchForm').addEventListener('submit', handleObjectSearch);

    $('copyGuidBtn').addEventListener('click', () => {
      if (auditState.selectedObject?.id) copyToClipboard(auditState.selectedObject.id, 'GUID');
    });

    $('runAuditBtn').addEventListener('click', runFullAudit);
    $('applyAdvancedAuditBtn').addEventListener('click', runFullAudit);
    $('toggleAuditOptionsBtn').addEventListener('click', () => {
      $('auditAdvancedPanel').classList.toggle('hidden');
    });

    $('cancelAuditBtn').addEventListener('click', () => {
      if (auditState.auditAbort) auditState.auditAbort.abort = true;
    });

    let auditFilterTimer = null;
    $('filterTextInput').addEventListener('input', () => {
      clearTimeout(auditFilterTimer);
      auditFilterTimer = setTimeout(applyAuditFiltersAndRender, 180);
    });
    $('filterActionSelect').addEventListener('change', applyAuditFiltersAndRender);
    $('filterServiceSelect').addEventListener('change', applyAuditFiltersAndRender);
    $('sortOrderSelect').addEventListener('change', applyAuditFiltersAndRender);

    $('exportCsvBtn').addEventListener('click', exportAuditCsv);
    $('exportJsonBtn').addEventListener('click', exportAuditJson);

    $('closeDetailModalBtn').addEventListener('click', () => $('detailModal').classList.add('hidden'));
    $('detailModal').addEventListener('click', (e) => {
      if (e.target === $('detailModal')) $('detailModal').classList.add('hidden');
    });

    window.addEventListener('mc:client-changed', () => {
      if (auditState.auditAbort) auditState.auditAbort.abort = true;
      auditState.auditRunning = false;
      $('runAuditBtn').disabled = false;
      $('applyAdvancedAuditBtn').disabled = false;
      auditState.searchResults = [];
      auditState.selectedObject = null;
      auditState.auditEvents = [];
      auditState.filteredEvents = [];
      $('step2Card').classList.add('hidden');
      $('selectedObjectBox').classList.add('hidden');
      $('step3Card').classList.add('hidden');
      $('auditProgressBox').classList.add('hidden');
      updateStepper(1);
    });

    window.addEventListener('mc:open-audit', (e) => {
      const guid = e.detail && e.detail.guid;
      const query = e.detail && e.detail.query;
      const typeId = (e.detail && e.detail.typeId) || 'DirectGuid';
      if (!guid && !query) return;
      $('objectTypeSelect').value = guid ? 'DirectGuid' : typeId;
      updateObjectTypeHint();
      $('objectNameInput').value = guid || query;
      window.MultiClientApp.switchTab('tab-audit');
      $('objectSearchForm').dispatchEvent(new Event('submit', { cancelable: true }));
    });
  }

  document.addEventListener('DOMContentLoaded', initAuditTool);
})();
