import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { normalizeFlowConfig } from '../../src/modules/flow-inspector/engine/configNormalizer.js';
import { buildControlFlowGraph } from '../../src/modules/flow-inspector/engine/cfgBuilder.js';
import { mergeDependencies } from '../../src/modules/flow-inspector/engine/dependencyMerger.js';
import { runRules } from '../../src/modules/flow-inspector/engine/ruleRunner.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const inboundFixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/inbound-complex.json'), 'utf8'));
const cmAuthFixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/common-module-auth.json'), 'utf8'));

test('configNormalizer parses defensively without throwing on malformed or unknown payloads', () => {
  const emptyNorm = normalizeFlowConfig(null, { id: 'f1', name: 'Empty' });
  assert.equal(emptyNorm.entryNodeId, null);
  assert.ok(emptyNorm.parseWarnings.some((w) => w.code === 'INVALID_CONFIG_PAYLOAD'));

  const norm = normalizeFlowConfig(inboundFixture.configuration, inboundFixture.flowMeta);
  assert.equal(norm.entryNodeId, 'menu-main');
  assert.ok(norm.parseWarnings.some((w) => w.code === 'UNKNOWN_ACTION_TYPE'));
  assert.ok(norm.referencedResources.some((r) => r.type === 'USERPROMPT' && r.id === 'prompt-welcome-uuid'));
  assert.ok(norm.dynamicLookups.some((d) => d.fn === 'FindQueue'));

  // Output binding from CallDataAction writes Flow.CustomerTier
  const tierVar = norm.variables.find((v) => v.name === 'Flow.CustomerTier');
  assert.ok(tierVar && tierVar.writes >= 1 && tierVar.reads >= 1);
});

test('cfgBuilder respects disabled choices, identifies unreachable containers, and detects internal cycles', () => {
  const norm = normalizeFlowConfig(inboundFixture.configuration, inboundFixture.flowMeta);
  const cfg = buildControlFlowGraph(norm);

  assert.equal(cfg.reachabilityComplete, true);
  assert.ok(cfg.reachableContainerIds.has('menu-main'));
  assert.ok(cfg.reachableContainerIds.has('task-auth'));

  const unreachableIds = new Set(cfg.unreachableContainers.map((c) => c.id));
  assert.ok(unreachableIds.has('task-orphan'));
  assert.ok(unreachableIds.has('task-disabled-only'), 'container reachable only via disabled choice must be flagged unreachable');
  assert.ok(cfg.internalCycles.length >= 1, 'Task_LoopA <-> Task_LoopB cycle must be detected');
});

test('ruleRunner evaluates all quality gate rules cleanly without false positives on CommonModule custom outputs or input vars', () => {
  const rootNorm = normalizeFlowConfig(inboundFixture.configuration, inboundFixture.flowMeta);
  const rootCfg = buildControlFlowGraph(rootNorm);

  const cmNorm = normalizeFlowConfig(cmAuthFixture.configuration, cmAuthFixture.flowMeta);
  const cmCfg = buildControlFlowGraph(cmNorm);

  const depGraph = {
    rootFlowId: rootNorm.meta.id,
    degradedMode: false,
    maxDepthReached: false,
    nodes: [
      { key: 'INBOUNDCALLFLOW:flow-inbound-main-uuid', id: 'flow-inbound-main-uuid', name: 'Inbound_Main_IT', type: 'INBOUNDCALLFLOW', depth: 0, deleted: false, updatedStale: false, source: 'API' },
      { key: 'DATATABLE:dt-deleted-uuid', id: 'dt-deleted-uuid', name: 'VIP_Routing_Table', type: 'DATATABLE', depth: 1, deleted: true, updatedStale: false, source: 'API' },
      { key: 'DATAACTION:da-crm-uuid', id: 'da-crm-uuid', name: 'CRM_GetCustomer', type: 'DATAACTION', depth: 1, deleted: false, updatedStale: true, source: 'API' }
    ],
    edges: [
      { from: 'INBOUNDCALLFLOW:flow-inbound-main-uuid', to: 'DATATABLE:dt-deleted-uuid', relation: 'CONSUMES' }
    ],
    cycles: [['COMMONMODULEFLOW:cm-auth-uuid', 'COMMONMODULEFLOW:cm-cycle-b-uuid', 'COMMONMODULEFLOW:cm-auth-uuid']],
    updatedConsumerFlowIds: ['flow-inbound-main-uuid']
  };

  const { mergedGraph } = mergeDependencies({
    dependencyGraph: depGraph,
    rootFlow: rootNorm,
    subFlows: [{ depth: 1, objectType: 'COMMONMODULEFLOW', normalizedFlow: cmNorm }]
  });

  const promptsById = {
    'prompt-welcome-uuid': {
      id: 'prompt-welcome-uuid',
      name: 'Welcome',
      resources: [{ language: 'it-it', mediaUri: '', ttsString: '' }]
    }
  };

  const { findings, qualityGate } = runRules({
    rootFlow: rootNorm,
    rootFlowMeta: inboundFixture.flowMeta,
    rootCfg,
    subFlows: [{ depth: 1, objectType: 'COMMONMODULEFLOW', flowMeta: cmAuthFixture.flowMeta, normalizedFlow: cmNorm, cfg: cmCfg }],
    mergedGraph,
    promptsById
  });

  const ruleIds = new Set(findings.map((f) => f.ruleId));
  assert.ok(ruleIds.has('DEP_DELETED_RESOURCE'));
  assert.ok(ruleIds.has('DEP_CYCLIC_MODULE'));
  assert.ok(ruleIds.has('ACTION_MISSING_ERROR_PATH'));
  assert.ok(ruleIds.has('FLOW_UNREACHABLE_CONTAINER'));
  assert.ok(ruleIds.has('DEP_UPDATED_STALE'));
  assert.ok(ruleIds.has('FLOW_DRAFT_OR_LOCKED'));
  assert.ok(ruleIds.has('VAR_UNUSED_OR_READ_ONLY'));
  assert.ok(ruleIds.has('HARDCODED_GUID_IN_EXPR'));
  assert.ok(ruleIds.has('DYNAMIC_LOOKUP_UNTRACKED'));
  assert.ok(ruleIds.has('PROMPT_NO_AUDIO_OR_TTS'));
  assert.ok(ruleIds.has('CFG_INTERNAL_CYCLE'));

  // Verify DataTableLookup Not Found empty is NOT flagged as missing error path when failure is handled
  const dtErrorFindings = findings.filter((f) => f.ruleId === 'ACTION_MISSING_ERROR_PATH' && f.location.nodeId === 'act-dt-vip');
  assert.equal(dtErrorFindings.length, 0);

  // Verify CallCommonModule with custom outputs (no failure output) is NOT flagged as missing error path
  const cmErrorFindings = findings.filter((f) => f.ruleId === 'ACTION_MISSING_ERROR_PATH' && f.location.nodeId === 'act-cm-1');
  assert.equal(cmErrorFindings.length, 0);

  // Verify Common Module input variable is NOT flagged as read without write
  const inputVarFindings = findings.filter((f) => f.ruleId === 'VAR_UNUSED_OR_READ_ONLY' && f.title.includes('Flow.CustomerIdInput'));
  assert.equal(inputVarFindings.length, 0);

  assert.equal(qualityGate.verdict, 'FAIL');
  assert.equal(qualityGate.blockers, 3);
  assert.ok(findings.some((f) => f.ruleId === 'ACTION_MISSING_ERROR_PATH' && f.location.nodeId === 'act-acd-1' && f.severity === 'WARNING'));
});

test('FLOW_DRAFT_OR_LOCKED compares commitVersion numerically (10.0 == 10.0, 10.0 > 9.0)', () => {
  const meta10Synced = {
    id: 'f-sync',
    name: 'Synced_Flow',
    type: 'inboundcall',
    publishedVersion: { id: 'v10', commitVersion: '10.0' },
    checkedInVersion: { id: 'v10', commitVersion: '10.0' }
  };
  const norm = normalizeFlowConfig({ initialSequence: 't1', flowSequenceItemList: [{ id: 't1', __type: 'Task', name: 'Start', actionList: [] }] }, meta10Synced);
  const cfg = buildControlFlowGraph(norm);
  const { findings } = runRules({
    rootFlow: norm,
    rootFlowMeta: meta10Synced,
    rootCfg: cfg,
    mergedGraph: { rootFlowId: 'f-sync', nodes: [], edges: [], cycles: [] }
  });
  assert.equal(findings.some((f) => f.ruleId === 'FLOW_DRAFT_OR_LOCKED'), false);
});

test('configNormalizer and cfgBuilder handle real Genesys Cloud Architect latestconfiguration structures accurately', () => {
  const realShapeConfig = {
    initialSequence: 'task-main',
    errorHandling: { taskReference: 'task-err', taskReferenceName: 'Error Handling' },
    variables: [
      { name: 'Flow.InitializedPrompt', __type: 'StringVariable', initialValue: { config: { lit: { text: 'Hello' } }, text: 'Hello' } },
      { name: 'Flow.DigitOut', __type: 'StringVariable', initialValue: { config: { emp: { text: '' } }, text: '' } },
      { name: 'Flow.AttrTarget', __type: 'StringVariable', initialValue: { config: { emp: { text: '' } }, text: '' } }
    ],
    flowSequenceItemList: [
      {
        id: 'task-main',
        __type: 'Task',
        name: 'Main',
        startAction: 'act-collect',
        actionList: [
          {
            id: 'act-jump-menu',
            __type: 'TransferMenuAction',
            name: 'Go to Menu',
            menuReference: 'menu-sub'
          },
          {
            id: 'act-collect',
            __type: 'CollectInputAction',
            name: 'Collect',
            nextAction: 'act-get-attr',
            resultData: { text: 'Flow.DigitOut' },
            paths: [
              { outputId: '__SUCCESS__', label: 'Success', nextActionId: 'act-get-attr' },
              { outputId: '__FAILURE__', label: 'Failure', nextActionId: 'act-jump-menu' }
            ]
          },
          {
            id: 'act-get-attr',
            __type: 'GetAttributesAction',
            name: 'GetAttr',
            nextAction: 'act-set-attr',
            variables: [{ variable: { text: 'ATTR_NAME' }, value: { text: 'Flow.AttrTarget' } }]
          },
          {
            id: 'act-set-attr',
            __type: 'SetAttributesAction',
            name: 'SetAttr',
            nextAction: 'act-acd',
            variables: [
              { variable: { text: 'OUT_1' }, expression: { text: 'Flow.DigitOut' } },
              { variable: { text: 'OUT_2' }, expression: { text: 'Flow.AttrTarget' } },
              { variable: { text: 'OUT_3' }, expression: { text: 'Flow.InitializedPrompt' } }
            ]
          },
          {
            id: 'act-acd',
            __type: 'TransferPureMatchAction',
            name: 'ACD Transfer',
            inQueueFlowId: 'iq-1',
            inQueueFlowName: 'IQ_Main',
            queues: [{ config: { lit: { val: '11111111-1111-4111-8111-111111111111', text: 'Q_Sales' } } }],
            paths: [{ outputId: '__FAILURE__', label: 'Failure' }]
          }
        ]
      },
      {
        id: 'menu-sub',
        __type: 'Menu',
        name: 'SubMenu',
        menuChoiceList: [
          { digit: 1, name: 'Opt 1', action: { id: 'mc-1', __type: 'TaskAction', taskReference: 'task-leaf' } }
        ]
      },
      {
        id: 'task-leaf',
        __type: 'Task',
        name: 'Leaf',
        startAction: 'act-leaf-disc',
        actionList: [{ id: 'act-leaf-disc', __type: 'DisconnectAction', name: 'Disc' }]
      },
      {
        id: 'task-err',
        __type: 'Task',
        name: 'Error Handling',
        startAction: 'act-err-disc',
        actionList: [{ id: 'act-err-disc', __type: 'DisconnectAction', name: 'ErrDisc' }]
      }
    ]
  };

  const norm = normalizeFlowConfig(realShapeConfig, { id: 'real-1', name: 'RealShape', type: 'inboundcall', publishedVersion: { id: '1.0', commitVersion: '1.0' }, checkedInVersion: { id: '1.0', commitVersion: '1.0' } });
  const cfg = buildControlFlowGraph(norm);
  assert.equal(norm.parseWarnings.length, 0);
  assert.equal(cfg.reachableContainerIds.size, 4, 'Main, SubMenu, Leaf, and Error Handling must all be reachable');
  assert.ok(norm.referencedResources.some((r) => r.type === 'INQUEUECALLFLOW' && r.id === 'iq-1'));
  assert.ok(norm.referencedResources.some((r) => r.type === 'QUEUE' && r.id === '11111111-1111-4111-8111-111111111111'));

  const { findings } = runRules({
    rootFlow: norm,
    rootFlowMeta: { id: 'real-1', name: 'RealShape', type: 'inboundcall', publishedVersion: { id: '1.0', commitVersion: '1.0' }, checkedInVersion: { id: '1.0', commitVersion: '1.0' } },
    rootCfg: cfg,
    mergedGraph: { rootFlowId: 'real-1', nodes: [], edges: [], cycles: [] }
  });
  assert.equal(findings.some((f) => f.ruleId === 'VAR_UNUSED_OR_READ_ONLY'), false, 'DigitOut, AttrTarget, and InitializedPrompt must all count as written+read');
  assert.equal(findings.some((f) => f.ruleId === 'ACTION_MISSING_ERROR_PATH' && f.location.nodeId === 'act-acd'), true);

  // GetAttributesAction using entry.expression (mode: 2) + DataAction pass-through via nextAction
  const passThroughCfg = {
    initialSequence: 't1',
    flowSequenceItemList: [
      {
        id: 't1',
        __type: 'Task',
        name: 'Main',
        startAction: 'g1',
        actionList: [
          {
            id: 'g1',
            __type: 'GetAttributesAction',
            nextAction: 'da1',
            variables: [{ variable: { text: 'ATTR_A' }, expression: { text: 'Task.FromAttr', uiMetaData: { mode: 2 }, config: { ref: { text: 'Task.FromAttr' } } } }]
          },
          {
            id: 'da1',
            __type: 'DataAction',
            name: 'EnrichOptional',
            nextAction: 's1',
            paths: [
              { outputId: '__SUCCESS__', label: 'Success' },
              { outputId: '__FAILURE__', label: 'Failure' },
              { outputId: '__TIMEOUT__', label: 'Timeout' }
            ]
          },
          {
            id: 's1',
            __type: 'SetAttributesAction',
            variables: [{ variable: { text: 'OUT_A' }, expression: { text: 'Task.FromAttr' } }]
          }
        ]
      }
    ]
  };
  const ptNorm = normalizeFlowConfig(passThroughCfg, { id: 'pt-1', name: 'PassThrough', type: 'inboundcall', publishedVersion: { id: '1.0', commitVersion: '1.0' }, checkedInVersion: { id: '1.0', commitVersion: '1.0' } });
  const ptRes = runRules({
    rootFlow: ptNorm,
    rootFlowMeta: { id: 'pt-1', name: 'PassThrough', type: 'inboundcall', publishedVersion: { id: '1.0', commitVersion: '1.0' }, checkedInVersion: { id: '1.0', commitVersion: '1.0' } },
    rootCfg: buildControlFlowGraph(ptNorm),
    mergedGraph: { rootFlowId: 'pt-1', nodes: [], edges: [], cycles: [] }
  });
  assert.equal(ptRes.findings.length, 0, 'Pass-through DataAction + GetAttributesAction(expression) should yield zero false findings');
});
