// The experimental-feature switchboard, client side (WARDEN-2226).
//
// Warden opens as a terminal and nothing else. Every feature below is OFF by
// default and is switched back on from Settings → Experimental. The switches
// live in the backend config (`experimentalFeatures`, GET/PUT /api/config) so
// that the server's own background work — the budget sweep, the lifecycle
// sweep — can honour them too; the client reads them through the shared
// ['app-config'] query (appConfigHooks.useFeature).
//
// PURE module: no React, no imports. The id list mirrors src/experimental.js;
// experimentalFeatures.test.mjs pins the two to each other so they cannot drift.
//
// Turning a feature off only HIDES it and stops its work. Its data — pins,
// notes, tags, collections, snippets, watch patterns, budget thresholds — is
// never touched, so turning it back on returns it as it was.

export type FeatureId =
  | 'observer'
  | 'fleetHealth'
  | 'tokenBudget'
  | 'crossAgentDiff'
  | 'snippets'
  | 'patterns'
  | 'attention'
  | 'claudeResume'
  | 'paneExport'
  | 'yatfaAgents'
  | 'gitClient'
  | 'collections'
  | 'tags'
  | 'pins'
  | 'notes'
  | 'fileTools';

export type FeatureGroup = 'not-core' | 'not-working';

export interface FeatureMeta {
  readonly id: FeatureId;
  readonly group: FeatureGroup;
  readonly label: string;
  readonly description: string;
}

/** The Experimental tab's two groups, in display order. */
export const FEATURE_GROUPS: readonly { readonly id: FeatureGroup; readonly label: string; readonly description: string }[] = [
  {
    id: 'not-core',
    label: 'Not part of the terminal core',
    description: 'These work, but they are about the agents rather than about sitting in their terminals.',
  },
  {
    id: 'not-working',
    label: 'Wanted, but not working yet',
    description: 'These are known to be broken or incomplete. Turn one on to try it; expect rough edges.',
  },
];

// Order is the display order within each group (and mirrors src/experimental.js).
export const FEATURES: readonly FeatureMeta[] = [
  { id: 'observer', group: 'not-core', label: 'Observer', description: 'The meta-chat side panel that reads your agents and drafts directives for them, with its activity and directive history.' },
  { id: 'fleetHealth', group: 'not-core', label: 'Fleet and health views', description: 'The Health panel and its per-agent health, activity heatmap, fleet matrix and recent-commit views.' },
  { id: 'tokenBudget', group: 'not-core', label: 'Token budgets', description: 'Token-spend tracking with budget alerts across your Claude sessions.' },
  { id: 'crossAgentDiff', group: 'not-core', label: 'Cross-agent diff', description: 'Compare the same file between two agents’ working trees.' },
  { id: 'snippets', group: 'not-core', label: 'Snippets', description: 'Saved instruction snippets you can send to a pane or use in quick replies.' },
  { id: 'patterns', group: 'not-core', label: 'Patterns', description: 'Watch patterns that flag matching agent output.' },
  { id: 'attention', group: 'not-core', label: 'Attention', description: 'The needs-attention badge, return banner, watched chats, attention thresholds, and desktop and webhook alerts.' },
  { id: 'claudeResume', group: 'not-core', label: 'Claude session resume', description: 'Browse and resume saved Claude Code sessions, including them in global search.' },
  { id: 'paneExport', group: 'not-core', label: 'Pane export', description: 'Download a pane’s content as a text file.' },
  { id: 'yatfaAgents', group: 'not-core', label: 'yatfa agents', description: 'Connect Warden to your yatfa account so your agents appear without SSH.' },
  { id: 'gitClient', group: 'not-working', label: 'Git client', description: 'Source control in the sidebar: status, commits, stashes, branches and diffs.' },
  { id: 'collections', group: 'not-working', label: 'Collections', description: 'Named groups of agents, shown in the sidebar.' },
  { id: 'tags', group: 'not-working', label: 'Tags', description: 'Labels on sessions, for organising them.' },
  { id: 'pins', group: 'not-working', label: 'Pins', description: 'Keep chosen chats pinned.' },
  { id: 'notes', group: 'not-working', label: 'Notes', description: 'A short note on a saved session, shown in the sidebar.' },
  { id: 'fileTools', group: 'not-working', label: 'File tools', description: 'Browse files in a directory, search workspace files, open a file from a directory, and open a path from the terminal in the file viewer.' },
];

export const FEATURE_IDS: readonly FeatureId[] = FEATURES.map((f) => f.id);

export type FeatureMap = Readonly<Record<FeatureId, boolean>>;

/** Every feature off — what the app shows before config loads, and on a fresh install. */
export const ALL_FEATURES_OFF: FeatureMap = Object.freeze(
  Object.fromEntries(FEATURE_IDS.map((id) => [id, false])) as Record<FeatureId, boolean>,
);

/**
 * Normalize whatever the config body carried to a COMPLETE map. Only an explicit
 * `true` is on; anything else — missing, wrong type, an unknown id — is off.
 */
export function normalizeFeatureMap(raw: unknown): FeatureMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return ALL_FEATURES_OFF;
  const src = raw as Record<string, unknown>;
  const out = {} as Record<FeatureId, boolean>;
  for (const id of FEATURE_IDS) out[id] = src[id] === true;
  return out;
}

/** Settings sections that exist only for a feature: hidden while that feature is off. */
export const SECTION_FEATURE: Readonly<Record<string, FeatureId>> = {
  observer: 'observer',
  attention: 'attention',
  tokenbudget: 'tokenBudget',
  snippets: 'snippets',
  patterns: 'patterns',
};

/** Does this settings section have to be hidden under this feature map? */
export function sectionHiddenByFeatures(sectionId: string, features: FeatureMap): boolean {
  const gate = SECTION_FEATURE[sectionId];
  return gate !== undefined && !features[gate];
}
