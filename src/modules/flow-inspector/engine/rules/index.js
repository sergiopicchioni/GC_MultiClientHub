import { depDeletedResourceRule } from './depDeletedResource.js';
import { depCyclicModuleRule } from './depCyclicModule.js';
import { actionMissingErrorPathRule } from './actionMissingErrorPath.js';
import { deadCodeUnreachableRule } from './deadCodeUnreachable.js';
import { depUpdatedStaleRule } from './depUpdatedStale.js';
import { flowUnpublishedDraftRule } from './flowUnpublishedDraft.js';
import { variableIntegrityRule } from './variableIntegrity.js';
import { hardcodedIdsRule } from './hardcodedIds.js';
import { dynamicLookupUntrackedRule } from './dynamicLookupUntracked.js';
import { promptMissingAudioRule } from './promptMissingAudio.js';
import { cfgInternalCycleRule } from './cfgInternalCycle.js';

export const ALL_RULES = [
  depDeletedResourceRule,
  depCyclicModuleRule,
  actionMissingErrorPathRule,
  deadCodeUnreachableRule,
  depUpdatedStaleRule,
  flowUnpublishedDraftRule,
  variableIntegrityRule,
  hardcodedIdsRule,
  dynamicLookupUntrackedRule,
  promptMissingAudioRule,
  cfgInternalCycleRule
];

export const RULE_PROFILES = {
  standard: ALL_RULES.map((r) => r.id),
  strict: ALL_RULES.map((r) => r.id)
};

export function getRulesForProfile(profile = 'standard', disabledRuleIds = []) {
  const allowed = new Set(RULE_PROFILES[profile] || RULE_PROFILES.standard);
  const disabled = new Set(disabledRuleIds || []);
  return ALL_RULES.filter((r) => allowed.has(r.id) && !disabled.has(r.id));
}
