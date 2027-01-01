(function () {
  'use strict';

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const CATALOG_BASE_URL = 'https://developer.genesys.cloud/platform/operational-event-catalog/';
  const ORG_LIMITS_DOC_URL = 'https://developer.genesys.cloud/organization/organization/limits';

  const PRESET_PREFIXES = {
    ALL: [],
    ARCHITECT: ['ARCHITECT'],
    DATA_ACTIONS: ['DATA_ACTIONS', 'DATAACTION', 'INTEGRATIONS', 'INTEGRATION', 'ACTION'],
    LIMIT: ['LIMIT', 'LIMITS', 'RATE_LIMIT'],
    TELEPHONY: ['TELEPHONY', 'EDGE', 'TRUNK', 'SIP']
  };

  const opsState = {
    definitionsByClient: {}, // clientKey -> Map<id, def>
    entityCacheByClient: {}, // clientKey -> Map<entityId, { type, name }>
    events: [],
    filtered: [],
    sortedEvents: [],
    tablePage: 1,
    tablePageSize: 200,
    abortRequested: false,
    searchGen: 0,
    activeClientKey: '',
    activePreset: 'ALL',
    lastInterval: '',
    chartInstance: null,
    chartTheme: '',
    lastTrendData: null // { buckets, granularity, codeLabel, sourceLabel }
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
      '7d': 7 * 86400000,
      '14d': 14 * 86400000,
      '30d': 30 * 86400000
    };
    const span = mapMs[sel] || 24 * 3600000;
    return `${new Date(now - span).toISOString()}/${new Date(now).toISOString()}`;
  }

  function pickGranularity(interval) {
    const [s, e] = String(interval).split('/');
    const ms = new Date(e).getTime() - new Date(s).getTime();
    const days = ms / 86400000;
    if (days <= 3.1) return 'PT1H';
    if (days <= 7.5) return 'PT6H';
    return 'P1D';
  }

  function genesysOpsUrl(client) {
    if (!client || !client.region) return '#';
    return `https://apps.${client.region}/directory/#/admin/operations/events`;
  }

  function eventCatalogUrl(defId) {
    const id = String(defId || '').trim();
    if (!id || !id.includes('-')) return CATALOG_BASE_URL;
    const catSlug = id.split('-')[0].toLowerCase();
    return `${CATALOG_BASE_URL}${encodeURIComponent(catSlug)}/${encodeURIComponent(id.toLowerCase())}`;
  }

  async function ensureDefinitions(client) {
    if (opsState.definitionsByClient[client.key]) {
      populateCodeSelect(opsState.definitionsByClient[client.key]);
      return opsState.definitionsByClient[client.key];
    }
    const map = new Map();
    try {
      const res = await window.MultiClientApp.clientApiFetchWithRetry(client, '/api/v2/usage/events/definitions?pageSize=250');
      const list = res.entities || res.definitions || (Array.isArray(res) ? res : []);
      list.forEach((d) => {
        if (d.id) map.set(d.id, d);
      });
      opsState.definitionsByClient[client.key] = map;
    } catch {}
    populateCodeSelect(map);
    return map;
  }

  function populateCodeSelect(defsMap) {
    const sel = $('opsCodeSel');
    if (!sel) return;
    const prev = sel.value || 'ALL';
    sel.innerHTML = '<option value="ALL">ALL (tutti o preset attivo)</option>';
    Array.from(defsMap.values())
      .sort((a, b) => String(a.id).localeCompare(String(b.id)))
      .forEach((d) => {
        const opt = document.createElement('option');
        opt.value = d.id;
        opt.textContent = d.name ? `${d.id} — ${d.name}` : d.id;
        sel.appendChild(opt);
      });
    if (prev !== 'ALL' && !Array.from(sel.options).some((o) => o.value === prev)) {
      const customOpt = document.createElement('option');
      customOpt.value = prev;
      customOpt.textContent = prev;
      sel.appendChild(customOpt);
    }
    if (Array.from(sel.options).some((o) => o.value === prev)) sel.value = prev;
  }

  function matchesPreset(defId, category, preset) {
    if (!preset || preset === 'ALL') return true;
    const prefixes = PRESET_PREFIXES[preset] || [];
    const upperId = String(defId || '').toUpperCase();
    const upperCat = String(category || '').toUpperCase();
    return prefixes.some((p) => upperId.startsWith(p) || upperId.includes(p) || upperCat.includes(p));
  }

  function resolveServerEventDefinitionIds(defsMap) {
    const selectedCode = $('opsCodeSel').value;
    if (selectedCode && selectedCode !== 'ALL') {
      return [selectedCode];
    }
    if (opsState.activePreset !== 'ALL' && defsMap.size > 0) {
      const matched = [];
      defsMap.forEach((def, id) => {
        if (matchesPreset(id, def.category, opsState.activePreset)) matched.push(id);
      });
      if (matched.length > 0 && matched.length <= 50) return matched;
    }
    return null;
  }

  async function queryOperationalEvents(client, interval, maxPages = 30, eventDefinitionIds = null, entityUuid = '', onProgress = null, shouldStop = null) {
    const collected = [];
    let pageNumber = 1;
    let nextPath = '/api/v2/usage/events/query?pageSize=100';
    let cursor = null;
    let usingCursorMode = false;
    let hasMore = false;
    let filtersDropped = false;

    for (let page = 1; maxPages <= 0 || page <= maxPages; page++) {
      if (page > 1 && shouldStop && shouldStop()) {
        hasMore = true;
        break;
      }

      const body = {
        interval,
        pageSize: 100
      };
      if (!usingCursorMode && !nextPath.includes('cursor=') && !nextPath.includes('after=')) {
        body.pageNumber = pageNumber;
      }
      if (cursor && !nextPath.includes('cursor=')) {
        body.cursor = cursor;
      }
      if (eventDefinitionIds && eventDefinitionIds.length) {
        body.eventDefinitionIds = eventDefinitionIds;
      }
      if (entityUuid) {
        body.entityIds = [entityUuid];
      }

      let res;
      try {
        res = await window.MultiClientApp.clientApiFetchWithRetry(client, nextPath, {
          method: 'POST',
          body: JSON.stringify(body)
        });
      } catch (err) {
        if (err.status === 400 && (body.eventDefinitionIds || body.entityIds)) {
          if (body.eventDefinitionIds && body.entityIds) {
            delete body.eventDefinitionIds;
            try {
              res = await window.MultiClientApp.clientApiFetchWithRetry(client, nextPath, {
                method: 'POST',
                body: JSON.stringify(body)
              });
              filtersDropped = true;
            } catch (err2) {
              if (err2.status === 400) {
                delete body.entityIds;
                res = await window.MultiClientApp.clientApiFetchWithRetry(client, nextPath, {
                  method: 'POST',
                  body: JSON.stringify(body)
                });
                filtersDropped = true;
              } else {
                throw err2;
              }
            }
          } else {
            delete body.eventDefinitionIds;
            delete body.entityIds;
            res = await window.MultiClientApp.clientApiFetchWithRetry(client, nextPath, {
              method: 'POST',
              body: JSON.stringify(body)
            });
            filtersDropped = true;
          }
        } else {
          throw err;
        }
      }

      const list = res.entities || res.results || [];
      collected.push(...list);
      if (onProgress) onProgress(collected.length, page);

      if (!list.length) break;

      if (res.nextUri) {
        nextPath = res.nextUri;
        cursor = res.cursor || null;
        usingCursorMode = true;
      } else if (res.cursor) {
        cursor = res.cursor;
        nextPath = `/api/v2/usage/events/query?pageSize=100&cursor=${encodeURIComponent(cursor)}`;
        usingCursorMode = true;
      } else if (res.after) {
        nextPath = `/api/v2/usage/events/query?pageSize=100&after=${encodeURIComponent(res.after)}`;
        usingCursorMode = true;
      } else if (res.pageCount && pageNumber < res.pageCount) {
        pageNumber++;
        nextPath = `/api/v2/usage/events/query?pageSize=100&pageNumber=${pageNumber}`;
      } else {
        break;
      }

      if (maxPages > 0 && page === maxPages) {
        hasMore = true;
      }
    }

    collected.hasMore = hasMore;
    collected.filtersDropped = filtersDropped;
    return collected;
  }

  async function queryTrendBuckets(client, interval, eventDefinitionIds, entityUuid, granularity) {
    try {
      const predicates = [];
      if (eventDefinitionIds && eventDefinitionIds.length) {
        eventDefinitionIds.forEach((id) => predicates.push({
          type: 'dimension',
          dimension: 'eventDefinitionId',
          operator: 'matches',
          value: id
        }));
      }

      const body = { interval, granularity };
      if (predicates.length === 1) {
        body.filter = { type: 'and', predicates };
      } else if (predicates.length > 1) {
        body.filter = { type: 'or', predicates };
      }
      if (entityUuid && body.filter) {
        body.filter = {
          type: 'and',
          predicates: [
            body.filter,
            { type: 'dimension', dimension: 'entityId', operator: 'matches', value: entityUuid }
          ]
        };
      } else if (entityUuid) {
        body.filter = {
          type: 'and',
          predicates: [{ type: 'dimension', dimension: 'entityId', operator: 'matches', value: entityUuid }]
        };
      }

      const agg = await window.MultiClientApp.clientApiFetchFor(client, '/api/v2/usage/events/aggregates/query', {
        method: 'POST',
        body: JSON.stringify(body)
      });

      const merged = new Map();
      (agg.results || []).forEach((grp) => {
        (grp.data || []).forEach((d) => {
          let cnt = 0;
          (d.metrics || []).forEach((m) => {
            cnt += Number(m.stats && m.stats.count != null ? m.stats.count : 0);
          });
          if (d.interval) {
            merged.set(d.interval, (merged.get(d.interval) || 0) + cnt);
          }
        });
      });

      if (!merged.size) return null;
      return Array.from(merged.entries())
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([iv, count]) => ({
          iso: iv.split('/')[0],
          label: formatBucketLabel(iv.split('/')[0], granularity),
          count
        }));
    } catch {
      return null;
    }
  }

  function formatBucketLabel(iso, granularity) {
    const d = new Date(iso);
    if (isNaN(d)) return iso;
    if (granularity === 'P1D') {
      return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}`;
    }
    return `${pad(d.getDate())}/${pad(d.getMonth() + 1)} ${pad(d.getHours())}:00`;
  }

  function buildClientTrendBuckets(eventsMeta, granularity) {
    if (!eventsMeta.length) return [];
    const byBucket = new Map();
    eventsMeta.forEach((m) => {
      if (!m.timestamp) return;
      const d = new Date(m.timestamp);
      if (isNaN(d)) return;
      let key;
      if (granularity === 'P1D') {
        key = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T00:00:00`;
      } else if (granularity === 'PT6H') {
        const h6 = Math.floor(d.getHours() / 6) * 6;
        key = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(h6)}:00:00`;
      } else {
        key = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:00:00`;
      }
      byBucket.set(key, (byBucket.get(key) || 0) + 1);
    });
    return Array.from(byBucket.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([k, count]) => ({ iso: k, label: formatBucketLabel(k, granularity), count }));
  }

  function isDarkTheme() {
    return document.documentElement.getAttribute('data-theme') === 'dark';
  }

  function renderTrendChart(buckets, granularity, codeLabel, sourceLabel) {
    const box = $('opsTimelineBox');
    const container = $('opsTrendChart');

    if (!buckets || !buckets.length || !window.echarts) {
      if (opsState.chartInstance) {
        opsState.chartInstance.dispose();
        opsState.chartInstance = null;
      }
      box.classList.add('hidden');
      return;
    }

    opsState.lastTrendData = { buckets, granularity, codeLabel, sourceLabel };

    const total = buckets.reduce((acc, b) => acc + b.count, 0);
    const pill = $('opsTrendCodePill');
    if (codeLabel && codeLabel !== 'ALL') {
      pill.textContent = codeLabel;
      pill.classList.remove('hidden');
    } else {
      pill.classList.add('hidden');
    }
    const granLabel = granularity === 'P1D' ? 'Giornaliera' : (granularity === 'PT6H' ? '6 ore' : 'Oraria');
    $('opsTimelineMeta').textContent = `${granLabel} (${granularity}) · ${total} eventi · ${sourceLabel}`;

    box.classList.remove('hidden');

    const dark = isDarkTheme();
    const themeName = dark ? 'dark' : 'light';
    if (!opsState.chartInstance || opsState.chartTheme !== themeName) {
      if (opsState.chartInstance) opsState.chartInstance.dispose();
      opsState.chartInstance = window.echarts.init(container, dark ? 'dark' : null, { renderer: 'canvas' });
      opsState.chartTheme = themeName;
    }

    const chartType = $('opsChartTypeSel') ? $('opsChartTypeSel').value : 'line';
    const seriesName = codeLabel && codeLabel !== 'ALL' ? codeLabel : 'Eventi Operativi';

    const option = {
      backgroundColor: 'transparent',
      tooltip: {
        trigger: 'axis',
        axisPointer: { type: chartType === 'bar' ? 'shadow' : 'line' }
      },
      toolbox: {
        right: 8,
        top: 0,
        feature: {
          saveAsImage: { title: 'Salva PNG' }
        }
      },
      grid: {
        left: 44,
        right: 20,
        top: 32,
        bottom: 34,
        containLabel: false
      },
      xAxis: {
        type: 'category',
        data: buckets.map((b) => b.label),
        boundaryGap: chartType === 'bar',
        axisLabel: { fontSize: 11 }
      },
      yAxis: {
        type: 'value',
        minInterval: 1,
        axisLabel: { fontSize: 11 }
      },
      series: [{
        name: seriesName,
        type: chartType,
        data: buckets.map((b) => b.count),
        smooth: chartType === 'line' ? 0.25 : false,
        symbolSize: 6,
        itemStyle: {
          color: '#2563eb',
          borderRadius: chartType === 'bar' ? [4, 4, 0, 0] : 0
        },
        lineStyle: { width: 2.5, color: '#2563eb' },
        areaStyle: chartType === 'line' ? {
          color: new window.echarts.graphic.LinearGradient(0, 0, 0, 1, [
            { offset: 0, color: 'rgba(37, 99, 235, 0.32)' },
            { offset: 1, color: 'rgba(37, 99, 235, 0.02)' }
          ])
        } : undefined
      }]
    };

    opsState.chartInstance.setOption(option, true);
    opsState.chartInstance.resize();
  }

  function extractEventMeta(ev, defsMap) {
    const defId = (ev.eventDefinition && ev.eventDefinition.id) || ev.eventDefinitionId || ev.definitionId || ev.code || '';
    const def = defsMap.get(defId) || {};
    const category = def.category || (defId.includes('-') ? defId.split('-')[0] : 'Other');
    const title = def.name || def.title || defId || 'Evento';
    const description = def.description || '';
    const severity = def.severity || ev.severity || '';
    const convId = ev.conversationId || ev.conversation?.id || (ev.entityType === 'Conversation' ? ev.entityId : '') || '';
    const entityId = ev.entityId || ev.entity?.id || '';
    const parentEntityId = ev.parentEntityId || ev.parentEntity?.id || '';
    const entityVersion = ev.entityVersion || '';
    const entityName = ev.entityName || ev.entity?.name || '';
    const timestamp = ev.timestamp || ev.eventDate || ev.dateCreated || '';
    const messageParts = [];
    if (ev.errorCode) messageParts.push(ev.errorCode);
    if (ev.currentValue !== undefined && ev.currentValue !== null && ev.currentValue !== '') {
      messageParts.push(`valore: ${ev.currentValue}`);
    }
    const baseMsg = ev.errorMessage || ev.message || ev.detail || '';
    if (baseMsg) messageParts.push(baseMsg);
    const message = messageParts.join(' · ');

    return {
      defId,
      category,
      title,
      description,
      severity,
      convId: UUID_RE.test(convId) ? convId : '',
      entityId: UUID_RE.test(entityId) ? entityId : '',
      parentEntityId: UUID_RE.test(parentEntityId) ? parentEntityId : '',
      entityVersion,
      entityName,
      currentValue: ev.currentValue != null ? String(ev.currentValue) : '',
      errorCode: ev.errorCode || '',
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

    sel.innerHTML = '<option value="ALL">Tutte</option>';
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
    const codeFilter = $('opsCodeSel').value;
    const entityTerm = $('opsEntityInput').value.trim().toLowerCase();
    const term = $('opsFilterInput').value.trim().toLowerCase();

    const filtered = opsState.events.filter((m) => {
      if (!matchesPreset(m.defId, m.category, opsState.activePreset)) return false;
      if (codeFilter !== 'ALL' && m.defId !== codeFilter) return false;
      if (cat !== 'ALL' && m.category !== cat) return false;
      if (entityTerm) {
        const entHay = `${m.entityId} ${m.entityName}`.toLowerCase();
        if (!entHay.includes(entityTerm)) return false;
      }
      if (term) {
        if (!m._searchHaystack) {
          m._searchHaystack = [
            m.defId, m.category, m.title, m.entityId, m.entityName, m.convId, m.message,
            JSON.stringify(m.raw)
          ].join(' ').toLowerCase();
        }
        if (!m._searchHaystack.includes(term)) return false;
      }
      return true;
    });

    opsState.filtered = filtered;
    renderKpis(filtered);

    if (opsState.lastInterval) {
      const hasClientNarrowing =
        cat !== 'ALL' ||
        entityTerm !== '' ||
        term !== '' ||
        opsState.activePreset !== 'ALL' ||
        codeFilter !== 'ALL';

      const granularity = pickGranularity(opsState.lastInterval);
      if (hasClientNarrowing || !opsState.lastAggBuckets) {
        const codeLabel = codeFilter !== 'ALL' ? codeFilter : (opsState.activePreset !== 'ALL' ? opsState.activePreset : 'ALL');
        renderTrendChart(
          buildClientTrendBuckets(filtered, granularity),
          granularity,
          codeLabel,
          hasClientNarrowing ? 'filtrato' : 'da eventi caricati'
        );
      } else {
        renderTrendChart(opsState.lastAggBuckets, granularity, 'ALL', 'Aggregates API');
      }
    }

    if ($('opsGroupedToggle').checked) {
      $('opsTableWrap').classList.add('hidden');
      renderGroupedTable(filtered);
    } else {
      $('opsGroupedWrap').classList.add('hidden');
      renderTable(filtered);
    }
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

  async function focusOnEventCode(defId) {
    if (!defId) return;
    const sel = $('opsCodeSel');
    if (!Array.from(sel.options).some((o) => o.value === defId)) {
      const opt = document.createElement('option');
      opt.value = defId;
      opt.textContent = defId;
      sel.appendChild(opt);
    }
    sel.value = defId;
    await refreshTrendForSelection();
    applyFiltersAndRender();
  }

  async function refreshTrendForSelection() {
    const client = window.MultiClientApp.getActiveClient();
    if (!client || !opsState.lastInterval) return;

    const defsMap = opsState.definitionsByClient[client.key] || new Map();
    const serverIds = resolveServerEventDefinitionIds(defsMap);
    const entityRaw = $('opsEntityInput').value.trim();
    const entityUuid = UUID_RE.test(entityRaw) ? entityRaw : '';
    const granularity = pickGranularity(opsState.lastInterval);

    const aggBuckets = await queryTrendBuckets(client, opsState.lastInterval, serverIds, entityUuid, granularity);
    opsState.lastAggBuckets = (aggBuckets && aggBuckets.length) ? aggBuckets : null;
  }

  async function resolveEntityInfo(client, entityId, hint = '') {
    if (!client || !UUID_RE.test(entityId)) return null;
    if (!opsState.entityCacheByClient[client.key]) {
      opsState.entityCacheByClient[client.key] = new Map();
    }
    const cache = opsState.entityCacheByClient[client.key];
    if (cache.has(entityId)) return cache.get(entityId);

    const idEnc = encodeURIComponent(entityId);
    const probes = {
      OAuthClient: () => window.MultiClientApp.clientApiFetchFor(client, `/api/v2/oauth/clients/${idEnc}`).then((d) => ({ type: 'OAuthClient', name: d.name, raw: d })),
      User: () => window.MultiClientApp.clientApiFetchFor(client, `/api/v2/users/${idEnc}?state=any`).then((d) => ({ type: 'User', name: d.name || d.email || d.username, raw: d })),
      Integration: () => window.MultiClientApp.clientApiFetchFor(client, `/api/v2/integrations/${idEnc}`).then((d) => ({ type: 'Integration', name: d.name, raw: d })),
      DataAction: () => window.MultiClientApp.clientApiFetchFor(client, `/api/v2/integrations/actions/${idEnc}`).then((d) => ({ type: 'DataAction', name: d.name, raw: d })),
      FlowInstance: async () => {
        let d = await window.MultiClientApp.clientApiFetchFor(client, `/api/v2/flows/instances/${idEnc}`);
        if (d && d.jobState && (d.selfUri || d.id)) {
          const jobPath = d.selfUri || `/api/v2/flows/instances/jobs/${encodeURIComponent(d.id)}`;
          let tries = 0;
          while ((d.jobState === 'Running' || d.jobState === 'Pending' || d.jobState === 'Queued') && tries < 15) {
            await new Promise((r) => setTimeout(r, 800));
            d = await window.MultiClientApp.clientApiFetchFor(client, jobPath);
            tries++;
          }
          if (Array.isArray(d.entities) && d.entities.length) d = d.entities[0];
          else if (d.flowInstance) d = d.flowInstance;
        }
        if (d && (d.failed === true || String(d.statusCode) === '404') && !d.downloadUri) {
          const err = new Error('FlowInstance not found or expired (404)');
          err.status = 404;
          throw err;
        }
        if (d && d.downloadUri) {
          const dlUri = d.downloadUri;
          try {
            const dlRes = await fetch(dlUri);
            if (dlRes.ok) {
              const rendered = await dlRes.json();
              const flowData = rendered.flow || rendered;
              d = Object.assign({}, flowData, { _rendered: rendered, downloadUri: dlUri, _jobId: d.id });
            }
          } catch {}
        }
        return {
          type: 'FlowInstance',
          name: (d.flow && d.flow.name) ? `${d.flow.name} (Instance)` : (d.name || d.flowName || d.id || entityId),
          raw: d
        };
      },
      Flow: () => window.MultiClientApp.clientApiFetchFor(client, `/api/v2/flows/${idEnc}`).then((d) => ({ type: 'Flow', name: d.name, raw: d })),
      Datatable: () => window.MultiClientApp.clientApiFetchFor(client, `/api/v2/flows/datatables/${idEnc}`).then((d) => ({ type: 'Datatable', name: d.name, raw: d })),
      Schedule: () => window.MultiClientApp.clientApiFetchFor(client, `/api/v2/architect/schedules/${idEnc}`).then((d) => ({ type: 'Schedule', name: d.name, raw: d })),
      ScheduleGroup: () => window.MultiClientApp.clientApiFetchFor(client, `/api/v2/architect/schedulegroups/${idEnc}`).then((d) => ({ type: 'ScheduleGroup', name: d.name, raw: d })),
      Prompt: () => window.MultiClientApp.clientApiFetchFor(client, `/api/v2/architect/prompts/${idEnc}`).then((d) => ({ type: 'Prompt', name: d.name, raw: d })),
      Queue: () => window.MultiClientApp.clientApiFetchFor(client, `/api/v2/routing/queues/${idEnc}`).then((d) => ({ type: 'Queue', name: d.name, raw: d })),
      Trigger: () => window.MultiClientApp.clientApiFetchFor(client, `/api/v2/processautomation/triggers/${idEnc}`).then((d) => ({ type: 'Trigger', name: d.name, raw: d })),
      Conversation: async () => {
        try {
          const d = await window.MultiClientApp.clientApiFetchFor(client, `/api/v2/conversations/${idEnc}`);
          return { type: 'Conversation', name: d.id || entityId, raw: d };
        } catch (err) {
          if (err && err.status === 404) {
            const ad = await window.MultiClientApp.clientApiFetchFor(client, `/api/v2/analytics/conversations/${idEnc}/details`);
            return { type: 'Conversation', name: ad.conversationId || entityId, raw: ad };
          }
          throw err;
        }
      }
    };

    const h = String(hint || '').toUpperCase();
    let order = ['OAuthClient', 'User', 'Integration', 'DataAction', 'Flow', 'Datatable', 'Queue', 'Trigger'];
    if (h.includes('TRIGGER') || h.includes('ORCHESTRATION')) order = ['Trigger', 'Conversation', 'Flow', 'OAuthClient', 'User'];
    else if (h.includes('ARCHITECT')) order = ['FlowInstance', 'Flow', 'Datatable', 'Schedule', 'ScheduleGroup', 'Prompt', 'DataAction', 'Integration', 'Queue', 'Conversation'];
    else if (h.includes('INTEGRATION') || h.includes('DATA_ACTION')) order = ['Integration', 'DataAction', 'OAuthClient'];
    else if (h.includes('LIMIT') || h.includes('PLATFORM.API') || h.includes('ORG.APP')) order = ['OAuthClient', 'User', 'Trigger', 'Integration', 'DataAction', 'Conversation'];
    else if (h.includes('TELEPHONY')) order = ['Queue', 'User', 'Flow', 'Conversation'];

    let found = null;
    const forbiddenKinds = [];
    let hadTransientError = false;
    for (const kind of order) {
      try {
        const res = await probes[kind]();
        if (res && res.name) {
          found = res;
          break;
        }
      } catch (err) {
        if (err && err.status === 403) forbiddenKinds.push(kind);
        else if (!err || err.status !== 404) hadTransientError = true;
      }
    }

    if (!found && forbiddenKinds.length) {
      found = { type: '403', name: `Permesso mancante (${forbiddenKinds.join(', ')})` };
    }

    if (found || !hadTransientError) {
      cache.set(entityId, found);
    }
    return found;
  }

  function applyCachedEntityNames(client, eventsMeta) {
    const cache = client && opsState.entityCacheByClient[client.key];
    eventsMeta.forEach((m) => {
      if (!m.entityId || m.resolvedEntity) return;
      if (m.convId && m.entityId.toLowerCase() === m.convId.toLowerCase()) {
        if (!m.entityName) m.entityName = 'Conversation';
        m.resolvedEntity = true;
        return;
      }
      if (cache && cache.has(m.entityId)) {
        const info = cache.get(m.entityId);
        if (info && info.name) {
          const label = `[${info.type}] ${info.name}`;
          m.entityName = m.entityName && !m.entityName.includes(info.name)
            ? `${m.entityName} · ${label}`
            : label;
          m.resolvedEntity = true;
        }
      }
    });
  }

  async function openEntityCardModal(client, entityId, info) {
    if (!info || !info.raw) return;
    const d = info.raw;
    const typeLabel = info.type === 'OAuthClient' ? 'OAuth Client' : info.type;

    $('detailModalTitle').textContent = `Scheda ${typeLabel} · ${info.name || entityId}`;
    $('detailModalBody').innerHTML = '<div class="helper-text">Caricamento dettagli aggiuntivi...</div>';
    $('detailModal').classList.remove('hidden');

    // Risolvi eventuali createdBy / modifiedBy e ruoli associati
    const userIds = [
      d.createdBy && (typeof d.createdBy === 'string' ? d.createdBy : d.createdBy.id),
      d.modifiedBy && (typeof d.modifiedBy === 'string' ? d.modifiedBy : d.modifiedBy.id)
    ].filter((u) => UUID_RE.test(u || ''));

    const userMap = userIds.length ? await window.MultiClientApp.resolveUserNames(client, userIds) : {};

    const fmtUserRef = (uField) => {
      if (!uField) return '—';
      const uid = typeof uField === 'string' ? uField : uField.id;
      const u = uid && userMap[uid];
      if (u && u.name) {
        return `${u.name} (${u.email ? `${u.email}, ` : ''}ID ${uid})`;
      }
      return uid || '—';
    };

    const fmtValidity = (sec) => {
      if (sec == null) return '—';
      const hrs = Math.round((Number(sec) / 3600) * 10) / 10;
      return `${sec} secondi (${hrs} ore)`;
    };

    let rolesHtml = '';
    if (info.type === 'OAuthClient' && Array.isArray(d.roleDivisions) && d.roleDivisions.length) {
      const roleDetails = await Promise.all(d.roleDivisions.map(async (rd) => {
        let rName = rd.roleId;
        let rDesc = '';
        try {
          const rObj = await window.MultiClientApp.clientApiFetchFor(client, `/api/v2/authorization/roles/${encodeURIComponent(rd.roleId)}`);
          if (rObj && rObj.name) rName = rObj.name;
          if (rObj && rObj.description) rDesc = rObj.description;
        } catch {}
        const divLabel = rd.divisionId === '*' ? 'tutte le divisioni (*)' : rd.divisionId;
        return `<div><strong>${escapeHtml(rName)}</strong> (<span class="mono">${escapeHtml(rd.roleId)}</span>)${rDesc ? ` — "${escapeHtml(rDesc)}"` : ''}, su ${escapeHtml(divLabel)}</div>`;
      }));
      rolesHtml = `<div class="detail-kv" style="grid-column: 1 / -1;"><span>Ruoli associati</span><div>${roleDetails.join('')}</div></div>`;
    }

    const kvItems = [
      ['Tipo', typeLabel],
      ['Nome', d.name || info.name || '—'],
      ['ID', d.id || entityId, true],
      ['Descrizione', d.description || '—'],
      ['Stato', d.state || d.intendedState || (d.deleted ? 'deleted' : '—')]
    ];

    if (info.type === 'OAuthClient') {
      kvItems.push(['Grant Type', d.authorizedGrantType || '—']);
      kvItems.push(['Validità Token', fmtValidity(d.accessTokenValiditySeconds)]);
    } else if (info.type === 'FlowInstance') {
      const flowObj = d.flow || {};
      const divObj = flowObj.division || d.division || {};
      const flowName = flowObj.name || d.name || d.flowName || '';
      const flowId = flowObj.id || d.flowId || d.id || '';
      let divLabel = divObj.name || d.divisionName || '';
      if (!divLabel && divObj.id) {
        try {
          const divRes = await window.MultiClientApp.clientApiFetchFor(client, `/api/v2/authorization/divisions/${encodeURIComponent(divObj.id)}`);
          if (divRes && divRes.name) divLabel = `${divRes.name} (${divObj.id})`;
        } catch {}
        if (!divLabel && flowId) {
          try {
            const flRes = await window.MultiClientApp.clientApiFetchFor(client, `/api/v2/flows/${encodeURIComponent(flowId)}`);
            if (flRes && flRes.division && flRes.division.name) divLabel = `${flRes.division.name} (${divObj.id})`;
          } catch {}
        }
        if (!divLabel) divLabel = divObj.id;
      }

      const execArr = Array.isArray(d.execution) ? d.execution : [];
      const endedEv = execArr.find((x) => x && x.endedFlow);
      const exitReason = (endedEv && endedEv.endedFlow && endedEv.endedFlow.flowExitReason) || d.exitReason || d.flowExitReason || '';
      const startDt = d.startDateTime || (execArr[0] && (execArr[0].dateTime || execArr[0].startDateTime)) || '';
      const endDt = d.endDateTime || (endedEv && (endedEv.dateTime || endedEv.endDateTime)) || '';

      kvItems.push(['Flow', flowName ? `${flowName}${flowId ? ` (${flowId})` : ''}` : (flowId || '—')]);
      kvItems.push(['Divisione', divLabel || '—']);
      if (d.flowType || d.type || d.flowVersion || d.version) {
        kvItems.push(['Tipo / Versione', `${d.flowType || d.type || '—'} · v${d.flowVersion || d.version || '—'}`]);
      }
      const convId = (d.conversation && d.conversation.id) || d.conversationId || '';
      if (convId) kvItems.push(['Conversation ID', convId, true]);
      if (startDt) kvItems.push(['Inizio Esecuzione', fmtDate(startDt)]);
      if (endDt) kvItems.push(['Fine Esecuzione', fmtDate(endDt)]);
      if (exitReason) kvItems.push(['Exit Reason', exitReason]);
    } else if (info.type === 'Trigger') {
      kvItems.push(['Topic', d.topicName || '—']);
      kvItems.push(['Abilitato', d.enabled !== undefined ? String(d.enabled) : '—']);
      if (d.target) {
        kvItems.push(['Target', `${d.target.type || '—'} (${d.target.id || '—'})`]);
      }
      if (d.delayBySeconds != null) kvItems.push(['Delay (s)', String(d.delayBySeconds)]);
    } else {
      if (d.division) kvItems.push(['Division', d.division.name || d.division.id || '—']);
      if (d.type) kvItems.push(['Sottotipo', d.type]);
      if (d.email) kvItems.push(['Email', d.email]);
      if (d.category) kvItems.push(['Categoria', d.category]);
    }

    if (d.dateCreated || d.createdDate) {
      kvItems.push(['Creato il', `${fmtDate(d.dateCreated || d.createdDate)}${d.createdBy ? ` da ${fmtUserRef(d.createdBy)}` : ''}`]);
    }
    if (d.dateModified || d.modifiedDate) {
      kvItems.push(['Ultima modifica', `${fmtDate(d.dateModified || d.modifiedDate)}${d.modifiedBy ? ` da ${fmtUserRef(d.modifiedBy)}` : ''}`]);
    }

    const gridHtml = kvItems.map(([k, v, isMono]) => `
      <div class="detail-kv">
        <span>${escapeHtml(k)}</span>
        <div class="${isMono ? 'mono' : ''}">${escapeHtml(v)}</div>
      </div>
    `).join('');

    const extraActions = [];
    if (info.type === 'FlowInstance') {
      const convId = (d.conversation && d.conversation.id) || d.conversationId || '';
      const flowId = (d.flow && d.flow.id) || d.flowId || '';
      if (Array.isArray(d.execution) && d.execution.length) {
        extraActions.push(`<button type="button" class="gc-btn gc-btn-primary btn-sm" id="entAnalyzeArchBtn">Analizza Errore Architect</button>`);
      }
      if (convId) {
        extraActions.push(`<button type="button" class="gc-btn gc-btn-secondary btn-sm" id="entOpenPdBtn">Apri in Analisi Interazione</button>`);
      }
      if (flowId) {
        extraActions.push(`<button type="button" class="gc-btn gc-btn-secondary btn-sm" id="entOpenAuditBtn">Vedi Audit del Flow</button>`);
      }
      if (d.invokingContext && d.invokingContext.flow && d.invokingContext.flow.flowExecutionId) {
        extraActions.push(`<button type="button" class="gc-btn gc-btn-secondary btn-sm" id="entOpenCallerBtn">Ispeziona Flow Chiamante</button>`);
      }
      if (d.downloadUri && /^https:\/\//i.test(String(d.downloadUri))) {
        extraActions.push(`<a class="gc-btn gc-btn-secondary btn-sm" href="${escapeHtml(d.downloadUri)}" target="_blank" rel="noopener noreferrer">Scarica Execution Data JSON ↗</a>`);
      }
    }

    $('detailModalBody').innerHTML = `
      <div class="detail-kv-grid">
        ${gridHtml}
        ${rolesHtml}
      </div>
      ${extraActions.length ? `<div style="display:flex; gap:8px; flex-wrap:wrap; margin-bottom:14px;">${extraActions.join('')}</div>` : ''}
      <div id="entArchAnalysisBox" class="hidden" style="margin-bottom:14px;"></div>
      <details class="pd-raw">
        <summary>Payload JSON completo (${escapeHtml(typeLabel)})</summary>
        <pre class="json-pre">${escapeHtml(JSON.stringify(d, null, 2))}</pre>
      </details>
    `;

    if ($('entAnalyzeArchBtn')) {
      $('entAnalyzeArchBtn').addEventListener('click', () => runArchitectDeepAnalysis(client, d, $('entArchAnalysisBox'), $('entAnalyzeArchBtn')));
    }
    if ($('entOpenCallerBtn') && d.invokingContext?.flow?.flowExecutionId) {
      const callerId = d.invokingContext.flow.flowExecutionId;
      $('entOpenCallerBtn').addEventListener('click', async () => {
        const callerBtn = $('entOpenCallerBtn');
        callerBtn.disabled = true;
        callerBtn.textContent = 'Caricamento...';
        try {
          const callerInfo = await resolveEntityInfo(client, callerId, 'ARCHITECT');
          if (callerInfo && callerInfo.raw) {
            await openEntityCardModal(client, callerId, callerInfo);
          } else {
            callerBtn.textContent = 'Non disponibile';
          }
        } catch {
          callerBtn.textContent = 'Errore caricamento';
          callerBtn.disabled = false;
        }
      });
    }

    if ($('entOpenPdBtn')) {
      const cid = (d.conversation && d.conversation.id) || d.conversationId || '';
      if (cid) {
        $('entOpenPdBtn').addEventListener('click', () => {
          $('detailModal').classList.add('hidden');
          window.dispatchEvent(new CustomEvent('mc:open-participant', { detail: { conversationId: cid } }));
        });
      }
    }
    if ($('entOpenAuditBtn')) {
      const fid = (d.flow && d.flow.id) || d.flowId || '';
      if (fid) {
        $('entOpenAuditBtn').addEventListener('click', () => {
          $('detailModal').classList.add('hidden');
          window.dispatchEvent(new CustomEvent('mc:open-audit', { detail: { guid: fid } }));
        });
      }
    }
  }

  function findEventErrorsInExecution(execArr, commonModuleCtx = null) {
    const hits = [];
    if (!Array.isArray(execArr)) return hits;

    for (let i = 0; i < execArr.length; i++) {
      const item = execArr[i];
      if (!item || typeof item !== 'object') continue;

      if (item.eventError) {
        const errObj = item.eventError;
        const execId = errObj.context && errObj.context.executionId;
        let prevAction = null;
        for (let j = i - 1; j >= 0; j--) {
          const cand = execArr[j];
          if (!cand || typeof cand !== 'object') continue;
          const actKey = Object.keys(cand).find((k) => k.startsWith('action'));
          if (actKey && cand[actKey]) {
            const act = cand[actKey];
            if (!execId || !act.executionId || act.executionId === execId) {
              prevAction = { kind: actKey, data: act };
              break;
            }
          }
        }
        hits.push({
          eventError: errObj,
          dateTime: item.dateTime || errObj.dateTime || '',
          prevAction,
          commonModule: commonModuleCtx,
          trail: execArr.slice(Math.max(0, i - 6), i + 1)
        });
      }

      for (const k of Object.keys(item)) {
        if (k === 'eventError' || k === 'dateTime') continue;
        const val = item[k];
        if (!val || typeof val !== 'object') continue;
        if (Array.isArray(val.execution)) {
          const nextCm = k === 'actionCallCommonModule'
            ? ((val.inputData && val.inputData.commonModule) || commonModuleCtx)
            : commonModuleCtx;
          hits.push(...findEventErrorsInExecution(val.execution, nextCm));
        }
      }
    }
    return hits;
  }

  function findActionInFlowConfig(node, actionId, trackingId, containerCtx = null) {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) {
      for (const el of node) {
        const res = findActionInFlowConfig(el, actionId, trackingId, containerCtx);
        if (res) return res;
      }
      return null;
    }

    let nextContainer = containerCtx;
    const t = String(node.__type || node.type || '');
    if (node.name && (/Task|Menu|State|Flow/i.test(t) || Array.isArray(node.actionList) || Array.isArray(node.flowSequenceItemList))) {
      nextContainer = {
        name: node.name,
        type: t || 'Container',
        id: node.id || ''
      };
    }

    if ((actionId && node.id === actionId) || (trackingId && node.trackingId === trackingId)) {
      return { action: node, container: containerCtx };
    }

    for (const k of Object.keys(node)) {
      const res = findActionInFlowConfig(node[k], actionId, trackingId, nextContainer);
      if (res) return res;
    }
    return null;
  }

  function extractExpressionsFromAction(actionNode) {
    const results = [];
    const seen = new Set();
    const SKIP_KEYS = new Set(['actionList', 'flowSequenceItemList', 'actions', 'defaultActionList', 'config', 'metaData', 'uiMetaData']);

    function walk(node, path, varHint) {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        node.forEach((el, idx) => walk(el, `${path}[${idx}]`, varHint));
        return;
      }

      let rawVar = node.variableName || '';
      if (!rawVar && node.variable) {
        if (typeof node.variable === 'string') rawVar = node.variable;
        else if (typeof node.variable === 'object') rawVar = node.variable.text || (node.variable.config && node.variable.config.ref && node.variable.config.ref.text) || '';
      }
      const nextVarHint = rawVar || (typeof node.name === 'string' && path !== 'root' ? node.name : varHint);
      const exprText = (typeof node.text === 'string' && node.text.trim())
        || (typeof node.exp === 'string' && node.exp.trim())
        || '';

      const isConfigExpr = Boolean(node.config && typeof node.config === 'object');
      if (exprText && (node.__type === 'Expression' || 'exp' in node || isConfigExpr || path.endsWith('expression') || path.endsWith('value'))) {
        const key = `${nextVarHint || ''}::${exprText}`;
        if (!seen.has(key)) {
          seen.add(key);
          results.push({
            path,
            variable: nextVarHint || '',
            text: exprText
          });
        }
      }

      for (const k of Object.keys(node)) {
        if (SKIP_KEYS.has(k)) continue;
        if (k === 'variable' && node.expression) continue;
        walk(node[k], `${path}.${k}`, nextVarHint);
      }
    }

    walk(actionNode, 'root', '');
    return results;
  }

  function collectFlowVariablesMap(flowConfig) {
    const map = new Map();
    function walk(node) {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        node.forEach(walk);
        return;
      }
      if (Array.isArray(node.variables)) {
        node.variables.forEach((v) => {
          if (v && typeof v === 'object' && v.name && ('initialValue' in v || /Variable/i.test(String(v.__type || '')))) {
            map.set(v.name, v);
          }
        });
      }
      for (const k of Object.keys(node)) {
        if (k === 'variables') continue;
        walk(node[k]);
      }
    }
    walk(flowConfig);
    return map;
  }

  function formatInitialValue(initVal) {
    if (initVal == null) return { label: 'NOT_SET', isNotSet: true };
    if (typeof initVal !== 'object') return { label: String(initVal), isNotSet: false };
    if (initVal.isNotSet === true) return { label: 'NOT_SET', isNotSet: true };
    const raw = initVal.text ?? initVal.exp ?? initVal.lit ?? initVal.value;
    if (raw === undefined || raw === null || raw === '') return { label: 'NOT_SET', isNotSet: true };
    return { label: String(raw), isNotSet: false };
  }

  function extractReferencedVariables(expressions, flowConfig) {
    if (!flowConfig || !expressions.length) return [];
    const varMap = collectFlowVariablesMap(flowConfig);
    const names = new Set();
    const RE = /\b(?:Flow|Task|State)\.[A-Za-z0-9_]+\b/g;
    expressions.forEach((ex) => {
      if (ex.variable && /^(?:Flow|Task|State)\./.test(ex.variable)) names.add(ex.variable);
      const matches = ex.text.match(RE);
      if (matches) matches.forEach((m) => names.add(m));
    });

    return Array.from(names).map((name) => {
      const def = varMap.get(name);
      if (!def) return { name, type: '', initial: '—', isNotSet: false, found: false };
      const init = formatInitialValue(def.initialValue);
      return {
        name,
        id: def.id || '',
        type: def.__type || def.type || '',
        initial: init.label,
        isNotSet: init.isNotSet,
        found: true
      };
    });
  }

  function buildArchitectErrorDiagnosis(ctx, expressions, varInfos) {
    const reason = String((ctx && ctx.reason) || '');
    const param = ctx && ctx.parameter ? ` sul parametro <code>${escapeHtml(ctx.parameter)}</code>` : '';

    if (/NotSet/i.test(reason)) {
      const notSetVars = varInfos.filter((v) => v.isNotSet);
      const varListHtml = notSetVars.length
        ? ` Variabili con valore iniziale <code>NOT_SET</code>: ${notSetVars.map((v) => `<code>${escapeHtml(v.name)}</code>`).join(', ')}.`
        : '';
      const sampleVar = (notSetVars[0] && notSetVars[0].name) || (varInfos[0] && varInfos[0].name) || 'Flow.MiaVariabile';
      return `<div class="alert alert-warning" style="margin-bottom:8px;"><span><strong>Diagnosi:</strong> l'espressione ha ricevuto un valore <code>NOT_SET</code>${param}.${varListHtml} <strong>Correzione suggerita:</strong> imposta un valore iniziale (es. <code>0</code> o default) oppure proteggi l'espressione con <code>If(IsNotSetOrEmpty(${escapeHtml(sampleVar)}), ..., ...)</code>.</span></div>`;
    }
    if (/Value\.NotAllowed$/i.test(reason)) {
      if (ctx && ctx.parameter === 'index') {
        return `<div class="alert alert-warning" style="margin-bottom:8px;"><span><strong>Diagnosi:</strong> indice non valido o fuori dai limiti in <code>GetAt(...)</code> (<code>param: index</code>). Verifica che l'indice sia <code>&gt;= 0</code> e minore di <code>Count(collezione)</code> prima di accedere all'elemento.</span></div>`;
      }
      if (ctx && ctx.parameter === 'jsonArray') {
        return `<div class="alert alert-warning" style="margin-bottom:8px;"><span><strong>Diagnosi:</strong> valore non valido per <code>ToJsonCollection(...)</code> (<code>param: jsonArray</code>). La proprietà JSON è assente, <code>null</code> o non è un array JSON: proteggi con <code>IsJsonArray(...)</code> o <code>IsNotSetOrEmpty(...)</code>.</span></div>`;
      }
      return `<div class="alert alert-warning" style="margin-bottom:8px;"><span><strong>Diagnosi:</strong> valore non ammesso dall'espressione${param}. Controlla tipo, formato o valore nullo degli operandi.</span></div>`;
    }
    if (/LimitExceeded\.ExecutionTime/i.test(reason)) {
      return `<div class="alert alert-warning" style="margin-bottom:8px;"><span><strong>Diagnosi:</strong> superato il tempo massimo di esecuzione del Flow/Workflow (es. loop con <code>Wait</code> o <code>trimDurationNearMaxRunningTime=false</code>). Riduci il numero di iterazioni o abilita il trim / usa un trigger schedulato esterno.</span></div>`;
    }
    if (/LimitExceeded\.Value\.Max/i.test(reason)) {
      return `<div class="alert alert-warning" style="margin-bottom:8px;"><span><strong>Diagnosi:</strong> un valore o indice ha superato il limite massimo consentito${param}. Verifica contatori di loop o limiti della collezione.</span></div>`;
    }
    if (/DivideByZero|DivisionByZero/i.test(reason)) {
      return `<div class="alert alert-warning" style="margin-bottom:8px;"><span><strong>Diagnosi:</strong> divisione per zero${param}. Verifica il divisore prima del calcolo (es. <code>If(denom == 0, 0, num / denom)</code>).</span></div>`;
    }
    if (/IndexOutOfRange|OutOfBounds/i.test(reason)) {
      return `<div class="alert alert-warning" style="margin-bottom:8px;"><span><strong>Diagnosi:</strong> indice fuori dai limiti della collezione${param}. Controlla <code>Count(...)</code> prima di accedere all'elemento.</span></div>`;
    }
    if (/DataAction|Timeout/i.test(reason)) {
      return `<div class="alert alert-warning" style="margin-bottom:8px;"><span><strong>Diagnosi:</strong> errore o timeout in esecuzione Data Action${param}. Verifica i rami Failure/Timeout e gli input passati.</span></div>`;
    }
    return '';
  }

  function detectActionLoops(execArr, counts = new Map()) {
    if (!Array.isArray(execArr)) return counts;
    for (const item of execArr) {
      if (!item || typeof item !== 'object') continue;
      const actKey = Object.keys(item).find((k) => k.startsWith('action'));
      if (actKey && item[actKey]) {
        const act = item[actKey];
        const label = `${actKey}${act.actionName ? `: ${act.actionName}` : ''}${act.actionId ? ` (${act.actionId})` : ''}`;
        counts.set(label, (counts.get(label) || 0) + 1);
      }
      for (const k of Object.keys(item)) {
        if (k === 'dateTime') continue;
        const val = item[k];
        if (val && typeof val === 'object' && Array.isArray(val.execution)) {
          detectActionLoops(val.execution, counts);
        }
      }
    }
    return counts;
  }

  async function runArchitectDeepAnalysis(client, d, box, btn) {
    btn.disabled = true;
    btn.textContent = 'Analisi in corso...';
    box.classList.remove('hidden');
    box.innerHTML = '<div class="helper-text">Ricerca eventError, azione precedente e configurazione versione Flow...</div>';

    try {
      const errors = findEventErrorsInExecution(d.execution);
      const chars = (d.executionInfo && d.executionInfo.characteristics) || {};
      const flowId = (d.flow && d.flow.id) || d.flowId || '';
      const flowVer = d.flowVersion || d.version || '';

      // Confronto versioni su eventi già caricati in tabella
      let versionStatsHtml = '';
      if (flowId && opsState.events.length) {
        const verCounts = {};
        opsState.events.forEach((ev) => {
          if ((ev.parentEntityId === flowId || ev.entityId === flowId) && ev.entityVersion) {
            verCounts[ev.entityVersion] = (verCounts[ev.entityVersion] || 0) + 1;
          }
        });
        const verEntries = Object.entries(verCounts).sort((a, b) => b[0].localeCompare(a[0], undefined, { numeric: true }));
        if (verEntries.length) {
          versionStatsHtml = `<div class="alert alert-info" style="margin-bottom:10px;"><span><strong>Impatto per versione (eventi caricati):</strong> ${verEntries.map(([v, c]) => `v${escapeHtml(v)}: <strong>${c}</strong>`).join(' · ')}</span></div>`;
        }
      }

      const ioWarningHtml = chars.flowExecutionInputOutputs === false
        ? '<div class="alert alert-warning" style="margin-bottom:10px;"><span><strong>Nota:</strong> <code>flowExecutionInputOutputs</code> è <code>false</code> su questa org: input/output dettagliati di Data Action e Common Module non sono loggati.</span></div>'
        : '';

      const loopCounts = detectActionLoops(d.execution);
      const topLoops = Array.from(loopCounts.entries())
        .filter(([, cnt]) => cnt >= 5)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5);
      const loopWarningHtml = topLoops.length
        ? `<div class="alert alert-warning" style="margin-bottom:10px;"><span><strong>Possibile Loop / Ripetizione rilevata:</strong> ${topLoops.map(([lbl, cnt]) => `<code>${escapeHtml(lbl)}</code> × <strong>${cnt}</strong>`).join(' · ')}</span></div>`
        : '';

      if (!errors.length) {
        box.innerHTML = `${ioWarningHtml}${versionStatsHtml}${loopWarningHtml}<div class="empty-state">Nessun <code>eventError</code> trovato in <code>data.flow.execution</code>.</div>`;
        return;
      }

      const cfgCache = {};
      const cardsHtml = [];

      for (let idx = 0; idx < errors.length; idx++) {
        const hit = errors[idx];
        const ctx = hit.eventError.context || {};
        const prev = hit.prevAction;
        const actionId = prev && prev.data ? prev.data.actionId : '';
        const trackingId = prev && prev.data ? prev.data.trackingId : '';

        const targetFlowId = (hit.commonModule && (hit.commonModule.flowId || hit.commonModule.id)) || flowId;
        const targetVer = (hit.commonModule && (hit.commonModule.flowVersion || hit.commonModule.version)) || flowVer;

        let matchedResult = null;
        let flowCfg = null;
        if (targetFlowId && targetVer && (actionId || trackingId)) {
          const cKey = `${targetFlowId}_${targetVer}`;
          if (!cfgCache[cKey]) {
            try {
              let rawCfg = await window.MultiClientApp.clientApiFetchFor(
                client,
                `/api/v2/flows/${encodeURIComponent(targetFlowId)}/versions/${encodeURIComponent(targetVer)}/configuration`
              );
              if (typeof rawCfg === 'string') {
                rawCfg = JSON.parse(rawCfg);
              }
              cfgCache[cKey] = rawCfg;
            } catch {
              cfgCache[cKey] = null;
            }
          }
          flowCfg = cfgCache[cKey];
          if (flowCfg) {
            matchedResult = findActionInFlowConfig(flowCfg, actionId, trackingId);
          }
        }

        const matchedCfg = matchedResult ? matchedResult.action : null;
        const containerCfg = matchedResult ? matchedResult.container : null;
        const expressions = matchedCfg ? extractExpressionsFromAction(matchedCfg) : [];
        const varInfos = extractReferencedVariables(expressions, flowCfg);
        const diagnosisHtml = buildArchitectErrorDiagnosis(ctx, expressions, varInfos);

        const exprHtml = expressions.length
          ? `<div class="detail-kv" style="grid-column:1 / -1;"><span>Espressioni rilevate nell'azione</span><div class="mono">${expressions.map((ex) => escapeHtml(ex.variable ? `${ex.variable} = ${ex.text}` : ex.text)).join('<br>')}</div></div>`
          : '';

        const varsHtml = varInfos.length
          ? `<div class="detail-kv" style="grid-column:1 / -1;"><span>Variabili referenziate</span><div class="mono">${varInfos.map((v) => `${escapeHtml(v.name)}${v.type ? ` (${escapeHtml(v.type)})` : ''} · initialValue: <strong>${escapeHtml(v.initial)}</strong>`).join('<br>')}</div></div>`
          : '';

        const trailSummary = hit.trail.map((step) => {
          const sk = Object.keys(step).find((k) => k !== 'dateTime') || 'step';
          const sv = step[sk] || {};
          const dt = step.dateTime ? `[${step.dateTime}] ` : '';
          const vars = sv.outputVariables ? ` outputVariables=${JSON.stringify(sv.outputVariables)}` : '';
          return `${dt}${sk}${sv.actionName ? ` (${sv.actionName})` : ''}${vars}`;
        }).join('\n');

        cardsHtml.push(`
          <div class="admin-form-box" style="margin-bottom:10px;">
            <div style="font-weight:700; margin-bottom:8px;">Errore #${idx + 1}${hit.dateTime ? ` · ${escapeHtml(fmtDate(hit.dateTime))}` : ''}${hit.commonModule ? ` (dentro CommonModule ${escapeHtml(hit.commonModule.flowName || hit.commonModule.flowId || '')})` : ''}</div>
            ${diagnosisHtml}
            <div class="detail-kv-grid" style="margin-bottom:8px;">
              <div class="detail-kv"><span>Reason</span><div class="mono">${escapeHtml(ctx.reason || hit.eventError.message || '—')}</div></div>
              <div class="detail-kv"><span>Setting / Parameter</span><div class="mono">${escapeHtml([ctx.settingName, ctx.parameter].filter(Boolean).join(' · ') || '—')}</div></div>
              <div class="detail-kv"><span>Azione precedente</span><div>${escapeHtml(prev ? `${prev.kind}${prev.data.actionName ? ` (${prev.data.actionName})` : ''}` : '—')}</div></div>
              <div class="detail-kv"><span>Action ID / Tracking ID</span><div class="mono">${escapeHtml([actionId, trackingId].filter(Boolean).join(' / ') || '—')}</div></div>
              ${containerCfg ? `<div class="detail-kv"><span>Task / Contesto Flow</span><div>${escapeHtml(containerCfg.name)} (${escapeHtml(containerCfg.type)})</div></div>` : ''}
              ${matchedCfg ? `<div class="detail-kv"><span>Azione in Config (v${escapeHtml(targetVer)})</span><div><strong>${escapeHtml(matchedCfg.name || '—')}</strong> (${escapeHtml(matchedCfg.__type || '—')})</div></div>` : ''}
              ${exprHtml}
              ${varsHtml}
            </div>
            <details class="pd-raw">
              <summary>Traccia esecuzione prima dell'errore (${hit.trail.length} step)</summary>
              <pre class="json-pre">${escapeHtml(trailSummary)}</pre>
            </details>
          </div>
        `);
      }

      box.innerHTML = `${ioWarningHtml}${versionStatsHtml}${loopWarningHtml}${cardsHtml.join('')}`;
    } catch (err) {
      box.innerHTML = `<div class="alert alert-error"><span>Errore analisi Architect: ${escapeHtml(err.message)}</span></div>`;
    } finally {
      btn.disabled = false;
      btn.textContent = 'Analizza Errore Architect';
    }
  }

  async function resolveSingleRowEntity(client, meta, btnEl) {
    if (!client || !meta || (!meta.entityId && !meta.parentEntityId)) return;
    if (btnEl) {
      btnEl.disabled = true;
      btnEl.textContent = '...';
    }
    const hint = `${meta.defId} ${meta.category} ${meta.entityName || ''}`;
    let targetId = meta.entityId;
    let info = targetId ? await resolveEntityInfo(client, targetId, hint) : null;

    // Se FlowInstance scaduta (404) ma presente parentEntityId (es. Flow ID), risolvi il parent
    if ((!info || !info.name) && meta.parentEntityId) {
      targetId = meta.parentEntityId;
      info = await resolveEntityInfo(client, targetId, hint);
    }

    if (info && info.name) {
      if (targetId === meta.parentEntityId && meta.entityId) {
        opsState.entityCacheByClient[client.key].set(meta.entityId, info);
      }
      applyCachedEntityNames(client, opsState.events);
      applyFiltersAndRender();
      await openEntityCardModal(client, targetId, info);
    } else if (btnEl) {
      btnEl.textContent = 'Non trovato';
      btnEl.disabled = true;
    }
  }

  function isLimitEvent(meta) {
    const id = String((meta && meta.defId) || '').toUpperCase();
    const cat = String((meta && meta.category) || '').toUpperCase();
    return id.startsWith('LIMIT') || cat.startsWith('LIMIT');
  }

  function isTelephonyEvent(meta) {
    const id = String((meta && meta.defId) || '').toUpperCase();
    const cat = String((meta && meta.category) || '').toUpperCase();
    return id.startsWith('TELEPHONY') || cat.startsWith('TELEPHONY');
  }

  async function openRateLimitsModal(meta) {
    const client = window.MultiClientApp.getActiveClient();
    if (!client) return;

    const defaultInterval = opsState.lastInterval || (() => {
      const now = Date.now();
      return `${new Date(now - 24 * 3600000).toISOString()}/${new Date(now).toISOString()}`;
    })();

    $('detailModalTitle').textContent = `Rate Limits Aggregates · ${meta.entityName || meta.defId || 'LIMIT'}`;
    $('detailModalBody').innerHTML = `
      <div class="alert alert-info" style="margin-bottom: 12px;">
        <span>
          <strong>Nota Genesys Cloud:</strong> <code>POST /api/v2/analytics/ratelimits/aggregates/query</code> è popolato solo quando viene raggiunta la soglia di alert configurata o il <strong>90%</strong> del limite massimo.
          Controlla il limite <code>${escapeHtml(meta.entityName || 'entityName')}</code> su <a href="${ORG_LIMITS_DOC_URL}" target="_blank" rel="noopener noreferrer">Organization Limits ↗</a>.
        </span>
      </div>
      <div style="display:flex; gap:10px; align-items:flex-end; flex-wrap:wrap; margin-bottom:14px;">
        <label class="field" style="min-width:220px; flex:1;">
          <span>Intervallo analisi Rate Limits</span>
          <select id="rlPeriodSel" class="form-select">
            <option value="current" selected>Intervallo della ricerca corrente</option>
            <option value="24h">Ultime 24 ore</option>
            <option value="7d">Ultimi 7 giorni</option>
            <option value="14d">Ultimi 14 giorni</option>
            <option value="30d">Ultimi 30 giorni</option>
          </select>
        </label>
        <button type="button" id="rlRefreshBtn" class="gc-btn gc-btn-primary btn-sm">Aggiorna</button>
      </div>
      <div id="rlModalContent" class="helper-text">Interrogazione Rate Limits Aggregates in corso...</div>
    `;
    $('detailModal').classList.remove('hidden');

    function resolveRlInterval() {
      const v = $('rlPeriodSel').value;
      if (v === 'current') return defaultInterval;
      const mapMs = { '24h': 86400000, '7d': 7 * 86400000, '14d': 14 * 86400000, '30d': 30 * 86400000 };
      const now = Date.now();
      return `${new Date(now - (mapMs[v] || 86400000)).toISOString()}/${new Date(now).toISOString()}`;
    }

    async function runRlQuery() {
      const box = $('rlModalContent');
      const btn = $('rlRefreshBtn');
      btn.disabled = true;
      box.innerHTML = '<div class="helper-text">Interrogazione Rate Limits Aggregates in corso...</div>';

      try {
        const interval = resolveRlInterval();
        const data = await window.MultiClientApp.clientApiFetchFor(client, '/api/v2/analytics/ratelimits/aggregates/query', {
          method: 'POST',
          body: JSON.stringify({
            interval,
            metrics: ['oRateLimitRecorded'],
            groupBy: ['namespace', 'limitName', 'entityId', 'max', 'timeUnit']
          })
        });

        const results = data.results || [];
        if (!results.length) {
          box.innerHTML = `
            <div class="empty-state" style="margin-bottom:12px;">
              Nessun dato restituito da <code>/api/v2/analytics/ratelimits/aggregates/query</code> nell'intervallo selezionato (nessun limite al ≥90% / soglia alert).
            </div>
            <details class="pd-raw">
              <summary>Payload JSON completo</summary>
              <pre class="json-pre">${escapeHtml(JSON.stringify(data, null, 2))}</pre>
            </details>
          `;
          return;
        }

        const cache = opsState.entityCacheByClient[client.key];

        const rowsHtml = results.map((r, idx) => {
          const g = r.group || {};
          const stats = (r.data || []).flatMap((d) => (d.metrics || []).map((m) => {
            const st = m.stats || {};
            return st.count != null ? `count: ${st.count}${st.max != null ? ` (max: ${st.max})` : ''}` : JSON.stringify(st);
          })).join(' · ');
          const resolved = (g.entityId && cache && cache.get(g.entityId)) || null;
          let entityCell;
          if (resolved && resolved.name) {
            entityCell = `<div><strong>[${escapeHtml(resolved.type)}] ${escapeHtml(resolved.name)}</strong></div><div class="date-sub mono">${escapeHtml(g.entityId)}</div>`;
          } else if (UUID_RE.test(g.entityId || '')) {
            entityCell = `<div class="rl-ent-cell" data-rl-idx="${idx}"><span class="mono">${escapeHtml(g.entityId)}</span> <button type="button" class="gc-btn gc-btn-secondary btn-xs rl-resolve-btn" data-rl-id="${escapeHtml(g.entityId)}">Risolvi ID</button></div>`;
          } else {
            entityCell = `<span class="mono">${escapeHtml(g.entityId || '—')}</span>`;
          }
          return `
            <tr>
              <td class="mono">${escapeHtml(g.namespace || '—')}</td>
              <td class="mono"><strong>${escapeHtml(g.limitName || '—')}</strong></td>
              <td>${entityCell}</td>
              <td class="mono">${escapeHtml(g.max || '—')}</td>
              <td class="mono">${escapeHtml(g.timeUnit || '—')}</td>
              <td>${escapeHtml(stats || '—')}</td>
            </tr>
          `;
        }).join('');

        box.innerHTML = `
          <div class="table-wrap" style="margin-bottom: 12px;">
            <table class="audit-table">
              <thead>
                <tr>
                  <th>Namespace</th>
                  <th>Limit Name</th>
                  <th>Entity ID</th>
                  <th>Max</th>
                  <th>Time Unit</th>
                  <th>oRateLimitRecorded</th>
                </tr>
              </thead>
              <tbody>${rowsHtml}</tbody>
            </table>
          </div>
          <details class="pd-raw">
            <summary>Payload JSON completo</summary>
            <pre class="json-pre">${escapeHtml(JSON.stringify(data, null, 2))}</pre>
          </details>
        `;

        box.querySelectorAll('.rl-resolve-btn').forEach((resolveBtn) => {
          resolveBtn.addEventListener('click', async () => {
            const eid = resolveBtn.dataset.rlId;
            resolveBtn.disabled = true;
            resolveBtn.textContent = '...';
            try {
              const info = await resolveEntityInfo(client, eid, `LIMIT ${meta.entityName || ''}`);
              if (info && info.name) {
                const cell = resolveBtn.closest('.rl-ent-cell');
                cell.innerHTML = `<div><strong>[${escapeHtml(info.type)}] ${escapeHtml(info.name)}</strong></div><div class="date-sub mono">${escapeHtml(eid)}</div>`;
              } else {
                resolveBtn.textContent = 'Non trovato';
              }
            } catch {
              resolveBtn.textContent = 'Riprova';
              resolveBtn.disabled = false;
            }
          });
        });
      } catch (err) {
        box.innerHTML = `<div class="alert alert-error"><span>${escapeHtml(err.message)}</span></div>`;
      } finally {
        btn.disabled = false;
      }
    }

    $('rlPeriodSel').addEventListener('change', runRlQuery);
    $('rlRefreshBtn').addEventListener('click', runRlQuery);
    await runRlQuery();
  }

  async function runTelephonyDeepAnalysis(client, meta, box, btn) {
    if (!client || !meta || !meta.convId) return;
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Analisi in corso...';
    }
    box.classList.remove('hidden');
    box.innerHTML = '<div class="helper-text">Recupero dettagli conversazione e Station WebRTC...</div>';

    try {
      let conv;
      try {
        conv = await window.MultiClientApp.clientApiFetchFor(client, `/api/v2/analytics/conversations/${encodeURIComponent(meta.convId)}/details`);
      } catch (err) {
        if (err.status === 404) {
          conv = await window.MultiClientApp.clientApiFetchFor(client, `/api/v2/conversations/${encodeURIComponent(meta.convId)}`);
        } else {
          throw err;
        }
      }

      const findings = [];
      (conv.participants || []).forEach((p) => {
        const isAgentLike = p.purpose === 'agent' || p.purpose === 'user';
        let matchedSeg = null;
        let matchedSess = null;

        (p.sessions || []).forEach((s) => {
          (s.segments || []).forEach((seg) => {
            if (seg.errorCode || seg.disconnectType === 'error' || seg.disconnectType === 'peer') {
              if (!matchedSeg || seg.errorCode) {
                matchedSeg = seg;
                matchedSess = s;
              }
            }
          });
          if (!matchedSess && isAgentLike) matchedSess = s;
        });

        if (isAgentLike || (matchedSeg && matchedSeg.errorCode)) {
          findings.push({
            purpose: p.purpose || '—',
            participantName: p.participantName || p.name || '',
            userId: p.userId || (p.user && p.user.id) || '',
            errorCode: matchedSeg ? (matchedSeg.errorCode || '') : '',
            disconnectType: matchedSeg ? (matchedSeg.disconnectType || '') : '',
            sessionDnis: matchedSess ? (matchedSess.sessionDnis || matchedSess.dnis || '') : '',
            edgeId: matchedSess ? (matchedSess.edgeId || '') : '',
            mediaType: matchedSess ? (matchedSess.mediaType || '') : '',
            direction: matchedSess ? (matchedSess.direction || '') : ''
          });
        }
      });

      if (!findings.length) {
        box.innerHTML = '<div class="empty-state">Nessun partecipante agente o segmento con <code>errorCode</code> trovato nella conversazione.</div>';
        return;
      }

      // Risolvi User + Station WebRTC associata via GET /api/v2/users/{userId}?expand=station
      const userStations = {};
      const uniqueUserIds = Array.from(new Set(findings.map((f) => f.userId).filter((id) => UUID_RE.test(id))));
      await Promise.all(uniqueUserIds.map(async (uid) => {
        try {
          userStations[uid] = await window.MultiClientApp.clientApiFetchFor(client, `/api/v2/users/${encodeURIComponent(uid)}?expand=station`);
        } catch {}
      }));

      const cardsHtml = findings.map((f) => {
        const u = f.userId ? userStations[f.userId] : null;
        const st = u && (u.station && (u.station.associatedStation || u.station.effectiveStation || u.station));
        const userLabel = u ? `${u.name || '—'}${u.email ? ` (${u.email})` : ''}` : (f.participantName || '—');
        const stationLabel = st
          ? `${st.name || 'Station'} (${st.id || '—'})${st.type ? ` · ${st.type}` : ''}${st.status ? ` · ${st.status}` : ''}`
          : '—';

        return `
          <div class="admin-form-box" style="margin-bottom:10px;">
            <div style="font-weight:700; margin-bottom:8px;">Partecipante (${escapeHtml(f.purpose)}) · ${escapeHtml(userLabel)}</div>
            <div class="detail-kv-grid" style="margin-bottom:6px;">
              <div class="detail-kv"><span>User ID</span><div class="mono">${escapeHtml(f.userId || '—')}</div></div>
              <div class="detail-kv"><span>Station WebRTC associata</span><div class="mono">${escapeHtml(stationLabel)}</div></div>
              <div class="detail-kv"><span>errorCode</span><div class="mono">${escapeHtml(f.errorCode || '—')}</div></div>
              <div class="detail-kv"><span>disconnectType</span><div class="mono">${escapeHtml(f.disconnectType || '—')}</div></div>
              <div class="detail-kv"><span>sessionDnis (URI WebRTC)</span><div class="mono">${escapeHtml(f.sessionDnis || '—')}</div></div>
              <div class="detail-kv"><span>edgeId / Media</span><div class="mono">${escapeHtml([f.edgeId, f.mediaType, f.direction].filter(Boolean).join(' · ') || '—')}</div></div>
            </div>
          </div>
        `;
      }).join('');

      box.innerHTML = cardsHtml;
    } catch (err) {
      box.innerHTML = `<div class="alert alert-error"><span>Errore analisi Telefonia/WebRTC: ${escapeHtml(err.message)}</span></div>`;
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Analizza WebRTC / Agente';
      }
    }
  }

  function openEventDetail(meta, autoAnalyzeTelephony = false) {
    const client = window.MultiClientApp.getActiveClient();
    const gcUrl = genesysOpsUrl(client);
    const limitEvt = isLimitEvent(meta);
    const telEvt = isTelephonyEvent(meta) && Boolean(meta.convId);
    $('detailModalTitle').textContent = `Operational Event · ${meta.defId || meta.title}`;
    $('detailModalBody').innerHTML = `
      <div class="detail-kv-grid">
        <div class="detail-kv"><span>Event Definition ID</span><div class="mono">${escapeHtml(meta.defId || '—')}</div></div>
        <div class="detail-kv"><span>Categoria / Severità</span><div>${escapeHtml(meta.category || '—')}${meta.severity ? ` · ${escapeHtml(meta.severity)}` : ''}</div></div>
        <div class="detail-kv"><span>Timestamp</span><div>${escapeHtml(fmtDate(meta.timestamp))}</div></div>
        <div class="detail-kv"><span>Entity Name / ID</span><div>${escapeHtml(meta.entityName || '—')} <span class="mono">${escapeHtml(meta.entityId || '')}</span></div></div>
        ${meta.parentEntityId ? `<div class="detail-kv"><span>Parent Entity ID${meta.entityVersion ? ` (v${escapeHtml(meta.entityVersion)})` : ''}</span><div class="mono">${escapeHtml(meta.parentEntityId)}</div></div>` : ''}
        ${meta.errorCode || meta.currentValue ? `<div class="detail-kv"><span>Error Code / Current Value</span><div class="mono">${escapeHtml([meta.errorCode, meta.currentValue ? `valore: ${meta.currentValue}` : ''].filter(Boolean).join(' · '))}</div></div>` : ''}
        <div class="detail-kv"><span>Conversation ID</span><div class="mono">${escapeHtml(meta.convId || '—')}</div></div>
      </div>
      ${meta.description ? `<div class="alert alert-info" style="margin-bottom: 12px;"><span><strong>Event Catalog:</strong> ${escapeHtml(meta.description)}</span></div>` : ''}
      ${limitEvt ? `<div class="alert alert-warning" style="margin-bottom: 12px;"><span><strong>Suggerimento LIMIT:</strong> cerca il nome limite <code>${escapeHtml(meta.entityName || 'entityName')}</code> nella documentazione <a href="${ORG_LIMITS_DOC_URL}" target="_blank" rel="noopener noreferrer">Organization Limits ↗</a> e verifica con Rate Limits Aggregates se l'evento è legato a un singolo <code>entityId</code> o è un picco isolato.</span></div>` : ''}
      ${String(meta.defId || '').toUpperCase() === 'TRANSCRIPTION-0002' ? `<div class="alert alert-warning" style="margin-bottom: 12px;"><span><strong>Suggerimento TRANSCRIPTION:</strong> la trascrizione vocale è attiva su un flow/coda/trunk con un dialetto/lingua non supportato da Genesys Cloud Voice Transcription. Verifica le impostazioni di lingua del flow (<code>Supported Languages</code>) o disabilita la trascrizione per quel flusso.</span></div>` : ''}
      ${String(meta.defId || '').toUpperCase() === 'TELEPHONY-0006' ? `<div class="alert alert-warning" style="margin-bottom: 12px;"><span><strong>Suggerimento TELEPHONY-0006:</strong> timeout durante il tentativo di chiamata in uscita (<code>Dial Attempt Timeout</code>). Controlla trunk/SBC/carrier o raggiungibilità del numero chiamato con <strong>Analizza WebRTC / Agente</strong>.</span></div>` : ''}
      <div style="display:flex; gap:8px; flex-wrap:wrap; margin-bottom:14px;" id="detailModalActions">
        <a class="gc-btn gc-btn-secondary btn-sm" href="${escapeHtml(eventCatalogUrl(meta.defId))}" target="_blank" rel="noopener noreferrer">Scheda Event Catalog ↗</a>
        ${limitEvt ? `<a class="gc-btn gc-btn-secondary btn-sm" href="${ORG_LIMITS_DOC_URL}" target="_blank" rel="noopener noreferrer">Organization Limits ↗</a>` : ''}
        ${client ? `<a class="gc-btn gc-btn-secondary btn-sm" href="${escapeHtml(gcUrl)}" target="_blank" rel="noopener noreferrer">Apri Operational Console su Genesys ↗</a>` : ''}
      </div>
      <div id="telAnalysisBox" class="hidden" style="margin-bottom: 14px;"></div>
      <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; margin-bottom: 8px;">
        <span style="font-weight: 700; font-size: 13px;">Payload JSON</span>
        <button type="button" class="gc-btn gc-btn-secondary btn-xs" id="opsCopyPayloadBtn">Copia JSON</button>
      </div>
      <pre class="json-pre">${escapeHtml(JSON.stringify(meta.raw, null, 2))}</pre>
    `;
    const copyPayloadBtn = $('opsCopyPayloadBtn');
    if (copyPayloadBtn) {
      copyPayloadBtn.addEventListener('click', async () => {
        const jsonStr = JSON.stringify(meta.raw, null, 2);
        try {
          await navigator.clipboard.writeText(jsonStr);
          copyPayloadBtn.textContent = 'Copiato!';
          setTimeout(() => { copyPayloadBtn.textContent = 'Copia JSON'; }, 1800);
        } catch {
          window.MultiClientApp.showAlert('Impossibile copiare il JSON negli appunti.', 'warning');
        }
      });
    }
    if (limitEvt) {
      const rlBtn = document.createElement('button');
      rlBtn.type = 'button';
      rlBtn.className = 'gc-btn gc-btn-primary btn-sm';
      rlBtn.textContent = 'Query Rate Limits Aggregates';
      rlBtn.addEventListener('click', () => openRateLimitsModal(meta));
      $('detailModalActions').prepend(rlBtn);
    }
    if (telEvt) {
      const telBtn = document.createElement('button');
      telBtn.type = 'button';
      telBtn.className = 'gc-btn gc-btn-primary btn-sm';
      telBtn.textContent = 'Analizza WebRTC / Agente';
      telBtn.addEventListener('click', () => runTelephonyDeepAnalysis(client, meta, $('telAnalysisBox'), telBtn));
      $('detailModalActions').prepend(telBtn);
      if (autoAnalyzeTelephony) {
        runTelephonyDeepAnalysis(client, meta, $('telAnalysisBox'), telBtn);
      }
    }
    $('detailModal').classList.remove('hidden');
  }

  function renderTable(list, resetPage = true) {
    if (!list.length) {
      opsState.sortedEvents = [];
      opsState.tablePage = 1;
      $('opsTbody').textContent = '';
      $('opsTableWrap').classList.add('hidden');
      $('opsPaginationBar').classList.add('hidden');
      $('opsEmptyState').classList.remove('hidden');
      return;
    }

    opsState.sortedEvents = list
      .slice()
      .sort((a, b) => new Date(b.timestamp || 0) - new Date(a.timestamp || 0));
    if (resetPage) opsState.tablePage = 1;

    $('opsTableWrap').classList.remove('hidden');
    $('opsEmptyState').classList.add('hidden');
    renderTablePage();
  }

  function renderTablePage() {
    const tbody = $('opsTbody');
    tbody.textContent = '';

    const total = opsState.sortedEvents.length;
    const pageSize = opsState.tablePageSize || 200;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    if (opsState.tablePage > totalPages) opsState.tablePage = totalPages;
    if (opsState.tablePage < 1) opsState.tablePage = 1;

    const startIdx = (opsState.tablePage - 1) * pageSize;
    const endIdx = Math.min(startIdx + pageSize, total);
    const pageSlice = opsState.sortedEvents.slice(startIdx, endIdx);

    const pagBar = $('opsPaginationBar');
    if (totalPages > 1) {
      pagBar.classList.remove('hidden');
      $('opsPageInfo').textContent = `Pagina ${opsState.tablePage} di ${totalPages} · righe ${startIdx + 1}–${endIdx} di ${total}`;
      $('opsPrevPageBtn').disabled = opsState.tablePage <= 1;
      $('opsNextPageBtn').disabled = opsState.tablePage >= totalPages;
    } else {
      pagBar.classList.add('hidden');
    }

    pageSlice.forEach((m) => {
        const tr = document.createElement('tr');
        const msgText = m.message || m.description || '';

        tr.innerHTML = `
          <td><div class="date-main">${escapeHtml(fmtDate(m.timestamp))}</div></td>
          <td>
            <div class="ops-code-cell"></div>
            <div class="date-sub">${escapeHtml(m.category)}${m.severity ? ` · ${escapeHtml(m.severity)}` : ''}</div>
          </td>
          <td class="ops-ent-cell">
            <div class="ops-ent-name">${escapeHtml(m.entityName || '—')}${m.entityVersion ? ` <span class="date-sub">v${escapeHtml(m.entityVersion)}</span>` : ''}</div>
            <div class="date-sub mono">${escapeHtml(m.entityId || m.convId || '')}</div>
            ${m.parentEntityId ? `<div class="date-sub mono">parent: ${escapeHtml(m.parentEntityId)}</div>` : ''}
          </td>
          <td><div class="helper-text" style="color:inherit;">${escapeHtml(msgText.length > 140 ? msgText.slice(0, 140) + '…' : (msgText || m.title))}</div></td>
          <td style="text-align: right;">
            <div class="action-group" style="justify-content: flex-end; flex-wrap: wrap;"></div>
          </td>
        `;

        const codeBtn = document.createElement('button');
        codeBtn.type = 'button';
        codeBtn.className = 'ops-code-link';
        codeBtn.textContent = m.defId || '—';
        codeBtn.title = 'Clicca per filtrare e vedere il grafico trend di questo codice';
        codeBtn.addEventListener('click', () => focusOnEventCode(m.defId));
        const codeCell = tr.querySelector('.ops-code-cell');
        codeCell.appendChild(codeBtn);
        if (m.defId) {
          const docLink = document.createElement('a');
          docLink.className = 'ops-doc-link';
          docLink.href = eventCatalogUrl(m.defId);
          docLink.target = '_blank';
          docLink.rel = 'noopener noreferrer';
          docLink.title = `Apri documentazione ${m.defId} su Event Catalog`;
          docLink.textContent = '↗';
          codeCell.appendChild(docLink);
        }

        if (!m.resolvedEntity && m.entityId && (!m.entityName || isLimitEvent(m))) {
          const resBtn = document.createElement('button');
          resBtn.type = 'button';
          resBtn.className = 'gc-btn gc-btn-secondary btn-xs';
          resBtn.style.marginTop = '4px';
          resBtn.textContent = 'Risolvi ID';
          resBtn.addEventListener('click', () => resolveSingleRowEntity(window.MultiClientApp.getActiveClient(), m, resBtn));
          tr.querySelector('.ops-ent-cell').appendChild(resBtn);
        } else if (m.resolvedEntity && m.entityId) {
          const activeClient = window.MultiClientApp.getActiveClient();
          const cache = activeClient && opsState.entityCacheByClient[activeClient.key];
          const cachedInfo = cache && cache.get(m.entityId);
          if (cachedInfo && cachedInfo.raw) {
            const cardBtn = document.createElement('button');
            cardBtn.type = 'button';
            cardBtn.className = 'gc-btn gc-btn-secondary btn-xs';
            cardBtn.style.marginTop = '4px';
            cardBtn.textContent = 'Scheda Entità';
            cardBtn.addEventListener('click', () => openEntityCardModal(activeClient, m.entityId, cachedInfo));
            tr.querySelector('.ops-ent-cell').appendChild(cardBtn);
          }
        }

        const grp = tr.querySelector('.action-group');
        if (m.convId) {
          const btnPd = document.createElement('button');
          btnPd.type = 'button';
          btnPd.className = 'gc-btn gc-btn-secondary btn-xs';
          btnPd.textContent = 'Analisi Interazione';
          btnPd.addEventListener('click', () => {
            window.dispatchEvent(new CustomEvent('mc:open-participant', { detail: { conversationId: m.convId } }));
          });
          grp.appendChild(btnPd);
        }
        const auditGuid = m.parentEntityId || (m.entityId && m.entityId !== m.convId ? m.entityId : '');
        if (auditGuid) {
          const btnAudit = document.createElement('button');
          btnAudit.type = 'button';
          btnAudit.className = 'gc-btn gc-btn-secondary btn-xs';
          btnAudit.textContent = m.parentEntityId ? 'Audit Flow' : 'Audit';
          btnAudit.addEventListener('click', () => {
            window.dispatchEvent(new CustomEvent('mc:open-audit', { detail: { guid: auditGuid } }));
          });
          grp.appendChild(btnAudit);
        }

        if (isLimitEvent(m)) {
          const btnRl = document.createElement('button');
          btnRl.type = 'button';
          btnRl.className = 'gc-btn gc-btn-secondary btn-xs';
          btnRl.textContent = 'Rate Limits';
          btnRl.addEventListener('click', () => openRateLimitsModal(m));
          grp.appendChild(btnRl);
        }

        if (isTelephonyEvent(m) && m.convId) {
          const btnTel = document.createElement('button');
          btnTel.type = 'button';
          btnTel.className = 'gc-btn gc-btn-secondary btn-xs';
          btnTel.textContent = 'Analizza WebRTC';
          btnTel.addEventListener('click', () => openEventDetail(m, true));
          grp.appendChild(btnTel);
        }

        const btnDet = document.createElement('button');
        btnDet.type = 'button';
        btnDet.className = 'gc-btn gc-btn-secondary btn-xs';
        btnDet.textContent = 'Additional Details';
        btnDet.addEventListener('click', () => openEventDetail(m));
        grp.appendChild(btnDet);

        tbody.appendChild(tr);
      });
  }

  function renderGroupedTable(list) {
    const tbody = $('opsGroupedTbody');
    tbody.textContent = '';

    if (!list.length) {
      $('opsGroupedWrap').classList.add('hidden');
      $('opsEmptyState').classList.remove('hidden');
      return;
    }

    $('opsGroupedWrap').classList.remove('hidden');
    $('opsEmptyState').classList.add('hidden');

    const groups = new Map();
    list.forEach((m) => {
      const k = m.defId || 'N/D';
      if (!groups.has(k)) {
        groups.set(k, {
          defId: k,
          category: m.category,
          title: m.title,
          description: m.description,
          count: 0,
          entities: new Set(),
          lastTs: m.timestamp
        });
      }
      const g = groups.get(k);
      g.count++;
      if (m.entityName || m.entityId) g.entities.add(m.entityName || m.entityId);
      if (m.timestamp && (!g.lastTs || new Date(m.timestamp) > new Date(g.lastTs))) {
        g.lastTs = m.timestamp;
      }
    });

    Array.from(groups.values())
      .sort((a, b) => b.count - a.count)
      .forEach((g) => {
        const tr = document.createElement('tr');
        const entPreview = Array.from(g.entities).slice(0, 3).join(', ');
        const extraEnt = g.entities.size > 3 ? ` (+${g.entities.size - 3})` : '';

        tr.innerHTML = `
          <td>
            <div class="ops-code-cell"></div>
            <div class="date-sub">${escapeHtml(g.description || g.title)}</div>
          </td>
          <td>${escapeHtml(g.category || '—')}</td>
          <td><span class="gc-pill ${g.count >= 10 ? 'gc-pill-offline' : 'gc-pill-warning'}">${g.count}</span></td>
          <td><div class="helper-text" style="color:inherit;">${escapeHtml(entPreview ? entPreview + extraEnt : '—')}</div></td>
          <td><div class="date-main">${escapeHtml(fmtDate(g.lastTs))}</div></td>
          <td style="text-align: right;">
            <div class="action-group" style="justify-content: flex-end;"></div>
          </td>
        `;

        const codeBtn = document.createElement('button');
        codeBtn.type = 'button';
        codeBtn.className = 'ops-code-link';
        codeBtn.textContent = g.defId;
        codeBtn.title = 'Clicca per vedere trend e occorrenze';
        codeBtn.addEventListener('click', async () => {
          $('opsGroupedToggle').checked = false;
          await focusOnEventCode(g.defId);
        });
        const codeCell = tr.querySelector('.ops-code-cell');
        codeCell.appendChild(codeBtn);
        if (g.defId && g.defId !== 'N/D') {
          const docLink = document.createElement('a');
          docLink.className = 'ops-doc-link';
          docLink.href = eventCatalogUrl(g.defId);
          docLink.target = '_blank';
          docLink.rel = 'noopener noreferrer';
          docLink.title = `Apri documentazione ${g.defId} su Event Catalog`;
          docLink.textContent = '↗';
          codeCell.appendChild(docLink);
        }

        const grp = tr.querySelector('.action-group');
        const btnFilter = document.createElement('button');
        btnFilter.type = 'button';
        btnFilter.className = 'gc-btn gc-btn-secondary btn-xs';
        btnFilter.textContent = 'Trend & Eventi';
        btnFilter.addEventListener('click', async () => {
          $('opsGroupedToggle').checked = false;
          await focusOnEventCode(g.defId);
        });
        grp.appendChild(btnFilter);

        const catLink = document.createElement('a');
        catLink.className = 'gc-btn gc-btn-secondary btn-xs';
        catLink.href = eventCatalogUrl(g.defId);
        catLink.target = '_blank';
        catLink.rel = 'noopener noreferrer';
        catLink.textContent = 'Catalogo ↗';
        grp.appendChild(catLink);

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
    const stopBtn = $('opsStopBtn');
    const maxEvents = Number($('opsMaxEventsSel') ? $('opsMaxEventsSel').value : 3000);
    const maxPages = maxEvents > 0 ? Math.ceil(maxEvents / 100) : 0;

    const myGen = ++opsState.searchGen;
    opsState.abortRequested = false;
    btn.disabled = true;
    btn.textContent = 'Caricamento...';
    if (stopBtn) {
      stopBtn.disabled = false;
      stopBtn.textContent = 'Ferma';
      stopBtn.classList.remove('hidden');
    }
    setStatus(`Interrogazione Operational Console su ${client.clientName}...`, 'busy');

    try {
      const defsMap = await ensureDefinitions(client);
      if (myGen !== opsState.searchGen) return;
      const serverIds = resolveServerEventDefinitionIds(defsMap);
      const entityRaw = $('opsEntityInput').value.trim();
      const entityUuid = UUID_RE.test(entityRaw) ? entityRaw : '';
      const granularity = pickGranularity(interval);

      const [rawEvents, aggBuckets] = await Promise.all([
        queryOperationalEvents(
          client,
          interval,
          maxPages,
          serverIds,
          entityUuid,
          (cnt, page) => {
            if (myGen !== opsState.searchGen) return;
            const cap = maxEvents > 0 ? ` / ${maxEvents}` : '';
            setStatus(`Caricamento eventi su ${client.clientName}... (${cnt}${cap}, pag. ${page})`, 'busy');
          },
          () => opsState.abortRequested || myGen !== opsState.searchGen
        ),
        queryTrendBuckets(client, interval, serverIds, entityUuid, granularity)
      ]);
      if (myGen !== opsState.searchGen) return;

      opsState.activeClientKey = client.key;
      opsState.lastInterval = interval;
      opsState.lastAggBuckets = (!opsState.abortRequested && aggBuckets && aggBuckets.length) ? aggBuckets : null;
      opsState.events = rawEvents.map((ev) => extractEventMeta(ev, defsMap));
      applyCachedEntityNames(client, opsState.events);

      populateCategories(opsState.events);
      $('opsResultSubtitle').textContent = `Cliente: ${client.clientName} (${client.region}) · Finestra: ${$('opsPeriodSel').selectedOptions[0].textContent}`;
      $('opsOpenGenesysLink').href = genesysOpsUrl(client);
      $('opsResultCard').classList.remove('hidden');

      applyFiltersAndRender();
      const filterWarn = rawEvents.filtersDropped ? ' (filtri server ignorati per 400)' : '';
      if (opsState.abortRequested) {
        setStatus(`Caricamento interrotto: mostrati ${opsState.events.length} eventi scaricati.${filterWarn}`, 'ok');
      } else if (maxPages > 0 && rawEvents.hasMore) {
        setStatus(`Caricati ${opsState.events.length} eventi (limite ${maxEvents} raggiunto — seleziona "Tutti" per l'intero intervallo).${filterWarn}`, 'ok');
      } else {
        setStatus(`Caricati ${opsState.events.length} eventi.${filterWarn}`, 'ok');
      }
    } catch (err) {
      if (myGen === opsState.searchGen) {
        setStatus(`Errore: ${err.message}`, 'err');
        app.showAlert(`Errore Operational Console: ${err.message}`, 'error');
      }
    } finally {
      if (myGen === opsState.searchGen) {
        btn.disabled = false;
        btn.textContent = 'Carica Eventi';
        if (stopBtn) stopBtn.classList.add('hidden');
      }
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
        const code = (grp.group && (grp.group.eventDefinitionId || grp.group.eventDefinition)) || 'N/D';
        let cnt = 0;
        (grp.data || []).forEach((d) => {
          if (d.count != null) cnt += Number(d.count);
          (d.metrics || []).forEach((m) => {
            if (m.stats && m.stats.count != null) cnt += Number(m.stats.count);
            else if (m.count != null) cnt += Number(m.count);
          });
        });
        if (cnt > 0) {
          total += cnt;
          counts[code] = (counts[code] || 0) + cnt;
        }
      });
      if (total > 0) {
        const top = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
        return { total, top };
      }
    } catch (aggErr) {
      if (aggErr.status === 403) throw aggErr;
    }

    // Fallback a /usage/events/query se aggregates non supportato o restituisce 0
    const events = await queryOperationalEvents(client, interval, 3);
    const counts = {};
    events.forEach((ev) => {
      const code = (ev.eventDefinition && ev.eventDefinition.id) || ev.eventDefinitionId || ev.definitionId || 'N/D';
      counts[code] = (counts[code] || 0) + 1;
    });
    const top = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
    return { total: events.length, top };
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
            if ($('opsMultiDetails')) $('opsMultiDetails').open = false;
            app.selectClientByKey(client.key);
            // Reset filtri per mostrare esattamente tutti gli eventi conteggiati dallo scan
            opsState.activePreset = 'ALL';
            document.querySelectorAll('#opsPresetBar .ops-preset-btn').forEach((b) => {
              b.classList.toggle('active', b.dataset.preset === 'ALL');
            });
            $('opsCodeSel').value = 'ALL';
            $('opsCategorySel').value = 'ALL';
            $('opsEntityInput').value = '';
            $('opsFilterInput').value = '';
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
    const headers = ['Timestamp', 'EventDefinitionId', 'Category', 'Severity', 'EntityName', 'EntityId', 'ConversationId', 'Message'];
    const esc = window.MultiClientApp.csvEscape;
    const rows = opsState.filtered.map((m) => [
      m.timestamp, m.defId, m.category, m.severity, m.entityName, m.entityId, m.convId, m.message || m.title
    ].map(esc).join(','));
    window.MultiClientApp.downloadBlob('\uFEFF' + [headers.join(','), ...rows].join('\r\n'), `ops_events_${opsState.activeClientKey || 'client'}.csv`, 'text/csv;charset=utf-8;');
  }

  function exportJson() {
    if (!opsState.filtered.length) return;
    window.MultiClientApp.downloadBlob(JSON.stringify(opsState.filtered.map((m) => m.raw), null, 2), `ops_events_${opsState.activeClientKey || 'client'}.json`, 'application/json');
  }

  function initOpsTool() {
    const now = new Date();
    $('opsPeriodTo').value = toLocalInput(now);
    $('opsPeriodFrom').value = toLocalInput(new Date(now.getTime() - 24 * 3600000));

    $('opsPeriodSel').addEventListener('change', () => {
      $('opsCustomPeriod').classList.toggle('hidden', $('opsPeriodSel').value !== 'custom');
    });

    document.querySelectorAll('#opsPresetBar .ops-preset-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        opsState.activePreset = btn.dataset.preset || 'ALL';
        document.querySelectorAll('#opsPresetBar .ops-preset-btn').forEach((b) => b.classList.toggle('active', b === btn));
        $('opsCodeSel').value = 'ALL';
        if (opsState.events.length) {
          await refreshTrendForSelection();
          applyFiltersAndRender();
        }
      });
    });

    $('opsSearchBtn').addEventListener('click', runSingleClientSearch);
    if ($('opsStopBtn')) {
      $('opsStopBtn').addEventListener('click', () => {
        opsState.abortRequested = true;
        $('opsStopBtn').disabled = true;
        $('opsStopBtn').textContent = 'Interruzione...';
      });
    }
    if ($('opsPrevPageBtn')) {
      $('opsPrevPageBtn').addEventListener('click', () => {
        if (opsState.tablePage > 1) {
          opsState.tablePage--;
          renderTablePage();
        }
      });
    }
    if ($('opsNextPageBtn')) {
      $('opsNextPageBtn').addEventListener('click', () => {
        opsState.tablePage++;
        renderTablePage();
      });
    }
    $('opsScanAllBtn').addEventListener('click', runMultiClientScan);
    $('opsCodeSel').addEventListener('change', async () => {
      if (opsState.events.length) {
        await refreshTrendForSelection();
        applyFiltersAndRender();
      }
    });
    let opsEntityTimer = null;
    $('opsEntityInput').addEventListener('input', () => {
      clearTimeout(opsEntityTimer);
      opsEntityTimer = setTimeout(applyFiltersAndRender, 180);
    });
    $('opsCategorySel').addEventListener('change', applyFiltersAndRender);
    let opsFilterTimer = null;
    $('opsFilterInput').addEventListener('input', () => {
      clearTimeout(opsFilterTimer);
      opsFilterTimer = setTimeout(applyFiltersAndRender, 180);
    });
    $('opsGroupedToggle').addEventListener('change', applyFiltersAndRender);
    $('opsChartTypeSel').addEventListener('change', () => {
      if (opsState.lastTrendData) {
        const d = opsState.lastTrendData;
        renderTrendChart(d.buckets, d.granularity, d.codeLabel, d.sourceLabel);
      }
    });
    window.addEventListener('mc:theme-changed', () => {
      if (opsState.lastTrendData && !$('opsTimelineBox').classList.contains('hidden')) {
        const d = opsState.lastTrendData;
        renderTrendChart(d.buckets, d.granularity, d.codeLabel, d.sourceLabel);
      }
    });
    window.addEventListener('resize', () => {
      if (opsState.chartInstance && !$('opsResultCard').classList.contains('hidden') && !$('opsTimelineBox').classList.contains('hidden')) {
        opsState.chartInstance.resize();
      }
    });
    $('opsExportCsvBtn').addEventListener('click', exportCsv);
    $('opsExportJsonBtn').addEventListener('click', exportJson);

    window.addEventListener('mc:client-changed', () => {
      opsState.abortRequested = true;
      opsState.searchGen++;
      opsState.events = [];
      opsState.filtered = [];
      opsState.sortedEvents = [];
      opsState.tablePage = 1;
      opsState.lastAggBuckets = null;
      opsState.lastTrendData = null;
      if (opsState.chartInstance) {
        try { opsState.chartInstance.dispose(); } catch {}
        opsState.chartInstance = null;
      }
      $('opsResultCard').classList.add('hidden');
      $('opsTbody').textContent = '';
      $('opsGroupedTbody').textContent = '';
      $('opsPaginationBar').classList.add('hidden');
      setStatus('', '');
    });

    window.addEventListener('mc:open-ops', (e) => {
      const detail = e.detail || {};
      if (detail.startMs && detail.endMs) {
        $('opsPeriodSel').value = 'custom';
        $('opsCustomPeriod').classList.remove('hidden');
        $('opsPeriodFrom').value = toLocalInput(new Date(detail.startMs));
        $('opsPeriodTo').value = toLocalInput(new Date(detail.endMs));
      }
      if (detail.entityId !== undefined) {
        $('opsEntityInput').value = detail.entityId || '';
      }
      if (detail.preset) {
        opsState.activePreset = detail.preset;
        document.querySelectorAll('#opsPresetBar .ops-preset-btn').forEach((b) => {
          b.classList.toggle('active', (b.dataset.preset || 'ALL') === detail.preset);
        });
      }
      window.MultiClientApp.switchTab('tab-ops');
      runSingleClientSearch();
    });
  }

  document.addEventListener('DOMContentLoaded', initOpsTool);
})();
