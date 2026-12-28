'use strict';
// The Electron-main half of hosting a yatfa Session pane (WARDEN-2282; contract
// WARDEN-2237 sections 7.2 and 7.4).
//
// WHY THIS FILE EXISTS. The Session pane is a normal web page on the yatfa
// origin that has NO sign-in and NO cookie: Warden must attach the personal
// `wdn_` bearer to every request the pane's web view makes to the yatfa origin,
// and to nothing else. Everything that must be CORRECT about that lives here as
// pure functions with the Electron objects (session, webContents) and the IPC
// channel INJECTED — no `require('electron')` — so `node --test` can exercise
// it (same split as yatfa-cipher.cjs / external-nav.cjs). main.cjs wires the
// real objects.
//
// WHAT IT GUARANTEES:
//   * paneUrl            the one URL a pane may show (canonical agent UUID,
//                        bare http(s) origin) — anything else is null.
//   * installPaneAuth    the bearer goes to requests whose origin is EXACTLY the
//                        yatfa origin — or that origin's WebSocket form (http->ws,
//                        https->wss, same host and port; the pane's live stream,
//                        WARDEN-2300) — (re-checked inside the callback, not just
//                        in the `urls` filter), the token is fetched per request
//                        so a disconnect takes effect on the next one.
//   * guardPane          the pane can never be navigated away from its URL; any
//                        other http(s) target opens in the system browser.
//   * panePartition     the one non-persistent per-pane partition string.
//   * vetPaneAttach      a <webview> attach is allowed only for that exact URL
//                        and that exact partition (checked, not assigned), with any
//                        renderer-supplied preload/nodeintegration stripped,
//                        Warden's own guest preload (yatfa-pane-preload.cjs) the
//                        only preload, sandbox and context isolation on.
//   * createPaneCredentialClient   main's side of the credential handoff.
//
// CREDENTIAL HANDOFF (fork IPC, same channel as the cipher):
//   main  -> child : { type:'yatfa-pane-credential-request', id }
//   child -> main  : { type:'yatfa-pane-credential-reply', id, ok:true, origin, token }
//                  | { type:'yatfa-pane-credential-reply', id, ok:false, reason }
//   reason: 'feature_off' | 'not_connected'. (The child half is
//   src/yatfaPaneCredential.js.)
//
// NEVER-LEAK RULES: nothing here logs, and no error message or reason ever
// carries a token. The token lives in memory only for the request that needs it.

const path = require('node:path');
const { classifyNavigation } = require('./external-nav.cjs');
const { PANE_REQUEST_TYPE, PANE_REPLY_TYPE } = require('./yatfa-cipher.cjs');


// The ONE preload a pane's web view may run (WARDEN-2290): Warden's own guest
// script, at a fixed absolute path. A renderer-supplied preload is never honored.
const PANE_GUEST_PRELOAD = path.join(__dirname, 'yatfa-pane-preload.cjs');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PANE_PATH_RE = /^\/warden\/agents\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/session$/i;
// A bearer is printable ASCII with no whitespace: anything else could smuggle a
// second header line, so it is treated as "no token".
const TOKEN_RE = /^[\x21-\x7e]+$/;

// The yatfa origin as a bare http(s) origin string, or null. Exactly what
// `new URL(x).origin` would print: no path, userinfo, query, hash or other scheme.
function bareOrigin(origin) {
  if (typeof origin !== 'string' || origin.length === 0) return null;
  let u;
  try {
    u = new URL(origin);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.origin === 'null' || u.origin !== origin) return null;
  return u.origin;
}

// The WebSocket form of a bare http(s) origin: `http://h:p` -> `ws://h:p`,
// `https://h` -> `wss://h` (same host and port, the matching secure/insecure
// scheme). The yatfa Session pane's live stream (Action Cable) is a WebSocket to
// the yatfa address; Chromium reports its handshake with the ws(s) scheme, so a
// hook that only knows the http(s) form never sees it (WARDEN-2300). Null for
// anything that is not a bare http(s) origin.
function wsOrigin(origin) {
  const o = bareOrigin(origin);
  if (!o) return null;
  return o.replace(/^http/, 'ws');
}

function paneUrl(origin, agentId) {
  const o = bareOrigin(origin);
  if (!o) return null;
  if (typeof agentId !== 'string' || !UUID_RE.test(agentId)) return null;
  return `${o}/warden/agents/${agentId}/session`;
}

// The ONE place a pane's partition string is produced (WARDEN-2297). No
// `persist:` prefix => in-memory, never on disk; one partition per agent so the
// bearer hook installed on it can only ever serve that pane. Null for anything
// that is not a canonical agent UUID. The renderer passes the string through
// verbatim to the web view's `partition` attribute and never builds it.
function panePartition(agentId) {
  if (typeof agentId !== 'string' || !UUID_RE.test(agentId)) return null;
  return `yatfa-pane:${agentId}`;
}

function sameHref(a, b) {
  try {
    return new URL(String(a)).href === new URL(String(b)).href;
  } catch {
    return false;
  }
}

function usableToken(token) {
  return typeof token === 'string' && TOKEN_RE.test(token) ? token : null;
}

function isThenable(v) {
  return v !== null && typeof v === 'object' && typeof v.then === 'function';
}

// Attach `Authorization: Bearer <token>` to requests to `origin`, and only those.
// Returns true when the hook was installed, false when `origin` is not a bare
// http(s) origin (nothing is installed).
function installPaneAuth(session, { origin, getToken } = {}) {
  const o = bareOrigin(origin);
  if (!o || !session || !session.webRequest || typeof session.webRequest.onBeforeSendHeaders !== 'function') {
    return false;
  }
  if (typeof getToken !== 'function') return false;

  const ws = wsOrigin(o);
  session.webRequest.onBeforeSendHeaders({ urls: [`${o}/*`, `${ws}/*`] }, (details, callback) => {
    let done = false;
    const finish = (token) => {
      if (done) return;
      done = true;
      const headers = { ...(details && details.requestHeaders ? details.requestHeaders : {}) };
      let sameOrigin = false;
      try {
        const reqOrigin = new URL(details.url).origin;
        sameOrigin = reqOrigin === o || reqOrigin === ws;
      } catch {
        sameOrigin = false;
      }
      const t = sameOrigin ? usableToken(token) : null;
      if (t) {
        for (const k of Object.keys(headers)) {
          if (k.toLowerCase() === 'authorization') delete headers[k];
        }
        headers.Authorization = `Bearer ${t}`;
      }
      callback({ requestHeaders: headers });
    };
    try {
      const got = getToken();
      if (isThenable(got)) got.then(finish, () => finish(null));
      else finish(got);
    } catch {
      finish(null);
    }
  });
  return true;
}

// Pin a pane's webContents to ONE url (contract 7.4). window.open and any
// navigation that is not exactly `paneUrl` never happen in the pane: http(s)
// targets go to the system browser, everything else is dropped.
function guardPane(webContents, { paneUrl: pinned, openExternal } = {}) {
  const external = (url) => {
    if (classifyNavigation(url, null) === 'external' && typeof openExternal === 'function') {
      try { openExternal(url); } catch { /* never the pane's problem */ }
    }
  };
  webContents.setWindowOpenHandler(({ url }) => {
    external(url);
    return { action: 'deny' };
  });
  // Electron >= 25 passes a details object as the first argument (`.url`); the
  // legacy form passes (event, url). Accept both.
  const guard = (event, legacyUrl) => {
    const url = typeof legacyUrl === 'string' ? legacyUrl : event && event.url;
    if (typeof url === 'string' && pinned && sameHref(url, pinned)) return;
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    external(url);
  };
  webContents.on('will-navigate', guard);
  webContents.on('will-redirect', guard);
}

// Vet a `will-attach-webview`. `params` is the attach's params object and
// `webPreferences` (optional) the one Electron lets the handler edit; both are
// edited in place. Returns { ok:true, agentId, partition } or { ok:false, reason }
// — on `ok:false` the caller must preventDefault the attach.
//
// The partition is CHECKED, never assigned (WARDEN-2297): a guest attaches to the
// session its `partition` attribute named when the web view was created, and
// editing `params.partition` inside will-attach-webview does not move it, so the
// bearer hook installed on that edited session never saw the pane's requests. The
// tile therefore sets the attribute (value from preparePane), and a missing,
// `persist:` or another agent's partition is refused here instead of papered over.
function vetPaneAttach(params, { expectedPaneUrl, webPreferences } = {}) {
  if (!params || typeof params !== 'object' || typeof expectedPaneUrl !== 'string') {
    return { ok: false, reason: 'bad_params' };
  }
  if (typeof params.src !== 'string' || params.src !== expectedPaneUrl) {
    return { ok: false, reason: 'wrong_src' };
  }
  let u;
  try {
    u = new URL(expectedPaneUrl);
  } catch {
    return { ok: false, reason: 'wrong_src' };
  }
  const m = PANE_PATH_RE.exec(u.pathname);
  if (!m || u.search || u.hash || u.username || u.password || paneUrl(u.origin, m[1]) !== expectedPaneUrl) {
    return { ok: false, reason: 'wrong_src' };
  }
  const partition = panePartition(m[1]);
  if (typeof params.partition !== 'string' || params.partition !== partition) {
    return { ok: false, reason: 'wrong_partition' };
  }
  delete params.preload;
  delete params.nodeintegration;
  delete params.nodeintegrationinsubframes;
  delete params.disablewebsecurity;
  delete params.allowpopups;
  if (webPreferences && typeof webPreferences === 'object') {
    delete webPreferences.preloadURL;
    // The renderer's preload is gone; the one Warden-owned guest preload (it
    // forwards the pane's messages to the host, section 8.1) takes its place, and
    // it only works sandboxed.
    webPreferences.preload = PANE_GUEST_PRELOAD;
    webPreferences.sandbox = true;
    webPreferences.nodeIntegration = false;
    webPreferences.nodeIntegrationInSubFrames = false;
    webPreferences.contextIsolation = true;
    webPreferences.webSecurity = true;
    webPreferences.allowRunningInsecureContent = false;
  }
  return { ok: true, agentId: m[1], partition };
}

// Main's side of the credential handoff. `send(msg)` posts to the server child.
// request() -> Promise<{ ok:true, origin, token } | { ok:false, reason }>; it
// never rejects and never carries a token in a reason. handleMessage(msg)
// consumes a child message and returns true when it was a pane reply.
function createPaneCredentialClient({ send, timeoutMs = 5000 } = {}) {
  const pending = new Map();
  let seq = 0;

  function request() {
    if (typeof send !== 'function') return Promise.resolve({ ok: false, reason: 'no_channel' });
    return new Promise((resolve) => {
      const id = `p${++seq}`;
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve({ ok: false, reason: 'timeout' });
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      pending.set(id, { resolve, timer });
      try {
        send({ type: PANE_REQUEST_TYPE, id });
      } catch {
        pending.delete(id);
        clearTimeout(timer);
        resolve({ ok: false, reason: 'no_channel' });
      }
    });
  }

  function handleMessage(msg) {
    if (!msg || typeof msg !== 'object' || msg.type !== PANE_REPLY_TYPE) return false;
    const p = pending.get(msg.id);
    if (!p) return true;
    pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.ok === true && bareOrigin(msg.origin) && usableToken(msg.token)) {
      p.resolve({ ok: true, origin: msg.origin, token: msg.token });
    } else {
      const reason = msg.ok === false && (msg.reason === 'feature_off' || msg.reason === 'not_connected')
        ? msg.reason
        : 'failed';
      p.resolve({ ok: false, reason });
    }
    return true;
  }

  return { request, handleMessage };
}

// The `yatfa-pane:prepare` half that lives outside Electron (WARDEN-2286). The
// renderer cannot build a pane URL itself (it does not know the yatfa origin), and
// main's synchronous will-attach-webview vet only knows the origin AFTER a
// credential reply, so the tile asks main FIRST. `request` is the credential
// client's request(). Resolves { ok:true, origin, src, partition } (main learns
// `origin`; the renderer gets only `src` and `partition`) or { ok:false, reason } with reason one of
// 'feature_off' | 'not_connected' | 'failed'. The credential reply carries a
// token; it is read here only to learn the origin and is NEVER copied into the
// result, a reason, or a log.
async function preparePane({ request, agentId } = {}) {
  if (typeof agentId !== 'string' || !UUID_RE.test(agentId) || typeof request !== 'function') {
    return { ok: false, reason: 'failed' };
  }
  let r;
  try {
    r = await request();
  } catch {
    return { ok: false, reason: 'failed' };
  }
  if (r && r.ok === true) {
    const src = paneUrl(r.origin, agentId);
    const partition = panePartition(agentId);
    return src && partition ? { ok: true, origin: r.origin, src, partition } : { ok: false, reason: 'failed' };
  }
  const reason = r && (r.reason === 'feature_off' || r.reason === 'not_connected') ? r.reason : 'failed';
  return { ok: false, reason };
}

module.exports = {
  paneUrl,
  wsOrigin,
  panePartition,
  preparePane,
  installPaneAuth,
  guardPane,
  vetPaneAttach,
  createPaneCredentialClient,
  PANE_GUEST_PRELOAD,
  PANE_REQUEST_TYPE,
  PANE_REPLY_TYPE,
};
