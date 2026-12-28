// WARDEN-2282 — the Electron-main half of hosting a yatfa Session pane
// (electron/yatfa-pane.cjs): pane URL, header hook, pane guard, attach vetting,
// the main-side credential client, and a real fetch through the header hook
// against the scripted stand-in.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { WebSocket } from 'ws';
import path from 'node:path';

import { startYatfaStandIn, STAND_IN_TOKEN } from './yatfaStandIn.js';
import {
  PANE_REQUEST_TYPE as SERVER_REQUEST_TYPE,
  PANE_REPLY_TYPE as SERVER_REPLY_TYPE,
} from './yatfaPaneCredential.js';

const require = createRequire(import.meta.url);
const pane = require('../electron/yatfa-pane.cjs');
const cipher = require('../electron/yatfa-cipher.cjs');

const ORIGIN = 'https://yatfa.example.com';
const AGENT = 'aaaaaaaa-0000-4000-8000-000000000001';
const TOKEN = `wdn_SENTINEL_${'abcdefghijklmnopqrstuvwxyz012345'}`;

describe('message type constants', () => {
  test('main, the cipher module and the server child agree on the pane message types', () => {
    assert.equal(pane.PANE_REQUEST_TYPE, 'yatfa-pane-credential-request');
    assert.equal(pane.PANE_REPLY_TYPE, 'yatfa-pane-credential-reply');
    assert.equal(cipher.PANE_REQUEST_TYPE, pane.PANE_REQUEST_TYPE);
    assert.equal(cipher.PANE_REPLY_TYPE, pane.PANE_REPLY_TYPE);
    assert.equal(SERVER_REQUEST_TYPE, pane.PANE_REQUEST_TYPE);
    assert.equal(SERVER_REPLY_TYPE, pane.PANE_REPLY_TYPE);
  });
});

describe('paneUrl', () => {
  test('a canonical agent UUID on a bare http(s) origin gives the session URL', () => {
    assert.equal(pane.paneUrl(ORIGIN, AGENT), `${ORIGIN}/warden/agents/${AGENT}/session`);
    assert.equal(pane.paneUrl('http://127.0.0.1:3000', AGENT), `http://127.0.0.1:3000/warden/agents/${AGENT}/session`);
  });

  test('a non-UUID or path-bearing agent id is null', () => {
    for (const bad of ['', 'abc', `${AGENT}/../x`, `${AGENT}/session`, `../${AGENT}`, `${AGENT}?x=1`, `${AGENT}#f`, 42, null, undefined]) {
      assert.equal(pane.paneUrl(ORIGIN, bad), null, String(bad));
    }
  });

  test('an origin with a path, userinfo, query, or a non-http(s) scheme is null', () => {
    for (const bad of [
      `${ORIGIN}/`, `${ORIGIN}/app`, 'https://user:pw@yatfa.example.com', 'https://user@yatfa.example.com',
      `${ORIGIN}?x=1`, `${ORIGIN}#f`, 'ftp://yatfa.example.com', 'file:///etc', 'javascript:alert(1)', 'yatfa.example.com', '', null, undefined,
    ]) {
      assert.equal(pane.paneUrl(bad, AGENT), null, String(bad));
    }
  });
});

// A fake Electron session that records the registered header hook.
function fakeSession() {
  const reg = { filter: null, handler: null, count: 0 };
  return {
    reg,
    webRequest: {
      onBeforeSendHeaders(filter, handler) { reg.filter = filter; reg.handler = handler; reg.count += 1; },
    },
  };
}

function runHook(sess, url, requestHeaders = {}) {
  return new Promise((resolve) => {
    sess.reg.handler({ url, requestHeaders }, (out) => resolve(out.requestHeaders));
  });
}

describe('installPaneAuth', () => {
  test('registers a filter on the yatfa origin only and returns true', () => {
    const sess = fakeSession();
    assert.equal(pane.installPaneAuth(sess, { origin: ORIGIN, getToken: () => TOKEN }), true);
    // The yatfa origin and its WebSocket form (https -> wss) — nothing else (WARDEN-2300).
    assert.deepEqual(sess.reg.filter, { urls: [`${ORIGIN}/*`, 'wss://yatfa.example.com/*'] });
  });

  test('the filter for a plain-http origin names ws:// with the same host and port', () => {
    const sess = fakeSession();
    pane.installPaneAuth(sess, { origin: 'http://127.0.0.1:3000', getToken: () => TOKEN });
    assert.deepEqual(sess.reg.filter, { urls: ['http://127.0.0.1:3000/*', 'ws://127.0.0.1:3000/*'] });
  });

  test('wsOrigin maps http->ws and https->wss and refuses anything that is not a bare http(s) origin', () => {
    assert.equal(pane.wsOrigin('https://yatfa.example.com'), 'wss://yatfa.example.com');
    assert.equal(pane.wsOrigin('http://127.0.0.1:3000'), 'ws://127.0.0.1:3000');
    for (const bad of ['wss://yatfa.example.com', 'ftp://x', `${ORIGIN}/path`, '', null, undefined]) {
      assert.equal(pane.wsOrigin(bad), null, String(bad));
    }
  });

  test('a WebSocket handshake to the yatfa address (wss for https, ws for http) gets the bearer', async () => {
    for (const [origin, wsUrl] of [
      [ORIGIN, 'wss://yatfa.example.com/cable'],
      ['http://127.0.0.1:3000', 'ws://127.0.0.1:3000/cable'],
      ['https://yatfa.example.com:8443', 'wss://yatfa.example.com:8443/cable'],
    ]) {
      const sess = fakeSession();
      pane.installPaneAuth(sess, { origin, getToken: () => TOKEN });
      assert.equal((await runHook(sess, wsUrl)).Authorization, `Bearer ${TOKEN}`, wsUrl);
    }
  });

  test('a WebSocket to a different scheme, host or port never gets the bearer (and a page-set Authorization is left alone)', async () => {
    const cases = [
      [ORIGIN, 'ws://yatfa.example.com/cable'],               // https origin: insecure ws is not its form
      [ORIGIN, 'wss://yatfa.example.com:8443/cable'],         // other port
      [ORIGIN, 'wss://other.example.com/cable'],              // other host
      [ORIGIN, 'wss://yatfa.example.com.evil.com/cable'],     // lookalike
      [ORIGIN, 'wss://yatfa.example.com@evil.com/cable'],     // userinfo trick
      ['http://127.0.0.1:3000', 'wss://127.0.0.1:3000/cable'], // http origin: secure wss is not its form
      ['http://127.0.0.1:3000', 'ws://127.0.0.1:3001/cable'],
      ['http://127.0.0.1:3000', 'ws://localhost:3000/cable'],
    ];
    for (const [origin, wsUrl] of cases) {
      const sess = fakeSession();
      pane.installPaneAuth(sess, { origin, getToken: () => TOKEN });
      const h = await runHook(sess, wsUrl, { Authorization: 'Bearer theirs' });
      assert.equal(h.Authorization, 'Bearer theirs', wsUrl);
      assert.equal(JSON.stringify(h).includes(TOKEN), false, wsUrl);
    }
  });

  test('a request to the yatfa origin gets the bearer (sync and async token sources)', async () => {
    const sync = fakeSession();
    pane.installPaneAuth(sync, { origin: ORIGIN, getToken: () => TOKEN });
    assert.equal((await runHook(sync, `${ORIGIN}/warden/agents/${AGENT}/session`)).Authorization, `Bearer ${TOKEN}`);
    const async_ = fakeSession();
    pane.installPaneAuth(async_, { origin: ORIGIN, getToken: async () => TOKEN });
    assert.equal((await runHook(async_, `${ORIGIN}/cable`)).Authorization, `Bearer ${TOKEN}`);
  });

  test('a page-supplied Authorization header is replaced for the yatfa origin (any casing)', async () => {
    const sess = fakeSession();
    pane.installPaneAuth(sess, { origin: ORIGIN, getToken: () => TOKEN });
    const h = await runHook(sess, `${ORIGIN}/x`, { authorization: 'Bearer page', Accept: 'a' });
    assert.equal(h.Authorization, `Bearer ${TOKEN}`);
    assert.equal(h.authorization, undefined);
    assert.equal(h.Accept, 'a');
  });

  test('lookalike hosts, other ports, other schemes and other hosts never get the bearer', async () => {
    const sess = fakeSession();
    pane.installPaneAuth(sess, { origin: 'http://127.0.0.1:3000', getToken: () => TOKEN });
    for (const url of [
      'http://127.0.0.1.evil.com:3000/x',
      'http://127.0.0.1:3001/x',
      'https://127.0.0.1:3000/x',
      'http://evil.example.com/x',
      'http://127.0.0.1:3000@evil.com/x',
      'not a url',
    ]) {
      const h = await runHook(sess, url);
      assert.equal(h.Authorization, undefined, url);
    }
  });

  test('a page-supplied Authorization for another host is left alone', async () => {
    const sess = fakeSession();
    pane.installPaneAuth(sess, { origin: ORIGIN, getToken: () => TOKEN });
    const h = await runHook(sess, 'https://other.example.com/x', { Authorization: 'Bearer theirs' });
    assert.equal(h.Authorization, 'Bearer theirs');
  });

  test('a null / unusable token adds no header', async () => {
    for (const tok of [null, undefined, '', 'has space', 'line\nbreak']) {
      const sess = fakeSession();
      pane.installPaneAuth(sess, { origin: ORIGIN, getToken: () => tok });
      const h = await runHook(sess, `${ORIGIN}/x`);
      assert.equal(h.Authorization, undefined, JSON.stringify(tok));
    }
  });

  test('getToken throwing or rejecting adds no header and still answers the request once', async () => {
    for (const getToken of [() => { throw new Error(`boom ${TOKEN}`); }, async () => { throw new Error(TOKEN); }]) {
      const sess = fakeSession();
      pane.installPaneAuth(sess, { origin: ORIGIN, getToken });
      let calls = 0;
      const h = await new Promise((resolve) => {
        sess.reg.handler({ url: `${ORIGIN}/x`, requestHeaders: {} }, (out) => { calls += 1; resolve(out.requestHeaders); });
      });
      assert.equal(h.Authorization, undefined);
      await new Promise((r) => setImmediate(r));
      assert.equal(calls, 1);
    }
  });

  test('the token is fetched per request: a change (and a disconnect) is honoured immediately', async () => {
    const sess = fakeSession();
    let tok = 'wdn_one';
    pane.installPaneAuth(sess, { origin: ORIGIN, getToken: () => tok });
    assert.equal((await runHook(sess, `${ORIGIN}/a`)).Authorization, 'Bearer wdn_one');
    tok = 'wdn_two';
    assert.equal((await runHook(sess, `${ORIGIN}/b`)).Authorization, 'Bearer wdn_two');
    tok = null;
    assert.equal((await runHook(sess, `${ORIGIN}/c`)).Authorization, undefined);
  });

  test('a bad origin installs nothing', () => {
    const sess = fakeSession();
    for (const origin of [`${ORIGIN}/path`, 'ftp://x', '', null]) {
      assert.equal(pane.installPaneAuth(sess, { origin, getToken: () => TOKEN }), false);
    }
    assert.equal(sess.reg.count, 0);
  });

  test('does not mutate the request headers it was given', async () => {
    const sess = fakeSession();
    pane.installPaneAuth(sess, { origin: ORIGIN, getToken: () => TOKEN });
    const input = { Accept: 'x' };
    await runHook(sess, `${ORIGIN}/x`, input);
    assert.deepEqual(input, { Accept: 'x' });
  });
});

function fakeContents() {
  const handlers = {};
  const c = {
    handlers,
    windowOpen: null,
    setWindowOpenHandler(fn) { c.windowOpen = fn; },
    on(name, fn) { handlers[name] = fn; },
  };
  return c;
}

function nav(c, name, url, { details = true } = {}) {
  let prevented = false;
  const event = { url, preventDefault() { prevented = true; } };
  if (details) c.handlers[name](event);
  else c.handlers[name]({ preventDefault() { prevented = true; } }, url);
  return prevented;
}

describe('guardPane', () => {
  const URL_ = `${ORIGIN}/warden/agents/${AGENT}/session`;
  function setup() {
    const opened = [];
    const c = fakeContents();
    pane.guardPane(c, { paneUrl: URL_, openExternal: (u) => opened.push(u) });
    return { c, opened };
  }

  test('window.open of http(s) goes to the system browser and is denied', () => {
    const { c, opened } = setup();
    assert.deepEqual(c.windowOpen({ url: 'https://example.com/a' }), { action: 'deny' });
    assert.deepEqual(c.windowOpen({ url: `${ORIGIN}/archive` }), { action: 'deny' });
    assert.deepEqual(opened, ['https://example.com/a', `${ORIGIN}/archive`]);
  });

  test('window.open of file: / javascript: / data: is denied without opening anything', () => {
    const { c, opened } = setup();
    for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,x', 'garbage']) {
      assert.deepEqual(c.windowOpen({ url }), { action: 'deny' });
    }
    assert.deepEqual(opened, []);
  });

  test('navigation to exactly the pane URL is allowed (will-navigate and will-redirect)', () => {
    const { c, opened } = setup();
    assert.equal(nav(c, 'will-navigate', URL_), false);
    assert.equal(nav(c, 'will-redirect', URL_), false);
    assert.equal(nav(c, 'will-navigate', URL_, { details: false }), false);
    assert.deepEqual(opened, []);
  });

  test('any other URL is prevented and http(s) ones are routed to the system browser', () => {
    const { c, opened } = setup();
    for (const name of ['will-navigate', 'will-redirect']) {
      assert.equal(nav(c, name, 'https://evil.example.com/'), true);
      assert.equal(nav(c, name, `${ORIGIN}/warden/agents/${AGENT}/session/other`), true);
      assert.equal(nav(c, name, `${ORIGIN}/warden/agents/bbbbbbbb-0000-4000-8000-000000000002/session`, { details: false }), true);
    }
    assert.equal(opened.length, 6);
  });

  test('a non-http(s) navigation is prevented and not opened', () => {
    const { c, opened } = setup();
    assert.equal(nav(c, 'will-navigate', 'file:///etc/passwd'), true);
    assert.equal(nav(c, 'will-redirect', 'javascript:alert(1)'), true);
    assert.deepEqual(opened, []);
  });
});

describe('vetPaneAttach', () => {
  const URL_ = `${ORIGIN}/warden/agents/${AGENT}/session`;

  test('a src that is not exactly the pane URL is refused and nothing is edited', () => {
    for (const src of [`${URL_}?x=1`, `${URL_}#h`, `${URL_}/`, 'https://evil.example.com/', `${ORIGIN}/warden/agents/${AGENT}/other`, undefined, 7]) {
      const params = { src, preload: '/x.js' };
      const r = pane.vetPaneAttach(params, { expectedPaneUrl: URL_ });
      assert.equal(r.ok, false, String(src));
      assert.equal(params.preload, '/x.js');
    }
  });

  test('an expected URL that is not itself a canonical pane URL is refused', () => {
    for (const exp of ['https://evil.example.com/', `${ORIGIN}/warden/agents/x/session`, `${ORIGIN}/warden/agents/${AGENT}/session?a=1`, null]) {
      assert.equal(pane.vetPaneAttach({ src: exp }, { expectedPaneUrl: exp }).ok, false, String(exp));
    }
  });

  test('preload and nodeintegration are stripped, isolation forced, the pane partition checked (not assigned) and non-persistent', () => {
    const params = {
      src: URL_, preload: 'file:///evil.js', nodeintegration: 'true', nodeintegrationinsubframes: 'true',
      disablewebsecurity: 'true', allowpopups: 'true', partition: pane.panePartition(AGENT),
    };
    const prefs = { preload: '/p.js', preloadURL: 'file:///p.js', nodeIntegration: true, nodeIntegrationInSubFrames: true, contextIsolation: false, webSecurity: false, allowRunningInsecureContent: true };
    const r = pane.vetPaneAttach(params, { expectedPaneUrl: URL_, webPreferences: prefs });
    assert.deepEqual(r, { ok: true, agentId: AGENT, partition: `yatfa-pane:${AGENT}` });
    assert.equal(params.src, URL_);
    assert.equal(params.partition, `yatfa-pane:${AGENT}`); // left exactly as the web view was created with
    assert.ok(!params.partition.startsWith('persist:'));
    for (const k of ['preload', 'nodeintegration', 'nodeintegrationinsubframes', 'disablewebsecurity', 'allowpopups']) {
      assert.equal(k in params, false, k);
    }
    // The renderer's preload is replaced by Warden's own fixed one (WARDEN-2290).
    assert.equal(prefs.preload, pane.PANE_GUEST_PRELOAD);
    assert.notEqual(prefs.preload, '/p.js');
    assert.equal('preloadURL' in prefs, false);
    assert.equal(prefs.sandbox, true);
    assert.equal(prefs.nodeIntegration, false);
    assert.equal(prefs.nodeIntegrationInSubFrames, false);
    assert.equal(prefs.contextIsolation, true);
    assert.equal(prefs.webSecurity, true);
    assert.equal(prefs.allowRunningInsecureContent, false);
  });
});

describe('pane partition (WARDEN-2297)', () => {
  const URL_ = `${ORIGIN}/warden/agents/${AGENT}/session`;
  const OTHER = 'bbbbbbbb-0000-4000-8000-000000000002';

  test('panePartition is yatfa-pane:<uuid>, never persistent, and refuses a non-UUID', () => {
    assert.equal(pane.panePartition(AGENT), `yatfa-pane:${AGENT}`);
    assert.ok(!pane.panePartition(AGENT).startsWith('persist:'));
    for (const bad of ['', 'a1', `${AGENT}/x`, `${AGENT}\n`, `persist:${AGENT}`, 42, null, undefined, {}]) {
      assert.equal(pane.panePartition(bad), null, String(bad));
    }
  });

  test('a missing, persistent, shared or another agent\'s partition is refused as wrong_partition and nothing is edited', () => {
    for (const partition of [undefined, '', 'persist:shared', `persist:yatfa-pane:${AGENT}`, `yatfa-pane:${OTHER}`, 'yatfa-pane:', 7]) {
      const params = { src: URL_, preload: '/x.js' };
      if (partition !== undefined) params.partition = partition;
      const prefs = { preload: '/p.js' };
      const r = pane.vetPaneAttach(params, { expectedPaneUrl: URL_, webPreferences: prefs });
      assert.deepEqual(r, { ok: false, reason: 'wrong_partition' }, String(partition));
      assert.equal(params.partition, partition, 'the vet never overwrites the partition');
      assert.equal(params.preload, '/x.js');
      assert.deepEqual(prefs, { preload: '/p.js' });
    }
  });

  test('the exact pane partition is accepted and left unchanged', () => {
    const params = { src: URL_, partition: pane.panePartition(AGENT) };
    assert.deepEqual(pane.vetPaneAttach(params, { expectedPaneUrl: URL_ }), { ok: true, agentId: AGENT, partition: `yatfa-pane:${AGENT}` });
    assert.equal(params.partition, `yatfa-pane:${AGENT}`);
  });
});

describe('guest preload path (WARDEN-2290)', () => {
  const URL_ = `${ORIGIN}/warden/agents/${AGENT}/session`;

  test('webPreferences.preload is the fixed Warden preload: absolute, existing, inside electron/', () => {
    const prefs = {};
    const r = pane.vetPaneAttach({ src: URL_, partition: pane.panePartition(AGENT), preload: 'file:///evil.js' }, { expectedPaneUrl: URL_, webPreferences: prefs });
    assert.equal(r.ok, true);
    assert.equal(prefs.preload, pane.PANE_GUEST_PRELOAD);
    assert.ok(path.isAbsolute(prefs.preload));
    assert.ok(existsSync(prefs.preload));
    assert.equal(path.dirname(prefs.preload), path.resolve(import.meta.dirname, '../electron'));
    assert.equal(path.basename(prefs.preload), 'yatfa-pane-preload.cjs');
  });

  test('a renderer-supplied preload (params and webPreferences) never survives, and the hardening flags hold', () => {
    for (const evil of ['/tmp/evil.js', 'file:///evil.js', '../preload.cjs', '']) {
      const params = { src: URL_, partition: pane.panePartition(AGENT), preload: evil };
      const prefs = { preload: evil, preloadURL: evil, sandbox: false, contextIsolation: false, nodeIntegration: true };
      assert.equal(pane.vetPaneAttach(params, { expectedPaneUrl: URL_, webPreferences: prefs }).ok, true);
      assert.equal('preload' in params, false, evil);
      assert.equal(prefs.preload, pane.PANE_GUEST_PRELOAD, evil);
      assert.equal('preloadURL' in prefs, false);
      assert.equal(prefs.sandbox, true);
      assert.equal(prefs.contextIsolation, true);
      assert.equal(prefs.nodeIntegration, false);
    }
  });

  test('a refused attach edits no webPreferences', () => {
    const prefs = { preload: '/p.js' };
    assert.equal(pane.vetPaneAttach({ src: 'https://evil.example.com/' }, { expectedPaneUrl: URL_, webPreferences: prefs }).ok, false);
    assert.deepEqual(prefs, { preload: '/p.js' });
  });
});

describe('createPaneCredentialClient', () => {
  test('request() sends the typed request and resolves with the reply credential', async () => {
    const sent = [];
    const client = pane.createPaneCredentialClient({ send: (m) => sent.push(m) });
    const p = client.request();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].type, 'yatfa-pane-credential-request');
    assert.equal(client.handleMessage({ type: 'yatfa-pane-credential-reply', id: sent[0].id, ok: true, origin: ORIGIN, token: TOKEN }), true);
    assert.deepEqual(await p, { ok: true, origin: ORIGIN, token: TOKEN });
  });

  test('refusal reasons pass through only as the two known words; anything else is "failed"', async () => {
    const sent = [];
    const client = pane.createPaneCredentialClient({ send: (m) => sent.push(m) });
    const reasons = ['feature_off', 'not_connected', `leaks ${TOKEN}`];
    const outs = [];
    for (const reason of reasons) {
      const p = client.request();
      client.handleMessage({ type: 'yatfa-pane-credential-reply', id: sent.at(-1).id, ok: false, reason });
      outs.push(await p);
    }
    assert.deepEqual(outs, [
      { ok: false, reason: 'feature_off' },
      { ok: false, reason: 'not_connected' },
      { ok: false, reason: 'failed' },
    ]);
  });

  test('a success reply with a bad origin or token is a failure; foreign messages are not consumed', async () => {
    const sent = [];
    const client = pane.createPaneCredentialClient({ send: (m) => sent.push(m) });
    const p = client.request();
    client.handleMessage({ type: 'yatfa-pane-credential-reply', id: sent[0].id, ok: true, origin: `${ORIGIN}/x`, token: TOKEN });
    assert.deepEqual(await p, { ok: false, reason: 'failed' });
    assert.equal(client.handleMessage({ type: 'yatfa-cipher-reply', id: 'x' }), false);
    assert.equal(client.handleMessage(null), false);
  });

  test('no channel, a throwing send and a timeout all resolve (never reject) without a token', async () => {
    assert.deepEqual(await pane.createPaneCredentialClient({}).request(), { ok: false, reason: 'no_channel' });
    assert.deepEqual(await pane.createPaneCredentialClient({ send: () => { throw new Error(TOKEN); } }).request(), { ok: false, reason: 'no_channel' });
    assert.deepEqual(await pane.createPaneCredentialClient({ send: () => {}, timeoutMs: 5 }).request(), { ok: false, reason: 'timeout' });
  });
});

// Simulate what Chromium does for a pane request: run the header hook for EVERY
// hop (the initial request and each redirect), using only the hook's headers.
async function hookedFetch(sess, startUrl, maxHops = 5) {
  let url = startUrl;
  for (let hop = 0; hop < maxHops; hop += 1) {
    const matches = url.startsWith(sess.reg.filter.urls[0].replace(/\*$/, ''));
    const headers = matches ? await runHook(sess, url, {}) : {};
    const res = await fetch(url, { headers, redirect: 'manual' });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      url = new URL(res.headers.get('location'), url).href;
      continue;
    }
    return res;
  }
  throw new Error('too many redirects');
}

describe('a real fetch through the installed header hook against the stand-in', () => {
  test('the bearer reaches the yatfa origin and is absent on a second origin reached via a 302', async (t) => {
    const yatfa = await startYatfaStandIn();
    const other = await startYatfaStandIn();
    t.after(async () => { await yatfa.stop(); await other.stop(); });

    const sess = fakeSession();
    pane.installPaneAuth(sess, { origin: yatfa.origin, getToken: () => STAND_IN_TOKEN });
    const url = pane.paneUrl(yatfa.origin, AGENT);

    const ok = await hookedFetch(sess, url);
    assert.equal(ok.status, 200);
    assert.match(await ok.text(), /Session pane/);
    const yatfaHits = yatfa.requests('GET', `/warden/agents/${AGENT}/session`);
    assert.equal(yatfaHits.length, 1);
    assert.equal(yatfaHits[0].authorization, `Bearer ${STAND_IN_TOKEN}`);

    yatfa.redirectTo = other.origin;
    yatfa.script({ pane: { outcome: 'redirect' } });
    const redirected = await hookedFetch(sess, url);
    assert.equal(redirected.status, 401, 'the other origin, given no credential, refuses the pane');
    assert.equal(yatfa.requests('GET', `/warden/agents/${AGENT}/session`).at(-1).authorization, `Bearer ${STAND_IN_TOKEN}`);
    const otherHits = other.requests('GET', `/warden/agents/${AGENT}/session`);
    assert.equal(otherHits.length, 1);
    assert.equal(otherHits[0].authorization, null, 'the redirect hop to another origin carries no bearer');
  });

  test('the stand-in pane page answers the contract refusals and records each request', async (t) => {
    const si = await startYatfaStandIn();
    t.after(() => si.stop());
    const url = pane.paneUrl(si.origin, AGENT);
    const get = (u, headers = { Authorization: `Bearer ${STAND_IN_TOKEN}` }) => fetch(u, { headers, redirect: 'manual' });

    assert.equal((await get(url, {})).status, 401, 'no credential');
    for (const [outcome, status] of [['invalid_token', 401], ['disconnected', 401], ['access_ended', 403], ['not_found', 404], ['server_error', 503]]) {
      si.script({ pane: { outcome, reason: 'two_step_required' } });
      assert.equal((await get(url)).status, status, outcome);
    }
    assert.equal((await get(`${si.origin}/warden/agents/not-a-uuid/session`)).status, 404);
    assert.equal(si.ledger.filter((e) => e.path.startsWith('/warden/agents/')).length, 7);
    assert.equal(si.ledger.at(-2).authorization, `Bearer ${STAND_IN_TOKEN}`);
    assert.equal(si.ledger[0].authorization, null);
  });
});

// WARDEN-2300: Chromium reports a WebSocket handshake to the hook with the ws(s)
// scheme. Drive a REAL handshake (the `ws` client) against the stand-in, whose
// cable refuses an unauthenticated socket the way yatfa does, with exactly the
// headers the hook produced for the ws:// URL.
describe('a real WebSocket handshake through the installed header hook against the stand-in', () => {
  function wsUrlOf(origin) { return `${origin.replace(/^http/, 'ws')}/cable`; }

  // Open the socket with the hook's headers; resolve with the first Action Cable frame.
  function firstFrame(url, headers) {
    return new Promise((resolve, reject) => {
      const sock = new WebSocket(url, 'actioncable-v1-json', { headers });
      const timer = setTimeout(() => { sock.terminate(); reject(new Error('no frame')); }, 3000);
      sock.on('message', (data) => { clearTimeout(timer); sock.close(); resolve(JSON.parse(data.toString('utf8'))); });
      sock.on('error', (e) => { clearTimeout(timer); reject(e); });
    });
  }

  test('with the hook the stream is accepted (welcome); without it the same handshake is refused (unauthorized)', async (t) => {
    const yatfa = await startYatfaStandIn();
    t.after(() => yatfa.stop());
    const url = wsUrlOf(yatfa.origin);

    // Control: no credential -> the stand-in disconnects the socket as unauthorized.
    const bare = await firstFrame(url, {});
    assert.equal(bare.type, 'disconnect');
    assert.equal(bare.reason, 'unauthorized');

    const sess = fakeSession();
    pane.installPaneAuth(sess, { origin: yatfa.origin, getToken: () => STAND_IN_TOKEN });
    // The hook must be consulted for the ws:// URL: it is in the registered filter.
    assert.ok(sess.reg.filter.urls.includes(`${yatfa.origin.replace(/^http/, 'ws')}/*`));
    const headers = await runHook(sess, url, {});
    assert.equal(headers.Authorization, `Bearer ${STAND_IN_TOKEN}`);

    const accepted = await firstFrame(url, headers);
    assert.equal(accepted.type, 'welcome');
    const hs = yatfa.ledger.filter((e) => e.upgrade);
    assert.equal(hs.at(-1).authorization, `Bearer ${STAND_IN_TOKEN}`);
    assert.equal(hs[0].authorization, null);
  });

  test('a ws handshake to another origin carries no credential and the stand-in on it refuses it', async (t) => {
    const yatfa = await startYatfaStandIn();
    const other = await startYatfaStandIn();
    t.after(async () => { await yatfa.stop(); await other.stop(); });

    const sess = fakeSession();
    pane.installPaneAuth(sess, { origin: yatfa.origin, getToken: () => STAND_IN_TOKEN });
    const otherUrl = wsUrlOf(other.origin);
    const headers = await runHook(sess, otherUrl, {});
    assert.equal(headers.Authorization, undefined);
    const frame = await firstFrame(otherUrl, headers);
    assert.equal(frame.type, 'disconnect');
    assert.equal(other.ledger.filter((e) => e.upgrade).at(-1).authorization, null);
  });

  test('a handshake redirect to another origin: the hook runs again for the hop and gives it no bearer', async (t) => {
    const yatfa = await startYatfaStandIn();
    const other = await startYatfaStandIn();
    t.after(async () => { await yatfa.stop(); await other.stop(); });
    yatfa.redirectTo = other.origin;
    yatfa.script({ cable: { outcome: 'redirect' } });

    const sess = fakeSession();
    pane.installPaneAuth(sess, { origin: yatfa.origin, getToken: () => STAND_IN_TOKEN });
    const url = wsUrlOf(yatfa.origin);
    const first = await runHook(sess, url, {});
    // The stand-in answers the handshake with a 302 to the other origin.
    const status = await new Promise((resolve) => {
      const sock = new WebSocket(url, 'actioncable-v1-json', { headers: first, followRedirects: false });
      sock.on('unexpected-response', (_req, res) => { res.resume(); resolve({ status: res.statusCode, location: res.headers.location }); });
      sock.on('error', () => {});
    });
    assert.equal(status.status, 302);
    // Hop 2 as Chromium would issue it: the hook re-runs with the redirect target (ws form).
    const hop = await runHook(sess, status.location.replace(/^http/, 'ws'), {});
    assert.equal(hop.Authorization, undefined);
  });
});
