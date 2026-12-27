// Tests for summarizeRestoreStopped (src/lib/restoreStopped.ts, WARDEN-2250):
// the plain-words toast copy for POST /api/respawn-stopped and its tolerance of
// empty / malformed responses. Run: node restoreStopped.test.mjs (from web/).
import { transformWithOxc } from 'vite';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const __dirname = dirname(fileURLToPath(import.meta.url));
const file = resolve(__dirname, 'src/lib/restoreStopped.ts');
const { code } = await transformWithOxc(readFileSync(file, 'utf8'), file, {});
const tmp = mkdtempSync(join(tmpdir(), 'warden-restore-stopped-'));
const out = join(tmp, 'restoreStopped.mjs');
writeFileSync(out, code);
const { summarizeRestoreStopped, describeRestoreAll, asksBeforeRestore, RESTORE_STALE_MS } = await import(out);
rmSync(tmp, { recursive: true, force: true });

test('all restored → success, plural copy', () => {
  const s = summarizeRestoreStopped({ ok: true, restored: ['h:a', 'h:b'], skipped: [], failed: [] });
  assert.deepEqual(s.restored, ['h:a', 'h:b']);
  assert.equal(s.toast.variant, 'success');
  assert.equal(s.toast.message, 'Restored 2 chats');
});

test('singular chat copy', () => {
  assert.equal(summarizeRestoreStopped({ restored: ['h:a'] }).toast.message, 'Restored 1 chat');
});

test('mixed: restored + running + unreachable → warning with plain-word tail', () => {
  const s = summarizeRestoreStopped({
    restored: ['h:a', 'h:b', 'h:c', 'h:d', 'h:e'],
    skipped: [{ id: 'h:x', reason: 'running' }, { id: 'g:y', reason: 'unreachable' }, { id: 'g:z', reason: 'unreachable' }],
    failed: [],
  });
  assert.equal(s.alreadyRunning, 1);
  assert.equal(s.unreachable, 2);
  assert.equal(s.toast.variant, 'warning');
  assert.equal(s.toast.message, 'Restored 5 chats — 1 was already running, 2 could not be reached (not touched)');
});

test('running only is still success', () => {
  const s = summarizeRestoreStopped({ restored: ['h:a'], skipped: [{ id: 'h:b', reason: 'running' }, { id: 'h:c', reason: 'running' }] });
  assert.equal(s.toast.variant, 'success');
  assert.equal(s.toast.message, 'Restored 1 chat — 2 were already running');
});

test('failures → warning when some restored, error when none', () => {
  const some = summarizeRestoreStopped({ restored: ['h:a'], failed: [{ id: 'h:b', error: 'boom' }] });
  assert.equal(some.toast.variant, 'warning');
  assert.deepEqual(some.failed, [{ id: 'h:b', error: 'boom' }]);
  assert.match(some.toast.message, /1 failed to restart/);
  const none = summarizeRestoreStopped({ failed: [{ id: 'h:b', error: 'boom' }] });
  assert.equal(none.toast.variant, 'error');
  assert.equal(none.toast.message, 'Restored no chats — 1 failed to restart');
});

test('all lists empty → "Nothing to restore"', () => {
  const s = summarizeRestoreStopped({ ok: true, restored: [], skipped: [], failed: [] });
  assert.equal(s.toast.message, 'Nothing to restore');
  assert.equal(s.toast.variant, 'success');
});

test('malformed / absent input never throws and reads as empty', () => {
  for (const bad of [undefined, null, 5, 'x', [], {}, { restored: 'nope', skipped: 3, failed: { a: 1 } },
    { restored: [1, null, 'h:a'], skipped: [null, 'x', { reason: 'weird' }], failed: [null, { id: 7 }] }]) {
    const s = summarizeRestoreStopped(bad);
    assert.ok(Array.isArray(s.restored) && Array.isArray(s.failed));
    assert.equal(typeof s.toast.message, 'string');
  }
  assert.equal(summarizeRestoreStopped(null).toast.message, 'Nothing to restore');
  const s = summarizeRestoreStopped({ restored: [1, null, 'h:a'], failed: [null, { id: 7 }] });
  assert.deepEqual(s.restored, ['h:a']);
  assert.deepEqual(s.failed, [{ id: '', error: 'unknown error' }]);
});

// ---- describeRestoreAll (WARDEN-2268) ----
const NOW = 1_800_000_000_000;
const row = (o = {}) => ({ host: 'h1', kind: 'tmux', cmd: 'claude', active: false, lastActivity: NOW - 1000, ...o });

test('describeRestoreAll: empty list → total 0, nothing to claim', () => {
  const d = describeRestoreAll([], 'h1', NOW);
  assert.deepEqual([d.total, d.withCommand, d.plain, d.stale], [0, 0, 0, 0]);
  assert.equal(d.message.startsWith('Start 0 stopped chats on h1?'), true);
  assert.doesNotMatch(d.message, /own command|two weeks/);
});

test('describeRestoreAll: counts total, own-command, plain and stale', () => {
  const chats = [
    row({ cmd: 'claude' }),
    row({ cmd: 'bash' }),
    row({ cmd: '' }),
    row({ cmd: '', lastActivity: NOW - RESTORE_STALE_MS - 1 }),
    row({ cmd: 'claude', lastActivity: undefined }),
  ];
  const d = describeRestoreAll(chats, 'h1', NOW);
  assert.equal(d.total, 5);
  assert.equal(d.withCommand, 3);
  assert.equal(d.plain, 2);
  assert.equal(d.stale, 2);
  assert.match(d.message, /^Start 5 stopped chats on h1\? 3 will run their own command\. 2 have been stopped for more than two weeks\./);
  assert.match(d.message, /recorded folder/);
  assert.match(d.message, /still ask before running it/);
});

test('describeRestoreAll: 14-day boundary — exactly 14 days is not stale, one ms older is', () => {
  const d = describeRestoreAll([
    row({ lastActivity: NOW - RESTORE_STALE_MS }),
    row({ lastActivity: NOW - RESTORE_STALE_MS - 1 }),
  ], 'h1', NOW);
  assert.equal(d.stale, 1);
});

test('describeRestoreAll: singular wording', () => {
  const d = describeRestoreAll([row({ lastActivity: undefined })], 'h1', NOW);
  assert.equal(d.message.startsWith('Start 1 stopped chat on h1? 1 will run its own command. 1 has been stopped for more than two weeks.'), true);
});

test('describeRestoreAll: only this host\'s stopped respawnable tmux rows count', () => {
  const d = describeRestoreAll([
    row(),
    row({ host: 'h2' }),
    row({ active: true }),
    row({ active: null }),
    row({ cmd: undefined }),
    row({ kind: 'yatfa' }),
  ], 'h1', NOW);
  assert.equal(d.total, 1);
});

// ---- asksBeforeRestore / "asking" count (WARDEN-2280) ----
test('asksBeforeRestore: only a tmux plain shell with a non-blank restoreCmd', () => {
  assert.equal(asksBeforeRestore({ kind: 'tmux', cmd: '', restoreCmd: 'claude --resume abc' }), true);
  assert.equal(asksBeforeRestore({ kind: 'tmux', cmd: 'claude', restoreCmd: 'claude --resume abc' }), false, 'non-empty cmd ignores restoreCmd');
  for (const restoreCmd of ['', '   ', '\t\n', undefined, null, 5]) {
    assert.equal(asksBeforeRestore({ kind: 'tmux', cmd: '', restoreCmd }), false, JSON.stringify(restoreCmd));
  }
  assert.equal(asksBeforeRestore({ kind: 'tmux', restoreCmd: 'x' }), false, 'no cmd key');
  assert.equal(asksBeforeRestore({ kind: 'yatfa', cmd: '', restoreCmd: 'x' }), false);
});

test('describeRestoreAll: 3 stopped plain shells, 2 with restoreCmd → "2 will ask"', () => {
  const d = describeRestoreAll([
    row({ cmd: '', restoreCmd: 'claude --resume abc' }),
    row({ cmd: '', restoreCmd: 'vim' }),
    row({ cmd: '' }),
  ], 'h1', NOW);
  assert.equal(d.asking, 2);
  assert.equal(d.total, 3);
  assert.match(d.message, /2 will ask before running a saved command; answering no leaves a plain shell/);
  assert.doesNotMatch(d.message, /still ask before running it/);
});

test('describeRestoreAll: asking ignores non-empty cmd, blank restoreCmd, running and other-host chats; falls back to generic copy', () => {
  const d = describeRestoreAll([
    row({ cmd: 'claude', restoreCmd: 'claude --resume abc' }),
    row({ cmd: '', restoreCmd: '   ' }),
    row({ cmd: '', restoreCmd: 'vim', active: true }),
    row({ cmd: '', restoreCmd: 'vim', host: 'h2' }),
  ], 'h1', NOW);
  assert.equal(d.asking, 0);
  assert.match(d.message, /still ask before running it/);
  assert.doesNotMatch(d.message, /will ask before running a saved command/);
});
