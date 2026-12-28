import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import express from 'express';
import { pollUntil } from './testWait.js';

// WARDEN-2272 — a temporary (unnamed) shell that records @warden_restore_cmd is
// promoted to a saved chat by stampCatalogRestoreCmd, so the dead-temp GC and
// /api/respawn-stopped no longer drop it. HOME is frozen to a temp dir BEFORE the
// dynamic imports (config.js computes its catalog path at load).

let hasTmux = true;
try { execFileSync('tmux', ['-V'], { stdio: 'ignore' }); } catch { hasTmux = false; }

const originalHome = process.env.HOME;
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-promote-temp-'));
process.env.HOME = path.join(tmpRoot, 'home');
const wdir = path.join(process.env.HOME, '.yatfa-warden');
fs.mkdirSync(wdir, { recursive: true });
const catPath = path.join(wdir, 'chats.json');

const { stampCatalogRestoreCmd, clearCatalogRestoreCmd } = await import('./config.js');
const { discoverHost } = await import('./chats.js');
const { createSessionRouter } = await import('./sessionRoutes.js');

const LOCAL = '(local)';
const TAB = '\t';
const SECS = 1789088272;
const seed = (entries) => fs.writeFileSync(catPath, JSON.stringify(entries, null, 2) + '\n');
const readCatalog = () => JSON.parse(fs.readFileSync(catPath, 'utf8'));
const temp = (session, extra = {}) => ({ kind: 'tmux', host: LOCAL, session, name: session, cmd: '', temporary: true, ...extra });
const tm = (...args) => execFileSync('tmux', args, { encoding: 'utf8' });

after(() => {
  if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('stampCatalogRestoreCmd promotes a temporary shell (WARDEN-2272)', () => {
  beforeEach(() => seed([]));

  it('promotes: restoreCmd stored, temporary cleared, generated name -> folder default + nameAuto', async () => {
    seed([temp('shell-ab12cd', { cwd: '/w/repo' })]);
    assert.equal(await stampCatalogRestoreCmd(LOCAL, 'shell-ab12cd', 'claude --resume X'), true);
    const [e] = readCatalog();
    assert.equal(e.restoreCmd, 'claude --resume X');
    assert.ok(!e.temporary);
    assert.equal(e.name, 'repo');
    assert.equal(e.nameAuto, true);
  });

  it('the folder default is unique among the catalog entries of the host', async () => {
    seed([{ kind: 'tmux', host: LOCAL, session: 'saved', name: 'repo', cmd: '' }, temp('shell-ab12cd', { cwd: '/w/repo' })]);
    await stampCatalogRestoreCmd(LOCAL, 'shell-ab12cd', 'x');
    assert.equal(readCatalog()[1].name, 'repo 2');
  });

  it('a user-given name is never touched (still promoted)', async () => {
    seed([temp('shell-ab12cd', { cwd: '/w/repo', name: 'my shell' })]);
    assert.equal(await stampCatalogRestoreCmd(LOCAL, 'shell-ab12cd', 'x'), true);
    const [e] = readCatalog();
    assert.equal(e.name, 'my shell');
    assert.ok(!e.temporary);
    assert.ok(!('nameAuto' in e));
  });

  it('no cwd: promoted, name unchanged, no nameAuto', async () => {
    seed([temp('shell-ab12cd')]);
    assert.equal(await stampCatalogRestoreCmd(LOCAL, 'shell-ab12cd', 'x'), true);
    const [e] = readCatalog();
    assert.equal(e.name, 'shell-ab12cd');
    assert.ok(!e.temporary);
    assert.ok(!('nameAuto' in e));
  });

  it('a second identical stamp is a no-op (false, no write)', async () => {
    seed([temp('shell-ab12cd', { cwd: '/w/repo' })]);
    await stampCatalogRestoreCmd(LOCAL, 'shell-ab12cd', 'x');
    const before = fs.readFileSync(catPath, 'utf8');
    assert.equal(await stampCatalogRestoreCmd(LOCAL, 'shell-ab12cd', 'x'), false);
    assert.equal(fs.readFileSync(catPath, 'utf8'), before);
  });

  it('an already-saved entry is not renamed by a restoreCmd stamp', async () => {
    seed([{ kind: 'tmux', host: LOCAL, session: 's', name: 's', cmd: '', cwd: '/w/repo' }]);
    assert.equal(await stampCatalogRestoreCmd(LOCAL, 's', 'x'), true);
    assert.equal(readCatalog()[0].name, 's');
  });

  it('a still-temporary entry that already stores the same command is promoted', async () => {
    seed([temp('shell-ab12cd', { cwd: '/w/repo', restoreCmd: 'x' })]);
    assert.equal(await stampCatalogRestoreCmd(LOCAL, 'shell-ab12cd', 'x'), true);
    assert.ok(!readCatalog()[0].temporary);
  });

  it("the '-' clear path neither promotes nor demotes", async () => {
    seed([temp('t', { restoreCmd: 'x' }), { kind: 'tmux', host: LOCAL, session: 's', name: 's', cmd: '', restoreCmd: 'y' }]);
    assert.equal(await clearCatalogRestoreCmd(LOCAL, 't'), true);
    assert.equal(await clearCatalogRestoreCmd(LOCAL, 's'), true);
    const [t, s] = readCatalog();
    assert.equal(t.temporary, true);
    assert.ok(!s.temporary);
    assert.equal(await stampCatalogRestoreCmd(LOCAL, 't', '-'), false);
    assert.equal(readCatalog()[0].temporary, true);
  });
});

describe('discoverHost keeps a promoted temporary shell (WARDEN-2272)', () => {
  const probe = (rc) => `/w/repo${TAB}${SECS}${TAB}${rc}\n`;
  const deps = (alive, stdout) => ({
    runLocalTmux: async () => ({ ok: true, stdout }),
    localAliveSessions: async () => ({ ok: true, alive: new Set(alive) }),
    discover: async () => ({ ok: true, chats: [] }),
  });

  it('a temp shell with a recorded restoreCmd survives its tmux session dying; one without is GC\'d', async () => {
    seed([temp('rec'), temp('plain')]);
    // Pass 1: both alive, only `rec` recorded a restore command.
    const first = (await discoverHost(LOCAL, {}, {
      ...deps(['rec', 'plain'], ''),
      runLocalTmux: async (args) => ({ ok: true, stdout: args.includes('rec') ? probe('claude --resume X') : probe('') }),
    })).chats;
    const rec = first.find((c) => c.session === 'rec');
    assert.ok(rec && !rec.temporary, 'listed as a saved chat in the same pass');
    assert.equal(rec.restoreCmd, 'claude --resume X');
    assert.equal(first.find((c) => c.session === 'plain').temporary, true);

    // Pass 2: tmux lost every session.
    const second = (await discoverHost(LOCAL, {}, deps([], ''))).chats;
    const cat = readCatalog();
    assert.deepEqual(cat.map((c) => c.session), ['rec']);
    assert.equal(cat[0].restoreCmd, 'claude --resume X');
    assert.equal(cat[0].name, 'repo');
    const stopped = second.find((c) => c.session === 'rec');
    assert.ok(stopped);
    assert.equal(stopped.active, false);
    assert.ok(!stopped.temporary);
  });
});

describe('POST /api/respawn-stopped restores a promoted temporary shell (real tmux)', { skip: !hasTmux }, () => {
  const session = `w2272-${process.pid}-${Math.random().toString(36).slice(2, 6)}`;
  let server;
  let base;

  before(async () => {
    seed([temp(session, { cwd: '/tmp' })]);
    await stampCatalogRestoreCmd(LOCAL, session, 'echo restored');
    const app = express();
    app.use(express.json());
    app.use(createSessionRouter({
      cfg: {}, local: LOCAL, resolve: async () => ({ error: 'unused' }), preflightTmux: async () => null,
      save: async () => {}, afterSave: () => {}, afterSaveDeps: {},
    }));
    await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    if (server) await new Promise((r) => server.close(r));
    try { tm('kill-session', '-t', session); } catch { /* absent */ }
  });

  it('reports it under restored and boots the restore prompt in its cwd', async () => {
    const res = await fetch(`${base}/api/respawn-stopped`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ host: LOCAL }),
    });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.deepEqual(body.restored, [`${LOCAL}:${session}`]);
    let pane = '';
    for (let i = 0; i < 40; i++) {
      pane = tm('capture-pane', '-p', '-t', session);
      if (/\[y\/N\]/.test(pane)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.match(pane, /echo restored\s+Run it\? \[y\/N\]/);
    // tmux reports the pane's cwd from /proc of the pane process: read right
    // after the respawn it can still be the server's own cwd (the child has not
    // chdir'd yet — the WARDEN-2308 CI flake). The prompt above only prints once
    // the pane's shell runs in its folder, so assert the path after it, polled.
    const want = fs.realpathSync('/tmp');
    await pollUntil(
      () => { const p = tm('display-message', '-p', '-t', session, '#{pane_current_path}').trim(); return p === want ? p : ''; },
      { what: `pane_current_path to be ${want}`, timeout: 5000, interval: 50 },
    );
  });
});
