// yatfa agents, client side (WARDEN-2274): the pure half of the sidebar's
// read-only "yatfa" section. No React, one pure import (the session pane id) — the reducer and the grouping
// are unit-tested directly (web/yatfaAgents.test.mjs).
//
// The frames are those of GET /api/yatfa/agents/stream (src/yatfaRoutes.js): the
// server writes `event: <type>` + `data: <JSON of the whole event>`, and the JSON
// carries `type`, so every field is read from the PARSED payload, never from the
// SSE event name.
//
//   agents -> { type, version, projects: [{ id, name, prefix, agents: [...] }] }
//   state  -> { type, state }          the live-feed connection state
//   ended  -> { type, state, message } terminal; the server closes after it
//
// A frame that is not one of those, or whose JSON does not parse, is IGNORED and
// never thrown: a stream glitch must not take the sidebar down.

import { yatfaSessionPaneId } from '@/lib/yatfaSessionPane';

export interface YatfaAgent {
  readonly id: string;
  readonly name: string;
  readonly role: string | null;
  readonly projectId: string | null;
  readonly projectName: string | null;
  /** The agent's Docker container name (wire `container_name`) — the key a Docker chat is matched on (WARDEN-2278). */
  readonly containerName: string | null;
  /** The machine's NAME from the wire `host.name`; null when the agent carries no host. */
  readonly hostName: string | null;
  readonly running: boolean;
  readonly waitingForPerson: boolean;
}

export interface YatfaProject {
  readonly id: string;
  readonly name: string;
  readonly agents: readonly YatfaAgent[];
}

/** Why the feed ended: `access_ended` keeps the credential, `disconnected` is a forget. */
export interface YatfaEnded {
  readonly state: string;
  readonly message: string | null;
}

export interface YatfaAgentsState {
  readonly projects: readonly YatfaProject[];
  /** The `version` of the list currently held; null until the first `agents` frame. */
  readonly version: string | null;
  /** The live feed's own state (`connecting` | `live` | `reconnecting` | `ended`), null before any. */
  readonly connection: string | null;
  /** Set by a terminal `ended` frame; null while the feed is open. */
  readonly ended: YatfaEnded | null;
}

export const INITIAL_YATFA_AGENTS: YatfaAgentsState = Object.freeze({
  projects: [],
  version: null,
  connection: null,
  ended: null,
});

/** The `ended.state` that means "the account may not use Warden right now". */
export const ACCESS_ENDED = 'access_ended';

/** Plain words for the `access_ended` line — never the server text, which may name the account. */
export const ACCESS_ENDED_LINE = 'Access to your yatfa agents ended';

/** The group agents with no project land in. */
export const OTHER_PROJECT_NAME = 'Other';

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

function toAgent(raw: unknown): YatfaAgent | null {
  if (!isRecord(raw)) return null;
  const id = str(raw.id);
  const name = str(raw.name);
  if (id === null || name === null) return null;
  return {
    id,
    name,
    role: str(raw.role),
    projectId: str(raw.project_id),
    projectName: str(raw.project_name),
    containerName: str(raw.container_name),
    hostName: isRecord(raw.host) ? str(raw.host.name) : null,
    running: raw.running === true,
    waitingForPerson: raw.waiting_for_person === true,
  };
}

function toProject(raw: unknown): YatfaProject | null {
  if (!isRecord(raw)) return null;
  const id = str(raw.id);
  if (id === null) return null;
  const agents = Array.isArray(raw.agents) ? raw.agents.map(toAgent).filter((a): a is YatfaAgent => a !== null) : [];
  return { id, name: typeof raw.name === 'string' ? raw.name : '', agents };
}

function parseFrame(raw: unknown): Record<string, unknown> | null {
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      return isRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return isRecord(raw) ? raw : null;
}

/**
 * Fold ONE stream frame (the `data:` JSON text, or an already-parsed object) into
 * the state. `agents` REPLACES the list; `state` records the connection state;
 * `ended` is terminal. Anything else — an unknown type, malformed JSON, a list
 * without a version — returns the SAME state object.
 */
export function applyYatfaFrame(state: YatfaAgentsState, raw: unknown): YatfaAgentsState {
  const frame = parseFrame(raw);
  if (!frame) return state;
  switch (frame.type) {
    case 'agents': {
      const version = str(frame.version);
      if (version === null || !Array.isArray(frame.projects)) return state;
      const projects = frame.projects.map(toProject).filter((p): p is YatfaProject => p !== null);
      return { ...state, projects, version };
    }
    case 'state': {
      const connection = str(frame.state);
      return connection === null ? state : { ...state, connection };
    }
    case 'ended': {
      const endedState = str(frame.state) ?? 'ended';
      const ended: YatfaEnded = { state: endedState, message: str(frame.message) };
      // A forgotten connection has nothing to show; access_ended keeps the list
      // but the section renders its one line instead of it.
      const projects = endedState === 'disconnected' ? [] : state.projects;
      return { ...state, projects, version: endedState === 'disconnected' ? null : state.version, connection: 'ended', ended };
    }
    default:
      return state;
  }
}

/** Has the account lost access? The sidebar shows one line then, not rows. */
export function isAccessEnded(state: YatfaAgentsState): boolean {
  return state.ended?.state === ACCESS_ENDED;
}

export interface YatfaAgentView {
  readonly id: string;
  readonly name: string;
  /** null when the agent has no role — render nothing, never "null". */
  readonly role: string | null;
  readonly running: boolean;
  readonly waitingForPerson: boolean;
  readonly containerName: string | null;
  readonly hostName: string | null;
}

export interface YatfaProjectGroup {
  /** null for the "Other" group. */
  readonly id: string | null;
  readonly name: string;
  readonly agents: readonly YatfaAgentView[];
}

const cmp = (a: string, b: string): number => {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x < y ? -1 : x > y ? 1 : a < b ? -1 : a > b ? 1 : 0;
};

/**
 * Project groups for the sidebar: A→Z by name then id, agents A→Z by name then id.
 * An agent with neither a project id nor a project name goes to a trailing
 * "Other" group — it is never dropped. An empty project is kept (count 0).
 */
export function groupYatfaProjects(projects: readonly YatfaProject[]): YatfaProjectGroup[] {
  const groups = new Map<string, { id: string; name: string; agents: YatfaAgentView[] }>();
  const other: YatfaAgentView[] = [];
  const view = (a: YatfaAgent): YatfaAgentView => ({ id: a.id, name: a.name, role: a.role, running: a.running, waitingForPerson: a.waitingForPerson, containerName: a.containerName, hostName: a.hostName });
  for (const p of projects) {
    const touch = (id: string, name: string) => {
      let g = groups.get(id);
      if (!g) { g = { id, name, agents: [] }; groups.set(id, g); }
      else if (g.name === '' && name !== '') g.name = name;
      return g;
    };
    if (p.agents.length === 0) touch(p.id, p.name);
    for (const a of p.agents) {
      if (a.projectId === null && a.projectName === null) { other.push(view(a)); continue; }
      touch(a.projectId ?? p.id, p.name !== '' ? p.name : a.projectName ?? '').agents.push(view(a));
    }
  }
  const byName = (a: YatfaAgentView, b: YatfaAgentView) => cmp(a.name, b.name) || cmp(a.id, b.id);
  const out: YatfaProjectGroup[] = [...groups.values()]
    .map((g) => ({ id: g.id, name: g.name !== '' ? g.name : g.id, agents: [...g.agents].sort(byName) }))
    .sort((a, b) => cmp(a.name, b.name) || cmp(a.id ?? '', b.id ?? ''));
  if (other.length > 0) out.push({ id: null, name: OTHER_PROJECT_NAME, agents: [...other].sort(byName) });
  return out;
}

/** The slice of a sidebar `Chat` the matcher reads — structural, so this file stays import-free. */
export interface MatchableChat {
  readonly id: string;
  readonly key?: string;
  readonly kind?: string;
  readonly host: string;
  readonly container?: string | null;
}

/**
 * The Docker chat that IS this yatfa agent (WARDEN-2278), or null (WARDEN-2237
 * §6.1: match on `container_name`, and on `host.name` only to break a tie).
 *
 * Candidates are `kind === 'yatfa'` chats whose `container` equals the agent's
 * container name; running state is ignored (a stopped chat still opens). One
 * candidate is the match. Several (the same container name on several machines)
 * are narrowed by the agent's host name against the chat's host string,
 * case-insensitively; exactly one left is the match. Anything else — no
 * container name, no candidate, an unresolvable tie — is NO match: a wrong merge
 * would open the wrong machine's terminal, so this never guesses.
 */
export function matchYatfaAgentToChat<C extends MatchableChat>(
  agent: { readonly containerName: string | null; readonly hostName: string | null },
  chats: readonly C[],
): C | null {
  if (agent.containerName === null) return null;
  const candidates = chats.filter((c) => c.kind === 'yatfa' && c.container === agent.containerName);
  if (candidates.length === 1) return candidates[0];
  if (candidates.length === 0 || agent.hostName === null) return null;
  const want = agent.hostName.toLowerCase();
  const narrowed = candidates.filter((c) => typeof c.host === 'string' && c.host.toLowerCase() === want);
  return narrowed.length === 1 ? narrowed[0] : null;
}

/** Which way a click opens a yatfa agent that has both a Docker terminal and a Session pane (WARDEN-2313). */
export type YatfaOpenWith = 'terminal' | 'session';

export type YatfaOpenTarget =
  | { readonly kind: 'terminal'; readonly id: string }
  | { readonly kind: 'session'; readonly id: string }
  | null;

/**
 * What a click on a yatfa row opens (WARDEN-2313), as pure data:
 *   - no Docker chat: a running agent opens its Session pane, a stopped one nothing;
 *   - a Docker chat and `terminal`: that terminal (the default, today's behaviour);
 *   - a Docker chat and `session`: the Session pane while the agent runs — it needs
 *     a running agent — otherwise the terminal, because a stopped Docker chat still opens.
 * `chat` is the matched Docker chat (see matchYatfaAgentToChat); the terminal
 * target's id is its `key || id`, exactly what a Docker row's open takes. The
 * session target's id is `yatfa-session:<agent id>`; an agent whose id is not a
 * canonical UUID has no Session pane, so it can only ever resolve to its terminal.
 */
export function resolveYatfaOpen(
  agent: { readonly id: string; readonly running: boolean },
  chat: { readonly id: string; readonly key?: string } | null,
  openWith: YatfaOpenWith,
): YatfaOpenTarget {
  const paneId = agent.running ? yatfaSessionPaneId(agent.id) : null;
  if (!chat) return paneId === null ? null : { kind: 'session', id: paneId };
  if (openWith === 'session' && paneId !== null) return { kind: 'session', id: paneId };
  return { kind: 'terminal', id: chat.key || chat.id };
}

/**
 * Why a yatfa row cannot be opened (WARDEN-2317), in plain words, or null when it
 * can. `target` is the value `resolveYatfaOpen` returned for the same agent, so
 * this can never disagree with what a click does. A null target has exactly two
 * causes: the agent is not running (and has no Docker terminal), or it is running
 * but its id is not a canonical UUID so it has no Session pane.
 */
export function explainYatfaNotOpenable(
  agent: { readonly id: string; readonly running: boolean },
  target: YatfaOpenTarget,
): string | null {
  if (target !== null) return null;
  if (!agent.running) return 'Not running — nothing to open';
  return 'No session available for this agent';
}

/** The fixed id the trailing "Other" (no project) group is picked by in a project filter. */
export const OTHER_PROJECT_FILTER_ID = '__other__';

/**
 * The sidebar section's filter (WARDEN-2303). An empty `projects` or `roles` list
 * means "all"; the three selections combine with AND. `showStopped: false` is the
 * default — only running agents are listed.
 */
export interface YatfaAgentFilter {
  readonly projects: readonly string[];
  readonly roles: readonly string[];
  readonly showStopped: boolean;
}

export const DEFAULT_YATFA_AGENT_FILTER: YatfaAgentFilter = Object.freeze({
  projects: Object.freeze([] as string[]),
  roles: Object.freeze([] as string[]),
  showStopped: false,
});

export interface YatfaFilterOptions {
  readonly projects: readonly { readonly id: string; readonly name: string; readonly count: number }[];
  readonly roles: readonly { readonly role: string; readonly count: number }[];
}

/** The id a group is selected by: its project id, or the "Other" sentinel. */
const groupFilterId = (g: YatfaProjectGroup): string => g.id ?? OTHER_PROJECT_FILTER_ID;

/**
 * What the pickers offer, built from ALL agents (running or not, selected or not)
 * so choosing a project never makes the other choices disappear. Projects keep the
 * grouping order; roles are A→Z. An agent with no role contributes to no role.
 */
export function yatfaFilterOptions(groups: readonly YatfaProjectGroup[]): YatfaFilterOptions {
  const roles = new Map<string, number>();
  for (const g of groups) for (const a of g.agents) if (a.role !== null) roles.set(a.role, (roles.get(a.role) ?? 0) + 1);
  return {
    projects: groups.map((g) => ({ id: groupFilterId(g), name: g.name, count: g.agents.length })),
    roles: [...roles.entries()].map(([role, count]) => ({ role, count })).sort((a, b) => cmp(a.role, b.role)),
  };
}

/** Is anything non-default selected? */
export function isYatfaFilterActive(filter: YatfaAgentFilter): boolean {
  return filter.projects.length > 0 || filter.roles.length > 0 || filter.showStopped;
}

/**
 * The filter with every project/type id that is no longer offered removed — the
 * view-side derivation for a SAVED filter (WARDEN-2307) whose project or type has
 * since vanished, so a stale id leaves neither a permanently empty list nor a
 * phantom "narrowed" state. Pure: the stored value is never rewritten from this
 * (a later picker/Clear write simply starts from the pruned view). When `options`
 * offers nothing at all (feed still empty/reconnecting) nothing is pruned — an
 * empty feed says nothing about which ids are gone. Returns the SAME object when
 * nothing is pruned.
 */
export function pruneYatfaFilter(filter: YatfaAgentFilter, options: YatfaFilterOptions): YatfaAgentFilter {
  if (options.projects.length === 0) return filter;
  const knownProjects = new Set(options.projects.map((p) => p.id));
  const knownRoles = new Set(options.roles.map((r) => r.role));
  const projects = filter.projects.filter((id) => knownProjects.has(id));
  const roles = filter.roles.filter((r) => knownRoles.has(r));
  if (projects.length === filter.projects.length && roles.length === filter.roles.length) return filter;
  return { ...filter, projects, roles };
}

/**
 * The groups the filter lets through: only matching agents, and a group left empty
 * is dropped. A selected project/type that no longer exists in the options is
 * ignored (a vanished project must not silently empty the list), and an agent with
 * no role matches only while no (existing) type is selected. Never mutates input.
 */
export function filterYatfaGroups(groups: readonly YatfaProjectGroup[], filter: YatfaAgentFilter): YatfaProjectGroup[] {
  const options = yatfaFilterOptions(groups);
  const knownProjects = new Set(options.projects.map((p) => p.id));
  const knownRoles = new Set(options.roles.map((r) => r.role));
  const projects = new Set(filter.projects.filter((id) => knownProjects.has(id)));
  const roles = new Set(filter.roles.filter((r) => knownRoles.has(r)));
  const out: YatfaProjectGroup[] = [];
  for (const g of groups) {
    if (projects.size > 0 && !projects.has(groupFilterId(g))) continue;
    const agents = g.agents.filter(
      (a) => (filter.showStopped || a.running) && (roles.size === 0 || (a.role !== null && roles.has(a.role))),
    );
    if (agents.length > 0) out.push({ ...g, agents });
  }
  return out;
}
