// WARDEN-2286 — the `yatfa-pane:prepare` half in Electron main: preparePane
// (electron/yatfa-pane.cjs) with an injected credential client, plus source
// guards for the wiring in main.cjs / preload.cjs.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const pane = require('../electron/yatfa-pane.cjs');

const ORIGIN = 'https://yatfa.example.com';
const AGENT = 'aaaaaaaa-0000-4000-8000-000000000001';
const TOKEN = `wdn_SENTINEL_${'abcdefghijklmnopqrstuvwxyz012345'}`;
const URL_ = `${ORIGIN}/warden/agents/${AGENT}/session`;

describe('preparePane', () => {
  test('origin known: src equals paneUrl(origin, id), the origin is handed to main, no token appears', async () => {
    const r = await pane.preparePane({ request: async () => ({ ok: true, origin: ORIGIN, token: TOKEN }), agentId: AGENT });
    assert.deepEqual(r, { ok: true, origin: ORIGIN, src: URL_, partition: pane.panePartition(AGENT) });
    assert.equal(r.partition, `yatfa-pane:${AGENT}`);
    assert.equal(r.src, pane.paneUrl(ORIGIN, AGENT));
    assert.ok(!JSON.stringify(r).includes(TOKEN));
  });

  test('feature off and not connected pass through; anything else is failed; no token text', async () => {
    for (const [reply, reason] of [
      [{ ok: false, reason: 'feature_off' }, 'feature_off'],
      [{ ok: false, reason: 'not_connected' }, 'not_connected'],
      [{ ok: false, reason: 'timeout' }, 'failed'],
      [{ ok: false, reason: `leak ${TOKEN}` }, 'failed'],
      [{ ok: false }, 'failed'],
      [null, 'failed'],
    ]) {
      const r = await pane.preparePane({ request: async () => reply, agentId: AGENT });
      assert.deepEqual(r, { ok: false, reason });
      assert.ok(!JSON.stringify(r).includes(TOKEN));
    }
  });

  test('a throwing or rejecting credential client is failed', async () => {
    for (const request of [() => { throw new Error(TOKEN); }, async () => { throw new Error(TOKEN); }]) {
      const r = await pane.preparePane({ request, agentId: AGENT });
      assert.deepEqual(r, { ok: false, reason: 'failed' });
    }
  });

  test('a reply whose origin is not a bare http(s) origin gives no src', async () => {
    for (const origin of [`${ORIGIN}/app`, 'ftp://x.example.com', '', undefined]) {
      const r = await pane.preparePane({ request: async () => ({ ok: true, origin, token: TOKEN }), agentId: AGENT });
      assert.deepEqual(r, { ok: false, reason: 'failed' });
    }
  });

  test('a bad agent id is refused without ever asking for a credential', async () => {
    for (const bad of ['', 'abc', `${AGENT}/../x`, `${AGENT}/session`, `${AGENT}?x=1`, 42, null, undefined, {}]) {
      let asked = 0;
      const r = await pane.preparePane({ request: async () => { asked += 1; return { ok: true, origin: ORIGIN, token: TOKEN }; }, agentId: bad });
      assert.deepEqual(r, { ok: false, reason: 'failed' }, String(bad));
      assert.equal(asked, 0);
    }
  });

  test('end to end with the real credential client: a child reply becomes a src and the vet then accepts it', async () => {
    const sent = [];
    const client = pane.createPaneCredentialClient({ send: (m) => sent.push(m) });
    const p = pane.preparePane({ request: () => client.request(), agentId: AGENT });
    assert.equal(sent.length, 1);
    client.handleMessage({ type: pane.PANE_REPLY_TYPE, id: sent[0].id, ok: true, origin: ORIGIN, token: TOKEN });
    const r = await p;
    assert.equal(r.src, URL_);
    const params = { src: r.src, partition: r.partition };
    assert.equal(pane.vetPaneAttach(params, { expectedPaneUrl: pane.paneUrl(r.origin, AGENT) }).ok, true);
  });

  test('end to end: not connected reply', async () => {
    const sent = [];
    const client = pane.createPaneCredentialClient({ send: (m) => sent.push(m) });
    const p = pane.preparePane({ request: () => client.request(), agentId: AGENT });
    client.handleMessage({ type: pane.PANE_REPLY_TYPE, id: sent[0].id, ok: false, reason: 'not_connected' });
    assert.deepEqual(await p, { ok: false, reason: 'not_connected' });
  });
});

describe('wiring source guards', () => {
  const main = readFileSync(new URL('../electron/main.cjs', import.meta.url), 'utf8');
  const preload = readFileSync(new URL('../electron/preload.cjs', import.meta.url), 'utf8');

  test('webviewTag: true appears exactly once in main.cjs, inside the main window webPreferences', () => {
    assert.equal(main.split('webviewTag: true').length - 1, 1);
    const opts = main.slice(main.indexOf('const opts = {'), main.indexOf('win = new BrowserWindow(opts)'));
    assert.match(opts, /webPreferences: \{[^}]*webviewTag: true/);
  });

  test('the attach vet is unchanged: it still pins the exact pane URL on the known origin', () => {
    assert.match(main, /\/\^https\?:\\\/\\\/\[\^\/\]\+\\\/warden\\\/agents\\\/\(\[\^\/\]\+\)\\\/session\$\//);
    assert.match(main, /yatfaPane\.vetPaneAttach\(params, \{ expectedPaneUrl: expected, webPreferences \}\)/);
  });

  test('the prepare handler returns only ok/src/partition/reason and learns the origin from preparePane', () => {
    const i = main.indexOf("ipcMain.handle('yatfa-pane:prepare'");
    assert.ok(i > 0);
    const block = main.slice(i, main.indexOf('\n});', i));
    assert.match(block, /yatfaPane\.preparePane\(/);
    assert.match(block, /yatfaPaneOrigin = r\.origin/);
    assert.match(block, /return \{ ok: true, src: r\.src, partition: r\.partition \}/);
    assert.match(block, /return \{ ok: false, reason: r\.reason \}/);
    assert.doesNotMatch(block, /token|console\./);
  });

  test('the preload exposes prepareYatfaPane over that one channel', () => {
    assert.match(preload, /prepareYatfaPane: \(agentId\) => ipcRenderer\.invoke\('yatfa-pane:prepare', agentId\)/);
  });
});
