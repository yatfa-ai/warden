// Pure OS-keychain cipher decisions for the Electron main process (WARDEN-2252).
//
// WHY THIS FILE EXISTS. The yatfa credential store (src/yatfaCredentialStore.js)
// takes an injected cipher shaped like Electron's safeStorage. safeStorage only
// exists in the MAIN process, but the store lives in the server child (a
// `fork`), so main answers the child's encrypt/decrypt requests over the fork's
// IPC channel (the child half is src/yatfaCipherBridge.js). Everything that must
// be CORRECT about that lives here as pure functions with `safeStorage` and
// `platform` INJECTED — no `require('electron')` — so `node --test` can exercise
// it (same split as window-state.cjs / crash-sentinel.cjs). main.cjs wires the
// real safeStorage and process.platform.
//
// BASIC_TEXT IS NOT A KEYCHAIN. On Linux `isEncryptionAvailable()` can be true
// while the selected backend is `basic_text` (a hard-coded key — obfuscation,
// not protection). describeCipher reports that as UNAVAILABLE so the store
// falls back to its honest 0600 file instead of claiming `keychain`.
//
// WIRE PROTOCOL (all payloads base64 so they are JSON-safe):
//   main  -> child : { type:'yatfa-cipher-status', available:boolean }
//   child -> main  : { type:'yatfa-cipher-request', id, op:'encrypt'|'decrypt', data }
//   main  -> child : { type:'yatfa-cipher-reply', id, ok:true, data }
//                  | { type:'yatfa-cipher-reply', id, ok:false, reason }
// encrypt: request data = base64(utf8 plaintext), reply data = base64(ciphertext).
// decrypt: request data = base64(ciphertext),     reply data = base64(utf8 plaintext).
//
// NEVER-LEAK RULES: nothing here logs. A failure reduces to a reason word
// (`malformed` | `unavailable` | `encrypt-failed` | `decrypt-failed`) and never
// echoes the request, the plaintext, or the underlying error message.

const STATUS_TYPE = 'yatfa-cipher-status';
const REQUEST_TYPE = 'yatfa-cipher-request';
const REPLY_TYPE = 'yatfa-cipher-reply';

// WARDEN-2282 — the yatfa Session-pane credential handoff rides the same fork
// channel; its message types live next to the cipher ones so the protocol names
// sit in one place. The handoff itself is electron/yatfa-pane.cjs.
const PANE_REQUEST_TYPE = 'yatfa-pane-credential-request';
const PANE_REPLY_TYPE = 'yatfa-pane-credential-reply';

// Linux backends that are a real secret store. Allowlist, not denylist: an
// unrecognised future name is reported unavailable (file fallback) rather than
// overclaimed as a keychain.
const REAL_LINUX_BACKENDS = /^(gnome_libsecret|kwallet\d*)$/;

function describeCipher({ safeStorage, platform } = {}) {
  try {
    if (!safeStorage || typeof safeStorage.isEncryptionAvailable !== 'function') {
      return { available: false, backend: 'none' };
    }
    if (safeStorage.isEncryptionAvailable() !== true) {
      return { available: false, backend: 'none' };
    }
    if (platform === 'linux') {
      let backend = 'unknown';
      try {
        const b = typeof safeStorage.getSelectedStorageBackend === 'function'
          ? safeStorage.getSelectedStorageBackend()
          : 'unknown';
        if (typeof b === 'string' && b) backend = b;
      } catch {
        backend = 'unknown';
      }
      return { available: REAL_LINUX_BACKENDS.test(backend), backend };
    }
    // macOS (Keychain) and Windows (DPAPI): isEncryptionAvailable is the answer.
    return { available: true, backend: platform === 'darwin' ? 'keychain' : platform === 'win32' ? 'dpapi' : 'os' };
  } catch {
    return { available: false, backend: 'none' };
  }
}

function replyId(msg) {
  const id = msg && typeof msg === 'object' ? msg.id : undefined;
  return typeof id === 'string' || typeof id === 'number' ? id : null;
}

function fail(id, reason) {
  return { type: REPLY_TYPE, id, ok: false, reason };
}

function handleCipherRequest({ safeStorage, available } = {}, msg) {
  const id = replyId(msg);
  if (
    !msg || typeof msg !== 'object' || msg.type !== REQUEST_TYPE || id === null ||
    (msg.op !== 'encrypt' && msg.op !== 'decrypt') ||
    typeof msg.data !== 'string' || msg.data.length === 0
  ) {
    return fail(id, 'malformed');
  }
  if (available !== true || !safeStorage) return fail(id, 'unavailable');
  if (msg.op === 'encrypt') {
    try {
      const plain = Buffer.from(msg.data, 'base64').toString('utf8');
      const out = safeStorage.encryptString(plain);
      return { type: REPLY_TYPE, id, ok: true, data: Buffer.from(out).toString('base64') };
    } catch {
      return fail(id, 'encrypt-failed');
    }
  }
  try {
    const plain = safeStorage.decryptString(Buffer.from(msg.data, 'base64'));
    return { type: REPLY_TYPE, id, ok: true, data: Buffer.from(String(plain), 'utf8').toString('base64') };
  } catch {
    return fail(id, 'decrypt-failed');
  }
}

module.exports = {
  describeCipher,
  handleCipherRequest,
  STATUS_TYPE,
  REQUEST_TYPE,
  REPLY_TYPE,
  PANE_REQUEST_TYPE,
  PANE_REPLY_TYPE,
};
