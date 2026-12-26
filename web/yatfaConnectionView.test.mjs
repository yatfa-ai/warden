// The yatfa connection panel's pure half (WARDEN-2260): status payload -> view model.
import { transformWithOxc } from 'vite';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const __dirname = dirname(fileURLToPath(import.meta.url));
const srcPath = resolve(__dirname, 'src/components/settings/yatfaConnectionView.ts');
const { code } = await transformWithOxc(readFileSync(srcPath, 'utf8'), srcPath, {});
const tmpDir = mkdtempSync(join(tmpdir(), 'warden-yatfa-view-test-'));
const tmpFile = join(tmpDir, 'yatfaConnectionView.mjs');
writeFileSync(tmpFile, code);
const { buildYatfaView, canOpenApproval, secondsLeft, storageLine, STORAGE_LINES, statusReplyAction, FEATURE_OFF_RETRIES } = await import(tmpFile);
rmSync(tmpDir, { recursive: true, force: true });

const ORIGIN = 'https://yatfa.example.com';
const NOW = 1_000_000;
const awaiting = (extra = {}) => ({
  state: 'awaiting_approval', origin: ORIGIN, name: null, storage: 'none',
  userCode: 'ABCD-1234', approvalUrl: `${ORIGIN}/connect/ABCD-1234`, expiresAt: NOW + 90_500, ...extra,
});
const connected = (extra = {}) => ({ state: 'connected', origin: ORIGIN, name: 'My laptop', storage: 'keychain', ...extra });

test('disconnected: the form, no code, no countdown, no storage line, no polling', () => {
  const v = buildYatfaView({ state: 'disconnected', origin: null, name: null, storage: 'none' }, NOW);
  assert.equal(v.headline, 'Not connected to yatfa');
  assert.deepEqual(v.buttons, { connect: true, cancel: false, openBrowser: false, check: false, disconnect: false });
  assert.equal(v.userCode, null);
  assert.equal(v.secondsLeft, null);
  assert.equal(v.storageLine, null);
  assert.equal(v.outcome, null);
  assert.equal(v.shouldPoll, false);
});

test('awaiting_approval: the code, a countdown, Cancel and Open browser again, and it polls', () => {
  const v = buildYatfaView(awaiting(), NOW);
  assert.equal(v.userCode, 'ABCD-1234');
  assert.equal(v.secondsLeft, 91);
  assert.deepEqual(v.buttons, { connect: false, cancel: true, openBrowser: true, check: false, disconnect: false });
  assert.equal(v.shouldPoll, true);
  assert.equal(v.storageLine, null);
});

test('awaiting_approval with a link to another origin: the code shows, the browser button does not', () => {
  const v = buildYatfaView(awaiting({ approvalUrl: 'https://evil.example.net/connect/ABCD-1234' }), NOW);
  assert.equal(v.userCode, 'ABCD-1234');
  assert.equal(v.buttons.openBrowser, false);
  assert.equal(v.buttons.cancel, true);
});

test('connected: "Connected to <origin> as <name>", Check and Disconnect, the storage sentence', () => {
  const v = buildYatfaView(connected(), NOW);
  assert.equal(v.headline, `Connected to ${ORIGIN} as My laptop`);
  assert.deepEqual(v.buttons, { connect: false, cancel: false, openBrowser: false, check: true, disconnect: true });
  assert.equal(v.storageLine, "Kept in this computer's keychain.");
  assert.equal(v.shouldPoll, false);
  assert.equal(buildYatfaView(connected({ name: null }), NOW).headline, `Connected to ${ORIGIN}`);
});

test('storage lines: keychain, file, and nothing when no credential exists', () => {
  assert.equal(storageLine('keychain'), "Kept in this computer's keychain.");
  assert.equal(storageLine('file'), 'No keychain is available here, so it is kept in a file only you can read.');
  assert.equal(buildYatfaView(connected({ storage: 'file' }), NOW).storageLine, STORAGE_LINES.file);
  assert.equal(storageLine('none'), null);
  assert.equal(storageLine(undefined), null);
  assert.equal(buildYatfaView({ state: 'disconnected', storage: 'none' }, NOW).storageLine, null);
});

test('access_ended and unreadable keep what you can do about them', () => {
  const ended = buildYatfaView({ ...connected(), state: 'access_ended', lastOutcome: { kind: 'access_ended', message: 'Access ended.', reason: 'revoked' } }, NOW);
  assert.equal(ended.headline, `Access to ${ORIGIN} has ended`);
  assert.deepEqual(ended.buttons, { connect: false, cancel: false, openBrowser: false, check: true, disconnect: true });
  const bad = buildYatfaView({ state: 'unreadable', origin: null, name: null, storage: 'none', lastOutcome: { kind: 'unreadable', message: 'The saved yatfa connection could not be read. Disconnect and connect again.' } }, NOW);
  assert.deepEqual(bad.buttons, { connect: true, cancel: false, openBrowser: false, check: false, disconnect: true });
});

test('failed: the form again, Disconnect only if something is stored', () => {
  const v = buildYatfaView({ state: 'failed', origin: null, name: null, storage: 'none', lastOutcome: { kind: 'network', message: 'Could not reach yatfa.' } }, NOW);
  assert.equal(v.headline, 'Could not connect to yatfa');
  assert.equal(v.buttons.connect, true);
  assert.equal(v.buttons.disconnect, false);
  assert.equal(buildYatfaView({ state: 'failed', storage: 'file' }, NOW).buttons.disconnect, true);
});

test('every lastOutcome kind carries the server message verbatim and exposes nothing else', () => {
  const kinds = ['declined', 'expired', 'already_used', 'invalid', 'access_ended', 'cancelled', 'network', 'save_failed', 'unreadable'];
  for (const kind of kinds) {
    const message = `Server words for ${kind} — with “odd” punctuation.`;
    const v = buildYatfaView({ state: 'disconnected', origin: null, name: null, storage: 'none', lastOutcome: { kind, message, reason: 'secret-reason', extra: 'x' } }, NOW);
    assert.deepEqual(v.outcome, { kind, message }, kind);
    assert.ok(!JSON.stringify(v).includes('secret-reason'), kind);
  }
  const noMessage = buildYatfaView({ state: 'failed', lastOutcome: { kind: 'network' } }, NOW);
  assert.equal(typeof noMessage.outcome.message, 'string');
  assert.ok(noMessage.outcome.message.length > 0);
});

test('countdown is whole seconds, rounds up, and clamps at 0', () => {
  assert.equal(secondsLeft(NOW + 1, NOW), 1);
  assert.equal(secondsLeft(NOW + 59_000, NOW), 59);
  assert.equal(secondsLeft(NOW, NOW), 0);
  assert.equal(secondsLeft(NOW - 5_000, NOW), 0);
  assert.equal(secondsLeft(undefined, NOW), 0);
  assert.equal(secondsLeft(Number.NaN, NOW), 0);
  assert.equal(buildYatfaView(awaiting({ expiresAt: NOW - 1 }), NOW).secondsLeft, 0);
});

test('approval-origin guard: same origin true; other origin, scheme, port, junk, missing false', () => {
  const ok = (approvalUrl, origin = ORIGIN) => canOpenApproval({ origin, approvalUrl });
  assert.equal(ok(`${ORIGIN}/connect/x?y=1`), true);
  assert.equal(ok('https://other.example.com/connect/x'), false);
  assert.equal(ok('http://yatfa.example.com/connect/x'), false);
  assert.equal(ok('https://yatfa.example.com:8443/connect/x'), false);
  assert.equal(ok('https://yatfa.example.com.evil.net/connect/x'), false);
  assert.equal(ok('not a url'), false);
  assert.equal(ok('javascript:alert(1)'), false);
  assert.equal(ok(undefined), false);
  assert.equal(ok(`${ORIGIN}/c`, null), false);
  assert.equal(canOpenApproval(null), false);
});

test('the user code and countdown exist ONLY while awaiting approval', () => {
  const states = ['disconnected', 'connected', 'access_ended', 'failed', 'unreadable'];
  for (const state of states) {
    const v = buildYatfaView({ ...awaiting(), state, storage: 'keychain' }, NOW);
    assert.equal(v.userCode, null, state);
    assert.equal(v.secondsLeft, null, state);
    assert.ok(!JSON.stringify(v).includes('ABCD-1234'), state);
    assert.ok(!JSON.stringify(v).includes('/connect/'), state);
    assert.equal(v.buttons.openBrowser, false, state);
  }
});

test('shouldPoll is false for every non-awaiting state (and for junk)', () => {
  for (const state of ['disconnected', 'connected', 'access_ended', 'failed', 'unreadable', 'bogus', undefined]) {
    assert.equal(buildYatfaView({ state }, NOW).shouldPoll, false, String(state));
  }
  assert.equal(buildYatfaView(null, NOW).shouldPoll, false);
  assert.equal(buildYatfaView(awaiting(), NOW).shouldPoll, true);
});

test('a credential-shaped string in any unexpected field never reaches the view', () => {
  const secret = 'wdn_0123456789abcdefSECRET';
  const poisoned = (base) => ({ ...base, token: secret, deviceSecret: secret, credential: { token: secret }, lastOutcome: { ...(base.lastOutcome ?? { kind: 'declined', message: 'Declined.' }), reason: secret, token: secret } });
  for (const base of [awaiting(), connected(), { state: 'disconnected', storage: 'none' }, { state: 'failed', storage: 'file' }, { state: 'access_ended', origin: ORIGIN, name: 'n', storage: 'file' }, { state: 'unreadable' }]) {
    const v = buildYatfaView(poisoned(base), NOW);
    assert.ok(!JSON.stringify(v).includes('wdn_'), base.state);
    assert.ok(!JSON.stringify(v).includes('SECRET'), base.state);
  }
});

// Source guard (no React test stack here): the panel is mounted ONLY under the
// switch, polls only while awaiting, and never logs or telemeters credentials.
const read = (rel) => readFileSync(resolve(__dirname, rel), 'utf8');

test('the panel is rendered only while the yatfaAgents switch is on', () => {
  assert.match(read('src/components/settings/sections/ExperimentalSection.tsx'), /f\.id === 'yatfaAgents' && features\.yatfaAgents && <YatfaConnectionPanel \/>/);
});

test('the panel polls only while awaiting, stops on cleanup, and logs/telemeters nothing', () => {
  const src = read('src/components/settings/YatfaConnectionPanel.tsx').replace(/^\s*\/\/.*$/gm, '');
  assert.match(src, /if \(!polling\) return;/);
  assert.match(src, /clearInterval\(poll\)/);
  assert.doesNotMatch(src, /console\./);
  assert.doesNotMatch(src, /telemetry|\btrack\(|recordFeature/i);
});

test('feature_off is retried while the switch may still be saving, then hides the panel', () => {
  const off = { ok: false, status: 404, error: 'feature_off' };
  for (let used = 0; used < FEATURE_OFF_RETRIES; used++) assert.equal(statusReplyAction(off, used), 'retry');
  assert.equal(statusReplyAction(off, FEATURE_OFF_RETRIES), 'off');
});

test('a status payload shows; a network failure or other error leaves things alone', () => {
  assert.equal(statusReplyAction({ ok: true, status: 200 }, 0), 'show');
  assert.equal(statusReplyAction({ ok: true, status: 200 }, FEATURE_OFF_RETRIES), 'show');
  assert.equal(statusReplyAction(null, 0), 'ignore');
  assert.equal(statusReplyAction({ ok: false, status: 500, error: 'boom' }, 0), 'ignore');
  assert.equal(statusReplyAction({ ok: false, status: 404, error: 'not_found' }, 0), 'ignore');
});

test('the panel retries feature_off, clears status and gates polling on it, and cancels the retry on unmount', () => {
  const src = read('src/components/settings/YatfaConnectionPanel.tsx').replace(/^\s*\/\/.*$/gm, '');
  assert.match(src, /statusReplyAction\(/);
  assert.match(src, /const polling = !off && view\?\.shouldPoll === true;/);
  assert.match(src, /setOff\(true\);\s*setStatus\(null\);/);
  assert.match(src, /clearTimeout\(retryTimer\.current\)/);
});
