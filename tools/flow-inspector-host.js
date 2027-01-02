/**
 * Host adapter bridge mounting the standalone flow-inspector ES Module
 * inside the Genesys Cloud Multi-Client Hub (#tab-flow-inspector).
 */

import { initFlowInspector } from '../src/modules/flow-inspector/index.js';
import { buildPathWithQuery } from '../src/modules/flow-inspector/services/genesysGateway.js';

function bootFlowInspector() {
  const container = document.getElementById('flowInspectorRoot');
  const app = window.MultiClientApp;
  if (!container || !app) return;

  const hostApi = {
    getActiveClient: () => app.getActiveClient(),
    onClientChange: (cb) => {
      const handler = (e) => cb(e?.detail?.client || app.getActiveClient());
      window.addEventListener('mc:client-changed', handler);
      return () => window.removeEventListener('mc:client-changed', handler);
    },
    canAutoLoad: (client) => {
      return Boolean(client && app.hasClientToken(client) && app.getActiveTab() === 'tab-flow-inspector');
    },
    request: async (method, path, options = {}) => {
      if (String(method || 'GET').toUpperCase() !== 'GET') {
        throw new Error('Flow Inspector opera esclusivamente in modalità read-only (GET).');
      }
      const targetClient = options.client || app.getActiveClient();
      const fullPath = buildPathWithQuery(path, options.query);
      return app.clientApiFetchFor(targetClient, fullPath, {
        method: 'GET',
        signal: options.signal
      });
    },
    notify: (msg, type) => app.showAlert(msg, type),
    openAudit: ({ guid, query, typeId } = {}) => {
      window.dispatchEvent(new CustomEvent('mc:open-audit', {
        detail: { guid, query, typeId }
      }));
    },
    openOps: ({ entityId } = {}) => {
      window.dispatchEvent(new CustomEvent('mc:open-ops', {
        detail: { entityId, preset: 'ARCHITECT' }
      }));
    }
  };

  const inspector = initFlowInspector({
    container,
    hostApi,
    config: { maxConcurrency: 4, cacheTtlMs: 5 * 60 * 1000 }
  });

  window.addEventListener('mc:tab-changed', (e) => {
    if (e?.detail?.tabId === 'tab-flow-inspector') {
      const client = app.getActiveClient();
      if (client && app.hasClientToken(client)) {
        inspector.loadIfNeeded();
      }
    }
  });

  window.addEventListener('mc:client-connected', () => {
    if (app.getActiveTab() === 'tab-flow-inspector') {
      inspector.loadIfNeeded();
    }
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootFlowInspector);
} else {
  bootFlowInspector();
}
