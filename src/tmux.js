// tmux operations for a chat. Each chat is a tmux session (yatfa: inside a docker
// container; manual: a host/local tmux session). This module builds tmux argv and
// executes them via the transport layer (ssh.js runTmux/attachTmux), which routes
// to a remote host over SSH or to this machine locally. tmux is required everywhere.
import { runTmux, attachTmux, attachInteractiveTmux, toMsysPath, splitCmd, buildAttachCommand, buildAttachRemoteScript, buildAttachInteractiveCommand, buildRunCommand } from './ssh.js';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { isNativeLocal } from './winsession.js';
import { buildCleanExitArgv } from './restorePrompt.js';
import { isCompanionTransportEnabled, isCompanionExcludedHost, hasSession as companionHasSession, spawnSession, killSession, resize as companionResize, send as companionSend, sendKey as companionSendKey, attachSession as companionAttachSession, execInContext } from './companion.js';

const sess = (chat, cfg) => (chat && chat.session) || (cfg && cfg.tmuxSession) || 'agent';

export const ALLOWED_KEYS = new Set([
  'Escape', 'C-c', 'C-d', 'C-u', 'C-k', 'Enter', 'Tab', 'BSpace',
  'Up', 'Down', 'Left', 'Right', 'Home', 'End', 'PageUp', 'PageDown',
  'Space', 'F1', 'F2',
]);

// Capture the pane: colored scrollback (ANSI via -e), up to `lines` back.
//
// Companion routing (WARDEN-1329, roadmap WARDEN-270): for a REMOTE host under
// WARDEN_COMPANION_TRANSPORT=1 the capture rides the persistent companion
// channel through the generic `exec` RPC (execInContext — zero per-op ssh
// spawns; the last un-gated runtime op in this module). read() fell between the
// categories prior slices were organized around — it is neither a poll nor a
// stream — and it cannot ride the batched capturePanes RPC either, which
// hardcodes `-S -60`: read()'s callers pass up to 5000 lines (/api/pane-export,
// the transcript the user downloads), so an arbitrary-depth capture is exactly
// what the generic exec RPC is for.
//
// Two delivery details a naive migration gets wrong, both pinned by
// companion-read.test.js:
//   1. The FULL pre-assembled command rides as the script with `container`
//      UNSET. runTmux's container prefix is bare `docker exec <c> tmux …` (no
//      -it, NO in-container shell); passing `container` would have the host
//      rebuild `docker exec <c> bash -lc <script>`, inserting a login shell
//      today's path does not have (the WARDEN-1284 leg-6 nuance). Both paths
//      assemble through ONE builder (ssh.js buildRunCommand), so the delivered
//      command is identical by construction, not by two kept-in-sync literals.
//   2. The deadline is passed EXPLICITLY. The default path passes no
//      opts.timeout to runTmux, so run()'s 30000 applies; execInContext
//      defaults to 8000 — a silent 30s→8s downgrade that would turn a slow
//      5000-line export into a timeout. 30000 keeps today's ceiling.
//
// execInContext resolves the SAME {ok,code,stdout,stderr} envelope run() does,
// so the existing `if (!r.ok) throw` covers the companion path unchanged —
// companion-or-fail: a dead channel throws, never a silent runTmux retry, and
// a stale cached binary predating the `exec` RPC surfaces the actionable
// too-old error execInContext emits (no {unsupported:true} degradation — a
// silent per-op fallback would quietly re-pay the spawns this migration
// removes). LOCAL never routes through the companion. `deps.runTmux` /
// `deps.companionExec` / `deps.isCompanionTransportEnabled` are optional test
// seams (production callers omit them; mirrors send / sendKey / hasSession).
const COMPANION_READ_TIMEOUT_MS = 30000; // parity with run()'s default (ssh.js) — NOT execInContext's 8000

export async function read(chat, cfg, lines = 500, deps = {}) {
  const args = ['capture-pane', '-t', sess(chat, cfg), '-p', '-e', '-S', `-${lines}`, '-E', '-'];
  if (chat.host !== '(local)' && (deps.isCompanionTransportEnabled ?? isCompanionTransportEnabled)() && !isCompanionExcludedHost(chat.host)) {
    // container deliberately UNSET: the docker-exec prefix is already inside the
    // script (bare `docker exec <c> tmux …`, no in-container shell — see above).
    const r = await (deps.companionExec ?? execInContext)(
      chat.host, buildRunCommand(chat, args), { timeout: COMPANION_READ_TIMEOUT_MS }, cfg, {});
    if (!r.ok) throw new Error((r.stderr || '').trim() || `read failed (exit ${r.code})`);
    return r.stdout;
  }
  const r = await (deps.runTmux ?? runTmux)(chat, args);
  if (!r.ok) throw new Error((r.stderr || '').trim() || `read failed (exit ${r.code})`);
  return r.stdout;
}

// Send a chat message to the agent.
//
// Single-line text (no embedded newline): unchanged — literal text via
// `send-keys -l`, then a separate `Enter`.
//
// Multiline text: delivered as a single bracketed paste so the whole block is
// treated as one input instead of submitting line-by-line. `tmux paste-buffer -p`
// is the canonical paste path: it wraps the text in `\e[200~ … \e[201~` ONLY when
// the pane app has enabled bracketed paste (DECSET 2004), and sends raw newlines
// otherwise — exactly matching a real terminal paste into the same session. A
// single trailing `Enter` then submits the block as one message. Verified against
// tmux 3.3a (WARDEN-254): with the app in raw mode + bracketed paste enabled,
// the pane receives `\e[200~line1\rline2\rline3\e[201~`; with it disabled it
// receives `line1\rline2\rline3` (raw), never the markers — so we never "fix" an
// app that hasn't opted in.
//
// Companion routing (WARDEN-888, the final slice of roadmap WARDEN-270): for a
// REMOTE host under WARDEN_COMPANION_TRANSPORT=1 the whole WARDEN-254 sequence
// runs host-side in ONE atomic bash -lc script over the persistent channel (zero
// per-op SSH handshakes — the highest-frequency interactive op, typing a
// directive, is the last one that still paid a full per-message handshake). The
// companion client returns the SAME raw {ok,code,stdout,stderr} shape runTmux
// produces, so the call sites are unchanged. LOCAL never routes through the
// companion. Companion-or-fail, uniformly (WARDEN-1482): a cached host binary
// predating the `send` RPC gets the actionable too-old {ok:false} envelope (as
// exec/paste/attach do) and a DEAD channel surfaces {ok:false} too — send throws
// on both; never a silent raw-SSH fallback. sendViaRunTmux is the toggle-OFF/
// LOCAL path only.
//
// `deps.runTmux` / `deps.companionSend` / `deps.isCompanionTransportEnabled` are
// optional test seams (production callers omit them); mirrors the deps seam in
// ssh.js runWithPool, since node:test mock.module is unavailable on Node 20 and
// child_process exports are non-configurable (see ssh.test.js).
let sendSeq = 0;

// sendViaRunTmux is the default ssh.js runTmux path for send(): the WARDEN-254
// bracketed-paste sequence (single-line send-keys -l + Enter; multiline
// set-buffer / paste-buffer -p -d / send-keys Enter, with a best-effort
// delete-buffer reclaim on failure). The toggle-OFF / LOCAL path ONLY (WARDEN-1482:
// the companion route never falls back to it — a stale binary throws), kept
// extracted so the default path is byte-for-byte unchanged.
async function sendViaRunTmux(chat, cfg, text, deps) {
  const run = deps.runTmux ?? runTmux;
  const s = sess(chat, cfg);
  const str = String(text);
  if (!str.includes('\n')) {
    let r = await run(chat, ['send-keys', '-t', s, '-l', str]);
    if (r.ok) r = await run(chat, ['send-keys', '-t', s, 'Enter']);
    if (!r.ok) throw new Error((r.stderr || '').trim() || `send failed (exit ${r.code})`);
    return true;
  }
  // Multiline → bracketed paste via a per-send named buffer. The name is unique
  // per call so two concurrent sends to the same tmux server can't clobber each
  // other's buffer between the set-buffer and paste-buffer calls. `paste-buffer
  // -d` deletes the buffer after pasting (cleanup on the happy path); `--` lets
  // the data start with `-` without tmux parsing it as a flag (verified: tmux
  // otherwise errors `set-buffer: unknown flag -f`).
  const buf = `warden-send-${Date.now()}-${++sendSeq}`;
  let r = await run(chat, ['set-buffer', '-b', buf, '--', str]);
  if (r.ok) r = await run(chat, ['paste-buffer', '-p', '-d', '-b', buf, '-t', s]);
  if (r.ok) r = await run(chat, ['send-keys', '-t', s, 'Enter']);
  if (!r.ok) {
    // paste-buffer -d reclaims the buffer only on success. If paste failed
    // (e.g. the target session is dead: "can't find session"), the named
    // buffer would leak on the durable tmux server until the server is
    // killed — and a retry loop against a dead session leaks one copy of the
    // full payload every attempt. Reclaim it best-effort. delete-buffer
    // errors if the buffer is already gone (set-buffer failed, or -d already
    // deleted it on a paste that succeeded before send-keys failed) — so the
    // .catch swallows that; the happy path is unchanged (still a single -d).
    await run(chat, ['delete-buffer', '-b', buf]).catch(() => {});
    throw new Error((r.stderr || '').trim() || `send failed (exit ${r.code})`);
  }
  return true;
}

export async function send(chat, cfg, text, deps = {}) {
  const isEnabled = deps.isCompanionTransportEnabled ?? isCompanionTransportEnabled;
  if (chat.host !== '(local)' && isEnabled() && !isCompanionExcludedHost(chat.host)) {
    const res = await (deps.companionSend ?? companionSend)(chat.host, {
      container: chat.container || null,
      session: sess(chat, cfg),
      text,
    }, cfg, {});
    // Companion-or-fail: map the raw envelope to runTmux's shape and throw on any
    // failure (a dead channel, a stale binary's too-old envelope, a host-side
    // command error). Never a silent runTmux fallback — identical to the
    // spawn/kill/exec/paste/attach contract.
    const r = companionRawResult(res);
    if (!r.ok) throw new Error((r.stderr || '').trim() || `send failed (exit ${r.code})`);
    return true;
  }
  return sendViaRunTmux(chat, cfg, text, deps);
}

// sendKey sends a single special key (Enter, C-c, …). ALLOWED_KEYS is validated
// FIRST, on the JS path, for BOTH the default runTmux branch and the companion
// branch — the trust boundary stays JS-side (the host-side companion runs
// send-keys for the already-validated key verbatim, never re-validating).
// Companion routing mirrors send (WARDEN-888): REMOTE + enabled → companion RPC
// (zero per-op SSH handshakes); a stale binary's too-old envelope or a dead
// channel → throws (companion-or-fail, WARDEN-1482). LOCAL keeps runTmux. `deps.runTmux`
// / `deps.companionSendKey` / `deps.isCompanionTransportEnabled` are test seams.
export async function sendKey(chat, cfg, k, deps = {}) {
  if (!ALLOWED_KEYS.has(k)) throw new Error(`unsupported key "${k}". allowed: ${[...ALLOWED_KEYS].join(', ')}`);
  const isEnabled = deps.isCompanionTransportEnabled ?? isCompanionTransportEnabled;
  if (chat.host !== '(local)' && isEnabled() && !isCompanionExcludedHost(chat.host)) {
    const res = await (deps.companionSendKey ?? companionSendKey)(chat.host, {
      container: chat.container || null,
      session: sess(chat, cfg),
      key: k,
    }, cfg, {});
    // Companion-or-fail (WARDEN-1482): a stale binary's too-old envelope throws too.
    const r = companionRawResult(res);
    if (!r.ok) throw new Error((r.stderr || '').trim() || `key failed (exit ${r.code})`);
    return true;
  }
  const run = deps.runTmux ?? runTmux;
  const r = await run(chat, ['send-keys', '-t', sess(chat, cfg), k]);
  if (!r.ok) throw new Error((r.stderr || '').trim() || `key failed (exit ${r.code})`);
  return true;
}

// Companion transport routing for the liveness probe (WARDEN-382, slice 3 of
// roadmap WARDEN-270). For a REMOTE host under WARDEN_COMPANION_TRANSPORT=1 the
// probe takes ONE hasSession RPC round-trip over the persistent companion channel
// (zero per-op SSH handshakes — today probeSession spawns one ssh process per
// probe). The result is mapped to the SAME raw {ok,code,stdout,stderr} shape
// runTmux produces, so classifyProbe yields the identical attach reason the
// default path emits — only sharper: the companion channel separates
// reachability from session-existence, eliminating the ambiguous "transport vs
// command failure" gap the raw-SSH isTransportFailure heuristic can only guess at.
//   ok && exists      → {ok:true}                       → alive (classifyProbe null)
//   ok && !exists     → {ok:false,code:1,"can't find"}   → session_dead
//   !ok && transport  → {ok:false,code:-1}               → host_unreachable
//   !ok && !transport → {ok:false,code:1}                → session_dead (parity: the
//                                                          default path also classifies
//                                                          a host-side command failure,
//                                                          e.g. tmux missing, as dead)
// LOCAL never routes through the companion. `deps.runTmux` / `deps.companionHasSession`
// / `deps.isCompanionTransportEnabled` are optional test seams (mirrors the deps seam
// in ssh.js runWithPool / tmux send / tmux spawn+kill).
function companionHasSessionResultToProbe(res, session) {
  if (res && res.ok) {
    return res.exists
      ? { ok: true, code: 0, stdout: '', stderr: '' }
      : { ok: false, code: 1, stdout: '', stderr: `can't find session: ${session}\n` };
  }
  if (res && res.transport) {
    return { ok: false, code: -1, stdout: '', stderr: res.error || 'companion transport failed' };
  }
  return { ok: false, code: 1, stdout: '', stderr: (res && res.error) || 'companion has-session failed' };
}

async function probeViaCompanion(chat, cfg, deps) {
  const fn = deps.companionHasSession ?? companionHasSession;
  const session = sess(chat, cfg);
  const res = await fn(chat.host, { container: chat.container, session }, cfg, {});
  return companionHasSessionResultToProbe(res, session);
}

// tmux is alive for this chat? (has-session exits 0 if yes)
export async function hasSession(chat, cfg, deps = {}) {
  if (chat.host !== '(local)' && (deps.isCompanionTransportEnabled ?? isCompanionTransportEnabled)() && !isCompanionExcludedHost(chat.host)) {
    const r = await probeViaCompanion(chat, cfg, deps);
    return r.ok;
  }
  const run = deps.runTmux ?? runTmux;
  const r = await run(chat, ['has-session', '-t', sess(chat, cfg)]);
  return r.ok;
}

// Bounded liveness probe (WARDEN-231). Runs `has-session` with a timeout and
// returns the RAW {ok, code, stdout, stderr} result — unlike hasSession() which
// collapses it to a boolean. The raw result is what lets the server tell three
// cases apart:
//   ok                → the session exists; attach normally.
//   !ok && !transport → the session is absent but the host answered (tmux exits
//                       non-zero, e.g. "can't find session") → session_dead.
//   !ok && transport  → SSH never delivered the command (refused/timed-out/
//                       wedged ControlMaster) or the probe timed out → host_unreachable.
// `timeout` bounds both the remote (SIGKILL on the ssh child) and the local
// (spawnSync SIGTERM) path so a wedged host can never hang the probe forever.
// Under WARDEN_COMPANION_TRANSPORT=1 a REMOTE host probes via the companion RPC
// (see companionHasSessionResultToProbe); the timeout then bounds nothing extra
// (the channel has its own RPC timeout) but is accepted for signature parity.
export async function probeSession(chat, cfg, { timeout = 8000 } = {}, deps = {}) {
  if (chat.host !== '(local)' && (deps.isCompanionTransportEnabled ?? isCompanionTransportEnabled)() && !isCompanionExcludedHost(chat.host)) {
    return probeViaCompanion(chat, cfg, deps);
  }
  const run = deps.runTmux ?? runTmux;
  return run(chat, ['has-session', '-t', sess(chat, cfg)], { timeout });
}

// Set window-size latest so tmux follows whichever client is active (Warden's
// ConPTY SIGWINCH propagates through ssh → tmux automatically). Don't use
// `manual` — it locks the window and prevents other clients from resizing.
// One call on attach is enough; ConPTY handles subsequent resizes via SIGWINCH.
//
// Companion routing (WARDEN-409, slice 4 of roadmap WARDEN-270): for a REMOTE
// host under WARDEN_COMPANION_TRANSPORT=1 this is ONE resize RPC over the
// persistent companion channel (zero per-op SSH handshakes — today resize spawns
// one ssh process per open AND one per in-session resize). The companion client
// returns the SAME raw {ok,code,stdout,stderr} shape runTmux produces, so the
// call sites are unchanged. LOCAL never routes through the companion.
// `deps.runTmux` / `deps.companionResize` are optional test seams (mirrors
// probeSession's deps seam).
function companionRawResult(res) {
  // The companion client always returns {host, ok, code, stdout, stderr}; strip
  // the host envelope so the result is byte-identical to runTmux's {ok, code,
  // stdout, stderr} — the "both paths agree by construction" parity contract.
  if (res && res.ok) {
    return { ok: true, code: res.code ?? 0, stdout: res.stdout || '', stderr: res.stderr || '' };
  }
  return {
    ok: false,
    code: res && typeof res.code === 'number' ? res.code : -1,
    stdout: (res && res.stdout) || '',
    stderr: (res && res.stderr) || 'companion control-plane op failed',
  };
}

async function resizeViaCompanion(chat, cfg, deps) {
  const fn = deps.companionResize ?? companionResize;
  const session = sess(chat, cfg);
  const res = await fn(chat.host, { container: chat.container, session }, cfg, {});
  return companionRawResult(res);
}

// resize() fires on attach AND on every in-session resize (server.js wraps both
// in try/catch noop). Signature keeps (cols, rows) for call-site compatibility
// even though set-option window-size latest takes no geometry — the ConPTY SIGWINCH
// is what actually resizes; this just unlocks the window to follow it.
// `deps.isCompanionTransportEnabled` / `deps.companionResize` / `deps.runTmux` are
// optional test seams (production callers omit them; mirrors read / hasSession).
export async function resize(chat, cfg, _cols, _rows, deps = {}) {
  if (chat.host !== '(local)' && (deps.isCompanionTransportEnabled ?? isCompanionTransportEnabled)() && !isCompanionExcludedHost(chat.host)) {
    await resizeViaCompanion(chat, cfg, deps);
    return;
  }
  const s = sess(chat, cfg);
  const run = deps.runTmux ?? runTmux;
  await run(chat, ['set-option', '-t', s, 'window-size', 'latest']);
}

// Spawn the chat's tmux session (detached): new-session -d, cwd (msys-translated
// for local), then the command (claude / bash / …) as trailing argv. An empty
// `cmd` is honored: no trailing argv is appended, so tmux launches its own
// default shell — the host's login shell (auto-detected). This is the ＋ split
// path's "no explicit shell" case (WARDEN-223): the caller chooses the shell by
// omitting it rather than hardcoding `bash`. Every caller sets `cmd` explicitly
// (the /api/spawn handler defaults it to claude when omitted), so dropping the
// former `|| 'claude …'` fallback here only changes the empty-string case.
//
// `deps` is an optional test seam (mirrors send's deps.runTmux): inject
// isCompanionTransportEnabled / spawnSession / runTmux to drive the routing guard
// + the exact argv without real ssh. Production callers omit it.
// ---- closed-shell hook (WARDEN-2305, roadmap WARDEN-2231 "Closed is not dead") ----
//
// A shell the user ends on purpose (`exit`, Ctrl-D, kill-session) must leave the
// working list; a chat lost with its tmux server (reboot, killed server) must
// stay restorable. tmux's `session-closed` hook fires when a session ends inside
// a LIVING server and does not fire when the server itself dies — the one signal
// that tells the two apart. On a local plain shell, spawn arms it to append the
// session name to the closed-sessions marker (config.js); discovery (chats.js)
// reads the marker to drop the saved entry.
//
// The hook is armed at GLOBAL scope under a per-session array index
// (`set-hook -g session-closed[<n>]`), not as a session-scoped hook. Measured on
// tmux 3.5a: a session-scoped `session-closed` hook is delivered when a session
// is ended by `kill-session` but is NOT reliably delivered when the session ends
// because its shell exited (most `exit`/Ctrl-D endings never fired it), while the
// global form fires for both and still stays silent on `kill-server`. Each armed
// session gets its own indexed hook that only matches its own name, so unarmed
// sessions (cmd chats — they record a clean exit instead, WARDEN-2319 — and sessions warden did not spawn) write nothing, and the hook
// removes itself after it fires. A user's own `session-closed` hook (index 0) is
// never replaced.
//
// The LAST session on a tmux server (WARDEN-2323): the hook does not fire for it
// by default — tmux shuts the server down (`exit-empty` defaults on) before the
// hook is delivered, so no marker line is written and the closed shell would come
// back as "Stopped". Both arming points therefore also set the server option
// `exit-empty off` (ensureServerStaysAlive), keeping the server up with no
// sessions so the hook fires for the last one too. Measured on tmux 3.5a with
// private sockets and the exact hook string buildClosedHookArgs emits:
//
//   setup                                                       marker line?
//   two sessions, one exits (control)                           yes
//   only session, `exit`                                        NO (server gone)
//   only session, hook run via `run-shell` instead of `-b`      no
//   only session, `kill-session`                                no
//   only session, a `pane-exited` hook                          no
//   only session, `exit-empty off` first, then `exit`           YES (server stays up, empty)
//   `exit-empty off`, then `kill-server` / SIGTERM to the server  no (stays restorable)
//
// So the hook still tells a deliberate close from a lost server (reboot, killed
// server). An empty lingering server answers `list-sessions` with an empty
// success, which discovery reads as an answered probe (not "no server running").
// Accepted side effect: an empty tmux server process lingers after the last shell
// closes.
const SAFE_SESSION_RE = /^[A-Za-z0-9_-]+$/;
// The marker path rides inside tmux's own quoting (single quotes inside double
// quotes inside a hook string); refuse to arm for a path that could break out.
const SAFE_MARKER_RE = /^[A-Za-z0-9_\-./ ~:+@]+$/;

// Stable per-session array index (FNV-1a 32-bit, folded into tmux's int range and
// kept well above 0 so it never lands on a user's own hook at index 0).
export function closedHookIndex(session) {
  let h = 0x811c9dc5;
  for (const ch of String(session)) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return (h % 2000000000) + 100;
}

// The tmux argv that arms the closed-session hook for `session`.
export function buildClosedHookArgs(session, marker) {
  const idx = closedHookIndex(session);
  const hook = `if-shell -F "#{==:#{hook_session_name},${session}}" "run-shell -b \\"printf '%s\\\\n' ${session} >> '${marker}'\\"; set-hook -gu session-closed[${idx}]"`;
  return ['set-hook', '-g', `session-closed[${idx}]`, hook];
}

// WARDEN-2323: keep the tmux server alive after its last session ends, so the
// session-closed hook fires for that last session (see the block comment above).
// A user's own choice is respected: the option is read first and only flipped
// when it is currently `on` (tmux's default); `off` or any other value is left
// alone. Returns false only when reading or setting FAILED (worth a retry on a
// later poll); never throws. `run` is the same runner the hook is armed through.
async function ensureServerStaysAlive(chat, run) {
  try {
    const cur = await run(chat, ['show-options', '-sv', 'exit-empty']);
    if (!cur.ok) {
      console.warn(`Failed to read tmux exit-empty: ${(cur.stderr || '').trim() || `exit ${cur.code}`}`);
      return false;
    }
    if (String(cur.stdout || '').trim() !== 'on') return true;
    const r = await run(chat, ['set-option', '-s', 'exit-empty', 'off']);
    if (!r.ok) {
      console.warn(`Failed to set tmux exit-empty off: ${(r.stderr || '').trim() || `exit ${r.code}`}`);
      return false;
    }
    return true;
  } catch (err) {
    console.warn('Failed to keep the tmux server alive (exit-empty):', err instanceof Error ? err.message : String(err));
    return false;
  }
}

// Forget any earlier close of this session name, so a restored/respawned chat
// never inherits a stale marker line. Runs BEFORE new-session: a cmd chat whose
// command exits 0 at once appends its own line, which must not be erased by a
// clear that runs afterwards. Best-effort: never fails the spawn.
async function clearClosedMarker(s, deps) {
  if (!SAFE_SESSION_RE.test(s)) return;
  // config.js is imported lazily: its paths are fixed from $HOME at first import,
  // and most of this module's importers (CLI, tests) never spawn a local shell.
  try {
    const cfgMod = await import('./config.js');
    await (deps.clearClosedSession ?? cfgMod.clearClosedSession)(s);
  } catch (err) {
    console.warn(`Failed to clear closed-session marker for ${s}:`, err instanceof Error ? err.message : String(err));
  }
}

// WARDEN-2319: for a LOCAL chat with its own command, wrap the program so a clean
// exit (status 0) is recorded in the closed-sessions marker (restorePrompt.js
// buildCleanExitArgv). Returns `cmdParts` unchanged (best-effort, unwrapped) for
// remote hosts, containers, native Windows, an empty command, or an unsafe
// session name / marker path. Callers that build their own wrapper around the
// program (respawnChat's missing-folder prompt) pass the bare program argv here
// first, so the recording wraps the final program and nothing else.
export async function cleanExitCmdArgv(chat, cmdParts, deps = {}) {
  try {
    if (!chat || chat.host !== '(local)' || chat.container) return cmdParts;
    if (!Array.isArray(cmdParts) || cmdParts.length === 0) return cmdParts;
    if ((deps.isNativeLocal ?? isNativeLocal)()) return cmdParts;
    const s = sess(chat, null);
    if (!SAFE_SESSION_RE.test(s)) return cmdParts;
    const cfgMod = await import('./config.js');
    const marker = deps.closedSessionsPath ?? cfgMod.closedSessionsPath;
    if (!SAFE_MARKER_RE.test(marker)) return cmdParts;
    await fsp.mkdir(path.dirname(marker), { recursive: true });
    return buildCleanExitArgv(marker, s, cmdParts) ?? cmdParts;
  } catch (err) {
    console.warn('Failed to wrap command for clean-exit recording:', err instanceof Error ? err.message : String(err));
    return cmdParts;
  }
}

// Arm a freshly spawned LOCAL plain shell. Entirely best-effort: it may not fail
// the spawn.
async function armClosedHook(chat, s, run, deps) {
  if (!SAFE_SESSION_RE.test(s)) return;
  const cfgMod = await import('./config.js');
  // A chat with its own cmd is not armed with the session-closed hook (that hook
  // fires on a crash too); its clean exit is recorded by the cleanExitCmdArgv
  // wrapper instead. `chat.argv` (restore prompt / folder notice wrappers) is
  // still a plain shell: only `cmd` decides.
  if (chat.cmd) return;
  if ((deps.isNativeLocal ?? isNativeLocal)()) return;
  const marker = deps.closedSessionsPath ?? cfgMod.closedSessionsPath;
  if (!SAFE_MARKER_RE.test(marker)) return;
  try {
    await fsp.mkdir(path.dirname(marker), { recursive: true });
    await ensureServerStaysAlive(chat, run);
    const r = await run(chat, buildClosedHookArgs(s, marker));
    if (!r.ok) console.warn(`Failed to arm closed-session hook for ${s}: ${(r.stderr || '').trim() || `exit ${r.code}`}`);
  } catch (err) {
    console.warn(`Failed to arm closed-session hook for ${s}:`, err instanceof Error ? err.message : String(err));
  }
}

// WARDEN-2311: arm the closed-session hook for an ALREADY-RUNNING local plain
// shell (one Warden did not just spawn: it predates the update, or its tmux
// server was started outside spawn). Same guards and the same indexed global
// hook as armClosedHook, but it does NOT clear the session's marker line — that
// belongs to a fresh spawn; here a line naming the session is a real earlier
// close that discovery has yet to act on. Setting the same index again is an
// idempotent overwrite, so re-arming is always safe. Best-effort: never throws.
// Returns false only when the arming attempt FAILED (worth retrying on a later
// poll); true when armed or when there is nothing to arm for this session.
export async function armLocalClosedHook(session, deps = {}) {
  try {
    if (!SAFE_SESSION_RE.test(session)) return true;
    if ((deps.isNativeLocal ?? isNativeLocal)()) return true;
    const cfgMod = await import('./config.js');
    const marker = deps.closedSessionsPath ?? cfgMod.closedSessionsPath;
    if (!SAFE_MARKER_RE.test(marker)) return true;
    await fsp.mkdir(path.dirname(marker), { recursive: true });
    const run = deps.runTmux ?? runTmux;
    const chat = { host: '(local)', session };
    const kept = await ensureServerStaysAlive(chat, run);
    const r = await run(chat, buildClosedHookArgs(session, marker));
    if (!r.ok) {
      console.warn(`Failed to arm closed-session hook for ${session}: ${(r.stderr || '').trim() || `exit ${r.code}`}`);
      return false;
    }
    // A failed exit-empty read/set is retried on a later poll like a failed hook.
    return kept;
  } catch (err) {
    console.warn(`Failed to arm closed-session hook for ${session}:`, err instanceof Error ? err.message : String(err));
    return false;
  }
}

export async function spawn(chat, _cfg, deps = {}) {
  const s = sess(chat, _cfg);
  const cwd = chat.host === '(local)' ? toMsysPath(chat.cwd || '') : (chat.cwd || '');
  // splitCmd (not `split(/\s+/)`) applies on EVERY platform and every host,
  // remote included — this is a deliberate, small behavior change, not a
  // Windows-only one (WARDEN-922). A `cmd` containing double quotes previously
  // had them shredded into separate argv elements along with the spaces inside
  // them; now the quotes group the span and are consumed. Unquoted input — every
  // cmd this repo actually writes — splits identically to before.
  //
  // `chat.argv` (WARDEN-2242, the restore prompt) is an already-split argv that
  // REPLACES the splitCmd result verbatim — never re-split, so an element with
  // spaces/quotes stays one argument. Absent, the path above is unchanged.
  let cmdParts = Array.isArray(chat.argv) ? chat.argv : (chat.cmd ? splitCmd(chat.cmd) : []);
  // WARDEN-2319: a local own-command chat with no caller-built wrapper records a
  // clean exit. (A caller-built `chat.argv` for an own-command chat — respawnChat's
  // missing-folder prompt — wraps the program itself via cleanExitCmdArgv.)
  if (chat.cmd && !Array.isArray(chat.argv)) cmdParts = await cleanExitCmdArgv(chat, cmdParts, deps);
  const args = ['new-session', '-d', '-s', s, '-x', '120', '-y', '32'];
  if (cwd) args.push('-c', cwd);
  args.push(...cmdParts);
  // Experimental companion transport (WARDEN-386): for REMOTE hosts only, when
  // WARDEN_COMPANION_TRANSPORT=1 is set, route spawn through the persistent
  // companion channel (one RPC, zero per-op ssh handshakes — the create/destroy
  // twin of discover/capturePanes). The default runTmux path below is byte-for-
  // byte unchanged and remains the default. The companion reproduces this exact
  // argv on the host side (companion/main.go spawnSession); cwd is passed
  // VERBATIM (the msys translation above is local-only and does not apply on the
  // companion path). companion-or-fail: spawnSession returns {ok:false} with an
  // actionable error and never silently falls back to runTmux here.
  const isEnabled = deps.isCompanionTransportEnabled ?? isCompanionTransportEnabled;
  if (chat.host !== '(local)' && isEnabled() && !isCompanionExcludedHost(chat.host)) {
    const r = await (deps.spawnSession ?? spawnSession)(chat.host, {
      container: chat.container || null,
      session: s,
      cwd,
      cmd: cmdParts,
    }, _cfg);
    if (!r.ok) throw new Error(r.error || `spawn failed`);
    return true;
  }
  const run = deps.runTmux ?? runTmux;
  if (chat.host === '(local)' && !chat.container) await clearClosedMarker(s, deps);
  const r = await run(chat, args);
  if (!r.ok) throw new Error((r.stderr || '').trim() || `spawn failed (exit ${r.code})`);
  if (chat.host === '(local)' && !chat.container) await armClosedHook(chat, s, run, deps);
  return true;
}

// Kill the chat's tmux session. Best-effort / idempotent: kill-session on an
// already-dead session is a no-op the caller already swallows (server.js
// /api/kill try/catch noop, "a dead session may not exist"). The default runTmux
// path never throws on a kill-session failure (runWithPool catches the
// HostConnectionError and falls back to run(), which resolves {ok:false}), so
// this discard-and-never-throw shape mirrors it exactly — the companion path
// does the same (the host-side RPC surfaces "session not found" as a benign ok).
// `deps` is the same test seam as spawn.
export async function kill(chat, cfg, deps = {}) {
  const s = sess(chat, cfg);
  const isEnabled = deps.isCompanionTransportEnabled ?? isCompanionTransportEnabled;
  if (chat.host !== '(local)' && isEnabled() && !isCompanionExcludedHost(chat.host)) {
    await (deps.killSession ?? killSession)(chat.host, {
      container: chat.container || null,
      session: s,
    }, cfg);
    return;
  }
  const run = deps.runTmux ?? runTmux;
  // WARDEN-2305: warden's own endings are not deliberate closes. Disarm the
  // closed-session hook BEFORE kill-session so "Stop" (which keeps the chat
  // restorable) and the kill-then-spawn of a respawn never write a marker line.
  // Harmless when no hook is armed or the session is absent.
  if (chat.host === '(local)' && !chat.container && SAFE_SESSION_RE.test(s)) {
    try { await run(chat, ['set-hook', '-gu', `session-closed[${closedHookIndex(s)}]`]); } catch { /* best-effort */ }
  }
  await run(chat, ['kill-session', '-t', s]);
}

// Attach argv (for the transport helpers).
export function attachArgs(chat, cfg) {
  return ['attach', '-t', sess(chat, cfg)];
}

// Live web pane: returns a node-pty (local exec or ssh), or — under the companion
// transport on a REMOTE host — a channel-backed session exposing the identical
// IPty surface (onData/onExit/write/resize/kill).
//
// Companion routing (WARDEN-1295, the streaming slice of roadmap WARDEN-270):
// today every open of a remote pane spawns a fresh `ssh -tt` child inside a local
// node-pty — the LAST raw-SSH path in the runtime. For a REMOTE host under the
// companion transport this instead allocates the PTY on the HOST and streams it
// over the persistent channel: ZERO ssh spawns per open.
//
// PARITY: the command run under the host PTY is built by the SAME two builders
// the default path uses — buildAttachRemoteScript(buildAttachCommand(chat, args))
// — so the delivered string is byte-for-byte what attachPty hands `ssh -tt`
// today (the LANG/LC_ALL export, the inner `bash -lc`, the quoting, and the
// `docker exec -it <container> ` prefix). One builder, both paths.
//
// LOCAL never routes through the companion (attachLocalTmux owns it). A stale
// binary — or a host whose companion cannot allocate a PTY at all (pre-1809
// Windows has no ConPTY) — does NOT advertise attachStart, and the companion
// client THROWS the actionable too-old/unsupported error rather than silently
// falling back to raw SSH: the throw surfaces through server.js's existing
// attach_error path. Deliberately no
// {unsupported} degradation here (same call as exec, WARDEN-1261): a silent
// per-open fallback would re-pay the handshake this slice removes while the
// toggle reads "on".
//
// SYNCHRONOUS SIGNATURE PRESERVED: server.js calls attachStream() inside a
// try/catch and uses the result immediately (registers onData/onExit, stores the
// entry) with NO await, so both branches must return a usable handle on the same
// tick. The companion branch's startup (bootstrap + attachStart ACK) is async, so
// the handle owns it internally — CompanionAttachSession buffers output, queues
// input, and routes a startup failure into onExit. server.js is UNCHANGED.
export function attachStream(chat, cfg, { cols = 100, rows = 30 } = {}, deps = {}) {
  const isEnabled = deps.isCompanionTransportEnabled ?? isCompanionTransportEnabled;
  if (chat.host !== '(local)' && isEnabled() && !isCompanionExcludedHost(chat.host)) {
    return (deps.companionAttachSession ?? companionAttachSession)(chat.host, {
      script: buildAttachRemoteScript(buildAttachCommand(chat, attachArgs(chat, cfg))),
      cols,
      rows,
    }, cfg, {});
  }
  return (deps.attachTmux ?? attachTmux)(chat, attachArgs(chat, cfg), { cols, rows });
}

// The CLI interactive TTY bridge over the companion channel (WARDEN-1364): the
// companion attach handle (an IPty-compatible CompanionAttachSession) wired to
// THIS process's terminal, the streaming sibling's handle made interactive for
// the CLI. The four bridges, mapped one-to-one onto the PTY family:
//   keystrokes: rawMode stdin 'data' → session.write() → attachInput
//   rendering:  attachData → process.stdout.write
//   resize:     SIGWINCH (plus one sizing call up front) → attachResize
//   exit:       attachExit / startup failure → resolve(exitCode)
//
// The promise ALWAYS resolves (WARDEN-464) — sync-throw and async failure
// included — so `process.exit(code)` in the CLI sees a number, never a
// rejection. Companion-or-fail: a sync-visible failure (attachPreflight's
// stale-binary / no-PTY / LOCAL verdicts) prints the actionable message on
// STDERR and resolves 1 — never a silent raw-SSH fallback (same call as exec
// and attachStream: a quiet fallback would re-pay the handshake this slice
// removes while the toggle reads "on"). An async startup failure settles as an
// onExit({exitCode:-1}) carrying the message on _exitError — surfaced on
// stderr here, exit code non-zero.
//
// `script` is the FULLY-ASSEMBLED host-side command (the attachSession
// contract): callers compose it through buildAttachRemoteScript ∘
// buildAttachInteractiveCommand so it is byte-for-byte the default path's.
//
// `deps.stdin` / `deps.stdout` / `deps.stderr` / `deps.companionAttachSession`
// are optional test seams (production callers omit them) so the terminal
// bridge is drivable without a real TTY.
export function attachInteractiveCompanion(host, script, cfg = {}, deps = {}) {
  return new Promise((resolve) => {
    const stdin = deps.stdin ?? process.stdin;
    const stdout = deps.stdout ?? process.stdout;
    const stderr = deps.stderr ?? process.stderr;
    const cols = stdout.columns ?? 100;
    const rows = stdout.rows ?? 30;

    let session;
    try {
      session = (deps.companionAttachSession ?? companionAttachSession)(host, { script, cols, rows }, cfg, {});
    } catch (e) {
      // Sync-visible companion failure (stale binary, host without a PTY, LOCAL
      // — attachPreflight's verdicts): actionable stderr + non-zero exit.
      stderr.write(`warden: companion attach on ${host} failed: ${e && e.message ? e.message : e}\n`);
      resolve(1);
      return;
    }

    let settled = false;
    const wasRaw = stdin.isTTY ? stdin.isRaw : false;
    let onStdin = null;
    const onWinch = () => {
      // Best-effort, like node-pty's resize (attachStream's sibling semantics).
      try { session.resize(stdout.columns || cols, stdout.rows || rows); } catch { /* noop */ }
    };
    const finish = (code) => {
      if (settled) return;
      settled = true;
      // Restore the terminal exactly as it was found, in reverse order.
      if (onStdin) stdin.removeListener('data', onStdin);
      if (stdin.isTTY) { try { stdin.setRawMode(wasRaw); } catch { /* noop */ } }
      try { stdin.pause(); } catch { /* noop */ }
      process.removeListener('SIGWINCH', onWinch);
      resolve(typeof code === 'number' ? code : -1);
    };

    session.onData((d) => stdout.write(d));
    session.onExit((x) => {
      if (x && x.exitCode === -1 && session._exitError) {
        // Async startup failure (bootstrap failed, binary too old): the
        // actionable message the handle carried on _exitError, on stderr.
        stderr.write(`warden: companion attach on ${host} failed: ${session._exitError && session._exitError.message ? session._exitError.message : session._exitError}\n`);
      } else if (x && x.exitCode === -1) {
        // Exit -1 with no stored error is the channel-death settlement
        // (CompanionAttachSession wires channel.onDead → _settleExit(-1)). The
        // pane did not end of its own accord — say so, and name the recovery,
        // rather than leaving the user with a bare non-zero exit.
        stderr.write(`warden: companion attach on ${host} ended abnormally (the channel may have died). Retry, or set WARDEN_COMPANION_TRANSPORT=0 to attach over the default SSH path.\n`);
      }
      finish(x && typeof x.exitCode === 'number' ? x.exitCode : -1);
    });
    if (stdin.isTTY) { try { stdin.setRawMode(true); } catch { /* noop */ } }
    onStdin = (d) => session.write(d);
    stdin.on('data', onStdin);
    try { stdin.resume(); } catch { /* noop */ }
    onWinch(); // size the host PTY to the terminal we found
    process.on('SIGWINCH', onWinch);
  });
}

// CLI interactive attach (stdio inherit). Returns exit code.
//
// Companion routing (WARDEN-1364, roadmap WARDEN-270): today `warden attach
// <remote-id>` runs attachInteractiveTmux, whose remote branch ends in
// `attach()` — a FRESH `SSH_BIN` child per attach (`stdio:'inherit'`). For a
// REMOTE host under WARDEN_COMPANION_TRANSPORT=1 the interactive session
// instead rides the attachSession PTY family
// (attachStart/attachInput/attachResize/attachKill + attachData/attachExit):
// the PTY is allocated on the HOST and streamed over the persistent channel —
// zero ssh spawns per attach. This is the CLI mirror of attachStream's
// WARDEN-1295 gate; the terminal bridge is attachInteractiveCompanion.
//
// PARITY: the delivered host-side command is
// buildAttachRemoteScript(buildAttachInteractiveCommand(chat, args)) — the SAME
// two builders as attachStream — so the composed `tmux attach …; <shell>` string
// is byte-for-byte what attachInteractiveTmux composes today (docker-exec -it
// prefix, WARDEN-140 quoting, WARDEN-81 detach-to-shell tail), delivered under
// the same LANG/LC_ALL export + `bash -lc` wrapper the web pane uses. One
// builder per layer, both paths.
//
// LOCAL and toggle-off take attachInteractiveTmux byte-for-byte unchanged.
// Companion-or-fail: a stale binary / dead channel surfaces the actionable
// error on stderr and resolves a NON-ZERO exit code — never a silent raw-SSH
// fallback. The promise ALWAYS resolves (WARDEN-464) — never rejects — so
// cmdAttach's `process.exit(code)` sees a number either way.
//
// `deps` is the optional test seam its nine gated siblings carry
// (isCompanionTransportEnabled / attachInteractiveCompanion /
// attachInteractiveTmux); production callers omit it.
export function attachInteractive(chat, cfg, deps = {}) {
  const isEnabled = deps.isCompanionTransportEnabled ?? isCompanionTransportEnabled;
  if (chat.host !== '(local)' && isEnabled() && !isCompanionExcludedHost(chat.host)) {
    return (deps.attachInteractiveCompanion ?? attachInteractiveCompanion)(
      chat.host,
      buildAttachRemoteScript(buildAttachInteractiveCommand(chat, attachArgs(chat, cfg))),
      cfg,
      deps,
    );
  }
  return (deps.attachInteractiveTmux ?? attachInteractiveTmux)(chat, attachArgs(chat, cfg));
}
