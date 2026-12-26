// WARDEN-2248 — the yatfa connection manager against the scripted stand-in
// (src/yatfaStandIn.js) with a real temp-file credential store. Real HTTP on
// 127.0.0.1, injected clock + sleep: no real waiting beyond loopback round-trips
// (the one `hang` case uses a 100 ms request timeout).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import * as realClient from './yatfaClient.js';
import { createYatfaConnection } from './yatfaConnection.js';
import { createYatfaCredentialStore } from './yatfaCredentialStore.js';
import {
  startYatfaStandIn,
  STAND_IN_TOKEN,
  STAND_IN_DEVICE_SECRET,
  STAND_IN_CONNECTION_ID,
  STAND_IN_AGENTS_VERSION,
} from './yatfaStandIn.js';

function makeClock(start = 1_000_000) {
  let t = start;
  const sleeps = [];
  return { sleeps, now: () => t, sleepImpl: async (ms) => { sleeps.push(ms); t += ms; } };
}

async function until(cond, label = 'condition') {
  for (let i = 0; i < 2000; i += 1) {
    if (cond()) return;
    await new Promise((r) => setImmediate(r));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function setup(t, opts = {}) {
  const si = await startYatfaStandIn();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-yconn-'));
  const file = path.join(dir, 'yatfa-credential.json');
  const store = opts.store ?? createYatfaCredentialStore({ file });
  const clock = makeClock();
  const logs = [];
  const conn = createYatfaConnection({
    store,
    computerName: "Ada's MacBook",
    log: (entry) => logs.push(entry),
    now: clock.now,
    clientOptions: { sleepImpl: clock.sleepImpl, ...(opts.clientOptions ?? {}) },
    ...(opts.extra ?? {}),
  });
  t.after(async () => {
    await conn.cancel();
    await si.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { si, dir, file, store, clock, logs, conn };
}

async function connect(env) {
  env.si.script({ poll: { pending: 0, then: 'approved' } });
  const r = await env.conn.begin(env.si.origin);
  assert.equal(r.ok, true);
  await env.conn.idle();
  assert.equal((await env.conn.status()).state, 'connected');
}

describe('begin: the approve path', () => {
  test('pending twice then approved -> connected, credential stored, nothing leaked', async (t) => {
    const env = await setup(t);
    env.si.script({ poll: { pending: 2, then: 'approved' } });

    const r = await env.conn.begin(env.si.origin);
    assert.equal(r.ok, true);
    assert.equal(r.state, 'awaiting_approval');
    assert.equal(r.userCode, 'ABCD-EFGH');
    assert.match(r.approvalUrl, /\/warden\/connect\?code=/);
    assert.equal(r.expiresAt, 1_000_000 + 600_000);

    const during = await env.conn.status();
    assert.equal(during.state, 'awaiting_approval');
    assert.equal(during.userCode, 'ABCD-EFGH');

    await env.conn.idle();
    const after = await env.conn.status();
    assert.equal(after.state, 'connected');
    assert.equal(after.origin, env.si.origin);
    assert.equal(after.name, "Ada's MacBook");
    assert.equal(after.storage, 'file');
    assert.equal(after.userCode, undefined);

    const loaded = await env.store.load();
    assert.equal(loaded.ok, true);
    assert.equal(loaded.token, STAND_IN_TOKEN);
    assert.equal(loaded.origin, env.si.origin);
    assert.equal(loaded.connectionId, STAND_IN_CONNECTION_ID);
    assert.deepEqual(await env.conn.credential(), { origin: env.si.origin, token: STAND_IN_TOKEN });
    assert.equal(env.si.pollCount, 3);
    assert.deepEqual(env.clock.sleeps, [3000, 3000]);
  });

  test('a bad address returns the plain message and talks to nobody', async (t) => {
    const env = await setup(t);
    const r = await env.conn.begin('https://yatfa.com/some/path');
    assert.equal(r.ok, false);
    assert.equal(r.error, 'invalid_address');
    assert.match(r.message, /no path/);
    assert.equal(env.si.ledger.length, 0);
    assert.equal((await env.conn.status()).state, 'disconnected');
  });

  test('begin while connected is refused with already_connected and changes nothing', async (t) => {
    const env = await setup(t);
    await connect(env);
    const before = env.si.ledger.length;
    const r = await env.conn.begin(env.si.origin);
    assert.equal(r.ok, false);
    assert.equal(r.error, 'already_connected');
    assert.equal(env.si.ledger.length, before);
    assert.equal((await env.conn.credential()).token, STAND_IN_TOKEN);
  });

  test('the connect endpoint refusing (429) is reported and leaves nothing pending', async (t) => {
    const env = await setup(t);
    env.si.script({ connect: { outcome: 'too_many_requests' } });
    const r = await env.conn.begin(env.si.origin);
    assert.equal(r.ok, false);
    assert.equal(r.error, 'too_many_requests');
    assert.equal((await env.conn.status()).state, 'failed');
    assert.equal(env.si.pollCount, 0);
  });

  test('a store that cannot save ends in failed with a plain sentence and no token', async (t) => {
    const inner = createYatfaCredentialStore({ file: path.join(os.tmpdir(), 'warden-yconn-unused.json') });
    const store = {
      ...inner,
      save: async () => { throw new Error(`disk full while writing ${STAND_IN_TOKEN}`); },
    };
    const env = await setup(t, { store });
    env.si.script({ poll: { pending: 0, then: 'approved' } });
    await env.conn.begin(env.si.origin);
    await env.conn.idle();
    const s = await env.conn.status();
    assert.equal(s.state, 'failed');
    assert.equal(s.lastOutcome.kind, 'save_failed');
    assert.match(s.lastOutcome.message, /could not save/);
    assert.equal(await env.conn.credential(), null);
    assert.ok(!JSON.stringify([s, env.logs]).includes(STAND_IN_TOKEN));
  });
});

describe('begin: every other poll outcome stores nothing', () => {
  const cases = [
    ['declined', { then: 'declined' }, 'declined', /declined/],
    ['expired', { then: 'expired' }, 'expired', /start again/],
    ['already_claimed', { then: 'already_claimed' }, 'already_used', /already used.*start again/],
    ['access_ended', { then: 'access_ended', reason: 'email_unconfirmed' }, 'access_ended', /Confirm your email/],
    ['not_found', { then: 'not_found' }, 'invalid', /start again/],
  ];
  for (const [name, poll, kind, message] of cases) {
    test(name, async (t) => {
      const env = await setup(t);
      env.si.script({ poll: { pending: 1, ...poll } });
      await env.conn.begin(env.si.origin);
      await env.conn.idle();

      const s = await env.conn.status();
      assert.equal(s.state, 'disconnected');
      assert.equal(s.lastOutcome.kind, kind);
      assert.match(s.lastOutcome.message, message);
      assert.deepEqual(await env.store.load(), { ok: false, reason: 'none' });
      assert.equal(await env.conn.credential(), null);
      // single use: pending (202) + the one terminal answer, then silence
      assert.equal(env.si.pollCount, 2);
    });
  }

  test('an unreachable server mid-poll ends the attempt as failed, plainly', async (t) => {
    const env = await setup(t);
    env.si.script({ poll: { pending: 0, then: 'server_error' } });
    await env.conn.begin(env.si.origin);
    await env.conn.idle();
    const s = await env.conn.status();
    assert.equal(s.state, 'failed');
    assert.equal(s.lastOutcome.kind, 'unexpected');
  });
});

describe('begin / cancel supersession', () => {
  test('a second begin aborts the first poll loop; no further polls come from it', async (t) => {
    const gates = [];
    const sleepImpl = () => new Promise((resolve) => gates.push(resolve));
    const env = await setup(t, { clientOptions: { sleepImpl } });
    env.si.script({ poll: { pending: 1000, then: 'approved' } });

    await env.conn.begin(env.si.origin);
    await until(() => env.si.pollCount === 1, 'first poll');
    await until(() => gates.length === 1, 'first sleep');
    const firstLoop = env.conn.idle();

    const second = await env.conn.begin(env.si.origin);
    assert.equal(second.ok, true);
    await firstLoop; // the aborted loop finished without waiting for its sleep gate
    await until(() => env.si.pollCount === 2, 'second poll');
    await until(() => gates.length === 2, 'second sleep');

    // Free every sleep: only the live second loop may poll again.
    gates.forEach((g) => g());
    await until(() => env.si.pollCount === 3, 'second loop continues');
    await until(() => gates.length === 3, 'second loop sleeps again');
    for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));
    assert.equal(env.si.pollCount, 3, 'the aborted first loop never polled again');
    assert.equal((await env.conn.status()).state, 'awaiting_approval');
  });

  test('the aborted first attempt never saves a credential or overwrites the outcome', async (t) => {
    const gates = [];
    const env = await setup(t, { clientOptions: { sleepImpl: () => new Promise((r) => gates.push(r)) } });
    env.si.script({ poll: { pending: 1000, then: 'approved' } });
    await env.conn.begin(env.si.origin);
    await until(() => gates.length === 1);
    const first = env.conn.idle();
    await env.conn.cancel();
    await first;
    const s = await env.conn.status();
    assert.equal(s.state, 'disconnected');
    assert.equal(s.lastOutcome.kind, 'cancelled');
    assert.deepEqual(await env.store.load(), { ok: false, reason: 'none' });
  });

  test('a begin while the approved token is being saved is refused as already_connected, with no second attempt', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-yconn-gate-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const real = createYatfaCredentialStore({ file: path.join(dir, 'yatfa-credential.json') });
    let release;
    let saveStarted = false;
    const gate = new Promise((r) => { release = r; });
    const store = {
      load: () => real.load(),
      describe: () => real.describe(),
      clear: () => real.clear(),
      save: async (rec) => { saveStarted = true; await gate; return real.save(rec); },
    };
    const env = await setup(t, { store });
    env.si.script({ poll: { pending: 0, then: 'approved' } });
    await env.conn.begin(env.si.origin);
    await until(() => saveStarted, 'save in flight');

    const connectsBefore = env.si.requests('POST', realClient.CONNECT_PATH).length;
    let second;
    const secondP = env.conn.begin(env.si.origin).then((r) => { second = r; });
    for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));
    assert.equal(second, undefined, 'begin waits for the in-flight save rather than racing it');
    release();
    await secondP;
    await env.conn.idle();

    assert.equal(second.ok, false);
    assert.equal(second.error, 'already_connected');
    assert.equal(env.si.requests('POST', realClient.CONNECT_PATH).length, connectsBefore, 'no second connect started');
    const s = await env.conn.status();
    assert.equal(s.state, 'connected');
    assert.equal((await env.store.load()).ok, true);
    // cancel stays a no-op on a connected manager (no leaked loop to cancel)
    assert.equal((await env.conn.cancel()).state, 'connected');
  });

  test('cancel on an idle manager is a harmless no-op', async (t) => {
    const env = await setup(t);
    const r = await env.conn.cancel();
    assert.equal(r.ok, true);
    assert.equal(r.state, 'disconnected');
    assert.equal(r.lastOutcome, undefined);
  });
});

describe('check', () => {
  test('ok -> connected, name refreshed in the store', async (t) => {
    const env = await setup(t);
    env.si.script({ poll: { pending: 0, then: 'approved' } });
    await env.conn.begin(env.si.origin);
    await env.conn.idle();
    // Pretend the stored name went stale.
    const l = await env.store.load();
    await env.store.save({ origin: l.origin, token: l.token, connectionId: l.connectionId, name: 'old name' });

    const r = await env.conn.check();
    assert.equal(r.ok, true);
    assert.equal(r.state, 'connected');
    assert.equal(r.name, "Ada's MacBook");
    assert.equal(r.userName, 'Ada');
    assert.equal((await env.store.load()).name, "Ada's MacBook");
  });

  for (const outcomeName of ['invalid_token', 'disconnected']) {
    test(`${outcomeName} -> credential forgotten, state disconnected`, async (t) => {
      const env = await setup(t);
      await connect(env);
      env.si.script({ session: { outcome: outcomeName } });
      const r = await env.conn.check();
      assert.equal(r.state, 'disconnected');
      assert.match(r.message, /disconnected from yatfa — connect again/);
      assert.deepEqual(await env.store.load(), { ok: false, reason: 'none' });
      const s = await env.conn.status();
      assert.equal(s.state, 'disconnected');
      assert.match(s.lastOutcome.message, /connect again/);
    });
  }

  test('access_ended keeps the credential and reports the plain reason', async (t) => {
    const env = await setup(t);
    await connect(env);
    env.si.script({ session: { outcome: 'access_ended', reason: 'two_step_required' } });
    const r = await env.conn.check();
    assert.equal(r.state, 'access_ended');
    assert.equal(r.reason, 'two_step_required');
    assert.match(r.message, /two-step/);
    assert.equal((await env.store.load()).token, STAND_IN_TOKEN);
    const s = await env.conn.status();
    assert.equal(s.state, 'access_ended');
    assert.equal(s.origin, env.si.origin);

    // and it recovers when yatfa lets the account back in
    env.si.script({ session: { outcome: 'ok' } });
    assert.equal((await env.conn.check()).state, 'connected');
    assert.equal((await env.conn.status()).state, 'connected');
  });

  test('unreachable (server error) keeps the credential and says so, never forgets', async (t) => {
    const env = await setup(t);
    await connect(env);
    env.si.script({ session: { outcome: 'server_error' } });
    const r = await env.conn.check();
    assert.equal(r.unreachable, true);
    assert.equal(r.state, 'connected');
    assert.equal((await env.store.load()).token, STAND_IN_TOKEN);
  });

  test('unreachable (hang past the timeout) keeps the credential', async (t) => {
    const env = await setup(t, { clientOptions: { timeoutMs: 100 } });
    await connect(env);
    env.si.script({ session: { outcome: 'hang' } });
    const r = await env.conn.check();
    assert.equal(r.unreachable, true);
    assert.equal((await env.store.load()).token, STAND_IN_TOKEN);
  });

  test('unreachable (server stopped) keeps the credential', async (t) => {
    const env = await setup(t);
    await connect(env);
    await env.si.stop();
    const r = await env.conn.check();
    assert.equal(r.unreachable, true);
    assert.equal((await env.store.load()).token, STAND_IN_TOKEN);
    env.si.stop = async () => {}; // already stopped; keep the cleanup hook quiet
  });

  test('with no credential, check reports disconnected without calling yatfa', async (t) => {
    const env = await setup(t);
    const r = await env.conn.check();
    assert.equal(r.state, 'disconnected');
    assert.equal(env.si.ledger.length, 0);
  });
});

describe('disconnect', () => {
  test('stand-in up: store cleared, remoteRevoked true, DELETE carried the bearer', async (t) => {
    const env = await setup(t);
    await connect(env);
    const r = await env.conn.disconnect();
    assert.deepEqual(r, { remoteRevoked: true, hadCredential: true, cleared: true });
    assert.deepEqual(await env.store.load(), { ok: false, reason: 'none' });
    assert.equal(await env.conn.credential(), null);
    assert.equal((await env.conn.status()).state, 'disconnected');
    assert.equal(env.si.requests('DELETE', '/warden/api/session').length, 1);
  });

  test('stand-in down: store still cleared, remoteRevoked false with the Integrations hint', async (t) => {
    const env = await setup(t);
    await connect(env);
    await env.si.stop();
    const r = await env.conn.disconnect();
    assert.equal(r.remoteRevoked, false);
    assert.equal(r.cleared, true);
    assert.deepEqual(await env.store.load(), { ok: false, reason: 'none' });
    assert.match((await env.conn.status()).lastOutcome.message, /Integrations tab/);
    env.si.stop = async () => {};
  });

  test('with nothing stored it reports hadCredential false and does not call yatfa', async (t) => {
    const env = await setup(t);
    const r = await env.conn.disconnect();
    assert.deepEqual(r, { remoteRevoked: false, hadCredential: false, cleared: true });
    assert.equal(env.si.ledger.length, 0);
  });

  test('disconnect during a pending attempt cancels it', async (t) => {
    const gates = [];
    const env = await setup(t, { clientOptions: { sleepImpl: () => new Promise((r) => gates.push(r)) } });
    env.si.script({ poll: { pending: 1000, then: 'approved' } });
    await env.conn.begin(env.si.origin);
    await until(() => gates.length === 1);
    await env.conn.disconnect();
    await env.conn.idle();
    assert.equal((await env.conn.status()).state, 'disconnected');
    assert.deepEqual(await env.store.load(), { ok: false, reason: 'none' });
  });
});

describe('an unreadable stored record', () => {
  test('is reported as unreadable, left in place, and never treated as connected', async (t) => {
    const env = await setup(t);
    fs.writeFileSync(env.file, '{not json');
    const s = await env.conn.status();
    assert.equal(s.state, 'unreadable');
    assert.equal(fs.readFileSync(env.file, 'utf8'), '{not json');
    assert.equal((await env.conn.check()).state, 'unreadable');
    assert.equal(await env.conn.credential(), null);
    assert.equal(env.si.ledger.length, 0);
  });
});

describe('credential rules', () => {
  test('canary: after the full flow no status, log argument or lastOutcome holds the token or device secret', async (t) => {
    const env = await setup(t);
    const seen = [];
    const snap = async () => seen.push(JSON.stringify(await env.conn.status()));

    env.si.script({ poll: { pending: 1, then: 'approved' } });
    seen.push(JSON.stringify(await env.conn.begin(env.si.origin)));
    await snap();
    await env.conn.idle();
    await snap();
    seen.push(JSON.stringify(await env.conn.check()));
    env.si.script({ session: { outcome: 'access_ended', reason: 'account_inactive' } });
    seen.push(JSON.stringify(await env.conn.check()));
    await snap();
    env.si.script({ session: { outcome: 'invalid_token' } });
    seen.push(JSON.stringify(await env.conn.check()));
    await snap();
    // a declined attempt, a reconnect, a disconnect
    env.si.script({ poll: { pending: 0, then: 'declined' } });
    await env.conn.begin(env.si.origin);
    await env.conn.idle();
    await snap();
    env.si.script({ poll: { pending: 0, then: 'approved' }, session: { outcome: 'ok' } });
    await env.conn.begin(env.si.origin);
    await env.conn.idle();
    seen.push(JSON.stringify(await env.conn.disconnect()));
    await snap();

    const everything = JSON.stringify([seen, env.logs]);
    assert.ok(env.logs.length > 0, 'the manager and client did log');
    assert.ok(!everything.includes(STAND_IN_TOKEN), 'token leaked');
    assert.ok(!everything.includes(STAND_IN_DEVICE_SECRET), 'device secret leaked');
    assert.ok(!everything.includes('wdn_'), 'a wdn_ value leaked');
    assert.ok(!everything.includes('Bearer'), 'an Authorization value leaked');
  });

  test('the bearer reaches the stand-in only on /warden/api/session, and not after a redirect', async (t) => {
    const env = await setup(t);
    const other = await startYatfaStandIn();
    t.after(() => other.stop());
    env.si.redirectTo = other.origin;

    await connect(env);
    await env.conn.check();
    env.si.script({ session: { outcome: 'redirect' } });
    const redirected = await env.conn.check(); // refused, never followed
    assert.equal(redirected.unreachable, false);
    assert.equal((await env.store.load()).token, STAND_IN_TOKEN, 'a redirect does not forget the credential');
    env.si.script({ session: { outcome: 'ok' } });
    await env.conn.disconnect();

    for (const entry of env.si.ledger) {
      if (entry.path === realClient.SESSION_PATH) {
        assert.equal(entry.authorization, `Bearer ${STAND_IN_TOKEN}`, `${entry.method} ${entry.path}`);
      } else {
        assert.equal(entry.authorization, null, `${entry.method} ${entry.path} must carry no bearer`);
      }
    }
    assert.ok(env.si.requests('GET', realClient.SESSION_PATH).length === 2);
    assert.equal(other.ledger.length, 0, 'nothing was sent to the redirect target');
  });
});

describe('agents (WARDEN-2262)', () => {
  const agentsReads = (env) => env.si.requests('GET', '/warden/api/agents');

  test('no credential -> disconnected, nobody contacted', async (t) => {
    const env = await setup(t);
    const r = await env.conn.agents();
    assert.equal(r.ok, false);
    assert.equal(r.state, 'disconnected');
    assert.equal(typeof r.message, 'string');
    assert.equal(env.si.ledger.length, 0);
  });

  test('connected -> the normalized list and version; the second read sends the version and serves the cache on 304', async (t) => {
    const env = await setup(t);
    await connect(env);
    const first = await env.conn.agents();
    assert.equal(first.ok, true);
    assert.equal(first.state, 'connected');
    assert.equal(first.version, STAND_IN_AGENTS_VERSION);
    assert.equal(first.projects.length, 2);
    assert.equal(first.stale, undefined);

    const second = await env.conn.agents();
    assert.deepEqual(second, first);
    const reads = agentsReads(env);
    assert.equal(reads.length, 2);
    assert.equal(reads[1].authorization, `Bearer ${STAND_IN_TOKEN}`);

    // a changed version replaces the cache
    env.si.script({ agents: { outcome: 'ok', version: 'v2', projects: [] } });
    const third = await env.conn.agents();
    assert.equal(third.version, 'v2');
    assert.deepEqual(third.projects, []);
  });

  test('401 forget clears the store and the cache', async (t) => {
    const env = await setup(t);
    await connect(env);
    await env.conn.agents();
    env.si.script({ agents: { outcome: 'disconnected' } });
    const r = await env.conn.agents();
    assert.equal(r.ok, false);
    assert.equal(r.state, 'disconnected');
    assert.match(r.message, /disconnected/);
    assert.equal((await env.store.load()).ok, false);
    assert.equal((await env.conn.status()).state, 'disconnected');
    assert.equal(r.projects, undefined);
  });

  test('access_ended keeps the credential, sets the state, returns the plain message and no list', async (t) => {
    const env = await setup(t);
    await connect(env);
    await env.conn.agents();
    env.si.script({ agents: { outcome: 'access_ended', reason: 'email_unconfirmed' } });
    const r = await env.conn.agents();
    assert.equal(r.ok, false);
    assert.equal(r.state, 'access_ended');
    assert.equal(r.reason, 'email_unconfirmed');
    assert.match(r.message, /Confirm your email/);
    assert.equal(r.projects, undefined);
    assert.equal((await env.store.load()).ok, true);
    assert.equal((await env.conn.status()).state, 'access_ended');
  });

  test('unreachable keeps the credential and serves the last good list as stale', async (t) => {
    const env = await setup(t);
    await connect(env);
    const good = await env.conn.agents();
    env.si.script({ agents: { outcome: 'server_error' } });
    const r = await env.conn.agents();
    assert.equal(r.ok, false);
    assert.equal(r.unreachable, true);
    assert.equal(r.stale, true);
    assert.equal(r.state, 'connected');
    assert.equal(r.version, good.version);
    assert.deepEqual(r.projects, good.projects);
    assert.equal((await env.store.load()).ok, true);
  });

  test('unreachable with no earlier list has no list and is not stale', async (t) => {
    const env = await setup(t);
    await connect(env);
    env.si.script({ agents: { outcome: 'server_error' } });
    const r = await env.conn.agents();
    assert.equal(r.ok, false);
    assert.equal(r.unreachable, true);
    assert.equal(r.stale, undefined);
    assert.equal(r.projects, undefined);
    assert.equal((await env.store.load()).ok, true);
  });

  test('a refused redirect changes nothing and does not forget', async (t) => {
    const env = await setup(t);
    await connect(env);
    const other = await startYatfaStandIn();
    t.after(() => other.stop());
    env.si.redirectTo = other.origin;
    env.si.script({ agents: { outcome: 'redirect' } });
    const r = await env.conn.agents();
    assert.equal(r.ok, false);
    assert.equal(r.unreachable, false);
    assert.equal(r.state, 'connected');
    assert.equal(other.ledger.length, 0);
    assert.equal((await env.store.load()).ok, true);
  });

  test('the cache is dropped after disconnect: a new connection starts with a full read', async (t) => {
    const env = await setup(t);
    await connect(env);
    await env.conn.agents();
    await env.conn.disconnect();
    assert.equal((await env.conn.agents()).state, 'disconnected');

    await connect(env);
    const before = agentsReads(env).length;
    const r = await env.conn.agents();
    assert.equal(r.ok, true);
    const last = agentsReads(env).at(-1);
    assert.equal(agentsReads(env).length, before + 1);
    // a fresh 200, not a 304 answered from a stale cache: nothing was conditional
    assert.equal(last.path, '/warden/api/agents');
    env.si.script({ agents: { outcome: 'server_error' } });
    const down = await env.conn.agents();
    assert.equal(down.stale, true); // proves the post-reconnect read repopulated the cache
  });

  test('a cache from another origin is never served or sent as a version', async (t) => {
    const env = await setup(t);
    await connect(env);
    await env.conn.agents();
    // swap the stored credential to a different origin (same host, other port)
    const other = await startYatfaStandIn();
    t.after(() => other.stop());
    await env.store.save({ origin: other.origin, token: STAND_IN_TOKEN, connectionId: 'c', name: 'n' });
    other.script({ agents: { outcome: 'server_error' } });
    const r = await env.conn.agents();
    assert.equal(r.unreachable, true);
    assert.equal(r.stale, undefined);
    assert.equal(r.projects, undefined);
  });

  test('the token appears in no result and no log entry', async (t) => {
    const env = await setup(t);
    await connect(env);
    const results = [await env.conn.agents(), await env.conn.agents()];
    for (const outcome of ['access_ended', 'server_error', 'disconnected']) {
      env.si.script({ agents: { outcome } });
      results.push(await env.conn.agents());
    }
    assert.ok(!JSON.stringify(results).includes(STAND_IN_TOKEN));
    assert.ok(!JSON.stringify(env.logs).includes(STAND_IN_TOKEN));
  });
});
