import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import express from 'express';

// WARDEN-2246 — POST /api/respawn-stopped against REAL local tmux (the
// src/session-recovery.test.js style): the shim-based suite in
// sessionRoutes.test.js pins the selection/probe logic; this one proves the
// restored sessions really exist in their recorded directory, that a restoreCmd
// chat boots into the [y/N] prompt without running the command, and that a live
// session is not disturbed. Skipped when tmux is absent. HOME is frozen to a
// temp dir BEFORE the dynamic imports (config.js computes its paths at load).

let hasTmux = true;
try { execFileSync('tmux', ['-V'], { stdio: 'ignore' }); } catch { hasTmux = false; }

const originalHome = process.env.HOME;
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-respawn-stopped-'));
process.env.HOME = path.join(tmpRoot, 'home');
fs.mkdirSync(process.env.HOME, { recursive: true });

const { createSessionRouter } = await import('./sessionRoutes.js');
const { saveCatalog } = await import('./config.js');

const LOCAL = '(local)';
const tag = `w2246-${process.pid}-${Math.random().toString(36).slice(2, 6)}`;
const names = {
  cwd: `${tag}-cwd`, restore: `${tag}-restore`, cmd: `${tag}-cmd`,
  live: `${tag}-live`, temp: `${tag}-temp`, nocmd: `${tag}-nocmd`,
};
const marker = path.join(tmpRoot, 'restore-ran');
const tm = (...args) => execFileSync('tmux', args, { encoding: 'utf8' });
const exists = (s) => { try { tm('has-session', '-t', s); return true; } catch { return false; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('POST /api/respawn-stopped (real tmux)', { skip: !hasTmux }, () => {
  let server;
  let base;
  let livePid;

  before(async () => {
    tm('new-session', '-d', '-s', names.live, '-c', '/tmp', 'sleep 3600');
    livePid = tm('display-message', '-p', '-t', names.live, '#{pane_pid}').trim();
    const e = (session, extra) => ({ kind: 'tmux', host: LOCAL, session, name: session, cwd: '/tmp', ...extra });
    await saveCatalog([
      e(names.cwd, { cmd: '' }),
      e(names.restore, { cmd: '', restoreCmd: `touch ${marker}` }),
      e(names.cmd, { cmd: 'sleep 3600' }),
      e(names.live, { cmd: 'sleep 3600' }),
      e(names.temp, { cmd: '', temporary: true }),
      e(names.nocmd, {}),
    ]);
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
    for (const s of Object.values(names)) { try { tm('kill-session', '-t', s); } catch { /* absent */ } }
    if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('rebuilds the dead chats in their directory, asks before a restoreCmd, and leaves the live one and the unrestorable ones alone', async () => {
    const res = await fetch(`${base}/api/respawn-stopped`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ host: LOCAL }),
    });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.deepEqual(body.restored, [names.cwd, names.restore, names.cmd].map((s) => `${LOCAL}:${s}`));
    assert.deepEqual(body.skipped, [{ id: `${LOCAL}:${names.live}`, reason: 'running' }]);
    assert.deepEqual(body.failed, []);

    for (const s of [names.cwd, names.restore, names.cmd]) assert.equal(exists(s), true, s);
    assert.equal(tm('display-message', '-p', '-t', names.cwd, '#{pane_current_path}').trim(), fs.realpathSync('/tmp'));

    // The restore prompt renders asynchronously; poll the pane for it.
    let pane = '';
    for (let i = 0; i < 40; i++) {
      pane = tm('capture-pane', '-p', '-t', names.restore);
      if (/\[y\/N\]/.test(pane)) break;
      await sleep(100);
    }
    assert.match(pane, /Run .*\? \[y\/N\]/);
    assert.equal(fs.existsSync(marker), false, 'restoreCmd must not have run');

    assert.equal(tm('display-message', '-p', '-t', names.live, '#{pane_pid}').trim(), livePid);
    assert.equal(exists(names.temp), false);
    assert.equal(exists(names.nocmd), false);
  });
});
