// WARDEN-2270 — the manager's follow() over the Action Cable feed and the gated
// SSE route GET /api/yatfa/agents/stream, against the scripted stand-in
// (src/yatfaStandIn.js) with a real credential store in a temp dir. Real HTTP and
// WebSocket on loopback; no real network.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

import { createYatfaConnection } from './yatfaConnection.js';
import { createYatfaCredentialStore } from './yatfaCredentialStore.js';
import { createYatfaRouter } from './yatfaRoutes.js';
import {
  startYatfaStandIn,
  standInAgentsFixture,
  STAND_IN_TOKEN,
  STAND_IN_CONNECTION_ID,
  STAND_IN_AGENTS_VERSION,
} from './yatfaStandIn.js';

const FEED = { backoff: { initialMs: 10, maxMs: 40, factor: 2, jitter: 0 }, silenceMs: 2000 };

async function until(cond, label = 'condition', timeoutMs = 4000) {
  const started = Date.now();
  for (;;) {
    let v = false;
    try { v = cond(); } catch { v = false; }
    if (v) return;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms));

async function setup(t, { credential = true, on = true, heartbeatMs, wrapStore } = {}) {
  const si = await startYatfaStandIn();
  si.script({ cable: { outcome: 'ok', pingMs: 0 } });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-yfollow-'));
  const file = path.join(dir, 'yatfa-credential.json');
  const realStore = createYatfaCredentialStore({ file });
  const store = wrapStore ? wrapStore(realStore) : realStore;
  if (credential) {
    const saved = await store.save({ origin: si.origin, token: STAND_IN_TOKEN, connectionId: STAND_IN_CONNECTION_ID, name: 'Ada' });
    assert.equal(saved.ok, true);
  }
  const logs = [];
  const conn = createYatfaConnection({
    store,
    computerName: "Ada's MacBook",
    log: (e) => logs.push(e),
    clientOptions: { sleepImpl: async () => {} },
    feedOptions: FEED,
  });
  const cfg = { experimentalFeatures: { yatfaAgents: on } };
  const app = express();
  app.use(express.json());
  app.use(createYatfaRouter({ cfg, manager: conn, ...(heartbeatMs ? { heartbeatMs } : {}) }));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const open = [];
  t.after(async () => {
    for (const c of open) c.close();
    await conn.disconnect();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    await si.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { si, store, conn, cfg, logs, base, open };
}

// A tiny SSE client: parses `event:`/`data:` frames and `:` comments.
function sse(env, route = '/api/yatfa/agents/stream') {
  const rec = { status: null, headers: null, raw: '', frames: [], comments: 0, ended: false, closed: false };
  const req = http.get(`${env.base}${route}`, (res) => {
    rec.status = res.statusCode;
    rec.headers = res.headers;
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      rec.raw += chunk;
      let idx;
      while ((idx = rec.raw.indexOf('\n\n', rec.parsed ?? 0)) !== -1) {
        const block = rec.raw.slice(rec.parsed ?? 0, idx);
        rec.parsed = idx + 2;
        if (block.startsWith(':')) { rec.comments += 1; continue; }
        const ev = /^event: (.*)$/m.exec(block)?.[1];
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (ev) rec.frames.push({ event: ev, data: JSON.parse(data) });
      }
    });
    res.on('end', () => { rec.ended = true; });
    res.on('close', () => { rec.closed = true; });
  });
  req.on('error', () => { rec.closed = true; });
  rec.close = () => req.destroy();
  rec.of = (type) => rec.frames.filter((f) => f.event === type).map((f) => f.data);
  env.open.push(rec);
  return rec;
}

const subscribes = (si) => si.cableLedger.filter((e) => e.event === 'subscribe');

describe('stream route', () => {
  test('an initial snapshot, then a pushed change, reaches the SSE client', async (t) => {
    const env = await setup(t);
    const c = sse(env);
    await until(() => c.of('agents').length === 1, 'initial snapshot');

    assert.equal(c.status, 200);
    assert.match(c.headers['content-type'], /^text\/event-stream/);
    assert.equal(c.headers['cache-control'], 'no-store');
    const first = c.of('agents')[0];
    assert.equal(first.type, 'agents');
    assert.equal(first.version, STAND_IN_AGENTS_VERSION);
    assert.equal(first.projects.length, 2);
    await until(() => c.of('state').some((s) => s.state === 'live'), 'live state');

    env.si.cablePush({ version: 'v2', projects: standInAgentsFixture().slice(0, 1) });
    await until(() => c.of('agents').length === 2, 'pushed change');
    assert.equal(c.of('agents')[1].version, 'v2');
    assert.equal(c.of('agents')[1].projects.length, 1);

    // The stream and agents() agree: a pushed list is the cached one, and its
    // version is the ETag the next one-shot read sends (the stand-in answers 304
    // for its own fixture version, so agents() serves the pushed list back).
    const pushed = standInAgentsFixture().slice(0, 1);
    env.si.cablePush({ version: STAND_IN_AGENTS_VERSION, projects: pushed });
    await until(() => c.of('agents').length === 3, 'second pushed change');
    const r = await env.conn.agents();
    assert.equal(r.ok, true);
    assert.equal(r.version, STAND_IN_AGENTS_VERSION);
    assert.equal(r.projects.length, 1);
    assert.deepEqual(r.projects, c.of('agents')[2].projects);
  });

  test('a heartbeat comment is written between events', async (t) => {
    const env = await setup(t, { heartbeatMs: 20 });
    const c = sse(env);
    await until(() => c.comments >= 3, 'heartbeat comments');
    assert.equal(c.ended, false);
  });

  test('two stream clients share ONE upstream socket, which closes when both leave', async (t) => {
    const env = await setup(t);
    const a = sse(env);
    await until(() => a.of('agents').length === 1, 'first client');
    const b = sse(env);
    await until(() => b.of('agents').length === 1, 'second client handed the cached list');
    assert.equal(b.of('agents')[0].version, a.of('agents')[0].version);

    assert.equal(subscribes(env.si).length, 1);
    assert.equal(env.si.cableClientCount, 1);

    env.si.cablePush({ version: 'v3', projects: [] });
    await until(() => a.of('agents').length === 2 && b.of('agents').length === 2, 'push reaches both');

    a.close();
    await settle();
    assert.equal(env.si.cableClientCount, 1, 'one client left, socket stays');
    b.close();
    await until(() => env.si.cableClientCount === 0, 'upstream socket closed');
    assert.equal(subscribes(env.si).length, 1);
  });

  test('no credential: a single ended/disconnected frame, then the response closes', async (t) => {
    const env = await setup(t, { credential: false });
    const c = sse(env);
    await until(() => c.ended, 'stream closed');
    assert.deepEqual(c.of('ended').map((e) => e.state), ['disconnected']);
    assert.equal(c.of('agents').length, 0);
    assert.equal(env.si.ledger.length, 0);
  });

  test('revoked access ends the stream once with access_ended and keeps the credential', async (t) => {
    const env = await setup(t);
    const c = sse(env);
    await until(() => c.of('agents').length === 1, 'initial snapshot');

    env.si.script({ session: { outcome: 'access_ended', reason: 'account_inactive' } });
    env.si.cableAccessEnded('account_inactive');
    await until(() => c.ended, 'stream closed');
    const ended = c.of('ended');
    assert.equal(ended.length, 1);
    assert.equal(ended[0].state, 'access_ended');
    assert.match(ended[0].message, /no longer active/);
    assert.equal((await env.store.load()).ok, true, 'credential kept');
    const status = await env.conn.status();
    assert.equal(status.state, 'access_ended');
    await settle();
    assert.equal(env.si.cableClientCount, 0);
    assert.equal(c.of('ended').length, 1);
  });

  test('disconnect unauthorized ends the stream once with disconnected and clears the credential', async (t) => {
    const env = await setup(t);
    const c = sse(env);
    await until(() => c.of('agents').length === 1, 'initial snapshot');

    env.si.script({ session: { outcome: 'disconnected' } });
    env.si.cableAccessEnded(); // access_ended message + disconnect unauthorized
    await until(() => c.ended, 'stream closed');
    const ended = c.of('ended');
    assert.equal(ended.length, 1);
    assert.equal(ended[0].state, 'disconnected');
    assert.equal(ended[0].message, 'This computer was disconnected from yatfa — connect again.');
    const l = await env.store.load();
    assert.equal(l.ok, false, 'credential cleared');
    assert.equal((await env.conn.status()).state, 'disconnected');
    assert.deepEqual(await env.conn.agents(), { ok: false, state: 'disconnected', message: 'This computer is not connected to yatfa.' });
  });

  test('settings disconnect() ends an open stream', async (t) => {
    const env = await setup(t);
    const c = sse(env);
    await until(() => c.of('agents').length === 1, 'initial snapshot');

    const r = await env.conn.disconnect();
    assert.equal(r.hadCredential, true);
    await until(() => c.ended, 'stream closed');
    assert.deepEqual(c.of('ended').map((e) => e.state), ['disconnected']);
    await until(() => env.si.cableClientCount === 0, 'upstream socket closed');
  });

  test('a transient socket drop reconnects without an ended event', async (t) => {
    const env = await setup(t);
    const c = sse(env);
    await until(() => c.of('agents').length === 1, 'initial snapshot');

    env.si.cableDrop();
    await until(() => c.of('agents').length === 2, 'frame after reconnect');
    assert.equal(subscribes(env.si).length, 2);
    assert.equal(c.of('ended').length, 0);
    assert.equal(c.ended, false);
    assert.ok(c.of('state').some((s) => s.state === 'reconnecting'));
    assert.equal(c.of('state').at(-1).state, 'live');
  });

  test('the bearer token appears in no SSE frame, no log event and no error', async (t) => {
    const env = await setup(t);
    const c = sse(env);
    await until(() => c.of('agents').length === 1, 'initial snapshot');
    env.si.cableDrop();
    await until(() => subscribes(env.si).length === 2, 'reconnected');
    env.si.script({ session: { outcome: 'disconnected' } });
    env.si.cableAccessEnded();
    await until(() => c.ended, 'stream closed');

    assert.equal(c.raw.includes(STAND_IN_TOKEN), false);
    assert.equal(JSON.stringify(env.logs).includes(STAND_IN_TOKEN), false);
    assert.ok(env.logs.length > 0, 'the manager and feed did log');
    const status = JSON.stringify(await env.conn.status());
    assert.equal(status.includes(STAND_IN_TOKEN), false);
  });
});

describe('switch off', () => {
  test('the stream is a 404 feature_off and the manager is untouched', async (t) => {
    const env = await setup(t, { on: false });
    const c = sse(env);
    await until(() => c.closed, 'response complete');
    assert.equal(c.status, 404);
    assert.deepEqual(JSON.parse(c.raw), { error: 'feature_off' });
    assert.equal(env.si.ledger.length, 0);
    assert.equal(env.si.cableClientCount, 0);
  });

  test('a manager that is never followed opens no upstream socket', async (t) => {
    const env = await setup(t);
    await env.conn.status();
    await env.conn.check();
    await settle();
    assert.equal(subscribes(env.si).length, 0);
    assert.equal(env.si.cableClientCount, 0);
  });
});

describe('manager follow()', () => {
  test('unsubscribe is idempotent, the token is never handed to a listener, a late joiner gets the cache', async (t) => {
    const env = await setup(t);
    const a = [];
    const offA = env.conn.follow((e) => a.push(e));
    await until(() => a.some((e) => e.type === 'agents'), 'first list');

    const b = [];
    const offB = env.conn.follow((e) => b.push(e));
    assert.equal(b.find((e) => e.type === 'agents')?.version, STAND_IN_AGENTS_VERSION, 'late subscriber handed the cached list synchronously');
    assert.equal(JSON.stringify([a, b]).includes(STAND_IN_TOKEN), false);

    offA(); offA();
    offB();
    await until(() => env.si.cableClientCount === 0, 'upstream socket closed');
    assert.equal(subscribes(env.si).length, 1);
    // nothing arrives after unsubscribe
    const seen = a.length;
    env.si.cablePush({ version: 'v9', projects: [] });
    await settle();
    assert.equal(a.length, seen);
  });

  test('a throwing listener does not break the others', async (t) => {
    const env = await setup(t);
    const good = [];
    env.conn.follow(() => { throw new Error('boom'); });
    env.conn.follow((e) => good.push(e));
    await until(() => good.some((e) => e.type === 'agents'), 'list reaches the healthy listener');
  });

  test('a successful begin() that replaces a credential ends every follow', async (t) => {
    // begin() only goes ahead when the store cannot say it is connected and no
    // list has landed yet: the stream is held up at the handshake, and the store
    // reports no connection while still returning the credential to load().
    const env = await setup(t, {
      wrapStore: (real) => ({
        load: () => real.load(),
        save: (x) => real.save(x),
        clear: () => real.clear(),
        describe: async () => ({ connected: false, storage: 'none', origin: null, name: null }),
      }),
    });
    env.si.script({ cable: { outcome: 'hang' } });
    const events = [];
    env.conn.follow((e) => events.push(e));
    await until(() => env.si.ledger.some((e) => e.path === '/cable'), 'handshake attempted');

    env.si.script({ poll: { pending: 0, then: 'approved' } });
    const r = await env.conn.begin(env.si.origin);
    assert.equal(r.ok, true);
    await env.conn.idle();
    const ended = events.filter((e) => e.type === 'ended');
    assert.equal(ended.length, 1);
    assert.equal(ended[0].state, 'disconnected');
    assert.equal(events.some((e) => e.type === 'agents'), false);
  });
});
