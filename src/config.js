// Config + paths for warden. All user data lives under ~/.yatfa-warden/.
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { deriveDefaults, migrateConfig } from './config-schema.js';
import { atomicWriteJson, atomicWrite, readTextIfExists, readJsonDefensive, readJsonDefensiveSync } from './persist.js';
import { createGlobalChain } from './chainMutex.js';

export const dir = path.join(os.homedir(), '.yatfa-warden');
export const configPath = path.join(dir, 'config.json');
export const cachePath = path.join(dir, 'cache.json');
export const catalogPath = path.join(dir, 'chats.json'); // user-defined manual chats
// Sessions that ended INSIDE a living tmux server (WARDEN-2305) — one name per
// line, appended by the tmux session-closed hook armed at spawn (tmux.js).
export const closedSessionsPath = path.join(dir, 'closed-sessions');

// DEFAULTS is derived from the single CONFIG_FIELDS registry in config-schema.js
// (WARDEN-773). Each preference's default + type + exposure + GET/PUT guard is
// declared ONCE there; this object is the materialized default map that load()
// spreads with the on-disk config.json. The array order of CONFIG_FIELDS IS the
// persisted config.json key order (byte-pinned to the pre-refactor literal) —
// the per-field documentation comments that used to live on this literal now
// live on the registry descriptors (the single source of truth).
const DEFAULTS = deriveDefaults();

// load() runs at server boot (module load — server.js:45) BEFORE any request is
// served, so it stays SYNC (boot reads are exempt from the no-runtime-sync bar,
// per the persistence architecture decision WARDEN-832). The defensive read
// backs up a corrupt config.json instead of silently defaulting (WARDEN-831).
function reviveConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('config.json root is not a JSON object');
  }
  return raw;
}

export function load() {
  const raw = readJsonDefensiveSync(configPath, { fallback: {}, revive: reviveConfig });
  // WARDEN-1116 — fold an OLDER build's keys forward BEFORE the defaults spread.
  // Order matters: once DEFAULTS is spread, every declared key is present, so a
  // migration that keys off "the new field is absent" has to run first.
  return { ...DEFAULTS, ...migrateConfig(raw) };
}

// Persist config atomically (WARDEN-831): temp + fsync + rename, async so a
// PUT /api/config never blocks the event loop. A crash mid-write leaves the
// previous complete config.json in place instead of a truncated file.
export async function save(cfg) {
  await atomicWriteJson(configPath, cfg);
}

// Manual chat catalog — user-spawned chats (claude in a host tmux session).
// Each entry: { host, session, cwd, cmd, name? }. `session` is unique per host,
// NOT globally — the same session name may exist on different hosts (each host's
// tmux server is independent), so identity is the host+session composite below.
const LOCAL = '(local)';

// Catalog identity is a host+session composite. Every site that matches, filters,
// or de-dupes catalog entries must compare BOTH host and session: a bare session
// match would either falsely collide (spawn 409) or silently delete the wrong
// host's entry (kill/resume) once names may repeat across hosts. Legacy entries
// written before host-scoping lack `host` — treat them as local.
//
// `catalogKey` is the single source of truth for that composite shape — the same
// `${host}:${session}` form the runtime chat id uses (buildAndSpawn / resume in
// server.js) — and `sameCatalogEntry` is just key equality, so catalog identity
// and live chat identity can never drift apart.
export function catalogKey(c) {
  return `${c.host || LOCAL}:${c.session}`;
}

export function sameCatalogEntry(c, host, session) {
  return catalogKey(c) === catalogKey({ host, session });
}

// Max length of a chat's display name — the same cap POST /api/rename applies.
const CHAT_NAME_MAX = 60;

// A readable default display name for a saved shell (WARDEN-2254): the last
// segment of its working directory, so several saved shells in one repo read as
// `repo`, `repo 2`, `repo 3` instead of the generated tmux ids (`shell-0fipj8`).
// Pure: the caller decides whether the entry is eligible and applies the result.
//
// `cwd` may use `/` or `\` separators (remote hosts can be Windows); trailing
// separators are trimmed. No cwd, or one with no basename (`/`, `C:\`), → null
// and the caller leaves the entry untouched. Uniqueness is among catalog entries
// of the SAME host (case-insensitive on `name`): a taken base gets ` 2`, ` 3`, …
// The whole name, suffix included, stays within CHAT_NAME_MAX.
export function defaultChatName(catalog, host, cwd) {
  if (typeof cwd !== 'string') return null;
  const parts = cwd.trim().replace(/[\\/]+$/, '').split(/[\\/]/);
  const base = (parts[parts.length - 1] || '').trim();
  // A bare Windows drive root (`C:`) is not a folder name.
  if (!base || /^[A-Za-z]:$/.test(base)) return null;
  const hostKey = host || LOCAL;
  const taken = new Set(
    (Array.isArray(catalog) ? catalog : [])
      .filter((c) => c && (c.host || LOCAL) === hostKey && typeof c.name === 'string')
      .map((c) => c.name.toLowerCase()),
  );
  const fit = (suffix) => base.slice(0, CHAT_NAME_MAX - suffix.length).trimEnd() + suffix;
  let candidate = fit('');
  for (let n = 2; taken.has(candidate.toLowerCase()); n += 1) candidate = fit(` ${n}`);
  return candidate;
}

// Defensive read + legacy migration of the catalog. The revive hook enforces the
// array shape (a syntactically-valid-but-wrong-type file is recovered, not
// propagated) and folds legacy entries forward. Async (WARDEN-831): reads on the
// request path use the async defensive helper so the event loop is never blocked.
function reviveCatalog(v) {
  if (!Array.isArray(v)) throw new Error('chats.json root is not a JSON array');
  return v.map((e) => {
    // migrate legacy kind:'local' (direct PTY) → kind:'tmux' (local tmux, host '(local)')
    if (e.kind === 'local') { e.kind = 'tmux'; e.host = e.host || '(local)'; }
    // fold legacy cmd+args into a single cmd line (tmux spawn takes a command line)
    if (Array.isArray(e.args)) { e.cmd = [e.cmd, ...e.args].filter(Boolean).join(' '); delete e.args; }
    return e;
  });
}

export async function loadCatalog() {
  return readJsonDefensive(catalogPath, { fallback: [], revive: reviveCatalog });
}
export async function saveCatalog(list) {
  await atomicWriteJson(catalogPath, list);
}

// THE serialization point for catalog mutations (WARDEN-991).
//
// chats.json is a WHOLE-FILE document: saveCatalog → atomicWriteJson does a full
// stringify + temp + fsync + rename. That makes each write torn-free, but it gives
// no ISOLATION — every mutation is a read-modify-write, so two that overlap in the
// async gap clobber one another last-write-wins. Measured on the unfixed code:
// 5 concurrent /api/kill left 4 ghost entries, 3 concurrent /api/spawn persisted 1,
// and a discovery activity-stamp racing a kill resurrected the killed chat in
// 35/60 trials. The /api/spawn window is the widest — it awaits a real tmux/ssh
// spawn between its load and its save.
//
// Every mutation runs through one promise chain (the shared chainMutex module,
// WARDEN-1870 — this chain predates it as WARDEN-991), and the read happens
// INSIDE the critical section so each mutation observes the previous one's
// result. Passing a pre-read snapshot in would preserve the bug — that is
// exactly what /api/spawn used to do. Return a falsy value from `fn` to skip
// the write (e.g. the "entry not found" and "already fresh" branches).
//
// LIMITATION — this is IN-PROCESS ONLY. src/cli.js imports the discovery path and
// runs in a SEPARATE process, so a `warden` CLI invocation running alongside the
// server is NOT ordered by this queue. All five server-side writers are serialized
// here (the dominant, reproduced case); closing the cross-process race needs a
// file lock and is deliberately out of scope.
const catalogMutex = createGlobalChain();
export function mutateCatalog(fn) {
  return catalogMutex.run(async () => {
    const next = await fn(await loadCatalog());
    if (next) await saveCatalog(next);
    return next;
  });
}

// ---- closed-session marker (WARDEN-2305) ----
//
// A shell the user ends on purpose (`exit`, Ctrl-D, kill-session) fires the tmux
// `session-closed` hook armed at spawn, which appends the session name to
// `closed-sessions`. A session lost WITH its tmux server (reboot, killed server)
// fires nothing, so its name never lands here and the saved chat stays restorable.
// Discovery (chats.js) reads this set to tell "closed" from "lost".
//
// The hook appends from a tmux-spawned shell, outside this process; the helpers
// below rewrite the file and so are serialized against each other only. An append
// that lands inside a rewrite can be lost, which fails safe: the closed shell
// merely stays listed as stopped, exactly as before.
const closedMutex = createGlobalChain();

function parseClosedSessions(text) {
  return new Set(String(text || '').split('\n').map((l) => l.trim()).filter(Boolean));
}

// The set of closed session names. A missing or unreadable file is an empty set.
export async function readClosedSessions(file = closedSessionsPath) {
  try {
    return parseClosedSessions(await readTextIfExists(file));
  } catch {
    return new Set();
  }
}

// Rewrite the marker keeping only the lines `keep(name)` accepts. Skips the write
// when nothing would change, so a quiet poll never touches disk.
function filterClosedSessions(file, keep) {
  return closedMutex.run(async () => {
    const text = await readTextIfExists(file);
    if (text == null) return false;
    const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
    const kept = lines.filter(keep);
    if (kept.length === lines.length) return false;
    await atomicWrite(file, kept.length ? kept.join('\n') + '\n' : '');
    return true;
  });
}

// Forget one session's close (a restored chat must not inherit an old one).
export function clearClosedSession(session, file = closedSessionsPath) {
  return filterClosedSessions(file, (name) => name !== session);
}

// Drop marker lines whose session has no catalog entry: `keepSessions` is the set
// of local catalog session names still present.
export function pruneClosedSessions(keepSessions, file = closedSessionsPath) {
  return filterClosedSessions(file, (name) => keepSessions.has(name));
}

// Stamp a catalog entry's last-known activity timestamp (WARDEN-245). A closed
// chat keeps a usable lastActivity for recency ordering only if the value
// survives the chat going inactive; lastActivity is captured for LIVE sessions
// alone, so we persist it on the catalog entry while the chat is alive. Only
// writes when the new value is FRESHER than the stored one (so a 60s re-discover
// of an unchanged pane does not thrash disk), and only for an entry that exists.
// `lastActivity` is ms-since-epoch. Returns true iff the catalog was updated.
export async function stampCatalogActivity(host, session, lastActivity) {
  if (lastActivity == null || !Number.isFinite(lastActivity)) return false;
  // Serialized (WARDEN-991): this is the BACKGROUND writer — reached from the 60s
  // lifecycle sweep and from /api/discover on user navigation — so it overlaps a
  // user's /api/kill or /api/spawn routinely. Unserialized it lost one of the two
  // writes in 60/60 trials. The "only write when fresher" short-circuit is kept
  // (it is what stops disk thrash on the 60s re-discover) and now re-reads inside
  // the critical section, so it tests freshness against the CURRENT catalog.
  return !!(await mutateCatalog((catalog) => {
    const entry = catalog.find((c) => sameCatalogEntry(c, host, session));
    if (!entry) return undefined;
    if (entry.lastActivity && entry.lastActivity >= lastActivity) return undefined;
    entry.lastActivity = lastActivity;
    return catalog;
  }));
}

// Persist a LIVE chat's real working directory (WARDEN-2234). The pane's cwd is
// only observable while its tmux session is alive, so discovery records it here;
// /api/respawn later rebuilds a lost session with `-c <cwd>`. Observation
// intentionally OVERWRITES the stored value (the chat comes back where it last
// was). Serialized + re-read through mutateCatalog (WARDEN-991), never a
// snapshot write. Also backfills a folder-based default name onto a saved shell
// still named after its tmux id (WARDEN-2258, see below). Returns true iff the
// catalog was updated (cwd or name); false for a blank/non-string cwd, a missing
// entry, or nothing to change.
export async function stampCatalogCwd(host, session, cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) return false;
  const next = cwd.trim();
  return !!(await mutateCatalog((catalog) => {
    const entry = catalog.find((c) => sameCatalogEntry(c, host, session));
    if (!entry) return undefined;
    let changed = false;
    if (entry.cwd !== next) { entry.cwd = next; changed = true; }
    // WARDEN-2258 backfill: a SAVED tmux shell still named after its session id
    // (saved before WARDEN-2254, or saved with no cwd known) gets the folder-based
    // default now that its folder is known. Evaluated BEFORE any early return so a
    // chat whose cwd was stamped earlier but whose name is still generated is named
    // on the next discovery pass. Never touches temporary (named at save time) or
    // user-named entries; a name that was given (auto or not) is not renamed again.
    if (!entry.temporary && entry.kind === 'tmux' && (!entry.name || entry.name === entry.session)) {
      const others = catalog.filter((c) => c !== entry);
      const autoName = defaultChatName(others, entry.host || LOCAL, entry.cwd);
      if (autoName && (autoName !== entry.name || entry.nameAuto !== true)) {
        entry.name = autoName;
        entry.nameAuto = true;
        changed = true;
      }
    }
    return changed ? catalog : undefined;
  }));
}

// WARDEN-2236: remember the restore command the process inside a chat recorded
// with `tmux set-option @warden_restore_cmd '<cmd>'`. Warden only STORES the
// string (never runs it). Only a non-blank, single-line string within
// RESTORE_CMD_MAX chars is stored (trimmed); anything else, a missing entry or
// an identical value returns false. A blank NEVER clears: after a tmux server
// restart a respawned shell has no option yet, and clearing there would erase
// the command a later restore prompt needs. WARDEN-2264: taking a recorded
// command BACK is explicit — the option set to the single word RESTORE_CMD_CLEAR
// ('-'). tmux prints the same for an unset and an empty option through a
// display-message format, so a sentinel is the only way to say "forget it".
// '-' is therefore never a storable command (normalizeRestoreCmd -> null).
export const RESTORE_CMD_MAX = 4096;
export const RESTORE_CMD_CLEAR = '-';
export function isRestoreCmdClear(raw) {
  return typeof raw === 'string' && raw.trim() === RESTORE_CMD_CLEAR;
}
export function normalizeRestoreCmd(restoreCmd) {
  if (typeof restoreCmd !== 'string') return null;
  const next = restoreCmd.trim();
  if (!next || next === RESTORE_CMD_CLEAR || next.length > RESTORE_CMD_MAX || /[\r\n\t]/.test(next)) return null;
  return next;
}
// WARDEN-2264: drop the stored restoreCmd of one entry. Returns false (and writes
// nothing) when the entry is absent or carries none.
export async function clearCatalogRestoreCmd(host, session) {
  return !!(await mutateCatalog((catalog) => {
    const entry = catalog.find((c) => sameCatalogEntry(c, host, session));
    if (!entry || !('restoreCmd' in entry)) return undefined;
    delete entry.restoreCmd;
    return catalog;
  }));
}
export async function stampCatalogRestoreCmd(host, session, restoreCmd) {
  const next = normalizeRestoreCmd(restoreCmd);
  if (!next) return false;
  return !!(await mutateCatalog((catalog) => {
    const entry = catalog.find((c) => sameCatalogEntry(c, host, session));
    if (!entry) return undefined;
    const unchanged = entry.restoreCmd === next;
    // WARDEN-2272: an unnamed (temporary) shell that recorded a restore command is
    // worth keeping — promote it exactly as /api/save-session does, in this same
    // critical section (one write), so the dead-temp GC and respawn-stopped no
    // longer drop it. An already-saved entry with the same command stays a no-op;
    // a still-temporary entry is promoted even when the command was stored earlier.
    if (unchanged && !entry.temporary) return undefined;
    entry.restoreCmd = next;
    if (entry.temporary) {
      entry.temporary = false;
      // A generated name (the tmux id) becomes the folder-based default; a
      // user-given name is never touched, and no cwd → no rename.
      if (!entry.name || entry.name === entry.session) {
        const others = catalog.filter((c) => c !== entry);
        const autoName = defaultChatName(others, entry.host || LOCAL, entry.cwd);
        if (autoName) { entry.name = autoName; entry.nameAuto = true; }
      }
    }
    return catalog;
  }));
}

// Parse ~/.ssh/config Host aliases (best-effort, no dep). Used for completion /
// validation — discovery only scans cfg.hosts. Async (WARDEN-831): served on the
// GET /api/ssh-hosts request path, so the read yields the event loop.
export async function allSshHosts() {
  const cfgPath = path.join(os.homedir(), '.ssh', 'config');
  const hosts = [];
  try {
    const text = await fs.promises.readFile(cfgPath, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*Host\s+(.+)$/i);
      if (!m) continue;
      for (const h of m[1].trim().split(/\s+/)) {
        if (!h.includes('*') && !h.includes('?') && !hosts.includes(h)) hosts.push(h);
      }
    }
  } catch {
    /* no ssh config */
  }
  return hosts;
}
