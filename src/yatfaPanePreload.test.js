// WARDEN-2290 — the guest preload (electron/yatfa-pane-preload.cjs) loaded under
// node:vm with a fake `window` and an `ipcRenderer` stub: which page messages it
// forwards to the host, how it rebuilds them, and that it exposes nothing. Also
// the stand-in pane page driving the full message set. Not run in a real Electron
// web view (no Electron binary in the worker sandbox).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

import { startYatfaStandIn, STAND_IN_TOKEN } from './yatfaStandIn.js';

const FILE = new URL('../electron/yatfa-pane-preload.cjs', import.meta.url);
const ORIGIN = 'https://yatfa.example.com';
const AGENT = 'aaaaaaaa-0000-4000-8000-000000000001';

// Objects built inside the vm context carry that realm's prototypes; compare as plain data.
const plain = (x) => JSON.parse(JSON.stringify(x));

function load() {
  const sentRaw = [];
  const sent = { get length() { return sentRaw.length; }, get all() { return plain(sentRaw); } };
  const listeners = [];
  const hostHandlers = [];
  const postedRaw = [];
  const window = {
    location: { origin: ORIGIN },
    addEventListener: (type, fn) => listeners.push({ type, fn }),
  };
  // Non-enumerable: the exposure spec above lists the window's own keys.
  Object.defineProperty(window, 'postMessage', { value: (...a) => postedRaw.push(a) });
  const required = [];
  const sandbox = {
    window,
    require: (name) => {
      required.push(name);
      if (name !== 'electron') throw new Error(`unexpected require(${name})`);
      return { ipcRenderer: { sendToHost: (...a) => sentRaw.push(a), on: (...a) => hostHandlers.push(a) } };
    },
  };
  vm.runInNewContext(readFileSync(FILE, 'utf8'), sandbox, { filename: 'yatfa-pane-preload.cjs' });
  const l = listeners.filter((x) => x.type === 'message');
  assert.equal(l.length, 1);
  assert.equal(listeners.length, 1);
  const post = (data, over = {}) => l[0].fn({ source: window, origin: ORIGIN, data, ...over });
  post.raw = (ev) => l[0].fn(ev);
  // The host -> page leg (WARDEN-2295): one `yatfa-warden` handler; `fromHost(data)` plays a host message.
  const fromHost = (data) => hostHandlers[0][1]({}, data);
  return { sent, window, post, required, sandbox, hostHandlers, fromHost, posted: { get all() { return plain(postedRaw); } } };
}

const base = { source: 'yatfa-pane', version: 1 };
const VALID = [
  [{ ...base, type: 'ready', agent: { id: AGENT, name: 'Ada' }, capabilities: ['font_size', 'theme', 'focus'] },
    { ...base, type: 'ready', agent: { id: AGENT, name: 'Ada' }, capabilities: ['font_size', 'theme', 'focus'] }],
  [{ ...base, type: 'agent', id: AGENT, name: 'Ada' }, { ...base, type: 'agent', id: AGENT, name: 'Ada' }],
  [{ ...base, type: 'state', state: 'live', running: true }, { ...base, type: 'state', state: 'live', running: true }],
  [{ ...base, type: 'waiting', waiting: true }, { ...base, type: 'waiting', waiting: true }],
  [{ ...base, type: 'access_ended', reason: 'account_inactive' }, { ...base, type: 'access_ended', reason: 'account_inactive' }],
];

describe('yatfa pane guest preload', () => {
  test('it asks for nothing but electron, and exposes nothing to the page', () => {
    const { required, window, sandbox } = load();
    assert.deepEqual(required, ['electron']);
    assert.deepEqual(Object.keys(window).sort(), ['addEventListener', 'location']);
    assert.equal('contextBridge' in sandbox, false);
  });

  test('each of the five message types is forwarded once on the yatfa-pane channel', () => {
    for (const [input, expected] of VALID) {
      const { sent, post } = load();
      post(input);
      assert.deepEqual(sent.all, [['yatfa-pane', expected]], input.type);
    }
  });

  test('the forwarded message is rebuilt: extra fields dropped, booleans strict, capabilities whitelisted', () => {
    const { sent, post } = load();
    post({ ...base, type: 'state', state: 'ended', running: 'yes', extra: 'x' });
    post({ ...base, type: 'waiting', waiting: 1, secret: 'x' });
    post({ ...base, type: 'ready', agent: { id: AGENT, name: 'Ada', token: 'wdn_x' }, capabilities: ['theme', 'theme', 'evil', 7], extra: 1 });
    post({ ...base, type: 'access_ended', reason: 5, more: 1 });
    assert.deepEqual(sent.all.map((s) => s[1]), [
      { ...base, type: 'state', state: 'ended', running: false },
      { ...base, type: 'waiting', waiting: false },
      { ...base, type: 'ready', agent: { id: AGENT, name: 'Ada' }, capabilities: ['theme'] },
      { ...base, type: 'access_ended' },
    ]);
  });

  test('ready without an agent object is still forwarded, with no agent', () => {
    const { sent, post } = load();
    post({ ...base, type: 'ready' });
    assert.deepEqual(sent.all[0][1], { ...base, type: 'ready', capabilities: [] });
  });

  test('NOT forwarded: wrong source, other versions, unknown types, non-objects', () => {
    const { sent, post } = load();
    const bad = [
      { ...base, source: 'warden', type: 'waiting', waiting: true },
      { ...base, source: undefined, type: 'waiting', waiting: true },
      { ...base, version: 2, type: 'waiting', waiting: true },
      { ...base, version: '1', type: 'waiting', waiting: true },
      { ...base, version: undefined, type: 'waiting', waiting: true },
      { ...base, type: 'font_size', size: 12 },
      { ...base, type: 'bogus' },
      { ...base },
      null, undefined, 'yatfa-pane', 42, true, [], [base],
    ];
    for (const d of bad) post(d);
    assert.equal(sent.length, 0);
  });

  test('NOT forwarded: invalid state, missing agent fields, oversize strings', () => {
    const { sent, post } = load();
    const bad = [
      { ...base, type: 'state', state: 'bogus', running: true },
      { ...base, type: 'state', running: true },
      { ...base, type: 'agent', id: AGENT },
      { ...base, type: 'agent', id: AGENT, name: 5 },
      { ...base, type: 'agent', id: AGENT, name: 'x'.repeat(201) },
      { ...base, type: 'agent', id: 'x'.repeat(65), name: 'Ada' },
      { ...base, type: 'ready', agent: { id: AGENT, name: 'x'.repeat(201) } },
      { ...base, type: 'access_ended', reason: 'x'.repeat(201) },
    ];
    for (const d of bad) post(d);
    assert.equal(sent.length, 0);
  });

  test('NOT forwarded: a message from another window or another origin', () => {
    const { sent, post, window } = load();
    const ok = { ...base, type: 'waiting', waiting: true };
    post(ok, { source: { not: 'window' } });
    post(ok, { source: null });
    post(ok, { origin: 'https://evil.example.com' });
    post(ok, { origin: 'null' });
    post(ok, { origin: `${ORIGIN}.evil.example.com` });
    assert.equal(sent.length, 0);
    post(ok, { source: window });
    assert.equal(sent.length, 1);
  });

  test('a malformed event object never throws and forwards nothing', () => {
    const { sent, post } = load();
    for (const ev of [null, undefined, {}, { source: undefined }]) {
      assert.doesNotThrow(() => post.raw(ev));
    }
    assert.equal(sent.length, 0);
  });
});

describe('stand-in pane page drives the message set', () => {
  async function pageFor(script) {
    const si = await startYatfaStandIn();
    try {
      si.script({ pane: script });
      const res = await fetch(`${si.origin}/warden/agents/${AGENT}/session`, { headers: { authorization: `Bearer ${STAND_IN_TOKEN}` } });
      return { status: res.status, html: await res.text() };
    } finally {
      await si.stop();
    }
  }

  // Run the page's own <script> against a fake window; returns what it posted.
  function run(html) {
    const m = /<script>([\s\S]*?)<\/script>/.exec(html);
    if (!m) return null;
    const posted = [];
    const timers = [];
    vm.runInNewContext(m[1], {
      setTimeout: (fn, ms) => timers.push({ fn, ms }),
      window: { postMessage: (data, origin) => posted.push({ data, origin }) },
      location: { origin: ORIGIN },
    });
    return { posted, timers };
  }

  test('no messages scripted: the page carries no script', async () => {
    const { status, html } = await pageFor({ outcome: 'ok' });
    assert.equal(status, 200);
    assert.equal(html.includes('<script>'), false);
  });

  test('the full message set is posted to its own origin with source/version defaulted', async () => {
    const messages = [
      { type: 'ready', agent: { id: AGENT, name: 'Ada' }, capabilities: ['theme'] },
      { type: 'agent', id: AGENT, name: 'Ada' },
      { type: 'state', state: 'live', running: true },
      { type: 'waiting', waiting: true },
      { type: 'access_ended', reason: 'account_inactive' },
    ];
    const { html } = await pageFor({ outcome: 'ok', messages, delayMs: 5 });
    const r = run(html);
    assert.equal(r.timers[0].ms, 5);
    r.timers[0].fn();
    assert.deepEqual(plain(r.posted.map((p) => p.origin)), Array(5).fill(ORIGIN));
    assert.deepEqual(plain(r.posted.map((p) => p.data)), messages.map((m) => ({ source: 'yatfa-pane', version: 1, ...m })));
  });

  test('a message cannot break out of the script tag', async () => {
    const { html } = await pageFor({ outcome: 'ok', messages: [{ type: 'access_ended', reason: '</script><b>x' }] });
    assert.equal((html.match(/<\/script>/g) ?? []).length, 1);
    const r = run(html);
    r.timers[0].fn();
    assert.equal(r.posted[0].data.reason, '</script><b>x');
  });
});

describe('yatfa pane guest preload: Warden -> pane relay (WARDEN-2295)', () => {
  const W = { source: 'warden', version: 1 };

  test('exactly one host handler, on the yatfa-warden channel, separate from the inbound one', () => {
    const { hostHandlers } = load();
    assert.equal(hostHandlers.length, 1);
    assert.equal(hostHandlers[0][0], 'yatfa-warden');
    const src = readFileSync(FILE, 'utf8');
    assert.equal((src.match(/ipcRenderer\.on\(/g) ?? []).length, 1);
  });

  test('valid font_size, theme and focus yield one postMessage each, to the page origin', () => {
    const { fromHost, posted } = load();
    fromHost({ type: 'font_size', size: 14 });
    fromHost({ type: 'theme', theme: 'dark' });
    fromHost({ type: 'theme', theme: 'light' });
    fromHost({ type: 'focus', focused: true });
    fromHost({ type: 'focus', focused: false });
    assert.deepEqual(posted.all, [
      [{ ...W, type: 'font_size', size: 14 }, ORIGIN],
      [{ ...W, type: 'theme', theme: 'dark' }, ORIGIN],
      [{ ...W, type: 'theme', theme: 'light' }, ORIGIN],
      [{ ...W, type: 'focus', focused: true }, ORIGIN],
      [{ ...W, type: 'focus', focused: false }, ORIGIN],
    ]);
  });

  test('malformed host messages never reach the page', () => {
    const { fromHost, posted } = load();
    for (const bad of [
      { type: 'font_size', size: NaN }, { type: 'font_size', size: Infinity }, { type: 'font_size', size: '14' }, { type: 'font_size' },
      { type: 'theme', theme: 'solarized' }, { type: 'theme', theme: 1 }, { type: 'theme' },
      { type: 'focus', focused: 'true' }, { type: 'focus', focused: 1 }, { type: 'focus' },
      { type: 'ready' }, { type: 'eval', code: 'x' }, {}, null, undefined, 'font_size', 7, [],
    ]) fromHost(bad);
    assert.deepEqual(posted.all, []);
  });

  test('extra fields are stripped, and a host-supplied source or version is not trusted', () => {
    const { fromHost, posted } = load();
    fromHost({ type: 'font_size', size: 12, extra: 1, source: 'evil', version: 9 });
    fromHost({ type: 'focus', focused: true, __proto__: { x: 1 }, href: 'javascript:1' });
    assert.deepEqual(posted.all, [
      [{ ...W, type: 'font_size', size: 12 }, ORIGIN],
      [{ ...W, type: 'focus', focused: true }, ORIGIN],
    ]);
  });

  test('the relay forwards nothing to the host and exposes nothing to the page', () => {
    const { fromHost, sent, window, sandbox } = load();
    fromHost({ type: 'theme', theme: 'dark' });
    assert.equal(sent.length, 0);
    assert.deepEqual(Object.keys(window).sort(), ['addEventListener', 'location']);
    assert.equal('contextBridge' in sandbox, false);
    assert.doesNotMatch(readFileSync(FILE, 'utf8').replace(/^\s*\/\/.*$/gm, ''), /contextBridge/);
  });
});
