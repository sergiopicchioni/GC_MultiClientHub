/**
 * Defensive normalizer converting Genesys Cloud Architect raw flow JSON
 * (latestconfiguration or versions/{id}/configuration) into the canonical NormalizedFlow IR.
 * Never throws on missing, partial, or unknown fields; captures parseWarnings instead.
 */

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const VAR_REF_RE = /\b(Flow|Task|State|Call|System|Session|Message|Email|Chat)\.[A-Za-z_][A-Za-z0-9_]*/g;
const DYNAMIC_LOOKUP_RE = /\b(FindQueue|FindUserPrompt|FindSystemPrompt|FindDataTable|FindSkill|FindLanguageSkill|FindScheduleGroup|FindEmergencyGroup|FindGroup|FindUser|FindWrapupCode)\s*\(\s*([^)]*)\)/gi;

const ACTION_TYPE_ALIASES = {
  CallDataAction: 'CallDataAction',
  CallData: 'CallDataAction',
  DataAction: 'CallDataAction',
  DataTableLookupAction: 'DataTableLookup',
  DataTableLookup: 'DataTableLookup',
  CallCommonModuleAction: 'CallCommonModule',
  CallCommonModule: 'CallCommonModule',
  TransferToAcdAction: 'TransferToAcd',
  TransferToAcd: 'TransferToAcd',
  TransferToNumberAction: 'TransferToNumber',
  TransferToNumber: 'TransferToNumber',
  TransferToUserAction: 'TransferToUser',
  TransferToUser: 'TransferToUser',
  TransferToFlowAction: 'TransferToFlow',
  TransferToFlow: 'TransferToFlow',
  TransferToGroupAction: 'TransferToGroup',
  TransferToVoicemailAction: 'TransferToVoicemail',
  DecisionAction: 'Decision',
  Decision: 'Decision',
  SwitchAction: 'Switch',
  Switch: 'Switch',
  LoopAction: 'Loop',
  Loop: 'Loop',
  ExitLoopAction: 'ExitLoop',
  UpdateVariableAction: 'UpdateData',
  UpdateDataAction: 'UpdateData',
  SetVariableAction: 'UpdateData',
  UpdateData: 'UpdateData',
  SetParticipantDataAction: 'SetParticipantData',
  GetParticipantDataAction: 'GetParticipantData',
  TransferTaskAction: 'JumpToTask',
  JumpToTaskAction: 'JumpToTask',
  JumpToTask: 'JumpToTask',
  CallTaskAction: 'CallTask',
  CallTask: 'CallTask',
  TaskAction: 'JumpToTask',
  JumpToMenuAction: 'JumpToMenu',
  JumpToMenu: 'JumpToMenu',
  ChangeStateAction: 'ChangeState',
  ChangeState: 'ChangeState',
  MenuAction: 'Menu',
  Menu: 'Menu',
  PlayAudioAction: 'PlayAudio',
  PlayAudio: 'PlayAudio',
  CommunicateAction: 'Communicate',
  Communicate: 'Communicate',
  CollectInputAction: 'CollectInput',
  GetInputAction: 'CollectInput',
  CollectInput: 'CollectInput',
  DisconnectAction: 'Disconnect',
  Disconnect: 'Disconnect',
  EndTaskAction: 'EndTask',
  EndTask: 'EndTask',
  EndFlowAction: 'EndFlow',
  EndFlow: 'EndFlow',
  ReturnToAgentAction: 'ReturnToAgent',
  WaitForInputAction: 'WaitForInput',
  AskForIntentAction: 'AskForIntent',
  AskForNLUIntentAction: 'AskForNLUIntent',
  AskForSlotAction: 'AskForSlot',
  AskForBooleanAction: 'AskForBoolean',
  DigitalMenuAction: 'DigitalMenu',
  SendResponseAction: 'SendResponse',
  SendAutoReplyAction: 'SendAutoReply',
  CreateCallbackAction: 'CreateCallback',
  SetScreenPopAction: 'SetScreenPop',
  HoldMusicAction: 'HoldMusic',
  FlushAudioAction: 'FlushAudio',
  ExitBotFlowAction: 'ExitBotFlow',
  SetLanguageAction: 'SetLanguage',
  SetFlowOutcomeAction: 'SetFlowOutcome',
  InitializeFlowOutcomeAction: 'InitializeFlowOutcome',
  FindQueueAction: 'FindQueue',
  FindUserAction: 'FindUser',
  FindSkillAction: 'FindSkill',
  FindGroupAction: 'FindGroup',
  EvaluateScheduleGroupAction: 'EvaluateScheduleGroup',
  CheckEmergencyGroupAction: 'CheckEmergencyGroup'
};

const TERMINAL_ACTION_TYPES = new Set([
  'Disconnect',
  'EndTask',
  'EndFlow',
  'JumpToTask',
  'JumpToMenu',
  'ChangeState',
  'TransferToFlow',
  'TransferToVoicemail'
]);

function normalizeActionType(rawType) {
  if (!rawType || typeof rawType !== 'string') return 'Unknown';
  const cleaned = rawType.trim();
  if (ACTION_TYPE_ALIASES[cleaned]) return ACTION_TYPE_ALIASES[cleaned];
  if (cleaned.endsWith('Action') && ACTION_TYPE_ALIASES[cleaned.slice(0, -6)]) {
    return ACTION_TYPE_ALIASES[cleaned.slice(0, -6)];
  }
  return 'Unknown';
}

function normalizeBranchName(rawName, outputId) {
  const src = String(rawName || outputId || '').trim();
  const lower = src.toLowerCase();
  if (lower.includes('failure') || lower === '__failure__' || lower === 'error') return 'failure';
  if (lower.includes('timeout') || lower === '__timeout__') return 'timeout';
  if (lower.includes('not found') || lower === 'notfound' || lower === '__not_found__') return 'notFound';
  if (lower === 'found' || lower === '__found__') return 'found';
  if (lower.includes('success') || lower === '__success__') return 'success';
  if (lower === 'yes' || lower === '__yes__') return 'yes';
  if (lower === 'no' || lower === '__no__') return 'no';
  if (lower.includes('maxnoinputs') || lower.includes('max no inputs')) return 'maxNoInputs';
  if (lower.includes('maxnomatches') || lower.includes('max no matches')) return 'maxNoMatches';
  if (lower === 'default' || lower === '__default__') return 'default';
  if (lower === 'loop' || lower === '__loop__') return 'loop';
  return src || 'default';
}

function extractExpressionsAndResources(value, pathPrefix = '', out = null, visited = new Set()) {
  const acc = out || {
    expressions: [],
    resources: [],
    prompts: [],
    dynamicLookups: [],
    readVars: new Set(),
    writeVars: new Set()
  };

  if (value === null || value === undefined) return acc;

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return acc;
    let m;
    VAR_REF_RE.lastIndex = 0;
    while ((m = VAR_REF_RE.exec(trimmed)) !== null) {
      acc.readVars.add(m[0]);
    }
    DYNAMIC_LOOKUP_RE.lastIndex = 0;
    while ((m = DYNAMIC_LOOKUP_RE.exec(trimmed)) !== null) {
      acc.dynamicLookups.push({
        fn: m[1],
        arg: m[2]?.trim() || '',
        field: pathPrefix,
        raw: trimmed
      });
    }
    return acc;
  }

  if (typeof value !== 'object') return acc;
  if (visited.has(value)) return acc;
  visited.add(value);

  if (Array.isArray(value)) {
    value.forEach((item, idx) => extractExpressionsAndResources(item, `${pathPrefix}[${idx}]`, acc, visited));
    return acc;
  }

  // Skip purely visual Architect UI coordinates/metadata
  if (pathPrefix.endsWith('uiMetaData')) return acc;

  // Prompt reference object observed in Architect latestconfiguration: { type: 'pmt', id/val, name/text }
  if (value.type === 'pmt') {
    const rawName = typeof value.name === 'string'
      ? value.name
      : (typeof value.text === 'string' ? value.text : '');
    const promptId = typeof value.id === 'string'
      ? value.id
      : (typeof value.val === 'string' && (UUID_RE.test(value.val) || /^Prompt\./i.test(rawName)) ? value.val : null);
    const promptName = rawName.replace(/^Prompt\./i, '').trim();
    if (promptId || promptName) {
      acc.prompts.push({
        type: 'USERPROMPT',
        id: promptId || promptName,
        name: promptName || promptId || 'Prompt'
      });
      acc.resources.push({
        type: 'USERPROMPT',
        id: promptId || promptName,
        name: promptName || promptId || 'Prompt'
      });
    }
  }

  // Expression object with .text (Architect expression container)
  if (typeof value.text === 'string' && (pathPrefix.includes('expression') || value.type === 'exp' || 'operands' in value || 'isUserInput' in value || 'metaData' in value || 'text' in value)) {
    const exprText = value.text.trim();
    if (exprText && !pathPrefix.endsWith('.name')) {
      acc.expressions.push({ field: pathPrefix || 'expression', raw: exprText });
    }
  }

  // Explicit expression string fields
  if (typeof value.expression === 'string' && value.expression.trim()) {
    acc.expressions.push({ field: `${pathPrefix}.expression`, raw: value.expression.trim() });
  }

  // Resource references commonly present in actions
  const resourceKeys = [
    ['queue', 'QUEUE'],
    ['targetQueue', 'QUEUE'],
    ['dataAction', 'DATAACTION'],
    ['action', 'DATAACTION'],
    ['dataTable', 'DATATABLE'],
    ['commonModule', 'COMMONMODULEFLOW'],
    ['targetCommonModule', 'COMMONMODULEFLOW'],
    ['flow', 'INBOUNDCALLFLOW'],
    ['targetFlow', 'INBOUNDCALLFLOW'],
    ['inQueueFlow', 'INQUEUECALLFLOW'],
    ['scheduleGroup', 'SCHEDULEGROUP'],
    ['emergencyGroup', 'EMERGENCYGROUP'],
    ['prompt', 'USERPROMPT'],
    ['userPrompt', 'USERPROMPT'],
    ['botFlow', 'BOTFLOW'],
    ['digitalBotFlow', 'DIGITALBOTFLOW'],
    ['script', 'SCRIPT'],
    ['skill', 'SKILL'],
    ['wrapupCode', 'WRAPUPCODE']
  ];

  for (const [key, resType] of resourceKeys) {
    const ref = value[key];
    if (ref && typeof ref === 'object' && !Array.isArray(ref)) {
      const refId = ref.id || ref.guid || ref.resourceId || null;
      const refName = ref.name || ref.text || null;
      if (refId || refName) {
        acc.resources.push({
          type: resType,
          id: String(refId || refName),
          name: String(refName || refId)
        });
      }
    }
  }

  // Variable assignment / output bindings
  if (Array.isArray(value.statements)) {
    for (const stmt of value.statements) {
      if (!stmt || typeof stmt !== 'object') continue;
      const targetVar = stmt.variable?.name || stmt.variable?.text || stmt.variableName || (typeof stmt.variable === 'string' ? stmt.variable : null);
      if (targetVar && typeof targetVar === 'string') {
        acc.writeVars.add(targetVar.trim());
      }
      if (stmt.value !== undefined) {
        extractExpressionsAndResources(stmt.value, `${pathPrefix}.statements.value`, acc, visited);
      }
    }
  }

  if (typeof value.variableName === 'string' && value.variableName.trim()) {
    acc.writeVars.add(value.variableName.trim());
  }
  if (typeof value.targetVariable === 'string' && value.targetVariable.trim()) {
    acc.writeVars.add(value.targetVariable.trim());
  }
  if (typeof value.currentIndexVariable === 'string' && value.currentIndexVariable.trim()) {
    acc.writeVars.add(value.currentIndexVariable.trim());
  }
  if (value.indexVariable?.name || value.indexVariable?.text) {
    acc.writeVars.add(String(value.indexVariable.name || value.indexVariable.text).trim());
  }

  // Output bindings for DataAction / DataTableLookup / CommonModule / CollectInput
  for (const bindingKey of ['outputs', 'outputVariables', 'outputData', 'outputBindings', 'variableBindings', 'resultVariable', 'digitVariable', 'inputData']) {
    const bindings = value[bindingKey];
    if (!bindings) continue;
    if (bindingKey === 'resultVariable' || bindingKey === 'digitVariable') {
      const vName = typeof bindings === 'string' ? bindings : (bindings.name || bindings.text);
      if (vName) acc.writeVars.add(String(vName).trim());
    } else if (bindingKey !== 'inputData') {
      collectWriteTargets(bindings, acc.writeVars);
    }
  }

  for (const [k, v] of Object.entries(value)) {
    if (k === 'uiMetaData' || k === 'statements') continue;
    extractExpressionsAndResources(v, pathPrefix ? `${pathPrefix}.${k}` : k, acc, visited);
  }

  return acc;
}

function collectWriteTargets(node, writeSet, seen = new Set()) {
  if (!node || typeof node !== 'object' || seen.has(node)) return;
  seen.add(node);
  if (Array.isArray(node)) {
    node.forEach((item) => collectWriteTargets(item, writeSet, seen));
    return;
  }
  for (const candidateKey of ['variable', 'variableName', 'targetVariable', 'name', 'text']) {
    const val = node[candidateKey];
    if (typeof val === 'string' && /^(Flow|Task|State)\.[A-Za-z_][A-Za-z0-9_]*$/.test(val.trim())) {
      writeSet.add(val.trim());
    } else if (val && typeof val === 'object') {
      const nestedName = val.name || val.text;
      if (typeof nestedName === 'string' && /^(Flow|Task|State)\.[A-Za-z_][A-Za-z0-9_]*$/.test(nestedName.trim())) {
        writeSet.add(nestedName.trim());
      }
    }
  }
  for (const [k, v] of Object.entries(node)) {
    if (k === 'uiMetaData') continue;
    if (typeof v === 'string' && /^(Flow|Task|State)\.[A-Za-z_][A-Za-z0-9_]*$/.test(v.trim()) && (k.toLowerCase().includes('var') || k === 'value')) {
      writeSet.add(v.trim());
    } else if (v && typeof v === 'object') {
      collectWriteTargets(v, writeSet, seen);
    }
  }
}

function dedupeResources(list) {
  const seen = new Map();
  for (const item of list) {
    if (!item || !item.id) continue;
    const key = `${item.type}:${item.id}`;
    if (!seen.has(key)) {
      seen.set(key, item);
    }
  }
  return Array.from(seen.values());
}

/**
 * Normalizes a raw Genesys Cloud flow configuration into NormalizedFlow IR.
 */
export function normalizeFlowConfig(rawConfig, flowMeta = {}, extra = {}) {
  const parseWarnings = [];

  if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) {
    parseWarnings.push({
      code: 'INVALID_CONFIG_PAYLOAD',
      message: 'Configurazione JSON assente o in formato non valido.'
    });
    return {
      meta: {
        id: flowMeta.id || '',
        name: flowMeta.name || '(Sconosciuto)',
        type: String(flowMeta.type || 'INBOUNDCALL').toUpperCase(),
        division: flowMeta.division || null,
        publishedVersion: flowMeta.publishedVersion?.commitVersion || null,
        checkedInVersion: flowMeta.checkedInVersion?.commitVersion || null,
        analyzedVersion: extra.analyzedVersion || flowMeta.publishedVersion?.commitVersion || null,
        versionMode: extra.versionMode || 'LATEST',
        isLocked: Boolean(flowMeta.lockedUser || flowMeta.lockedBy),
        lockedBy: flowMeta.lockedUser?.name || flowMeta.lockedUser?.id || flowMeta.lockedBy || null,
        linkedDnis: extra.linkedDnis || []
      },
      entryNodeId: null,
      eventHandling: null,
      containers: [],
      nodes: [],
      variables: [],
      dynamicLookups: [],
      referencedResources: [],
      parseWarnings,
      rawConfig: rawConfig || {}
    };
  }

  const meta = {
    id: flowMeta.id || rawConfig.id || '',
    name: flowMeta.name || rawConfig.name || '(Flusso senza nome)',
    type: String(flowMeta.type || rawConfig.type || 'INBOUNDCALL').toUpperCase(),
    division: flowMeta.division || rawConfig.division || null,
    publishedVersion: flowMeta.publishedVersion?.commitVersion || null,
    checkedInVersion: flowMeta.checkedInVersion?.commitVersion || null,
    analyzedVersion: extra.analyzedVersion || flowMeta.checkedInVersion?.commitVersion || flowMeta.publishedVersion?.commitVersion || null,
    versionMode: extra.versionMode || 'LATEST',
    isLocked: Boolean(flowMeta.lockedUser || flowMeta.lockedBy || rawConfig.lockedUser),
    lockedBy: flowMeta.lockedUser?.name || flowMeta.lockedUser?.id || flowMeta.lockedBy || null,
    linkedDnis: Array.isArray(extra.linkedDnis) ? extra.linkedDnis : []
  };

  const rawContainers = [];
  if (Array.isArray(rawConfig.flowSequenceItemList)) {
    rawContainers.push(...rawConfig.flowSequenceItemList);
  } else {
    if (Array.isArray(rawConfig.menus)) rawContainers.push(...rawConfig.menus.map((m) => ({ ...m, __kindHint: 'MENU' })));
    if (Array.isArray(rawConfig.states)) rawContainers.push(...rawConfig.states.map((s) => ({ ...s, __kindHint: 'STATE' })));
    if (Array.isArray(rawConfig.tasks)) rawContainers.push(...rawConfig.tasks.map((t) => ({ ...t, __kindHint: 'TASK' })));
    if (Array.isArray(rawConfig.sequenceList)) rawContainers.push(...rawConfig.sequenceList);
  }

  if (rawContainers.length === 0) {
    parseWarnings.push({
      code: 'NO_CONTAINERS_FOUND',
      message: 'Nessun container (Task/State/Menu) trovato nella configurazione JSON.'
    });
  }

  const containers = [];
  const nodes = [];
  const allReadVars = new Set();
  const allWriteVars = new Set();
  const allDynamicLookups = [];
  const allResources = [];
  const varMap = new Map();

  const registerVar = (vObj, scopeDefault = 'Flow') => {
    if (!vObj || typeof vObj !== 'object') return;
    const name = vObj.name || vObj.variableName || vObj.id;
    if (!name || typeof name !== 'string') return;
    const trimmed = name.trim();
    const scope = trimmed.includes('.') ? trimmed.split('.')[0] : scopeDefault;
    if (!varMap.has(trimmed)) {
      varMap.set(trimmed, {
        name: trimmed,
        scope,
        dataType: vObj.type || vObj.dataType || 'unknown',
        isInput: Boolean(vObj.isInput || vObj.input || vObj.isInputToFlow || vObj.parameterType === 'INPUT'),
        isOutput: Boolean(vObj.isOutput || vObj.output || vObj.isOutputFromFlow || vObj.parameterType === 'OUTPUT'),
        reads: 0,
        writes: 0
      });
    } else if (vObj.isInput || vObj.input || vObj.isInputToFlow) {
      varMap.get(trimmed).isInput = true;
    }
  };

  if (Array.isArray(rawConfig.variableList)) {
    rawConfig.variableList.forEach((v) => registerVar(v, 'Flow'));
  }
  if (Array.isArray(rawConfig.variables)) {
    rawConfig.variables.forEach((v) => registerVar(v, 'Flow'));
  }

  const processAction = (rawAct, containerId, fallbackNextId = null, menuChoiceMeta = null, inheritedDisabled = false) => {
    if (!rawAct || typeof rawAct !== 'object') return null;
    const rawType = rawAct.__type || rawAct.type || rawAct.actionType || '';
    const actionType = normalizeActionType(rawType);
    const id = String(rawAct.id || `${containerId}::act-${nodes.length + 1}`);
    const name = String(rawAct.name || rawAct.title || actionType);
    const trackingId = rawAct.trackingId !== undefined && rawAct.trackingId !== null ? String(rawAct.trackingId) : null;
    const isDisabled = Boolean(inheritedDisabled || rawAct.disabled === true || rawAct.enabled === false);

    if (actionType === 'Unknown') {
      parseWarnings.push({
        code: 'UNKNOWN_ACTION_TYPE',
        nodeId: id,
        message: `Tipo azione sconosciuto (${rawType || 'assente'}) nel container ${containerId}.`
      });
    }

    const extracted = extractExpressionsAndResources(rawAct, '');
    extracted.readVars.forEach((v) => allReadVars.add(v));
    extracted.writeVars.forEach((v) => allWriteVars.add(v));
    allDynamicLookups.push(...extracted.dynamicLookups.map((dl) => ({ ...dl, nodeId: id, containerId })));
    const referencedResources = dedupeResources(extracted.resources);
    allResources.push(...referencedResources);

    // Build normalized outputs
    const outputs = [];
    const casesByRef = new Map();
    if (Array.isArray(rawAct.cases)) {
      for (const c of rawAct.cases) {
        if (c && c.referenceId) {
          casesByRef.set(String(c.referenceId), c);
        }
      }
    }

    if (Array.isArray(rawAct.paths) && rawAct.paths.length > 0) {
      for (const p of rawAct.paths) {
        if (!p || typeof p !== 'object') continue;
        const caseMatch = p.outputId ? casesByRef.get(String(p.outputId)) : null;
        const rawLabel = p.name || p.label || caseMatch?.name || p.outputId || 'default';
        const branch = normalizeBranchName(rawLabel, p.outputId);
        const pathDisabled = Boolean(p.disabled === true || p.enabled === false);
        const nextNodeId = p.nextActionId || p.nextAction || null;
        const inlineCount = Array.isArray(p.actionList) ? p.actionList.length : 0;

        outputs.push({
          branch,
          label: String(rawLabel),
          outputId: p.outputId ? String(p.outputId) : null,
          nextNodeId: nextNodeId ? String(nextNodeId) : null,
          targetContainerId: p.targetSequenceId || p.targetTaskId || null,
          isDisabled: pathDisabled,
          isEmpty: !nextNodeId && inlineCount === 0 && !p.targetSequenceId && !p.targetTaskId
        });

        // Recursively normalize inline actions inside a path if present
        if (Array.isArray(p.actionList) && p.actionList.length > 0) {
          p.actionList.forEach((subAct, subIdx) => {
            const subNext = p.actionList[subIdx + 1]?.id || null;
            const subNode = processAction(subAct, containerId, subNext, null, isDisabled || pathDisabled);
            if (subNode && subIdx === 0 && !nextNodeId) {
              outputs[outputs.length - 1].nextNodeId = subNode.id;
            }
          });
        }
      }
    } else if (Array.isArray(rawAct.outputs) && rawAct.outputs.length > 0) {
      for (const o of rawAct.outputs) {
        if (!o || typeof o !== 'object') continue;
        const rawLabel = o.name || o.label || o.branch || o.id || 'default';
        const nextNodeId = o.nextActionId || o.nextNodeId || o.nextAction || null;
        const inlineCount = Array.isArray(o.actionList) ? o.actionList.length : 0;
        outputs.push({
          branch: normalizeBranchName(rawLabel, o.id),
          label: String(rawLabel),
          outputId: o.id ? String(o.id) : null,
          nextNodeId: nextNodeId ? String(nextNodeId) : null,
          targetContainerId: o.targetSequenceId || o.targetTaskId || null,
          isDisabled: Boolean(o.disabled === true || o.enabled === false),
          isEmpty: o.isEmpty !== undefined ? Boolean(o.isEmpty) : (!nextNodeId && inlineCount === 0 && !o.targetSequenceId && !o.targetTaskId)
        });
      }
    }

    // Handle target jumps on JumpToTask / JumpToMenu / ChangeState / CallTask
    const targetRef =
      rawAct.targetTaskId ||
      rawAct.targetSequenceId ||
      rawAct.targetMenuId ||
      rawAct.targetStateId ||
      rawAct.targetTask?.id ||
      rawAct.targetMenu?.id ||
      rawAct.targetState?.id ||
      null;

    // Handle explicit nextAction or sequential fall-through
    const explicitNext = rawAct.nextActionId || rawAct.nextAction || null;
    const fallThroughNext = !TERMINAL_ACTION_TYPES.has(actionType) ? (explicitNext || fallbackNextId || null) : null;

    if (outputs.length === 0 && fallThroughNext) {
      outputs.push({
        branch: 'default',
        label: 'Next',
        outputId: null,
        nextNodeId: String(fallThroughNext),
        targetContainerId: null,
        isDisabled: false,
        isEmpty: false
      });
    }

    // Loop body inline actions
    if (Array.isArray(rawAct.loopSequence) && rawAct.loopSequence.length > 0) {
      rawAct.loopSequence.forEach((subAct, subIdx) => {
        const subNext = rawAct.loopSequence[subIdx + 1]?.id || null;
        const subNode = processAction(subAct, containerId, subNext, null, isDisabled);
        if (subNode && subIdx === 0) {
          outputs.push({
            branch: 'loop',
            label: 'Loop Body',
            outputId: '__LOOP__',
            nextNodeId: subNode.id,
            targetContainerId: null,
            isDisabled: false,
            isEmpty: false
          });
        }
      });
    }

    const node = {
      id,
      containerId,
      actionType,
      rawType,
      name,
      trackingId,
      isDisabled,
      isTerminal: TERMINAL_ACTION_TYPES.has(actionType),
      targetContainerId: targetRef ? String(targetRef) : null,
      fallThroughNodeId: fallThroughNext ? String(fallThroughNext) : null,
      menuChoice: menuChoiceMeta,
      outputs,
      referencedResources,
      expressions: extracted.expressions,
      dynamicLookups: extracted.dynamicLookups,
      raw: rawAct
    };

    nodes.push(node);
    return node;
  };

  for (let cIdx = 0; cIdx < rawContainers.length; cIdx++) {
    const rawC = rawContainers[cIdx];
    if (!rawC || typeof rawC !== 'object') continue;
    const containerId = String(rawC.id || `container-${cIdx + 1}`);
    const rawCType = String(rawC.__type || rawC.type || rawC.__kindHint || '').toUpperCase();
    const kind = rawCType.includes('MENU')
      ? 'MENU'
      : rawCType.includes('STATE')
        ? 'STATE'
        : 'TASK';

    const containerName = String(rawC.name || rawC.title || containerId);
    const trackingId = rawC.trackingId !== undefined && rawC.trackingId !== null ? String(rawC.trackingId) : null;

    if (Array.isArray(rawC.variableList)) {
      rawC.variableList.forEach((v) => registerVar(v, kind === 'STATE' ? 'State' : 'Task'));
    }

    const actionIds = [];
    const actionList = Array.isArray(rawC.actionList)
      ? rawC.actionList
      : Array.isArray(rawC.actions)
        ? rawC.actions
        : [];

    for (let aIdx = 0; aIdx < actionList.length; aIdx++) {
      const act = actionList[aIdx];
      const nextActId = actionList[aIdx + 1]?.id ? String(actionList[aIdx + 1].id) : null;
      const n = processAction(act, containerId, nextActId, null);
      if (n) actionIds.push(n.id);
    }

    // Extract Menu choices (menuChoiceList / choices / defaultMenuChoice)
    const menuJumps = [];
    const menuChoices = Array.isArray(rawC.menuChoiceList)
      ? rawC.menuChoiceList
      : Array.isArray(rawC.choices)
        ? rawC.choices
        : [];

    for (const choice of menuChoices) {
      if (!choice || typeof choice !== 'object') continue;
      const choiceDisabled = Boolean(choice.disabled === true || choice.enabled === false);
      const digit = choice.digit ?? choice.dtmf ?? '';
      const choiceName = choice.name || choice.label || (digit !== '' ? `Option ${digit}` : 'Choice');
      const choiceMeta = { digit: String(digit), name: String(choiceName) };

      if (choice.targetSequenceId || choice.targetTaskId || choice.targetMenuId || choice.targetStateId) {
        menuJumps.push({
          targetContainerId: String(choice.targetSequenceId || choice.targetTaskId || choice.targetMenuId || choice.targetStateId),
          label: choiceMeta.name,
          digit: choiceMeta.digit,
          isDisabled: choiceDisabled
        });
      }
      if (choice.action && typeof choice.action === 'object') {
        const n = processAction(choice.action, containerId, null, choiceMeta, choiceDisabled);
        if (n) {
          actionIds.push(n.id);
          if (n.targetContainerId) {
            menuJumps.push({
              targetContainerId: n.targetContainerId,
              label: choiceMeta.name,
              digit: choiceMeta.digit,
              isDisabled: choiceDisabled || n.isDisabled
            });
          }
        }
      }
      if (Array.isArray(choice.actionList)) {
        choice.actionList.forEach((cAct, idx) => {
          const nextId = choice.actionList[idx + 1]?.id ? String(choice.actionList[idx + 1].id) : null;
          const n = processAction(cAct, containerId, nextId, choiceMeta, choiceDisabled);
          if (n) {
            actionIds.push(n.id);
            if (n.targetContainerId) {
              menuJumps.push({
                targetContainerId: n.targetContainerId,
                label: choiceMeta.name,
                digit: choiceMeta.digit,
                isDisabled: choiceDisabled || n.isDisabled
              });
            }
          }
        });
      }
    }

    if (rawC.defaultMenuChoice && typeof rawC.defaultMenuChoice === 'object') {
      const def = rawC.defaultMenuChoice;
      const defDisabled = Boolean(def.disabled === true || def.enabled === false);
      if (def.action) {
        const n = processAction(def.action, containerId, null, { digit: 'default', name: 'Default' }, defDisabled);
        if (n) {
          actionIds.push(n.id);
          if (n.targetContainerId) {
            menuJumps.push({
              targetContainerId: n.targetContainerId,
              label: 'Default',
              digit: 'default',
              isDisabled: defDisabled || n.isDisabled
            });
          }
        }
      }
    }

    // Container-level prompts/expressions (e.g. menu prompt)
    const containerExtra = extractExpressionsAndResources(
      { prompt: rawC.prompt, audio: rawC.audio, noMatchAudio: rawC.noMatchAudio, noInputAudio: rawC.noInputAudio },
      `container.${containerId}`
    );
    containerExtra.readVars.forEach((v) => allReadVars.add(v));
    allResources.push(...containerExtra.resources);

    containers.push({
      id: containerId,
      name: containerName,
      kind,
      trackingId,
      isStartup: Boolean(rawC.isStartup || rawC.startUp || rawC.initialState || rawC.isInitial),
      isReusable: Boolean(rawC.reusable ?? (kind === 'TASK')),
      isDisabled: Boolean(rawC.disabled === true || rawC.enabled === false),
      actionIds,
      menuJumps
    });
  }

  // Resolve entryNodeId safely without blindly falling back to containers[0]
  let entryNodeId = null;
  const declaredEntry =
    rawConfig.initialSequence ||
    rawConfig.startUpRef ||
    rawConfig.startUpId ||
    rawConfig.entryTaskId ||
    rawConfig.initialState ||
    rawConfig.startSequenceId ||
    null;

  if (declaredEntry) {
    const match = containers.find(
      (c) => c.id === declaredEntry || c.name === declaredEntry
    );
    if (match) {
      entryNodeId = match.id;
    } else {
      parseWarnings.push({
        code: 'UNRESOLVED_INITIAL_SEQUENCE',
        message: `Entry point dichiarato ("${declaredEntry}") non trovato tra i container.`
      });
    }
  } else {
    const flagged = containers.find((c) => c.isStartup);
    if (flagged) {
      entryNodeId = flagged.id;
    } else if (meta.type.includes('COMMONMODULE')) {
      // Common modules can execute starting from their primary task
      entryNodeId = containers[0]?.id || null;
    } else {
      const mainMenu = containers.find((c) => c.kind === 'MENU' && c.name.toLowerCase() === 'main menu');
      if (mainMenu) {
        entryNodeId = mainMenu.id;
      } else if (containers.length > 0) {
        parseWarnings.push({
          code: 'UNRESOLVED_INITIAL_SEQUENCE',
          message: 'Entry point iniziale non esplicito nella configurazione.'
        });
      }
    }
  }

  // Flow-level Event Handling (global runtime error handler)
  let eventHandling = null;
  const rawEventHandling = rawConfig.eventHandling || rawConfig.settings?.eventHandling || rawConfig.defaultEventHandling;
  if (rawEventHandling && typeof rawEventHandling === 'object') {
    eventHandling = {
      actionType: normalizeActionType(rawEventHandling.__type || rawEventHandling.actionType || rawEventHandling.type),
      targetContainerId: rawEventHandling.targetSequenceId || rawEventHandling.targetTaskId || rawEventHandling.targetMenuId || null,
      raw: rawEventHandling
    };
  }

  // Populate variable reads/writes
  for (const vName of allReadVars) {
    if (!varMap.has(vName)) {
      const scope = vName.includes('.') ? vName.split('.')[0] : 'Flow';
      varMap.set(vName, {
        name: vName,
        scope,
        dataType: 'unknown',
        isInput: false,
        isOutput: false,
        reads: 0,
        writes: 0
      });
    }
    varMap.get(vName).reads++;
  }
  for (const vName of allWriteVars) {
    if (!varMap.has(vName)) {
      const scope = vName.includes('.') ? vName.split('.')[0] : 'Flow';
      varMap.set(vName, {
        name: vName,
        scope,
        dataType: 'unknown',
        isInput: false,
        isOutput: false,
        reads: 0,
        writes: 0
      });
    }
    varMap.get(vName).writes++;
  }

  return {
    meta,
    entryNodeId,
    eventHandling,
    containers,
    nodes,
    variables: Array.from(varMap.values()),
    dynamicLookups: allDynamicLookups,
    referencedResources: dedupeResources(allResources),
    parseWarnings,
    rawConfig
  };
}
