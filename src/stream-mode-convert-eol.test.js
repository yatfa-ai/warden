// WARDEN-2224 — the `stream_mode` frame's `convertEol` field.
//
// The live pane's client Terminal must interpret its transport's bare-LF row
// separators as NL (carriage return + line feed) rather than as the DEC default
// (a pure column-preserving line feed). Every transport arm but one streams a
// real tmux client, whose repaints are only correct under NL semantics — its
// own reference interpreter (tmux's pane parser) applies LF→CRLF when the pane
// tty has ONLCR. The exception is native local Windows (WARDEN-922, ConPTY),
// whose stream is explicit cursor addressing and must keep the DEC default.
//
// The server announces the decision in a `stream_mode` frame that precedes the
// attach's first `pty` frame (NOT on `attached`, which is sent after an awaited
// resize while the tmux client's first full repaint is already streaming);
// PaneTile applies it to `term.options.convertEol`. These tests pin BOTH halves:
//
//   A. the decision helper itself, per transport arm (pure, injected seam);
//   B. the real attach path emitting the field (real local tmux + node-pty),
//      with the native-local branch driven through the injected seam — the
//      helper is the unit under test there, not the PTY behind it (the real
//      ConPTY arm cannot exist on a Linux runner; winsession's registry is
//      in-process and win32-gated).
//
import { describe, it, before, beforeEach, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { runLocalTmux } from './ssh.js';
import { pollUntil } from './testWait.js';

const LOCAL = '(local)';
const REMOTE = 'w2224-remote';
const uniq = (() => { let n = 0; return () => ++n; })();

const tmuxPresent = (() => {
  try { execFileSync('tmux', ['-V'], { stdio: ['ignore', 'ignore', 'ignore'] }); return true; } catch { return false; }
})();

// The minimal fake ws the module header documents: wireStreamConnection needs
// only ws.on / ws.readyState / ws.OPEN / ws.send (mirrors
// streamConnection-toggle-seam.test.js).
function fakeWs() {
  const handlers = {};
  const sent = [];
  return {
    OPEN: 1,
    readyState: 1,
    sent,
    on(ev, fn) { (handlers[ev] ||= []).push(fn); },
    fire(ev, arg) { for (const fn of handlers[ev] || []) fn(arg); },
    send(s) { sent.push(JSON.parse(s)); },
  };
}

describe('attachedConvertEol: the per-transport decision (pure)', () => {
  const mkChat = (host) => {
    const session = `w2224-pure-${process.pid}-${uniq()}`;
    return {
      id: `${host}:${session}`, key: session, kind: 'tmux', host, container: null, session,
      project: 'p', role: 'claude', name: `name-${session}`, cwd: '', cmd: 'cat', active: true,
    };
  };

  it('is true for a remote chat whether or not the companion toggle is on (both remote arms stream tmux)', async () => {
    const { attachedConvertEol } = await import('./streamConnection.js');
    const chat = mkChat(REMOTE);
    assert.strictEqual(attachedConvertEol(chat, LOCAL, { isNativeLocal: () => false }), true);
    assert.strictEqual(attachedConvertEol(chat, LOCAL, { isNativeLocal: () => true }), true);
  });

  it('is false only for a local chat on the native local Windows transport', async () => {
    const { attachedConvertEol } = await import('./streamConnection.js');
    const local = mkChat(LOCAL);
    assert.strictEqual(attachedConvertEol(local, LOCAL, { isNativeLocal: () => true }), false, 'native local Windows: ConPTY, keep the DEC default');
    assert.strictEqual(attachedConvertEol(local, LOCAL, { isNativeLocal: () => false }), true, 'local Linux/macOS: real tmux, NL semantics');
  });

  it('compares the chat host against the CONNECTION sentinel, not a hardcoded literal', async () => {
    const { attachedConvertEol } = await import('./streamConnection.js');
    // The module header pins that LOCAL is injected (a duplicated constant,
    // never imported). The helper must mirror whatever the connection carries.
    const weirdSentinel = '(this machine)';
    const chat = mkChat(weirdSentinel);
    assert.strictEqual(attachedConvertEol(chat, weirdSentinel, { isNativeLocal: () => true }), false);
    assert.strictEqual(attachedConvertEol(chat, LOCAL, { isNativeLocal: () => true }), true, 'a non-matching sentinel leaves the chat tmux-backed');
  });
});

describe('the real attach path announces convertEol in a stream_mode frame ahead of the first pty frame (real local tmux)', { skip: !tmuxPresent && 'tmux not installed' }, () => {
  let wireStreamConnection;
  let savedHome, tempHome;
  const session = `w2224-frame-${process.pid}`;
  let killed = false;

  const mkWired = (chat, deps) => {
    const chatCatalog = { snapshot: () => [chat], has: () => true, refreshHost: async () => {} };
    const resolve = async () => ({ chat });
    const ws = fakeWs();
    wireStreamConnection(
      { ws, cfg: { hosts: [] }, resolve, chatCatalog, paneInputTelemetry: undefined, appendEventSafe: async () => {}, LOCAL },
      deps,
    );
    return ws;
  };

  before(async () => {
    savedHome = process.env.HOME;
    tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-w2224-'));
    fs.mkdirSync(path.join(tempHome, '.yatfa-warden'), { recursive: true });
    process.env.HOME = tempHome;
    ({ wireStreamConnection } = await import('./streamConnection.js'));
  });

  after(async () => {
    if (!killed) { try { await runLocalTmux(['kill-session', '-t', session]); } catch { /* best effort */ } }
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    try { fs.rmSync(tempHome, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  beforeEach(async () => {
    // A real, alive tmux session so the bounded pre-attach probe answers alive
    // and attachStream binds a real PTY — the exact production arm this ticket
    // fixed. Re-created per test: an earlier test's detach killed its PTY, not
    // the session, but a clean slate is cheaper to reason about.
    try { await runLocalTmux(['kill-session', '-t', session]); } catch { /* not yet created */ }
    await runLocalTmux(['new-session', '-d', '-x', '80', '-y', '24', '-s', session, 'sleep 30']);
  });

  it('a local (Linux) chat attaches with convertEol: true, announced before the first pty frame', async () => {
    const chat = {
      id: `${LOCAL}:${session}`, key: session, kind: 'tmux', host: LOCAL, container: null, session,
      project: 'p', role: 'claude', name: 'w2224 frame', cwd: '', cmd: 'sleep 30', active: true,
    };
    // Production call shape: NO deps — the decision reads the real platform.
    const ws = mkWired(chat, undefined);
    try {
      ws.fire('message', { toString: () => JSON.stringify({ type: 'attach', id: chat.id, cols: 80, rows: 24 }) });
      await pollUntil(
        () => ws.sent.find((m) => m.type === 'attached' && m.id === chat.id),
        { timeout: 15000, what: 'attached frame' },
      );
      const modeIdx = ws.sent.findIndex((m) => m.type === 'stream_mode' && m.id === chat.id);
      assert.ok(modeIdx >= 0, 'a stream_mode frame was sent');
      assert.strictEqual(ws.sent[modeIdx].convertEol, true, 'local Linux pane = real tmux client = NL semantics');
      // ORDER is the contract: the tmux client's first repaint is the base every
      // later update paints over, so it must be read under the right semantics.
      const firstPty = ws.sent.findIndex((m) => m.type === 'pty' && m.id === chat.id);
      assert.ok(firstPty < 0 || modeIdx < firstPty, 'stream_mode precedes the first pty frame');
      assert.ok(modeIdx < ws.sent.findIndex((m) => m.type === 'attached' && m.id === chat.id), 'and precedes attached');
      assert.strictEqual(ws.sent.filter((m) => m.type === 'stream_mode').length, 1, 'exactly one per attach');
    } finally {
      ws.fire('message', { toString: () => JSON.stringify({ type: 'detach', id: chat.id }) });
    }
  });

  it('a local chat under the injected native-local transport announces convertEol: false', async () => {
    const chat = {
      id: `${LOCAL}:${session}`, key: session, kind: 'tmux', host: LOCAL, container: null, session,
      project: 'p', role: 'claude', name: 'w2224 frame native', cwd: '', cmd: 'sleep 30', active: true,
    };
    // The unit under test is the FRAME decision (the helper), driven by the
    // module's standard deps seam; the PTY behind it stays the local tmux one
    // because the real ConPTY arm cannot exist on a Linux runner.
    const ws = mkWired(chat, { isNativeLocal: () => true });
    try {
      ws.fire('message', { toString: () => JSON.stringify({ type: 'attach', id: chat.id, cols: 80, rows: 24 }) });
      await pollUntil(
        () => ws.sent.find((m) => m.type === 'attached' && m.id === chat.id),
        { timeout: 15000, what: 'attached frame (native local)' },
      );
      const mode = ws.sent.find((m) => m.type === 'stream_mode' && m.id === chat.id);
      assert.ok(mode, 'a stream_mode frame was sent');
      assert.strictEqual(mode.convertEol, false, 'native local Windows pane = ConPTY = keep the DEC default');
    } finally {
      ws.fire('message', { toString: () => JSON.stringify({ type: 'detach', id: chat.id }) });
      killed = false;
    }
  });
});
