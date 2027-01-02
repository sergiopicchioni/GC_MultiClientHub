import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createInitialState } from '../../src/modules/flow-inspector/state/store.js';
import { normalizeFlowConfig } from '../../src/modules/flow-inspector/engine/configNormalizer.js';
import { buildControlFlowGraph } from '../../src/modules/flow-inspector/engine/cfgBuilder.js';
import { runRules } from '../../src/modules/flow-inspector/engine/ruleRunner.js';
import { renderFlowCatalogPanel } from '../../src/modules/flow-inspector/ui/components/FlowCatalogPanel.js';
import { renderQualityGateSummary } from '../../src/modules/flow-inspector/ui/components/QualityGateSummary.js';
import { renderDependencyGraphView } from '../../src/modules/flow-inspector/ui/components/DependencyGraphView.js';
import { renderDependencyTableView } from '../../src/modules/flow-inspector/ui/components/DependencyTableView.js';
import { renderFlowStructureView } from '../../src/modules/flow-inspector/ui/components/FlowStructureView.js';
import { renderRawJsonModal } from '../../src/modules/flow-inspector/ui/components/RawJsonModal.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const inboundFixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/inbound-complex.json'), 'utf8'));

test('all Flow Inspector UI view components render cleanly without runtime errors (including degradedMode and RawJsonModal)', () => {
  const rootFlow = normalizeFlowConfig(inboundFixture.configuration, inboundFixture.flowMeta, {
    linkedDnis: ['+390212345678'],
    versionMode: 'LATEST',
    analyzedVersion: '10.0'
  });
  const rootCfg = buildControlFlowGraph(rootFlow);
  const dependencyGraph = {
    rootFlowId: rootFlow.meta.id,
    degradedMode: true,
    maxDepthReached: false,
    nodes: [
      { key: 'INBOUNDCALLFLOW:flow-inbound-main-uuid', id: 'flow-inbound-main-uuid', name: 'Inbound_Main_IT', type: 'INBOUNDCALLFLOW', depth: 0, deleted: false, updatedStale: false, source: 'API' },
      { key: 'DATATABLE:dt-deleted-uuid', id: 'dt-deleted-uuid', name: 'VIP_Routing_Table', type: 'DATATABLE', depth: 1, deleted: true, updatedStale: false, source: 'CONFIG_PARSE' }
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
    mergedGraph: dependencyGraph
  });

  const state = {
    ...createInitialState(),
    activeClient: { key: 'c1', clientName: 'TestOrg', region: 'mypurecloud.ie' },
    flows: [inboundFixture.flowMeta],
    ivrsByFlowId: { [inboundFixture.flowMeta.id]: { dnis: ['+390212345678'], ivrs: [] } },
    selectedFlowId: rootFlow.meta.id,
    selectedDepNodeKey: 'DATATABLE:dt-deleted-uuid',
    selectedStructureFlowId: rootFlow.meta.id,
    selectedStructureNodeId: 'act-data-crm',
    rawModalOpen: true,
    rawModalSearch: 'CallDataAction',
    auditResult: {
      rootFlow,
      rootCfg,
      subFlows: [],
      dependencyGraph,
      findings,
      qualityGate,
      versionMode: 'LATEST',
      analyzedAt: '2027-01-02T20:00:00.000Z'
    }
  };

  const catalogHtml = renderFlowCatalogPanel(state);
  assert.ok(catalogHtml.includes('Inbound_Main_IT'));
  assert.ok(catalogHtml.includes('1 DNIS'));

  const qgHtml = renderQualityGateSummary(state);
  assert.ok(qgHtml.includes('Modalità Degradata'));
  assert.ok(qgHtml.includes('FAIL'));

  const graphHtml = renderDependencyGraphView(state);
  assert.ok(graphHtml.includes('<svg'));
  assert.ok(graphHtml.includes('VIP_Routing_Table'));
  assert.ok(graphHtml.includes('Usato anche da...'));

  const tableHtml = renderDependencyTableView(state);
  assert.ok(tableHtml.includes('ELIMINATA'));

  const structHtml = renderFlowStructureView(state);
  assert.ok(structHtml.includes('GetCustomerCRM'));
  assert.ok(structHtml.includes('Visualizza JSON Raw'));

  const modalHtml = renderRawJsonModal(state);
  assert.ok(modalHtml.includes('righe corrispondenti'));
  assert.ok(modalHtml.includes('CallDataAction'));
});
