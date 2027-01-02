/**
 * Executes enabled static & dependency rules and computes the Quality Gate verdict.
 */

import { getRulesForProfile } from './rules/index.js';

function hashFindingId(finding, idx) {
  const raw = [
    finding.ruleId,
    finding.location?.flowId || '',
    finding.location?.nodeId || '',
    finding.location?.containerName || '',
    finding.title || '',
    String(idx)
  ].join('|');
  let h = 2166136261;
  for (let i = 0; i < raw.length; i++) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `fi-${(h >>> 0).toString(16)}`;
}

const SEVERITY_ORDER = { BLOCKER: 0, WARNING: 1, INFO: 2 };

export function computeQualityGate(findings = []) {
  let blockers = 0;
  let warnings = 0;
  let infos = 0;

  for (const f of findings) {
    if (f.severity === 'BLOCKER') blockers++;
    else if (f.severity === 'WARNING') warnings++;
    else infos++;
  }

  let verdict = 'PASS';
  if (blockers > 0) verdict = 'FAIL';
  else if (warnings > 0) verdict = 'PASS_WITH_WARNINGS';

  return {
    verdict,
    blockers,
    warnings,
    infos,
    total: findings.length
  };
}

export function runRules({
  rootFlow,
  rootFlowMeta,
  rootCfg,
  subFlows = [],
  mergedGraph,
  promptsById = {},
  profile = 'standard',
  disabledRuleIds = []
}) {
  const analyzedFlows = [
    { flow: rootFlow, flowMeta: rootFlowMeta, cfg: rootCfg, isRoot: true },
    ...(subFlows || []).map((s) => ({
      flow: s.normalizedFlow,
      flowMeta: s.flowMeta,
      cfg: s.cfg,
      isRoot: false
    }))
  ];

  const rules = getRulesForProfile(profile, disabledRuleIds);
  const rawFindings = [];

  for (const rule of rules) {
    try {
      const produced = rule.evaluate({
        rootFlow,
        rootFlowMeta,
        rootCfg,
        subFlows,
        analyzedFlows,
        mergedGraph,
        promptsById,
        profile
      });
      if (Array.isArray(produced)) {
        rawFindings.push(...produced);
      }
    } catch (err) {
      rawFindings.push({
        ruleId: 'ENGINE_RULE_ERROR',
        category: 'GOVERNANCE',
        severity: 'INFO',
        title: `Regola ${rule.id} non completata`,
        description: err?.message || 'Errore interno durante la valutazione della regola.',
        remediation: 'Controllare la console diagnostica o i warning del normalizer.',
        location: {
          flowId: rootFlow?.meta?.id || '',
          flowName: rootFlow?.meta?.name || '',
          containerName: 'Rule Engine',
          nodeId: null,
          trackingId: null
        }
      });
    }
  }

  const findings = rawFindings
    .map((f, idx) => ({
      ...f,
      id: hashFindingId(f, idx)
    }))
    .sort((a, b) => (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9));

  const qualityGate = computeQualityGate(findings);

  return {
    findings,
    qualityGate
  };
}
