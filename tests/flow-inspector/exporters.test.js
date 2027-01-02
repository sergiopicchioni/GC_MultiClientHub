import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { normalizeFlowConfig } from '../../src/modules/flow-inspector/engine/configNormalizer.js';
import { buildControlFlowGraph } from '../../src/modules/flow-inspector/engine/cfgBuilder.js';
import { runRules } from '../../src/modules/flow-inspector/engine/ruleRunner.js';
import { exportMarkdownReport } from '../../src/modules/flow-inspector/exporters/markdownExporter.js';
import { exportDependenciesCsv } from '../../src/modules/flow-inspector/exporters/csvExporter.js';
import { exportMermaidDiagram } from '../../src/modules/flow-inspector/exporters/mermaidExporter.js';
import { exportJsonSnapshot, compareSnapshots } from '../../src/modules/flow-inspector/exporters/jsonSnapshotExporter.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const inboundFixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/inbound-complex.json'), 'utf8'));

test('all 4 exporters produce valid outputs and snapshot anonymization redacts sensitive fields', () => {
  const rootFlow = normalizeFlowConfig(inboundFixture.configuration, inboundFixture.flowMeta, {
    linkedDnis: ['+390212345678'],
    versionMode: 'LATEST',
    analyzedVersion: '10.0'
  });
  const rootCfg = buildControlFlowGraph(rootFlow);
  const mergedGraph = {
    rootFlowId: rootFlow.meta.id,
    degradedMode: false,
    maxDepthReached: false,
    nodes: [
      { key: 'INBOUNDCALLFLOW:flow-inbound-main-uuid', id: 'flow-inbound-main-uuid', name: 'Inbound_Main_IT', type: 'INBOUNDCALLFLOW', depth: 0, deleted: false, updatedStale: false, source: 'API' },
      { key: 'DATATABLE:dt-deleted-uuid', id: 'dt-deleted-uuid', name: '=DangerousFormula', type: 'DATATABLE', depth: 1, deleted: true, updatedStale: false, source: 'API' }
    ],
    edges: [
      { from: 'INBOUNDCALLFLOW:flow-inbound-main-uuid', to: 'DATATABLE:dt-deleted-uuid', relation: 'CONSUMES' }
    ],
    cycles: []
  };

  const { findings, qualityGate } = runRules({
    rootFlow,
    rootFlowMeta: inboundFixture.flowMeta,
    rootCfg,
    mergedGraph
  });

  const auditResult = {
    rootFlow,
    rootCfg,
    subFlows: [],
    dependencyGraph: mergedGraph,
    findings,
    qualityGate,
    versionMode: 'LATEST',
    analyzedAt: '2027-01-02T20:00:00.000Z'
  };

  const clientInfo = { key: 'prod_it', clientName: 'Acme Corp', env: 'PROD', region: 'mypurecloud.ie' };

  const md = exportMarkdownReport(auditResult, clientInfo);
  assert.ok(md.includes('# Sanity Check Report'));
  assert.ok(md.includes('Checklist Dipendenze Pre-Rilascio'));

  const csv = exportDependenciesCsv(auditResult);
  assert.ok(csv.startsWith('\uFEFF'));
  assert.ok(csv.includes("\"'=DangerousFormula\""), 'CSV must guard against Excel formula injection');

  const mmd = exportMermaidDiagram(auditResult);
  assert.ok(mmd.includes('flowchart LR'));
  assert.ok(mmd.includes('flowchart TD'));

  const rawJson = exportJsonSnapshot(auditResult, clientInfo, { anonymize: false });
  const anonJson = exportJsonSnapshot(auditResult, clientInfo, { anonymize: true });
  const parsedRaw = JSON.parse(rawJson);
  const parsedAnon = JSON.parse(anonJson);

  assert.equal(parsedRaw.client.clientName, 'Acme Corp');
  assert.notEqual(parsedAnon.client.clientName, 'Acme Corp');
  assert.ok(!anonJson.includes('+390212345678'));
  assert.ok(!anonJson.includes('Mario Rossi'));

  const diff = compareSnapshots(parsedRaw, {
    dependencyGraph: { nodes: [] }
  });
  assert.equal(diff.onlyInA.length, 2);
});
