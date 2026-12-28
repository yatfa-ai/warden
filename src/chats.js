// Discover agent chats.
//   yatfa  → docker container with a tmux session `agent` (the agent-bridge TUI).
//   manual → user-spawned `claude` in a host tmux session (from the catalog).
// Both share one shape; tmux.js switches between docker-exec and bare tmux by
// whether `container` is set, and uses `session` for the tmux target.
import { run, runWithPool, runLocalTmux, shellQuote } from './ssh.js';
import { loadCatalog, stampCatalogActivity, stampCatalogCwd, stampCatalogRestoreCmd, clearCatalogRestoreCmd, normalizeRestoreCmd, isRestoreCmdClear, mutateCatalog, readClosedSessions, pruneClosedSessions } from './config.js';
import { ROLES, parseContainerName, buildChat, sortChats, windowActivityToMs, parseDisplayProbe, agentTarget, paneTarget } from './chatMeta.js';
// Re-export for any external consumer; the canonical home is now ./chatMeta.js.
export { ROLES, parseContainerName, agentTarget };
import { armLocalClosedHook } from './tmux.js';
import { isCompanionTransportEnabled, isCompanionExcludedHost, discover as discoverViaCompanion, capturePanes as capturePanesViaCompanion, deliverRemoteScript, hasFreshPaneDelta, readPaneDeltas } from './companion.js';

const NAME_RE = /^[A-Za-z0-9_.-]+$/;
// WARDEN-2234: the catalog liveness probe's display-message format — the pane's
// real cwd and the window's last-output epoch in ONE call. The separator is a
// LITERAL tab: tmux does not expand `\t` in formats (see the DISCOVER_SCRIPT
// note above). WARDEN-2236 adds a third field: the user option
// @warden_restore_cmd (prints empty when unset). Parsed by parseDisplayProbe
// (tolerates the legacy no-tab and two-field shapes).
const PROBE_FORMAT = '#{pane_current_path}	#{window_activity}	#{@warden_restore_cmd}';
const LOCAL = '(local)';

// Sentinel that opens the per-container docker-stats block appended to
// DISCOVER_SCRIPT (WARDEN-309). Picked to (a) never collide with a container
// name: docker names must START with [a-zA-Z0-9] (regex `/?[a-zA-Z0-9][a-zA-Z0-9_.-]+`),
// so a LEADING underscore — `___WARDEN_STATS___` — is an illegal container name,
// even though underscores are legal later in a name. (The leading `_` is the
// guard, not an underscore-run per se.) And (b) it is unlike any discover row,
// so a stray sentinel line is harmlessly skipped by parseDiscoverRow (single
// column → null). Defined once so the script emitter and the splitter cannot drift.
const STATS_SENTINEL = '___WARDEN_STATS___';

// One SSH round-trip: list containers AND test each for the `agent` tmux session,
// then ONE `docker stats --no-stream` pass for per-container CPU/memory.
// Emits a TSV row per container:  name \t status \t cwd \t window_activity \t active
// followed by a sentinel-opened docker-stats block (see STATS_SENTINEL).
//
// `cwd` AND `window_activity` are derived per-container INSIDE this same loop (no
// extra round-trip — the loop already `docker exec`s each container for
// has-session). When the `agent` session is live, ONE `tmux display-message -p`
// yields BOTH the pane's current path (the dir the agent's shell is actually in)
// and `#{window_activity}` — tmux's own epoch-SECONDS record of the window's last
// OUTPUT, which lastActivity now rests on (WARDEN-1340: the previous source, line
// 1 of a full-scrollback capture, was the OLDEST line of the pane — a frozen
// clock that decayed continuously-working agents to CRITICAL). The two format
// fields are separated by a LITERAL TAB character (the single-character gap in
// `#{pane_current_path}<TAB>#{window_activity}` below — a JS template-literal `\t`
// escape): tmux does NOT expand `\t` escapes in format strings (verified on tmux
// 3.5a), and the tab can never collide with `#{window_activity}` (pure digits) —
// a tab inside a real pane path is pathological and would at worst fail the
// activitySecs parse → null, never a wrong value. Otherwise (and as a fallback
// when display-message yields nothing) `info` falls back to the image's
// WorkingDir via `docker inspect`, producing a 4-column legacy row
// parseDiscoverRow still accepts (no activity column → lastActivity null).
// Both resolve to an in-container path the host can't reach directly — the git
// routes wrap git in `docker exec` for these chats (WARDEN-235). `active` stays
// the LAST column so the existing `parts.at(-1) === '1'` parse is unchanged;
// `cwd` is the third-from-last and `window_activity` the second-to-last.
//
// `tr -d '\r'` on the display-message output tolerates a CRLF that can sneak in
// over an SSH pty; any residual whitespace is trimmed in JS.
export const DISCOVER_SCRIPT = `
docker ps --format '{{.Names}}\\t{{.Status}}' 2>/dev/null | while IFS=$(printf '\\t') read -r name status; do
  [ -z "$name" ] && continue
  info=''
  if docker exec "$name" tmux has-session -t agent >/dev/null 2>&1; then
    a=1
    info=$(docker exec "$name" tmux display-message -p -t agent '#{pane_current_path}	#{window_activity}' 2>/dev/null | tr -d '\\r')
  else
    a=0
  fi
  [ -z "$info" ] && info=$(docker inspect "$name" --format '{{.Config.WorkingDir}}' 2>/dev/null | tr -d '\\r')
  printf '%s\\t%s\\t%s\\t%s\\n' "$name" "$status" "$info" "$a"
done
# Per-container resource usage (WARDEN-309): ONE \`docker stats --no-stream\`
# collection for every container on this host, appended so it rides the SAME SSH
# round-trip as the discover loop above (no extra round-trip on the click-to-
# discover path). \`--no-stream\` takes a single sample (~1-2s per host — added to
# every discover incl. the 60s engaged-host refresh; acceptable per WARDEN-309)
# and exits rather than streaming. The block is opened by a sentinel and parsed
# by splitDiscoverOutput/parseDockerStats into a separate name→{cpuPct,memPct,
# memUsage} map, so the tested 4-column parseDiscoverRow above is untouched.
# \`2>/dev/null\` swallows the stderr MESSAGE of a missing/unavailable
# \`docker stats\` (older host, no permission, daemon hiccup) — but it does NOT
# touch its EXIT code, and since this is the LAST command in the script, a non-
# zero exit would become the script's exit code → run() ok:false (ssh.js:356) →
# discover() returns chats:[] → EVERY agent on the host vanishes. The trailing
# \`|| true\` is what neutralizes that exit code, so a stats failure yields an
# EMPTY stats block → parseDockerStats returns {} → chats simply omit the
# fields → the UI renders nothing (graceful N/A, success criterion #3).
# Resource capture belongs to the SSH discover path ONLY — never the 10s
# /api/health poll, which stays cache-derived (WARDEN-147), and never buildChat
# (shared with the companion transport, WARDEN-272).
printf '%s\\n' '${STATS_SENTINEL}'
docker stats --no-stream --format '{{.Name}}\\t{{.CPUPerc}}\\t{{.MemPerc}}\\t{{.MemUsage}}' 2>/dev/null || true
`;

// Parse one TSV row emitted by DISCOVER_SCRIPT into the fields discover() needs.
// Row layout:  name \t status \t cwd \t window_activity \t active
// `active` is the LAST column (parsing it last means reordering the middle never
// shifts it); `window_activity` (WARDEN-1340) is the second-to-last — tmux's
// epoch-SECONDS record of the window's last OUTPUT, parsed here to the raw
// `activitySecs` number and converted to ms by the caller (windowActivityToMs,
// chatMeta.js) so this parser stays a pure column reader; `cwd` is the
// third-from-last. Tolerates the legacy shapes: a 4-column row (no activity —
// pre-WARDEN-1340 script, or the docker-inspect cwd fallback firing) and a
// 3-column row (no cwd) — the returned object then carries EXACTLY the old keys
// (no `activitySecs` key at all), so legacy rows stay byte-identical for every
// existing consumer. `status` is everything between `name` and `cwd`, rejoined
// on `\t` in case docker's Status field ever contains a tab. Returns null for a
// blank or too-short row. Pure (no docker, no ssh) so the row parse + cwd
// extraction are unit-testable in CI, which cannot run real containers. See
// WARDEN-235.
export function parseDiscoverRow(line) {
  if (!line || !line.trim()) return null;
  const parts = line.split('\t');
  if (parts.length < 3) return null;
  const name = parts[0];
  const active = parts[parts.length - 1] === '1';
  const row = { name, status: '', cwd: '', active };
  if (parts.length >= 5) {
    // 5 columns: name \t status \t cwd \t window_activity \t active
    row.status = parts.slice(1, -3).join('\t');
    row.cwd = parts[parts.length - 3];
    const secs = Number.parseInt(parts[parts.length - 2], 10);
    row.activitySecs = Number.isFinite(secs) && secs > 0 ? secs : null;
  } else if (parts.length === 4) {
    // Legacy 4 columns: name \t status \t cwd \t active (no activity column)
    row.status = parts.slice(1, -2).join('\t');
    row.cwd = parts[parts.length - 2];
  } else {
    // Legacy 3 columns: name \t status \t active (no cwd, no activity)
    row.status = parts.slice(1, -1).join('\t');
  }
  return row;
}

// Split DISCOVER_SCRIPT stdout into the discover-row region and the docker-stats
// region (WARDEN-309). The stats block is everything AFTER the STATS_SENTINEL
// line; it is parsed separately by parseDockerStats so the tested 4-column
// parseDiscoverRow never sees a stats row (which would otherwise masquerade as a
// chat: `name\t42.30%\t15.70%\t310MiB / 2GiB` has 4 columns). The sentinel is
// printed BEFORE `docker stats` runs, so even when `docker stats` fails the
// sentinel is present and the block after it is simply empty → empty map → chats
// omit the fields → UI renders nothing (graceful N/A). (The trailing `|| true` on
// `docker stats` keeps that failure from aborting the whole script — see
// DISCOVER_SCRIPT.) If the sentinel is ABSENT entirely (companion path, or a
// pre-stats script failure that already made discover() return ok:false), the
// whole stdout is treated as rows. Pure (no docker, no ssh) so it is unit-
// testable alongside parseDockerStats. See WARDEN-309.
export function splitDiscoverOutput(stdout) {
  const s = stdout == null ? '' : String(stdout);
  const idx = s.indexOf(STATS_SENTINEL);
  if (idx === -1) return { rows: s, statsBlock: '' };
  const rows = s.slice(0, idx);
  // Drop the remainder of the sentinel's own line (up to and including its
  // trailing newline) so the stats block starts cleanly at the first docker-stats
  // row rather than with a leading empty/junk line.
  let rest = s.slice(idx + STATS_SENTINEL.length);
  const nl = rest.indexOf('\n');
  if (nl !== -1) rest = rest.slice(nl + 1);
  return { rows, statsBlock: rest };
}

// Parse a single `42.30%` / `15.70%` percent field into a number (42.3), or null
// when blank / non-numeric. Trims whitespace and strips a trailing '%'. Pure.
function parsePercent(s) {
  if (s == null) return null;
  const m = String(s).trim().replace(/%$/, '').trim();
  if (m === '') return null;
  const n = Number(m);
  return Number.isFinite(n) ? n : null;
}

// Parse the stdout of `docker stats --no-stream --format
// '{{.Name}}\t{{.CPUPerc}}\t{{.MemPerc}}\t{{.MemUsage}}'` into a
// name → { cpuPct?, memPct?, memUsage? } map (WARDEN-309). Each line is e.g.:
//   myproject-worker\t42.30%\t15.70%\t310.2MiB / 2GiB
// The trailing '%' on the percent fields is stripped; non-numeric/empty values
// are omitted from the entry. `docker stats` on older daemons prefixed names with
// '/' (e.g. `/myproject-worker`); that leading slash is stripped here so the key
// matches the `docker ps` name parseDiscoverRow yields. `{{.MemUsage}}` itself
// contains ' / ' (not a tab) so it stays one field. Pure (no docker, no ssh) so
// the parse is unit-testable in CI, which cannot run real containers — mirroring
// parseDiscoverRow's testability. See WARDEN-309.
export function parseDockerStats(stdout) {
  const out = {};
  for (const line of (stdout == null ? '' : String(stdout)).split('\n')) {
    if (!line || !line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 2) continue;
    const name = (parts[0] || '').replace(/^\//, '').trim();
    if (!name) continue;
    const cpuPct = parsePercent(parts[1]);
    const memPct = parsePercent(parts[2]);
    const memUsage = parts.slice(3).join('\t').trim();
    const entry = {};
    if (cpuPct != null) entry.cpuPct = cpuPct;
    if (memPct != null) entry.memPct = memPct;
    if (memUsage) entry.memUsage = memUsage;
    if (Object.keys(entry).length) out[name] = entry;
  }
  return out;
}

// Pin-first ordering shared by every discovery sort. Returns <0 if `a` is pinned
// and `b` is not, >0 if `b` is pinned and `a` is not, 0 if they tie on pinned
// status — in which case the caller applies its own (active/name) tiebreaker.
//
// Pin membership is matched on the host-prefixed chat `id` (e.g. "(local):agent"),
// NOT the bare `key`/session name: bare names collide across hosts. This is the
// contract the frontend PUT /api/pins must honor.
export function comparePinned(a, b, pins) {
  const pa = pins.has(a.id) ? 0 : 1;
  const pb = pins.has(b.id) ? 0 : 1;
  return pa - pb;
}

// The COMPOSED discovery order, shared by every `.sort(` in this file: pinned
// first (delegating to comparePinned above — the PUT /api/pins contract), then
// active chats before inactive, then the host-prefixed `id` as a stable
// tiebreak. WARDEN-57 extracted the pin half because it was triplicated but
// left the composition hand-copied at all three sites; this is the other half
// of that job, so one semantic change is one edit instead of three.
//
// `active` is tested for TRUTHINESS, not subtracted: rows reach these sorts as
// true/false (discoverAll, discoverHost) or as `null` (catalogChats builds
// every row with active: null), and `null` must read as inactive rather than
// poison the comparison.
export function compareChats(a, b, pins) {
  const pc = comparePinned(a, b, pins);
  if (pc !== 0) return pc;
  const aa = a.active ? 1 : 0, ab = b.active ? 1 : 0;
  if (aa !== ab) return ab - aa;
  return a.id.localeCompare(b.id);
}

// Resolve ALL alive local tmux session names in ONE async `list-sessions` — a
// single tmux spawn — instead of one `has-session` per catalog chat. The per-chat
// loop ran synchronously inside a `.map`, so it blocked the Node event loop for
// ~N × (process-spawn cost) on every discovery; on Windows/MSYS2 each spawn is a
// heavy tmux.exe fork, and with the 60s lifecycle poll (WARDEN-147) PLUS the
// frontend's own 60s local re-discover, that froze the whole server whenever a
// tick landed — every HTTP request (open settings, etc.) queued behind it. One
// call regardless of N; membership tested in JS. The RESULT carries the
// probe's own verdict: `ok` says whether list-sessions ANSWERED, and `alive` is
// the session-name set. ok covers THREE tmux answers, not two: a healthy server
// listing its sessions; the server saying "no server running"; and — since the
// WARDEN-1422 round-2 review — nothing else. `list-sessions` exits 1 in two
// different situations and they are OPPOSITES for a caller that destroys on
// absence: the server answered "nothing is alive" (tmux shuts its server down
// when the last session ends, so this is the ordinary everything-is-dead
// answer — exit 1 with stderr "no server running …" or "error connecting to …
// (No such file or directory)"; the native Windows mirror in winsession.js
// emits the first), versus the probe genuinely failing to ask (spawn error
// code -1, a timeout, a broken install — any other stderr). The first is a
// SUCCESSFUL answer of an empty world → ok: true, alive: empty Set, and the
// temporary-entry GC runs on it (a temp whose death took the last session —
// and therefore the whole server — down with it must still be collected). The
// second is "could not ask" → ok: false: "could not ask" must never be
// flattened into "confirmed stopped", and GC on it would strip running unnamed
// shells out of chats.json and leave their panes unresolvable and unsavable
// (WARDEN-1422 round-1 review). ASYNC since WARDEN-440: the single
// list-sessions spawn goes through async runLocalTmux so it never blocks the
// event loop. `transport` is a test seam (defaults to runLocalTmux; no
// production caller passes it) so the no-server classification is pinnable
// through runLocalTmux's own result shape — the exact seam the round-2 slip
// ran through.
export async function localAliveSessions(transport = runLocalTmux) {
  const res = await transport(['list-sessions', '-F', '#{session_name}']);
  if (res.ok) {
    return {
      ok: true,
      alive: new Set((res.stdout || '').split('\n').map((s) => s.replace(/\r$/, '').trim()).filter(Boolean)),
    };
  }
  if (isNoServerProbeAnswer(res)) return { ok: true, alive: new Set() };
  return { ok: false, alive: new Set() };
}

// Does this runLocalTmux result SHAPE mean "tmux answered: no server running"
// (a positive nothing-alive verdict, not a failed probe)? tmux's own two
// wordings for that verdict, both exit code 1: `no server running on <path>`
// (the server has shut down after its last session ended) and
// `error connecting to <path> (No such file or directory)` (same state, the
// socket wording). The native Windows session manager (winsession.js) emits
// `no server running` for the same state. Exported for the temporary-sessions
// test, which pins the classification through runLocalTmux's result shape —
// the exact seam the round-2 slip ran through: the old code folded BOTH exit-1
// shapes into "the probe did not answer", so a dead temp on a serverless
// machine was never collected and kept being reported as a running pane.
export function isNoServerProbeAnswer(res) {
  if (!res || res.ok || res.code !== 1) return false;
  const stderr = String(res.stderr || '');
  return stderr.includes('no server running')
    || /^error connecting to .+\(No such file or directory\)\s*$/m.test(stderr);
}

export async function discover(host, cfg, opts = {}, deps = {}) {
  // Experimental companion transport (WARDEN-272): for REMOTE hosts only, when
  // WARDEN_COMPANION_TRANSPORT=1 is set, route discover through the bootstrapped
  // host companion (one persistent stdio RPC channel, zero per-op ssh handshakes).
  // The default SSH path below is byte-for-byte unchanged and remains the default.
  // companion.discover() is companion-or-fail: it returns {ok:false} with an
  // actionable error and never silently falls back here.
  //
  // `deps` is a test seam for the routing guard (the wiring that decides default
  // vs companion is otherwise untested): isCompanionTransportEnabled /
  // discoverViaCompanion / runWithPool are injectable so a test can assert
  // delegation AND non-fallthrough to the default path without real ssh.
  const isEnabled = deps.isCompanionTransportEnabled ?? isCompanionTransportEnabled;
  if (host !== LOCAL && isEnabled() && !isCompanionExcludedHost(host)) {
    return (deps.discoverViaCompanion ?? discoverViaCompanion)(host, cfg, opts);
  }

  const runWithPoolFn = deps.runWithPool ?? runWithPool;
  const timeout = (cfg.connectTimeout ?? 10) * 1000 + 25000;
  const res = await runWithPoolFn(host, DISCOVER_SCRIPT, { timeout }, cfg);
  if (!res.ok) {
    return { host, ok: false, error: (res.stderr || '').trim() || `ssh exited ${res.code}`, chats: [] };
  }
  const session = cfg.tmuxSession || 'agent';
  const chats = [];

  // Split the docker-stats block (WARDEN-309) off the discover rows. The stats
  // ride the SAME SSH round-trip as the discover loop but are parsed into a
  // separate name→stats map so parseDiscoverRow is never fed a stats row. An
  // absent block (older host / `docker stats` unavailable) yields an empty map →
  // chats simply omit cpuPct/memPct/memUsage → UI renders nothing.
  const { rows, statsBlock } = splitDiscoverOutput(res.stdout);
  const stats = parseDockerStats(statsBlock);

  // Single pass: parse all agents (parseDiscoverRow handles the
  // name \t status \t cwd \t window_activity \t active layout + the legacy
  // 4/3-column rows). WARDEN-1340: lastActivity now comes from the row's
  // #{window_activity} column — tmux's own epoch-SECONDS record of the window's
  // last OUTPUT, read in the SAME display-message the loop already ran for cwd.
  // The former second pass (one fresh ssh per active agent running
  // `capture-pane -S - -E - | head -1` + parseActivityTimestamp) is GONE: it read
  // the OLDEST line of the scrollback (a frozen clock that decayed
  // continuously-working agents to CRITICAL, a ring-buffer position once
  // history-limit evictions began, or usually a bare prompt → silent null →
  // UNKNOWN), cost a non-pooled ssh per agent, and made the lean flag
  // load-bearing. windowActivityToMs does the ×1000 → ms conversion BEFORE
  // anything downstream (stampCatalogActivity is ms-since-epoch; raw seconds
  // would read as ~1970 and its only-when-fresher guard would then reject real
  // updates forever). The companion transport keeps its own leading-line parse
  // (unchanged Go binary — no Go toolchain here to rebuild its dist/ artifacts;
  // WARDEN-376) until its slice lands.
  for (const line of rows.split('\n')) {
    const row = parseDiscoverRow(line);
    if (!row) continue;
    const { name, status, cwd, active } = row;

    // The chat literal is shared with the companion path via buildChat(), so the
    // two discovery paths cannot drift on shape (WARDEN-272 review #5).
    const chat = buildChat(host, name, status, cwd, active, session);

    if (row.activitySecs != null) {
      chat.lastActivity = windowActivityToMs(row.activitySecs);
    }

    // Attach per-container CPU/memory from the docker-stats block (WARDEN-309).
    // Attached HERE in discover() ONLY — NEVER in buildChat, whose literal is
    // shared byte-for-byte with the unmerged companion transport (WARDEN-272);
    // perturbing it breaks that shared contract. A container with no stats row
    // (stats unavailable, or a non-yatfa container) simply omits the fields.
    const s = stats[name];
    if (s) {
      if (s.cpuPct != null) chat.cpuPct = s.cpuPct;
      if (s.memPct != null) chat.memPct = s.memPct;
      if (s.memUsage) chat.memUsage = s.memUsage;
    }

    chats.push(chat);
  }

  sortChats(chats);
  return { host, ok: true, chats };
}

// Check which catalog sessions are alive on a host (one ssh round-trip).
//
// `opts.activity === false` is the lean path (the 60s lifecycle sweep): it skips
// the second-pass capture below exactly as discover() (:272) and discoverAll()'s
// LOCAL catalog branch (:418) already do. The lifecycle diff needs only
// alive/dead transitions, and this block costs one NON-pooled ssh capture-pane
// plus a chats.json read-modify-write per active session. (WARDEN-994; the
// omission was drift — WARDEN-245 added the stamp a day after WARDEN-147 added
// the guards, to a helper that had no `opts`.)
//
// `deps` is a test seam mirroring discover()'s at :197 — the ssh calls and the
// catalog write are injectable so the lean/non-lean split is assertable without
// real ssh or touching chats.json. Defaults are the real ones, so production
// behavior is unchanged. WARDEN-1371 adds the routing seam: both remote legs
// (the alive-check and the window_activity read) deliver through
// `deps.deliverRemoteScript ?? deliverRemoteScript` when
// `deps.isCompanionTransportEnabled ?? isCompanionTransportEnabled` says the
// toggle is on — companion-or-fail, no raw-ssh fallback — and keep the exact
// pre-1371 runWithPool/run delivery when it is off.
//
// WARDEN-1371: the companion-transport routing predicate for discoverManual's
// two catalog-discovery legs. Same shape as discover()'s guard above — REMOTE
// hosts only (the companion serves remote hosts; a (local) host must keep its
// default path), and only when WARDEN_COMPANION_TRANSPORT=1. Evaluated once PER
// LEG — twice per discoverManual call (alive-check, then the activity read) —
// not once per call. A single call cannot split its transports midway in
// practice because the toggle is env-stable within a call; note this is NOT a
// cache — deliverRemoteScript re-reads the toggle internally anyway, so caching
// the read here would strengthen nothing. Toggle OFF keeps every leg
// byte-for-byte on its pre-1371 transport.
function viaCompanion(host, deps = {}) {
  return host !== LOCAL && (deps.isCompanionTransportEnabled ?? isCompanionTransportEnabled)() && !isCompanionExcludedHost(host);
}

export async function discoverManual(host, entries, cfg, opts = {}, deps = {}) {
  const runFn = deps.run ?? run;
  const runWithPoolFn = deps.runWithPool ?? runWithPool;
  const stampFn = deps.stampCatalogActivity ?? stampCatalogActivity;
  const stampCwdFn = deps.stampCatalogCwd ?? stampCatalogCwd;
  const stampRestoreFn = deps.stampCatalogRestoreCmd ?? stampCatalogRestoreCmd;
  const clearRestoreFn = deps.clearCatalogRestoreCmd ?? clearCatalogRestoreCmd;
  const sessions = entries.map((e) => e.session).filter((s) => NAME_RE.test(s));
  const activeMap = {};
  // WARDEN-1422 rework: the probe's ANSWER is carried, not just its parse.
  // `probeAnswered` stays false when no valid name asked anything (empty
  // `sessions`) or when the probe itself FAILED (res.ok false — SSH blip,
  // companion-channel death, timeout); entries then hydrate `active: null` —
  // the same unknown-not-stopped model toCatalogChat already speaks for lazy
  // discovery — instead of a fabricated `false`. Display reads null exactly as
  // it read the old false (falsy → inactive), but the temporary-entry GC in
  // discoverHost keys on `active === false` STRICTLY, so an unanswered probe
  // can never be misread as "confirmed stopped" and delete running unnamed
  // shells from chats.json (see gcDeadTemporaryEntries).
  let probeAnswered = false;
  if (sessions.length) {
    const script = `for s in ${sessions.join(' ')}; do if tmux has-session -t "$s" >/dev/null 2>&1; then printf '1 %s\\n' "$s"; else printf '0 %s\\n' "$s"; fi; done`;
    const res = viaCompanion(host, deps)
      ? await (deps.deliverRemoteScript ?? deliverRemoteScript)(host, script, { timeout: (cfg.connectTimeout ?? 10) * 1000 + 15000, run: runWithPoolFn }, cfg, deps)
      : await runWithPoolFn(host, script, { timeout: (cfg.connectTimeout ?? 10) * 1000 + 15000 }, cfg);
    if (res.ok) {
      probeAnswered = true;
      for (const line of res.stdout.split('\n')) {
        const m = line.match(/^([01]) (\S+)$/);
        if (m) activeMap[m[2]] = m[1] === '1';
      }
    }
  }

  // First pass: create result objects and identify active sessions.
  // Inactive sessions hydrate lastActivity from the persisted catalog entry so a
  // chat that just went dead still carries a usable last-known-activity for
  // recency ordering in Fleet Health (WARDEN-245).
  const result = entries.map(e => ({ ...e, active: probeAnswered ? !!activeMap[e.session] : null, lastActivity: e.lastActivity ?? null }));
  const activeEntries = result.filter(e => e.active);

  // Second pass: capture activity timestamps concurrently for all active sessions.
  // Skipped in the lean path (opts.activity === false, the lifecycle poll): that
  // diff needs only alive/dead transitions, and each capture here is a fresh
  // NON-pooled ssh (plain `run`, not runWithPool) plus a chats.json write.
  // Inactive/lean entries still carry the persisted lastActivity hydrated above,
  // so WARDEN-245's recency ordering is preserved. (WARDEN-994)
  if (opts.activity !== false && activeEntries.length > 0) {
    await Promise.all(
      activeEntries.map(entry => {
        // WARDEN-1340: tmux's own #{window_activity} — the window's last OUTPUT
        // in epoch seconds — replaces the `capture-pane -S - -E - | head -1` this
        // leg used to run. The old command read the OLDEST line of the
        // scrollback (a frozen clock) and cost the same ssh round-trip; the new
        // one is strictly cheaper AND correct. Lean (opts.activity === false,
        // the lifecycle poll) still skips this pass entirely, exactly as before
        // (WARDEN-994).
        //
        // WARDEN-1371: the transport is routable — companion channel when the
        // toggle is on (companion-or-fail: a dead channel surfaces as an
        // ok:false envelope here, stamping nothing), the pre-1371 un-pooled
        // `run` otherwise, byte-for-byte. The script string is identical on
        // both transports.
        const activityPromise = viaCompanion(host, deps)
          ? (deps.deliverRemoteScript ?? deliverRemoteScript)(host, `tmux display-message -p -t ${entry.session} '${PROBE_FORMAT}'`, { timeout: 1000, run: runFn }, cfg, deps)
          : runFn(host, `tmux display-message -p -t ${entry.session} '${PROBE_FORMAT}'`, { timeout: 1000 });
        // The chain MUST be RETURNED from the .map callback: discoverManual's
        // `await Promise.all(...)` holds the fan open until every activity read
        // AND its stampCatalogActivity write completes, because both real
        // callers (discoverHost's GET /api/discover response and discoverAll's
        // lifecycle resultObjects) read entry.lastActivity at the RETURN
        // instant (WARDEN-245's recency ordering serves exactly that value). A
        // discarded chain hands Promise.all [undefined,...], which resolves
        // immediately and serves the stale/persisted value instead. (Review
        // finding, WARDEN-1371 round 1 — proven on both toggle paths.)
        return activityPromise
          .then(async activityRes => {
            if (activityRes.ok) {
              // windowActivityToMs converts epoch SECONDS → the ms lastActivity
              // contract BEFORE stampCatalogActivity (ms-since-epoch; raw
              // seconds would read as ~1970 and its only-when-fresher guard
              // would then reject real updates forever).
              const { cwd, ts, restoreCmd } = parseDisplayProbe(activityRes.stdout);
              if (ts != null) {
                entry.lastActivity = ts;
                // Persist while alive so the value survives the chat later going
                // inactive AND a warden restart (WARDEN-245). Best-effort: a reject
                // propagates to the .catch below (never blocks discovery).
                await stampFn(host, entry.session, entry.lastActivity);
              }
              // WARDEN-2234: the pane's real cwd, same single call. A blank path
              // stamps nothing; a failed probe never reaches here.
              if (cwd) {
                entry.cwd = cwd;
                await stampCwdFn(host, entry.session, cwd);
              }
              // WARDEN-2236: the recorded restore command, stored never run. An
              // unset/invalid option stamps nothing (blank never clears).
              const rc = normalizeRestoreCmd(restoreCmd);
              if (rc) {
                entry.restoreCmd = rc;
                await stampRestoreFn(host, entry.session, rc);
              } else if (isRestoreCmdClear(restoreCmd)) {
                // WARDEN-2264: the program took its record back ('-'); only an
                // answered probe gets here, so a dead probe keeps the command.
                delete entry.restoreCmd;
                await clearRestoreFn(host, entry.session);
              }
            }
          })
          .catch(err => {
            console.warn(`Failed to capture activity for ${entry.session}:`, err instanceof Error ? err.message : String(err));
          });
      })
    );
  }

  return result;
}

// `deps` is a test seam mirroring discover()'s at :197 and discoverManual()'s at
// :314. It exists so the lean flag's ARRIVAL at the remote catalog branch is
// observable behaviorally — a guard inside discoverManual is dead code unless
// this function forwards the flag, and that forward is otherwise unreachable
// from a test (this function does its own loadCatalog + real ssh). Defaults are
// the real ones and no caller passes a 4th argument, so production behavior is
// unchanged. (WARDEN-994)
export async function discoverAll(hosts, cfg, opts = {}, deps = {}) {
  const discoverFn = deps.discover ?? discover;
  const discoverManualFn = deps.discoverManual ?? discoverManual;
  const loadCatalogFn = deps.loadCatalog ?? loadCatalog;
  const results = await Promise.all(hosts.map((h) => discoverFn(h, cfg, { activity: opts.activity })));
  let all = [];
  const errors = results.filter((r) => !r.ok).map((r) => ({ host: r.host, error: r.error }));
  for (const r of results) if (r.ok) all = all.concat(r.chats);

  // catalog chats (all kind:'tmux' now): local host → local tmux; remote → ssh.
  const catalog = await loadCatalogFn();
  if (catalog.length) {
    const byHost = {};
    for (const e of catalog) (byHost[e.host || LOCAL] ||= []).push(e);
    await Promise.all(Object.entries(byHost).map(async ([host, entries]) => {
      // Local: ONE async list-sessions (runLocalTmux) resolves every catalog
      // chat's alive/dead state via Set membership — not N blocking has-session
      // calls. On a FAILED probe (!ok) every entry reads inactive — the same
      // display verdict the old empty-Set return gave — but nothing is destroyed
      // on that reading: the temporary-entry GC lives in discoverHost and gates
      // on the probe's ok there (WARDEN-1422 rework).
      let actives;
      if (host === LOCAL) {
        const { ok: probeOk, alive } = await (deps.localAliveSessions ?? localAliveSessions)();
        // WARDEN-2305: a shell closed on purpose leaves the list (answered probe only).
        const closedGone = await dropClosedLocalShells(entries, probeOk, alive, deps);
        await armLiveLocalShells(entries.filter((e) => !closedGone.has(e.session)), probeOk, alive, deps);
        actives = entries.filter((e) => !closedGone.has(e.session)).map((e) => ({ e, active: probeOk ? alive.has(e.session) : false }));
      } else {
        actives = (await discoverManualFn(host, entries, cfg, { activity: opts.activity })).map((e) => ({ e, active: e.active }));
      }

      // Create result objects first. Inactive catalog chats hydrate lastActivity
      // from the persisted entry so a just-dead chat keeps a usable last-known
      // activity for Fleet Health recency ordering (WARDEN-245).
      const resultObjects = actives.map(({ e, active }) => ({
        id: `${host}:${e.session}`, key: e.session, kind: 'tmux',
        host, container: null, session: e.session,
        project: host === LOCAL ? 'local' : 'manual', role: 'claude', name: e.name || e.session,
        cwd: e.cwd, cmd: e.cmd,
        ...(e.restoreCmd ? { restoreCmd: e.restoreCmd } : {}),
        active, status: active ? 'running' : 'idle',
        lastActivity: e.lastActivity ?? null,
        ...(e.temporary ? { temporary: true } : {}),
        ...(e.nameAuto ? { nameAuto: true } : {}),
      }));

      // Capture activity timestamps concurrently for active local sessions.
      // Skipped in the lean path (lifecycle poll) — that diff needs only alive/dead.
      const activeLocalSessions = resultObjects.filter(obj => obj.active && host === LOCAL);
      if (opts.activity !== false && activeLocalSessions.length > 0) {
        await Promise.all(
          activeLocalSessions.map(obj =>
            // runLocalTmux is async (WARDEN-440): each display-message runs as a
            // non-blocking concurrent spawn, so this per-active-session sweep
            // never holds the event loop. WARDEN-1340: #{window_activity} (epoch
            // seconds of the window's last OUTPUT) replaces the full-scrollback
            // capture whose head-of-buffer read the OLDEST pane line.
            (deps.runLocalTmux ?? runLocalTmux)(['display-message', '-p', '-t', obj.session, PROBE_FORMAT])
              .then(async activityRes => {
                if (activityRes.ok) {
                  // ×1000 → ms BEFORE stampCatalogActivity (see discoverManual).
                  const { cwd, ts, restoreCmd } = parseDisplayProbe(activityRes.stdout);
                  if (ts != null) {
                    obj.lastActivity = ts;
                    // Persist while alive so lastActivity survives the chat going
                    // inactive and a warden restart (WARDEN-245). Best-effort.
                    await (deps.stampCatalogActivity ?? stampCatalogActivity)(host, obj.session, obj.lastActivity);
                  }
                  // WARDEN-2234: persist the pane's real cwd (blank stamps nothing).
                  if (cwd) {
                    obj.cwd = cwd;
                    await (deps.stampCatalogCwd ?? stampCatalogCwd)(host, obj.session, cwd);
                  }
                  // WARDEN-2236: persist the recorded restore command (never run).
                  const rc = normalizeRestoreCmd(restoreCmd);
                  if (rc) {
                    obj.restoreCmd = rc;
                    // WARDEN-2272: stamping promotes a temporary shell to a saved
                    // chat; mirror it on the in-flight object so this pass lists it.
                    if (await (deps.stampCatalogRestoreCmd ?? stampCatalogRestoreCmd)(host, obj.session, rc)) delete obj.temporary;
                  } else if (isRestoreCmdClear(restoreCmd)) {
                    // WARDEN-2264: explicit take-back ('-').
                    delete obj.restoreCmd;
                    await (deps.clearCatalogRestoreCmd ?? clearCatalogRestoreCmd)(host, obj.session);
                  }
                }
              })
              .catch(err => {
                console.warn(`Failed to capture activity for local session ${obj.session}:`, err instanceof Error ? err.message : String(err));
              })
          )
        );
      }

      all.push(...resultObjects);
    }));
  }

  // WARDEN-1422: the lifecycle diff observes SAVED sessions and yatfa agents.
  // Unnamed shells are unlisted everywhere and must not emit lifecycle noise
  // (an agent_ended ping for a shell nobody named is exactly the false signal
  // the event log exists to avoid).
  all = all.filter((c) => !c.temporary);
  const pins = new Set(cfg.pins || []);
  all.sort((a, b) => compareChats(a, b, pins));
  return { chats: all, errors };
}

// ---------------- lazy discovery ----------------

// Build the chat object for a catalog/manual entry. `active` may be true | false | null
// (null = undiscovered, in lazy mode). Single source of truth for the tmux-catalog shape
// (mirrors the inline build in discoverAll above). `lastActivity` is the LIVE-captured
// value (null for inactive/undiscovered chats); when it is null we fall back to the
// entry's persisted last-known activity so a dead chat still orders by recency in
// Fleet Health and survives a warden restart (WARDEN-245).
function toCatalogChat(host, entry, active, lastActivity) {
  return {
    id: `${host}:${entry.session}`, key: entry.session, kind: 'tmux',
    host, container: null, session: entry.session,
    project: host === LOCAL ? 'local' : 'manual', role: 'claude',
    name: entry.name || entry.session, cwd: entry.cwd, cmd: entry.cmd,
    ...(entry.restoreCmd ? { restoreCmd: entry.restoreCmd } : {}),
    active,
    status: active == null ? 'unknown' : (active ? 'running' : 'idle'),
    lastActivity: lastActivity ?? entry.lastActivity ?? null,
    // WARDEN-1422: an unnamed shell's temporary flag rides the discovered chat so
    // the listing layer (/api/chats, /api/discover, /api/health) can filter it from
    // every surface while the in-memory cache — and therefore resolve()/pane
    // attach/kill — still sees it.
    ...(entry.temporary ? { temporary: true } : {}),
    // WARDEN-2254: the name is a generated folder default, not owner text — the
    // telemetry names snapshot withholds it.
    ...(entry.nameAuto ? { nameAuto: true } : {}),
  };
}
// Remove dead temporary entries from the catalog: "temporary + stopped → gone
// permanently, appears nowhere" (WARDEN-1422). A temporary shell's whole point
// is that nobody named it, so once its tmux session dies there is nothing to
// respawn and no list it could ever reappear in — keeping the entry would only
// litter chats.json. Called from the on-demand discover paths (host click /
// per-host poll), which already resolved aliveness; serialized through
// mutateCatalog like every other catalog write. Best-effort: a failure must not
// break the discover that triggered it.
async function gcDeadTemporaryEntries(host, deadEntries) {
  if (!deadEntries.length) return;
  try {
    await mutateCatalog((catalog) => {
      const dead = new Set(deadEntries.map((d) => `${d.host || host}:${d.session}`));
      return catalog.filter((e) => !dead.has(`${e.host || LOCAL}:${e.session}`));
    });
  } catch (err) {
    console.warn(`Failed to gc dead temporary sessions on ${host}:`, err instanceof Error ? err.message : String(err));
  }
}

// WARDEN-2305 (roadmap WARDEN-2231 "Closed is not dead"): drop saved LOCAL shells
// the user ended on purpose. A shell armed at spawn (tmux.js) leaves its name in
// the closed-sessions marker when its session ends inside a living tmux server; a
// session lost with the server never does, so it keeps listing as stopped and
// stays restorable. An entry is dropped only when the marker names it AND the
// probe ANSWERED (`probeOk`) AND the session is not alive. WARDEN-2319: the marker names a chat with its own `cmd` only when that command
// exited with status 0 (tmux.js cleanExitCmdArgv); a crashed command or a lost
// server leaves no line, so it stays restorable. Callers pass the entries
// of ONE local probe; returns the set of dropped session names (already gone from
// the catalog). Best-effort: a failure never breaks the discovery that called it.
async function dropClosedLocalShells(entries, probeOk, alive, deps) {
  const dropped = new Set();
  if (!probeOk || !entries.length) return dropped;
  try {
    const closed = await (deps.readClosedSessions ?? readClosedSessions)();
    if (!closed.size) return dropped;
    const dead = entries.filter((e) => closed.has(e.session) && !alive.has(e.session));
    await gcDeadTemporaryEntries(LOCAL, dead);
    for (const d of dead) dropped.add(d.session);
    // Marker lines for sessions the catalog no longer holds (just dropped, or
    // removed by other means) have nothing left to say.
    const keep = new Set(entries.filter((e) => !dropped.has(e.session)).map((e) => e.session));
    await (deps.pruneClosedSessions ?? pruneClosedSessions)(keep);
  } catch (err) {
    console.warn('Failed to drop closed local shells:', err instanceof Error ? err.message : String(err));
  }
  return dropped;
}

// WARDEN-2311: sessions whose closed-session hook this process has armed at
// discovery. A shell that was already running when Warden updated (or whose tmux
// server was started outside spawn) was never armed by spawn, so closing it would
// leave a permanent "Stopped" entry. Module-level so each live shell is armed once
// per process, not once per poll; a restart empties it and re-arming is an
// idempotent overwrite of the same indexed hook.
const armedClosedHooks = new Set();

// On an ANSWERED local probe: forget armed sessions that are no longer alive (so a
// respawn re-arms), then arm each live, non-temporary, no-cmd entry not yet armed.
// A failed probe changes nothing. cmd chats are never armed — a crashing command
// stays restorable. Best-effort: never throws.
async function armLiveLocalShells(entries, probeOk, alive, deps) {
  if (!probeOk) return;
  try {
    for (const s of [...armedClosedHooks]) if (!alive.has(s)) armedClosedHooks.delete(s);
    const todo = entries.filter((e) => !e.container && !e.temporary && !e.cmd && alive.has(e.session) && !armedClosedHooks.has(e.session));
    await Promise.all(todo.map(async (e) => {
      // Mark first so a concurrent discovery pass does not arm the same session too.
      armedClosedHooks.add(e.session);
      const runLocal = deps.runLocalTmux ?? runLocalTmux;
      const ok = await (deps.armLocalClosedHook ?? armLocalClosedHook)(e.session, { runTmux: (_chat, args) => runLocal(args) });
      if (ok === false) armedClosedHooks.delete(e.session);
    }));
  } catch (err) {
    console.warn('Failed to arm closed-session hooks:', err instanceof Error ? err.message : String(err));
  }
}

// Test seam: forget what has been armed.
export function _resetArmedClosedHooks() { armedClosedHooks.clear(); }

// Disk-only catalog list — ZERO ssh. Used for the instant initial /api/chats in lazy mode.
export async function catalogChats(cfg) {
  const pins = new Set(cfg.pins || []);
  const chats = (await loadCatalog()).map((e) => toCatalogChat(e.host || LOCAL, e, null, null));
  chats.sort((a, b) => compareChats(a, b, pins));
  return { chats, errors: [] };
}

// Discover ONE host on demand: yatfa docker containers + that host's catalog chats, with
// live active/lastActivity. Called when the user clicks a host. SSH cost is bounded to the
// single host. Returns { host, chats }.
//
// `deps` is a test seam mirroring discover()'s (:259), discoverManual()'s (:376) and
// discoverAll()'s (:482): localAliveSessions / discover / discoverManual are injectable so
// the WARDEN-1422 rework's GC gates — "a failed aliveness probe must never be read as
// confirmed stopped" — are observable end-to-end (catalog entry survives) without real
// tmux or ssh. Defaults are the real functions; no production caller passes a 3rd argument.
export async function discoverHost(host, cfg, deps = {}) {
  const discoverFn = deps.discover ?? discover;
  const localAliveSessionsFn = deps.localAliveSessions ?? localAliveSessions;
  const discoverManualFn = deps.discoverManual ?? discoverManual;
  const pins = new Set(cfg.pins || []);
  const chats = [];

  if (host === LOCAL) {
    const entries = (await loadCatalog()).filter((e) => (e.host || LOCAL) === LOCAL);
    // ONE async list-sessions (runLocalTmux) resolves every local catalog chat's
    // alive/dead state — not N blocking has-session calls (this runs on the
    // frontend's 60s /api/discover refresh for THIS_MACHINE too).
    const { ok: probeOk, alive } = await localAliveSessionsFn();
    // WARDEN-1422: a temporary shell whose tmux session died is gone for good —
    // drop its catalog entry so chats.json never accumulates unlisted corpses.
    // WARDEN-1422 rework: GC ONLY on an answered probe. A failed list-sessions
    // (broken tmux, spawn error, connect blip) reports NOTHING — its empty set is
    // "could not ask", not "confirmed stopped" — and GC-ing on it stripped every
    // running unnamed shell from chats.json, leaving live panes unresolvable and
    // unsavable. A failed probe therefore GCs nothing; the entries are re-read on
    // the next poll and dropped there once tmux answers again.
    const deadTemps = probeOk ? entries.filter((e) => e.temporary && !alive.has(e.session)) : [];
    await gcDeadTemporaryEntries(host, deadTemps);
    const deadTempSessions = new Set(deadTemps.map((d) => d.session));
    // WARDEN-2305: a shell closed on purpose leaves the list too (answered probe only).
    const closedGone = await dropClosedLocalShells(entries.filter((e) => !deadTempSessions.has(e.session)), probeOk, alive, deps);
    await armLiveLocalShells(entries.filter((e) => !deadTempSessions.has(e.session) && !closedGone.has(e.session)), probeOk, alive, deps);
    const objs = entries.filter((e) => !deadTempSessions.has(e.session) && !closedGone.has(e.session)).map((e) => ({
      e, o: toCatalogChat(LOCAL, e, alive.has(e.session), null),
    })).map((x) => x.o);
    await Promise.all(objs.filter((o) => o.active).map((o) =>
      // runLocalTmux is async (WARDEN-440): concurrent, non-blocking calls.
      // WARDEN-1340: #{window_activity} (epoch seconds of the window's last
      // OUTPUT) replaces the full-scrollback capture whose head-of-buffer read
      // the OLDEST pane line (a frozen clock, or the ring buffer's eviction
      // edge once history-limit was reached).
      (deps.runLocalTmux ?? runLocalTmux)(['display-message', '-p', '-t', o.session, PROBE_FORMAT])
        .then(async (r) => {
          if (r.ok) {
            // ×1000 → ms BEFORE stampCatalogActivity (see discoverManual).
            const { cwd, ts, restoreCmd } = parseDisplayProbe(r.stdout);
            if (ts != null) {
              o.lastActivity = ts;
              // Persist while alive so lastActivity survives the chat going
              // inactive and a warden restart (WARDEN-245). Best-effort.
              await (deps.stampCatalogActivity ?? stampCatalogActivity)(LOCAL, o.session, o.lastActivity);
            }
            // WARDEN-2234: persist the pane's real cwd (blank stamps nothing).
            if (cwd) {
              o.cwd = cwd;
              await (deps.stampCatalogCwd ?? stampCatalogCwd)(LOCAL, o.session, cwd);
            }
            // WARDEN-2236: persist the recorded restore command (never run).
            const rc = normalizeRestoreCmd(restoreCmd);
            if (rc) {
              o.restoreCmd = rc;
              // WARDEN-2272: stamping promotes a temporary shell to a saved chat;
              // mirror it on the in-flight object so this pass lists it.
              if (await (deps.stampCatalogRestoreCmd ?? stampCatalogRestoreCmd)(LOCAL, o.session, rc)) delete o.temporary;
            } else if (isRestoreCmdClear(restoreCmd)) {
              // WARDEN-2264: explicit take-back ('-').
              delete o.restoreCmd;
              await (deps.clearCatalogRestoreCmd ?? clearCatalogRestoreCmd)(LOCAL, o.session);
            }
          }
        })
        .catch(err => {
          console.warn(`Failed to capture activity for local session ${o.session}:`, err instanceof Error ? err.message : String(err));
        })
    ));
    chats.push(...objs);
  } else {
    const yatfa = await discoverFn(host, cfg); // already in chat shape
    if (yatfa.ok) chats.push(...yatfa.chats);
    const entries = (await loadCatalog()).filter((e) => (e.host || LOCAL) === host);
    if (entries.length) {
      const manual = await discoverManualFn(host, entries, cfg, {}, deps); // sets .active + .lastActivity
      // WARDEN-1422: a dead temporary shell is gone for good — drop the entry
      // AND the just-discovered object for it (a shell that died between the
      // spawn and this poll must not ride temporaryChats). The `=== false` is
      // LOAD-BEARING (WARDEN-1422 rework): discoverManual hydrates `active: null`
      // when its has-session probe did not ANSWER (ssh blip, companion-channel
      // death) — unknown, not stopped — and a null must never GC the entry, or
      // one blip strips every running unnamed shell on the host from chats.json.
      const deadTemps = manual.filter((m) => m.temporary && m.active === false);
      await gcDeadTemporaryEntries(host, deadTemps);
      const deadTempSessions = new Set(deadTemps.map((d) => d.session));
      chats.push(...manual.filter((m) => !deadTempSessions.has(m.session)).map((m) => toCatalogChat(host, m, m.active, m.lastActivity)));
    }
  }

  chats.sort((a, b) => compareChats(a, b, pins));
  return { host, chats };
}

// Build the batched, sentinel-framed capture script for one host's panes. Each
// pane is bracketed by ___B_<key>___ / ___E_<key>___ sentinels; the tmux
// invocation is `docker exec <container> tmux` when a container is set, else
// bare `tmux` (so bare-tmux / manual chats still work). This is the canonical
// framing BOTH the default runWithPool path and the Go companion
// (companion/main.go buildCaptureScript) reproduce — extracted so the contract
// is unit-testable in one place.
export function buildCaptureScript(list) {
  return list.map((c) => {
    const t = c.container ? `docker exec ${shellQuote(c.container)} tmux` : 'tmux';
    const s = shellQuote(paneTarget(c.session, c.container));
    return `printf '___B_${c.key}___\\n'; ${t} capture-pane -t ${s} -p -e -S -60 -E - 2>/dev/null; printf '\\n___E_${c.key}___\\n'`;
  }).join('; ');
}

// Parse the stdout of the batched capture script into a key->content map. A
// ___B_<key>___ line opens a pane (resetting the buffer), ___E_<key>___ closes
// it (committing the buffered lines joined by '\n'); lines outside a block are
// ignored. This is the SAME contract the Go companion's parseCaptureSentinels
// implements — extracted so the host-side framing can be tested against it.
export function parseCaptureSentinels(stdout) {
  const out = {};
  let cur = null;
  const buf = [];
  for (const ln of (stdout || '').split('\n')) {
    const b = ln.match(/^___B_(.+)___$/);
    if (b) { cur = b[1]; buf.length = 0; continue; }
    const e = ln.match(/^___E_(.+)___$/);
    if (e) { if (cur) out[cur] = buf.join('\n'); cur = null; continue; }
    if (cur != null) buf.push(ln);
  }
  return out;
}

// Capture tmux pane content from multiple chats concurrently.
// Groups by host to minimize SSH round-trips. Returns a map of HOST-QUALIFIED
// chat id (c.id, `${host}:${name}`) -> pane content. (WARDEN-1223)
// `deps` is a test seam (defaults to {} in production, where capturePanesViaCompanion
// bootstraps the real SSH channel) forwarded to the companion transport so the
// WARDEN-413 skip path is drivable end-to-end with a fake channel, and it also drives
// the per-host routing gate (`deps.isCompanionTransportEnabled` overrides the
// module-level toggle — the standard seam form). (WARDEN-413)
export async function capturePanes(chats, cfg = {}, deps = {}) {
  const byHost = {};
  for (const c of chats) (byHost[c.host] ||= []).push(c);
  const out = {};
  // WARDEN-1223: the result map is keyed by the HOST-QUALIFIED chat id (c.id,
  // `${host}:${name}`), never the bare `key`. Within one host the bare key is
  // unique (it is a container or tmux session name), but two hosts may each run
  // a same-named session — keying the flat map on the bare name collapses them
  // into one slot, so one agent is badged from the other's terminal and the
  // second host's capture failure is masked by the first host's entry. Each
  // per-host capture below still runs on bare keys (the sentinel/script and
  // companion contracts are unchanged — the bare key IS unique per host); this
  // helper is where a host-local result is promoted to the host-qualified slot.
  const mergeHost = (host, panes) => {
    for (const c of byHost[host] || []) {
      if (panes && Object.prototype.hasOwnProperty.call(panes, c.key)) {
        out[c.id] = panes[c.key];
      }
    }
  };
  await Promise.all(Object.entries(byHost).map(async ([host, list]) => {
    if (host === LOCAL) {
      // WARDEN-440: capture each LOCAL pane via async runLocalTmux, concurrently.
      // The previous `for` loop awaited a SYNCHRONOUS runLocalTmux per pane, so
      // with N open local panes the 2s pane monitor held the event loop for
      // N × (tmux spawn cost) every tick — every other request (open Settings,
      // type into a pane) queued behind it. Async + Promise.all collapses that to
      // ≈ one spawn of wall-clock AND frees the event loop entirely: spawns run
      // off-thread, so HTTP/WS/timers stay responsive during monitor ticks.
      await Promise.all(list.map(async (c) => {
        const r = await runLocalTmux(['capture-pane', '-t', c.session || c.container, '-p', '-e', '-S', '-60', '-E', '-']);
        if (r.ok) out[c.id] = r.stdout;
      }));
      return;
    }
    // Experimental companion transport (WARDEN-276): for REMOTE hosts, when
    // WARDEN_COMPANION_TRANSPORT=1 is set, route capture-pane through the
    // persistent companion channel (zero per-op ssh handshakes across the
    // polling cadence). The default runWithPool path below is byte-for-byte
    // unchanged and remains the default. companion-or-fail: on failure we DO
    // NOT fall back to raw SSH — the error is surfaced and the panes map is
    // simply empty for this host (opt out via the env var).
    if ((deps.isCompanionTransportEnabled ?? isCompanionTransportEnabled)() && !isCompanionExcludedHost(host)) {
      // WARDEN-413: if a live subscription is pushing fresh deltas for this host,
      // render from the in-memory delta cache and SKIP the capturePanes RPC — the
      // success gate (idle companion host -> ZERO capturePanes RPCs per monitor
      // tick). Freshness is the liveness backstop: a stalled/dead push ages out
      // within PANE_DELTA_FRESH_MS and capturePanes resumes polling, so a frozen
      // push can never freeze the UI. The cache is in-memory only.
      if (hasFreshPaneDelta(host)) {
        mergeHost(host, readPaneDeltas(host, list.map((c) => c.key)));
        return;
      }
      const r = await capturePanesViaCompanion(host, list, cfg, {}, deps);
      if (r.ok) mergeHost(host, r.panes);
      return;
    }
    const script = buildCaptureScript(list);
    const res = await runWithPool(host, script, { timeout: 15000 }, cfg);
    if (!res.ok) return;
    mergeHost(host, parseCaptureSentinels(res.stdout));
  }));
  return out;
}

/**
 * Resolve a chat ID substring to a single chat object.
 * @param {string} id - User-provided ID substring
 * @param {Array} cachedChats - Current cached chat list
 * @param {Function} refreshFn - Async function that returns {chats, errors}
 * @returns {{chat?: object, error?: string}} Returns {chat} on success, {error} on failure
 */
export function resolveChat(id, cachedChats, refreshFn) {
  // First pass: exact matches (highest priority)
  const exactMatches = cachedChats.filter((c) =>
    c.id === id ||
    (c.key && c.key === id) ||
    c.container === id ||
    (c.session && c.session === id)
  );

  if (exactMatches.length === 1) return { chat: exactMatches[0] };
  if (exactMatches.length > 1) {
    return { error: `ambiguous "${id}" matches: ${exactMatches.map((c) => c.id).join(', ')}` };
  }

  // Second pass: substring matches (lower priority)
  const substringMatches = cachedChats.filter((c) =>
    (c.id && c.id.endsWith(':' + id)) ||
    (c.container && c.container.includes(id)) ||
    (c.session && c.session.includes(id)) ||
    (c.id && c.id.includes(id)) ||
    c.project === id ||
    c.role === id
  );

  if (substringMatches.length === 1) return { chat: substringMatches[0] };
  if (substringMatches.length > 1) {
    return { error: `ambiguous "${id}" matches: ${substringMatches.map((c) => c.id).join(', ')}` };
  }

  // No match found - signal that refresh is needed (caller will invoke refreshFn)
  return { needsRefresh: true };
}

/**
 * Resolve a chat with automatic refresh on no match.
 * This is a convenience wrapper that handles the refresh logic inline.
 * @param {string} id - User-provided ID substring
 * @param {Array} cachedChats - Current cached chat list (will be updated if refresh happens)
 * @param {Function} refreshFn - Async function that returns {chats, errors}
 * @returns {{chat?: object, error?: string, errors?: Array}} Returns {chat} on success, {error} on failure
 */
export async function resolveChatWithRefresh(id, cachedChats, refreshFn) {
  const result = resolveChat(id, cachedChats, refreshFn);

  // If we got a definitive result or error, return it
  if (!result.needsRefresh) {
    return result;
  }

  // No match in cache - trigger refresh
  const { chats, errors } = await refreshFn();

  // Try matching again with fresh data (FULL matching logic via resolveChat)
  const result2 = resolveChat(id, chats, null);

  if (result2.chat) return { chat: result2.chat, errors };
  if (result2.error) return { error: result2.error, errors };

  return { error: `no chat matches "${id}"`, errors };
}
