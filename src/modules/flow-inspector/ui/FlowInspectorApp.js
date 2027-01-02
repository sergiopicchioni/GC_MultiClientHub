import { createStore } from '../state/store.js';
import { createGenesysGateway } from '../services/genesysGateway.js';
import { createFlowRepository } from '../services/flowRepository.js';
import { createDependencyRepository, toDependencyObjectType } from '../services/dependencyRepository.js';
import { normalizeFlowConfig } from '../engine/configNormalizer.js';
import { buildControlFlowGraph } from '../engine/cfgBuilder.js';
import { mergeDependencies } from '../engine/dependencyMerger.js';
import { runRules } from '../engine/ruleRunner.js';
import { exportMarkdownReport } from '../exporters/markdownExporter.js';
import { exportDependenciesCsv } from '../exporters/csvExporter.js';
import { exportMermaidDiagram } from '../exporters/mermaidExporter.js';
import { exportJsonSnapshot } from '../exporters/jsonSnapshotExporter.js';
import { renderFlowCatalogPanel } from './components/FlowCatalogPanel.js';
import { renderQualityGateSummary } from './components/QualityGateSummary.js';
import { renderDependencyGraphView } from './components/DependencyGraphView.js';
import { renderDependencyTableView } from './components/DependencyTableView.js';
import { renderFlowStructureView } from './components/FlowStructureView.js';
import { renderRawJsonModal } from './components/RawJsonModal.js';
import { copyTextToClipboard, downloadFile, escapeHtml, slugifyFilename } from './utils/dom.js';

export function createFlowInspectorApp({ container, hostApi, config = {} }) {
  const store = createStore();
  const gateway = createGenesysGateway({
    hostApi,
    maxConcurrency: config.maxConcurrency || 4,
    cacheTtlMs: config.cacheTtlMs || 5 * 60 * 1000
  });
  const flowRepo = createFlowRepository(gateway);
  const depRepo = createDependencyRepository(gateway, flowRepo);

  let catalogAbort = null;
  let auditAbort = null;
  let unsubClientChange = null;
  let unsubStore = null;
  let destroyed = false;

  const notify = (msg, type = 'info') => {
    if (typeof hostApi.notify === 'function') {
      hostApi.notify(msg, type);
    }
  };

  function abortCatalog() {
    if (catalogAbort) {
      catalogAbort.abort();
      catalogAbort = null;
    }
  }

  function abortAudit() {
    if (auditAbort) {
      auditAbort.abort();
      auditAbort = null;
    }
  }

  async function loadFlows({ skipCache = false } = {}) {
    const pinnedClient = typeof hostApi.getActiveClient === 'function' ? hostApi.getActiveClient() : null;
    if (!pinnedClient) {
      store.setState({ loadingFlows: false, flows: [], flowsError: null });
      return;
    }

    abortCatalog();
    const controller = new AbortController();
    catalogAbort = controller;
    const targetClientKey = pinnedClient.key || pinnedClient.orgId || pinnedClient.clientId || '';

    store.setState({ loadingFlows: true, flowsError: null });

    try {
      const [flows, ivrRes] = await Promise.all([
        flowRepo.listInboundFlows({ client: pinnedClient, signal: controller.signal, skipCache }),
        flowRepo.listIvrDnisMappings({ client: pinnedClient, signal: controller.signal, skipCache })
      ]);

      if (destroyed || controller.signal.aborted) return;
      if (store.getState().clientKey !== targetClientKey) return;

      store.setState({
        loadingFlows: false,
        flows,
        ivrsByFlowId: ivrRes.byFlowId || {},
        ivrAccessDenied: Boolean(ivrRes.accessDenied),
        flowsError: null
      });
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      if (destroyed || store.getState().clientKey !== targetClientKey) return;
      store.setState({
        loadingFlows: false,
        flowsError: err?.message || 'Errore durante il caricamento dei flussi.'
      });
    }
  }

  async function analyzeFlow(flowId, { skipCache = false } = {}) {
    const pinnedClient = typeof hostApi.getActiveClient === 'function' ? hostApi.getActiveClient() : null;
    if (!pinnedClient || !flowId) return;

    abortAudit();
    const controller = new AbortController();
    auditAbort = controller;
    const targetClientKey = pinnedClient.key || pinnedClient.orgId || pinnedClient.clientId || '';
    const opts = store.getState().options;

    store.setState({
      selectedFlowId: flowId,
      analyzing: true,
      analysisError: null,
      analysisProgress: { phase: 'Caricamento metadati e configurazione flusso...', completed: 1, total: 4 },
      selectedDepNodeKey: null,
      consumingResourcesState: { loading: false, error: null, items: [] },
      selectedStructureFlowId: flowId,
      selectedStructureNodeId: null
    });

    try {
      const flowMeta = await flowRepo.getFlow(flowId, {
        client: pinnedClient,
        signal: controller.signal,
        skipCache
      });
      if (controller.signal.aborted || store.getState().clientKey !== targetClientKey) return;

      const cfgRes = await flowRepo.getFlowConfiguration(flowId, {
        flowMeta,
        versionMode: opts.versionMode,
        client: pinnedClient,
        signal: controller.signal,
        skipCache
      });
      if (controller.signal.aborted || store.getState().clientKey !== targetClientKey) return;

      const linkedDnis = store.getState().ivrsByFlowId?.[flowId]?.dnis || [];
      const rootFlow = normalizeFlowConfig(cfgRes.configuration, cfgRes.flowMeta, {
        analyzedVersion: cfgRes.resolvedCommitVersion,
        versionMode: cfgRes.resolvedMode,
        linkedDnis
      });
      const rootCfg = buildControlFlowGraph(rootFlow);

      store.setState({
        analysisProgress: { phase: 'Risoluzione ricorsiva dipendenze...', completed: 2, total: 4 }
      });

      const { dependencyGraph, expandedSubFlows } = await depRepo.resolveDependencyGraph({
        rootFlowMeta: cfgRes.flowMeta,
        rootVersion: cfgRes.resolvedCommitVersion,
        fallbackRefs: rootFlow.referencedResources,
        includeCommonModules: opts.includeCommonModules,
        includeQueueFlows: opts.includeQueueFlows,
        client: pinnedClient,
        signal: controller.signal,
        skipCache,
        onProgress: (p) => {
          if (!controller.signal.aborted && store.getState().clientKey === targetClientKey) {
            store.setState({ analysisProgress: { phase: p.phase, completed: 2, total: 4 } });
          }
        }
      });
      if (controller.signal.aborted || store.getState().clientKey !== targetClientKey) return;

      // Normalize deep Common Modules / In-Queue Flows
      const subFlows = [];
      for (const [subId, entry] of expandedSubFlows.entries()) {
        const subNorm = normalizeFlowConfig(entry.configuration, entry.flowMeta, {
          analyzedVersion: entry.resolvedCommitVersion,
          versionMode: opts.versionMode,
          linkedDnis: store.getState().ivrsByFlowId?.[subId]?.dnis || []
        });
        const subCfg = buildControlFlowGraph(subNorm);
        subFlows.push({
          ...entry,
          normalizedFlow: subNorm,
          cfg: subCfg
        });
      }

      const { mergedGraph } = mergeDependencies({
        dependencyGraph,
        rootFlow,
        subFlows
      });

      // Optional User Prompt audio/TTS verification
      let promptsById = {};
      if (opts.checkPromptAudio) {
        const promptIds = mergedGraph.nodes
          .filter((n) => n.type === 'USERPROMPT' && !n.deleted && /^[0-9a-f-]{36}$/i.test(n.id))
          .map((n) => n.id);
        if (promptIds.length > 0) {
          store.setState({
            analysisProgress: { phase: `Verifica risorse audio (${promptIds.length} prompt)...`, completed: 3, total: 4 }
          });
          const pRes = await flowRepo.getPromptDetails(promptIds, {
            client: pinnedClient,
            signal: controller.signal
          });
          promptsById = pRes.promptsById || {};
        }
      }

      if (controller.signal.aborted || store.getState().clientKey !== targetClientKey) return;

      store.setState({
        analysisProgress: { phase: 'Valutazione Quality Gate...', completed: 4, total: 4 }
      });

      const { findings, qualityGate } = runRules({
        rootFlow,
        rootFlowMeta: cfgRes.flowMeta,
        rootCfg,
        subFlows,
        mergedGraph,
        promptsById,
        profile: opts.ruleProfile
      });

      store.setState({
        analyzing: false,
        analysisError: null,
        auditResult: {
          rootFlow,
          rootCfg,
          subFlows,
          dependencyGraph: mergedGraph,
          promptsById,
          findings,
          qualityGate,
          versionMode: cfgRes.resolvedMode,
          fallbackUsed: cfgRes.fallbackUsed,
          analyzedAt: new Date().toISOString()
        }
      });
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      if (destroyed || store.getState().clientKey !== targetClientKey) return;
      store.setState({
        analyzing: false,
        analysisError: err?.message || 'Errore durante il sanity check del flusso.'
      });
    }
  }

  async function loadConsumingForSelected(nodeKey) {
    const state = store.getState();
    const pinnedClient = state.activeClient;
    const node = state.auditResult?.dependencyGraph?.nodes?.find((n) => n.key === nodeKey);
    if (!pinnedClient || !node) return;

    store.setState({
      consumingResourcesState: { loading: true, error: null, items: [] }
    });

    try {
      const items = await depRepo.getConsumingResources({
        id: node.id,
        objectType: node.type,
        version: node.version,
        client: pinnedClient
      });
      if (destroyed) return;
      store.setState({
        consumingResourcesState: { loading: false, error: null, items }
      });
    } catch (err) {
      if (destroyed) return;
      store.setState({
        consumingResourcesState: {
          loading: false,
          error: err?.message || 'Impossibile recuperare gli oggetti consumatori.',
          items: []
        }
      });
    }
  }

  function render() {
    if (destroyed || !container) return;
    const state = store.getState();

    // Preserve active input focus & caret across re-renders
    const activeEl = document.activeElement;
    let focusSelector = null;
    let selStart = null;
    let selEnd = null;
    if (activeEl && container.contains(activeEl)) {
      if (activeEl.dataset?.field) {
        focusSelector = `[data-field="${activeEl.dataset.field}"]`;
        selStart = activeEl.selectionStart;
        selEnd = activeEl.selectionEnd;
      }
    }

    const audit = state.auditResult;
    const clientLabel = state.activeClient
      ? `${state.activeClient.clientName || state.activeClient.orgName || 'Cliente'}${state.activeClient.env ? ` [${state.activeClient.env}]` : ''} · ${state.activeClient.region || ''}`
      : 'Nessun cliente connesso';

    let mainContent = '';
    if (state.analyzing) {
      mainContent = `
        <div class="fi-empty-panel">
          <div class="fi-spinner"></div>
          <div><strong>Analisi in corso...</strong></div>
          <div class="fi-muted-xs">${escapeHtml(state.analysisProgress.phase)}</div>
          <button type="button" class="gc-btn gc-btn-secondary btn-sm" data-action="abort-audit" style="margin-top:10px;">Annulla</button>
        </div>
      `;
    } else if (state.analysisError) {
      mainContent = `<div class="fi-alert fi-alert-danger">${escapeHtml(state.analysisError)}</div>`;
    } else if (!audit) {
      mainContent = `
        <div class="fi-empty-panel">
          <h3>Sanity Check Preventivo Call Flow</h3>
          <p class="fi-muted-xs" style="max-width:540px;">
            Seleziona un <strong>Inbound Call Flow</strong> dalla colonna sinistra per ispezionarne dipendenze ricorsive (Common Module, Code, In-Queue Flow, Data Action, Data Table, Prompt), Quality Gate statico e checklist di rilascio.
          </p>
        </div>
      `;
    } else if (state.activeTab === 'quality-gate') {
      mainContent = renderQualityGateSummary(state);
    } else if (state.activeTab === 'dependencies') {
      mainContent = `
        <div class="fi-subview-toggle">
          <button type="button" class="gc-btn ${state.dependencyViewMode === 'graph' ? 'gc-btn-primary' : 'gc-btn-secondary'} btn-sm" data-action="set-dep-mode" data-mode="graph">Grafo Dipendenze</button>
          <button type="button" class="gc-btn ${state.dependencyViewMode === 'table' ? 'gc-btn-primary' : 'gc-btn-secondary'} btn-sm" data-action="set-dep-mode" data-mode="table">Tabella Checklist (${(audit.dependencyGraph?.nodes || []).filter((n) => n.depth > 0).length})</button>
        </div>
        ${state.dependencyViewMode === 'graph' ? renderDependencyGraphView(state) : renderDependencyTableView(state)}
      `;
    } else if (state.activeTab === 'structure') {
      mainContent = renderFlowStructureView(state);
    }

    container.innerHTML = `
      <div class="fi-root">
        <div class="fi-topbar">
          <div class="fi-topbar-left">
            <span class="fi-badge fi-badge-blue">${escapeHtml(clientLabel)}</span>
            ${state.ivrAccessDenied ? '<span class="fi-badge fi-badge-warn" title="Permesso routing:callRoute:view mancante">DNIS non visibili (403 Call Route)</span>' : ''}
          </div>
          <div class="fi-topbar-actions">
            ${audit ? `
              <button type="button" class="gc-btn gc-btn-secondary btn-sm" data-action="reanalyze-flow" title="Forza ricaricamento bypassing cache 5 min">Aggiorna Analisi</button>
              <button type="button" class="gc-btn gc-btn-secondary btn-sm" data-action="export-md">Report (.md)</button>
              <button type="button" class="gc-btn gc-btn-secondary btn-sm" data-action="export-csv">Checklist (.csv)</button>
              <button type="button" class="gc-btn gc-btn-secondary btn-sm" data-action="copy-mmd">Copia Mermaid (.mmd)</button>
              <button type="button" class="gc-btn gc-btn-secondary btn-sm" data-action="export-json">Snapshot (.json)</button>
              <button type="button" class="gc-btn gc-btn-secondary btn-sm" data-action="export-json-anon" title="Esporta snapshot con dati sensibili redatti">Snapshot Anon (.json)</button>
            ` : ''}
          </div>
        </div>

        <div class="fi-layout">
          ${renderFlowCatalogPanel(state)}
          <section class="fi-main">
            <div class="fi-tabs">
              <button type="button" class="fi-tab-btn${state.activeTab === 'quality-gate' ? ' is-active' : ''}" data-action="switch-tab" data-tab="quality-gate">
                Quality Gate &amp; Finding ${audit ? `(${audit.findings.length})` : ''}
              </button>
              <button type="button" class="fi-tab-btn${state.activeTab === 'dependencies' ? ' is-active' : ''}" data-action="switch-tab" data-tab="dependencies">
                Dipendenze ${audit ? `(${(audit.dependencyGraph?.nodes || []).filter((n) => n.depth > 0).length})` : ''}
              </button>
              <button type="button" class="fi-tab-btn${state.activeTab === 'structure' ? ' is-active' : ''}" data-action="switch-tab" data-tab="structure">
                Struttura Logica &amp; Ispettore
              </button>
            </div>
            <div class="fi-main-body">
              ${mainContent}
            </div>
          </section>
        </div>

        ${renderRawJsonModal(state)}
      </div>
    `;

    if (focusSelector) {
      const nextInput = container.querySelector(focusSelector);
      if (nextInput) {
        nextInput.focus();
        if (typeof selStart === 'number' && typeof nextInput.setSelectionRange === 'function') {
          try { nextInput.setSelectionRange(selStart, selEnd ?? selStart); } catch {}
        }
      }
    }
  }

  function handleContainerClick(e) {
    const target = e.target.closest('[data-action]');
    if (!target || !container.contains(target)) return;

    const action = target.dataset.action;
    const state = store.getState();

    if (action === 'refresh-flows') {
      gateway.clearCache(state.clientKey);
      loadFlows({ skipCache: true });
      return;
    }

    if (action === 'select-flow') {
      const flowId = target.dataset.flowId;
      if (flowId) analyzeFlow(flowId);
      return;
    }

    if (action === 'reanalyze-flow' && state.selectedFlowId) {
      gateway.clearCache(state.clientKey);
      analyzeFlow(state.selectedFlowId, { skipCache: true });
      return;
    }

    if (action === 'abort-audit') {
      abortAudit();
      store.setState({ analyzing: false });
      return;
    }

    if (action === 'switch-tab') {
      store.setState({ activeTab: target.dataset.tab });
      return;
    }

    if (action === 'set-dep-mode') {
      store.setState({ dependencyViewMode: target.dataset.mode });
      return;
    }

    if (action === 'select-dep-node') {
      store.setState({
        selectedDepNodeKey: target.dataset.nodeKey,
        consumingResourcesState: { loading: false, error: null, items: [] }
      });
      return;
    }

    if (action === 'select-dep-and-graph') {
      store.setState({
        activeTab: 'dependencies',
        dependencyViewMode: 'graph',
        selectedDepNodeKey: target.dataset.nodeKey,
        consumingResourcesState: { loading: false, error: null, items: [] }
      });
      return;
    }

    if (action === 'close-dep-drawer') {
      store.setState({ selectedDepNodeKey: null });
      return;
    }

    if (action === 'load-consuming') {
      loadConsumingForSelected(target.dataset.nodeKey);
      return;
    }

    if (action === 'jump-dep') {
      store.setState({
        activeTab: 'dependencies',
        dependencyViewMode: 'graph',
        selectedDepNodeKey: target.dataset.nodeKey,
        consumingResourcesState: { loading: false, error: null, items: [] }
      });
      return;
    }

    if (action === 'jump-structure') {
      store.setState({
        activeTab: 'structure',
        selectedStructureFlowId: target.dataset.flowId || state.auditResult?.rootFlow?.meta?.id,
        selectedStructureNodeId: target.dataset.nodeId || null
      });
      return;
    }

    if (action === 'select-structure-node') {
      store.setState({
        selectedStructureFlowId: target.dataset.flowId,
        selectedStructureNodeId: target.dataset.nodeId
      });
      return;
    }

    if (action === 'open-raw-modal') {
      store.setState({
        rawModalOpen: true,
        rawModalSearch: '',
        rawModalTargetFlowId: target.dataset.flowId || state.auditResult?.rootFlow?.meta?.id,
        rawModalNodeOnly: Boolean(target.dataset.nodeId)
      });
      return;
    }

    if (action === 'close-raw-modal' || (action === 'close-raw-backdrop' && e.target === target)) {
      store.setState({ rawModalOpen: false });
      return;
    }

    if (action === 'open-audit' && typeof hostApi.openAudit === 'function') {
      hostApi.openAudit({ guid: target.dataset.guid });
      return;
    }

    if (action === 'open-ops' && typeof hostApi.openOps === 'function') {
      hostApi.openOps({ entityId: target.dataset.entityId });
      return;
    }

    // Exports
    if (state.auditResult) {
      const baseSlug = slugifyFilename(state.auditResult.rootFlow?.meta?.name);
      if (action === 'export-md') {
        const md = exportMarkdownReport(state.auditResult, state.activeClient);
        downloadFile(md, `${baseSlug}_sanity_check.md`, 'text/markdown;charset=utf-8');
      } else if (action === 'export-csv') {
        const csv = exportDependenciesCsv(state.auditResult);
        downloadFile(csv, `${baseSlug}_dependencies.csv`, 'text/csv;charset=utf-8');
      } else if (action === 'copy-mmd') {
        const mmd = exportMermaidDiagram(state.auditResult);
        copyTextToClipboard(mmd).then((ok) => {
          if (ok) notify('Diagramma Mermaid (.mmd) copiato negli appunti.', 'success');
          else downloadFile(mmd, `${baseSlug}_diagram.mmd`, 'text/plain;charset=utf-8');
        });
      } else if (action === 'export-json') {
        const json = exportJsonSnapshot(state.auditResult, state.activeClient, { anonymize: false });
        downloadFile(json, `${baseSlug}_snapshot.json`, 'application/json;charset=utf-8');
      } else if (action === 'export-json-anon') {
        const json = exportJsonSnapshot(state.auditResult, state.activeClient, { anonymize: true });
        downloadFile(json, `${baseSlug}_snapshot_anon.json`, 'application/json;charset=utf-8');
      }
    }
  }

  function handleContainerInput(e) {
    const el = e.target;
    if (el.dataset?.field === 'searchQuery') {
      store.setState({ searchQuery: el.value });
    } else if (el.dataset?.field === 'rawModalSearch') {
      store.setState({ rawModalSearch: el.value });
    }
  }

  function handleContainerChange(e) {
    const el = e.target;
    const state = store.getState();

    if (el.dataset?.filter) {
      store.setState({
        filters: { ...state.filters, [el.dataset.filter]: el.value }
      });
    } else if (el.dataset?.option) {
      const nextVal = el.value;
      store.setState({
        options: { ...state.options, [el.dataset.option]: nextVal }
      });
      if (state.selectedFlowId) {
        analyzeFlow(state.selectedFlowId);
      }
    } else if (el.dataset?.optionCheck) {
      store.setState({
        options: { ...state.options, [el.dataset.optionCheck]: Boolean(el.checked) }
      });
      if (state.selectedFlowId) {
        analyzeFlow(state.selectedFlowId);
      }
    } else if (el.dataset?.findingFilter) {
      store.setState({
        findingFilters: { ...state.findingFilters, [el.dataset.findingFilter]: el.value }
      });
    } else if (el.dataset?.depFilter) {
      store.setState({
        dependencyFilters: { ...state.dependencyFilters, [el.dataset.depFilter]: el.value }
      });
    } else if (el.dataset?.action === 'select-structure-flow') {
      store.setState({
        selectedStructureFlowId: el.value,
        selectedStructureNodeId: null
      });
    }
  }

  function handleKeyDown(e) {
    if (e.key === 'Escape' && store.getState().rawModalOpen) {
      store.setState({ rawModalOpen: false });
    }
  }

  function handleClientChanged(client) {
    abortCatalog();
    abortAudit();
    gateway.clearCache();
    store.resetForClient(client);
    if (client && (!hostApi.canAutoLoad || hostApi.canAutoLoad(client))) {
      loadFlows();
    }
  }

  function mount() {
    unsubStore = store.subscribe(render);
    container.addEventListener('click', handleContainerClick);
    container.addEventListener('input', handleContainerInput);
    container.addEventListener('change', handleContainerChange);
    document.addEventListener('keydown', handleKeyDown);

    if (typeof hostApi.onClientChange === 'function') {
      unsubClientChange = hostApi.onClientChange(handleClientChanged);
    }

    const initialClient = typeof hostApi.getActiveClient === 'function' ? hostApi.getActiveClient() : null;
    handleClientChanged(initialClient);
    render();
  }

  function destroy() {
    destroyed = true;
    abortCatalog();
    abortAudit();
    if (unsubClientChange) unsubClientChange();
    if (unsubStore) unsubStore();
    container.removeEventListener('click', handleContainerClick);
    container.removeEventListener('input', handleContainerInput);
    container.removeEventListener('change', handleContainerChange);
    document.removeEventListener('keydown', handleKeyDown);
    gateway.clearCache();
    if (container) container.innerHTML = '';
  }

  mount();

  return {
    destroy,
    refresh: () => {
      gateway.clearCache(store.getState().clientKey);
      return loadFlows({ skipCache: true });
    },
    loadIfNeeded: () => {
      const st = store.getState();
      if (st.activeClient && st.flows.length === 0 && !st.loadingFlows) {
        return loadFlows();
      }
      return Promise.resolve();
    },
    analyzeFlow,
    getState: store.getState
  };
}
