import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

/**
 * Characterization contract test for the /api/config registry refactor (WARDEN-773).
 *
 * PURPOSE: pin the CURRENT wire contract of GET + PUT /api/config so the
 * registry consolidation (DEFAULTS + GET + PUT derived from one CONFIG_FIELDS
 * source of truth) is provably behavior-preserving. These assertions are written
 * against the PRE-refactor hand-maintained handlers and must pass UNCHANGED
 * post-refactor — that is the refactor's definition of "byte-identical."
 *
 * This file is ADDITIVE to the per-field coverage in server-config.test.js /
 * -llm / -telemetry / -webhook (which already pin connectTimeout clamps,
 * tokenBudget null-asymmetry, health ordering, telemetry consent, watchPatterns
 * sanitization, and per-secret masking/no-clobber). It fills the gaps those
 * leave: the EXACT GET key set + order, unified secret-masking across all three
 * secrets, GET default-resolution rules (!==false / ===true / ?? '' / Array),
 * and the post-save side-effects (the IPC telemetry forward incl. cleartext
 * authToken that a naive registry would silently drop).
 *
 * POLL-SAFETY: the budget poll arms via restartBudgetPoll inside the PUT handler
 * when its gate is true (tokenBudgetEnabled). The tests use app.listen() (not
 * startServer), so NO poll runs at boot; and every PUT here keeps that gate OFF,
 * so no setInterval is ever armed and the process exits cleanly (an armed poll
 * would both SSH-discover and keep the loop alive).
 *
 * Same isolated-server pattern as the sibling files: each node --test file runs
 * in its own process, so the eager `cfg = load()` at server.js import reads OUR
 * config.json and never cross-talks.
 */

// The EXACT top-level key order GET /api/config emits today (captured from the
// pre-refactor handler 2026-07-19). Byte-identity of the GET shape requires the
// registry-derived response to reproduce this order, not just this key SET — a
// renderer snapshot or shallow-equality check could break on a re-order even
// though no test reads order via property access. The registry assigns each
// GET-visible field a getOrder and emits in that order specifically to satisfy
// this pin.
const GET_TOP_LEVEL_KEYS = [
  'hosts',
  'pollIntervalMs',
  'tmuxSession',
  'connectTimeout',
  'observerConfirmMode',
  'observerAutoStart',
  'observerSessionTimeout',
  'llm',
  'healthWarningThresholdMin',
  'healthCriticalThresholdMin',
  'tokenBudgetEnabled',
  'tokenBudgetThresholdTokens',
  'tokenBudgetWindowHours',
  'tokenBudgetPerSessionThresholdTokens',
  'companionTransportEnabled',
  'companionTransportOverridden',
  'telemetryEndpoint',
  'telemetryAuthTokenSet',
  'telemetryAuthTokenTail',
  'companionExcludedHosts',
  'webhookUrl',
  'webhookEnabled',
  'webhookSecretSet',
  'webhookSecretTail',
  'webhookAlertBudget',
  'webhookAlertDone',
  'confirmDestructiveActions',
  'notifyChatOps',
  'notifyErrors',
  'notifySuccess',
  'notifyObserver',
  'showHostTags',
  'showTypeBadges',
  'showStatusIndicators',
  'showProjectBadges',
  'hideOfflineHosts',
  'watchPatterns',
  'telemetryIncidentsEnabled',
  'telemetryNamesEnabled',
  'telemetryOperationalMetricsEnabled',
  // WARDEN-1479 — the pin MOVED by exactly one ADDITIVE entry: the FOURTH
  // consent category's toggle (feature-adoption, the 2026-08-19 telemetry
  // authorization's last unexercised clause). Registry order 41, appending
  // after telemetryOperationalMetricsEnabled(40) in registry order; the tail
  // entries below (bounds, issueLinks) each shifted one rank (41→42, 42→43,
  // 43→44) — the same additive-append discipline WARDEN-1331/1388
  // established, applied at the registry's own join.
  'telemetryFeatureAdoptionEnabled',
  // WARDEN-1331 — the pin MOVED by exactly one ADDITIVE entry: `bounds`, the
  // numeric-range metadata buildGetResponse now serves so the Settings UI can
  // derive its advertised min/max from the server instead of hand-copying it.
  // It is emitted last (registry order 41, after the telemetry consent keys)
  // precisely so this list's existing order is untouched. The key set + order
  // assertions below are deliberately NOT loosened — they now pin the new
  // shape, bounds included.
  'bounds',
  // WARDEN-1388 — the pin MOVED by exactly two ADDITIVE entries: the issue-key
  // link integration's toggle + per-project tracker mapping (roadmap
  // WARDEN-1386 slice 1). Registry orders 42/43, deliberately AFTER bounds(41)
  // so the same additive-append discipline WARDEN-1331 established keeps every
  // earlier position untouched — additive fields never insert into the pinned
  // order, they extend its tail.
  'issueLinksEnabled',
  'issueLinkTrackers',
  // WARDEN-2226 — one more ADDITIVE tail entry: the experimental-feature
  // switchboard (every non-core feature, all OFF by default). Order 45.
  'experimentalFeatures',
];

// The EXACT nested llm key order GET emits today.
const GET_LLM_KEYS = ['model', 'baseUrl', 'maxTokens', 'authTokenSet', 'authTokenTail'];

// Three planted cleartext secrets — used to prove GET masks ALL of them and PUT
// no-clobbers ALL of them in one shot (the unified secret contract).
const LLM_SECRET = 'sk-llm-cleartext-AAAA';
const TELEMETRY_SECRET = 'tok-telemetry-cleartext-BBBB';
const WEBHOOK_SECRET = 'sec-webhook-cleartext-CCCC';

let httpServer;
let baseUrl;
let originalHome;
let tempHome;
let configPath;
let originalCompanionEnv;

async function put(body) {
  const res = await fetch(`${baseUrl}/api/config`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { res, json: await res.json() };
}
async function get() {
  return (await (await fetch(`${baseUrl}/api/config`)).json());
}

before(async () => {
  // WARDEN-439: capture the ambient companion env BEFORE importing server.js
  // (server.js snapshots the override flag at import). Force it UNset so the
  // toggle is live-driven (override=false) and a PUT can flip the env var —
  // that is what makes applyCompanionToggle observable here.
  originalCompanionEnv = process.env.WARDEN_COMPANION_TRANSPORT;
  delete process.env.WARDEN_COMPANION_TRANSPORT;

  originalHome = process.env.HOME;
  tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-cfg-registry-'));
  process.env.HOME = tempHome;
  const wardenDir = path.join(tempHome, '.yatfa-warden');
  fs.mkdirSync(wardenDir, { recursive: true });
  configPath = path.join(wardenDir, 'config.json');
  // No config on disk → load() returns pure DEFAULTS. The default-resolution
  // block (run first) relies on this pristine state; later blocks seed values.

  const { app } = await import('./server.js');
  httpServer = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    httpServer.once('listening', resolve);
    httpServer.once('error', reject);
  });
  baseUrl = `http://127.0.0.1:${httpServer.address().port}`;
});

after(async () => {
  if (httpServer) await new Promise((r) => httpServer.close(r));
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalCompanionEnv === undefined) delete process.env.WARDEN_COMPANION_TRANSPORT;
  else process.env.WARDEN_COMPANION_TRANSPORT = originalCompanionEnv;
  try { fs.rmSync(tempHome, { recursive: true, force: true }); } catch { /* best-effort */ }
});

// RUN FIRST: the live cfg is pristine DEFAULTS (PUT is a patch and cannot reset
// a field, so the default-resolution assertions must run before any seed).
describe('/api/config GET default-resolution — the asymmetric rules (WARDEN-773)', () => {
  // A near-empty PUT (only hosts + watchPatterns, both already default) leaves
  // every other field at DEFAULTS, exercising every GET coercion: the !== false
  // default-true toggles, the === true strict toggle, the ?? '' string fallbacks,
  // the typeof-number-or-null maxTokens, and the Array.isArray-or-[] watch list.
  // These rules are non-uniform BY DESIGN (mirrors the PUT guards) and must
  // survive the registry derivation verbatim.
  it('resolves !== false toggles to true, === true to false, ?? "" to empty, maxTokens to null, watchPatterns to []', async () => {
    await put({ hosts: [], watchPatterns: [] });
    const body = await get();
    // !== false → default true (the two webhook category routings)
    assert.strictEqual(body.webhookAlertBudget, true, 'webhookAlertBudget defaults true via !== false');
    assert.strictEqual(body.webhookAlertDone, true, 'webhookAlertDone defaults true via !== false');
    // === true → strict (webhookEnabled defaults false when not literally true)
    assert.strictEqual(body.webhookEnabled, false, 'webhookEnabled is === true (strict)');
    // ?? '' → empty string fallbacks
    assert.strictEqual(body.telemetryEndpoint, '', 'telemetryEndpoint ?? ""');
    assert.strictEqual(body.webhookUrl, '', 'webhookUrl ?? ""');
    assert.strictEqual(body.llm.model, '', 'llm.model ?? ""');
    assert.strictEqual(body.llm.baseUrl, '', 'llm.baseUrl ?? ""');
    // typeof number ? value : null
    assert.strictEqual(body.llm.maxTokens, null, 'llm.maxTokens is null when not a number');
    assert.strictEqual(body.llm.authTokenSet, false, 'authTokenSet false when unset');
    assert.strictEqual(body.llm.authTokenTail, null, 'authTokenTail null when unset');
    // Array.isArray ? value : []
    assert.ok(Array.isArray(body.watchPatterns), 'watchPatterns coerced to array');
    assert.strictEqual(body.watchPatterns.length, 0, 'watchPatterns empty');
    // WARDEN-1388 — the issue-key integration's defaults: OFF, no mappings.
    assert.strictEqual(body.issueLinksEnabled, false, 'issueLinksEnabled defaults false (off by default)');
    assert.ok(Array.isArray(body.issueLinkTrackers), 'issueLinkTrackers coerced to array');
    assert.strictEqual(body.issueLinkTrackers.length, 0, 'issueLinkTrackers empty');
  });
});

describe('/api/config GET shape — byte-identical key set + order (WARDEN-773)', () => {
  // Seed a poll-safe but distinctive cfg (secrets planted for the masking
  // assertions; tokenBudgetEnabled + webhookEnabled both OFF so no poll arms).
  it('emits exactly the current top-level keys in the current order for a seeded cfg', async () => {
    await put({
      hosts: [],
      pollIntervalMs: 2000,
      tmuxSession: 'sess',
      connectTimeout: 12,
      observerConfirmMode: 'auto-safe',
      observerAutoStart: true,
      observerSessionTimeout: 45,
      llm: { model: 'm', baseUrl: 'http://x', maxTokens: 1024, authToken: LLM_SECRET },
      healthWarningThresholdMin: 7,
      healthCriticalThresholdMin: 90,
      tokenBudgetEnabled: false,
      tokenBudgetThresholdTokens: 500000,
      tokenBudgetWindowHours: 12,
      tokenBudgetPerSessionThresholdTokens: 250000,
      companionTransportEnabled: false,
      companionExcludedHosts: ['win-box'],
      telemetryEndpoint: 'http://endpoint',
      telemetryAuthToken: TELEMETRY_SECRET,
      webhookUrl: 'http://wh',
      webhookEnabled: false,
      webhookSecret: WEBHOOK_SECRET,
      webhookAlertBudget: false,
      webhookAlertDone: false,
      confirmDestructiveActions: false,
      notifyChatOps: false,
      notifyErrors: false,
      notifySuccess: false,
      notifyObserver: false,
      showHostTags: false,
      showTypeBadges: false,
      showStatusIndicators: false,
      showProjectBadges: true,
      hideOfflineHosts: true,
      watchPatterns: [{ id: 'w1', name: 'W', expression: 'x', mode: 'string', enabled: true }],
      telemetryIncidentsEnabled: false,
      telemetryNamesEnabled: false,
      // WARDEN-1388 — the issue-key integration: seeded BOTH forms (a
      // human-stated string entry and the structured storage shape) to prove
      // the PUT guard normalizes both onto one wire shape.
      issueLinksEnabled: true,
      issueLinkTrackers: [
        'warden=WARDEN@github.com/acme/warden/issues',
        { project: 'yatfa', prefix: 'YATFA', tracker: 'tracker.example.com/browse' },
      ],
    });
    const body = await get();
    assert.deepStrictEqual(Object.keys(body), GET_TOP_LEVEL_KEYS,
      'GET top-level key SET and ORDER must be byte-identical pre/post refactor');
  });

  it('emits exactly the current nested llm keys in the current order', async () => {
    const body = await get();
    assert.deepStrictEqual(Object.keys(body.llm), GET_LLM_KEYS,
      'llm nested key set and order must be byte-identical');
  });

  it('serves the numeric bounds the registry declares (WARDEN-1331)', async () => {
    // The additive metadata key the pin above moved for. Every numeric bound
    // in scope is emitted from the SAME descriptor the PUT guard reads, so the
    // advertised range cannot drift from the enforced one. One-sided bounds
    // omit the unbounded side; pollIntervalMs carries its uiRange (the WEB
    // INPUT band — the server deliberately does NOT clamp that field, whose
    // CLI consumer legitimately stores 1500 below the band).
    const body = await get();
    assert.deepStrictEqual(body.bounds, {
      pollIntervalMs: { min: 10_000, max: 120_000 },
      connectTimeout: { min: 1, max: 60 },
      observerSessionTimeout: { min: 1, max: 180 },
      'llm.maxTokens': { min: 1 },
      healthWarningThresholdMin: { min: 1 },
      healthCriticalThresholdMin: { min: 1 },
      tokenBudgetThresholdTokens: { min: 1 },
      tokenBudgetWindowHours: { min: 1 },
      tokenBudgetPerSessionThresholdTokens: { min: 1 },
    });
    // It is read-only metadata, not a field: a PUT carrying bounds must not
    // store anything (derived exposure is never applied, never persisted).
    await put({ bounds: { connectTimeout: { min: 999 } } });
    const after = await get();
    assert.deepStrictEqual(after.bounds.connectTimeout, { min: 1, max: 60 },
      'bounds is GET-only metadata — a PUT cannot rewrite it');
  });

  it('NEVER returns any of the three cleartext secrets anywhere in the GET body', async () => {
    // The three secrets are planted on disk (via the PUT above). GET must mask
    // every one: only {field}Set + {field}Tail appear, never the cleartext. This
    // is the unified security boundary — a registry that emits a secret as
    // `public` leaks it to every renderer fetch (WARDEN-773 regression #1).
    const text = await (await fetch(`${baseUrl}/api/config`)).text();
    assert.ok(!text.includes(LLM_SECRET), 'llm.authToken cleartext must never be on the wire');
    assert.ok(!text.includes(TELEMETRY_SECRET), 'telemetryAuthToken cleartext must never be on the wire');
    assert.ok(!text.includes(WEBHOOK_SECRET), 'webhookSecret cleartext must never be on the wire');
  });

  it('masks each secret as {field}Set (bool) + {field}Tail (last-4 or null)', async () => {
    const body = await get();
    // llm.authToken → nested
    assert.strictEqual(body.llm.authTokenSet, true);
    assert.strictEqual(body.llm.authTokenTail, LLM_SECRET.slice(-4));
    assert.ok(!('authToken' in body.llm), 'no cleartext authToken key on llm');
    // telemetryAuthToken → telemetryAuthTokenSet/Tail
    assert.strictEqual(body.telemetryAuthTokenSet, true);
    assert.strictEqual(body.telemetryAuthTokenTail, TELEMETRY_SECRET.slice(-4));
    assert.ok(!('telemetryAuthToken' in body), 'no cleartext telemetryAuthToken key');
    // webhookSecret → webhookSecretSet/Tail
    assert.strictEqual(body.webhookSecretSet, true);
    assert.strictEqual(body.webhookSecretTail, WEBHOOK_SECRET.slice(-4));
    assert.ok(!('webhookSecret' in body), 'no cleartext webhookSecret key');
  });
});

describe('/api/config PUT no-clobber — one save preserves all three stored secrets (WARDEN-773)', () => {
  // The unified no-clobber contract: a single PUT that touches other fields but
  // sends no cleartext secret must leave ALL THREE stored secrets intact (the UI
  // never seeds password fields, so every unchanged save depends on this).
  it('a PUT omitting all three secrets preserves every stored secret', async () => {
    await put({
      llm: { authToken: LLM_SECRET },
      telemetryAuthToken: TELEMETRY_SECRET,
      webhookSecret: WEBHOOK_SECRET,
    });
    // A save that changes unrelated fields and sends NO secret fields.
    await put({ hosts: ['x'], notifyErrors: false, telemetryIncidentsEnabled: false });
    const onDisk = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.strictEqual(onDisk.llm.authToken, LLM_SECRET, 'llm.authToken survived the save');
    assert.strictEqual(onDisk.telemetryAuthToken, TELEMETRY_SECRET, 'telemetryAuthToken survived the save');
    assert.strictEqual(onDisk.webhookSecret, WEBHOOK_SECRET, 'webhookSecret survived the save');
  });
});

// WARDEN-1388 — the issue-key integration's PUT guard (the `issueLinkTrackers`
// descriptor, type `issueLinkTrackers`, mirroring the watchPatterns contract):
// a sanitized array is persisted, a malformed-entry array is PARTIALLY applied
// (good entries in, bad dropped — the sanitizeWatchPatterns discipline) and a
// non-array is REFUSED outright (reported under WARDEN-1331's `refused` map,
// stored value untouched). The GET emission shape was pinned above.
describe('/api/config PUT issueLinkTrackers guard — sanitize-or-refuse (WARDEN-1388)', () => {
  it('stores a valid mapping in sanitized structured form, toggle as-is', async () => {
    const { res } = await put({
      issueLinksEnabled: true,
      issueLinkTrackers: ['warden=warden@github.com/acme/warden/issues/'],
    });
    assert.strictEqual(res.status, 200);
    const onDisk = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.strictEqual(onDisk.issueLinksEnabled, true, 'boolean persisted');
    // Prefix uppercased, trailing slash stripped, string entry → structured.
    assert.deepEqual(onDisk.issueLinkTrackers,
      [{ project: 'warden', prefix: 'WARDEN', tracker: 'github.com/acme/warden/issues' }],
      'the human-stated string entry is stored in the structured wire shape');
    const body = await get();
    assert.deepEqual(body.issueLinkTrackers, onDisk.issueLinkTrackers,
      'GET serves exactly what was stored (arrayOrEmpty passthrough)');
  });

  it('drops malformed entries, keeps the well-formed ones (no whole-save failure)', async () => {
    const { res } = await put({
      issueLinkTrackers: [
        'not-a-mapping',
        { project: 'ok', prefix: 'OK', tracker: 'ok.io/p' },
        { project: 'bad', prefix: '1BAD', tracker: 'ok.io/p' },
      ],
    });
    assert.strictEqual(res.status, 200);
    const onDisk = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.deepEqual(onDisk.issueLinkTrackers, [{ project: 'ok', prefix: 'OK', tracker: 'ok.io/p' }],
      'bad entries dropped, good entry kept');
  });

  it('REFUSES a non-array outright and leaves the stored mapping untouched', async () => {
    const { res, json } = await put({ issueLinkTrackers: { project: 'x' } });
    assert.strictEqual(res.status, 200, 'the route still answers 200 (refusal is reported, not an error)');
    assert.ok(json.refused && 'issueLinkTrackers' in json.refused,
      'the refused value is reported under the WARDEN-1331 refused map');
    const onDisk = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.deepEqual(onDisk.issueLinkTrackers, [{ project: 'ok', prefix: 'OK', tracker: 'ok.io/p' }],
      'the previous mapping survived the refused write');
  });
});

describe('/api/config PUT post-save side-effects — the four afterSave steps (WARDEN-773, Correction 2)', () => {
  // The proposal modeled only per-field guards + crossField + derived and
  // omitted the four post-save side-effects. A registry refactor that drops
  // afterSave silently breaks: telemetry changes need a restart, the companion
  // toggle needs a restart, budget/attention config is delayed up to 120s/60s.
  // These pin the two most security/live-critical ones end-to-end here (the
  // telemetry IPC forward incl. cleartext authToken, and the live companion
  // toggle); the full "all four fire" structural guarantee is pinned in the
  // registry unit test (config-schema.test.js → afterSave invokes every dep).

  it('forwards telemetry config to the Electron main process via process.send (incl. cleartext authToken)', async () => {
    // process.send exists only when the server is forked by electron/main.cjs.
    // Standalone node --test has no parent, so install a mock for the PUT and
    // assert it is called with the telemetry-config IPC payload carrying the
    // CLEARTEXT token (this internal main↔child channel is the one path the
    // cleartext travels — GET masks it from the renderer, but the transport
    // needs it; WARDEN-524/569).
    assert.ok(typeof process.send !== 'function', 'precondition: no parent IPC in test process');
    const sent = [];
    const originalSend = process.send;
    process.send = (msg) => sent.push(msg);
    try {
      await put({
        telemetryIncidentsEnabled: false,
        telemetryNamesEnabled: false,
        telemetryEndpoint: 'https://recv.example/ingest',
        telemetryAuthToken: TELEMETRY_SECRET,
      });
    } finally {
      if (originalSend === undefined) delete process.send;
      else process.send = originalSend;
    }
    const forward = sent.find((m) => m && m.type === 'telemetry-config');
    assert.ok(forward, 'process.send was called with a telemetry-config message');
    // WARDEN-1116 — consent travels as a per-CATEGORY map, not named booleans.
    // WARDEN-1479 — the fourth category joins the forwarded map additively.
    assert.deepStrictEqual(forward.categories, { incidents: false, names: false, 'operational-metrics': false, 'feature-adoption': false },
      'forwarded the per-category consent map');
    assert.strictEqual(forward.endpoint, 'https://recv.example/ingest', 'forwarded endpoint');
    assert.strictEqual(forward.authToken, TELEMETRY_SECRET,
      'the CLEARTEXT auth token is forwarded over the internal IPC channel (NOT masked here)');
  });

  it('does NOT call process.send when the server is standalone (no parent IPC)', async () => {
    // The forward is guarded by `typeof process.send === 'function'`. With no
    // mock installed, a standalone server must skip the IPC forward (no crash).
    assert.ok(typeof process.send !== 'function', 'precondition: no parent IPC');
    const res = await put({ telemetryIncidentsEnabled: false });
    assert.strictEqual(res.res.status, 200, 'PUT succeeds without parent IPC');
  });

  it('applies the companion transport toggle LIVE (env-var gate flips without a restart)', async () => {
    // applyCompanionToggle runs after save so a flip takes effect on the next op.
    // With the env NOT operator-overridden at boot (before() deletes it), the
    // toggle drives WARDEN_COMPANION_TRANSPORT directly — observable here.
    // (server.js primes '0' at import from the default-OFF cfg, so flip to ON.)
    await put({ companionTransportEnabled: true });
    assert.strictEqual(process.env.WARDEN_COMPANION_TRANSPORT, '1',
      'applyCompanionToggle fired: live gate flipped ON');
    await put({ companionTransportEnabled: false });
    assert.strictEqual(process.env.WARDEN_COMPANION_TRANSPORT, '0',
      'applyCompanionToggle fired: live gate flipped OFF');
  });
});
