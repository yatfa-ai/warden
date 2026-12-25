// Yatfa credential store (WARDEN-2244) — where the `wdn_` bearer token lives
// once `awaitApproval` (src/yatfaClient.js) hands it back. Contract WARDEN-2237
// section 3.3: the token is shown once and must be kept in the OS keychain;
// where none exists, in a file readable only by the person, said plainly in
// Settings, and never in logs, crash reports or telemetry. This module is the
// storage half only: no UI, no network, and nothing calls it yet.
//
// THE CIPHER SEAM. `cipher` is injected and shaped like Electron's safeStorage:
//   { isAvailable(): boolean, encrypt(text): Buffer, decrypt(buf): string }
// `encrypt`/`decrypt` may also return a Promise (the real cipher is main-process
// safeStorage reached over fork IPC, src/yatfaCipherBridge.js); both are awaited.
// A missing cipher, or one whose `isAvailable()` is false, selects the 0600
// file fallback. IMPORTANT FOR THE WIRING SLICE: on Linux
// `safeStorage.isEncryptionAvailable()` can be true while the backend is
// `basic_text` (a hard-coded key, NOT a real keychain). The seam's
// `isAvailable()` must return false in that case, otherwise `describe()` would
// report `keychain` for what is really obfuscation.
//
// ONE JSON record on disk: { v:1, storage:'keychain'|'file', origin,
// connectionId, name, savedAt, secret }. `secret` is base64 ciphertext
// (keychain) or the token itself (file). The file is created 0o600 from the
// first byte (unique temp sibling, fsync, rename) and chmod'ed 0o600 afterwards
// so an existing looser file is tightened. On win32 POSIX mode bits are not
// enforced, so `describe()` adds `protection: 'file-acl'` and Settings must not
// overclaim.
//
// NEVER-LEAK RULES: `describe()` and every `{ ok:false }` result carry no token,
// and neither do thrown errors from this module (decrypt/IO failures are
// reduced to a reason word). `load()` never throws. A record that cannot be
// read is reported `unreadable` and LEFT IN PLACE — no silent delete.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { createKeyedChain } from './chainMutex.js';

const RECORD_VERSION = 1;
const FILE_MODE = 0o600;

function cipherUsable(cipher) {
  try {
    return !!cipher && typeof cipher.isAvailable === 'function' && cipher.isAvailable() === true;
  } catch {
    return false;
  }
}

function nonEmptyString(v) {
  return typeof v === 'string' && v.length > 0;
}

export function createYatfaCredentialStore({ file, cipher, now = () => Date.now() } = {}) {
  if (!nonEmptyString(file)) throw new TypeError('createYatfaCredentialStore: `file` is required');
  const chain = createKeyedChain();
  const chainKey = path.resolve(file);

  // Stage-then-rename with the secret file's own mode (persist.js's atomic
  // writers take no `mode`). The temp file is born 0o600 so the token is never
  // readable by others, even briefly.
  async function writeSecretFile(text) {
    const dir = path.dirname(file);
    await fs.promises.mkdir(dir, { recursive: true });
    const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
    let handle;
    try {
      handle = await fs.promises.open(tmp, 'wx', FILE_MODE);
      await handle.writeFile(text, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      await fs.promises.rename(tmp, file);
    } catch (err) {
      if (handle) await handle.close().catch(() => {});
      await fs.promises.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
    // Tighten an existing looser target (rename replaced it with our 0600 temp,
    // but be explicit — and chmod is a harmless no-op on win32).
    await fs.promises.chmod(file, FILE_MODE).catch(() => {});
  }

  async function readRecord() {
    let raw;
    try {
      raw = await fs.promises.readFile(file, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return { none: true };
      return { unreadable: true };
    }
    let rec;
    try {
      rec = JSON.parse(raw);
    } catch {
      return { unreadable: true };
    }
    if (
      !rec || typeof rec !== 'object' || rec.v !== RECORD_VERSION ||
      (rec.storage !== 'keychain' && rec.storage !== 'file') ||
      !nonEmptyString(rec.origin) || !nonEmptyString(rec.secret)
    ) {
      return { unreadable: true };
    }
    return { rec };
  }

  function save({ origin, token, connectionId, name } = {}) {
    if (!nonEmptyString(token)) return Promise.reject(new TypeError('yatfa credential: token must be a non-empty string'));
    if (!nonEmptyString(origin)) return Promise.reject(new TypeError('yatfa credential: origin is required'));
    return chain.run(chainKey, async () => {
      let storage = 'file';
      let secret = token;
      if (cipherUsable(cipher)) {
        try {
          secret = Buffer.from(await cipher.encrypt(token)).toString('base64');
          storage = 'keychain';
        } catch {
          // Encryption failed at runtime: fall back to the 0600 file rather than lose the credential.
          storage = 'file';
          secret = token;
        }
      }
      const record = {
        v: RECORD_VERSION,
        storage,
        origin,
        connectionId: connectionId ?? null,
        name: name ?? null,
        savedAt: now(),
        secret,
      };
      await writeSecretFile(JSON.stringify(record));
      return { ok: true, storage };
    });
  }

  async function load() {
    try {
      const r = await chain.run(chainKey, readRecord);
      if (r.none) return { ok: false, reason: 'none' };
      if (r.unreadable) return { ok: false, reason: 'unreadable' };
      const { rec } = r;
      let token;
      if (rec.storage === 'keychain') {
        if (!cipherUsable(cipher)) return { ok: false, reason: 'unreadable' };
        try {
          token = await cipher.decrypt(Buffer.from(rec.secret, 'base64'));
        } catch {
          return { ok: false, reason: 'unreadable' };
        }
        if (!nonEmptyString(token)) return { ok: false, reason: 'unreadable' };
      } else {
        token = rec.secret;
      }
      return {
        ok: true,
        origin: rec.origin,
        token,
        connectionId: rec.connectionId ?? null,
        name: rec.name ?? null,
        storage: rec.storage,
      };
    } catch {
      return { ok: false, reason: 'unreadable' };
    }
  }

  async function describe() {
    const base = { connected: false, storage: 'none', origin: null, name: null };
    let r;
    try {
      r = await chain.run(chainKey, readRecord);
    } catch {
      r = { unreadable: true };
    }
    // An unreadable record is not a usable connection; report no storage rather than guess.
    if (r.none || r.unreadable) {
      return process.platform === 'win32' ? { ...base, protection: 'file-acl' } : base;
    }
    const { rec } = r;
    // A keychain record we cannot currently decrypt is not a usable connection.
    if (rec.storage === 'keychain' && !cipherUsable(cipher)) {
      return process.platform === 'win32' ? { ...base, protection: 'file-acl' } : base;
    }
    const out = { connected: true, storage: rec.storage, origin: rec.origin, name: rec.name ?? null };
    if (process.platform === 'win32') out.protection = 'file-acl';
    return out;
  }

  function clear() {
    return chain.run(chainKey, async () => {
      await fs.promises.rm(file, { force: true });
      return { ok: true };
    });
  }

  return { save, load, describe, clear };
}
