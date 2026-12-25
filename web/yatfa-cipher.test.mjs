// WARDEN-2252 — pure keychain-cipher decisions (electron/yatfa-cipher.cjs).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { describeCipher, handleCipherRequest } = require('../electron/yatfa-cipher.cjs');

const SENTINEL = 'wdn_SENTINEL_' + 'x'.repeat(24);

function fakeSafeStorage({ enc = true, backend = 'gnome_libsecret', backendThrows = false, noBackendFn = false } = {}) {
  const s = {
    isEncryptionAvailable: () => enc,
    encryptString: (t) => Buffer.from('ENC:' + [...t].reverse().join('')),
    decryptString: (b) => [...b.toString('utf8').slice(4)].reverse().join(''),
  };
  if (!noBackendFn) {
    s.getSelectedStorageBackend = () => { if (backendThrows) throw new Error('boom'); return backend; };
  }
  return s;
}
const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');

describe('describeCipher', () => {
  for (const backend of ['basic_text', 'unknown', 'not_used', '', 'something_new']) {
    test(`linux ${JSON.stringify(backend)} is unavailable`, () => {
      const r = describeCipher({ safeStorage: fakeSafeStorage({ backend }), platform: 'linux' });
      assert.equal(r.available, false);
    });
  }
  test('linux throwing backend lookup is unavailable', () => {
    assert.equal(describeCipher({ safeStorage: fakeSafeStorage({ backendThrows: true }), platform: 'linux' }).available, false);
  });
  test('linux without getSelectedStorageBackend is unavailable', () => {
    assert.equal(describeCipher({ safeStorage: fakeSafeStorage({ noBackendFn: true }), platform: 'linux' }).available, false);
  });
  for (const backend of ['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6']) {
    test(`linux ${backend} is available`, () => {
      const r = describeCipher({ safeStorage: fakeSafeStorage({ backend }), platform: 'linux' });
      assert.deepEqual(r, { available: true, backend });
    });
  }
  test('linux real backend but isEncryptionAvailable false is unavailable', () => {
    assert.equal(describeCipher({ safeStorage: fakeSafeStorage({ enc: false }), platform: 'linux' }).available, false);
  });
  for (const platform of ['darwin', 'win32']) {
    test(`${platform} follows isEncryptionAvailable`, () => {
      assert.equal(describeCipher({ safeStorage: fakeSafeStorage({ enc: true, backend: 'basic_text' }), platform }).available, true);
      assert.equal(describeCipher({ safeStorage: fakeSafeStorage({ enc: false }), platform }).available, false);
    });
  }
  test('missing safeStorage / throwing isEncryptionAvailable is unavailable', () => {
    assert.equal(describeCipher({ platform: 'darwin' }).available, false);
    const bad = { isEncryptionAvailable() { throw new Error('x'); } };
    assert.equal(describeCipher({ safeStorage: bad, platform: 'darwin' }).available, false);
  });
});

describe('handleCipherRequest', () => {
  const ctx = { safeStorage: fakeSafeStorage(), available: true };

  test('encrypt then decrypt roundtrips and ciphertext is not plaintext', () => {
    const e = handleCipherRequest(ctx, { type: 'yatfa-cipher-request', id: 'a', op: 'encrypt', data: b64(SENTINEL) });
    assert.equal(e.ok, true);
    assert.equal(e.type, 'yatfa-cipher-reply');
    assert.equal(e.id, 'a');
    assert.ok(!Buffer.from(e.data, 'base64').toString('utf8').includes(SENTINEL));
    const d = handleCipherRequest(ctx, { type: 'yatfa-cipher-request', id: 'b', op: 'decrypt', data: e.data });
    assert.equal(d.ok, true);
    assert.equal(Buffer.from(d.data, 'base64').toString('utf8'), SENTINEL);
  });

  test('malformed requests give ok:false without echoing input', () => {
    const bad = [
      null, 'str', {}, { type: 'other', id: 1, op: 'encrypt', data: SENTINEL },
      { type: 'yatfa-cipher-request', id: 1, op: 'wipe', data: SENTINEL },
      { type: 'yatfa-cipher-request', op: 'encrypt', data: SENTINEL },
      { type: 'yatfa-cipher-request', id: 1, op: 'encrypt', data: 42 },
      { type: 'yatfa-cipher-request', id: 1, op: 'encrypt', data: '' },
    ];
    for (const m of bad) {
      const r = handleCipherRequest(ctx, m);
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'malformed');
      assert.ok(!JSON.stringify(r).includes(SENTINEL));
    }
  });

  test('unavailable cipher refuses both ops', () => {
    const c = { safeStorage: fakeSafeStorage(), available: false };
    for (const op of ['encrypt', 'decrypt']) {
      const r = handleCipherRequest(c, { type: 'yatfa-cipher-request', id: 1, op, data: b64(SENTINEL) });
      assert.deepEqual(r, { type: 'yatfa-cipher-reply', id: 1, ok: false, reason: 'unavailable' });
    }
  });

  test('safeStorage failures reduce to a reason word, never the error text or input', () => {
    const ss = {
      encryptString() { throw new Error(`cannot encrypt ${SENTINEL}`); },
      decryptString() { throw new Error(`cannot decrypt ${SENTINEL}`); },
    };
    for (const [op, reason] of [['encrypt', 'encrypt-failed'], ['decrypt', 'decrypt-failed']]) {
      const r = handleCipherRequest({ safeStorage: ss, available: true }, { type: 'yatfa-cipher-request', id: 9, op, data: b64(SENTINEL) });
      assert.deepEqual(r, { type: 'yatfa-cipher-reply', id: 9, ok: false, reason });
      assert.ok(!JSON.stringify(r).includes(SENTINEL));
    }
  });

  test('never logs: console is untouched across all paths', () => {
    const seen = [];
    const orig = {};
    for (const k of ['log', 'warn', 'error', 'info', 'debug']) { orig[k] = console[k]; console[k] = (...a) => seen.push(a); }
    try {
      handleCipherRequest(ctx, { type: 'yatfa-cipher-request', id: 1, op: 'encrypt', data: b64(SENTINEL) });
      handleCipherRequest(ctx, { type: 'yatfa-cipher-request', id: 1, op: 'decrypt', data: 'AAAA' });
      handleCipherRequest(ctx, null);
    } finally { Object.assign(console, orig); }
    assert.equal(JSON.stringify(seen).includes(SENTINEL), false);
    assert.equal(seen.length, 0);
  });
});
