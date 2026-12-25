// WARDEN-2244 — the yatfa credential store: keychain via an injected cipher,
// 0600 file fallback, honest describe(), and the never-leak guarantees.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createYatfaCredentialStore } from './yatfaCredentialStore.js';

const TOKEN = 'wdn_' + 'abcdefghijklmnopqrstuvwxyzabcdef';
const ORIGIN = 'https://yatfa.example.com';
const POSIX = process.platform !== 'win32';

// A fake safeStorage: reversible but NOT plaintext (reverse + prefix).
function fakeCipher({ available = true, failDecrypt = false } = {}) {
  return {
    available,
    isAvailable() { return this.available; },
    encrypt(text) { return Buffer.from('ENC:' + [...text].reverse().join(''), 'utf8'); },
    decrypt(buf) {
      if (failDecrypt) throw new Error(`cannot decrypt ${TOKEN}`);
      return [...buf.toString('utf8').slice(4)].reverse().join('');
    },
  };
}

function setup(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-ycs-'));
  const file = path.join(dir, 'sub', 'yatfa-credential.json');
  const cipher = 'cipher' in opts ? opts.cipher : fakeCipher();
  const store = createYatfaCredentialStore({ file, cipher, now: () => 1234 });
  return { dir, file, cipher, store, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const entry = { origin: ORIGIN, token: TOKEN, connectionId: 'c-1', name: 'my laptop' };

describe('keychain mode', () => {
  test('round-trips and the bytes on disk never contain the token', async () => {
    const t = setup();
    try {
      const r = await t.store.save(entry);
      assert.deepEqual(r, { ok: true, storage: 'keychain' });
      const disk = fs.readFileSync(t.file, 'utf8');
      assert.ok(!disk.includes(TOKEN));
      assert.ok(!disk.includes('abcdefghijklmnop'));
      const rec = JSON.parse(disk);
      assert.equal(rec.v, 1);
      assert.equal(rec.storage, 'keychain');
      assert.equal(rec.savedAt, 1234);
      const loaded = await t.store.load();
      assert.deepEqual(loaded, { ok: true, origin: ORIGIN, token: TOKEN, connectionId: 'c-1', name: 'my laptop', storage: 'keychain' });
      const d = await t.store.describe();
      assert.equal(d.connected, true);
      assert.equal(d.storage, 'keychain');
      assert.equal(d.origin, ORIGIN);
      assert.equal(d.name, 'my laptop');
      assert.ok(!JSON.stringify(d).includes(TOKEN));
    } finally { t.cleanup(); }
  });

  test('keychain record + unavailable cipher is unreadable, never decoded as plaintext', async () => {
    const t = setup();
    try {
      await t.store.save(entry);
      t.cipher.available = false;
      const r = await t.store.load();
      assert.deepEqual(r, { ok: false, reason: 'unreadable' });
      assert.ok(fs.existsSync(t.file));
      assert.equal((await t.store.describe()).connected, false);
      assert.ok(!JSON.stringify([r, await t.store.describe()]).includes(TOKEN));
    } finally { t.cleanup(); }
  });

  test('decrypt throwing -> unreadable, file kept, no token in result', async () => {
    const t = setup();
    try {
      await t.store.save(entry);
      const bad = createYatfaCredentialStore({ file: t.file, cipher: fakeCipher({ failDecrypt: true }) });
      const r = await bad.load();
      assert.deepEqual(r, { ok: false, reason: 'unreadable' });
      assert.ok(fs.existsSync(t.file));
    } finally { t.cleanup(); }
  });

  test('encrypt throwing at save time falls back to the file store', async () => {
    const c = fakeCipher();
    c.encrypt = () => { throw new Error('keyring locked'); };
    const t = setup({ cipher: c });
    try {
      assert.deepEqual(await t.store.save(entry), { ok: true, storage: 'file' });
      assert.equal((await t.store.load()).storage, 'file');
    } finally { t.cleanup(); }
  });
});

describe('file fallback', () => {
  for (const [label, cipher] of [['no cipher', undefined], ['isAvailable() false', fakeCipher({ available: false })]]) {
    test(`used when ${label}`, async () => {
      const t = setup({ cipher });
      try {
        assert.deepEqual(await t.store.save(entry), { ok: true, storage: 'file' });
        const loaded = await t.store.load();
        assert.equal(loaded.ok, true);
        assert.equal(loaded.token, TOKEN);
        assert.equal(loaded.storage, 'file');
        const d = await t.store.describe();
        assert.equal(d.storage, 'file');
        assert.ok(!JSON.stringify(d).includes(TOKEN));
        assert.equal(d.protection, POSIX ? undefined : 'file-acl');
      } finally { t.cleanup(); }
    });
  }

  test('file mode is 0600 after save (POSIX)', { skip: !POSIX }, async () => {
    const t = setup({ cipher: null });
    try {
      await t.store.save(entry);
      assert.equal(fs.statSync(t.file).mode & 0o777, 0o600);
      // no temp siblings left behind
      assert.deepEqual(fs.readdirSync(path.dirname(t.file)), [path.basename(t.file)]);
    } finally { t.cleanup(); }
  });

  test('a pre-existing 0644 file ends 0600 (POSIX)', { skip: !POSIX }, async () => {
    const t = setup({ cipher: null });
    try {
      fs.mkdirSync(path.dirname(t.file), { recursive: true });
      fs.writeFileSync(t.file, '{}', { mode: 0o644 });
      fs.chmodSync(t.file, 0o644);
      await t.store.save(entry);
      assert.equal(fs.statSync(t.file).mode & 0o777, 0o600);
    } finally { t.cleanup(); }
  });
});

describe('load / describe edge cases', () => {
  test('nothing saved -> none; describe is not connected', async () => {
    const t = setup();
    try {
      assert.deepEqual(await t.store.load(), { ok: false, reason: 'none' });
      const d = await t.store.describe();
      assert.equal(d.connected, false);
      assert.equal(d.storage, 'none');
      assert.equal(d.origin, null);
    } finally { t.cleanup(); }
  });

  for (const [label, content] of [
    ['corrupt JSON', '{not json'],
    ['wrong v', JSON.stringify({ v: 2, storage: 'file', origin: ORIGIN, secret: TOKEN })],
    ['unknown storage', JSON.stringify({ v: 1, storage: 'cloud', origin: ORIGIN, secret: TOKEN })],
    ['missing secret', JSON.stringify({ v: 1, storage: 'file', origin: ORIGIN })],
  ]) {
    test(`${label} -> unreadable, file left in place, no token leaked`, async () => {
      const t = setup();
      try {
        fs.mkdirSync(path.dirname(t.file), { recursive: true });
        fs.writeFileSync(t.file, content);
        const r = await t.store.load();
        assert.deepEqual(r, { ok: false, reason: 'unreadable' });
        assert.equal(fs.readFileSync(t.file, 'utf8'), content);
        const d = await t.store.describe();
        assert.equal(d.connected, false);
        assert.ok(!JSON.stringify([r, d]).includes(TOKEN));
      } finally { t.cleanup(); }
    });
  }

  test('describe never contains the token in any storage mode', async () => {
    for (const cipher of [fakeCipher(), undefined]) {
      const t = setup({ cipher });
      try {
        await t.store.save(entry);
        assert.ok(!JSON.stringify(await t.store.describe()).includes(TOKEN));
        assert.ok(!JSON.stringify(await t.store.describe()).includes('abcdefghijklmnop'));
      } finally { t.cleanup(); }
    }
  });
});

describe('save validation', () => {
  for (const [label, bad] of [
    ['empty token', { ...entry, token: '' }],
    ['non-string token', { ...entry, token: 42 }],
    ['missing token', { origin: ORIGIN }],
    ['missing origin', { token: TOKEN }],
  ]) {
    test(`${label} is rejected without writing`, async () => {
      const t = setup();
      try {
        await assert.rejects(t.store.save(bad), (e) => e instanceof TypeError && !String(e.message).includes(TOKEN));
        assert.ok(!fs.existsSync(t.file));
        assert.ok(!fs.existsSync(path.dirname(t.file)));
      } finally { t.cleanup(); }
    });
  }
});

describe('clear and concurrency', () => {
  test('clear removes the file and is idempotent', async () => {
    const t = setup();
    try {
      await t.store.save(entry);
      assert.deepEqual(await t.store.clear(), { ok: true });
      assert.ok(!fs.existsSync(t.file));
      assert.deepEqual(await t.store.clear(), { ok: true });
      assert.deepEqual(await t.store.load(), { ok: false, reason: 'none' });
    } finally { t.cleanup(); }
  });

  test('concurrent save+clear ends in the last-issued state', async () => {
    const t = setup();
    try {
      await Promise.all([t.store.save(entry), t.store.clear(), t.store.save({ ...entry, name: 'second' })]);
      assert.equal((await t.store.load()).name, 'second');
      await Promise.all([t.store.save(entry), t.store.save({ ...entry, name: 'third' }), t.store.clear()]);
      assert.deepEqual(await t.store.load(), { ok: false, reason: 'none' });
    } finally { t.cleanup(); }
  });
});
