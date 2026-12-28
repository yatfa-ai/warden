# CLAUDE.md — Yatfa Warden

`warden` is a desktop dashboard for **AI agent chats** — see and control every agent from one place.
Works with [yatfa](https://yatfa.com) agents (auto-discovered) or any SSH/tmux terminal.

## The agent topology
A yatfa agent chat is layered:
```
SSH host  →  Docker container ({project}-{role})  →  tmux session "agent"  →  agent-bridge TUI
```
- Roles: `planner | worker | reviewer | researcher`.
- The chat is the `agent` tmux session **inside** the container.
- Bare-tmux chats (no docker) also supported — `host` decides where tmux runs.

## The control path (always use this)
Non-interactive SSH doesn't load PATH, so **always wrap remote commands in a login shell**:
`ssh <host> 'bash -lc "<cmd>"'`.

| Action | Remote command (inside `bash -lc`) |
|---|---|
| discover | `docker ps --format '{{.Names}}\t{{.Image}}\t{{.Status}}'` + `docker exec <c> tmux has-session -t agent` |
| read | `docker exec <c> tmux capture-pane -t agent -p -e -S -500 -E -` |
| send | `docker exec <c> tmux send-keys -t agent '<text>' Enter` |
| attach (PTY) | `docker exec -it <c> tmux attach -t agent` |

## Stack
- **Backend** (`src/`): Node.js v24, deps `express`, `ws`, `node-pty`. CLI (`warden scan/tail/send/attach/observe/ui/dev`) is otherwise zero-dep.
- **Frontend** (`web/`): Vite + React + TS + Tailwind v4 + **shadcn/ui**, xterm via `@xterm/xterm`. `npm run build` → `web/dist`; node serves it.
- Headless verification: `node web/smoke.cjs` (puppeteer-core + Edge).

## Chat model — tmux everywhere (except local Windows)
**tmux is required** on Linux/macOS and on every remote host. Every chat is a tmux session:
- **yatfa** (`kind:'yatfa'`): `container` set, `session='agent'`, in a docker container.
- **manual** (`kind:'tmux'`): `container=null`, `session=<name>`. `host='(local)'` → local tmux; any other host → tmux over SSH.
All durable; survive a warden restart (reattaches to tmux).

**Local Windows is native (WARDEN-922)** — no tmux, no MSYS2, no bash. `src/winsession.js` implements the
tmux argv subset in-process over node-pty/ConPTY, spawning the native shell directly (the VSCode primitive).
Local Windows sessions are tied to the Warden process and do NOT survive a restart; `WARDEN_WIN_TMUX=1`
restores the legacy MSYS2-tmux path, and `WARDEN_WIN_SHELL` overrides the shell that would otherwise be
auto-detected (PowerShell, else `%ComSpec%`). Remote/docker/yatfa are untouched.

**Resume** (`/api/resume`): spawn `claude --resume <id>` in tmux. Per-host Claude Code sessions listed lazily (`/api/claude-sessions?host=`).

## Experimental features — off by default (WARDEN-2226)
Warden opens as a terminal and nothing else. Every non-core feature (Observer, fleet/health, token budgets, cross-agent diff,
snippets, patterns, attention, Claude resume, pane export, git client, collections, tags, pins, notes, file tools) sits behind a
switch in **Settings → Experimental**, all OFF by default. The switches are the backend config field `experimentalFeatures`
(`src/experimental.js` is the one registry; `web/src/lib/experimentalFeatures.ts` mirrors its ids, pinned by a test). The client
reads them with `useFeature(id)` / `useFeatures()` (`appConfigHooks.ts`); server sweeps ask `isFeatureOn(cfg, id)`.
A switch only shows/hides a feature and starts/stops its work — it never deletes data. **A new non-core feature must register
there and gate every surface (panel, header, menu, shortcut, search result, poller, background sweep).**

## Observer — the "meta chat"
An LLM agent layered on the control plane. Tools: `list_chats`, `read_chat`, `send_directive`. Draft-then-confirm: every send is gated by human approval.

## LLM wiring
Credential resolution: `process.env` → `~/.yatfa-warden/config.json` (`llm`) → `~/.claude/settings.json` (`env`). The model id carries a `[1m]` context tag the raw API rejects — `llm.js` strips it. Override with `WARDEN_MODEL`.

## Tests — how to run them, and how to wait (WARDEN-2299)
**Run tests with `npm test`** (`scripts/test.mjs`), never a bare `node --test`: a bare run has no limit, so a test that waits for
something that never happens leaves your shell silent until the tool kills it (300s for agents) and the agent restarts.
- `npm test` — whole suite. `npm test -- src/foo.test.js` — ONE file, same limits (also `src/a.test.js src/b.test.js`,
  `--test-name-pattern='…'`, `--test-reporter=spec`: any `node --test` flag passes through). `node scripts/dev.mjs test file <path>` is the same runner.
- Three nested limits, each a failure that names what hung: **per test and hook 30s** (`WARDEN_TEST_TIMEOUT_MS`; the failure is
  `test timed out after Nms` on that test's own name — `scripts/test-timeouts.cjs` wraps `node:test`; an explicit `{ timeout }` on a
  test wins), **per file 120s** (`WARDEN_TEST_FILE_TIMEOUT_MS`; also stops a test that blocks its event loop), **whole run 240s**
  (`WARDEN_TEST_RUN_TIMEOUT_MS`; kills the process group, exit 124). Never disable them in a commit.
- Import by name: `import { test, describe, it } from 'node:test'`. `import test from 'node:test'` is the unwrapped function and skips the
  per-test limit (a test in `src/testRunner.test.js` fails on it).
- File concurrency follows the CPU quota (3 per CPU, not the host core count), so a 2-CPU sandbox does not start 15 files at once and
  inflate CPU-bound tests 3-5x; `WARDEN_TEST_CONCURRENCY=N` or `--test-concurrency=N` overrides.
- `web/`'s `npm test` runs the same runner over `web/*.test.mjs`.
- To see whether a hung test is yours: run the file alone with `npm test -- <file>` and read the named failure; do not wait on the full suite.

**Waiting in a test — pick the primitive, in this order:**
1. **Await the thing itself.** A gate/latch the test controls is `deferred()` (`src/testGate.js`); bound every test-side await on one with
   `within(promise, 'what you are waiting for', ms)` so a regression is a failure naming it within seconds, not a hang. Prefer an
   event/promise the fake releases over any timer. For "the server has handled the frames/close I just sent" over a `ws` client, use
   `wsBarrier(ws)` (ping/pong round trip) or `wsClose(ws)` (close handshake) from `src/testGate.js` — never `sleep(100)`: a margin that
   is enough when idle is a false red under CPU load.
2. **Poll for a condition** with `pollUntil(fn, { what, timeout })` (`src/testWait.js`) — never a fixed `sleep` that only waits for something to happen.
3. **Testing a timeout? Do not wait it out.** Shorten it through the code's own option (`{ timeout: 60 }`, `settleMs`, an injected `sleepImpl`/`now`),
   or control the clock: `t.mock.timers.enable({ apis: ['setTimeout'] })` + `advanceUntilSettled(t.mock.timers, promise, { step, what })`
   (`src/testClock.js`; it keeps advancing until the operation settles and is bounded, so a timer that never arms fails by name). While the
   clock is mocked do not await `sleep`/`pollUntil`. A fake child that stands in for a real one must emit `close` after `exit`, like the real one.
4. **A fixed sleep is legitimate only as a NEGATIVE window** ("nothing further happens in N ms") — keep it as short as the assertion
   allows, name it, and never use it to wait for a positive event.
- A timer a test arms must be cleared (or `unref`'d): a leftover 3s `setTimeout` holds the file's process open 3s past its last test.
- Tests that start real processes (tmux, the real companion binary, git) keep doing so where that is the point of the test.
