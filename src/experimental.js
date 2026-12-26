// The experimental-feature switchboard (WARDEN-2226).
//
// Warden is a terminal first. Everything that is not the terminal core is OFF
// by default and is switched back on, one feature at a time, from Settings →
// Experimental. This module is the ONE definition of that set: the registry the
// /api/config field is derived from, the sanitizer its PUT guard runs, and the
// `isFeatureOn` predicate the server-side background work (the budget and
// lifecycle sweeps) asks before it spends a poll, a remote command or a model
// call. The web client carries a mirror of the id list
// (web/src/lib/experimentalFeatures.ts); src/experimental.test.js pins the two
// to each other so they cannot drift.
//
// Nothing here deletes or repairs a feature — a switch only decides whether the
// feature is VISIBLE and ACTIVE. The data behind a feature (pins, notes, tags,
// collections, snippets, watch patterns, budget thresholds…) is never touched
// by flipping its switch, so turning a feature back on returns it as it was.

/** Group 1 — works, but is not part of the terminal core. */
export const GROUP_NOT_CORE = 'not-core';
/** Group 2 — wanted, but not working yet. */
export const GROUP_NOT_WORKING = 'not-working';

// Order here is the order the Experimental tab lists them in.
export const EXPERIMENTAL_FEATURES = [
  // Off by default, not part of the core.
  { id: 'observer', group: GROUP_NOT_CORE },
  { id: 'fleetHealth', group: GROUP_NOT_CORE },
  { id: 'tokenBudget', group: GROUP_NOT_CORE },
  { id: 'crossAgentDiff', group: GROUP_NOT_CORE },
  { id: 'snippets', group: GROUP_NOT_CORE },
  { id: 'patterns', group: GROUP_NOT_CORE },
  { id: 'attention', group: GROUP_NOT_CORE },
  { id: 'claudeResume', group: GROUP_NOT_CORE },
  { id: 'paneExport', group: GROUP_NOT_CORE },
  { id: 'yatfaAgents', group: GROUP_NOT_CORE },
  // Off by default, wanted but not working yet.
  { id: 'gitClient', group: GROUP_NOT_WORKING },
  { id: 'collections', group: GROUP_NOT_WORKING },
  { id: 'tags', group: GROUP_NOT_WORKING },
  { id: 'pins', group: GROUP_NOT_WORKING },
  { id: 'notes', group: GROUP_NOT_WORKING },
  { id: 'fileTools', group: GROUP_NOT_WORKING },
];

export const EXPERIMENTAL_FEATURE_IDS = EXPERIMENTAL_FEATURES.map((f) => f.id);

const KNOWN = new Set(EXPERIMENTAL_FEATURE_IDS);

/** Every feature off — the shipping default and the state of every existing install. */
export function defaultExperimentalFeatures() {
  const out = {};
  for (const id of EXPERIMENTAL_FEATURE_IDS) out[id] = false;
  return out;
}

/**
 * Normalize a stored/served value to a COMPLETE `{ id: boolean }` map. Only an
 * explicit `true` turns a feature on; a missing id, a non-boolean, an unknown
 * key (a feature removed in a later release) all read as OFF / are dropped.
 */
export function normalizeExperimentalFeatures(raw) {
  const out = defaultExperimentalFeatures();
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const id of EXPERIMENTAL_FEATURE_IDS) {
      if (raw[id] === true) out[id] = true;
    }
  }
  return out;
}

/**
 * The PUT sanitizer. A non-object (or an array) is refused (null → the schema
 * records it as `refused`, nothing is written). An object is merged OVER the
 * stored map: only known ids carrying a boolean are applied, everything else is
 * ignored, so a client that sends one switch cannot silently flip the others.
 */
export function sanitizeExperimentalFeatures(raw, current) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = normalizeExperimentalFeatures(current);
  for (const id of Object.keys(raw)) {
    if (KNOWN.has(id) && typeof raw[id] === 'boolean') out[id] = raw[id];
  }
  return out;
}

/** Is `id` switched on in this config? Unknown ids and a missing map are OFF. */
export function isFeatureOn(cfg, id) {
  return Boolean(cfg && cfg.experimentalFeatures && cfg.experimentalFeatures[id] === true);
}
