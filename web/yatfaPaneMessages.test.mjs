// WARDEN-2290 — the host side of what a yatfa Session pane says back: the pure
// parser/reducer (re-validation of the guest's forwarded messages) and static
// source guards for the tile wiring (no DOM runner in this repo).
//
// Run: node --test yatfaPaneMessages.test.mjs   (from web/)
import { transformWithOxc } from 'vite';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';

const __dirname = dirname(fileURLToPath(import.meta.url));
const tmpDir = mkdtempSync(join(__dirname, '.tmp-yatfapanemsg-test-'));
after(() => rmSync(tmpDir, { recursive: true, force: true }));

const srcPath = resolve(__dirname, 'src/lib/yatfaPaneMessages.ts');
const { code } = await transformWithOxc(readFileSync(srcPath, 'utf8'), srcPath, {});
writeFileSync(join(tmpDir, 'yatfaPaneMessages.mjs'), code);
const M = await import(join(tmpDir, 'yatfaPaneMessages.mjs'));
const read = (rel) => readFileSync(resolve(__dirname, rel), 'utf8');

const base = { source: 'yatfa-pane', version: 1 };
const A = 'aaaaaaaa-0000-4000-8000-000000000001';

test('parsePaneMessage: the five v1 types parse to rebuilt messages, extra fields dropped', () => {
  assert.deepEqual(M.parsePaneMessage({ ...base, type: 'ready', agent: { id: A, name: 'Ada', x: 1 }, capabilities: ['theme', 'nope', 'theme'], y: 2 }),
    { type: 'ready', agent: { id: A, name: 'Ada' }, capabilities: ['theme'] });
  assert.deepEqual(M.parsePaneMessage({ ...base, type: 'ready' }), { type: 'ready', agent: null, capabilities: [] });
  assert.deepEqual(M.parsePaneMessage({ ...base, type: 'agent', id: A, name: 'Ada' }), { type: 'agent', id: A, name: 'Ada' });
  assert.deepEqual(M.parsePaneMessage({ ...base, type: 'state', state: 'live', running: true }), { type: 'state', state: 'live', running: true });
  assert.deepEqual(M.parsePaneMessage({ ...base, type: 'waiting', waiting: true }), { type: 'waiting', waiting: true });
  assert.deepEqual(M.parsePaneMessage({ ...base, type: 'access_ended', reason: 'account_inactive' }), { type: 'access_ended', reason: 'account_inactive' });
});

test('parsePaneMessage: booleans are strict and a missing/blank reason is null', () => {
  assert.deepEqual(M.parsePaneMessage({ ...base, type: 'state', state: 'ended', running: 'true' }), { type: 'state', state: 'ended', running: false });
  assert.deepEqual(M.parsePaneMessage({ ...base, type: 'waiting', waiting: 1 }), { type: 'waiting', waiting: false });
  assert.deepEqual(M.parsePaneMessage({ ...base, type: 'access_ended' }), { type: 'access_ended', reason: null });
  assert.deepEqual(M.parsePaneMessage({ ...base, type: 'access_ended', reason: '' }), { type: 'access_ended', reason: null });
  assert.deepEqual(M.parsePaneMessage({ ...base, type: 'access_ended', reason: 7 }), { type: 'access_ended', reason: null });
});

test('parsePaneMessage: wrong source/version, unknown type, bad state, oversize strings and non-objects are null', () => {
  const bad = [
    { ...base, source: 'warden', type: 'waiting', waiting: true },
    { ...base, version: 2, type: 'waiting', waiting: true },
    { ...base, version: '1', type: 'waiting', waiting: true },
    { ...base, type: 'font_size', size: 12 },
    { ...base, type: 'state', state: 'bogus', running: true },
    { ...base, type: 'agent', id: A },
    { ...base, type: 'agent', id: A, name: 'x'.repeat(201) },
    { ...base, type: 'ready', agent: { id: A, name: 'x'.repeat(201) } },
    { ...base, type: 'access_ended', reason: 'x'.repeat(201) },
    null, undefined, 'yatfa-pane', 3, [], [{ ...base, type: 'waiting', waiting: true }],
  ];
  for (const b of bad) assert.equal(M.parsePaneMessage(b), null, JSON.stringify(b)?.slice(0, 60));
});

test('paneMessageFromIpc: only the yatfa-pane channel, first argument, still re-validated', () => {
  const good = { ...base, type: 'waiting', waiting: true };
  assert.deepEqual(M.paneMessageFromIpc({ channel: 'yatfa-pane', args: [good] }), { type: 'waiting', waiting: true });
  assert.equal(M.paneMessageFromIpc({ channel: 'other', args: [good] }), null);
  assert.equal(M.paneMessageFromIpc({ channel: 'yatfa-pane', args: [] }), null);
  assert.equal(M.paneMessageFromIpc({ channel: 'yatfa-pane', args: 'x' }), null);
  assert.equal(M.paneMessageFromIpc({ channel: 'yatfa-pane', args: [{ ...good, version: 9 }] }), null);
  assert.equal(M.paneMessageFromIpc(null), null);
});

test('reducePane: name, state, running, waiting fold in; ready/agent with a blank name keep the old one', () => {
  let v = M.initialPaneView();
  assert.deepEqual(v, { name: null, state: 'connecting', running: false, waiting: false, accessEnded: null });
  v = M.reducePane(v, { type: 'ready', agent: { id: A, name: 'Ada' }, capabilities: [] });
  assert.equal(v.name, 'Ada');
  v = M.reducePane(v, { type: 'agent', id: A, name: 'Ada 2' });
  assert.equal(v.name, 'Ada 2');
  v = M.reducePane(v, { type: 'agent', id: A, name: '' });
  assert.equal(v.name, 'Ada 2');
  v = M.reducePane(v, { type: 'ready', agent: null, capabilities: [] });
  assert.equal(v.name, 'Ada 2');
  v = M.reducePane(v, { type: 'state', state: 'live', running: true });
  assert.deepEqual([v.state, v.running], ['live', true]);
  v = M.reducePane(v, { type: 'waiting', waiting: true });
  assert.equal(v.waiting, true);
  v = M.reducePane(v, { type: 'state', state: 'disconnected', running: false });
  assert.deepEqual([v.state, v.running, v.waiting], ['disconnected', false, true]);
});

test('reducePane: access_ended is terminal until a new prepare resets the view', () => {
  let v = M.reducePane(M.initialPaneView(), { type: 'state', state: 'live', running: true });
  v = M.reducePane(v, { type: 'access_ended', reason: 'account_inactive' });
  assert.deepEqual(v.accessEnded, { reason: 'account_inactive' });
  const ended = v;
  for (const m of [
    { type: 'state', state: 'connecting', running: false },
    { type: 'waiting', waiting: true },
    { type: 'agent', id: A, name: 'Other' },
    { type: 'ready', agent: { id: A, name: 'Other' }, capabilities: [] },
    { type: 'access_ended', reason: 'other' },
  ]) assert.equal(M.reducePane(ended, m), ended);
  assert.deepEqual(M.initialPaneView().accessEnded, null);
});

test('tile source: the ipc-message listener is attached to the webview and removed again', () => {
  const tile = read('src/components/YatfaSessionTile.tsx').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.match(tile, /webviewRef/);
  assert.match(tile, /<webview partition=\{state\.partition\} src=\{state\.src\} ref=\{webviewRef\}/);
  assert.match(tile, /addEventListener\('ipc-message', onIpc\)/);
  assert.match(tile, /removeEventListener\('ipc-message', onIpc\)/);
  assert.match(tile, /paneMessageFromIpc\(/);
  assert.match(tile, /reducePane\(v, msg\)/);
  // A fresh prepare starts from a fresh view, so "access ended" never outlives a Try again.
  assert.match(tile, /setPane\(initialPaneView\(\)\)/);
});

test('tile source: access_ended renders Warden’s notice INSTEAD of the webview; close still only calls onClose', () => {
  const tile = read('src/components/YatfaSessionTile.tsx').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const i = tile.indexOf("state.kind === 'ready' && accessEnded ?");
  assert.ok(i > 0);
  const j = tile.indexOf('<webview ');
  assert.ok(j > i, 'the access-ended branch comes before, and excludes, the webview branch');
  const notice = tile.slice(i, j);
  assert.match(notice, /Access to this session has ended/);
  assert.match(notice, /pane\.accessEnded\?\.reason/);
  assert.match(notice, /onClick=\{\(e\) => \{ e\.stopPropagation\(\); retry\(\); \}\}/);
  assert.equal((tile.match(/<webview /g) ?? []).length, 1);
  assert.match(tile, /waiting for you/);
  assert.match(tile, /onClose\(\)/);
  assert.doesNotMatch(tile, /api\/kill|fetch\(|token|Authorization|preload/i);
});

test('tile source: each reported state maps to a StatusDot tone and variant with a non-colour label', () => {
  const tile = read('src/components/YatfaSessionTile.tsx');
  assert.match(tile, /live: \{ tone: 'green', variant: 'solid'/);
  assert.match(tile, /connecting: \{ tone: 'yellow', variant: 'pulse'/);
  assert.match(tile, /disconnected: \{ tone: 'gray', variant: 'ring'/);
  assert.match(tile, /ended: \{ tone: 'gray', variant: 'square'/);
});
