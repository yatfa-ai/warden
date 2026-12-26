// Yatfa connection manager (WARDEN-2248) — joins the protocol client
// (src/yatfaClient.js) and the credential store (src/yatfaCredentialStore.js)
// into one object that can run the whole connection end to end: begin ->
// (person approves in the browser) -> saved, check, cancel, disconnect. Contract
// WARDEN-2237. Nothing in the app calls it yet: no routes, no UI, no switch.
//
// One in-memory state per manager; the STORE is the truth about whether a
// credential exists, memory only remembers an attempt in flight and the last
// outcome, so a restarted Warden reports `connected` from the store alone.
//
// DECISIONS worth knowing:
//   * `begin()` while a credential is stored is refused with `already_connected`
//     (disconnect first) — it never silently replaces a working credential.
//   * `begin()` while an attempt is pending aborts that attempt (its poll loop
//     stops, nothing is saved from it) and starts the new one.
//   * `status()`, `check()`, `disconnect()` and `credential()` are async because
//     the store is.
//   * A poll that ends in declined / expired / already used / invalid / access
//     ended leaves state `disconnected` with a plain `lastOutcome`; transport
//     problems and a failed save leave `failed`. Never polls again after a
//     non-202 answer (the client guarantees it, approval is single use).
//
// CREDENTIAL RULES: the token appears only in what `credential()` returns and
// what `store.save` receives. `status()`, `lastOutcome`, `log` calls and every
// returned error carry neither the token nor the device secret; storage
// failures are reduced to a fixed sentence, never the underlying error text.

import os from 'node:os';

import * as realClient from './yatfaClient.js';
import { openAgentsFeed } from './yatfaFeed.js';
import { noopLog } from './retry.js';

const MSG = {
  declined: 'The connection request was declined in yatfa.',
  expired: 'The connection request expired — start again.',
  alreadyUsed: 'That connection request was already used — start again.',
  invalid: "yatfa didn't recognize that connection request — start again.",
  disconnected: 'This computer was disconnected from yatfa — connect again.',
  saveFailed: 'Warden could not save the connection on this computer, so it is not connected. Try again.',
  alreadyConnected: 'This computer is already connected to yatfa. Disconnect first to connect again.',
  removeRemotely: "Disconnected here. Also remove this computer in yatfa's Integrations tab.",
  disconnectedHere: 'Disconnected from yatfa.',
  unreadable: 'The saved yatfa connection could not be read. Disconnect and connect again.',
  noCredential: 'This computer is not connected to yatfa.',
  agentsUnreachable: 'Could not reach yatfa right now. Showing the last agent list.',
  superseded: 'A newer connection attempt replaced this one.',
  replaced: 'The yatfa connection changed — start following agents again.',
};

function defaultComputerName(max) {
  return [...String(os.hostname() ?? '').trim()].slice(0, max).join('');
}

function outcome(kind, message, extra = {}) {
  return { kind, message, ...extra };
}

export function createYatfaConnection({
  store,
  client = realClient,
  computerName,
  log = noopLog,
  now = () => Date.now(),
  clientOptions = {},
  feedOptions = {},
} = {}) {
  if (!store || typeof store.load !== 'function') {
    throw new TypeError('createYatfaConnection: `store` is required');
  }
  const emit = typeof log === 'function' ? log : noopLog;
  const name = computerName ?? defaultComputerName(client.COMPUTER_NAME_MAX ?? realClient.COMPUTER_NAME_MAX);

  // Options handed to every client call. `now` is shared so a fake clock moves
  // the poll deadline too.
  const copts = (extra = {}) => ({ now, log: emit, ...clientOptions, ...extra });

  const mem = {
    state: 'disconnected', // disconnected | awaiting_approval | connected | access_ended | failed
    pending: null, // { origin, userCode, approvalUrl, expiresAt }
    lastOutcome: null,
  };
  let seq = 0; // bumped by every begin/cancel/disconnect; stale attempts drop their result
  let controller = null;
  let background = Promise.resolve();
  let saving = null; // promise while an approved token is being written
  // The last good agent list { origin, version, projects } — memory only, never
  // persisted. `cacheGen` is bumped whenever it is dropped so a read that was in
  // flight across a disconnect cannot write a stale list back.
  let agentsCache = null;
  let cacheGen = 0;

  function dropAgentsCache() {
    agentsCache = null;
    cacheGen += 1;
  }

  function abortPending() {
    seq += 1;
    if (controller) controller.abort();
    controller = null;
  }

  async function safeDescribe() {
    try {
      return await store.describe();
    } catch {
      return { connected: false, storage: 'none', origin: null, name: null };
    }
  }

  // ---------------------------------------------------------------------
  // follow (WARDEN-2270) — the live agent list, pushed
  // ---------------------------------------------------------------------
  // Reference-counted: the first listener opens ONE Action Cable feed
  // (src/yatfaFeed.js) with the stored credential, the last unsubscribe closes
  // it. The token goes to the feed and nowhere else — listeners only ever see
  //   { type:'agents', version, projects }      (also written to agentsCache)
  //   { type:'state', state:'connecting'|'live'|'reconnecting' }
  //   { type:'ended', state, message }          once per listener, then silence
  const listeners = new Set(); // entries { fn, done }
  let feedHandle = null;
  let feedGen = 0; // bumped whenever a feed is torn down, so late callbacks drop
  let feedState = null;
  let feedSettling = Promise.resolve(); // a terminal store.clear() in flight

  function deliver(entry, event) {
    if (entry.done) return;
    if (event.type === 'ended') entry.done = true;
    try { entry.fn(event); } catch { emit({ event: 'yatfa_follow_listener_threw' }); }
  }

  function broadcast(event) {
    for (const entry of [...listeners]) deliver(entry, event);
  }

  function setFeedState(state) {
    if (state === feedState) return;
    feedState = state;
    broadcast({ type: 'state', state });
  }

  // Tear the feed down and take every listener out; returns them so the caller
  // can tell them why, once its own bookkeeping (a store clear) is finished.
  function releaseFollows() {
    feedGen += 1;
    const taken = [...listeners];
    listeners.clear();
    feedState = null;
    const h = feedHandle;
    feedHandle = null;
    if (h) { try { h.close(); } catch { /* best-effort */ } }
    return taken;
  }

  function endFollows(state, message) {
    for (const entry of releaseFollows()) deliver(entry, { type: 'ended', state, message });
  }

  async function startFeed() {
    const gen = (feedGen += 1);
    feedState = 'connecting';
    await feedSettling.catch(() => {});
    let l;
    try { l = await store.load(); } catch { l = { ok: false, reason: 'unreadable' }; }
    if (gen !== feedGen) return; // the last listener left, or the follow was ended
    if (!l.ok) {
      if (l.reason === 'unreadable') endFollows('unreadable', MSG.unreadable);
      else endFollows('disconnected', MSG.noCredential);
      return;
    }
    if (agentsCache && agentsCache.origin !== l.origin) dropAgentsCache();
    const cacheAtOpen = cacheGen;

    feedHandle = openAgentsFeed(l.origin, l.token, {
      log: emit,
      ...feedOptions,
      onAgents: (body) => {
        if (gen !== feedGen) return;
        if (cacheAtOpen === cacheGen) agentsCache = { origin: l.origin, version: body.version, projects: body.projects };
        if (mem.state !== 'awaiting_approval') {
          mem.state = 'connected';
          mem.lastOutcome = null;
        }
        broadcast({ type: 'agents', version: body.version, projects: body.projects });
      },
      onState: (s) => {
        if (gen !== feedGen) return;
        if (s === 'connecting' || s === 'live' || s === 'reconnecting') setFeedState(s);
      },
      onEnded: (result) => {
        if (gen !== feedGen) return;
        const taken = releaseFollows(); // stops any reconnect, whatever follows
        const tell = (state, message) => {
          for (const entry of taken) deliver(entry, { type: 'ended', state, message });
        };
        if (result.status === 'forget') {
          feedSettling = (async () => {
            try { await store.clear(); } catch { /* reported by status() as still present */ }
            dropAgentsCache();
            mem.state = 'disconnected';
            mem.lastOutcome = outcome('disconnected', MSG.disconnected, { reason: result.reason ?? null });
            emit({ event: 'yatfa_connection_forgotten' });
            tell('disconnected', MSG.disconnected);
          })();
        } else if (result.status === 'access_ended') {
          mem.state = 'access_ended';
          mem.lastOutcome = outcome('access_ended', result.message, { reason: result.reason ?? null });
          tell('access_ended', result.message ?? null);
        } else {
          // refused_redirect / invalid_origin: nothing proves the credential bad.
          tell('failed', result.message ?? 'yatfa answered in a way Warden did not expect.');
        }
      },
    });
  }

  function follow(listener) {
    if (typeof listener !== 'function') throw new TypeError('follow: `listener` must be a function');
    const entry = { fn: listener, done: false };
    const first = listeners.size === 0;
    listeners.add(entry);
    if (first) startFeed().catch(() => endFollows('failed', 'Could not follow the yatfa agent list.'));
    // A subscriber starts from what is known now: the feed state, and the cached
    // list when there is one (a late joiner gets what the others already have).
    deliver(entry, { type: 'state', state: feedState ?? 'connecting' });
    if (agentsCache) deliver(entry, { type: 'agents', version: agentsCache.version, projects: agentsCache.projects });
    return function unsubscribe() {
      if (!listeners.delete(entry)) return;
      entry.done = true;
      if (listeners.size === 0) releaseFollows();
    };
  }

  // ---------------------------------------------------------------------
  // begin
  // ---------------------------------------------------------------------
  async function begin(address) {
    const norm = client.normalizeBaseUrl(address);
    if (!norm.ok) return { ok: false, error: 'invalid_address', message: norm.message };

    // An approved token is being written right now: let that finish first, so
    // the checks below see the real outcome (connected -> refused, failed ->
    // free to start again) instead of aborting an attempt that already won.
    if (saving) await saving.catch(() => {});

    if (mem.state !== 'awaiting_approval') {
      const d = await safeDescribe();
      if (d.connected) return { ok: false, error: 'already_connected', message: MSG.alreadyConnected };
    }
    if (mem.state === 'connected') return { ok: false, error: 'already_connected', message: MSG.alreadyConnected };

    abortPending();
    const mine = seq;
    const ctl = new AbortController();
    controller = ctl;
    mem.state = 'awaiting_approval';
    mem.pending = null;
    mem.lastOutcome = null;

    const started = await client.startConnect(norm.origin, name, copts({ signal: ctl.signal }));
    if (mine !== seq) return { ok: false, error: 'superseded', message: MSG.superseded };
    if (started.status !== 'started') {
      controller = null;
      mem.state = started.status === 'cancelled' ? 'disconnected' : 'failed';
      mem.pending = null;
      mem.lastOutcome = outcome(started.status, started.message ?? 'Could not start the connection.');
      return { ok: false, error: started.status, message: mem.lastOutcome.message };
    }

    const expiresAt = now() + started.expiresIn * 1000;
    mem.pending = { origin: norm.origin, userCode: started.userCode, approvalUrl: started.approvalUrl, expiresAt };
    emit({ event: 'yatfa_connection_awaiting_approval' });

    const deviceSecret = started.deviceSecret;
    background = client
      .awaitApproval(norm.origin, deviceSecret, copts({
        signal: ctl.signal,
        expiresIn: started.expiresIn,
        interval: started.interval,
      }))
      .then((result) => settle(mine, ctl, norm.origin, result))
      .catch(() => {
        if (mine !== seq) return;
        controller = null;
        mem.state = 'failed';
        mem.pending = null;
        mem.lastOutcome = outcome('unexpected', 'Something went wrong while waiting for approval.');
      });

    return { ok: true, state: 'awaiting_approval', userCode: started.userCode, approvalUrl: started.approvalUrl, expiresAt };
  }

  async function settle(mine, ctl, origin, result) {
    if (mine !== seq) return; // superseded or cancelled: drop it, save nothing
    if (result.status === 'approved') {
      saving = (async () => {
        let saved;
        try {
          saved = await store.save({
            origin,
            token: result.token,
            connectionId: result.connectionId,
            name: result.name,
          });
        } catch {
          saved = { ok: false };
        }
        if (controller === ctl) controller = null;
        mem.pending = null;
        if (saved && saved.ok) {
          mem.state = 'connected';
          mem.lastOutcome = null;
          // A followed feed belonged to the credential this one replaced.
          endFollows('disconnected', MSG.replaced);
          emit({ event: 'yatfa_connection_connected' });
        } else {
          mem.state = 'failed';
          mem.lastOutcome = outcome('save_failed', MSG.saveFailed);
          emit({ event: 'yatfa_connection_save_failed' });
        }
      })();
      try { await saving; } finally { saving = null; }
      return;
    }

    controller = null;
    mem.pending = null;
    switch (result.status) {
      case 'declined':
        mem.state = 'disconnected';
        mem.lastOutcome = outcome('declined', MSG.declined);
        break;
      case 'expired':
        mem.state = 'disconnected';
        mem.lastOutcome = outcome('expired', MSG.expired);
        break;
      case 'already_used':
        mem.state = 'disconnected';
        mem.lastOutcome = outcome('already_used', MSG.alreadyUsed);
        break;
      case 'invalid':
        mem.state = 'disconnected';
        mem.lastOutcome = outcome('invalid', MSG.invalid);
        break;
      case 'access_ended':
        mem.state = 'disconnected';
        mem.lastOutcome = outcome('access_ended', result.message, { reason: result.reason ?? null });
        break;
      case 'cancelled':
        mem.state = 'disconnected';
        mem.lastOutcome = outcome('cancelled', 'Connecting was cancelled.');
        break;
      default: // network, refused_redirect, invalid_origin, unexpected
        mem.state = 'failed';
        mem.lastOutcome = outcome(result.status, result.message ?? 'Could not finish connecting to yatfa.');
    }
    emit({ event: 'yatfa_connection_attempt_ended', outcome: mem.lastOutcome.kind });
  }

  // ---------------------------------------------------------------------
  // cancel
  // ---------------------------------------------------------------------
  async function cancel() {
    if (saving) {
      // The person approved and the token is being written: let that finish
      // rather than leave a credential behind a "cancelled" answer.
      await saving.catch(() => {});
      return { ok: false, ...(await status()) };
    }
    if (mem.state !== 'awaiting_approval') return { ok: true, ...(await status()) };
    abortPending();
    mem.state = 'disconnected';
    mem.pending = null;
    mem.lastOutcome = outcome('cancelled', 'Connecting was cancelled.');
    return { ok: true, ...(await status()) };
  }

  // ---------------------------------------------------------------------
  // status
  // ---------------------------------------------------------------------
  async function status() {
    if (mem.state === 'awaiting_approval' && mem.pending) {
      return {
        state: 'awaiting_approval',
        origin: mem.pending.origin,
        name: null,
        storage: 'none',
        userCode: mem.pending.userCode,
        approvalUrl: mem.pending.approvalUrl,
        expiresAt: mem.pending.expiresAt,
        ...(mem.lastOutcome ? { lastOutcome: mem.lastOutcome } : {}),
      };
    }
    const d = await safeDescribe();
    let state = mem.state === 'awaiting_approval' ? 'disconnected' : mem.state;
    if (d.connected) {
      state = mem.state === 'access_ended' ? 'access_ended' : 'connected';
    } else {
      if (state === 'connected' || state === 'access_ended') state = 'disconnected';
      if (state === 'disconnected') {
        // A record that exists but cannot be read is not "no connection".
        let l;
        try { l = await store.load(); } catch { l = { ok: false, reason: 'unreadable' }; }
        if (!l.ok && l.reason === 'unreadable') state = 'unreadable';
      }
    }
    const out = {
      state,
      origin: d.connected ? d.origin : null,
      name: d.connected ? d.name ?? null : null,
      storage: d.storage ?? 'none',
    };
    if (state === 'unreadable') out.lastOutcome = outcome('unreadable', MSG.unreadable);
    else if (mem.lastOutcome) out.lastOutcome = mem.lastOutcome;
    return out;
  }

  // ---------------------------------------------------------------------
  // check
  // ---------------------------------------------------------------------
  async function check() {
    let l;
    try { l = await store.load(); } catch { l = { ok: false, reason: 'unreadable' }; }
    if (!l.ok) {
      if (l.reason === 'unreadable') return { ok: false, state: 'unreadable', message: MSG.unreadable };
      return { ok: false, state: 'disconnected', message: MSG.noCredential };
    }

    const r = await client.checkSession(l.origin, l.token, copts());
    switch (r.status) {
      case 'connected': {
        const fresh = r.connection?.name ?? null;
        if (fresh && fresh !== l.name) {
          try {
            await store.save({ origin: l.origin, token: l.token, connectionId: l.connectionId, name: fresh });
          } catch {
            /* the connection is fine; a stale display name is not worth failing over */
          }
        }
        mem.state = 'connected';
        mem.lastOutcome = null;
        return { ok: true, state: 'connected', origin: l.origin, name: fresh ?? l.name ?? null, userName: r.user?.name ?? null };
      }
      case 'forget': {
        try { await store.clear(); } catch { /* reported by status() as still present */ }
        dropAgentsCache();
        endFollows('disconnected', MSG.disconnected);
        mem.state = 'disconnected';
        mem.lastOutcome = outcome('disconnected', MSG.disconnected, { reason: r.reason ?? null });
        emit({ event: 'yatfa_connection_forgotten' });
        return { ok: false, state: 'disconnected', message: MSG.disconnected };
      }
      case 'access_ended': {
        mem.state = 'access_ended';
        mem.lastOutcome = outcome('access_ended', r.message, { reason: r.reason ?? null });
        return { ok: false, state: 'access_ended', reason: r.reason ?? null, message: r.message };
      }
      case 'unreachable':
        return { ok: false, state: (await status()).state, unreachable: true, message: 'Could not reach yatfa right now. The saved connection was kept.' };
      default:
        // refused_redirect / invalid_origin / unexpected: nothing proves the
        // credential is bad, so nothing changes.
        return { ok: false, state: (await status()).state, unreachable: false, message: r.message ?? 'yatfa answered in a way Warden did not expect.' };
    }
  }

  // ---------------------------------------------------------------------
  // agents (WARDEN-2262) — read the person's yatfa agent list
  // ---------------------------------------------------------------------
  async function agents() {
    let l;
    try { l = await store.load(); } catch { l = { ok: false, reason: 'unreadable' }; }
    if (!l.ok) {
      dropAgentsCache();
      if (l.reason === 'unreadable') return { ok: false, state: 'unreadable', message: MSG.unreadable };
      return { ok: false, state: 'disconnected', message: MSG.noCredential };
    }

    // A cached list belongs to one origin only.
    if (agentsCache && agentsCache.origin !== l.origin) dropAgentsCache();
    const gen = cacheGen;
    const cached = agentsCache;

    const r = await client.fetchAgents(l.origin, l.token, copts({ etag: cached?.version }));
    switch (r.status) {
      case 'agents':
      case 'not_modified': {
        let list = cached;
        if (r.status === 'agents') {
          list = { origin: l.origin, version: r.version, projects: r.projects };
          if (gen === cacheGen) agentsCache = list;
        } else if (!list) {
          // A 304 with nothing to show for it: nothing to serve, nothing proven.
          return { ok: false, state: (await status()).state, unreachable: false, message: 'yatfa answered in a way Warden did not expect.' };
        }
        if (mem.state !== 'awaiting_approval') {
          mem.state = 'connected';
          mem.lastOutcome = null;
        }
        return { ok: true, state: 'connected', version: list.version, projects: list.projects };
      }
      case 'forget': {
        try { await store.clear(); } catch { /* reported by status() as still present */ }
        dropAgentsCache();
        endFollows('disconnected', MSG.disconnected);
        mem.state = 'disconnected';
        mem.lastOutcome = outcome('disconnected', MSG.disconnected, { reason: r.reason ?? null });
        emit({ event: 'yatfa_connection_forgotten' });
        return { ok: false, state: 'disconnected', message: MSG.disconnected };
      }
      case 'access_ended': {
        mem.state = 'access_ended';
        mem.lastOutcome = outcome('access_ended', r.message, { reason: r.reason ?? null });
        return { ok: false, state: 'access_ended', reason: r.reason ?? null, message: r.message };
      }
      case 'unreachable': {
        const out = { ok: false, state: (await status()).state, unreachable: true, message: MSG.agentsUnreachable };
        if (cached && agentsCache === cached) {
          out.version = cached.version;
          out.projects = cached.projects;
          out.stale = true;
        } else {
          out.message = 'Could not reach yatfa right now. The saved connection was kept.';
        }
        return out;
      }
      default:
        // refused_redirect / invalid_origin / cancelled / unexpected: nothing
        // proves the credential is bad, so nothing changes.
        return { ok: false, state: (await status()).state, unreachable: false, message: r.message ?? 'yatfa answered in a way Warden did not expect.' };
    }
  }

  // ---------------------------------------------------------------------
  // disconnect
  // ---------------------------------------------------------------------
  async function disconnect() {
    abortPending();
    dropAgentsCache();
    endFollows('disconnected', MSG.disconnectedHere);
    if (saving) await saving.catch(() => {});
    let l;
    try { l = await store.load(); } catch { l = { ok: false, reason: 'unreadable' }; }
    const hadCredential = l.ok || l.reason === 'unreadable';

    let remoteRevoked = false;
    if (l.ok) {
      const r = await client.disconnect(l.origin, l.token, copts());
      remoteRevoked = r.status === 'disconnected';
    }

    let cleared = true;
    try { await store.clear(); } catch { cleared = false; }

    mem.state = cleared ? 'disconnected' : mem.state;
    mem.pending = null;
    mem.lastOutcome = hadCredential
      ? outcome('disconnected', remoteRevoked ? MSG.disconnectedHere : MSG.removeRemotely)
      : null;
    emit({ event: 'yatfa_connection_disconnected', remoteRevoked, cleared });
    return { remoteRevoked, hadCredential, cleared };
  }

  // ---------------------------------------------------------------------
  // credential — for in-process callers only; never put this on an HTTP route.
  // ---------------------------------------------------------------------
  async function credential() {
    let l;
    try { l = await store.load(); } catch { return null; }
    return l.ok ? { origin: l.origin, token: l.token } : null;
  }

  // Resolves when the background poll loop of the current attempt has finished
  // (it never rejects). Lets callers and tests await an outcome without polling.
  function idle() {
    return background;
  }

  return { begin, cancel, status, check, agents, follow, disconnect, credential, idle };
}
