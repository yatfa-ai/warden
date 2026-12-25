// Server-child half of the yatfa keychain cipher (WARDEN-2252). The store
// (src/yatfaCredentialStore.js) wants `{ isAvailable, encrypt, decrypt }`, but
// Electron's safeStorage only exists in the MAIN process. This builds that seam
// over the fork's IPC channel; main answers via electron/yatfa-cipher.cjs.
// Wire protocol is documented there. No network, no routes, nothing constructs
// it yet — the store wiring is a later slice.
//
// `send(msg)`      posts a message to main (process.send in the real child);
//                  absent when the server runs standalone => cipher unavailable.
// `onMessage(fn)`  registers fn for messages from main; may return an
//                  unsubscribe function, called on close().
//
// `isAvailable()` is the cached boolean of the last main-pushed
// `yatfa-cipher-status` — false until one arrives. encrypt/decrypt return
// promises correlated by id and reject on timeout / `ok:false` / no channel /
// teardown. NEVER-LEAK: rejections carry a reason word only; the token and
// ciphertext are never logged or placed in an error message.

const STATUS_TYPE = 'yatfa-cipher-status';
const REQUEST_TYPE = 'yatfa-cipher-request';
const REPLY_TYPE = 'yatfa-cipher-reply';
const DEFAULT_TIMEOUT_MS = 5000;

function reasonError(reason) {
  const e = new Error(`yatfa cipher: ${reason}`);
  e.reason = reason;
  return e;
}

export function createIpcCipher({ send, onMessage, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const hasChannel = typeof send === 'function';
  const pending = new Map();
  let available = false;
  let closed = false;
  let seq = 0;
  let unsubscribe = null;

  function settleAll(reason) {
    for (const [id, p] of pending) {
      pending.delete(id);
      clearTimeout(p.timer);
      p.reject(reasonError(reason));
    }
  }

  function handle(msg) {
    if (closed || !msg || typeof msg !== 'object') return;
    if (msg.type === STATUS_TYPE) {
      available = msg.available === true;
      return;
    }
    if (msg.type !== REPLY_TYPE) return;
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.ok === true && typeof msg.data === 'string') {
      try {
        p.resolve(p.map(msg.data));
      } catch {
        p.reject(reasonError('bad-reply'));
      }
    } else {
      p.reject(reasonError(typeof msg.reason === 'string' && /^[a-z-]{1,32}$/.test(msg.reason) ? msg.reason : 'failed'));
    }
  }

  if (typeof onMessage === 'function') {
    try {
      const u = onMessage(handle);
      if (typeof u === 'function') unsubscribe = u;
    } catch { /* no inbound channel: stays unavailable */ }
  }

  function request(op, data, map) {
    if (closed) return Promise.reject(reasonError('closed'));
    if (!hasChannel) return Promise.reject(reasonError('no-channel'));
    return new Promise((resolve, reject) => {
      const id = `c${++seq}`;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(reasonError('timeout'));
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      pending.set(id, { resolve, reject, timer, map });
      try {
        send({ type: REQUEST_TYPE, id, op, data });
      } catch {
        pending.delete(id);
        clearTimeout(timer);
        reject(reasonError('send-failed'));
      }
    });
  }

  return {
    isAvailable() {
      return hasChannel && !closed && available === true;
    },
    encrypt(text) {
      return request('encrypt', Buffer.from(String(text), 'utf8').toString('base64'), (d) => Buffer.from(d, 'base64'));
    },
    decrypt(buf) {
      return request('decrypt', Buffer.from(buf).toString('base64'), (d) => Buffer.from(d, 'base64').toString('utf8'));
    },
    close() {
      if (closed) return;
      closed = true;
      available = false;
      settleAll('closed');
      if (unsubscribe) {
        try { unsubscribe(); } catch { /* ignore */ }
        unsubscribe = null;
      }
    },
  };
}
