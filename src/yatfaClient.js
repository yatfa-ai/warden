// Yatfa connection client (WARDEN-2240) — the PROTOCOL LAYER of the Warden <->
// Yatfa connection contract v1 (knowledge article WARDEN-2237, sections 3, 4,
// 4.1-4.3 and 5): ask to connect, poll for approval, check the credential, and
// disconnect, plus a read of the agent list (WARDEN-2262). Nothing else: no
// storage, no UI, no pane (the live feed is src/yatfaFeed.js). A Warden
// that never calls into this module behaves byte-identically to before it existed.
//
// PURE and injectable, the same shape as src/telemetry-send.js: `fetchImpl`,
// `sleepImpl` and `now` are parameters, so the test suite waits zero real
// milliseconds and talks only to a 127.0.0.1 stand-in (src/yatfaStandIn.js).
//
// THE CREDENTIAL RULES live in ONE place — `request()` below — so they cannot be
// forgotten at a call site:
//   * `Authorization: Bearer` is attached ONLY to `/warden/api/session` calls
//     (check / disconnect) and `/warden/api/agents` (the agent list, WARDEN-2262).
//     Never to connect or the approval poll, which authenticate with the
//     single-use device secret in the body instead.
//   * Every request goes to the NORMALIZED ORIGIN, rebuilt from scratch from the
//     caller's input — a path, userinfo or foreign host cannot ride along.
//   * Every request is `redirect: 'manual'`; any 3xx is reported as
//     `refused_redirect` and never followed (the one exception is a 304 answering
//     a conditional `If-None-Match` request, which is not a redirect), so a hostile or misconfigured server
//     cannot bounce the bearer to another host (contract section 4).
//   * Results, thrown errors and `log` calls never contain the token, the device
//     secret or the Authorization header. (The ONE place the credential appears in
//     a result is `approved.token` — handing it to the caller is the whole point
//     of the poll.) Transport errors are reduced to a reason word, never the
//     underlying error message.

import { REQUEST_TIMEOUT_MS, realSleep, noopLog } from './retry.js';

export const CONNECT_PATH = '/warden/api/connect';
export const POLL_PATH = '/warden/api/connect/token';
export const SESSION_PATH = '/warden/api/session';
export const AGENTS_PATH = '/warden/api/agents';

// The only paths that ever receive the bearer credential.
const BEARER_PATHS = new Set([SESSION_PATH, AGENTS_PATH]);

// The contract's `interval` is "the minimum seconds between polls". A server that
// sends 0 / a negative / garbage must not turn the poll loop into a hot loop, so
// the loop never waits less than this.
export const MIN_POLL_INTERVAL_SECONDS = 1;
const DEFAULT_POLL_INTERVAL_SECONDS = 3;
const DEFAULT_EXPIRES_IN_SECONDS = 600;

// Contract 3.1: the computer name is "up to 100 characters".
export const COMPUTER_NAME_MAX = 100;

// A server-supplied message is shown to a person; bound it.
const SERVER_MESSAGE_MAX = 300;

const GENERIC_ACCESS_ENDED =
  "Yatfa isn't letting this account use Warden right now.";

// Plain sentences for the contract's access_ended reasons (section 5).
const ACCESS_ENDED_MESSAGES = {
  account_inactive: 'Your Yatfa account is no longer active, so Warden cannot use it right now.',
  email_unconfirmed: 'Confirm your email address in Yatfa, then try again.',
  two_step_required:
    'Your organization requires two-step sign-in. Set it up in Yatfa, then try again.',
};

// ---------------------------------------------------------------------------
// normalizeBaseUrl
// ---------------------------------------------------------------------------

function isLoopbackHost(hostname) {
  return hostname === 'localhost' || hostname === '[::1]' || /^127(\.\d{1,3}){3}$/.test(hostname);
}

// Turn what a person typed into the one origin every request is pinned to.
// Accepts a bare host (`yatfa.com`, `yatfa.com:8443`) or `https://host[:port]`;
// a trailing slash is dropped. Refuses userinfo, any path / query / fragment,
// and plain http except to a loopback host (so local development works but a
// credential is never sent in the clear across a network).
//   -> { ok: true, origin } | { ok: false, message }
export function normalizeBaseUrl(input) {
  if (typeof input !== 'string') return { ok: false, message: 'Enter the address of your Yatfa installation.' };
  const raw = input.trim();
  if (raw === '') return { ok: false, message: 'Enter the address of your Yatfa installation.' };
  if (/\s/.test(raw)) return { ok: false, message: 'That address contains spaces.' };

  const withScheme = raw.includes('://') ? raw : `https://${raw}`;
  let url;
  try {
    url = new URL(withScheme);
  } catch {
    return { ok: false, message: "That doesn't look like a valid address." };
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { ok: false, message: 'The address must start with https://.' };
  }
  if (url.username !== '' || url.password !== '') {
    return { ok: false, message: 'The address must not contain a username or password.' };
  }
  // `new URL('https://h/#')` and `('https://h?')` leave search/hash empty, so look
  // at the raw text as well.
  if (url.search !== '' || url.hash !== '' || /[?#]/.test(raw)) {
    return { ok: false, message: 'Use just the address of the installation, with no query or fragment.' };
  }
  if (url.pathname !== '/' && url.pathname !== '') {
    return { ok: false, message: 'Use just the address of the installation (for example https://yatfa.com), with no path.' };
  }
  if (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) {
    return { ok: false, message: 'The address must use https:// (plain http is only allowed for this computer).' };
  }
  return { ok: true, origin: url.origin };
}

// ---------------------------------------------------------------------------
// The one request helper
// ---------------------------------------------------------------------------

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function capMessage(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed.slice(0, SERVER_MESSAGE_MAX);
}

// `opts.headers` adds request headers (e.g. If-None-Match); it can never add the
// credential — only `opts.token` on a BEARER_PATHS path does.
// -> { kind: 'invalid_origin', message }
//  | { kind: 'cancelled' }
//  | { kind: 'redirect', status }
//  | { kind: 'network', timedOut }
//  | { kind: 'response', status, json }   (json is a plain object or null)
async function request(origin, method, path, opts) {
  const { body, token, signal, fetchImpl, timeoutMs, log, headers: extraHeaders } = opts;

  const norm = normalizeBaseUrl(origin);
  if (!norm.ok) return { kind: 'invalid_origin', message: norm.message };
  if (signal?.aborted) return { kind: 'cancelled' };

  const headers = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (extraHeaders) Object.assign(headers, extraHeaders);
  // The credential rule. Only the session and agents endpoints ever get the bearer.
  if (token && BEARER_PATHS.has(path)) headers.authorization = `Bearer ${token}`;
  const conditional = headers['if-none-match'] !== undefined;

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  let res;
  try {
    res = await fetchImpl(`${norm.origin}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
      signal: combined,
    });
  } catch (err) {
    if (signal?.aborted) return { kind: 'cancelled' };
    const timedOut = timeoutSignal.aborted || err?.name === 'TimeoutError';
    log({ event: 'yatfa_request_failed', method, path, reason: timedOut ? 'timeout' : 'transport' });
    return { kind: 'network', timedOut };
  }

  const status = res.status;
  // Node returns the real 3xx under redirect:'manual'; a browser-style fetch
  // returns an opaque redirect (status 0). Either way: never follow.
  // A 304 answering our own `If-None-Match` is "unchanged", not a redirect.
  if (status === 304 && conditional) {
    try { await res.body?.cancel(); } catch { /* best-effort */ }
    log({ event: 'yatfa_request', method, path, status });
    return { kind: 'response', status, json: null };
  }
  if ((status >= 300 && status < 400) || res.type === 'opaqueredirect') {
    try { await res.body?.cancel(); } catch { /* best-effort */ }
    log({ event: 'yatfa_request_refused_redirect', method, path, status });
    return { kind: 'redirect', status };
  }

  let json = null;
  try {
    const text = await res.text();
    json = text ? plainObject(JSON.parse(text)) : null;
  } catch {
    json = null; // non-JSON / truncated / timed out mid-body: the status still stands
  }
  log({ event: 'yatfa_request', method, path, status });
  return { kind: 'response', status, json };
}

function withDefaults(opts = {}) {
  return {
    signal: opts.signal,
    fetchImpl: opts.fetchImpl ?? ((...args) => globalThis.fetch(...args)),
    timeoutMs: opts.timeoutMs ?? REQUEST_TIMEOUT_MS,
    log: typeof opts.log === 'function' ? opts.log : noopLog,
  };
}

// The outcomes every endpoint shares, mapped once. Returns null when the
// transport round-trip produced a normal response the caller must interpret.
function transportOutcome(r) {
  switch (r.kind) {
    case 'invalid_origin':
      return { status: 'invalid_origin', message: r.message };
    case 'cancelled':
      return { status: 'cancelled' };
    case 'redirect':
      return {
        status: 'refused_redirect',
        message: 'Yatfa answered with a redirect, which Warden does not follow. Check the address.',
      };
    case 'network':
      return {
        status: 'network',
        timedOut: r.timedOut,
        message: r.timedOut
          ? 'Yatfa took too long to answer.'
          : 'Could not reach Yatfa. Check the address and your connection.',
      };
    default:
      return null;
  }
}

function accessEndedMessage(reason, serverMessage) {
  return ACCESS_ENDED_MESSAGES[reason] ?? capMessage(serverMessage) ?? GENERIC_ACCESS_ENDED;
}

function accessEnded(json) {
  const reason = typeof json?.reason === 'string' ? json.reason : null;
  return { reason, message: accessEndedMessage(reason, json?.message) };
}

function unexpected(status) {
  return { status: 'unexpected', httpStatus: status, message: 'Yatfa answered in a way Warden did not expect.' };
}

// ---------------------------------------------------------------------------
// 3.1 startConnect
// ---------------------------------------------------------------------------

// -> { status: 'started', deviceSecret, userCode, approvalUrl, expiresIn, interval }
//  | { status: 'invalid_request' | 'too_many_requests', message }
//  | network / refused_redirect / invalid_origin / unexpected
export async function startConnect(origin, computerName, opts) {
  const o = withDefaults(opts);
  const name = [...String(computerName ?? '').trim()].slice(0, COMPUTER_NAME_MAX).join('');
  const r = await request(origin, 'POST', CONNECT_PATH, { ...o, body: { name } });
  const t = transportOutcome(r);
  if (t) return t;

  const { status, json } = r;
  if (status === 201) {
    const ok =
      typeof json?.device_secret === 'string' && json.device_secret !== '' &&
      typeof json?.user_code === 'string' && json.user_code !== '' &&
      typeof json?.approval_url === 'string';
    if (!ok) return unexpected(status);
    // The approval URL is opened in the person's browser — only ever a web URL.
    let approval;
    try { approval = new URL(json.approval_url); } catch { return unexpected(status); }
    if (approval.protocol !== 'https:' && approval.protocol !== 'http:') return unexpected(status);
    const expiresIn = Number(json.expires_in);
    const interval = Number(json.interval);
    return {
      status: 'started',
      deviceSecret: json.device_secret,
      userCode: json.user_code,
      approvalUrl: approval.href,
      expiresIn: Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : DEFAULT_EXPIRES_IN_SECONDS,
      interval: Number.isFinite(interval) && interval > 0 ? interval : DEFAULT_POLL_INTERVAL_SECONDS,
    };
  }
  if (status === 400) {
    return { status: 'invalid_request', message: capMessage(json?.message) ?? 'Yatfa did not accept the request.' };
  }
  if (status === 429) {
    return {
      status: 'too_many_requests',
      message: capMessage(json?.message) ?? 'Too many connection requests are waiting. Try again in a few minutes.',
    };
  }
  return unexpected(status);
}

// ---------------------------------------------------------------------------
// 3.3 awaitApproval
// ---------------------------------------------------------------------------

function clampInterval(seconds) {
  const n = Number(seconds);
  return Number.isFinite(n) ? Math.max(MIN_POLL_INTERVAL_SECONDS, n) : DEFAULT_POLL_INTERVAL_SECONDS;
}

// Resolves true when the signal aborted first, false when the sleep finished.
function sleepOrAbort(sleepImpl, ms, signal) {
  if (!signal) return sleepImpl(ms).then(() => false);
  if (signal.aborted) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onAbort = () => resolve(true);
    signal.addEventListener('abort', onAbort, { once: true });
    sleepImpl(ms).then(
      () => { signal.removeEventListener('abort', onAbort); resolve(false); },
      () => { signal.removeEventListener('abort', onAbort); resolve(false); },
    );
  });
}

// Poll until the request is decided. ANY non-202 answer ends the loop and is
// never followed by another poll (an approval is single use, contract 3.3).
// -> { status: 'approved', token, connectionId, name }
//  | { status: 'declined' | 'expired' | 'already_used' | 'invalid' | 'cancelled' }
//  | { status: 'access_ended', reason, message }
//  | network / refused_redirect / invalid_origin / unexpected
export async function awaitApproval(origin, deviceSecret, opts = {}) {
  const o = withDefaults(opts);
  const sleepImpl = opts.sleepImpl ?? realSleep;
  const now = opts.now ?? Date.now;
  const expiresIn = Number(opts.expiresIn);
  const deadline = now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : DEFAULT_EXPIRES_IN_SECONDS) * 1000;
  let waitSeconds = clampInterval(opts.interval ?? DEFAULT_POLL_INTERVAL_SECONDS);

  for (;;) {
    if (o.signal?.aborted) return { status: 'cancelled' };
    // The local deadline: the server also answers 410 expired, but a Warden that
    // lost its place (suspended laptop) should not poll a dead request.
    if (now() >= deadline) return { status: 'expired' };

    const r = await request(origin, 'POST', POLL_PATH, { ...o, body: { device_secret: deviceSecret } });
    const t = transportOutcome(r);
    if (t) return t;

    const { status, json } = r;
    if (status === 202) {
      // The server may tune the cadence; never go below the minimum.
      if (json && json.interval !== undefined) waitSeconds = clampInterval(json.interval);
      const aborted = await sleepOrAbort(sleepImpl, waitSeconds * 1000, o.signal);
      if (aborted) return { status: 'cancelled' };
      continue;
    }
    if (status === 200) {
      if (typeof json?.access_token !== 'string' || json.access_token === '') return unexpected(status);
      return {
        status: 'approved',
        token: json.access_token,
        connectionId: typeof json.connection_id === 'string' ? json.connection_id : null,
        name: typeof json.name === 'string' ? json.name : null,
      };
    }
    if (status === 403) {
      if (json?.error === 'declined') return { status: 'declined' };
      if (json?.error === 'access_ended') return { status: 'access_ended', ...accessEnded(json) };
      return unexpected(status);
    }
    if (status === 410) {
      if (json?.error === 'expired') return { status: 'expired' };
      if (json?.error === 'already_claimed') return { status: 'already_used' };
      return unexpected(status);
    }
    if (status === 404) return { status: 'invalid' };
    return unexpected(status);
  }
}

// ---------------------------------------------------------------------------
// 4.2 checkSession
// ---------------------------------------------------------------------------

// -> { status: 'connected', connection: { id, name, connectedAt }, user: { name } }
//  | { status: 'forget', reason }                  (401 invalid_token / disconnected)
//  | { status: 'access_ended', reason, message, keepCredential: true }
//  | { status: 'unreachable' }                      (never 'forget')
//  | refused_redirect / invalid_origin / cancelled / unexpected
export async function checkSession(origin, token, opts) {
  const o = withDefaults(opts);
  const r = await request(origin, 'GET', SESSION_PATH, { ...o, token });
  if (r.kind === 'network') return { status: 'unreachable', timedOut: r.timedOut };
  const t = transportOutcome(r);
  if (t) return t;

  const { status, json } = r;
  if (status === 200) {
    const connection = plainObject(json?.connection);
    const user = plainObject(json?.user);
    if (!connection || !user) return unexpected(status);
    return {
      status: 'connected',
      connection: {
        id: connection.id ?? null,
        name: typeof connection.name === 'string' ? connection.name : null,
        connectedAt: typeof connection.connected_at === 'string' ? connection.connected_at : null,
      },
      user: { name: typeof user.name === 'string' ? user.name : null },
    };
  }
  if (status === 401 && (json?.error === 'invalid_token' || json?.error === 'disconnected')) {
    return { status: 'forget', reason: json.error };
  }
  if (status === 403 && json?.error === 'access_ended') {
    return { status: 'access_ended', ...accessEnded(json), keepCredential: true };
  }
  // A server error says nothing about the credential — never forget on it.
  if (status >= 500) return { status: 'unreachable', httpStatus: status };
  return unexpected(status);
}

// ---------------------------------------------------------------------------
// 4.3 disconnect
// ---------------------------------------------------------------------------

// -> { status: 'disconnected' }   (204, or 401 — already gone is still gone)
//  | { status: 'unreachable' }
//  | access_ended / refused_redirect / invalid_origin / cancelled / unexpected
export async function disconnect(origin, token, opts) {
  const o = withDefaults(opts);
  const r = await request(origin, 'DELETE', SESSION_PATH, { ...o, token });
  if (r.kind === 'network') return { status: 'unreachable', timedOut: r.timedOut };
  const t = transportOutcome(r);
  if (t) return t;

  const { status, json } = r;
  if (status === 204 || status === 401) return { status: 'disconnected' };
  if (status === 403 && json?.error === 'access_ended') {
    return { status: 'access_ended', ...accessEnded(json), keepCredential: true };
  }
  if (status >= 500) return { status: 'unreachable', httpStatus: status };
  return unexpected(status);
}


// ---------------------------------------------------------------------------
// 6.1 fetchAgents
// ---------------------------------------------------------------------------

const LIVENESS = new Set(['alive', 'gone', 'unknown']);

function str(value) {
  return typeof value === 'string' ? value : null;
}

// One agent, defensively. Returns null (drop) when it lacks a string id / name.
// Unknown `role` strings are kept as-is; `unknown` liveness is NOT `gone`.
export function normalizeAgent(raw) {
  const a = plainObject(raw);
  if (!a || typeof a.id !== 'string' || a.id === '' || typeof a.name !== 'string' || a.name === '') return null;
  const hostRaw = plainObject(a.host);
  const liveness = LIVENESS.has(a.liveness) ? a.liveness : 'unknown';
  return {
    id: a.id,
    name: a.name,
    container_name: str(a.container_name),
    role: str(a.role),
    project_id: str(a.project_id),
    project_name: str(a.project_name),
    host: hostRaw ? { id: str(hostRaw.id), name: str(hostRaw.name) } : null,
    running: liveness === 'alive',
    liveness,
    waiting_for_person: a.waiting_for_person === true,
  };
}

export function normalizeProject(raw) {
  const p = plainObject(raw);
  if (!p || typeof p.id !== 'string' || p.id === '') return null;
  const agents = Array.isArray(p.agents) ? p.agents.map(normalizeAgent).filter(Boolean) : [];
  return { id: p.id, name: str(p.name) ?? '', prefix: str(p.prefix), agents };
}

// The agent-list body shared by the REST read (6.1) and the live feed's `agents`
// frame (6.2): `{ version, projects }`, or null when it is not that shape. Unknown
// fields are dropped; a project or agent without an id is dropped, not fatal.
export function normalizeAgentsBody(json) {
  if (!json || typeof json.version !== 'string' || json.version === '' || !Array.isArray(json.projects)) {
    return null;
  }
  return { version: json.version, projects: json.projects.map(normalizeProject).filter(Boolean) };
}

// Read the person's agent list (contract 6.1). `opts.etag` is the `version` of the
// copy the caller already holds; it is sent as `If-None-Match: "<version>"`.
// -> { status: 'agents', version, projects: [{ id, name, prefix, agents: [...] }] }
//  | { status: 'not_modified' }                    (304 to a conditional request)
//  | { status: 'forget', reason }                  (401 invalid_token / disconnected)
//  | { status: 'access_ended', reason, message, keepCredential: true }
//  | { status: 'unreachable' }                      (network / 5xx, never 'forget')
//  | refused_redirect / invalid_origin / cancelled / unexpected
export async function fetchAgents(origin, token, opts = {}) {
  const o = withDefaults(opts);
  const etag = typeof opts.etag === 'string' && opts.etag !== '' ? opts.etag : null;
  const headers = etag ? { 'if-none-match': `"${etag.replace(/"/g, '')}"` } : undefined;
  const r = await request(origin, 'GET', AGENTS_PATH, { ...o, token, headers });
  if (r.kind === 'network') return { status: 'unreachable', timedOut: r.timedOut };
  const t = transportOutcome(r);
  if (t) return t;

  const { status, json } = r;
  if (status === 304 && etag) return { status: 'not_modified' };
  if (status === 200) {
    const body = normalizeAgentsBody(json);
    if (!body) return unexpected(status);
    return { status: 'agents', ...body };
  }
  if (status === 401 && (json?.error === 'invalid_token' || json?.error === 'disconnected')) {
    return { status: 'forget', reason: json.error };
  }
  if (status === 403 && json?.error === 'access_ended') {
    return { status: 'access_ended', ...accessEnded(json), keepCredential: true };
  }
  if (status >= 500) return { status: 'unreachable', httpStatus: status };
  return unexpected(status);
}
