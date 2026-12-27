// Tests for src/lib/forgetStopped.ts (WARDEN-2288): the toast summary of
// POST /api/forget-stopped and the "Clear stopped" confirm-dialog preview.
// Run: node --test forgetStopped.test.mjs (from web/).
import { transformWithOxc } from 'vite';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const __dirname = dirname(fileURLToPath(import.meta.url));
const file = resolve(__dirname, 'src/lib/forgetStopped.ts');
const { code } = await transformWithOxc(readFileSync(file, 'utf8'), file, {});
const tmp = mkdtempSync(join(tmpdir(), 'warden-forget-stopped-'));
const out = join(tmp, 'forgetStopped.mjs');
writeFileSync(out, code);
const { summarizeForgetStopped, describeForgetStopped, isClearableStopped } = await import(out);
rmSync(tmp, { recursive: true, force: true });

test('all cleared → success, plural copy', () => {
  const ids = Array.from({ length: 34 }, (_, i) => `h:s${i}`);
  const s = summarizeForgetStopped({ ok: true, cleared: ids, skipped: [] });
  assert.equal(s.cleared.length, 34);
  assert.equal(s.toast.variant, 'success');
  assert.equal(s.toast.message, 'Cleared 34 stopped chats');
});

test('singular copy', () => {
  assert.equal(summarizeForgetStopped({ cleared: ['h:a'] }).toast.message, 'Cleared 1 stopped chat');
});

test('partial: cleared + running + unreachable → warning naming what was kept', () => {
  const s = summarizeForgetStopped({
    cleared: Array.from({ length: 30 }, (_, i) => `h:${i}`),
    skipped: [
      { id: 'h:a', reason: 'running' }, { id: 'h:b', reason: 'running' },
      { id: 'h:c', reason: 'unreachable' }, { id: 'h:d', reason: 'unreachable' },
    ],
  });
  assert.equal(s.alreadyRunning, 2);
  assert.equal(s.unreachable, 2);
  assert.equal(s.toast.variant, 'warning');
  assert.equal(s.toast.message, 'Cleared 30 stopped chats — 2 were already running (kept), 2 could not be reached (not touched)');
});

test('running only skipped (some cleared) stays success; singular "was"', () => {
  const s = summarizeForgetStopped({ cleared: ['h:a'], skipped: [{ id: 'h:b', reason: 'running' }] });
  assert.equal(s.toast.variant, 'success');
  assert.equal(s.toast.message, 'Cleared 1 stopped chat — 1 was already running (kept)');
});

test('unreachable only → error toast saying nothing was cleared', () => {
  const s = summarizeForgetStopped({ cleared: [], skipped: [{ id: 'h:a', reason: 'unreachable' }, { id: 'h:b', reason: 'unreachable' }] });
  assert.equal(s.cleared.length, 0);
  assert.equal(s.toast.variant, 'error');
  assert.match(s.toast.message, /^Nothing was cleared/);
  assert.match(s.toast.message, /2 could not be reached \(not touched\)/);
});

test('nothing cleared because everything was running → warning, nothing cleared', () => {
  const s = summarizeForgetStopped({ cleared: [], skipped: [{ id: 'h:a', reason: 'running' }] });
  assert.equal(s.toast.variant, 'warning');
  assert.equal(s.toast.message, 'Nothing was cleared — 1 was already running (kept)');
});

test('empty response → "Nothing to clear"', () => {
  const s = summarizeForgetStopped({ ok: true, cleared: [], skipped: [] });
  assert.equal(s.toast.message, 'Nothing to clear');
  assert.equal(s.toast.variant, 'success');
});

test('malformed / absent input never throws and reads as empty', () => {
  for (const bad of [undefined, null, 'x', 7, [], { cleared: 'nope', skipped: 5 }, { cleared: [1, null], skipped: [null, 'x', { reason: 3 }] }]) {
    const s = summarizeForgetStopped(bad);
    assert.deepEqual(s.cleared, []);
    assert.equal(s.alreadyRunning, 0);
    assert.equal(s.unreachable, 0);
    assert.equal(s.toast.message, 'Nothing to clear');
  }
});

const tmux = (host, session, extra = {}) => ({ host, kind: 'tmux', session, active: false, ...extra });

test('preview counts only this host\'s stopped tmux rows', () => {
  const chats = [
    tmux('h', 'a'), tmux('h', 'b'),
    tmux('h', 'live', { active: true }),
    tmux('h', 'unknown', { active: null }),
    tmux('other', 'x'),
    { host: 'h', kind: 'pty', active: false },
  ];
  const p = describeForgetStopped(chats, 'h');
  assert.equal(p.total, 2);
  assert.equal(isClearableStopped(chats[0], 'h'), true);
  assert.equal(isClearableStopped(chats[2], 'h'), false);
  assert.equal(isClearableStopped(chats[4], 'h'), false);
  assert.match(p.message, /Remove up to 2 stopped chats on h from Warden's list\?/);
});

test('preview wording: machine named, never-touched promise, singular/plural', () => {
  const one = describeForgetStopped([tmux('box', 'a')], 'box');
  assert.match(one.message, /up to 1 stopped chat on box /);
  assert.match(one.message, /Running chats, your files and Claude's conversation history are never touched/);
  assert.match(one.message, /clears only those still stopped/);
  const many = describeForgetStopped([tmux('box', 'a'), tmux('box', 'b')], 'box');
  assert.match(many.message, /up to 2 stopped chats on box /);
});

test('preview mentions the forgotten folder/command only when some chat recorded one', () => {
  const none = describeForgetStopped([tmux('h', 'a', { cmd: '' }), tmux('h', 'b')], 'h');
  assert.equal(none.withCommand, 0);
  assert.doesNotMatch(none.message, /forgotten too/);

  const some = describeForgetStopped([tmux('h', 'a', { cmd: 'claude' }), tmux('h', 'b', { cmd: '', restoreCmd: 'cd x && claude' }), tmux('h', 'c', { cmd: ' ' })], 'h');
  assert.equal(some.withCommand, 2);
  assert.match(some.message, /2 have a remembered folder and command that are forgotten too, so they can no longer be restored/);

  const single = describeForgetStopped([tmux('h', 'a', { cmd: 'claude' })], 'h');
  assert.match(single.message, /1 has a remembered folder and command that is forgotten too, so it can no longer be restored/);
});

test('preview over an empty list reports zero without throwing', () => {
  const p = describeForgetStopped([], 'h');
  assert.equal(p.total, 0);
});
