// Yatfa live agents feed (WARDEN-2266) — the LIVE half of contract 6.2 (knowledge
// article WARDEN-2237): follow the person's agent list over Yatfa's Action Cable
// endpoint instead of polling. WARDEN-2262's `fetchAgents` is the one-shot read;
// this module is the push. Nothing else: no route, no UI, no sidebar. A Warden that
// never calls `openAgentsFeed` behaves byte-identically to before it existed.
//
// PURE and injectable like src/yatfaClient.js: `WebSocketImpl` and `checkSessionImpl`
// are parameters, and the back-off and silence clocks are options, so the suite
// talks only to the 127.0.0.1 stand-in (src/yatfaStandIn.js).
//
// THE CREDENTIAL RULES (the same as yatfaClient.js, restated for a socket):
//   * `Authorization: Bearer <token>` rides the WebSocket HANDSHAKE headers only —
//     never the URL, never a log event, never a thrown or reported message.
//   * The URL is rebuilt from `normalizeBaseUrl(origin)`: a path, userinfo or foreign
//     host cannot ride along.
//   * Redirects are never followed (`followRedirects: false`): a 3xx handshake is
//     reported as `refused_redirect` and the feed stops, so a hostile or
//     misconfigured server cannot bounce the bearer to another host.
//
// REFUSAL (contract 6.2): a `disconnect` frame with `reason: 'unauthorized'`, an
// `access_ended` message, a refused handshake (401/403) or a rejected subscription
// all mean "ask 4.2 why". The feed stops reconnecting, calls `checkSession`, and
// reports exactly ONE terminal `onEnded`:
//   forget       -> the credential is gone (401 invalid_token / disconnected)
//   access_ended -> the account may not use Warden right now (credential kept)
// If the check says `unreachable` (or anything inconclusive) the refusal is treated
// as a transient drop and the feed keeps retrying with back-off.

import { WebSocket as WsWebSocket } from 'ws';
import { normalizeBaseUrl, normalizeAgentsBody, checkSession } from './yatfaClient.js';
import { noopLog } from './retry.js';

export const CABLE_PATH = '/cable';
export const CABLE_SUBPROTOCOL = 'actioncable-v1-json';
export const AGENTS_CHANNEL = 'WardenAgentsChannel';

// The server pings every 3 s; a socket silent for longer than this is dead.
export const DEFAULT_SILENCE_MS = 10_000;
// An agent list is small; this only stops a hostile server from sending a huge frame.
export const MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;
const HANDSHAKE_TIMEOUT_MS = 15_000;

export const DEFAULT_BACKOFF = Object.freeze({ initialMs: 1000, maxMs: 30_000, factor: 2, jitter: 0.5 });

const SERVER_MESSAGE_MAX = 300;
const IDENTIFIER = JSON.stringify({ channel: AGENTS_CHANNEL });

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function cap(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim().slice(0, SERVER_MESSAGE_MAX) : null;
}

function cableUrl(origin) {
  const norm = normalizeBaseUrl(origin);
  if (!norm.ok) return { ok: false, message: norm.message };
  const url = new URL(norm.origin);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = CABLE_PATH;
  return { ok: true, url: url.href };
}

// -> { close(), snapshot() }
//   onAgents({ version, projects })              every normalised `agents` frame
//   onEnded({ status, reason, message })         ONCE; no reconnect follows
//   onState('connecting'|'live'|'reconnecting'|'ended')
export function openAgentsFeed(origin, token, opts = {}) {
  const {
    onAgents, onEnded, onState,
    WebSocketImpl = WsWebSocket,
    checkSessionImpl = checkSession,
    silenceMs = DEFAULT_SILENCE_MS,
  } = opts;
  const log = typeof opts.log === 'function' ? opts.log : noopLog;
  const backoff = { ...DEFAULT_BACKOFF, ...(opts.backoff ?? {}) };
  const random = typeof opts.random === 'function' ? opts.random : Math.random;

  let closed = false;
  let ended = false;        // the one terminal onEnded was reported
  let refusing = false;     // a refusal is being resolved; no reconnect meanwhile
  let ws = null;            // the current socket
  let live = false;
  let attempt = 0;          // consecutive failed connections, drives the back-off
  let started = false;      // false until the first socket was created
  let retryTimer = null;
  let silenceTimer = null;

  // Consumer callbacks must never be able to break the feed.
  function emit(fn, ...args) {
    if (typeof fn !== 'function') return;
    try { fn(...args); } catch { log({ event: 'yatfa_feed_callback_threw' }); }
  }

  function setState(state) { emit(onState, state); }

  function clearTimers() {
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    if (silenceTimer) { clearTimeout(silenceTimer); silenceTimer = null; }
  }

  function dropSocket() {
    const s = ws;
    ws = null;
    live = false;
    if (!s) return;
    try { s.terminate(); } catch { /* best-effort */ }
  }

  function finish(result) {
    if (ended || closed) return;
    ended = true;
    clearTimers();
    dropSocket();
    log({ event: 'yatfa_feed_ended', status: result.status, reason: result.reason ?? null });
    setState('ended');
    emit(onEnded, result);
  }

  function armSilence(socket) {
    if (silenceTimer) clearTimeout(silenceTimer);
    silenceTimer = setTimeout(() => {
      if (socket !== ws) return;
      log({ event: 'yatfa_feed_silent' });
      lose(socket);
    }, silenceMs);
    silenceTimer.unref?.();
  }

  // The socket is gone or must go: reconnect unless we are done.
  function lose(socket) {
    if (socket !== ws) return;
    dropSocket();
    if (silenceTimer) { clearTimeout(silenceTimer); silenceTimer = null; }
    scheduleReconnect();
  }

  function scheduleReconnect() {
    if (closed || ended || refusing || retryTimer) return;
    const base = Math.min(backoff.maxMs, backoff.initialMs * backoff.factor ** attempt);
    const delay = Math.max(0, Math.round(base * (1 - backoff.jitter * random())));
    attempt += 1;
    setState('reconnecting');
    log({ event: 'yatfa_feed_reconnect', attempt, delayMs: delay });
    retryTimer = setTimeout(() => {
      retryTimer = null;
      connect();
    }, delay);
    retryTimer.unref?.();
  }

  // The server says the credential is no longer good. Ask 4.2 why.
  async function refuse(socket, cause) {
    if (closed || ended || refusing) return;
    if (socket && socket !== ws) return;
    refusing = true;
    clearTimers();
    dropSocket();
    log({ event: 'yatfa_feed_refused', cause });

    let result;
    try {
      result = await checkSessionImpl(origin, token, {});
    } catch {
      result = { status: 'unreachable' };
    }
    refusing = false;
    if (closed || ended) return;

    if (result?.status === 'forget') {
      return finish({ status: 'forget', reason: result.reason ?? null, message: 'Yatfa no longer accepts this connection.' });
    }
    if (result?.status === 'access_ended') {
      return finish({ status: 'access_ended', reason: result.reason ?? null, message: result.message ?? null });
    }
    if (result?.status === 'refused_redirect') {
      return finish({ status: 'refused_redirect', reason: 'refused_redirect', message: result.message ?? null });
    }
    // unreachable / connected / unexpected: the check did not settle it. Keep trying.
    log({ event: 'yatfa_feed_refusal_inconclusive', check: result?.status ?? null });
    scheduleReconnect();
  }

  function send(socket, payload) {
    try { socket.send(JSON.stringify(payload)); return true; } catch { return false; }
  }

  function onFrame(socket, text) {
    let frame;
    try { frame = plainObject(JSON.parse(text)); } catch { frame = null; }
    if (!frame) { log({ event: 'yatfa_feed_frame_dropped' }); return; }

    switch (frame.type) {
      case 'welcome':
        send(socket, { command: 'subscribe', identifier: IDENTIFIER });
        return;
      case 'ping':
        return;
      case 'confirm_subscription':
        live = true;
        attempt = 0;
        setState('live');
        return;
      case 'reject_subscription':
        refuse(socket, 'subscription_rejected');
        return;
      case 'disconnect':
        if (frame.reason === 'unauthorized') refuse(socket, 'unauthorized');
        else lose(socket);
        return;
      default:
        break;
    }

    const message = plainObject(frame.message);
    if (!message) return; // an unknown frame kind: ignored
    if (message.type === 'agents') {
      const body = normalizeAgentsBody(message);
      if (!body) { log({ event: 'yatfa_feed_frame_dropped' }); return; }
      emit(onAgents, body);
    } else if (message.type === 'access_ended') {
      refuse(socket, 'access_ended');
    }
    // any other message type is ignored
  }

  function connect() {
    if (closed || ended || refusing) return;
    const target = cableUrl(origin);
    if (!target.ok) return finish({ status: 'invalid_origin', reason: 'invalid_origin', message: target.message });

    setState(started ? 'reconnecting' : 'connecting');
    started = true;

    let socket;
    try {
      socket = new WebSocketImpl(target.url, [CABLE_SUBPROTOCOL], {
        headers: { Authorization: `Bearer ${token}` },
        followRedirects: false,
        maxPayload: MAX_PAYLOAD_BYTES,
        handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
        perMessageDeflate: false,
      });
    } catch {
      log({ event: 'yatfa_feed_connect_failed', reason: 'construct' });
      ws = null;
      scheduleReconnect();
      return;
    }
    ws = socket;
    live = false;

    socket.on('unexpected-response', (_req, res) => {
      if (socket !== ws) return;
      const status = res?.statusCode ?? 0;
      try { res.resume(); } catch { /* best-effort */ }
      log({ event: 'yatfa_feed_handshake_refused', status });
      if (status >= 300 && status < 400) {
        return finish({
          status: 'refused_redirect',
          reason: 'refused_redirect',
          message: 'Yatfa answered with a redirect, which Warden does not follow. Check the address.',
        });
      }
      if (status === 401 || status === 403) return void refuse(socket, `handshake_${status}`);
      lose(socket);
    });
    socket.on('open', () => {
      if (socket !== ws) return;
      armSilence(socket);
    });
    socket.on('message', (data) => {
      if (socket !== ws) return;
      armSilence(socket); // any frame, a ping included, proves the socket is alive
      onFrame(socket, typeof data === 'string' ? data : Buffer.from(data).toString('utf8'));
    });
    socket.on('error', (err) => {
      // Reduced to a code word: an error message could echo request details.
      if (socket === ws) log({ event: 'yatfa_feed_socket_error', code: typeof err?.code === 'string' ? err.code : 'error' });
    });
    socket.on('close', () => {
      if (socket !== ws) return;
      log({ event: 'yatfa_feed_closed' });
      lose(socket);
    });
  }

  // Started on a microtask so every callback fires after the caller holds the handle.
  queueMicrotask(() => {
    if (typeof token !== 'string' || token === '') {
      finish({ status: 'forget', reason: 'missing_token', message: 'There is no credential to connect with.' });
    } else {
      connect();
    }
  });

  return {
    // Idempotent. Stops timers and the socket; no callback fires for a close()d feed
    // except the single 'ended' state.
    close() {
      if (closed) return;
      closed = true;
      clearTimers();
      dropSocket();
      if (!ended) { ended = true; setState('ended'); }
    },
    // Ask the server for a fresh copy now. -> true when the request was sent.
    snapshot() {
      if (closed || ended || !live || !ws || ws.readyState !== 1) return false;
      return send(ws, { command: 'message', identifier: IDENTIFIER, data: JSON.stringify({ action: 'snapshot' }) });
    },
  };
}
