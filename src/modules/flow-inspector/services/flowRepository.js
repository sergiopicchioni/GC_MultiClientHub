/**
 * Repository for Genesys Cloud Architect flows, versions, configurations,
 * IVR/DNIS mappings, prompts, and queue in-queue flows. Strictly read-only (GET).
 */

import { extractStatus } from './genesysGateway.js';

export function parseCommitVersionNumber(commitVersion) {
  if (commitVersion === null || commitVersion === undefined) return NaN;
  const parsed = Number.parseFloat(String(commitVersion));
  return Number.isFinite(parsed) ? parsed : NaN;
}

export function normalizeVersionLabel(flow) {
  if (!flow) return '—';
  const v = flow.publishedVersion?.commitVersion || flow.publishedVersion?.id;
  return v ? `v${v}` : 'Bozza';
}

export function hasUnpublishedChanges(flow) {
  if (!flow) return false;
  if (!flow.publishedVersion) return true;
  if (!flow.checkedInVersion) return false;
  if (flow.publishedVersion.id && flow.checkedInVersion.id) {
    return flow.checkedInVersion.id !== flow.publishedVersion.id;
  }
  const pubNum = parseCommitVersionNumber(flow.publishedVersion.commitVersion);
  const chkNum = parseCommitVersionNumber(flow.checkedInVersion.commitVersion);
  if (Number.isFinite(pubNum) && Number.isFinite(chkNum)) {
    return chkNum > pubNum;
  }
  return false;
}

export function createFlowRepository(gateway) {
  async function listInboundFlows({ client, signal, skipCache = false } = {}) {
    const res = await gateway.getAllPages('/api/v2/flows', {
      query: { type: 'inboundcall', sortBy: 'name', sortOrder: 'asc' },
      pageSize: 100,
      signal,
      skipCache,
      client
    });
    return res.entities || [];
  }

  async function getFlow(flowId, { client, signal, skipCache = false } = {}) {
    return gateway.get(`/api/v2/flows/${encodeURIComponent(flowId)}`, {
      signal,
      skipCache,
      client
    });
  }

  async function getFlowVersions(flowId, { client, signal, skipCache = false } = {}) {
    const data = await gateway.get(`/api/v2/flows/${encodeURIComponent(flowId)}/versions`, {
      query: { pageSize: 25, pageNumber: 1 },
      signal,
      skipCache,
      client
    });
    return Array.isArray(data?.entities) ? data.entities : [];
  }

  /**
   * Fetches flow configuration JSON aligned with the requested versionMode or explicit versionId.
   * Returns { configuration, resolvedMode, resolvedVersionId, resolvedCommitVersion, fallbackUsed }.
   */
  async function getFlowConfiguration(flowId, {
    flowMeta = null,
    versionId = null,
    versionMode = 'LATEST',
    client,
    signal,
    skipCache = false
  } = {}) {
    const meta = flowMeta || await getFlow(flowId, { client, signal, skipCache });

    if (versionId) {
      const configuration = await gateway.get(
        `/api/v2/flows/${encodeURIComponent(flowId)}/versions/${encodeURIComponent(versionId)}/configuration`,
        { signal, skipCache, client }
      );
      const matchedCommit =
        meta?.publishedVersion?.id === versionId
          ? meta.publishedVersion.commitVersion
          : meta?.checkedInVersion?.id === versionId
            ? meta.checkedInVersion.commitVersion
            : versionId;
      return {
        flowMeta: meta,
        configuration,
        resolvedMode: 'EXPLICIT_VERSION',
        resolvedVersionId: versionId,
        resolvedCommitVersion: matchedCommit || versionId,
        fallbackUsed: false
      };
    }

    if (versionMode === 'PUBLISHED') {
      if (meta?.publishedVersion?.id) {
        const configuration = await gateway.get(
          `/api/v2/flows/${encodeURIComponent(flowId)}/versions/${encodeURIComponent(meta.publishedVersion.id)}/configuration`,
          { signal, skipCache, client }
        );
        return {
          flowMeta: meta,
          configuration,
          resolvedMode: 'PUBLISHED',
          resolvedVersionId: meta.publishedVersion.id,
          resolvedCommitVersion: meta.publishedVersion.commitVersion || meta.publishedVersion.id,
          fallbackUsed: false
        };
      }
      // Never published: fall back cleanly to latestconfiguration while flagging fallback
      const configuration = await gateway.get(
        `/api/v2/flows/${encodeURIComponent(flowId)}/latestconfiguration`,
        { signal, skipCache, client }
      );
      return {
        flowMeta: meta,
        configuration,
        resolvedMode: 'LATEST',
        resolvedVersionId: meta?.checkedInVersion?.id || null,
        resolvedCommitVersion: meta?.checkedInVersion?.commitVersion || '1',
        fallbackUsed: true
      };
    }

    const configuration = await gateway.get(
      `/api/v2/flows/${encodeURIComponent(flowId)}/latestconfiguration`,
      { signal, skipCache, client }
    );
    return {
      flowMeta: meta,
      configuration,
      resolvedMode: 'LATEST',
      resolvedVersionId: meta?.checkedInVersion?.id || meta?.publishedVersion?.id || null,
      resolvedCommitVersion:
        meta?.checkedInVersion?.commitVersion || meta?.publishedVersion?.commitVersion || '1',
      fallbackUsed: false
    };
  }

  /**
   * Maps IVR Call Routes (openHoursFlow, closedHoursFlow, holidayHoursFlow) to linked DNIS.
   * Requires routing:callRoute:view. Silently degrades on 403.
   */
  async function listIvrDnisMappings({ client, signal, skipCache = false } = {}) {
    try {
      const res = await gateway.getAllPages('/api/v2/architect/ivrs', {
        query: { sortBy: 'name', sortOrder: 'asc' },
        pageSize: 100,
        maxPages: 15,
        signal,
        skipCache,
        client
      });

      const byFlowId = {};
      const addMapping = (flowRef, ivr, slot) => {
        if (!flowRef || !flowRef.id) return;
        if (!byFlowId[flowRef.id]) {
          byFlowId[flowRef.id] = { dnis: new Set(), ivrs: [] };
        }
        const entry = byFlowId[flowRef.id];
        const dnisList = Array.isArray(ivr.dnis) ? ivr.dnis : [];
        for (const d of dnisList) {
          if (d) entry.dnis.add(String(d));
        }
        entry.ivrs.push({
          ivrId: ivr.id,
          ivrName: ivr.name || ivr.id,
          slot,
          dnisCount: dnisList.length
        });
      };

      for (const ivr of res.entities || []) {
        addMapping(ivr.openHoursFlow, ivr, 'openHours');
        addMapping(ivr.closedHoursFlow, ivr, 'closedHours');
        addMapping(ivr.holidayHoursFlow, ivr, 'holidayHours');
      }

      const normalized = {};
      for (const [flowId, val] of Object.entries(byFlowId)) {
        normalized[flowId] = {
          dnis: Array.from(val.dnis),
          ivrs: val.ivrs
        };
      }
      return { accessDenied: false, byFlowId: normalized };
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      const status = extractStatus(err);
      if (status === 403 || status === 401) {
        return { accessDenied: true, byFlowId: {} };
      }
      return { accessDenied: false, error: err?.message || 'IVR lookup failed', byFlowId: {} };
    }
  }

  /**
   * Resolves queue details (including queueFlow in-queue flow) for referenced queue IDs.
   */
  async function getQueueDetails(queueIds = [], { client, signal } = {}) {
    const uniqueIds = Array.from(new Set((queueIds || []).filter(Boolean)));
    const result = {};
    if (uniqueIds.length === 0) return { accessDenied: false, queuesById: result };

    let accessDenied = false;
    for (let i = 0; i < uniqueIds.length; i += 20) {
      const batch = uniqueIds.slice(i, i + 20);
      try {
        const data = await gateway.get('/api/v2/routing/queues', {
          query: { id: batch.join(','), pageSize: 50 },
          signal,
          client
        });
        for (const q of data?.entities || []) {
          if (q?.id) result[q.id] = q;
        }
      } catch (err) {
        if (err && err.name === 'AbortError') throw err;
        const status = extractStatus(err);
        if (status === 403) {
          accessDenied = true;
          break;
        }
      }
    }
    return { accessDenied, queuesById: result };
  }

  /**
   * Resolves user prompt audio/TTS metadata for referenced USERPROMPT IDs.
   * Requires architect:userPrompt:view; degrades silently on 403.
   */
  async function getPromptDetails(promptIds = [], { client, signal, maxFetch = 40 } = {}) {
    const uniqueIds = Array.from(new Set((promptIds || []).filter(Boolean))).slice(0, maxFetch);
    const promptsById = {};
    let accessDenied = false;
    if (uniqueIds.length === 0) return { accessDenied, promptsById };

    await Promise.all(
      uniqueIds.map(async (id) => {
        try {
          const data = await gateway.get(`/api/v2/architect/prompts/${encodeURIComponent(id)}`, {
            query: { includeResources: true },
            signal,
            client
          });
          if (data?.id) promptsById[data.id] = data;
        } catch (err) {
          if (err && err.name === 'AbortError') throw err;
          if (extractStatus(err) === 403) accessDenied = true;
        }
      })
    );

    return { accessDenied, promptsById };
  }

  return {
    listInboundFlows,
    getFlow,
    getFlowVersions,
    getFlowConfiguration,
    listIvrDnisMappings,
    getQueueDetails,
    getPromptDetails
  };
}
