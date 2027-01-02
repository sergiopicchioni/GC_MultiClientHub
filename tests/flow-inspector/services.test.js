import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createGenesysGateway } from '../../src/modules/flow-inspector/services/genesysGateway.js';
import { createFlowRepository } from '../../src/modules/flow-inspector/services/flowRepository.js';
import { createDependencyRepository } from '../../src/modules/flow-inspector/services/dependencyRepository.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const inboundFixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/inbound-complex.json'), 'utf8'));
const cmAuthFixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/common-module-auth.json'), 'utf8'));
const cmCycleBFixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/common-module-cycle-b.json'), 'utf8'));

test('genesysGateway enforces max 4 concurrent requests, 429 retry with Retry-After, pagination, and cache invalidation', async () => {
  let active = 0;
  let peak = 0;
  let retryCalls = 0;
  const sleeps = [];
  let activeClient = { key: 'client_a', clientName: 'A', region: 'mypurecloud.ie' };

  const hostApi = {
    getActiveClient: () => activeClient,
    request: async (method, reqPath, { query } = {}) => {
      assert.equal(method, 'GET');
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 10));
      active--;

      if (reqPath === '/api/v2/rate-limited') {
        retryCalls++;
        if (retryCalls === 1) {
          const err = new Error('Too Many Requests');
          err.status = 429;
          err.retryAfter = 1;
          throw err;
        }
        return { ok: true };
      }

      if (reqPath === '/api/v2/paginated') {
        const p = query?.pageNumber || 1;
        return {
          entities: [{ id: `item-${p}` }],
          pageNumber: p,
          pageCount: 2,
          total: 2,
          nextUri: p === 1 ? '/api/v2/paginated?pageNumber=2' : null
        };
      }

      return { path: reqPath, query };
    }
  };

  const gateway = createGenesysGateway({
    hostApi,
    maxConcurrency: 4,
    sleepFn: async (ms) => { sleeps.push(ms); }
  });

  // Concurrency burst test (10 calls)
  await Promise.all(
    Array.from({ length: 10 }, (_, idx) => gateway.get(`/api/v2/item/${idx}`))
  );
  assert.ok(peak <= 4, `peak concurrency was ${peak}, expected <= 4`);

  // 429 retry test honoring Retry-After
  const retryRes = await gateway.get('/api/v2/rate-limited');
  assert.deepEqual(retryRes, { ok: true });
  assert.equal(retryCalls, 2);
  assert.deepEqual(sleeps, [1000]);

  // Pagination test
  const paged = await gateway.getAllPages('/api/v2/paginated');
  assert.equal(paged.entities.length, 2);

  // Cache hit + client clearCache test
  const hit1 = await gateway.get('/api/v2/item/0');
  assert.equal(hit1.path, '/api/v2/item/0');
  gateway.clearCache('client_a');
  activeClient = { key: 'client_b', clientName: 'B', region: 'mypurecloud.de' };
  const hit2 = await gateway.get('/api/v2/item/0');
  assert.equal(hit2.path, '/api/v2/item/0');
});

test('dependencyRepository prevents infinite loops on cyclic Common Modules and resolves queueFlow', async () => {
  const routes = new Map([
    ['/api/v2/flows/flow-inbound-main-uuid', inboundFixture.flowMeta],
    ['/api/v2/flows/cm-auth-uuid', cmAuthFixture.flowMeta],
    ['/api/v2/flows/cm-auth-uuid/latestconfiguration', cmAuthFixture.configuration],
    ['/api/v2/flows/cm-cycle-b-uuid', cmCycleBFixture.flowMeta],
    ['/api/v2/flows/cm-cycle-b-uuid/latestconfiguration', cmCycleBFixture.configuration],
    ['/api/v2/flows/iq-support-uuid', { id: 'iq-support-uuid', name: 'IQ_Support', type: 'inqueuecall', publishedVersion: { id: '1.0', commitVersion: '1.0' } }],
    ['/api/v2/flows/iq-support-uuid/latestconfiguration', { id: 'iq-support-uuid', name: 'IQ_Support', flowSequenceItemList: [] }]
  ]);

  const hostApi = {
    getActiveClient: () => ({ key: 'c1', region: 'mypurecloud.ie' }),
    request: async (_method, reqPath, { query } = {}) => {
      if (reqPath === '/api/v2/architect/dependencytracking/consumedresources') {
        if (query.id === 'flow-inbound-main-uuid') {
          return {
            entities: [
              { id: 'cm-auth-uuid', name: 'CM_VerifyPin', type: 'COMMONMODULEFLOW', version: '3.0', deleted: false },
              { id: 'dt-deleted-uuid', name: 'VIP_Routing_Table', type: 'DATATABLE', deleted: true },
              { id: 'queue-support-uuid', name: 'Coda_Supporto', type: 'QUEUE', deleted: false }
            ]
          };
        }
        if (query.id === 'cm-auth-uuid') {
          return {
            entities: [
              { id: 'cm-cycle-b-uuid', name: 'CM_CycleB', type: 'COMMONMODULEFLOW', version: '1.0', deleted: false }
            ]
          };
        }
        if (query.id === 'cm-cycle-b-uuid') {
          return {
            entities: [
              { id: 'cm-auth-uuid', name: 'CM_VerifyPin', type: 'COMMONMODULEFLOW', version: '3.0', deleted: false }
            ]
          };
        }
        return { entities: [] };
      }

      if (reqPath === '/api/v2/architect/dependencytracking/deletedresourceconsumers') {
        return { entities: [{ id: 'flow-inbound-main-uuid' }] };
      }
      if (reqPath === '/api/v2/architect/dependencytracking/updatedresourceconsumers') {
        return { entities: [] };
      }
      if (reqPath === '/api/v2/routing/queues') {
        return {
          entities: [
            { id: 'queue-support-uuid', name: 'Coda_Supporto', queueFlow: { id: 'iq-support-uuid', name: 'IQ_Support' } }
          ]
        };
      }

      return routes.get(reqPath) || {};
    }
  };

  const gateway = createGenesysGateway({ hostApi });
  const flowRepo = createFlowRepository(gateway);
  const depRepo = createDependencyRepository(gateway, flowRepo);

  const { dependencyGraph, expandedSubFlows } = await depRepo.resolveDependencyGraph({
    rootFlowMeta: inboundFixture.flowMeta,
    rootVersion: '10.0',
    includeCommonModules: true,
    includeQueueFlows: true
  });

  assert.equal(dependencyGraph.degradedMode, false);
  assert.ok(dependencyGraph.cycles.length === 1, 'cycle between CM_VerifyPin and CM_CycleB must be detected');
  assert.ok(dependencyGraph.nodes.some((n) => n.id === 'iq-support-uuid' && n.type === 'INQUEUECALLFLOW'));
  assert.ok(expandedSubFlows.has('cm-auth-uuid'));
  assert.ok(expandedSubFlows.has('cm-cycle-b-uuid'));
});

test('dependencyRepository activates degradedMode cleanly on 403 Forbidden', async () => {
  const hostApi = {
    getActiveClient: () => ({ key: 'c403', region: 'mypurecloud.ie' }),
    request: async (_method, reqPath) => {
      if (reqPath.includes('/dependencytracking/')) {
        const err = new Error('Forbidden');
        err.status = 403;
        throw err;
      }
      if (reqPath === '/api/v2/routing/queues') {
        return { entities: [] };
      }
      return {};
    }
  };

  const gateway = createGenesysGateway({ hostApi });
  const depRepo = createDependencyRepository(gateway);

  const { dependencyGraph } = await depRepo.resolveDependencyGraph({
    rootFlowMeta: inboundFixture.flowMeta,
    rootVersion: '10.0'
  });

  assert.equal(dependencyGraph.degradedMode, true);
  assert.equal(dependencyGraph.cycles.length, 0);
});

test('flowRepository aligns configuration with PUBLISHED vs LATEST mode and degrades silently on 403 IVR lookup', async () => {
  const calls = [];
  const hostApi = {
    getActiveClient: () => ({ key: 'c_ver', region: 'mypurecloud.ie' }),
    request: async (_method, reqPath) => {
      calls.push(reqPath);
      if (reqPath === '/api/v2/flows/f1') {
        return {
          id: 'f1',
          name: 'Flow_Ver',
          type: 'inboundcall',
          publishedVersion: { id: 'pub-id-9', commitVersion: '9.0' },
          checkedInVersion: { id: 'chk-id-10', commitVersion: '10.0' }
        };
      }
      if (reqPath === '/api/v2/flows/f1/versions/pub-id-9/configuration') {
        return { id: 'f1', versionTag: 'published-9' };
      }
      if (reqPath === '/api/v2/flows/f1/latestconfiguration') {
        return { id: 'f1', versionTag: 'latest-10' };
      }
      if (reqPath === '/api/v2/architect/ivrs') {
        const err = new Error('Forbidden');
        err.status = 403;
        throw err;
      }
      return {};
    }
  };

  const gateway = createGenesysGateway({ hostApi });
  const flowRepo = createFlowRepository(gateway);

  const pubRes = await flowRepo.getFlowConfiguration('f1', { versionMode: 'PUBLISHED' });
  assert.equal(pubRes.resolvedMode, 'PUBLISHED');
  assert.equal(pubRes.resolvedCommitVersion, '9.0');
  assert.equal(pubRes.configuration.versionTag, 'published-9');

  const latestRes = await flowRepo.getFlowConfiguration('f1', { versionMode: 'LATEST' });
  assert.equal(latestRes.resolvedMode, 'LATEST');
  assert.equal(latestRes.resolvedCommitVersion, '10.0');
  assert.equal(latestRes.configuration.versionTag, 'latest-10');

  const ivrRes = await flowRepo.listIvrDnisMappings();
  assert.equal(ivrRes.accessDenied, true);
  assert.deepEqual(ivrRes.byFlowId, {});
});

test('dependencyRepository falls back across candidate versions on 404 and degrades cleanly to NOT_INDEXED when unindexed', async () => {
  // Case 1: draft version 10.0 returns 404, published version 9.0 succeeds
  const hostApiFallback = {
    getActiveClient: () => ({ key: 'c_fallback', region: 'mypurecloud.ie' }),
    request: async (_method, reqPath, { query } = {}) => {
      if (reqPath === '/api/v2/architect/dependencytracking/consumedresources') {
        if (query.version === '10.0' || query.version === '10') {
          const err = new Error('Could not find the dependency object with specified ID and version.');
          err.status = 404;
          throw err;
        }
        if (query.version === '9.0') {
          return {
            entities: [
              { id: 'q-1', name: 'Queue_Fallback', type: 'QUEUE', deleted: false }
            ]
          };
        }
      }
      if (reqPath === '/api/v2/routing/queues') return { entities: [] };
      return { entities: [] };
    }
  };
  const gw1 = createGenesysGateway({ hostApi: hostApiFallback });
  const depRepo1 = createDependencyRepository(gw1, createFlowRepository(gw1));
  const res1 = await depRepo1.resolveDependencyGraph({
    rootFlowMeta: {
      id: 'flow-draft',
      name: 'Draft_Flow',
      type: 'inboundcall',
      publishedVersion: { id: '9.0', commitVersion: '9.0' },
      checkedInVersion: { id: '10.0', commitVersion: '10.0' }
    },
    rootVersion: '10.0'
  });
  assert.equal(res1.dependencyGraph.degradedMode, false);
  assert.ok(res1.dependencyGraph.versionFallbackNote && res1.dependencyGraph.versionFallbackNote.includes('v9.0'));
  assert.ok(res1.dependencyGraph.nodes.some((n) => n.id === 'q-1'));

  // Case 2: all versions return 404 (never published / unindexed) -> degradedMode NOT_INDEXED + fallbackRefs parsed
  const hostApiNotIndexed = {
    getActiveClient: () => ({ key: 'c_404', region: 'mypurecloud.ie' }),
    request: async (_method, reqPath) => {
      if (reqPath === '/api/v2/architect/dependencytracking/consumedresources') {
        const err = new Error('Could not find the dependency object with specified ID and version.');
        err.status = 404;
        throw err;
      }
      if (reqPath === '/api/v2/routing/queues') return { entities: [] };
      return {};
    }
  };
  const gw2 = createGenesysGateway({ hostApi: hostApiNotIndexed });
  const depRepo2 = createDependencyRepository(gw2, createFlowRepository(gw2));
  const res2 = await depRepo2.resolveDependencyGraph({
    rootFlowMeta: {
      id: 'flow-never-pub',
      name: 'Never_Published',
      type: 'inboundcall',
      publishedVersion: null,
      checkedInVersion: { id: '1.0', commitVersion: '1.0' }
    },
    rootVersion: '1.0',
    fallbackRefs: [{ type: 'QUEUE', id: 'q-from-json', name: 'Queue_JSON' }]
  });
  assert.equal(res2.dependencyGraph.degradedMode, true);
  assert.equal(res2.dependencyGraph.degradedReason, 'NOT_INDEXED');
  assert.ok(res2.dependencyGraph.nodes.some((n) => n.id === 'q-from-json' && n.source === 'CONFIG_PARSE'));
});

