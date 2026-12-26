// WARDEN-2266: the live agents feed (contract 6.2) against the 127.0.0.1 stand-in.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { openAgentsFeed } from './yatfaFeed.js';
import { startYatfaStandIn, STAND_IN_TOKEN, standInAgentsFixture, STAND_IN_AGENTS_VERSION } from './yatfaStandIn.js';

const FAST = { initialMs: 10, maxMs: 40, factor: 2, jitter: 0 };

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

async function standIn() {
  const si = await startYatfaStandIn();
  cleanups.push(() => si.stop());
  return si;
}

function until(predicate, label, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      let v;
      try { v = predicate(); } catch { v = false; }
      if (v) return resolve(v);
      if (Date.now() - started > timeoutMs) return reject(new Error(`timed out waiting for ${label}`));
      setTimeout(tick, 5);
    };
    tick();
  });
}

const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms));

function openFeed(si, extra = {}) {
  const rec = { agents: [], ended: [], states: [], logs: [] };
  const feed = openAgentsFeed(si.origin, extra.token ?? STAND_IN_TOKEN, {
    onAgents: (b) => rec.agents.push(b),
    onEnded: (e) => rec.ended.push(e),
    onState: (s) => rec.states.push(s),
    log: (e) => rec.logs.push(e),
    backoff: FAST,
    silenceMs: 2000,
    ...extra.opts,
  });
  cleanups.push(() => feed.close());
  rec.feed = feed;
  return rec;
}

const handshakes = (si) => si.ledger.filter((e) => e.path === '/cable');

test('delivers the initial agents frame, normalised, and goes live', async () => {
  const si = await standIn();
  si.script({ cable: { outcome: 'ok', pingMs: 50 } });
  const rec = openFeed(si);
  await until(() => rec.agents.length === 1, 'first agents frame');

  assert.equal(rec.agents[0].version, STAND_IN_AGENTS_VERSION);
  assert.equal(rec.agents[0].projects.length, 2);
  assert.deepEqual(rec.agents[0].projects[1].agents, []);
  const [worker, planner] = rec.agents[0].projects[0].agents;
  assert.equal(worker.running, true);
  assert.equal(planner.liveness, 'unknown');
  assert.equal(planner.waiting_for_person, true);
  assert.deepEqual(rec.states.slice(0, 2), ['connecting', 'live']);
  assert.deepEqual(si.cableLedger.map((e) => e.event), ['welcome', 'subscribe']);
  assert.equal(JSON.parse(si.cableLedger[1].identifier).channel, 'WardenAgentsChannel');
  assert.equal(handshakes(si).length, 1);
  assert.equal(handshakes(si)[0].authorization, `Bearer ${STAND_IN_TOKEN}`);
});

test('delivers a changed frame and a requested snapshot', async () => {
  const si = await standIn();
  const rec = openFeed(si);
  await until(() => rec.agents.length === 1, 'first frame');

  const changed = standInAgentsFixture().slice(0, 1);
  si.cablePush({ version: 'v2', projects: changed });
  await until(() => rec.agents.length === 2, 'changed frame');
  assert.equal(rec.agents[1].version, 'v2');
  assert.equal(rec.agents[1].projects.length, 1);

  assert.equal(rec.feed.snapshot(), true);
  await until(() => rec.agents.length === 3, 'snapshot frame');
  assert.equal(si.cableLedger.filter((e) => e.event === 'snapshot').length, 1);
});

test('snapshot() is a no-op before the subscription is confirmed and after close', async () => {
  const si = await standIn();
  const rec = openFeed(si);
  assert.equal(rec.feed.snapshot(), false);
  await until(() => rec.agents.length === 1, 'first frame');
  rec.feed.close();
  assert.equal(rec.feed.snapshot(), false);
});

test('ignores unknown frames, unknown fields and malformed frames without throwing', async () => {
  const si = await standIn();
  const rec = openFeed(si);
  await until(() => rec.agents.length === 1, 'first frame');

  si.cableRaw('not json at all');
  si.cableRaw('[1,2,3]');
  si.cableRaw(JSON.stringify({ type: 'something_new', x: 1 }));
  si.cableRaw(JSON.stringify({ identifier: 'x', message: { type: 'future_kind', y: 2 } }));
  si.cableRaw(JSON.stringify({ identifier: 'x', message: { type: 'agents', version: 7, projects: 'nope' } }));
  si.cableRaw(JSON.stringify({
    identifier: 'x',
    message: {
      type: 'agents', version: 'v9', extra_top: true,
      projects: [{ id: 'p1', name: 'P', prefix: 'P', surprise: 1, agents: [{ id: 'a1', name: 'n', liveness: 'alive', extra: 1 }, { nope: true }] }],
    },
  }));
  await until(() => rec.agents.length === 2, 'the one valid frame');
  assert.deepEqual(rec.agents[1], {
    version: 'v9',
    projects: [{
      id: 'p1', name: 'P', prefix: 'P',
      agents: [{
        id: 'a1', name: 'n', container_name: null, role: null, project_id: null, project_name: null,
        host: null, running: true, liveness: 'alive', waiting_for_person: false,
      }],
    }],
  });
  await settle();
  assert.equal(rec.agents.length, 2);
  assert.equal(rec.ended.length, 0);
  assert.equal(rec.states.at(-1), 'live');
});

test('reconnects after a scripted drop with a fresh subscribe', async () => {
  const si = await standIn();
  const rec = openFeed(si);
  await until(() => rec.agents.length === 1, 'first frame');

  si.cableDrop();
  await until(() => rec.agents.length === 2, 'frame after reconnect');
  assert.equal(handshakes(si).length, 2);
  assert.equal(si.cableLedger.filter((e) => e.event === 'subscribe').length, 2);
  assert.deepEqual(rec.states, ['connecting', 'live', 'reconnecting', 'reconnecting', 'live']);
  assert.equal(rec.ended.length, 0);
});

test('a silent socket (no pings) is treated as dead and reconnected', async () => {
  const si = await standIn();
  si.script({ cable: { outcome: 'ok', pingMs: 0 } });
  const rec = openFeed(si, { opts: { silenceMs: 150 } });
  await until(() => handshakes(si).length >= 2, 'a reconnect after silence');
  assert.ok(rec.logs.some((e) => e.event === 'yatfa_feed_silent'));
  assert.equal(rec.ended.length, 0);
});

test('regular pings keep a quiet socket alive', async () => {
  const si = await standIn();
  si.script({ cable: { outcome: 'ok', pingMs: 40 } });
  const rec = openFeed(si, { opts: { silenceMs: 200 } });
  await until(() => rec.agents.length === 1, 'first frame');
  await settle(500);
  assert.equal(handshakes(si).length, 1);
});

test('back-off grows exponentially up to the cap', async () => {
  const si = await standIn();
  si.script({ cable: { outcome: 'server_error' } });
  const rec = openFeed(si);
  await until(() => rec.logs.filter((e) => e.event === 'yatfa_feed_reconnect').length >= 5, 'five reconnects');
  const delays = rec.logs.filter((e) => e.event === 'yatfa_feed_reconnect').map((e) => e.delayMs).slice(0, 5);
  assert.deepEqual(delays, [10, 20, 40, 40, 40]);
  assert.equal(rec.ended.length, 0);
});

test('access_ended: exactly one onEnded, no reconnect (access_ended after the 4.2 check)', async () => {
  const si = await standIn();
  si.script({ session: { outcome: 'access_ended', reason: 'two_step_required' } });
  const rec = openFeed(si);
  await until(() => rec.agents.length === 1, 'first frame');

  si.cableAccessEnded('two_step_required');
  await until(() => rec.ended.length === 1, 'onEnded');
  assert.equal(rec.ended[0].status, 'access_ended');
  assert.equal(rec.ended[0].reason, 'two_step_required');
  assert.match(rec.ended[0].message, /two-step/i);
  assert.equal(rec.states.at(-1), 'ended');

  await settle(300);
  assert.equal(rec.ended.length, 1);
  assert.equal(handshakes(si).length, 1);
  assert.equal(si.requests('GET', '/warden/api/session').length, 1);
  assert.equal(si.requests('GET', '/warden/api/session')[0].authorization, `Bearer ${STAND_IN_TOKEN}`);
});

test('access_ended message for a disconnected credential resolves to forget', async () => {
  const si = await standIn();
  si.script({ session: { outcome: 'disconnected' } });
  const rec = openFeed(si);
  await until(() => rec.agents.length === 1, 'first frame');
  si.cableAccessEnded('disconnected');
  await until(() => rec.ended.length === 1, 'onEnded');
  assert.equal(rec.ended[0].status, 'forget');
  assert.equal(rec.ended[0].reason, 'disconnected');
  await settle(200);
  assert.equal(handshakes(si).length, 1);
});

for (const [cable, label] of [['unauthorized', 'disconnect frame'], ['handshake_401', 'HTTP 401 handshake'], ['handshake_403', 'HTTP 403 handshake']]) {
  test(`${label}: checkSession decides forget`, async () => {
    const si = await standIn();
    si.script({ cable: { outcome: cable }, session: { outcome: 'invalid_token' } });
    const rec = openFeed(si);
    await until(() => rec.ended.length === 1, 'onEnded');
    assert.equal(rec.ended[0].status, 'forget');
    assert.equal(rec.ended[0].reason, 'invalid_token');
    await settle(200);
    assert.equal(rec.ended.length, 1);
    assert.equal(handshakes(si).length, 1);
    assert.equal(si.requests('GET', '/warden/api/session').length, 1);
  });

  test(`${label}: checkSession decides access_ended`, async () => {
    const si = await standIn();
    si.script({ cable: { outcome: cable }, session: { outcome: 'access_ended', reason: 'account_inactive' } });
    const rec = openFeed(si);
    await until(() => rec.ended.length === 1, 'onEnded');
    assert.equal(rec.ended[0].status, 'access_ended');
    assert.equal(rec.ended[0].reason, 'account_inactive');
    await settle(200);
    assert.equal(handshakes(si).length, 1);
  });
}

test('a wrong bearer is refused by the cable as unauthorized', async () => {
  const si = await standIn();
  si.script({ session: { outcome: 'invalid_token' } });
  const rec = openFeed(si, { token: 'wdn_not_the_right_one' });
  await until(() => rec.ended.length === 1, 'onEnded');
  assert.equal(rec.ended[0].status, 'forget');
  assert.equal(rec.agents.length, 0);
});

test('an unreachable session check is a transient drop: keeps retrying, then recovers', async () => {
  const si = await standIn();
  si.script({ cable: { outcome: 'handshake_401' }, session: { outcome: 'server_error' } });
  const rec = openFeed(si);
  await until(() => handshakes(si).length >= 3, 'repeated attempts');
  assert.equal(rec.ended.length, 0);

  si.script({ cable: { outcome: 'ok' } });
  await until(() => rec.agents.length === 1, 'recovered frame');
  assert.equal(rec.ended.length, 0);
  assert.equal(rec.states.at(-1), 'live');
});

test('a redirected handshake is never followed: refused_redirect, second origin untouched', async () => {
  const si = await standIn();
  const other = await standIn();
  si.redirectTo = other.origin;
  si.script({ cable: { outcome: 'redirect' } });
  const rec = openFeed(si);
  await until(() => rec.ended.length === 1, 'onEnded');
  assert.equal(rec.ended[0].status, 'refused_redirect');
  await settle(250);
  assert.equal(other.ledger.length, 0);
  assert.equal(handshakes(si).length, 1);
  assert.equal(rec.ended.length, 1);
});

test('close() stops reconnecting and is idempotent', async () => {
  const si = await standIn();
  const rec = openFeed(si);
  await until(() => rec.agents.length === 1, 'first frame');

  rec.feed.close();
  rec.feed.close();
  si.cableDrop();
  await settle(300);
  assert.equal(handshakes(si).length, 1);
  assert.equal(rec.ended.length, 0);
  assert.equal(rec.states.filter((s) => s === 'ended').length, 1);
  await until(() => si.cableClientCount === 0, 'socket released');
});

test('close() during a pending reconnect cancels it', async () => {
  const si = await standIn();
  si.script({ cable: { outcome: 'server_error' } });
  const rec = openFeed(si, { opts: { backoff: { initialMs: 200, maxMs: 200, factor: 1, jitter: 0 } } });
  await until(() => rec.logs.some((e) => e.event === 'yatfa_feed_reconnect'), 'a scheduled reconnect');
  rec.feed.close();
  await settle(400);
  assert.equal(handshakes(si).length, 1);
});

test('missing token and invalid origin end the feed without a socket', async () => {
  const si = await standIn();
  const noToken = openFeed(si, { token: '' });
  await until(() => noToken.ended.length === 1, 'onEnded for missing token');
  assert.equal(noToken.ended[0].status, 'forget');
  assert.equal(handshakes(si).length, 0);

  const ended = [];
  const bad = openAgentsFeed('ftp://nope', STAND_IN_TOKEN, { onEnded: (e) => ended.push(e) });
  cleanups.push(() => bad.close());
  await until(() => ended.length === 1, 'onEnded for invalid origin');
  assert.equal(ended[0].status, 'invalid_origin');
});

test('a throwing consumer callback does not break the feed', async () => {
  const si = await standIn();
  let calls = 0;
  const feed = openAgentsFeed(si.origin, STAND_IN_TOKEN, {
    onAgents: () => { calls += 1; throw new Error('consumer bug'); },
    onState: () => { throw new Error('consumer bug'); },
    backoff: FAST,
  });
  cleanups.push(() => feed.close());
  await until(() => calls === 1, 'first frame');
  si.cablePush({ version: 'v2', projects: [] });
  await until(() => calls === 2, 'second frame');
});

test('the token never appears in the handshake URL, log events, or reported messages', async () => {
  const si = await standIn();
  const results = [];
  for (const [cable, session] of [
    ['ok', { outcome: 'ok' }],
    ['unauthorized', { outcome: 'invalid_token' }],
    ['handshake_403', { outcome: 'access_ended', reason: 'account_inactive' }],
    ['server_error', { outcome: 'ok' }],
  ]) {
    si.script({ cable: { outcome: cable }, session });
    const rec = openFeed(si);
    await settle(250);
    rec.feed.close();
    results.push(rec);
  }
  for (const rec of results) {
    assert.ok(!JSON.stringify(rec.logs).includes(STAND_IN_TOKEN));
    assert.ok(!JSON.stringify(rec.ended).includes(STAND_IN_TOKEN));
    assert.ok(!JSON.stringify(rec.agents).includes(STAND_IN_TOKEN));
    assert.ok(!JSON.stringify(rec.logs).toLowerCase().includes('bearer'));
  }
  for (const e of handshakes(si)) {
    assert.equal(e.path, '/cable');
    assert.ok(!e.path.includes(STAND_IN_TOKEN));
    assert.equal(e.authorization, `Bearer ${STAND_IN_TOKEN}`);
  }
  assert.ok(handshakes(si).length >= 4);
});

test('the handshake offers the actioncable-v1-json subprotocol on a /cable URL', async () => {
  const seen = [];
  class SpyWebSocket {
    constructor(url, protocols, options) {
      seen.push({ url, protocols, options });
      this.readyState = 0;
    }
    on() {}
    terminate() {}
  }
  const feed = openAgentsFeed('https://yatfa.example', STAND_IN_TOKEN, { WebSocketImpl: SpyWebSocket });
  await until(() => seen.length === 1, 'constructed socket');
  feed.close();
  assert.equal(seen[0].url, 'wss://yatfa.example/cable');
  assert.deepEqual(seen[0].protocols, ['actioncable-v1-json']);
  assert.equal(seen[0].options.followRedirects, false);
  assert.equal(seen[0].options.headers.Authorization, `Bearer ${STAND_IN_TOKEN}`);
  assert.ok(!seen[0].url.includes(STAND_IN_TOKEN));
  assert.ok(seen[0].options.maxPayload > 0);
});
