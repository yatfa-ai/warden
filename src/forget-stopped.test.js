import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import express from 'express';

// WARDEN-2284 — POST /api/forget-stopped against REAL local tmux (the
// src/respawn-stopped.test.js style): the shim suite in sessionRoutes.test.js
// pins selection/probe/one-write logic; this one proves that a live session's
// catalog row survives, a dead one is removed from chats.json on disk, and no
// tmux session is created or killed. Skipped when tmux is absent. HOME is frozen
// to a temp dir BEFORE the dynamic imports (config.js computes its paths at load).

let hasTmux = true;
try { execFileSync('tmux', ['-V'], { stdio: 'ignore' }); } catch { hasTmux = false; }

const originalHome = process.env.HOME;
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-forget-stopped-'));
process.env.HOME = path.join(tmpRoot, 'home');
fs.mkdirSync(process.env.HOME, { recursive: true });

const { createSessionRouter } = await import('./sessionRoutes.js');
const { saveCatalog } = await import('./config.js');

const LOCAL = '(local)';
const tag = `w2284-${process.pid}-${Math.random().toString(36).slice(2, 6)}`;
const names = { dead: `${tag}-dead`, dead2: `${tag}-dead2`, live: `${tag}-live`, temp: `${tag}-temp` };
const chatsFile = path.join(process.env.HOME, '.yatfa-warden', 'chats.json');
const tm = (...args) => execFileSync('tmux', args, { encoding: 'utf8' });
const exists = (s) => { try { tm('has-session', '-t', s); return true; } catch { return false; } };

describe('POST /api/forget-stopped (real tmux)', { skip: !hasTmux }, () => {
  let server;
  let base;
  let livePid;

  before(async () => {
    tm('new-session', '-d', '-s', names.live, '-c', '/tmp', 'sleep 3600');
    livePid = tm('display-message', '-p', '-t', names.live, '#{pane_pid}').trim();
    const e = (session, extra) => ({ kind: 'tmux', host: LOCAL, session, name: session, cwd: '/tmp', ...extra });
    await saveCatalog([
      e(names.dead, { cmd: '' }),
      e(names.live, { cmd: 'sleep 3600' }),
      e(names.dead2, { cmd: 'sleep 3600' }),
      e(names.temp, { cmd: '', temporary: true }),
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

  it('removes the dead chats from chats.json, keeps the live and temporary rows, and creates/kills no session', async () => {
    const res = await fetch(`${base}/api/forget-stopped`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ host: LOCAL }),
    });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.deepEqual(body.cleared, [names.dead, names.dead2].map((s) => `${LOCAL}:${s}`));
    assert.deepEqual(body.skipped, [{ id: `${LOCAL}:${names.live}`, reason: 'running' }]);

    const onDisk = JSON.parse(fs.readFileSync(chatsFile, 'utf8')).map((c) => c.session);
    assert.deepEqual(onDisk, [names.live, names.temp]);

    assert.equal(exists(names.dead), false, 'a forgotten chat must not be re-created');
    assert.equal(exists(names.dead2), false);
    assert.equal(tm('display-message', '-p', '-t', names.live, '#{pane_pid}').trim(), livePid);
  });
});
