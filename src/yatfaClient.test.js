// WARDEN-2240 — the Yatfa connection client against the scripted stand-in
// (src/yatfaStandIn.js): real HTTP on 127.0.0.1, injected clock + sleep, zero real
// waiting beyond loopback round-trips.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { pollUntil } from './testWait.js';
import { deferred, within } from './testGate.js';

import {
  normalizeBaseUrl,
  startConnect,
  awaitApproval,
  checkSession,
  disconnect,
  fetchAgents,
  AGENTS_PATH,
  MIN_POLL_INTERVAL_SECONDS,
  COMPUTER_NAME_MAX,
} from './yatfaClient.js';
import {
  startYatfaStandIn,
  STAND_IN_TOKEN,
  STAND_IN_DEVICE_SECRET,
  STAND_IN_CONNECTION_ID,
  STAND_IN_AGENTS_VERSION,
} from './yatfaStandIn.js';

async function standIn(t) {
  const si = await startYatfaStandIn();
  t.after(() => si.stop());
  return si;
}

// Fake clock: sleeping advances `now` and records the requested ms.
function makeClock(start = 1_000_000) {
  let t = start;
  const sleeps = [];
  return {
    sleeps,
    now: () => t,
    sleepImpl: async (ms) => { sleeps.push(ms); t += ms; },
  };
}

function makeLog() {
  const calls = [];
  const log = (entry) => calls.push(entry);
  return { calls, log };
}

describe('normalizeBaseUrl', () => {
  const accepted = [
    ['https://yatfa.com', 'https://yatfa.com'],
    ['https://yatfa.com/', 'https://yatfa.com'],
    ['  https://yatfa.com/  ', 'https://yatfa.com'],
    ['yatfa.com', 'https://yatfa.com'],
    ['yatfa.com/', 'https://yatfa.com'],
    ['yatfa.com:8443', 'https://yatfa.com:8443'],
    ['https://yatfa.com:8443/', 'https://yatfa.com:8443'],
    ['https://YATFA.com', 'https://yatfa.com'],
    ['https://yatfa.com:443', 'https://yatfa.com'],
    ['http://localhost:3000', 'http://localhost:3000'],
    ['http://127.0.0.1:4567', 'http://127.0.0.1:4567'],
    ['http://[::1]:4567', 'http://[::1]:4567'],
    ['localhost:3000', 'https://localhost:3000'],
  ];
  for (const [input, origin] of accepted) {
    test(`accepts ${JSON.stringify(input)} -> ${origin}`, () => {
      assert.deepEqual(normalizeBaseUrl(input), { ok: true, origin });
    });
  }

  const refused = [
    ['a path', 'https://yatfa.com/app'],
    ['a path on a bare host', 'yatfa.com/warden'],
    ['a doubled slash path', 'https://yatfa.com//'],
    ['userinfo', 'https://ada:pw@yatfa.com'],
    ['a username only', 'https://ada@yatfa.com'],
    ['a query', 'https://yatfa.com?x=1'],
    ['an empty query', 'https://yatfa.com/?'],
    ['a fragment', 'https://yatfa.com/#top'],
    ['http to a non-loopback host', 'http://yatfa.com'],
    ['http to a LAN address', 'http://192.168.1.5:3000'],
    ['http to a lookalike of localhost', 'http://localhost.evil.com'],
    ['another scheme', 'ftp://yatfa.com'],
    ['javascript:', 'javascript:alert(1)'],
    ['internal whitespace', 'https://yat fa.com'],
    ['an empty string', ''],
    ['only whitespace', '   '],
    ['a non-string', null],
  ];
  for (const [label, input] of refused) {
    test(`refuses ${label}`, () => {
      const r = normalizeBaseUrl(input);
      assert.equal(r.ok, false);
      assert.equal(typeof r.message, 'string');
      assert.ok(r.message.length > 0);
      assert.equal(r.origin, undefined);
    });
  }
});

describe('startConnect', () => {
  test('201 -> started with the contract fields', async (t) => {
    const si = await standIn(t);
    si.script({ connect: { outcome: 'ok', userCode: 'WXYZ-1234', expiresIn: 300, interval: 5 } });
    const r = await startConnect(si.origin, "Ada's MacBook");
    assert.deepEqual(r, {
      status: 'started',
      deviceSecret: STAND_IN_DEVICE_SECRET,
      userCode: 'WXYZ-1234',
      approvalUrl: `${si.origin}/warden/connect?code=ABCDEFGH`,
      expiresIn: 300,
      interval: 5,
    });
    assert.deepEqual(si.ledger.map((e) => [e.method, e.path]), [['POST', '/warden/api/connect']]);
    assert.deepEqual(si.ledger[0].body, { name: "Ada's MacBook" });
    assert.equal(si.ledger[0].authorization, null);
  });

  test('caps the computer name at 100 characters (by character, not UTF-16 unit)', async (t) => {
    const si = await standIn(t);
    await startConnect(si.origin, `  ${'é'.repeat(150)}  `);
    assert.equal([...si.ledger[0].body.name].length, COMPUTER_NAME_MAX);
    await startConnect(si.origin, '😀'.repeat(150));
    assert.equal([...si.ledger[1].body.name].length, COMPUTER_NAME_MAX);
    assert.ok(!si.ledger[1].body.name.includes('\uFFFD'));
  });

  test('400 invalid_request -> plain-word result', async (t) => {
    const si = await standIn(t);
    si.script({ connect: { outcome: 'invalid_request' } });
    const r = await startConnect(si.origin, '');
    assert.equal(r.status, 'invalid_request');
    assert.equal(typeof r.message, 'string');
  });

  test('429 too_many_requests -> plain-word result', async (t) => {
    const si = await standIn(t);
    si.script({ connect: { outcome: 'too_many_requests' } });
    const r = await startConnect(si.origin, 'Ada');
    assert.equal(r.status, 'too_many_requests');
    assert.equal(typeof r.message, 'string');
  });

  test('a server error is unexpected, not a thrown error', async (t) => {
    const si = await standIn(t);
    si.script({ connect: { outcome: 'server_error' } });
    const r = await startConnect(si.origin, 'Ada');
    assert.equal(r.status, 'unexpected');
    assert.equal(r.httpStatus, 503);
  });

  test('a 201 whose approval_url is not a web URL is refused', async () => {
    const fetchImpl = async () => new Response(
      JSON.stringify({ device_secret: 'x'.repeat(64), user_code: 'A', approval_url: 'file:///etc/passwd', expires_in: 600, interval: 3 }),
      { status: 201 });
    const r = await startConnect('https://yatfa.com', 'Ada', { fetchImpl });
    assert.equal(r.status, 'unexpected');
  });

  test('an unusable base URL never reaches the network', async () => {
    let called = false;
    const r = await startConnect('http://yatfa.com', 'Ada', { fetchImpl: async () => { called = true; } });
    assert.equal(r.status, 'invalid_origin');
    assert.equal(called, false);
  });
});

describe('awaitApproval', () => {
  test('approved after pending polls', async (t) => {
    const si = await standIn(t);
    si.script({ poll: { pending: 2, then: 'approved' } });
    const clock = makeClock();
    const r = await awaitApproval(si.origin, STAND_IN_DEVICE_SECRET, { interval: 3, expiresIn: 600, ...clock });
    assert.deepEqual(r, {
      status: 'approved',
      token: STAND_IN_TOKEN,
      connectionId: STAND_IN_CONNECTION_ID,
      name: "Ada's MacBook",
    });
    assert.equal(si.requests('POST', '/warden/api/connect/token').length, 3);
    assert.deepEqual(si.ledger[0].body, { device_secret: STAND_IN_DEVICE_SECRET });
  });

  test('declined', async (t) => {
    const si = await standIn(t);
    si.script({ poll: { pending: 1, then: 'declined' } });
    const r = await awaitApproval(si.origin, STAND_IN_DEVICE_SECRET, makeClock());
    assert.deepEqual(r, { status: 'declined' });
  });

  test('expired — server 410 expired', async (t) => {
    const si = await standIn(t);
    si.script({ poll: { pending: 0, then: 'expired' } });
    const r = await awaitApproval(si.origin, STAND_IN_DEVICE_SECRET, makeClock());
    assert.deepEqual(r, { status: 'expired' });
  });

  test('expired — local expires_in deadline via the injected clock', async (t) => {
    const si = await standIn(t);
    si.script({ poll: { pending: 1000, then: 'approved' } });
    const clock = makeClock();
    const r = await awaitApproval(si.origin, STAND_IN_DEVICE_SECRET, { interval: 3, expiresIn: 10, ...clock });
    assert.deepEqual(r, { status: 'expired' });
    // t=0,3,6,9 poll; at t=12 the deadline (10) has passed and nothing is sent.
    assert.equal(si.requests('POST', '/warden/api/connect/token').length, 4);
    assert.deepEqual(clock.sleeps, [3000, 3000, 3000, 3000]);
  });

  test('already_claimed -> already_used', async (t) => {
    const si = await standIn(t);
    si.script({ poll: { pending: 0, then: 'already_claimed' } });
    const r = await awaitApproval(si.origin, STAND_IN_DEVICE_SECRET, makeClock());
    assert.deepEqual(r, { status: 'already_used' });
  });

  for (const reason of ['account_inactive', 'email_unconfirmed', 'two_step_required']) {
    test(`access_ended ${reason} gets its own plain sentence`, async (t) => {
      const si = await standIn(t);
      si.script({ poll: { pending: 0, then: 'access_ended', reason } });
      const r = await awaitApproval(si.origin, STAND_IN_DEVICE_SECRET, makeClock());
      assert.equal(r.status, 'access_ended');
      assert.equal(r.reason, reason);
      assert.equal(typeof r.message, 'string');
      // not the server's wording, and not the generic fallback
      assert.notEqual(r.message, "Yatfa isn't letting this account use Warden right now.");
      assert.ok(!r.message.includes('This account is no longer active.'));
    });
  }

  test('the three reasons produce three different sentences', async (t) => {
    const si = await standIn(t);
    const messages = new Set();
    for (const reason of ['account_inactive', 'email_unconfirmed', 'two_step_required']) {
      si.script({ poll: { pending: 0, then: 'access_ended', reason } });
      messages.add((await awaitApproval(si.origin, STAND_IN_DEVICE_SECRET, makeClock())).message);
    }
    assert.equal(messages.size, 3);
  });

  test('access_ended with an unknown reason uses the server message', async (t) => {
    const si = await standIn(t);
    si.script({ poll: { pending: 0, then: 'access_ended', reason: 'org_suspended' } });
    const r = await awaitApproval(si.origin, STAND_IN_DEVICE_SECRET, makeClock());
    assert.equal(r.status, 'access_ended');
    assert.equal(r.reason, 'org_suspended');
    assert.equal(r.message, 'Access has ended.');
  });

  test('access_ended with an unknown reason and no message falls back to a generic sentence', async () => {
    const fetchImpl = async () => new Response(JSON.stringify({ error: 'access_ended', reason: 'mystery' }), { status: 403 });
    const r = await awaitApproval('https://yatfa.com', 's', { fetchImpl, ...makeClock() });
    assert.equal(r.status, 'access_ended');
    assert.match(r.message, /isn't letting this account use Warden/);
  });

  test('404 -> invalid', async (t) => {
    const si = await standIn(t);
    si.script({ poll: { pending: 0, then: 'not_found' } });
    const r = await awaitApproval(si.origin, STAND_IN_DEVICE_SECRET, makeClock());
    assert.deepEqual(r, { status: 'invalid' });
  });

  test('transport failure -> network (no throw)', async (t) => {
    const si = await startYatfaStandIn();
    const dead = si.origin;
    await si.stop();
    const r = await awaitApproval(dead, STAND_IN_DEVICE_SECRET, makeClock());
    assert.equal(r.status, 'network');
    assert.equal(r.timedOut, false);
  });

  test('a request that never answers -> network (timedOut)', async (t) => {
    const si = await standIn(t);
    si.script({ poll: { pending: 0, then: 'hang' } });
    const r = await awaitApproval(si.origin, STAND_IN_DEVICE_SECRET, { ...makeClock(), timeoutMs: 100 });
    assert.equal(r.status, 'network');
    assert.equal(r.timedOut, true);
  });

  test('poll cadence follows the server interval and never drops below the minimum', async (t) => {
    const si = await standIn(t);
    si.script({ poll: { pending: 3, interval: 5, then: 'declined' } });
    let clock = makeClock();
    await awaitApproval(si.origin, STAND_IN_DEVICE_SECRET, { interval: 3, ...clock });
    assert.deepEqual(clock.sleeps, [5000, 5000, 5000]);

    si.script({ poll: { pending: 2, interval: 0, then: 'declined' } });
    clock = makeClock();
    await awaitApproval(si.origin, STAND_IN_DEVICE_SECRET, { interval: 3, ...clock });
    assert.deepEqual(clock.sleeps, [MIN_POLL_INTERVAL_SECONDS * 1000, MIN_POLL_INTERVAL_SECONDS * 1000]);

    // a pending body with no interval keeps the one the loop started with
    si.script({ poll: { pending: 2, then: 'declined' } });
    clock = makeClock();
    await awaitApproval(si.origin, STAND_IN_DEVICE_SECRET, { interval: 4, ...clock });
    assert.deepEqual(clock.sleeps, [4000, 4000]);
  });

  for (const then of ['approved', 'declined', 'expired', 'already_claimed', 'not_found', 'access_ended', 'server_error']) {
    test(`no poll is sent after a non-202 answer (${then})`, async (t) => {
      const si = await standIn(t);
      si.script({ poll: { pending: 2, then, reason: 'account_inactive' } });
      const clock = makeClock();
      await awaitApproval(si.origin, STAND_IN_DEVICE_SECRET, clock);
      assert.equal(si.requests('POST', '/warden/api/connect/token').length, 3);
      // let any stray follow-up request surface
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(si.requests('POST', '/warden/api/connect/token').length, 3);
      assert.equal(clock.sleeps.length, 2);
    });
  }

  test('abort during the wait cancels polling', async (t) => {
    const si = await standIn(t);
    si.script({ poll: { pending: 1000, then: 'approved' } });
    const controller = new AbortController();
    let sleeps = 0;
    const sleepImpl = async () => { sleeps += 1; if (sleeps === 2) controller.abort(); };
    const r = await awaitApproval(si.origin, STAND_IN_DEVICE_SECRET, { signal: controller.signal, sleepImpl, now: () => 1 });
    assert.deepEqual(r, { status: 'cancelled' });
    assert.equal(si.requests('POST', '/warden/api/connect/token').length, 2);
  });

  test('abort while a sleep is still pending cancels at once', async (t) => {
    const si = await standIn(t);
    si.script({ poll: { pending: 1000, then: 'approved' } });
    const controller = new AbortController();
    const sleeping = deferred();
    const sleepImpl = () => { sleeping.resolve(); return new Promise(() => {}); }; // never resolves
    const p = awaitApproval(si.origin, STAND_IN_DEVICE_SECRET, { signal: controller.signal, sleepImpl, now: () => 1 });
    await within(sleeping.promise, 'the poll loop to start its (never-ending) sleep');
    controller.abort();
    assert.deepEqual(await p, { status: 'cancelled' });
  });

  test('abort during an in-flight request cancels (not network)', async (t) => {
    const si = await standIn(t);
    si.script({ poll: { pending: 0, then: 'hang' } });
    const controller = new AbortController();
    const p = awaitApproval(si.origin, STAND_IN_DEVICE_SECRET, { signal: controller.signal, ...makeClock() });
    await pollUntil(() => si.requests('POST', '/warden/api/connect/token').length >= 1, { what: 'the hanging poll to reach the stand-in' });
    controller.abort();
    assert.deepEqual(await p, { status: 'cancelled' });
  });

  test('an already-aborted signal sends nothing', async (t) => {
    const si = await standIn(t);
    const controller = new AbortController();
    controller.abort();
    const r = await awaitApproval(si.origin, STAND_IN_DEVICE_SECRET, { signal: controller.signal, ...makeClock() });
    assert.deepEqual(r, { status: 'cancelled' });
    assert.equal(si.ledger.length, 0);
  });
});

describe('checkSession', () => {
  test('200 -> connected with connection and user', async (t) => {
    const si = await standIn(t);
    const r = await checkSession(si.origin, STAND_IN_TOKEN);
    assert.deepEqual(r, {
      status: 'connected',
      connection: { id: STAND_IN_CONNECTION_ID, name: "Ada's MacBook", connectedAt: '2026-12-25T03:00:00Z' },
      user: { name: 'Ada' },
    });
  });

  test('401 invalid_token -> forget', async (t) => {
    const si = await standIn(t);
    si.script({ session: { outcome: 'invalid_token' } });
    assert.deepEqual(await checkSession(si.origin, STAND_IN_TOKEN), { status: 'forget', reason: 'invalid_token' });
  });

  test('401 disconnected -> forget', async (t) => {
    const si = await standIn(t);
    si.script({ session: { outcome: 'disconnected' } });
    assert.deepEqual(await checkSession(si.origin, STAND_IN_TOKEN), { status: 'forget', reason: 'disconnected' });
  });

  test('403 access_ended -> keep the credential', async (t) => {
    const si = await standIn(t);
    for (const reason of ['account_inactive', 'email_unconfirmed', 'two_step_required']) {
      si.script({ session: { outcome: 'access_ended', reason } });
      const r = await checkSession(si.origin, STAND_IN_TOKEN);
      assert.equal(r.status, 'access_ended');
      assert.equal(r.reason, reason);
      assert.equal(r.keepCredential, true);
      assert.equal(typeof r.message, 'string');
    }
  });

  test('network failure -> unreachable, never forget', async () => {
    const r = await checkSession('https://yatfa.com', STAND_IN_TOKEN, { fetchImpl: async () => { throw new TypeError('fetch failed'); } });
    assert.equal(r.status, 'unreachable');
  });

  test('a timeout -> unreachable, never forget', async (t) => {
    const si = await standIn(t);
    si.script({ session: { outcome: 'hang' } });
    const r = await checkSession(si.origin, STAND_IN_TOKEN, { timeoutMs: 100 });
    assert.equal(r.status, 'unreachable');
    assert.equal(r.timedOut, true);
  });

  test('a 5xx -> unreachable, never forget', async (t) => {
    const si = await standIn(t);
    si.script({ session: { outcome: 'server_error' } });
    assert.equal((await checkSession(si.origin, STAND_IN_TOKEN)).status, 'unreachable');
  });

  test('a 401 with an unrecognised code is not a reason to forget', async () => {
    const fetchImpl = async () => new Response(JSON.stringify({ error: 'unauthenticated' }), { status: 401 });
    const r = await checkSession('https://yatfa.com', STAND_IN_TOKEN, { fetchImpl });
    assert.equal(r.status, 'unexpected');
  });
});

describe('disconnect', () => {
  test('204 -> disconnected', async (t) => {
    const si = await standIn(t);
    assert.deepEqual(await disconnect(si.origin, STAND_IN_TOKEN), { status: 'disconnected' });
    assert.deepEqual(si.ledger.map((e) => [e.method, e.path]), [['DELETE', '/warden/api/session']]);
  });

  test('401 is idempotent -> disconnected', async (t) => {
    const si = await standIn(t);
    for (const outcome of ['invalid_token', 'disconnected']) {
      si.script({ disconnect: { outcome } });
      assert.deepEqual(await disconnect(si.origin, STAND_IN_TOKEN), { status: 'disconnected' });
    }
  });

  test('network failure -> unreachable', async () => {
    const r = await disconnect('https://yatfa.com', STAND_IN_TOKEN, { fetchImpl: async () => { throw new Error('boom'); } });
    assert.equal(r.status, 'unreachable');
  });
});

describe('credential rules', () => {
  test('Authorization appears only on GET/DELETE /warden/api/session', async (t) => {
    const si = await standIn(t);
    const clock = makeClock();
    await startConnect(si.origin, 'Ada');
    await awaitApproval(si.origin, STAND_IN_DEVICE_SECRET, clock);
    await checkSession(si.origin, STAND_IN_TOKEN);
    await disconnect(si.origin, STAND_IN_TOKEN);
    si.script({ poll: { pending: 1, then: 'declined' }, session: { outcome: 'invalid_token' } });
    await awaitApproval(si.origin, STAND_IN_DEVICE_SECRET, makeClock());
    await checkSession(si.origin, STAND_IN_TOKEN);

    assert.ok(si.ledger.length >= 6);
    for (const e of si.ledger) {
      const isSession = e.path === '/warden/api/session' && (e.method === 'GET' || e.method === 'DELETE');
      if (isSession) assert.equal(e.authorization, `Bearer ${STAND_IN_TOKEN}`);
      else assert.equal(e.authorization, null, `${e.method} ${e.path} must carry no Authorization`);
    }
    assert.ok(si.ledger.some((e) => e.method === 'GET' && e.path === '/warden/api/session'));
    assert.ok(si.ledger.some((e) => e.method === 'DELETE' && e.path === '/warden/api/session'));
  });

  test('connect and poll never send a token even if one is handed in', async (t) => {
    const si = await standIn(t);
    await startConnect(si.origin, 'Ada', { token: STAND_IN_TOKEN });
    await awaitApproval(si.origin, STAND_IN_DEVICE_SECRET, { token: STAND_IN_TOKEN, ...makeClock() });
    assert.ok(si.ledger.every((e) => e.authorization === null));
  });

  test('every request is redirect:manual, to the normalized origin only', async (t) => {
    const si = await standIn(t);
    const calls = [];
    const fetchImpl = (url, init) => { calls.push({ url: String(url), init }); return fetch(url, init); };
    const messy = `  ${si.origin}/  `;
    await startConnect(messy, 'Ada', { fetchImpl });
    await awaitApproval(messy, STAND_IN_DEVICE_SECRET, { fetchImpl, ...makeClock() });
    await checkSession(messy, STAND_IN_TOKEN, { fetchImpl });
    await disconnect(messy, STAND_IN_TOKEN, { fetchImpl });
    assert.equal(calls.length, 4);
    for (const c of calls) {
      assert.equal(c.init.redirect, 'manual');
      assert.ok(c.url.startsWith(`${si.origin}/warden/api/`));
      assert.ok(!c.url.includes('?') && !c.url.includes('#'));
    }
  });

  describe('a 302 to another origin is never followed', () => {
    const cases = {
      connect: (origin) => startConnect(origin, 'Ada'),
      poll: (origin) => awaitApproval(origin, STAND_IN_DEVICE_SECRET, makeClock()),
      session: (origin) => checkSession(origin, STAND_IN_TOKEN),
      disconnect: (origin) => disconnect(origin, STAND_IN_TOKEN),
    };
    for (const [endpoint, run] of Object.entries(cases)) {
      test(endpoint, async (t) => {
        const si = await standIn(t);
        const other = await standIn(t);
        si.redirectTo = other.origin;
        si.script({
          connect: { outcome: 'redirect' },
          poll: { pending: 0, then: 'redirect' },
          session: { outcome: 'redirect' },
          disconnect: { outcome: 'redirect' },
        });
        const r = await run(si.origin);
        assert.equal(r.status, 'refused_redirect');
        assert.equal(si.ledger.length, 1);
        assert.equal(other.ledger.length, 0, 'the second origin must never be contacted');
        assert.ok(!JSON.stringify(r).includes(other.origin));
      });
    }
  });

  test('a redirect during the poll stops the loop', async (t) => {
    const si = await standIn(t);
    const other = await standIn(t);
    si.redirectTo = other.origin;
    si.script({ poll: { pending: 1, then: 'redirect' } });
    const r = await awaitApproval(si.origin, STAND_IN_DEVICE_SECRET, makeClock());
    assert.equal(r.status, 'refused_redirect');
    assert.equal(si.requests('POST', '/warden/api/connect/token').length, 2);
    assert.equal(other.ledger.length, 0);
  });

  test('the token and device secret appear in no result (except approved.token) and no log call', async (t) => {
    const si = await standIn(t);
    const other = await standIn(t);
    si.redirectTo = other.origin;
    const { calls, log } = makeLog();
    const results = [];

    results.push(await startConnect(si.origin, 'Ada', { log }));
    for (const then of ['approved', 'declined', 'expired', 'already_claimed', 'not_found', 'access_ended', 'redirect', 'server_error']) {
      si.script({ poll: { pending: 1, then, reason: 'two_step_required' } });
      results.push(await awaitApproval(si.origin, STAND_IN_DEVICE_SECRET, { log, ...makeClock() }));
    }
    for (const outcome of ['ok', 'invalid_token', 'disconnected', 'access_ended', 'redirect', 'server_error']) {
      si.script({ session: { outcome, reason: 'account_inactive' }, disconnect: { outcome, reason: 'account_inactive' } });
      results.push(await checkSession(si.origin, STAND_IN_TOKEN, { log }));
      results.push(await disconnect(si.origin, STAND_IN_TOKEN, { log }));
    }
    results.push(await checkSession(si.origin, STAND_IN_TOKEN, { log, fetchImpl: async () => { throw new Error(`boom ${STAND_IN_TOKEN}`); } }));
    results.push(await disconnect(si.origin, STAND_IN_TOKEN, { log, fetchImpl: async () => { throw new Error(`boom ${STAND_IN_TOKEN}`); } }));
    results.push(await awaitApproval(si.origin, STAND_IN_DEVICE_SECRET, { log, ...makeClock(), fetchImpl: async () => { throw new Error(`boom ${STAND_IN_DEVICE_SECRET}`); } }));

    assert.ok(calls.length > 10);
    const logText = JSON.stringify(calls);
    assert.ok(!logText.includes(STAND_IN_TOKEN));
    assert.ok(!logText.includes(STAND_IN_DEVICE_SECRET));
    assert.ok(!/authorization|bearer/i.test(logText));

    for (const r of results) {
      const text = JSON.stringify(r);
      assert.ok(!/authorization|bearer/i.test(text));
      if (r.status === 'approved') {
        assert.equal(r.token, STAND_IN_TOKEN); // the poll's whole purpose
        assert.ok(!text.replace(STAND_IN_TOKEN, '').includes(STAND_IN_TOKEN));
      } else if (r.status === 'started') {
        assert.ok(!text.includes(STAND_IN_TOKEN));
      } else {
        assert.ok(!text.includes(STAND_IN_TOKEN), `${r.status} leaked the token`);
        assert.ok(!text.includes(STAND_IN_DEVICE_SECRET), `${r.status} leaked the device secret`);
      }
    }
    assert.equal(other.ledger.length, 0);
  });
});

describe('fetchAgents (WARDEN-2262)', () => {
  test('a fresh read normalizes both projects, keeps the empty one, and unknown liveness is not running', async (t) => {
    const si = await standIn(t);
    const r = await fetchAgents(si.origin, STAND_IN_TOKEN);
    assert.equal(r.status, 'agents');
    assert.equal(r.version, STAND_IN_AGENTS_VERSION);
    assert.equal(r.projects.length, 2);
    const [acme, zed] = r.projects;
    assert.deepEqual([acme.name, acme.prefix], ['Acme', 'ACME']);
    assert.deepEqual(acme.agents.map((a) => a.name), ['acme-worker-2', 'acme-planner']);
    const [worker, planner] = acme.agents;
    assert.deepEqual(worker.host, { id: 'bbbbbbbb-0000-4000-8000-000000000001', name: 'build-box' });
    assert.equal(worker.running, true);
    assert.equal(worker.liveness, 'alive');
    assert.equal(planner.host, null);
    assert.equal(planner.liveness, 'unknown');
    assert.equal(planner.running, false);
    assert.equal(planner.waiting_for_person, true);
    assert.deepEqual(zed.agents, []);
    assert.equal(zed.name, 'Zed');
  });

  test('the request is a GET to the agents path with the bearer and no body', async (t) => {
    const si = await standIn(t);
    await fetchAgents(si.origin, STAND_IN_TOKEN);
    assert.equal(si.ledger.length, 1);
    assert.equal(si.ledger[0].method, 'GET');
    assert.equal(si.ledger[0].path, AGENTS_PATH);
    assert.equal(si.ledger[0].authorization, `Bearer ${STAND_IN_TOKEN}`);
  });

  test('the version comes back as If-None-Match and a matching one is not_modified; a new version is fresh', async (t) => {
    const si = await standIn(t);
    const seen = [];
    const fetchImpl = (url, init) => { seen.push(init.headers['if-none-match'] ?? null); return fetch(url, init); };
    const first = await fetchAgents(si.origin, STAND_IN_TOKEN, { fetchImpl });
    const second = await fetchAgents(si.origin, STAND_IN_TOKEN, { fetchImpl, etag: first.version });
    assert.deepEqual(second, { status: 'not_modified' });
    assert.deepEqual(seen, [null, `"${STAND_IN_AGENTS_VERSION}"`]);

    si.script({ agents: { outcome: 'ok', version: 'v2' } });
    const third = await fetchAgents(si.origin, STAND_IN_TOKEN, { fetchImpl, etag: first.version });
    assert.equal(third.status, 'agents');
    assert.equal(third.version, 'v2');
  });

  test('defensive normalization: drops nameless/idless agents, keeps unknown roles, coerces the rest', async (t) => {
    const si = await standIn(t);
    si.script({
      agents: {
        outcome: 'ok',
        projects: [
          {
            id: 'p1', name: 'P', prefix: 'P',
            agents: [
              { id: 'a1', name: 'one', role: 'wizard', liveness: 'asleep', running: true, waiting_for_person: 'yes', host: 'nope' },
              { id: 'a2', name: 'two', role: 'worker', liveness: 'gone', running: true, waiting_for_person: true, host: { id: 'h', name: 'box' } },
              { name: 'no id' },
              { id: 'a3' },
              { id: 7, name: 'numeric id' },
              'garbage',
              null,
            ],
          },
          { id: 'p2', name: 'Q', agents: 'not an array' },
          { name: 'no project id', agents: [] },
        ],
      },
    });
    const r = await fetchAgents(si.origin, STAND_IN_TOKEN);
    assert.equal(r.status, 'agents');
    assert.deepEqual(r.projects.map((p) => p.id), ['p1', 'p2']);
    const [one, two] = r.projects[0].agents;
    assert.equal(r.projects[0].agents.length, 2);
    assert.equal(one.role, 'wizard');
    assert.equal(one.liveness, 'unknown');
    assert.equal(one.running, false);
    assert.equal(one.waiting_for_person, false);
    assert.equal(one.host, null);
    assert.equal(two.liveness, 'gone');
    assert.equal(two.running, false);
    assert.equal(two.waiting_for_person, true);
    assert.deepEqual(two.host, { id: 'h', name: 'box' });
    assert.deepEqual(r.projects[1].agents, []);
  });

  test('a body without a list of projects (or a version) is unexpected', async (t) => {
    const si = await standIn(t);
    si.script({ agents: { outcome: 'ok', projects: 'nope' } });
    assert.equal((await fetchAgents(si.origin, STAND_IN_TOKEN)).status, 'unexpected');
  });

  test('401 invalid_token and disconnected -> forget', async (t) => {
    const si = await standIn(t);
    for (const outcome of ['invalid_token', 'disconnected']) {
      si.script({ agents: { outcome } });
      assert.deepEqual(await fetchAgents(si.origin, STAND_IN_TOKEN), { status: 'forget', reason: outcome });
    }
  });

  test('401 with no bearer is unexpected, never forget', async (t) => {
    const si = await standIn(t);
    const r = await fetchAgents(si.origin, undefined);
    assert.equal(r.status, 'unexpected');
  });

  test('403 access_ended -> plain message and keepCredential', async (t) => {
    const si = await standIn(t);
    si.script({ agents: { outcome: 'access_ended', reason: 'two_step_required' } });
    const r = await fetchAgents(si.origin, STAND_IN_TOKEN);
    assert.equal(r.status, 'access_ended');
    assert.equal(r.reason, 'two_step_required');
    assert.match(r.message, /two-step/);
    assert.equal(r.keepCredential, true);
  });

  test('5xx and a network failure are unreachable, never forget', async (t) => {
    const si = await standIn(t);
    si.script({ agents: { outcome: 'server_error' } });
    assert.equal((await fetchAgents(si.origin, STAND_IN_TOKEN)).status, 'unreachable');
    const down = await fetchAgents(si.origin, STAND_IN_TOKEN, { fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
    assert.equal(down.status, 'unreachable');
    si.script({ agents: { outcome: 'hang' } });
    const slow = await fetchAgents(si.origin, STAND_IN_TOKEN, { timeoutMs: 100 });
    assert.equal(slow.status, 'unreachable');
    assert.equal(slow.timedOut, true);
  });

  test('a 302 on the agents path is refused and neither the bearer nor a request reaches the other origin', async (t) => {
    const si = await standIn(t);
    const other = await standIn(t);
    si.redirectTo = other.origin;
    si.script({ agents: { outcome: 'redirect' } });
    for (const etag of [undefined, STAND_IN_AGENTS_VERSION]) {
      const r = await fetchAgents(si.origin, STAND_IN_TOKEN, { etag });
      assert.equal(r.status, 'refused_redirect');
      assert.ok(!JSON.stringify(r).includes(other.origin));
    }
    assert.equal(other.ledger.length, 0);
    assert.equal(other.ledger.filter((e) => e.authorization).length, 0);
  });

  test('301/307 are refused redirects, and so is a 304 nobody asked for (no If-None-Match sent)', async (t) => {
    for (const code of [301, 307, 304]) {
      const r = await fetchAgents('http://127.0.0.1:1', STAND_IN_TOKEN, {
        fetchImpl: async () => new Response(null, { status: code, headers: { location: 'http://evil.invalid/' } }),
      });
      assert.equal(r.status, 'refused_redirect', String(code));
    }
  });

  test('the bearer is on the agents request and absent on connect and poll', async (t) => {
    const si = await standIn(t);
    await startConnect(si.origin, 'Ada', { token: STAND_IN_TOKEN });
    await awaitApproval(si.origin, STAND_IN_DEVICE_SECRET, { token: STAND_IN_TOKEN, ...makeClock() });
    await fetchAgents(si.origin, STAND_IN_TOKEN);
    const byPath = Object.fromEntries(si.ledger.map((e) => [e.path, e.authorization]));
    assert.equal(byPath['/warden/api/connect'], null);
    assert.equal(byPath['/warden/api/connect/token'], null);
    assert.equal(byPath[AGENTS_PATH], `Bearer ${STAND_IN_TOKEN}`);
  });

  test('the token appears in no result and no log call, success or failure', async (t) => {
    const si = await standIn(t);
    const { calls, log } = makeLog();
    const results = [];
    for (const outcome of ['ok', 'invalid_token', 'disconnected', 'access_ended', 'server_error']) {
      si.script({ agents: { outcome, reason: 'account_inactive' } });
      results.push(await fetchAgents(si.origin, STAND_IN_TOKEN, { log }));
    }
    results.push(await fetchAgents(si.origin, STAND_IN_TOKEN, { log, fetchImpl: async () => { throw new Error(`boom ${STAND_IN_TOKEN}`); } }));
    assert.ok(calls.length > 0);
    assert.ok(!JSON.stringify(results).includes(STAND_IN_TOKEN));
    assert.ok(!JSON.stringify(calls).includes(STAND_IN_TOKEN));
    assert.ok(!/authorization|bearer/i.test(JSON.stringify(calls)));
  });
});
