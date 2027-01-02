/**
 * Public entry point of the standalone Flow Inspector ES Module.
 */

import { createFlowInspectorApp } from './ui/FlowInspectorApp.js';

export function initFlowInspector({ container, hostApi, config } = {}) {
  if (!container) {
    throw new Error('initFlowInspector requires a valid DOM container.');
  }
  if (!hostApi) {
    throw new Error('initFlowInspector requires a hostApi adapter.');
  }
  return createFlowInspectorApp({ container, hostApi, config });
}
