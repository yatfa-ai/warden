// WARDEN-2282 — the server-child half of the Session-pane credential handoff
// (src/yatfaPaneCredential.js), against a REAL connection manager with a
// temp-file store and the scripted stand-in.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { pollUntil } from './testWait.js';
import { createYatfaConnection } from './yatfaConnection.js';
import { createYatfaCredentialStore } from './yatfaCredentialStore.js';
import { startYatfaStandIn, STAND_IN_TOKEN } from './yatfaStandIn.js';
import {
  answerPaneCredentialRequest,
  attachPaneCredentialResponder,
  PANE_REQUEST_TYPE,
  PANE_REPLY_TYPE,
} from './yatfaPaneCredential.js';

async function setup(t, { on = true, connect = true } = {}) {
  const si = await startYatfaStandIn();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-ypane-'));
  const manager = createYatfaConnection({
    store: createYatfaCredentialStore({ file: path.join(dir, 'yatfa-credential.json') }),
    computerName: "Ada's MacBook",
    clientOptions: { sleepImpl: async () => {} },
  });
  const cfg = { experimentalFeatures: { yatfaAgents: on } };
  t.after(async () => {
    await manager.cancel();
    await si.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  if (connect) {
    await manager.begin(si.origin);
    await manager.idle();
  }
  return { si, manager, cfg };
}

describe('answerPaneCredentialRequest', () => {
  test('connected with the switch on: the reply carries the origin and the credential', async (t) => {
    const { si, manager, cfg } = await setup(t);
    const reply = await answerPaneCredentialRequest({ cfg, manager }, { type: PANE_REQUEST_TYPE, id: 'p1' });
    assert.deepEqual(reply, { type: PANE_REPLY_TYPE, id: 'p1', ok: true, origin: si.origin, token: STAND_IN_TOKEN });
  });

  test('the switch off: feature_off, even while connected, and no token in the reply', async (t) => {
    const { manager, cfg } = await setup(t, { on: false });
    const reply = await answerPaneCredentialRequest({ cfg, manager }, { type: PANE_REQUEST_TYPE, id: 'p2' });
    assert.deepEqual(reply, { type: PANE_REPLY_TYPE, id: 'p2', ok: false, reason: 'feature_off' });
    assert.ok(!JSON.stringify(reply).includes('wdn_'));
  });

  test('the switch on but nothing connected: not_connected', async (t) => {
    const { manager, cfg } = await setup(t, { connect: false });
    const reply = await answerPaneCredentialRequest({ cfg, manager }, { type: PANE_REQUEST_TYPE, id: 'p3' });
    assert.deepEqual(reply, { type: PANE_REPLY_TYPE, id: 'p3', ok: false, reason: 'not_connected' });
  });

  test('a throwing manager is not_connected, never a rejection', async () => {
    const manager = { credential: async () => { throw new Error('wdn_leak'); } };
    const reply = await answerPaneCredentialRequest({ cfg: { experimentalFeatures: { yatfaAgents: true } }, manager }, { id: 1 });
    assert.deepEqual(reply, { type: PANE_REPLY_TYPE, id: 1, ok: false, reason: 'not_connected' });
  });

  test('a disconnect is honoured by the very next request', async (t) => {
    const { manager, cfg } = await setup(t);
    assert.equal((await answerPaneCredentialRequest({ cfg, manager }, { id: 'a' })).ok, true);
    await manager.disconnect();
    assert.equal((await answerPaneCredentialRequest({ cfg, manager }, { id: 'b' })).reason, 'not_connected');
  });
});

describe('attachPaneCredentialResponder', () => {
  test('answers only pane requests, over the channel, and logs nothing containing wdn_', async (t) => {
    const { si, manager, cfg } = await setup(t);
    const sent = [];
    let handler = null;
    const logged = [];
    const orig = { log: console.log, warn: console.warn, error: console.error };
    console.log = (...a) => logged.push(a.join(' '));
    console.warn = (...a) => logged.push(a.join(' '));
    console.error = (...a) => logged.push(a.join(' '));
    t.after(() => Object.assign(console, orig));

    const off = attachPaneCredentialResponder({
      cfg, manager, send: (m) => sent.push(m), onMessage: (fn) => { handler = fn; return () => { handler = null; }; },
    });
    handler({ type: 'yatfa-cipher-reply', id: 'x' });
    handler(null);
    handler({ type: PANE_REQUEST_TYPE, id: 'p9' });
    await pollUntil(() => sent.length >= 1, { what: 'the pane request to be answered over the channel' });
    await new Promise((r) => setImmediate(r)); // a (wrong) extra reply would be sent in the same turn
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0], { type: PANE_REPLY_TYPE, id: 'p9', ok: true, origin: si.origin, token: STAND_IN_TOKEN });
    assert.deepEqual(logged.filter((l) => l.includes('wdn_')), []);
    off();
    assert.equal(handler, null);
  });

  test('no channel registers nothing', () => {
    assert.equal(attachPaneCredentialResponder({ cfg: {}, manager: {} }), null);
    assert.equal(attachPaneCredentialResponder({ cfg: {}, manager: {}, send: () => {} }), null);
  });

  test('a closed channel (send throwing) does not crash the responder', async (t) => {
    const { manager, cfg } = await setup(t);
    let handler;
    attachPaneCredentialResponder({ cfg, manager, send: () => { throw new Error('closed'); }, onMessage: (fn) => { handler = fn; } });
    handler({ type: PANE_REQUEST_TYPE, id: 'z' });
    await new Promise((r) => setTimeout(r, 30));
  });
});
