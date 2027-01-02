/**
 * Exports a complete canonical JSON snapshot (optionally anonymized for external archival / Phase-2 Diff).
 */

function pseudoHash(str) {
  let h = 2166136261;
  const s = String(str || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `anon_${(h >>> 0).toString(16).padStart(8, '0')}`;
}

function collectSensitiveTokens(obj, tokens = new Set(), seen = new WeakSet()) {
  if (!obj || typeof obj !== 'object' || seen.has(obj)) return tokens;
  seen.add(obj);
  if (Array.isArray(obj)) {
    obj.forEach((item) => collectSensitiveTokens(item, tokens, seen));
    return tokens;
  }
  for (const [k, v] of Object.entries(obj)) {
    if ((k === 'lockedBy' || k === 'clientName' || k === 'orgName') && typeof v === 'string' && v.trim()) {
      tokens.add(v.trim());
    } else if (k === 'linkedDnis' && Array.isArray(v)) {
      v.forEach((d) => { if (d) tokens.add(String(d).trim()); });
    } else if (v && typeof v === 'object') {
      collectSensitiveTokens(v, tokens, seen);
    }
  }
  return tokens;
}

function redactStringsDeep(val, sensitiveTokens = new Set(), seen = new WeakSet()) {
  if (val === null || val === undefined) return val;
  if (typeof val === 'string') {
    let redacted = val.replace(/\+?\d[\d\s\-().]{6,}\d/g, '[REDACTED_PHONE]');
    for (const token of sensitiveTokens) {
      if (token && redacted.includes(token)) {
        redacted = redacted.split(token).join(pseudoHash(token));
      }
    }
    return redacted;
  }
  if (typeof val !== 'object') return val;
  if (seen.has(val)) return val;
  seen.add(val);
  if (Array.isArray(val)) return val.map((item) => redactStringsDeep(item, sensitiveTokens, seen));
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    if (k === 'raw' || k === 'rawConfig') continue;
    if (k === 'lockedBy' || k === 'clientName' || k === 'orgName') {
      out[k] = v ? pseudoHash(v) : null;
    } else if (k === 'linkedDnis' && Array.isArray(v)) {
      out[k] = v.map((d) => pseudoHash(d));
    } else {
      out[k] = redactStringsDeep(v, sensitiveTokens, seen);
    }
  }
  return out;
}

export function exportJsonSnapshot(auditResult, clientInfo = null, { anonymize = false, includeRawConfig = false } = {}) {
  const stripRaw = (flow) => {
    if (!flow) return null;
    const copy = {
      ...flow,
      nodes: (flow.nodes || []).map(({ raw, ...rest }) => rest)
    };
    if (!includeRawConfig) {
      delete copy.rawConfig;
    }
    return copy;
  };

  let snapshot = {
    schemaVersion: '1.0.0',
    exportedAt: new Date().toISOString(),
    anonymized: Boolean(anonymize),
    client: clientInfo ? {
      key: clientInfo.key || null,
      clientName: clientInfo.clientName || null,
      env: clientInfo.env || null,
      region: clientInfo.region || null
    } : null,
    versionMode: auditResult.versionMode,
    analyzedAt: auditResult.analyzedAt,
    qualityGate: auditResult.qualityGate,
    rootFlow: stripRaw(auditResult.rootFlow),
    subFlows: (auditResult.subFlows || []).map((s) => ({
      depth: s.depth,
      objectType: s.objectType,
      normalizedFlow: stripRaw(s.normalizedFlow)
    })),
    dependencyGraph: auditResult.dependencyGraph,
    findings: auditResult.findings
  };

  if (anonymize) {
    const tokens = collectSensitiveTokens(snapshot);
    snapshot = redactStringsDeep(snapshot, tokens);
  }

  return JSON.stringify(snapshot, null, 2);
}

/**
 * Phase-2 readiness hook: structural diff between two exported snapshots (e.g. DEV vs PROD).
 */
export function compareSnapshots(snapshotA, snapshotB) {
  const depsA = new Map((snapshotA?.dependencyGraph?.nodes || []).map((n) => [`${n.type}:${n.name}`, n]));
  const depsB = new Map((snapshotB?.dependencyGraph?.nodes || []).map((n) => [`${n.type}:${n.name}`, n]));

  const onlyInA = [];
  const onlyInB = [];
  for (const [k, v] of depsA.entries()) {
    if (!depsB.has(k)) onlyInA.push(v);
  }
  for (const [k, v] of depsB.entries()) {
    if (!depsA.has(k)) onlyInB.push(v);
  }
  return { onlyInA, onlyInB };
}
