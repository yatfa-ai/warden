// POST /api/spawn checks for a same-host+session collision twice: a pre-flight
// check, and again INSIDE the serialized mutateCatalog callback after
// buildAndSpawn returns (a full spawn is awaited, so a concurrent spawn of the
// same session can be cataloged in between). These tests pin the second,
// append-time arm. The injected preflightTmux runs inside buildAndSpawn —
// after the pre-flight check, before the append — so the race is deterministic.
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

const originalEnv = { HOME: process.env.HOME, PATH: process.env.PATH, COMPANION: process.env.WARDEN_COMPANION_TRANSPORT };
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-spawn-race-'));
process.env.HOME = path.join(tmpRoot, 'home');
fs.mkdirSync(process.env.HOME, { recursive: true });
delete process.env.WARDEN_COMPANION_TRANSPORT;

const shimDir = path.join(tmpRoot, 'bin');
const aliveDir = path.join(tmpRoot, 'alive');
const logFile = path.join(tmpRoot, 'calls.log');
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
  has-session) [ -f "${aliveDir}/$target" ] && exit 0; exit 1 ;;
  new-session) : > "${aliveDir}/$target"; exit 0 ;;
  kill-session) rm -f "${aliveDir}/$target"; exit 0 ;;
  *) exit 0 ;;
esac
`;
fs.writeFileSync(path.join(shimDir, 'tmux'), TMUX_SHIM);
fs.chmodSync(path.join(shimDir, 'tmux'), 0o755);
process.env.PATH = `${shimDir}${path.delimiter}${process.env.PATH}`;

const { createSessionRouter } = await import('./sessionRoutes.js');
const { loadCatalog, saveCatalog } = await import('./config.js');
const { readEvents } = await import('./activity.js');

const LOCAL = '(local)';
const REMOTE = 'user@other.example';
const newSessions = () => fs.readFileSync(logFile, 'utf8').split('\n').filter((l) => l.startsWith('new-session'));

let onPreflight;
let server;
let base;

before(async () => {
  const app = express();
  app.use(express.json());
  app.use(createSessionRouter({
    cfg: {}, local: LOCAL,
    resolve: async (id) => ({ error: `no chat matches "${id}"` }),
    // Runs inside buildAndSpawn: after the pre-flight collision check, before the append.
    preflightTmux: async () => { await onPreflight?.(); return null; },
    save: async () => {}, afterSave: () => {}, afterSaveDeps: {},
  }));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((r) => server.close(r));
  for (const [k, v] of [['HOME', originalEnv.HOME], ['PATH', originalEnv.PATH], ['WARDEN_COMPANION_TRANSPORT', originalEnv.COMPANION]]) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

beforeEach(async () => {
  onPreflight = null;
  fs.writeFileSync(logFile, '');
  for (const f of fs.readdirSync(aliveDir)) fs.rmSync(path.join(aliveDir, f));
  fs.rmSync(path.join(process.env.HOME, '.yatfa-warden', 'activity.jsonl'), { recursive: true, force: true });
  await saveCatalog([]);
});

const post = async (body) => {
  const res = await fetch(`${base}/api/spawn`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};
const winner = (host = LOCAL) => ({ kind: 'tmux', host, session: 'raced', name: 'winner', cwd: '/winner', cmd: '' });

describe('POST /api/spawn — append-time collision re-check', () => {
  it('409s with the session name when a concurrent spawn cataloged the same host+session during the spawn', async () => {
    onPreflight = () => saveCatalog([winner()]);
    const r = await post({ session: 'raced', name: 'loser', cwd: '/loser', cmd: '' });
    assert.deepEqual(r, { status: 409, body: { error: '"raced" already exists' } });
    assert.equal(newSessions().length, 1, 'the pre-flight check passed, so the spawn really ran before the 409');
  });

  it('the loser appends nothing: the winner entry stays the only one, unmodified', async () => {
    onPreflight = () => saveCatalog([winner()]);
    await post({ session: 'raced', name: 'loser', cwd: '/loser', cmd: '' });
    assert.deepEqual(await loadCatalog(), [winner()]);
  });

  it('the loser records no "spawned" activity event', async () => {
    onPreflight = () => saveCatalog([winner()]);
    await post({ session: 'raced', name: 'loser', cwd: '/loser', cmd: '' });
    assert.deepEqual(await readEvents(), []);
  });

  it('the same session name cataloged on ANOTHER host during the spawn is not a collision', async () => {
    onPreflight = () => saveCatalog([winner(REMOTE)]);
    const r = await post({ session: 'raced', name: 'mine', cwd: '/mine', cmd: '' });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    const cat = await loadCatalog();
    assert.equal(cat.length, 2);
    assert.deepEqual(cat.map((c) => [c.host, c.name]).sort(), [[LOCAL, 'mine'], [REMOTE, 'winner']]);
    assert.equal((await readEvents()).length, 1);
  });

  it('control: with no concurrent entry the spawn appends exactly one entry and answers 200', async () => {
    const r = await post({ session: 'raced', name: 'solo', cwd: '/solo', cmd: '' });
    assert.equal(r.status, 200);
    assert.equal(r.body.chat.session, 'raced');
    assert.deepEqual(await loadCatalog(), [{ kind: 'tmux', host: LOCAL, session: 'raced', name: 'solo', cwd: '/solo', cmd: '' }]);
  });
});
