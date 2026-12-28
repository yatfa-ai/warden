import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

// WARDEN-1918 — pins createSessionRouter (src/sessionRoutes.js, the human
// session-lifecycle routes WARDEN-1868 moved out of server.js with no spec of
// its own): /api/rename, /api/save-session, /api/spawn, /api/resume, /api/kill,
// /api/session-kill, /api/respawn and (WARDEN-2284) /api/forget-stopped. The server-level suites reach these
// routes but leave the input validation, the exact catalog side effects, the
// tmux kill/spawn ordering and the failure channels unasserted.
//
// A UNIT harness: the REAL router mounted on a bare express() app (never
// server.js). HOME is frozen to a temp dir BEFORE the dynamic imports (config.js
// and activity.js compute their paths from os.homedir() at load). A fake `tmux`
// on PATH logs every argv (\037-separated) and models session liveness with
// marker files: new-session creates `alive/<name>`, kill-session removes it,
// has-session answers from it. `new_fail` makes new-session exit non-zero and
// `new_dies` makes it exit 0 WITHOUT creating the session (the "inner command
// failed to start" case). resolve / preflightTmux are injected fakes.
// CLAUDE_CODE_EXECPATH points at a stub file so a bare `claude` cmd resolves
// without a real claude install.

const originalEnv = {
  HOME: process.env.HOME,
  PATH: process.env.PATH,
  COMPANION: process.env.WARDEN_COMPANION_TRANSPORT,
  EXECPATH: process.env.CLAUDE_CODE_EXECPATH,
};

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-sessionRoutes-'));
process.env.HOME = path.join(tmpRoot, 'home');
fs.mkdirSync(process.env.HOME, { recursive: true });
delete process.env.WARDEN_COMPANION_TRANSPORT;

const shimDir = path.join(tmpRoot, 'bin');
const stateDir = path.join(tmpRoot, 'state');
const aliveDir = path.join(stateDir, 'alive');
const logFile = path.join(stateDir, 'calls.log');
const newFailFile = path.join(stateDir, 'new_fail');
const newDiesFile = path.join(stateDir, 'new_dies');
fs.mkdirSync(shimDir, { recursive: true });
fs.mkdirSync(aliveDir, { recursive: true });
fs.writeFileSync(logFile, '');

const TMUX_SHIM = `#!/bin/bash
printf -v line '%s\\037' "$@"
printf '%s\\n' "$line" >> "${logFile}"
target=""
prev=""
for a in "$@"; do
  if [ "$prev" = "-t" ] || [ "$prev" = "-s" ]; then target="$a"; fi
  prev="$a"
done
case "$1" in
  has-session)
    [ -f "${aliveDir}/$target" ] && exit 0
    exit 1 ;;
  new-session)
    if [ -f "${newFailFile}" ]; then echo "boom: cannot create" >&2; exit 1; fi
    if [ ! -f "${newDiesFile}" ]; then : > "${aliveDir}/$target"; fi
    exit 0 ;;
  kill-session)
    rm -f "${aliveDir}/$target"
    exit 0 ;;
  *) exit 0 ;;
esac
`;
fs.writeFileSync(path.join(shimDir, 'tmux'), TMUX_SHIM);
fs.chmodSync(path.join(shimDir, 'tmux'), 0o755);
process.env.PATH = `${shimDir}${path.delimiter}${process.env.PATH}`;

const claudeStub = path.join(tmpRoot, 'claude-stub');
fs.writeFileSync(claudeStub, '#!/bin/sh\nexit 0\n');
fs.chmodSync(claudeStub, 0o755);
const spacedDir = path.join(tmpRoot, 'Program Files');
fs.mkdirSync(spacedDir, { recursive: true });
const claudeSpaced = path.join(spacedDir, 'claude-stub');
fs.writeFileSync(claudeSpaced, '#!/bin/sh\nexit 0\n');
fs.chmodSync(claudeSpaced, 0o755);
process.env.CLAUDE_CODE_EXECPATH = claudeStub;

const { createSessionRouter } = await import('./sessionRoutes.js');
const { loadCatalog, saveCatalog, stampCatalogCwd, closedSessionsPath } = await import('./config.js');
const { readEvents } = await import('./activity.js');
const { buildRestorePromptArgv, buildFolderNoticeArgv, buildOwnCmdArgv, buildCleanExitArgv } = await import('./restorePrompt.js');
// WARDEN-2319: a local own-command chat's program is wrapped to record a clean exit.
const cleanExit = (session, argv) => buildCleanExitArgv(closedSessionsPath, session, argv);

const LOCAL = '(local)';
const REMOTE = 'user@other.example';
const activityFile = path.join(process.env.HOME, '.yatfa-warden', 'activity.jsonl');

// One record per tmux call: every arg is followed by \x1f and the record by \n, so
// split on the \x1f\n pair (the multi-line wrapper scripts contain bare newlines).
const calls = () => fs.readFileSync(logFile, 'utf8')
  .split('\x1f\n').filter((l) => l.length > 0)
  .map((l) => l.split('\x1f'));
const subcommands = () => calls().map((a) => a[0]);
const callsOf = (sub) => calls().filter((a) => a[0] === sub);
const markAlive = (name) => fs.writeFileSync(path.join(aliveDir, name), '');
const isAlive = (name) => fs.existsSync(path.join(aliveDir, name));
const tmuxArgs = (sub) => callsOf(sub)[0];

let chatsById;
let preflightError;
let preflightCalls;
let server;
let base;

const cfg = {};
const resolve = async (id) => {
  const chat = chatsById[id];
  return chat ? { chat } : { error: `no chat matches "${id}"` };
};
const preflightTmux = async (host) => { preflightCalls.push(host); return preflightError; };

const post = async (route, body) => {
  const res = await fetch(`${base}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  return { status: res.status, body: await res.json() };
};

before(async () => {
  const app = express();
  app.use(express.json());
  app.use(createSessionRouter({
    cfg, local: LOCAL, resolve, preflightTmux,
    save: async () => {}, afterSave: () => {}, afterSaveDeps: {},
  }));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((r) => server.close(r));
  for (const [k, v] of [['HOME', originalEnv.HOME], ['PATH', originalEnv.PATH],
    ['WARDEN_COMPANION_TRANSPORT', originalEnv.COMPANION], ['CLAUDE_CODE_EXECPATH', originalEnv.EXECPATH]]) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

beforeEach(async () => {
  process.env.CLAUDE_CODE_EXECPATH = claudeStub;
  chatsById = {};
  preflightError = null;
  preflightCalls = [];
  fs.writeFileSync(logFile, '');
  for (const f of fs.readdirSync(aliveDir)) fs.rmSync(path.join(aliveDir, f));
  fs.rmSync(newFailFile, { force: true });
  fs.rmSync(newDiesFile, { force: true });
  fs.rmSync(activityFile, { recursive: true, force: true });
  await saveCatalog([]);
});

const tmuxChat = (session, extra = {}) => ({
  id: `${LOCAL}:${session}`, key: session, kind: 'tmux', host: LOCAL, container: null,
  session, name: session, cwd: '/tmp', cmd: 'bash', role: 'claude', ...extra,
});

describe('POST /api/rename', () => {
  it('trims the name, caps it at 60 chars and persists it on the matching entry', async () => {
    await saveCatalog([{ kind: 'tmux', host: LOCAL, session: 'a', name: 'old', cwd: '/', cmd: '' }]);
    const long = 'x'.repeat(80);
    const r = await post('/api/rename', { session: 'a', name: `   ${long}   ` });
    assert.deepEqual(r, { status: 200, body: { ok: true } });
    const [entry] = await loadCatalog();
    assert.equal(entry.name, 'x'.repeat(60));
  });

  it('400s "session and name required" when the session is missing or the name is blank after trimming', async () => {
    await saveCatalog([{ kind: 'tmux', host: LOCAL, session: 'a', name: 'old' }]);
    const noSession = await post('/api/rename', { name: 'n' });
    assert.deepEqual(noSession, { status: 400, body: { error: 'session and name required' } });
    const blankName = await post('/api/rename', { session: 'a', name: '   ' });
    assert.deepEqual(blankName, { status: 400, body: { error: 'session and name required' } });
    assert.equal((await loadCatalog())[0].name, 'old');
  });

  it('404s "not a renameable chat" when no catalog entry matches and writes nothing', async () => {
    await saveCatalog([{ kind: 'tmux', host: LOCAL, session: 'a', name: 'old' }]);
    const r = await post('/api/rename', { session: 'ghost', name: 'n' });
    assert.deepEqual(r, { status: 404, body: { error: 'not a renameable chat' } });
    assert.equal((await loadCatalog())[0].name, 'old');
  });

  it('scopes the rename to host+session: the same session name on another host is untouched', async () => {
    await saveCatalog([
      { kind: 'tmux', host: LOCAL, session: 'dup', name: 'local-name' },
      { kind: 'tmux', host: REMOTE, session: 'dup', name: 'remote-name' },
    ]);
    const r = await post('/api/rename', { session: 'dup', host: REMOTE, name: 'renamed' });
    assert.equal(r.status, 200);
    const cat = await loadCatalog();
    assert.equal(cat.find((c) => c.host === REMOTE).name, 'renamed');
    assert.equal(cat.find((c) => c.host === LOCAL).name, 'local-name');
  });

  it('a whitespace-only host defaults to the local host', async () => {
    await saveCatalog([
      { kind: 'tmux', host: LOCAL, session: 'dup', name: 'local-name' },
      { kind: 'tmux', host: REMOTE, session: 'dup', name: 'remote-name' },
    ]);
    const r = await post('/api/rename', { session: 'dup', host: '   ', name: 'renamed' });
    assert.equal(r.status, 200);
    const cat = await loadCatalog();
    assert.equal(cat.find((c) => c.host === LOCAL).name, 'renamed');
    assert.equal(cat.find((c) => c.host === REMOTE).name, 'remote-name');
  });
});

describe('POST /api/save-session', () => {
  it('passes a resolve error through as a 404', async () => {
    const r = await post('/api/save-session', { id: 'nope' });
    assert.deepEqual(r, { status: 404, body: { error: 'no chat matches "nope"' } });
  });

  it('400s for a non-tmux chat', async () => {
    chatsById.y = { id: 'y', kind: 'yatfa', host: LOCAL, session: 'agent' };
    const r = await post('/api/save-session', { id: 'y' });
    assert.deepEqual(r, { status: 400, body: { error: 'only spawned shell sessions can be saved' } });
  });

  it('404s "no saved session matches this id" when the catalog has no entry for the chat', async () => {
    chatsById.t = tmuxChat('t');
    const r = await post('/api/save-session', { id: 't' });
    assert.deepEqual(r, { status: 404, body: { error: 'no saved session matches this id' } });
  });

  it('clears the temporary flag on the entry, returns the chat with temporary:false, leaves siblings alone', async () => {
    chatsById.t = tmuxChat('t', { temporary: true });
    await saveCatalog([
      { kind: 'tmux', host: LOCAL, session: 't', name: 't', cwd: '/tmp', cmd: '', temporary: true },
      { kind: 'tmux', host: REMOTE, session: 't', name: 't', cwd: '/tmp', cmd: '', temporary: true },
    ]);
    const r = await post('/api/save-session', { id: 't' });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.chat.temporary, false);
    assert.equal(r.body.chat.session, 't');
    const cat = await loadCatalog();
    assert.equal(cat.find((c) => c.host === LOCAL).temporary, false);
    assert.equal(cat.find((c) => c.host === REMOTE).temporary, true);
  });

  it('auto-names saved shells from the cwd basename: `repo`, `repo 2`, in chats.json, the response and /api/chats-visible catalog (WARDEN-2254)', async () => {
    chatsById.a = tmuxChat('shell-aaaaaa', { cwd: '/home/u/repo', name: 'shell-aaaaaa', temporary: true });
    chatsById.b = tmuxChat('shell-bbbbbb', { cwd: '/home/u/repo', name: 'shell-bbbbbb', temporary: true });
    await saveCatalog([
      { kind: 'tmux', host: LOCAL, session: 'shell-aaaaaa', name: 'shell-aaaaaa', cwd: '/home/u/repo', cmd: '', temporary: true },
      { kind: 'tmux', host: LOCAL, session: 'shell-bbbbbb', name: 'shell-bbbbbb', cwd: '/home/u/repo', cmd: '', temporary: true },
    ]);
    const a = await post('/api/save-session', { id: 'a' });
    const b = await post('/api/save-session', { id: 'b' });
    assert.equal(a.body.chat.name, 'repo');
    assert.equal(b.body.chat.name, 'repo 2');
    const cat = await loadCatalog();
    assert.deepEqual(cat.map((c) => [c.name, c.nameAuto, c.temporary]), [['repo', true, false], ['repo 2', true, false]]);
  });

  it('never touches a user-given name on save, and a later rename drops nameAuto (WARDEN-2254)', async () => {
    chatsById.u = tmuxChat('u', { cwd: '/home/u/repo', name: 'Release train', temporary: true });
    await saveCatalog([{ kind: 'tmux', host: LOCAL, session: 'u', name: 'Release train', cwd: '/home/u/repo', cmd: '', temporary: true }]);
    const r = await post('/api/save-session', { id: 'u' });
    assert.equal(r.body.chat.name, 'Release train');
    let [e] = await loadCatalog();
    assert.equal(e.name, 'Release train');
    assert.ok(!('nameAuto' in e));

    chatsById.v = tmuxChat('shell-cccccc', { cwd: '/home/u/other', name: 'shell-cccccc', temporary: true });
    await saveCatalog([{ kind: 'tmux', host: LOCAL, session: 'shell-cccccc', name: 'shell-cccccc', cwd: '/home/u/other', cmd: '', temporary: true }]);
    await post('/api/save-session', { id: 'v' });
    [e] = await loadCatalog();
    assert.equal(e.nameAuto, true);
    const rn = await post('/api/rename', { session: 'shell-cccccc', name: 'Mine' });
    assert.equal(rn.status, 200);
    [e] = await loadCatalog();
    assert.equal(e.name, 'Mine');
    assert.ok(!('nameAuto' in e), 'an owner rename wins and clears the auto flag');
  });

  it('a rename after a discovery backfill drops nameAuto and the owner name sticks (WARDEN-2258)', async () => {
    await saveCatalog([{ kind: 'tmux', host: LOCAL, session: 'shell-eeeeee', name: 'shell-eeeeee', cmd: '' }]);
    assert.equal(await stampCatalogCwd(LOCAL, 'shell-eeeeee', '/home/u/repo'), true);
    let [e] = await loadCatalog();
    assert.deepEqual([e.name, e.nameAuto], ['repo', true]);
    const rn = await post('/api/rename', { session: 'shell-eeeeee', name: 'Mine' });
    assert.equal(rn.status, 200);
    await stampCatalogCwd(LOCAL, 'shell-eeeeee', '/home/u/elsewhere');
    [e] = await loadCatalog();
    assert.equal(e.name, 'Mine');
    assert.ok(!('nameAuto' in e));
  });

  it('an entry with no cwd keeps its name and gets no nameAuto (WARDEN-2254)', async () => {
    chatsById.n = tmuxChat('shell-dddddd', { cwd: '', name: 'shell-dddddd', temporary: true });
    await saveCatalog([{ kind: 'tmux', host: LOCAL, session: 'shell-dddddd', name: 'shell-dddddd', cmd: '', temporary: true }]);
    const r = await post('/api/save-session', { id: 'n' });
    assert.equal(r.status, 200);
    assert.equal(r.body.chat.name, 'shell-dddddd');
    const [e] = await loadCatalog();
    assert.equal(e.name, 'shell-dddddd');
    assert.ok(!('nameAuto' in e));
  });

  it('re-saving an already-saved auto-named entry is a no-op (idempotent, name unchanged) (WARDEN-2254)', async () => {
    chatsById.t = tmuxChat('t', { cwd: '/x/repo' });
    await saveCatalog([{ kind: 'tmux', host: LOCAL, session: 't', name: 'repo', nameAuto: true, cwd: '/x/repo' }]);
    const r = await post('/api/save-session', { id: 't' });
    assert.equal(r.status, 200);
    const [e] = await loadCatalog();
    assert.equal(e.name, 'repo');
    assert.equal(e.nameAuto, true);
  });

  it('saving an already-saved entry is an idempotent ok', async () => {
    chatsById.t = tmuxChat('t');
    await saveCatalog([{ kind: 'tmux', host: LOCAL, session: 't', name: 't' }]);
    const r = await post('/api/save-session', { id: 't' });
    assert.equal(r.status, 200);
    assert.equal(r.body.chat.temporary, false);
  });
});

describe('POST /api/kill', () => {
  it('passes a resolve error through as a 404 and runs no tmux', async () => {
    const r = await post('/api/kill', { id: 'nope' });
    assert.equal(r.status, 404);
    assert.deepEqual(calls(), []);
  });

  it('kills the tmux session, drops only the same host+session catalog entry and records a killed event', async () => {
    chatsById.k = tmuxChat('k', { name: 'Kay', role: 'claude' });
    markAlive('k');
    await saveCatalog([
      { kind: 'tmux', host: LOCAL, session: 'k', name: 'Kay' },
      { kind: 'tmux', host: REMOTE, session: 'k', name: 'remote k' },
      { kind: 'tmux', host: LOCAL, session: 'other', name: 'other' },
    ]);
    const r = await post('/api/kill', { id: 'k' });
    assert.deepEqual(r, { status: 200, body: { ok: true } });
    assert.deepEqual(tmuxArgs('kill-session'), ['kill-session', '-t', 'k']);
    assert.equal(isAlive('k'), false);
    const cat = await loadCatalog();
    assert.deepEqual(cat.map((c) => `${c.host}:${c.session}`).sort(), [`${LOCAL}:other`, `${REMOTE}:k`].sort());
    const events = await readEvents();
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'killed');
    assert.equal(events[0].id, `${LOCAL}:k`);
    assert.equal(events[0].host, LOCAL);
    assert.equal(events[0].container, null);
    assert.equal(events[0].name, 'Kay');
  });

  it('a yatfa chat is killed in tmux but the catalog is left alone, and the event name falls back to the container', async () => {
    chatsById.y = { id: 'y', key: 'yatfa-w', kind: 'yatfa', host: LOCAL, container: 'yatfa-worker-1', session: 'agent', role: 'worker' };
    await saveCatalog([{ kind: 'tmux', host: LOCAL, session: 'agent', name: 'unrelated' }]);
    const r = await post('/api/kill', { id: 'y' });
    assert.equal(r.status, 200);
    assert.deepEqual(tmuxArgs('kill-session'), ['kill-session', '-t', 'agent']);
    assert.equal((await loadCatalog()).length, 1);
    const [ev] = await readEvents();
    assert.equal(ev.container, 'yatfa-worker-1');
    assert.equal(ev.name, 'yatfa-worker-1');
    assert.equal(ev.role, 'worker');
  });

  it('still answers ok when the tmux session is already gone', async () => {
    chatsById.gone = tmuxChat('gone');
    const r = await post('/api/kill', { id: 'gone' });
    assert.deepEqual(r, { status: 200, body: { ok: true } });
  });

  it('an unwritable activity log does not turn a completed kill into a 500', async () => {
    chatsById.k = tmuxChat('k');
    await saveCatalog([{ kind: 'tmux', host: LOCAL, session: 'k', name: 'k' }]);
    fs.mkdirSync(activityFile, { recursive: true }); // append now fails with EISDIR
    const r = await post('/api/kill', { id: 'k' });
    assert.deepEqual(r, { status: 200, body: { ok: true } });
    assert.deepEqual(await loadCatalog(), []);
  });
});

describe('POST /api/session-kill', () => {
  it('passes a resolve error through as a 404 and runs no tmux', async () => {
    const r = await post('/api/session-kill', { id: 'nope' });
    assert.equal(r.status, 404);
    assert.deepEqual(r.body, { error: 'no chat matches "nope"' });
    assert.deepEqual(calls(), []);
  });

  it('force-kills the tmux session but KEEPS the catalog entry and records no event', async () => {
    chatsById.s = tmuxChat('s');
    markAlive('s');
    await saveCatalog([{ kind: 'tmux', host: LOCAL, session: 's', name: 's' }]);
    const r = await post('/api/session-kill', { id: 's' });
    assert.deepEqual(r, { status: 200, body: { ok: true } });
    assert.deepEqual(tmuxArgs('kill-session'), ['kill-session', '-t', 's']);
    assert.equal(isAlive('s'), false);
    assert.equal((await loadCatalog()).length, 1);
    assert.deepEqual(await readEvents(), []);
  });
});

describe('POST /api/respawn', () => {
  it('passes a resolve error through as a 404', async () => {
    const r = await post('/api/respawn', { id: 'nope' });
    assert.equal(r.status, 404);
    assert.deepEqual(calls(), []);
  });

  it('400s for a non-tmux chat and for a tmux chat with no cmd at all', async () => {
    const msg = 'this chat has no command to re-spawn (only spawned tmux chats can be re-spawned)';
    chatsById.y = { id: 'y', kind: 'yatfa', host: LOCAL, session: 'agent', cmd: 'x' };
    chatsById.nocmd = tmuxChat('nocmd', { cmd: undefined });
    chatsById.nullcmd = tmuxChat('nullcmd', { cmd: null });
    for (const id of ['y', 'nocmd', 'nullcmd']) {
      assert.deepEqual(await post('/api/respawn', { id }), { status: 400, body: { error: msg } }, id);
    }
    assert.deepEqual(calls(), []);
    assert.deepEqual(preflightCalls, []);
  });

  it('an EMPTY stored cmd with NO cwd is a valid respawn (the login shell): kill-session then new-session into the WARDEN-2315 notice wrapper (no -c)', async () => {
    chatsById.sh = tmuxChat('sh', { cmd: '', cwd: '' });
    markAlive('sh');
    const r = await post('/api/respawn', { id: 'sh' });
    assert.deepEqual(r, { status: 200, body: { ok: true } });
    // set-hook is the WARDEN-2305 closed-shell hook plumbing (disarm before kill, arm after spawn) — covered by its own test below.
    // The wrapper script is multi-line, so its continuation lines also land in calls(); keep only the real tmux verbs.
    assert.deepEqual(subcommands().filter((s) => ['kill-session', 'new-session'].includes(s)), ['kill-session', 'new-session']);
    const expected = ['new-session', '-d', '-s', 'sh', '-x', '120', '-y', '32', ...buildFolderNoticeArgv('')].map((a) => `${a}\x1f`).join('');
    assert.ok(fs.readFileSync(logFile, 'utf8').includes(expected), 'new-session got the notice wrapper with an empty $1 and no -c');
    assert.equal(isAlive('sh'), true);
  });

  it('WARDEN-2305: a plain-shell respawn disarms the closed-session hook BEFORE kill-session and re-arms it AFTER new-session; a cmd chat is disarmed but never armed', async () => {
    chatsById.hk = tmuxChat('hk', { cmd: '', cwd: '' });
    chatsById.hkc = tmuxChat('hkc', { cmd: claudeStub, cwd: '' });
    markAlive('hk'); markAlive('hkc');
    const verbs = () => calls().filter((a) => ['set-hook', 'kill-session', 'new-session'].includes(a[0])).map((a) => a[0] + (a[1] === '-gu' ? ':disarm' : a[1] === '-g' ? ':arm' : ''));
    assert.equal((await post('/api/respawn', { id: 'hk' })).status, 200);
    assert.deepEqual(verbs(), ['set-hook:disarm', 'kill-session', 'new-session', 'set-hook:arm']);
    fs.writeFileSync(logFile, '');
    assert.equal((await post('/api/respawn', { id: 'hkc' })).status, 200);
    assert.deepEqual(verbs(), ['set-hook:disarm', 'kill-session', 'new-session']);
  });

  it('WARDEN-2293: a cmd-less chat with a cwd and NO restoreCmd respawns into the folder-notice argv (cwd kept); a restoreCmd chat keeps the prompt argv', async () => {
    chatsById.fn = tmuxChat('fn', { cmd: '', cwd: '/tmp' });
    chatsById.rp2 = tmuxChat('rp2', { cmd: '', cwd: '/tmp', restoreCmd: 'claude --resume X' });
    chatsById.blank = tmuxChat('blank', { cmd: '', cwd: '/tmp', restoreCmd: '   ' });
    for (const id of ['fn', 'rp2', 'blank']) assert.equal((await post('/api/respawn', { id })).status, 200, id);
    const log = fs.readFileSync(logFile, 'utf8');
    const line = (session, argv) => ['new-session', '-d', '-s', session, '-x', '120', '-y', '32', '-c', '/tmp', ...argv]
      .map((a) => `${a}\x1f`).join('');
    const notice = buildFolderNoticeArgv('/tmp');
    assert.equal(notice[4], '/tmp', 'the recorded folder rides as $1');
    assert.ok(log.includes(line('fn', notice)), 'cmd-less chat with a cwd got the notice argv');
    assert.ok(log.includes(line('blank', notice)), 'an unusable restoreCmd falls back to the notice argv');
    assert.ok(log.includes(line('rp2', buildRestorePromptArgv('claude --resume X', '/tmp'))), 'restoreCmd chat keeps the prompt argv');
    assert.ok(!log.includes(line('rp2', notice)));
  });

  it('WARDEN-2242: a plain-shell chat WITH a restoreCmd respawns into the restore prompt argv (cwd kept)', async () => {
    const restoreCmd = `claude --resume 'x y' "z" $(id); ls && true`;
    chatsById.rp = tmuxChat('rp', { cmd: '', cwd: '/tmp', restoreCmd });
    const r = await post('/api/respawn', { id: 'rp' });
    assert.deepEqual(r, { status: 200, body: { ok: true } });
    // The shim logs one \037-joined line per call and the script is multi-line,
    // so compare the raw log text instead of the line-split argv.
    const argv = buildRestorePromptArgv(restoreCmd, '/tmp');
    const expected = ['new-session', '-d', '-s', 'rp', '-x', '120', '-y', '32', '-c', '/tmp', ...argv]
      .map((a) => `${a}\x1f`).join('');
    assert.ok(fs.readFileSync(logFile, 'utf8').includes(expected), 'new-session got the restore prompt argv after -c cwd');
    assert.equal(argv[4], restoreCmd);
    assert.equal(argv[5], '/tmp', 'the recorded folder rides as $2');
  });

  it('WARDEN-2315: a cmd-less chat with no recorded cwd respawns into the wrapper argv with an empty $1 (no -c); a restoreCmd chat with no cwd gets the prompt argv; an own-cmd chat is unchanged', async () => {
    chatsById.a = tmuxChat('a', { cmd: '', cwd: '' });
    chatsById.b = tmuxChat('b', { cmd: '', cwd: '', restoreCmd: '   ' });
    chatsById.c = tmuxChat('c', { cmd: 'bash -l', cwd: '', restoreCmd: 'claude --resume' });
    chatsById.d = tmuxChat('d', { cmd: '', cwd: '', restoreCmd: 'claude --resume X' });
    const { cwd: _unset, ...noCwdKey } = tmuxChat('e', { cmd: '' });
    chatsById.e = noCwdKey;
    for (const id of ['a', 'b', 'c', 'd', 'e']) assert.equal((await post('/api/respawn', { id })).status, 200, id);
    const log = fs.readFileSync(logFile, 'utf8');
    const line = (session, tail) => ['new-session', '-d', '-s', session, '-x', '120', '-y', '32', ...tail].map((a) => `${a}\x1f`).join('');
    const notice = buildFolderNoticeArgv('');
    assert.equal(notice[4], '', 'the empty folder rides as $1');
    assert.ok(log.includes(line('a', notice)), 'cmd-less chat with no cwd got the notice argv');
    assert.ok(log.includes(line('b', notice)), 'an unusable restoreCmd falls back to the notice argv');
    assert.ok(log.includes(line('e', notice)), 'a record with no cwd key counts as never recorded');
    const prompt = buildRestorePromptArgv('claude --resume X', '');
    assert.equal(prompt.length, 5, 'no $2 when no folder was recorded');
    assert.ok(log.includes(line('d', prompt)), 'restoreCmd chat with no cwd got the prompt argv');
    assert.ok(log.includes(line('c', cleanExit('c', ['bash', '-l']))), 'own-cmd chat with no cwd: no folder wrapper, just the clean-exit recording');
  });

  it('WARDEN-2302: a chat with its own cmd AND a cwd respawns into the own-cmd wrapper argv (cwd kept; restoreCmd ignored)', async () => {
    chatsById.c = tmuxChat('c', { cmd: 'bash', cwd: '/tmp', restoreCmd: 'claude --resume' });
    assert.equal((await post('/api/respawn', { id: 'c' })).status, 200);
    const argv = buildOwnCmdArgv('/tmp', cleanExit('c', ['bash']), 'bash');
    assert.deepEqual(argv.slice(4), ['/tmp', 'bash', ...cleanExit('c', ['bash'])], 'the clean-exit wrapper is the PROGRAM of the missing-folder wrapper');
    const expected = ['new-session', '-d', '-s', 'c', '-x', '120', '-y', '32', '-c', '/tmp', ...argv]
      .map((a) => `${a}\x1f`).join('');
    assert.ok(fs.readFileSync(logFile, 'utf8').includes(expected), 'new-session got the own-cmd wrapper argv after -c cwd');
  });

  it('WARDEN-2264: a chat whose restoreCmd was cleared respawns with no prompt argv (the folder notice, WARDEN-2293)', async () => {
    const withCmd = tmuxChat('c1', { cmd: '', cwd: '/tmp', restoreCmd: 'claude --resume X' });
    const { restoreCmd: _dropped, ...cleared } = withCmd;
    chatsById.c1 = cleared;
    assert.equal((await post('/api/respawn', { id: 'c1' })).status, 200);
    const log = fs.readFileSync(logFile, 'utf8');
    const line = (argv) => ['new-session', '-d', '-s', 'c1', '-x', '120', '-y', '32', '-c', '/tmp', ...argv].map((a) => `${a}\x1f`).join('');
    assert.ok(log.includes(line(buildFolderNoticeArgv('/tmp'))));
    assert.ok(!log.includes(line(buildRestorePromptArgv('claude --resume X', '/tmp'))));
  });

  it('400s with the preflight error before touching tmux', async () => {
    chatsById.p = tmuxChat('p');
    preflightError = 'tmux is not installed on remote';
    const r = await post('/api/respawn', { id: 'p' });
    assert.deepEqual(r, { status: 400, body: { error: 'tmux is not installed on remote' } });
    assert.deepEqual(preflightCalls, [LOCAL]);
    assert.deepEqual(calls(), []);
  });

  it('kills the stale session BEFORE creating the new one, and resolves a bare claude cmd to its full path', async () => {
    chatsById.c = tmuxChat('c', { cmd: 'claude --flag value', cwd: '/work' });
    markAlive('c');
    const r = await post('/api/respawn', { id: 'c' });
    assert.equal(r.status, 200);
    const order = subcommands();
    assert.ok(order.indexOf('kill-session') < order.indexOf('new-session'), order.join(','));
    // The wrapper script is multi-line, so compare the raw shim log text.
    assert.ok(fs.readFileSync(logFile, 'utf8').includes(
      ['new-session', '-d', '-s', 'c', '-x', '120', '-y', '32', '-c', '/work',
        ...buildOwnCmdArgv('/work', cleanExit('c', [claudeStub, '--flag', 'value']), 'claude --flag value')]
        .map((a) => `${a}\x1f`).join('')));
  });

  it('500s with the tmux error when new-session fails', async () => {
    chatsById.f = tmuxChat('f');
    fs.writeFileSync(newFailFile, '');
    const r = await post('/api/respawn', { id: 'f' });
    assert.equal(r.status, 500);
    assert.match(r.body.error, /boom: cannot create/);
  });

  it('500s "session died immediately" naming the binary when the session does not come up', async () => {
    chatsById.d = tmuxChat('d', { cmd: 'mytool --x' });
    fs.writeFileSync(newDiesFile, '');
    const r = await post('/api/respawn', { id: 'd' });
    assert.equal(r.status, 500);
    assert.equal(r.body.error, '`mytool` failed to start on (local) — the session died immediately. Is it installed and on PATH there?');
  });
});

describe('POST /api/respawn-stopped (WARDEN-2246)', () => {
  const entry = (session, extra = {}) => ({ kind: 'tmux', host: LOCAL, session, name: session, cwd: '/tmp', cmd: 'bash', ...extra });
  const spawned = () => callsOf('new-session').map((a) => a[a.indexOf('-s') + 1]);

  // A second router with an injected probeSession, to drive transport failures
  // the shim cannot produce. Returns { post, close }.
  async function withProbe(probe) {
    const app = express();
    app.use(express.json());
    app.use(createSessionRouter({
      cfg, local: LOCAL, resolve, preflightTmux, probeSession: probe,
      save: async () => {}, afterSave: () => {}, afterSaveDeps: {},
    }));
    let srv;
    await new Promise((r) => { srv = app.listen(0, '127.0.0.1', r); });
    const url = `http://127.0.0.1:${srv.address().port}/api/respawn-stopped`;
    return {
      post: async (body) => {
        const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
        return { status: res.status, body: await res.json() };
      },
      close: () => new Promise((r) => srv.close(r)),
    };
  }

  it('restores only the confirmed-dead entries: live, temporary, cmd-less and non-tmux ones are untouched', async () => {
    await saveCatalog([
      entry('dead-cwd', { cmd: '', cwd: '/tmp' }),
      entry('dead-restore', { cmd: '', restoreCmd: 'echo hi' }),
      entry('dead-cmd', { cmd: 'mytool --x' }),
      entry('live'),
      entry('temp', { temporary: true }),
      entry('nocmd', { cmd: undefined }),
      { kind: 'yatfa', host: LOCAL, session: 'agent', cmd: 'x' },
    ]);
    markAlive('live');
    const r = await post('/api/respawn-stopped', { host: LOCAL });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, {
      ok: true,
      restored: [`${LOCAL}:dead-cwd`, `${LOCAL}:dead-restore`, `${LOCAL}:dead-cmd`],
      skipped: [{ id: `${LOCAL}:live`, reason: 'running' }],
      failed: [],
    });
    assert.deepEqual(spawned(), ['dead-cwd', 'dead-restore', 'dead-cmd']);
    // The live session was never killed (kill-session runs unconditionally in
    // respawnChat, so a batch that skipped the probe would hit it).
    assert.equal(isAlive('live'), true);
    assert.ok(!callsOf('kill-session').some((a) => a.includes('live')));
    // cwd rides new-session; the restoreCmd chat boots into the prompt argv, the
    // restoreCmd-less shell into the folder notice (WARDEN-2293).
    const notice = buildFolderNoticeArgv('/tmp');
    assert.ok(fs.readFileSync(logFile, 'utf8').includes(
      ['new-session', '-d', '-s', 'dead-cwd', '-x', '120', '-y', '32', '-c', '/tmp', ...notice].map((a) => `${a}\x1f`).join('')));
    const argv = buildRestorePromptArgv('echo hi', '/tmp');
    assert.ok(fs.readFileSync(logFile, 'utf8').includes(
      ['new-session', '-d', '-s', 'dead-restore', '-x', '120', '-y', '32', '-c', '/tmp', ...argv].map((a) => `${a}\x1f`).join('')));
  });

  it('WARDEN-2302: a dead chat with its own cmd and a cwd is respawned through the own-cmd wrapper', async () => {
    await saveCatalog([entry('dead-own', { cmd: 'mytool --x', cwd: '/tmp' })]);
    const r = await post('/api/respawn-stopped', { host: LOCAL });
    assert.deepEqual(r.body.restored, [`${LOCAL}:dead-own`]);
    const argv = buildOwnCmdArgv('/tmp', cleanExit('dead-own', ['mytool', '--x']), 'mytool --x');
    assert.ok(fs.readFileSync(logFile, 'utf8').includes(
      ['new-session', '-d', '-s', 'dead-own', '-x', '120', '-y', '32', '-c', '/tmp', ...argv].map((a) => `${a}\x1f`).join('')));
  });

  it('with no host in the body it covers every host; with a host it covers only that host', async () => {
    await saveCatalog([entry('a'), entry('b', { host: REMOTE })]);
    // The remote chat reads live, so no ssh-backed spawn is ever attempted.
    const probe = async (chat) => (chat.host === REMOTE
      ? { ok: true, code: 0, stdout: '', stderr: '' }
      : { ok: false, code: 1, stdout: '', stderr: "can't find session" });
    const srv = await withProbe(probe);
    try {
      const only = await srv.post({ host: LOCAL });
      assert.deepEqual(only.body.restored, [`${LOCAL}:a`]);
      const none = await srv.post({ host: 'nobody@nowhere' });
      assert.deepEqual(none.body, { ok: true, restored: [], skipped: [], failed: [] });
      const all = await srv.post({});
      assert.deepEqual(all.body.restored, [`${LOCAL}:a`]);
      assert.deepEqual(all.body.skipped, [{ id: `${REMOTE}:b`, reason: 'running' }]);
      const remoteOnly = await srv.post({ host: REMOTE });
      assert.deepEqual(remoteOnly.body, { ok: true, restored: [], skipped: [{ id: `${REMOTE}:b`, reason: 'running' }], failed: [] });
    } finally { await srv.close(); }
  });

  it('probe safety: an unreachable host is probed once, nothing on it is killed or spawned, every chat is skipped: unreachable', async () => {
    await saveCatalog([entry('x1', { host: REMOTE }), entry('x2', { host: REMOTE }), entry('x3', { host: REMOTE }), entry('l1')]);
    const probed = [];
    const probe = async (chat) => {
      probed.push(chat.id);
      if (chat.host === REMOTE) return { ok: false, code: -1, stdout: '', stderr: 'ssh: connect to host other.example port 22: Connection timed out' };
      return { ok: false, code: 1, stdout: '', stderr: "can't find session" };
    };
    const srv = await withProbe(probe);
    try {
      const r = await srv.post({});
      assert.deepEqual(r.body, {
        ok: true,
        restored: [`${LOCAL}:l1`],
        skipped: ['x1', 'x2', 'x3'].map((s) => ({ id: `${REMOTE}:${s}`, reason: 'unreachable' })),
        failed: [],
      });
      assert.equal(probed.filter((id) => id.startsWith(REMOTE)).length, 1);
      assert.deepEqual(spawned(), ['l1']);
      assert.deepEqual(callsOf('kill-session').map((a) => a[a.indexOf('-t') + 1]), ['l1']);
      assert.deepEqual(preflightCalls, [LOCAL]);
    } finally { await srv.close(); }
  });

  it('a probe that throws is treated as unreachable, never as dead', async () => {
    await saveCatalog([entry('t1')]);
    const srv = await withProbe(async () => { throw new Error('boom'); });
    try {
      const r = await srv.post({});
      assert.deepEqual(r.body.skipped, [{ id: `${LOCAL}:t1`, reason: 'unreachable' }]);
      assert.deepEqual(r.body.restored, []);
      assert.deepEqual(calls().filter((a) => a[0] !== 'has-session'), []);
    } finally { await srv.close(); }
  });

  it('failure isolation: a chat whose cmd fails to start lands in failed and the rest are still restored', async () => {
    await saveCatalog([entry('ok1'), entry('bad', { cmd: 'mytool' }), entry('ok2')]);
    // The shim's new-session "dies" only for the second spawn.
    const origLog = fs.readFileSync(logFile, 'utf8');
    assert.equal(origLog, '');
    let n = 0;
    const probe = async () => {
      n += 1;
      if (n === 2) fs.writeFileSync(newDiesFile, '');
      else fs.rmSync(newDiesFile, { force: true });
      return { ok: false, code: 1, stdout: '', stderr: "can't find session" };
    };
    const srv = await withProbe(probe);
    try {
      const r = await srv.post({ host: LOCAL });
      assert.deepEqual(r.body.restored, [`${LOCAL}:ok1`, `${LOCAL}:ok2`]);
      assert.equal(r.body.failed.length, 1);
      assert.equal(r.body.failed[0].id, `${LOCAL}:bad`);
      assert.match(r.body.failed[0].error, /failed to start/);
    } finally { await srv.close(); }
  });

  it('a preflight error fails that chat only (reported in failed), without spawning it', async () => {
    await saveCatalog([entry('p1')]);
    preflightError = 'tmux is not installed on remote';
    const r = await post('/api/respawn-stopped', {});
    assert.deepEqual(r.body.failed, [{ id: `${LOCAL}:p1`, error: 'tmux is not installed on remote' }]);
    assert.deepEqual(spawned(), []);
  });
});

describe('POST /api/forget-stopped (WARDEN-2284)', () => {
  const entry = (session, extra = {}) => ({ kind: 'tmux', host: LOCAL, session, name: session, cwd: '/tmp', cmd: 'bash', ...extra });
  const sessionsLeft = async () => (await loadCatalog()).map((e) => `${e.host}:${e.session}`);

  async function withProbe(probe) {
    const app = express();
    app.use(express.json());
    app.use(createSessionRouter({
      cfg, local: LOCAL, resolve, preflightTmux, probeSession: probe,
      save: async () => {}, afterSave: () => {}, afterSaveDeps: {},
    }));
    let srv;
    await new Promise((r) => { srv = app.listen(0, '127.0.0.1', r); });
    const url = `http://127.0.0.1:${srv.address().port}/api/forget-stopped`;
    return {
      post: async (body) => {
        const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
        return { status: res.status, body: await res.json() };
      },
      close: () => new Promise((r) => srv.close(r)),
    };
  }

  // Count writes of the catalog file: atomicWriteJson renames its temp sibling
  // over chats.json exactly once per saveCatalog.
  async function countCatalogWrites(fn) {
    const orig = fs.promises.rename;
    let n = 0;
    fs.promises.rename = async (from, to) => {
      if (String(to).endsWith('chats.json')) n += 1;
      return orig.call(fs.promises, from, to);
    };
    try { await fn(); } finally { fs.promises.rename = orig; }
    return n;
  }

  it('clears the confirmed-dead entries and keeps a running one; never touches tmux', async () => {
    await saveCatalog([entry('dead1'), entry('live'), entry('dead2', { cmd: '' })]);
    markAlive('live');
    const r = await post('/api/forget-stopped', { host: LOCAL });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, {
      ok: true,
      cleared: [`${LOCAL}:dead1`, `${LOCAL}:dead2`],
      skipped: [{ id: `${LOCAL}:live`, reason: 'running' }],
    });
    assert.deepEqual(await sessionsLeft(), [`${LOCAL}:live`]);
    assert.deepEqual(subcommands().filter((c) => c !== 'has-session'), []);
    assert.equal(isAlive('live'), true);
  });

  it('leaves temporary, non-tmux and other hosts\' entries untouched (and unprobed)', async () => {
    await saveCatalog([
      entry('dead'),
      entry('temp', { temporary: true }),
      { kind: 'yatfa', host: LOCAL, session: 'agent', cmd: 'x' },
      entry('elsewhere', { host: REMOTE }),
    ]);
    const probed = [];
    const srv = await withProbe(async (chat) => {
      probed.push(chat.id);
      return { ok: false, code: 1, stdout: '', stderr: "can't find session" };
    });
    try {
      const r = await srv.post({ host: LOCAL });
      assert.deepEqual(r.body, { ok: true, cleared: [`${LOCAL}:dead`], skipped: [] });
      assert.deepEqual(probed, [`${LOCAL}:dead`]);
      assert.deepEqual(await sessionsLeft(), [`${LOCAL}:temp`, `${LOCAL}:agent`, `${REMOTE}:elsewhere`]);
    } finally { await srv.close(); }
  });

  it('an unreachable host: probed once, nothing on it is cleared, every chat is skipped: unreachable', async () => {
    await saveCatalog([entry('x1', { host: REMOTE }), entry('x2', { host: REMOTE }), entry('x3', { host: REMOTE }), entry('l1')]);
    const probed = [];
    const srv = await withProbe(async (chat) => {
      probed.push(chat.id);
      return { ok: false, code: -1, stdout: '', stderr: 'ssh: connect to host other.example port 22: Connection timed out' };
    });
    try {
      const r = await srv.post({ host: REMOTE });
      assert.deepEqual(r.body, {
        ok: true,
        cleared: [],
        skipped: ['x1', 'x2', 'x3'].map((s) => ({ id: `${REMOTE}:${s}`, reason: 'unreachable' })),
      });
      assert.equal(probed.length, 1);
      assert.equal((await sessionsLeft()).length, 4);
    } finally { await srv.close(); }
  });

  it('a probe that throws is unreachable, never dead — nothing is cleared', async () => {
    await saveCatalog([entry('t1')]);
    const srv = await withProbe(async () => { throw new Error('boom'); });
    try {
      const r = await srv.post({ host: LOCAL });
      assert.deepEqual(r.body, { ok: true, cleared: [], skipped: [{ id: `${LOCAL}:t1`, reason: 'unreachable' }] });
      assert.deepEqual(await sessionsLeft(), [`${LOCAL}:t1`]);
    } finally { await srv.close(); }
  });

  it('400s without writing when host is missing, blank or not a string', async () => {
    await saveCatalog([entry('dead')]);
    for (const body of [{}, { host: '' }, { host: '   ' }, { host: 5 }, { host: null }]) {
      const r = await post('/api/forget-stopped', body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.match(r.body.error, /host is required/);
    }
    assert.deepEqual(await sessionsLeft(), [`${LOCAL}:dead`]);
  });

  it('removes N dead chats with exactly ONE catalog write', async () => {
    await saveCatalog(['a', 'b', 'c', 'd', 'e'].map((s) => entry(s)));
    let r;
    const writes = await countCatalogWrites(async () => { r = await post('/api/forget-stopped', { host: LOCAL }); });
    assert.equal(r.body.cleared.length, 5);
    assert.equal(writes, 1);
    assert.deepEqual(await sessionsLeft(), []);
  });

  it('writes nothing when nothing is dead', async () => {
    await saveCatalog([entry('live')]);
    markAlive('live');
    let r;
    const writes = await countCatalogWrites(async () => { r = await post('/api/forget-stopped', { host: LOCAL }); });
    assert.deepEqual(r.body, { ok: true, cleared: [], skipped: [{ id: `${LOCAL}:live`, reason: 'running' }] });
    assert.equal(writes, 0);
  });
});

describe('POST /api/resume', () => {
  it('400s "invalid session id" for ids outside [\\w-]+ (including empty) and runs no tmux', async () => {
    for (const id of ['', 'a b', 'a;b', 'a.b', '../x']) {
      assert.deepEqual(await post('/api/resume', { id }), { status: 400, body: { error: 'invalid session id' } }, JSON.stringify(id));
    }
    assert.deepEqual(calls(), []);
  });

  it('names the session resume-<first 8 of id>, spawns claude --resume, catalogs it and records a resumed event', async () => {
    const sid = 'abcdef12-3456-7890';
    const r = await post('/api/resume', { id: sid, cwd: '/proj' });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.chat.id, `${LOCAL}:resume-abcdef12`);
    assert.equal(r.body.chat.session, 'resume-abcdef12');
    assert.equal(r.body.chat.name, 'resume abcdef12');
    assert.equal(r.body.chat.cwd, '/proj');
    assert.equal(r.body.chat.container, null);
    assert.equal(r.body.chat.active, true);
    assert.deepEqual(tmuxArgs('new-session'),
      ['new-session', '-d', '-s', 'resume-abcdef12', '-x', '120', '-y', '32', '-c', '/proj',
        ...cleanExit('resume-abcdef12', [claudeStub, '--resume', sid, '--dangerously-skip-permissions'])]);
    assert.deepEqual(await loadCatalog(), [
      { kind: 'tmux', host: LOCAL, session: 'resume-abcdef12', name: 'resume abcdef12', cwd: '/proj', cmd: `${claudeStub} --resume ${sid} --dangerously-skip-permissions` },
    ]);
    const [ev] = await readEvents();
    assert.equal(ev.type, 'resumed');
    assert.equal(ev.id, `${LOCAL}:resume-abcdef12`);
    assert.equal(ev.name, 'resume abcdef12');
    assert.equal(ev.container, null);
  });

  it('trims a custom name and caps it at 80 chars', async () => {
    const r = await post('/api/resume', { id: 'sid1', cwd: '/p', name: `  ${'n'.repeat(100)}  ` });
    assert.equal(r.body.chat.name, 'n'.repeat(80));
    assert.equal((await loadCatalog())[0].name, 'n'.repeat(80));
  });

  it('defaults the local cwd to the server process cwd', async () => {
    const r = await post('/api/resume', { id: 'sid2' });
    assert.equal(r.body.chat.cwd, process.cwd());
  });

  it('kills a LIVE old resume session first, then spawns fresh (kill-session before new-session)', async () => {
    markAlive('resume-liveid12');
    const r = await post('/api/resume', { id: 'liveid12-extra', cwd: '/p' });
    assert.equal(r.status, 200);
    const order = subcommands().filter((s) => s !== 'has-session' && s !== 'set-hook');
    assert.deepEqual(order, ['kill-session', 'new-session']);
    assert.deepEqual(tmuxArgs('kill-session'), ['kill-session', '-t', 'resume-liveid12']);
    assert.equal(isAlive('resume-liveid12'), true);
  });

  it('does not kill anything when no old resume session is alive', async () => {
    await post('/api/resume', { id: 'fresh123', cwd: '/p' });
    assert.deepEqual(callsOf('kill-session'), []);
  });

  it('replaces (not duplicates) the same host+session catalog entry and keeps other hosts', async () => {
    await saveCatalog([
      { kind: 'tmux', host: LOCAL, session: 'resume-dupdupdu', name: 'stale', cwd: '/old', cmd: 'old' },
      { kind: 'tmux', host: REMOTE, session: 'resume-dupdupdu', name: 'remote', cwd: '/r', cmd: 'r' },
      { kind: 'tmux', host: LOCAL, session: 'keep', name: 'keep' },
    ]);
    const r = await post('/api/resume', { id: 'dupdupdu-1', cwd: '/new' });
    assert.equal(r.status, 200);
    const cat = await loadCatalog();
    assert.equal(cat.length, 3);
    assert.equal(cat.filter((c) => c.host === LOCAL && c.session === 'resume-dupdupdu').length, 1);
    assert.equal(cat.find((c) => c.host === LOCAL && c.session === 'resume-dupdupdu').cwd, '/new');
    assert.equal(cat.find((c) => c.host === REMOTE).name, 'remote');
    assert.ok(cat.some((c) => c.session === 'keep'));
  });

  it('400s with the preflight error and creates no session or catalog entry', async () => {
    preflightError = 'no tmux';
    const r = await post('/api/resume', { id: 'pre12345', cwd: '/p' });
    assert.deepEqual(r, { status: 400, body: { error: 'no tmux' } });
    assert.deepEqual(callsOf('new-session'), []);
    assert.deepEqual(await loadCatalog(), []);
    assert.deepEqual(await readEvents(), []);
  });

  it('500s with the tmux error when new-session fails and writes no catalog entry', async () => {
    fs.writeFileSync(newFailFile, '');
    const r = await post('/api/resume', { id: 'fail1234', cwd: '/p' });
    assert.equal(r.status, 500);
    assert.match(r.body.error, /boom: cannot create/);
    assert.deepEqual(await loadCatalog(), []);
  });

  it('500s "tmux session died immediately" when the session does not come up and writes no catalog entry', async () => {
    fs.writeFileSync(newDiesFile, '');
    const r = await post('/api/resume', { id: 'dies1234', cwd: '/p' });
    assert.equal(r.status, 500);
    assert.equal(r.body.error, '`claude` failed to start on (local) — tmux session died immediately. Is `claude` installed and on PATH there?');
    assert.deepEqual(await loadCatalog(), []);
  });
});

describe('POST /api/spawn', () => {
  it('400s "invalid session name" for an explicit session outside [A-Za-z0-9_-] (a dot included)', async () => {
    for (const session of ['a b', 'a.b', 'a:b', 'a/b']) {
      const r = await post('/api/spawn', { session, cmd: '' });
      assert.deepEqual(r, { status: 400, body: { error: 'invalid session name (letters/digits/_-)' } }, session);
    }
    assert.deepEqual(calls(), []);
  });

  it('409s when the same host+session is already cataloged and spawns nothing; another host is not a collision', async () => {
    await saveCatalog([{ kind: 'tmux', host: LOCAL, session: 'taken', name: 'taken' }]);
    const r = await post('/api/spawn', { session: 'taken', cmd: '' });
    assert.deepEqual(r, { status: 409, body: { error: '"taken" already exists' } });
    assert.deepEqual(callsOf('new-session'), []);
    // The same name on a different (preflight-passing) host is a different identity.
    const other = await post('/api/spawn', { session: 'taken', host: REMOTE, cmd: '' });
    assert.notEqual(other.status, 409);
  });

  it('400s with the preflight error and spawns nothing', async () => {
    preflightError = 'tmux missing';
    const r = await post('/api/spawn', { session: 's1', cmd: '' });
    assert.deepEqual(r, { status: 400, body: { error: 'tmux missing' } });
    assert.deepEqual(callsOf('new-session'), []);
    assert.deepEqual(await loadCatalog(), []);
  });

  it('500s "died immediately" naming the binary when the session does not come up, with no catalog entry', async () => {
    fs.writeFileSync(newDiesFile, '');
    const r = await post('/api/spawn', { session: 's2', cmd: 'mytool --x' });
    assert.equal(r.status, 500);
    assert.equal(r.body.error, '`mytool` failed to start on (local) — the session died immediately. Is it installed and on PATH there?');
    assert.deepEqual(await loadCatalog(), []);
  });

  it('500s with the tmux error when new-session fails', async () => {
    fs.writeFileSync(newFailFile, '');
    const r = await post('/api/spawn', { session: 's3', cmd: '' });
    assert.equal(r.status, 500);
    assert.match(r.body.error, /boom: cannot create/);
  });

  it('a NAMED spawn without a cmd defaults to claude (resolved to its full path) and is cataloged persistent', async () => {
    const r = await post('/api/spawn', { session: 'named1', cwd: '/w' });
    assert.equal(r.status, 200);
    const expectedCmd = `${claudeStub} --dangerously-skip-permissions`;
    assert.equal(r.body.chat.cmd, expectedCmd);
    assert.equal(r.body.chat.id, `${LOCAL}:named1`);
    assert.equal(r.body.chat.name, 'named1');
    assert.equal(r.body.chat.temporary, undefined);
    assert.deepEqual(tmuxArgs('new-session'),
      ['new-session', '-d', '-s', 'named1', '-x', '120', '-y', '32', '-c', '/w', ...cleanExit('named1', [claudeStub, '--dangerously-skip-permissions'])]);
    // The catalog stores the RAW user-level cmd (bare claude), not the resolved path.
    assert.deepEqual(await loadCatalog(), [{ kind: 'tmux', host: LOCAL, session: 'named1', name: 'named1', cwd: '/w', cmd: 'claude --dangerously-skip-permissions' }]);
  });

  it('an EXPLICIT empty cmd is honored (no command args), even for a named spawn', async () => {
    const r = await post('/api/spawn', { session: 'plain', cwd: '/w', cmd: '' });
    assert.equal(r.status, 200);
    assert.equal(r.body.chat.cmd, '');
    assert.deepEqual(tmuxArgs('new-session'), ['new-session', '-d', '-s', 'plain', '-x', '120', '-y', '32', '-c', '/w']);
  });

  it('derives the tmux id from a human name (runs of unsafe chars -> "-", leading/trailing separators stripped) and keeps the raw display name', async () => {
    const r = await post('/api/spawn', { name: '  release train 0.1.75 / ', cwd: '/w', cmd: '' });
    assert.equal(r.status, 200);
    assert.equal(r.body.chat.session, 'release-train-0-1-75');
    assert.equal(r.body.chat.name, 'release train 0.1.75 /');
    assert.deepEqual(tmuxArgs('new-session').slice(0, 4), ['new-session', '-d', '-s', 'release-train-0-1-75']);
    assert.equal(isAlive('release-train-0-1-75'), true);
  });

  it('an omitted session AND name makes a TEMPORARY shell-xxxxxx session with an empty cmd, flagged temporary in the response and catalog', async () => {
    const r = await post('/api/spawn', { cwd: '/w' });
    assert.equal(r.status, 200);
    assert.match(r.body.chat.session, /^shell-[a-z0-9]{1,6}$/);
    assert.equal(r.body.chat.temporary, true);
    assert.equal(r.body.chat.cmd, '');
    const [entry] = await loadCatalog();
    assert.equal(entry.temporary, true);
    assert.equal(entry.session, r.body.chat.session);
    assert.deepEqual(callsOf('new-session')[0].slice(0, 4), ['new-session', '-d', '-s', r.body.chat.session]);
  });

  it('quotes a resolved claude path containing a space so it stays ONE argv element (WARDEN-922)', async () => {
    process.env.CLAUDE_CODE_EXECPATH = claudeSpaced;
    const r = await post('/api/spawn', { session: 'spaced', cwd: '/w' });
    assert.equal(r.status, 200);
    assert.equal(r.body.chat.cmd, `"${claudeSpaced}" --dangerously-skip-permissions`);
    const argv = tmuxArgs('new-session');
    assert.deepEqual(argv.slice(-2), [claudeSpaced, '--dangerously-skip-permissions']);

  });

  it('records a spawned event with the chat id, host, role and name', async () => {
    await post('/api/spawn', { session: 'ev1', name: 'Evented', cwd: '/w', cmd: '' });
    const [ev] = await readEvents();
    assert.equal(ev.type, 'spawned');
    assert.equal(ev.id, `${LOCAL}:ev1`);
    assert.equal(ev.host, LOCAL);
    assert.equal(ev.container, null);
    assert.equal(ev.role, 'claude');
    assert.equal(ev.name, 'Evented');
  });

  it('an unwritable activity log does not turn a completed spawn into a 500', async () => {
    fs.mkdirSync(activityFile, { recursive: true });
    const r = await post('/api/spawn', { session: 'noevent', cwd: '/w', cmd: '' });
    assert.equal(r.status, 200);
    assert.equal((await loadCatalog()).length, 1);
  });
});
