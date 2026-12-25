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
const { summarizeRestoreStopped } = await import(out);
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
