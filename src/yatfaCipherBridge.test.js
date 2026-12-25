// WARDEN-2252 — the IPC cipher bridge, and the real credential store running
// on it over a fake in-memory fork channel (no Electron needed).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import { createIpcCipher } from './yatfaCipherBridge.js';
import { createYatfaCredentialStore } from './yatfaCredentialStore.js';

const require = createRequire(import.meta.url);
const { describeCipher, handleCipherRequest } = require('../electron/yatfa-cipher.cjs');

const TOKEN = 'wdn_SENTINEL_' + 'abcdefghijklmnopqrstuvwxyz012345';
const ORIGIN = 'https://yatfa.example.com';

function fakeSafeStorage({ backend = 'gnome_libsecret', enc = true } = {}) {
  return {
    isEncryptionAvailable: () => enc,
    getSelectedStorageBackend: () => backend,
    encryptString: (t) => Buffer.from('KC:' + [...t].reverse().join('')),
    decryptString: (b) => [...b.toString('utf8').slice(3)].reverse().join(''),
  };
}

// A manual channel: the child's `send` queues requests; the test (acting as
// main) answers them in any order. `toChild` delivers a message to the bridge.
function manualChannel() {
  let handler = null;
  const requests = [];
  return {
    send: (m) => requests.push(m),
    onMessage: (fn) => { handler = fn; return () => { handler = null; }; },
    toChild: (m) => handler && handler(m),
    requests,
    get subscribed() { return handler !== null; },
  };
}

// A channel with a real main behind it (pure module + fake safeStorage).
function mainBackedChannel(safeStorage, platform = 'linux') {
  let handler = null;
  const state = describeCipher({ safeStorage, platform });
  const log = [];
  const ch = {
    send(m) {
      log.push(m);
      const reply = handleCipherRequest({ safeStorage, available: state.available }, m);
      queueMicrotask(() => handler && handler(reply));
    },
    onMessage(fn) { handler = fn; },
    pushStatus() { handler({ type: 'yatfa-cipher-status', available: state.available }); },
    log,
  };
  return ch;
}

describe('createIpcCipher', () => {
  test('isAvailable is false until a status arrives, then follows the latest status', () => {
    const ch = manualChannel();
    const c = createIpcCipher({ send: ch.send, onMessage: ch.onMessage });
    assert.equal(c.isAvailable(), false);
    ch.toChild({ type: 'yatfa-cipher-status', available: true });
    assert.equal(c.isAvailable(), true);
    ch.toChild({ type: 'yatfa-cipher-status', available: false });
    assert.equal(c.isAvailable(), false);
    ch.toChild({ type: 'yatfa-cipher-status', available: 'yes' });
    assert.equal(c.isAvailable(), false);
  });

  test('no send channel (standalone server) is unavailable even after a status, and rejects calls', async () => {
    const ch = manualChannel();
    const c = createIpcCipher({ onMessage: ch.onMessage });
    ch.toChild({ type: 'yatfa-cipher-status', available: true });
    assert.equal(c.isAvailable(), false);
    await assert.rejects(c.encrypt(TOKEN), (e) => e.reason === 'no-channel');
    await assert.rejects(c.decrypt(Buffer.from('x')), (e) => e.reason === 'no-channel');
    assert.equal(createIpcCipher().isAvailable(), false);
  });

  test('roundtrip against a main-backed channel', async () => {
    const ch = mainBackedChannel(fakeSafeStorage());
    const c = createIpcCipher({ send: (m) => ch.send(m), onMessage: (fn) => ch.onMessage(fn) });
    ch.pushStatus();
    assert.equal(c.isAvailable(), true);
    const ct = await c.encrypt(TOKEN);
    assert.ok(Buffer.isBuffer(ct));
    assert.ok(!ct.toString('utf8').includes(TOKEN));
    assert.equal(await c.decrypt(ct), TOKEN);
  });

  test('replies are correlated by id under interleaving', async () => {
    const ch = manualChannel();
    const c = createIpcCipher({ send: ch.send, onMessage: ch.onMessage });
    const p1 = c.encrypt('one');
    const p2 = c.decrypt(Buffer.from('two'));
    const p3 = c.encrypt('three');
    assert.equal(ch.requests.length, 3);
    const [r1, r2, r3] = ch.requests;
    assert.equal(new Set([r1.id, r2.id, r3.id]).size, 3);
    // answer 3, 1, 2
    ch.toChild({ type: 'yatfa-cipher-reply', id: r3.id, ok: true, data: Buffer.from('C3').toString('base64') });
    ch.toChild({ type: 'yatfa-cipher-reply', id: r1.id, ok: true, data: Buffer.from('C1').toString('base64') });
    ch.toChild({ type: 'yatfa-cipher-reply', id: r2.id, ok: true, data: Buffer.from('P2').toString('base64') });
    assert.equal((await p1).toString(), 'C1');
    assert.equal(await p2, 'P2');
    assert.equal((await p3).toString(), 'C3');
    // an unknown / duplicate reply is ignored
    ch.toChild({ type: 'yatfa-cipher-reply', id: r1.id, ok: true, data: 'AAAA' });
    ch.toChild({ type: 'yatfa-cipher-reply', id: 'nope', ok: false });
  });

  test('ok:false rejects with the reason word only', async () => {
    const ch = manualChannel();
    const c = createIpcCipher({ send: ch.send, onMessage: ch.onMessage });
    const p = c.encrypt(TOKEN);
    ch.toChild({ type: 'yatfa-cipher-reply', id: ch.requests[0].id, ok: false, reason: 'unavailable' });
    await assert.rejects(p, (e) => e.reason === 'unavailable' && !e.message.includes(TOKEN));
    // a hostile/odd reason is normalised
    const p2 = c.encrypt(TOKEN);
    ch.toChild({ type: 'yatfa-cipher-reply', id: ch.requests[1].id, ok: false, reason: `leak ${TOKEN}` });
    await assert.rejects(p2, (e) => e.reason === 'failed' && !e.message.includes(TOKEN));
  });

  test('times out when main never answers, and a late reply is ignored', async () => {
    const ch = manualChannel();
    const c = createIpcCipher({ send: ch.send, onMessage: ch.onMessage, timeoutMs: 20 });
    const p = c.encrypt(TOKEN);
    // The bridge's timer is unref'd (a pending call must not hold the process
    // open), so keep this test's loop alive until it fires.
    const keepAlive = setTimeout(() => {}, 1000);
    try {
      await assert.rejects(p, (e) => e.reason === 'timeout');
    } finally { clearTimeout(keepAlive); }
    ch.toChild({ type: 'yatfa-cipher-reply', id: ch.requests[0].id, ok: true, data: 'AAAA' });
  });

  test('a throwing send rejects, leaves nothing pending', async () => {
    const c = createIpcCipher({ send() { throw new Error(`channel closed ${TOKEN}`); }, onMessage() {} });
    await assert.rejects(c.encrypt(TOKEN), (e) => e.reason === 'send-failed' && !e.message.includes(TOKEN));
  });

  test('close settles pending calls, unsubscribes, and makes the cipher unavailable', async () => {
    const ch = manualChannel();
    const c = createIpcCipher({ send: ch.send, onMessage: ch.onMessage, timeoutMs: 60000 });
    ch.toChild({ type: 'yatfa-cipher-status', available: true });
    const p = c.encrypt(TOKEN);
    c.close();
    await assert.rejects(p, (e) => e.reason === 'closed');
    assert.equal(ch.subscribed, false);
    assert.equal(c.isAvailable(), false);
    await assert.rejects(c.decrypt(Buffer.from('x')), (e) => e.reason === 'closed');
    c.close(); // idempotent
  });

  test('leak guard: the token never appears in any log, emit or thrown message', async () => {
    const seen = [];
    const orig = {};
    for (const k of ['log', 'warn', 'error', 'info', 'debug']) { orig[k] = console[k]; console[k] = (...a) => seen.push(a.map(String)); }
    const thrown = [];
    try {
      const ch = manualChannel();
      const c = createIpcCipher({ send: ch.send, onMessage: ch.onMessage, timeoutMs: 15 });
      const keepAlive = setTimeout(() => {}, 1000);
      await c.encrypt(TOKEN).catch((e) => thrown.push(e.message));
      clearTimeout(keepAlive);
      const p = c.decrypt(Buffer.from(TOKEN));
      ch.toChild({ type: 'yatfa-cipher-reply', id: ch.requests[1].id, ok: false, reason: 'decrypt-failed' });
      await p.catch((e) => thrown.push(e.message));
      const p2 = c.encrypt(TOKEN);
      c.close();
      await p2.catch((e) => thrown.push(e.message));
      await c.encrypt(TOKEN).catch((e) => thrown.push(e.message));
      const bare = createIpcCipher();
      await bare.encrypt(TOKEN).catch((e) => thrown.push(e.message));
    } finally { Object.assign(console, orig); }
    assert.ok(thrown.length >= 4);
    assert.equal(JSON.stringify(seen).includes(TOKEN), false);
    assert.equal(thrown.join('\n').includes(TOKEN), false);
  });
});

describe('credential store over the bridge', () => {
  function setup(safeStorage, platform = 'linux') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-ycb-'));
    const file = path.join(dir, 'yatfa.json');
    const ch = mainBackedChannel(safeStorage, platform);
    const cipher = createIpcCipher({ send: (m) => ch.send(m), onMessage: (fn) => ch.onMessage(fn) });
    ch.pushStatus();
    const store = createYatfaCredentialStore({ file, cipher });
    return { dir, file, store, cipher, ch };
  }

  test('real keychain backend: describe() says keychain and disk holds the fake ciphertext', async () => {
    const { dir, file, store } = setup(fakeSafeStorage({ backend: 'gnome_libsecret' }));
    try {
      const saved = await store.save({ origin: ORIGIN, token: TOKEN, name: 'laptop' });
      assert.deepEqual(saved, { ok: true, storage: 'keychain' });
      const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.equal(rec.storage, 'keychain');
      assert.equal(Buffer.from(rec.secret, 'base64').toString('utf8'), 'KC:' + [...TOKEN].reverse().join(''));
      assert.ok(!fs.readFileSync(file, 'utf8').includes(TOKEN));
      assert.equal((await store.describe()).storage, 'keychain');
      const loaded = await store.load();
      assert.equal(loaded.ok, true);
      assert.equal(loaded.token, TOKEN);
      assert.equal(loaded.storage, 'keychain');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('linux basic_text: store falls back to the file and describe() says file', async () => {
    const { dir, file, store } = setup(fakeSafeStorage({ backend: 'basic_text' }));
    try {
      const saved = await store.save({ origin: ORIGIN, token: TOKEN });
      assert.deepEqual(saved, { ok: true, storage: 'file' });
      assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).storage, 'file');
      assert.equal((await store.describe()).storage, 'file');
      assert.equal((await store.load()).token, TOKEN);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('encrypt rejection (main fails) falls back to the 0600 file without leaking', async () => {
    const ss = fakeSafeStorage();
    ss.encryptString = () => { throw new Error(`nope ${TOKEN}`); };
    const { dir, store } = setup(ss);
    try {
      assert.deepEqual(await store.save({ origin: ORIGIN, token: TOKEN }), { ok: true, storage: 'file' });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('decrypt rejection reports unreadable and leaves the record in place', async () => {
    const ss = fakeSafeStorage();
    const { dir, file, store } = setup(ss);
    try {
      await store.save({ origin: ORIGIN, token: TOKEN });
      ss.decryptString = () => { throw new Error(`nope ${TOKEN}`); };
      assert.deepEqual(await store.load(), { ok: false, reason: 'unreadable' });
      assert.ok(fs.existsSync(file));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('no status ever pushed (server standalone / main silent): file fallback', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-ycb-'));
    try {
      const cipher = createIpcCipher({ onMessage() {} });
      const store = createYatfaCredentialStore({ file: path.join(dir, 'y.json'), cipher });
      assert.deepEqual(await store.save({ origin: ORIGIN, token: TOKEN }), { ok: true, storage: 'file' });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
