// WARDEN-2256 — the gated /api/yatfa routes against the scripted stand-in
// (src/yatfaStandIn.js) with a real connection manager and a temp-file store.
// Real HTTP on loopback; no real network.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

import { createYatfaConnection } from './yatfaConnection.js';
import { createYatfaCredentialStore } from './yatfaCredentialStore.js';
import { createYatfaRouter } from './yatfaRoutes.js';
import { startYatfaStandIn, STAND_IN_TOKEN, STAND_IN_DEVICE_SECRET } from './yatfaStandIn.js';

async function listen(app) {
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

async function setup(t, { on = true, manager } = {}) {
  const si = await startYatfaStandIn();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-yroutes-'));
  const store = createYatfaCredentialStore({ file: path.join(dir, 'yatfa-credential.json') });
  const conn = manager ?? createYatfaConnection({
    store,
    computerName: "Ada's MacBook",
    clientOptions: { sleepImpl: async () => {} },
  });
  const cfg = { experimentalFeatures: { yatfaAgents: on } };
  const app = express();
  app.use(express.json());
  app.use(createYatfaRouter({ cfg, manager: conn }));
  const { server, base } = await listen(app);
  const seen = [];
  const call = async (method, route, body) => {
    const res = await fetch(`${base}${route}`, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    seen.push(text);
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
  t.after(async () => {
    if (conn.cancel) await conn.cancel();
    await new Promise((r) => server.close(r));
    await si.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { si, cfg, conn, call, seen };
}

const ROUTES = [
  ['GET', '/api/yatfa/status'],
  ['GET', '/api/yatfa/agents'],
  ['POST', '/api/yatfa/connect'],
  ['POST', '/api/yatfa/cancel'],
  ['POST', '/api/yatfa/check'],
  ['POST', '/api/yatfa/disconnect'],
];

describe('switch off', () => {
  test('every route is a uniform 404 feature_off and the manager is never touched', async (t) => {
    const calls = [];
    const manager = new Proxy({}, { get: (_o, name) => (...a) => { calls.push(name); return {}; } });
    const env = await setup(t, { on: false, manager });
    for (const [method, route] of ROUTES) {
      const r = await env.call(method, route, method === 'POST' ? { address: env.si.origin } : undefined);
      assert.equal(r.status, 404, route);
      assert.deepEqual(r.json, { error: 'feature_off' }, route);
    }
    assert.deepEqual(calls, []);
    assert.equal(env.si.ledger.length, 0);
  });

  test('the switch is read per request: flipping cfg in place turns the routes on and off', async (t) => {
    const env = await setup(t, { on: false });
    assert.equal((await env.call('GET', '/api/yatfa/status')).status, 404);
    env.cfg.experimentalFeatures.yatfaAgents = true;
    const on = await env.call('GET', '/api/yatfa/status');
    assert.equal(on.status, 200);
    assert.equal(on.json.state, 'disconnected');
    env.cfg.experimentalFeatures.yatfaAgents = false;
    assert.equal((await env.call('GET', '/api/yatfa/status')).status, 404);
  });
});

describe('switch on', () => {
  test('connect via the stand-in approves; status reports connected; disconnect round-trips; nothing leaks', async (t) => {
    const env = await setup(t);
    env.si.script({ poll: { pending: 1, then: 'approved' } });

    const c = await env.call('POST', '/api/yatfa/connect', { address: env.si.origin });
    assert.equal(c.status, 200);
    assert.equal(c.json.state, 'awaiting_approval');
    assert.equal(c.json.userCode, 'ABCD-EFGH');
    assert.equal((await env.call('GET', '/api/yatfa/status')).json.state, 'awaiting_approval');

    await env.conn.idle();
    const s = await env.call('GET', '/api/yatfa/status');
    assert.equal(s.status, 200);
    assert.equal(s.json.state, 'connected');
    assert.equal(s.json.origin, env.si.origin);

    const chk = await env.call('POST', '/api/yatfa/check');
    assert.equal(chk.status, 200);
    assert.equal(chk.json.state, 'connected');

    // second connect while connected -> 409 already_connected
    const again = await env.call('POST', '/api/yatfa/connect', { address: env.si.origin });
    assert.equal(again.status, 409);
    assert.equal(again.json.error, 'already_connected');

    const d = await env.call('POST', '/api/yatfa/disconnect');
    assert.equal(d.status, 200);
    assert.equal(d.json.hadCredential, true);
    assert.equal((await env.call('GET', '/api/yatfa/status')).json.state, 'disconnected');

    for (const body of env.seen) {
      assert.ok(!body.includes(STAND_IN_TOKEN), 'token leaked');
      assert.ok(!body.includes(STAND_IN_DEVICE_SECRET), 'device secret leaked');
      assert.ok(!/wdn_/.test(body), 'wdn_ string leaked');
    }
  });

  for (const [then, kind, pattern] of [
    ['declined', 'declined', /declined/],
    ['expired', 'expired', /expired/],
    ['already_claimed', 'already_used', /already used/],
  ]) {
    test(`a ${then} outcome surfaces the manager's plain message`, async (t) => {
      const env = await setup(t);
      env.si.script({ poll: { pending: 0, then } });
      assert.equal((await env.call('POST', '/api/yatfa/connect', { address: env.si.origin })).status, 200);
      await env.conn.idle();
      const s = await env.call('GET', '/api/yatfa/status');
      assert.equal(s.json.state, 'disconnected');
      assert.equal(s.json.lastOutcome.kind, kind);
      assert.match(s.json.lastOutcome.message, pattern);
      assert.ok(!/wdn_/.test(JSON.stringify(s.json)));
    });
  }

  test('cancel while awaiting approval round-trips to disconnected', async (t) => {
    const env = await setup(t);
    env.si.script({ poll: { pending: 1000, then: 'approved' } });
    assert.equal((await env.call('POST', '/api/yatfa/connect', { address: env.si.origin })).status, 200);
    const c = await env.call('POST', '/api/yatfa/cancel');
    assert.equal(c.status, 200);
    assert.equal(c.json.ok, true);
    assert.equal(c.json.state, 'disconnected');
    assert.equal(c.json.lastOutcome.kind, 'cancelled');
  });

  test('an invalid address is a 400 and talks to nobody', async (t) => {
    const env = await setup(t);
    const r = await env.call('POST', '/api/yatfa/connect', { address: 'https://yatfa.com/some/path' });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, 'invalid_address');
    assert.match(r.json.message, /no path/);
    const missing = await env.call('POST', '/api/yatfa/connect', {});
    assert.equal(missing.status, 400);
    assert.equal(missing.json.error, 'invalid_address');
    assert.equal(env.si.ledger.length, 0);
  });

  test('a transport failure on begin is a 502 with the manager message', async (t) => {
    const env = await setup(t);
    env.si.script({ connect: { outcome: 'server_error' } });
    const r = await env.call('POST', '/api/yatfa/connect', { address: env.si.origin });
    assert.equal(r.status, 502);
    assert.equal(r.json.ok, false);
    assert.equal(typeof r.json.message, 'string');
  });

  test('check with no credential says so; an unexpected manager throw is a fixed 500', async (t) => {
    const env = await setup(t);
    const r = await env.call('POST', '/api/yatfa/check');
    assert.equal(r.status, 200);
    assert.equal(r.json.state, 'disconnected');

    const boom = await setup(t, { manager: { status: async () => { throw new Error(`secret ${STAND_IN_TOKEN}`); } } });
    const b = await boom.call('GET', '/api/yatfa/status');
    assert.equal(b.status, 500);
    assert.ok(!JSON.stringify(b.json).includes(STAND_IN_TOKEN));
  });
});

describe('GET /api/yatfa/agents (WARDEN-2262)', () => {
  async function connected(t) {
    const env = await setup(t);
    env.si.script({ poll: { pending: 0, then: 'approved' } });
    assert.equal((await env.call('POST', '/api/yatfa/connect', { address: env.si.origin })).status, 200);
    await env.conn.idle();
    return env;
  }

  test('while the switch is off the route is a 404 feature_off and the stand-in is never contacted', async (t) => {
    const env = await setup(t, { on: false });
    const r = await env.call('GET', '/api/yatfa/agents');
    assert.equal(r.status, 404);
    assert.deepEqual(r.json, { error: 'feature_off' });
    assert.equal(env.si.ledger.length, 0);
  });

  test('disconnected -> 200 with ok:false and a plain message', async (t) => {
    const env = await setup(t);
    const r = await env.call('GET', '/api/yatfa/agents');
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, false);
    assert.equal(r.json.state, 'disconnected');
    assert.equal(env.si.requests('GET', '/warden/api/agents').length, 0);
  });

  test('connected -> 200 with the version and the grouped list; a repeat is served from the cache', async (t) => {
    const env = await connected(t);
    const r = await env.call('GET', '/api/yatfa/agents');
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.state, 'connected');
    assert.equal(typeof r.json.version, 'string');
    assert.deepEqual(r.json.projects.map((p) => p.name), ['Acme', 'Zed']);
    assert.equal(r.json.projects[0].agents[0].container_name, 'acme-worker-2');
    assert.deepEqual(r.json.projects[1].agents, []);

    const again = await env.call('GET', '/api/yatfa/agents');
    assert.deepEqual(again.json, r.json);
    assert.equal(env.si.requests('GET', '/warden/api/agents').length, 2);
  });

  test('refusals surface as plain messages; no response or stored body contains a wdn_ token', async (t) => {
    const env = await connected(t);
    await env.call('GET', '/api/yatfa/agents');
    env.si.script({ agents: { outcome: 'access_ended', reason: 'account_inactive' } });
    const ended = await env.call('GET', '/api/yatfa/agents');
    assert.equal(ended.status, 200);
    assert.equal(ended.json.state, 'access_ended');
    env.si.script({ agents: { outcome: 'server_error' } });
    const down = await env.call('GET', '/api/yatfa/agents');
    assert.equal(down.json.unreachable, true);
    assert.equal(down.json.stale, true);
    env.si.script({ agents: { outcome: 'invalid_token' } });
    const gone = await env.call('GET', '/api/yatfa/agents');
    assert.equal(gone.json.state, 'disconnected');
    assert.equal((await env.call('GET', '/api/yatfa/status')).json.state, 'disconnected');

    assert.ok(env.seen.length > 5);
    for (const body of env.seen) {
      assert.ok(!body.includes(STAND_IN_TOKEN), 'token leaked');
      assert.ok(!body.includes(STAND_IN_DEVICE_SECRET), 'device secret leaked');
      assert.ok(!/wdn_/.test(body), 'wdn_ string leaked');
      assert.ok(!/authorization|bearer/i.test(body), 'authorization value leaked');
    }
  });

  test('an unexpected manager throw is a fixed 500 with no error text', async (t) => {
    const boom = await setup(t, { manager: { agents: async () => { throw new Error(`secret ${STAND_IN_TOKEN}`); } } });
    const b = await boom.call('GET', '/api/yatfa/agents');
    assert.equal(b.status, 500);
    assert.ok(!JSON.stringify(b.json).includes(STAND_IN_TOKEN));
  });
});
