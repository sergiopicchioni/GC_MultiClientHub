/**
 * Lightweight pub/sub reactive store for the Flow Inspector module.
 * Zero external dependencies.
 */

export function createInitialState() {
  return {
    activeClient: null,
    clientKey: '',
    orgInfo: null,
    loadingFlows: false,
    flowsError: null,
    flows: [],
    ivrsByFlowId: {},
    ivrAccessDenied: false,
    searchQuery: '',
    filters: {
      divisionId: 'ALL',
      publishState: 'ALL', // ALL | PUBLISHED | DRAFT
      lockState: 'ALL' // ALL | LOCKED | UNLOCKED
    },
    options: {
      includeCommonModules: true,
      includeQueueFlows: true,
      checkPromptAudio: true,
      versionMode: 'LATEST', // LATEST | PUBLISHED
      ruleProfile: 'standard' // standard | strict
    },
    selectedFlowId: null,
    analyzing: false,
    analysisProgress: { phase: '', completed: 0, total: 0 },
    analysisError: null,
    auditResult: null, // { rootFlow, subFlows, dependencyGraph, findings, summary, qualityGate, analyzedAt, versionMode }
    activeTab: 'quality-gate', // quality-gate | dependencies | structure
    dependencyViewMode: 'graph', // graph | table
    findingFilters: {
      severity: 'ALL',
      category: 'ALL',
      flowScope: 'ALL' // ALL | ROOT | SUBFLOWS
    },
    dependencyFilters: {
      type: 'ALL',
      depth: 'ALL',
      status: 'ALL'
    },
    selectedDepNodeKey: null,
    consumingResourcesState: {
      loading: false,
      error: null,
      items: []
    },
    selectedStructureFlowId: null,
    selectedStructureNodeId: null,
    rawModalOpen: false,
    rawModalSearch: '',
    rawModalTargetFlowId: null
  };
}

export function createStore(initial = createInitialState()) {
  let state = initial;
  const listeners = new Set();

  function getState() {
    return state;
  }

  function setState(updater) {
    const patch = typeof updater === 'function' ? updater(state) : updater;
    if (!patch || typeof patch !== 'object') return state;
    state = { ...state, ...patch };
    for (const listener of listeners) {
      listener(state);
    }
    return state;
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function resetForClient(client) {
    const base = createInitialState();
    return setState({
      ...base,
      activeClient: client || null,
      clientKey: client ? (client.key || client.orgId || client.clientId || '') : '',
      options: { ...state.options }
    });
  }

  return {
    getState,
    setState,
    subscribe,
    resetForClient
  };
}
