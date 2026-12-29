import { describe, it, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pollUntil, sleep } from './testWait.js';

// WARDEN-2305 (roadmap WARDEN-2231 "Closed is not dead"): a shell the user ends on
// purpose (exit / Ctrl-D / kill-session) leaves the working list; a chat lost with
// its tmux server stays restorable.
//
//   spawn (tmux.js)      arms a tmux session-closed hook on a local plain shell
//   hook                 appends the session name to ~/.yatfa-warden/closed-sessions
//   discovery (chats.js) drops a saved entry that is dead AND named there
//   (WARDEN-2319: a cmd chat is named only when its command exited 0, via the
//   clean-exit wrapper in restorePrompt.js; a crash / kill leaves no line)
//
// HOME is frozen to a temp dir BEFORE the dynamic imports (config.js computes its
// paths at load).

const originalHome = process.env.HOME;
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-closed-shells-'));
process.env.HOME = path.join(tmpRoot, 'home');
const wdir = path.join(process.env.HOME, '.yatfa-warden');
fs.mkdirSync(wdir, { recursive: true });
const catPath = path.join(wdir, 'chats.json');
const markerPath = path.join(wdir, 'closed-sessions');

const config = await import('./config.js');
const { buildCleanExitArgv } = await import('./restorePrompt.js');
const { discoverHost, discoverAll, _resetArmedClosedHooks, localAliveSessions } = await import('./chats.js');
const tmuxMod = await import('./tmux.js');

const LOCAL = '(local)';
const seed = (entries) => fs.writeFileSync(catPath, JSON.stringify(entries, null, 2) + '\n');
const readCatalog = () => JSON.parse(fs.readFileSync(catPath, 'utf8'));
const mark = (...names) => fs.writeFileSync(markerPath, names.map((n) => `${n}\n`).join(''));
const readMarker = () => (fs.existsSync(markerPath) ? fs.readFileSync(markerPath, 'utf8') : null);
const entry = (session, extra = {}) => ({ kind: 'tmux', host: LOCAL, session, name: session, cmd: '', ...extra });

after(() => {
  if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  _resetArmedClosedHooks();
  seed([]);
  fs.rmSync(markerPath, { force: true });
});

describe('closed-session marker helpers (config.js)', () => {
  it('tolerate a missing file: read is an empty set, clear and prune are no-ops that create nothing', async () => {
    assert.deepEqual([...(await config.readClosedSessions())], []);
    assert.equal(await config.clearClosedSession('a'), false);
    assert.equal(await config.pruneClosedSessions(new Set(['a'])), false);
    assert.equal(fs.existsSync(markerPath), false);
  });

  it('read parses one name per line, ignoring blanks and whitespace', async () => {
    fs.writeFileSync(markerPath, 'a\n\n  b  \nc');
    assert.deepEqual([...(await config.readClosedSessions())].sort(), ['a', 'b', 'c']);
  });

  it('clearClosedSession removes exactly one line and leaves the rest', async () => {
    mark('a', 'b', 'c');
    assert.equal(await config.clearClosedSession('b'), true);
    assert.equal(readMarker(), 'a\nc\n');
  });

  it('clearClosedSession of an absent name is a no-op without a write', async () => {
    mark('a');
    const before = fs.statSync(markerPath).mtimeMs;
    await sleep(10);
    assert.equal(await config.clearClosedSession('zzz'), false);
    assert.equal(fs.statSync(markerPath).mtimeMs, before);
  });

  it('pruneClosedSessions drops lines whose session has no catalog entry', async () => {
    mark('keep', 'gone1', 'gone2');
    assert.equal(await config.pruneClosedSessions(new Set(['keep'])), true);
    assert.equal(readMarker(), 'keep\n');
  });

  it('concurrent clears are serialized: none is lost', async () => {
    mark('a', 'b', 'c', 'd');
    await Promise.all(['a', 'b', 'c'].map((n) => config.clearClosedSession(n)));
    assert.equal(readMarker(), 'd\n');
  });
});

describe('discoverHost drops a closed local shell (WARDEN-2305)', () => {
  const deps = (alive, extra = {}) => ({
    runLocalTmux: async () => ({ ok: true, stdout: '' }),
    localAliveSessions: async () => ({ ok: true, alive: new Set(alive) }),
    discover: async () => ({ ok: true, chats: [] }),
    ...extra,
  });

  it('a dead no-cmd entry named in the marker leaves the catalog and the returned chats', async () => {
    seed([entry('closed1'), entry('other')]);
    mark('closed1');
    const { chats } = await discoverHost(LOCAL, {}, deps(['other']));
    assert.deepEqual(chats.map((c) => c.session), ['other']);
    assert.deepEqual(readCatalog().map((e) => e.session), ['other']);
    assert.equal(readMarker(), '', 'the dropped session\'s marker line is pruned with it');
  });

  it('the same dead entry NOT in the marker stays listed as stopped (lost with its server)', async () => {
    seed([entry('lost1')]);
    mark('someone-else');
    const { chats } = await discoverHost(LOCAL, {}, deps([]));
    assert.equal(chats.length, 1);
    assert.equal(chats[0].session, 'lost1');
    assert.equal(chats[0].active, false);
    assert.deepEqual(readCatalog().map((e) => e.session), ['lost1']);
  });

  it('a dead entry WITH a cmd named in the marker (it exited 0, WARDEN-2319) leaves; one not named stays stopped', async () => {
    seed([entry('quit', { cmd: 'claude --resume X' }), entry('crashed', { cmd: 'claude --resume Y' })]);
    mark('quit');
    const { chats } = await discoverHost(LOCAL, {}, deps([]));
    assert.deepEqual(chats.map((c) => [c.session, c.active]), [['crashed', false]]);
    assert.deepEqual(readCatalog().map((e) => e.session), ['crashed']);
  });

  it('a LIVE cmd entry named in the marker is kept (a stale line never kills a running chat)', async () => {
    seed([entry('rerun', { cmd: 'claude' })]);
    mark('rerun');
    const { chats } = await discoverHost(LOCAL, {}, deps(['rerun']));
    assert.deepEqual(chats.map((c) => [c.session, c.active]), [['rerun', true]]);
    assert.deepEqual(readCatalog().map((e) => e.session), ['rerun']);
  });

  it('a LIVE entry named in the marker is kept (a stale line never kills a running chat)', async () => {
    seed([entry('live1')]);
    mark('live1');
    const { chats } = await discoverHost(LOCAL, {}, deps(['live1']));
    assert.deepEqual(chats.map((c) => [c.session, c.active]), [['live1', true]]);
    assert.deepEqual(readCatalog().map((e) => e.session), ['live1']);
  });

  it('a FAILED probe (ok:false) removes nothing', async () => {
    seed([entry('closed1')]);
    mark('closed1');
    const { chats } = await discoverHost(LOCAL, {}, deps([], { localAliveSessions: async () => ({ ok: false, alive: new Set() }) }));
    assert.deepEqual(chats.map((c) => c.session), ['closed1']);
    assert.deepEqual(readCatalog().map((e) => e.session), ['closed1']);
    assert.equal(readMarker(), 'closed1\n');
  });

  it('marker lines for sessions the catalog no longer holds are pruned on an answered probe', async () => {
    seed([entry('kept')]);
    mark('kept', 'orphan');
    await discoverHost(LOCAL, {}, deps(['kept']));
    assert.equal(readMarker(), 'kept\n');
  });
});

describe('discoverAll drops a closed local shell (WARDEN-2305)', () => {
  const deps = (alive, extra = {}) => ({
    runLocalTmux: async () => ({ ok: true, stdout: '' }),
    localAliveSessions: async () => ({ ok: true, alive: new Set(alive) }),
    discover: async () => ({ ok: true, chats: [] }),
    ...extra,
  });

  it('removes a closed no-cmd shell and a cmd chat that exited 0; keeps an unmarked dead cmd entry and an unmarked dead shell', async () => {
    seed([entry('closed1'), entry('quit', { cmd: 'claude' }), entry('crashed', { cmd: 'claude' }), entry('lost1')]);
    mark('closed1', 'quit');
    const { chats } = await discoverAll([], {}, {}, deps([]));
    assert.deepEqual(chats.map((c) => c.session).sort(), ['crashed', 'lost1']);
    assert.deepEqual(readCatalog().map((e) => e.session).sort(), ['crashed', 'lost1']);
  });

  it('a failed probe removes nothing', async () => {
    seed([entry('closed1')]);
    mark('closed1');
    const { chats } = await discoverAll([], {}, {}, deps([], { localAliveSessions: async () => ({ ok: false, alive: new Set() }) }));
    assert.deepEqual(chats.map((c) => c.session), ['closed1']);
    assert.deepEqual(readCatalog().map((e) => e.session), ['closed1']);
  });
});

describe('tmux.spawn arms the closed-session hook (argv, WARDEN-2305)', () => {
  const recorder = (impl) => {
    const calls = [];
    const fn = async (chat, args) => {
      calls.push(args);
      return impl ? impl(args) : { ok: true, code: 0, stdout: '', stderr: '' };
    };
    return { fn, calls };
  };
  const base = { isCompanionTransportEnabled: () => false, isNativeLocal: () => false };
  const hookCalls = (calls) => calls.filter((a) => a[0] === 'set-hook');

  it('a local no-cmd chat issues set-hook for its own session AFTER new-session, pointing at the marker', async () => {
    const { fn, calls } = recorder();
    await tmuxMod.spawn({ host: LOCAL, session: 'sh-1', cwd: '', cmd: '' }, {}, { ...base, runTmux: fn });
    // show-options is the WARDEN-2323 read of exit-empty (the default recorder answers empty, so it is left alone).
    assert.deepEqual(calls.map((a) => a[0]), ['new-session', 'show-options', 'set-hook']);
    const [, g, target, hook] = calls[2];
    assert.equal(g, '-g');
    assert.equal(target, `session-closed[${tmuxMod.closedHookIndex('sh-1')}]`);
    assert.match(hook, /#\{==:#\{hook_session_name\},sh-1\}/);
    assert.ok(hook.includes(`>> '${markerPath}'`), hook);
    assert.ok(hook.includes('printf'), hook);
  });

  it('WARDEN-2323: spawn sets exit-empty off before the hook when it is on, leaves a user\'s value alone, and a failing set never rejects the spawn', async () => {
    const on = recorder((args) => ({ ok: args[0] !== 'set-option', code: args[0] === 'set-option' ? 1 : 0, stdout: args[0] === 'show-options' ? 'on\n' : '', stderr: 'nope' }));
    assert.equal(await tmuxMod.spawn({ host: LOCAL, session: 'ee-1', cwd: '', cmd: '' }, {}, { ...base, runTmux: on.fn }), true);
    assert.deepEqual(on.calls.map((a) => a[0]), ['new-session', 'show-options', 'set-option', 'set-hook']);
    assert.deepEqual(on.calls[1], ['show-options', '-sv', 'exit-empty']);
    assert.deepEqual(on.calls[2], ['set-option', '-s', 'exit-empty', 'off']);
    const off = recorder((args) => ({ ok: true, code: 0, stdout: args[0] === 'show-options' ? 'off\n' : '', stderr: '' }));
    await tmuxMod.spawn({ host: LOCAL, session: 'ee-2', cwd: '', cmd: '' }, {}, { ...base, runTmux: off.fn });
    assert.deepEqual(off.calls.map((a) => a[0]), ['new-session', 'show-options', 'set-hook']);
  });

  it('WARDEN-2323: a chat with its own cmd, a remote host and a container never touch exit-empty', async () => {
    for (const chat of [{ host: LOCAL, session: 'ee-c', cwd: '', cmd: 'sleep 1' }, { host: 'user@h', session: 'ee-r', cwd: '', cmd: '' }, { host: LOCAL, container: 'c', session: 'ee-k', cwd: '', cmd: '' }]) {
      const { fn, calls } = recorder();
      await tmuxMod.spawn(chat, {}, { ...base, runTmux: fn });
      assert.equal(calls.some((a) => a[0] === 'show-options' || a[0] === 'set-option'), false, chat.session);
    }
  });

  it('a restore-prompt wrapper argv (cmd empty) still counts as a plain shell', async () => {
    const { fn, calls } = recorder();
    await tmuxMod.spawn({ host: LOCAL, session: 'sh-2', cwd: '', cmd: '', argv: ['sh', '-c', 'echo hi'] }, {}, { ...base, runTmux: fn });
    assert.equal(hookCalls(calls).length, 1);
  });

  it('a chat with its own cmd issues no set-hook', async () => {
    const { fn, calls } = recorder();
    await tmuxMod.spawn({ host: LOCAL, session: 'c-1', cwd: '', cmd: 'claude --resume X' }, {}, { ...base, runTmux: fn });
    assert.deepEqual(calls.map((a) => a[0]), ['new-session']);
  });

  it('WARDEN-2319: a local own-cmd chat is wrapped to record a clean exit (marker, session, command as positionals); the marker is cleared BEFORE new-session', async () => {
    mark('c-w', 'keepme');
    const order = [];
    const { fn, calls } = recorder(() => { order.push(readMarker()); return { ok: true, code: 0, stdout: '', stderr: '' }; });
    await tmuxMod.spawn({ host: LOCAL, session: 'c-w', cwd: '/w', cmd: 'claude --resume X' }, {}, { ...base, runTmux: fn });
    assert.deepEqual(order, ['keepme\n'], 'the earlier close was forgotten before the command could start');
    assert.deepEqual(calls[0].slice(0, 7), ['new-session', '-d', '-s', 'c-w', '-x', '120', '-y']);
    assert.deepEqual(calls[0].slice(10), buildCleanExitArgv(markerPath, 'c-w', ['claude', '--resume', 'X']));
  });

  it('WARDEN-2319: remote, container, native Windows, unsafe session and unsafe marker spawn the bare command', async () => {
    const cases = [
      [{ host: 'user@h', session: 'r1', cwd: '', cmd: 'claude' }, {}],
      [{ host: LOCAL, container: 'c', session: 'r2', cwd: '', cmd: 'claude' }, {}],
      [{ host: LOCAL, session: 'w1', cwd: '', cmd: 'claude' }, { isNativeLocal: () => true }],
      [{ host: LOCAL, session: 'a.b', cwd: '', cmd: 'claude' }, {}],
      [{ host: LOCAL, session: 'q1', cwd: '', cmd: 'claude' }, { closedSessionsPath: "/tmp/it's/closed" }],
    ];
    for (const [chat, extra] of cases) {
      const { fn, calls } = recorder();
      await tmuxMod.spawn(chat, {}, { ...base, ...extra, runTmux: fn });
      assert.deepEqual(calls[0], ['new-session', '-d', '-s', chat.session, '-x', '120', '-y', '32', 'claude'], chat.session);
    }
  });

  it('WARDEN-2319: a caller-built argv (restore prompt / own-cmd wrapper) is spawned verbatim, not wrapped again', async () => {
    const { fn, calls } = recorder();
    const argv = ['sh', '-c', 'echo hi'];
    await tmuxMod.spawn({ host: LOCAL, session: 'v1', cwd: '', cmd: 'claude', argv }, {}, { ...base, runTmux: fn });
    assert.deepEqual(calls[0].slice(8), argv);
  });

  it('an unsafe session name (dot, space, quote) issues no set-hook', async () => {
    for (const session of ['a.b', 'a b', "a'b", 'a;b']) {
      const { fn, calls } = recorder();
      await tmuxMod.spawn({ host: LOCAL, session, cwd: '', cmd: '' }, {}, { ...base, runTmux: fn });
      assert.equal(hookCalls(calls).length, 0, JSON.stringify(session));
    }
  });

  it('a remote host and a containerised local chat issue no set-hook', async () => {
    for (const chat of [{ host: 'user@h', session: 'r1', cwd: '', cmd: '' }, { host: LOCAL, container: 'c', session: 'r2', cwd: '', cmd: '' }]) {
      const { fn, calls } = recorder();
      await tmuxMod.spawn(chat, {}, { ...base, runTmux: fn });
      assert.equal(hookCalls(calls).length, 0, chat.session);
    }
  });

  it('native local Windows (no tmux) issues no set-hook', async () => {
    const { fn, calls } = recorder();
    await tmuxMod.spawn({ host: LOCAL, session: 'w1', cwd: '', cmd: '' }, {}, { ...base, isNativeLocal: () => true, runTmux: fn });
    assert.deepEqual(calls.map((a) => a[0]), ['new-session']);
  });

  it('a marker path that could break tmux quoting arms nothing', async () => {
    const { fn, calls } = recorder();
    await tmuxMod.spawn({ host: LOCAL, session: 'q1', cwd: '', cmd: '' }, {}, { ...base, runTmux: fn, closedSessionsPath: "/tmp/it's/closed" });
    assert.equal(hookCalls(calls).length, 0);
  });

  it('a failing set-hook (result or throw) does not reject the spawn', async () => {
    const failing = recorder((args) => (args[0] === 'set-hook' ? { ok: false, code: 1, stdout: '', stderr: 'nope' } : { ok: true, code: 0, stdout: '', stderr: '' }));
    assert.equal(await tmuxMod.spawn({ host: LOCAL, session: 'f1', cwd: '', cmd: '' }, {}, { ...base, runTmux: failing.fn }), true);
    const throwing = recorder((args) => { if (args[0] === 'set-hook') throw new Error('boom'); return { ok: true, code: 0, stdout: '', stderr: '' }; });
    assert.equal(await tmuxMod.spawn({ host: LOCAL, session: 'f2', cwd: '', cmd: '' }, {}, { ...base, runTmux: throwing.fn }), true);
  });

  it('a failed new-session still rejects and arms nothing', async () => {
    const { fn, calls } = recorder(() => ({ ok: false, code: 1, stdout: '', stderr: 'dup' }));
    await assert.rejects(() => tmuxMod.spawn({ host: LOCAL, session: 'd1', cwd: '', cmd: '' }, {}, { ...base, runTmux: fn }), /dup/);
    assert.equal(hookCalls(calls).length, 0);
  });

  it('spawn forgets that session\'s earlier close (a restored chat never inherits it) — for cmd chats too', async () => {
    mark('old', 'keepme');
    const { fn } = recorder();
    await tmuxMod.spawn({ host: LOCAL, session: 'old', cwd: '', cmd: '' }, {}, { ...base, runTmux: fn });
    assert.equal(readMarker(), 'keepme\n');
    mark('oldc');
    await tmuxMod.spawn({ host: LOCAL, session: 'oldc', cwd: '', cmd: 'claude' }, {}, { ...base, runTmux: fn });
    assert.equal(readMarker(), '');
  });
});

describe('tmux.kill disarms the hook first (argv, WARDEN-2305)', () => {
  it('a local kill issues set-hook -gu for the session BEFORE kill-session', async () => {
    const calls = [];
    const runTmux = async (_chat, args) => { calls.push(args); return { ok: true, code: 0, stdout: '', stderr: '' }; };
    await tmuxMod.kill({ host: LOCAL, session: 'k-1' }, {}, { runTmux, isCompanionTransportEnabled: () => false });
    assert.deepEqual(calls, [
      ['set-hook', '-gu', `session-closed[${tmuxMod.closedHookIndex('k-1')}]`],
      ['kill-session', '-t', 'k-1'],
    ]);
  });

  it('a failing disarm does not stop the kill', async () => {
    const calls = [];
    const runTmux = async (_chat, args) => { calls.push(args[0]); if (args[0] === 'set-hook') throw new Error('x'); return { ok: true, code: 0, stdout: '', stderr: '' }; };
    await tmuxMod.kill({ host: LOCAL, session: 'k-2' }, {}, { runTmux, isCompanionTransportEnabled: () => false });
    assert.deepEqual(calls, ['set-hook', 'kill-session']);
  });

  it('a remote kill is the single kill-session it always was', async () => {
    const calls = [];
    const runTmux = async (_chat, args) => { calls.push(args); return { ok: true, code: 0, stdout: '', stderr: '' }; };
    await tmuxMod.kill({ host: 'user@h', session: 'k-3' }, {}, { runTmux, isCompanionTransportEnabled: () => false });
    assert.deepEqual(calls, [['kill-session', '-t', 'k-3']]);
  });

  it('closedHookIndex is stable, per-session and never 0', () => {
    assert.equal(tmuxMod.closedHookIndex('abc'), tmuxMod.closedHookIndex('abc'));
    assert.notEqual(tmuxMod.closedHookIndex('abc'), tmuxMod.closedHookIndex('abd'));
    assert.ok(tmuxMod.closedHookIndex('') >= 100);
  });
});

describe('discovery arms the hook on already-running local plain shells (WARDEN-2311)', () => {
  const mk = (alive, extra = {}) => {
    const armed = [];
    const aliveSet = new Set(alive);
    const d = {
      runLocalTmux: async () => ({ ok: true, stdout: '' }),
      localAliveSessions: async () => ({ ok: true, alive: aliveSet }),
      discover: async () => ({ ok: true, chats: [] }),
      armLocalClosedHook: async (session) => { armed.push(session); return true; },
      ...extra,
    };
    return { d, armed, aliveSet };
  };

  for (const [label, run] of [
    ['discoverHost', (d) => discoverHost(LOCAL, {}, d)],
    ['discoverAll', (d) => discoverAll([], {}, {}, d)],
  ]) {
    describe(label, () => {
      it('arms a live no-cmd saved entry exactly once across two polls', async () => {
        seed([entry('run1')]);
        const { d, armed } = mk(['run1']);
        await run(d);
        await run(d);
        assert.deepEqual(armed, ['run1']);
      });

      it('does not arm a cmd entry, a temporary entry, a dead entry or a container entry', async () => {
        seed([
          entry('cmd1', { cmd: 'claude' }),
          entry('temp1', { temporary: true }),
          entry('dead1'),
          entry('cont1', { container: 'c' }),
        ]);
        const { d, armed } = mk(['cmd1', 'temp1', 'cont1']);
        await run(d);
        assert.deepEqual(armed, []);
      });

      it('arms nothing on a failed probe', async () => {
        seed([entry('run1')]);
        const { d, armed } = mk(['run1'], { localAliveSessions: async () => ({ ok: false, alive: new Set() }) });
        await run(d);
        assert.deepEqual(armed, []);
      });

      it('re-arms a session after an answered probe saw it dead (respawn)', async () => {
        seed([entry('run1')]);
        const { d, armed, aliveSet } = mk(['run1']);
        await run(d);
        aliveSet.delete('run1');
        await run(d);
        aliveSet.add('run1');
        await run(d);
        assert.deepEqual(armed, ['run1', 'run1']);
      });

      it('a failed probe does not forget an armed session', async () => {
        seed([entry('run1')]);
        const { d, armed } = mk(['run1']);
        await run(d);
        await run({ ...d, localAliveSessions: async () => ({ ok: false, alive: new Set() }) });
        await run(d);
        assert.deepEqual(armed, ['run1']);
      });

      it('retries on a later poll when arming failed', async () => {
        seed([entry('run1')]);
        const results = [false, true];
        const calls = [];
        const { d } = mk(['run1'], { armLocalClosedHook: async (s) => { calls.push(s); return results.shift(); } });
        await run(d);
        await run(d);
        await run(d);
        assert.deepEqual(calls, ['run1', 'run1']);
      });

      it('a throwing helper never breaks discovery', async () => {
        seed([entry('run1')]);
        const { d } = mk(['run1'], { armLocalClosedHook: async () => { throw new Error('boom'); } });
        const res = await run(d);
        assert.ok(res);
      });

      it('does not touch a marker line for a live session (no marker clear)', async () => {
        seed([entry('run1')]);
        mark('run1');
        const { d } = mk(['run1']);
        await run(d);
        assert.equal(readMarker(), 'run1\n');
      });

      it('does not arm a shell it just dropped as closed', async () => {
        seed([entry('closed1')]);
        mark('closed1');
        const { d, armed } = mk([]);
        await run(d);
        assert.deepEqual(armed, []);
      });
    });
  }
});

describe('tmux.armLocalClosedHook (argv, WARDEN-2311)', () => {
  const rec = (impl) => {
    const calls = [];
    return { calls, runTmux: async (chat, args) => { calls.push({ chat, args }); return impl ? impl(args) : { ok: true, code: 0, stdout: '', stderr: '' }; } };
  };
  const base = { isNativeLocal: () => false };

  it('issues the same set-hook argv spawn does, for a local chat, and nothing else (no marker clear)', async () => {
    mark('keep-me', 'sh-a');
    const { calls, runTmux } = rec();
    assert.equal(await tmuxMod.armLocalClosedHook('sh-a', { ...base, runTmux }), true);
    assert.deepEqual(calls.map((c) => c.args), [['show-options', '-sv', 'exit-empty'], tmuxMod.buildClosedHookArgs('sh-a', markerPath)]);
    assert.equal(calls[1].chat.host, LOCAL);
    assert.equal(readMarker(), 'keep-me\nsh-a\n');
  });

  it('WARDEN-2323: sets exit-empty off (before the hook) when it is currently on', async () => {
    const { calls, runTmux } = rec((args) => ({ ok: true, code: 0, stdout: args[0] === 'show-options' ? 'on\n' : '', stderr: '' }));
    assert.equal(await tmuxMod.armLocalClosedHook('sh-e', { ...base, runTmux }), true);
    assert.deepEqual(calls.map((c) => c.args), [
      ['show-options', '-sv', 'exit-empty'],
      ['set-option', '-s', 'exit-empty', 'off'],
      tmuxMod.buildClosedHookArgs('sh-e', markerPath),
    ]);
  });

  it('WARDEN-2323: a user who already set exit-empty (off or anything else) is not overridden', async () => {
    for (const val of ['off\n', 'weird\n', '']) {
      const { calls, runTmux } = rec((args) => ({ ok: true, code: 0, stdout: args[0] === 'show-options' ? val : '', stderr: '' }));
      assert.equal(await tmuxMod.armLocalClosedHook('sh-u', { ...base, runTmux }), true, JSON.stringify(val));
      assert.equal(calls.some((c) => c.args[0] === 'set-option'), false, JSON.stringify(val));
      assert.equal(calls.some((c) => c.args[0] === 'set-hook'), true);
    }
  });

  it('WARDEN-2323: a failed exit-empty read or set reports false (retry on a later poll) but still arms the hook', async () => {
    for (const failOn of ['show-options', 'set-option']) {
      const { calls, runTmux } = rec((args) => {
        if (args[0] === failOn) return { ok: false, code: 1, stdout: '', stderr: 'nope' };
        return { ok: true, code: 0, stdout: args[0] === 'show-options' ? 'on' : '', stderr: '' };
      });
      assert.equal(await tmuxMod.armLocalClosedHook('sh-f', { ...base, runTmux }), false, failOn);
      assert.equal(calls.some((c) => c.args[0] === 'set-hook'), true, failOn);
    }
    const throwing = rec((args) => { if (args[0] === 'show-options') throw new Error('boom'); return { ok: true, code: 0, stdout: '', stderr: '' }; });
    assert.equal(await tmuxMod.armLocalClosedHook('sh-t', { ...base, runTmux: throwing.runTmux }), false);
  });

  it('an unsafe name, native Windows or an unsafe marker path arms nothing and does not fail', async () => {
    for (const [session, extra] of [['a.b', {}], ['a b', {}], ['w1', { isNativeLocal: () => true }], ['q1', { closedSessionsPath: "/tmp/it's/closed" }]]) {
      const { calls, runTmux } = rec();
      assert.equal(await tmuxMod.armLocalClosedHook(session, { ...base, ...extra, runTmux }), true, session);
      assert.equal(calls.length, 0, session);
    }
  });

  it('a failing set-hook (result or throw) never throws and reports false', async () => {
    const failing = rec(() => ({ ok: false, code: 1, stdout: '', stderr: 'nope' }));
    assert.equal(await tmuxMod.armLocalClosedHook('f1', { ...base, runTmux: failing.runTmux }), false);
    const throwing = rec(() => { throw new Error('boom'); });
    assert.equal(await tmuxMod.armLocalClosedHook('f2', { ...base, runTmux: throwing.runTmux }), false);
  });
});

let hasTmux = true;
try { if (spawnSync('tmux', ['-V']).status !== 0) hasTmux = false; } catch { hasTmux = false; }

// Real tmux on a PRIVATE -S socket: the hook mechanism proven end to end.
(hasTmux ? describe : describe.skip)('closed-session hook against a real tmux server (WARDEN-2305)', () => {
  const sockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-closed-sock-'));
  const sock = path.join(sockDir, 'tmux.sock');
  const env = { ...process.env };
  delete env.TMUX; delete env.TMUX_PANE;
  const tmux = (...args) => spawnSync('tmux', ['-S', sock, ...args], { encoding: 'utf8', env });
  const runTmux = async (_chat, args) => {
    const r = tmux(...args);
    return { ok: r.status === 0, code: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
  };
  const deps = { runTmux, isCompanionTransportEnabled: () => false, isNativeLocal: () => false };
  const chat = (session) => ({ host: LOCAL, session, cwd: '', cmd: '' });
  const marker = () => (readMarker() || '').split('\n').filter(Boolean);

  before(() => { tmux('new-session', '-d', '-s', 'keepalive'); });
  after(() => {
    tmux('kill-server');
    fs.rmSync(sockDir, { recursive: true, force: true });
  });

  it('a shell ended with `exit` leaves its name in the marker; kill-session does too; an unarmed session and a cmd chat do not', async () => {
    await tmuxMod.spawn(chat('rt-exit'), {}, deps);
    await tmuxMod.spawn(chat('rt-ks'), {}, deps);
    await tmuxMod.spawn({ ...chat('rt-cmd'), cmd: 'sleep 100' }, {}, deps);
    tmux('new-session', '-d', '-s', 'rt-unarmed');
    // The hook array is installed, one entry per armed session.
    assert.match(tmux('show-hooks', '-g').stdout, /session-closed\[\d+\] if-shell -F "#\{==:#\{hook_session_name\},rt-exit\}"/);

    tmux('send-keys', '-t', 'rt-exit', 'exit', 'Enter');
    tmux('kill-session', '-t', 'rt-ks');
    tmux('send-keys', '-t', 'rt-unarmed', 'exit', 'Enter');
    tmux('kill-session', '-t', 'rt-cmd');
    await pollUntil(() => marker().includes('rt-exit') && marker().includes('rt-ks'), { what: 'the marker names both armed sessions', timeout: 8000, interval: 50 });
    await sleep(300);
    assert.deepEqual(marker().sort(), ['rt-exit', 'rt-ks']);
    // A fired hook removes itself.
    assert.doesNotMatch(tmux('show-hooks', '-g').stdout, /hook_session_name\},rt-exit\}/);
  });

  it('warden\'s own kill (Stop / the kill half of a respawn) leaves no marker line', async () => {
    fs.rmSync(markerPath, { force: true });
    await tmuxMod.spawn(chat('rt-stop'), {}, deps);
    await tmuxMod.kill(chat('rt-stop'), {}, deps);
    await sleep(800);
    assert.equal(tmux('has-session', '-t', 'rt-stop').status, 1);
    assert.deepEqual(marker(), []);
  });

  // WARDEN-2311: a shell NOT created via spawn (it predates the update) is armed by discovery.
  const discoverDeps = () => ({
    runLocalTmux: async (args) => runTmux(null, args),
    localAliveSessions: async () => {
      const r = tmux('list-sessions', '-F', '#{session_name}');
      return { ok: r.status === 0, alive: new Set((r.stdout || '').split('\n').filter(Boolean)) };
    },
    discover: async () => ({ ok: true, chats: [] }),
    // The default runner is the real local tmux; point it at the private socket.
    armLocalClosedHook: (session) => tmuxMod.armLocalClosedHook(session, { runTmux, isNativeLocal: () => false }),
  });

  it('discovery arms a shell not created via spawn: `exit` then drops its entry; a still-running one stays', async () => {
    _resetArmedClosedHooks();
    fs.rmSync(markerPath, { force: true });
    tmux('new-session', '-d', '-s', 'rt-pre-exit');
    tmux('new-session', '-d', '-s', 'rt-pre-live');
    seed([entry('rt-pre-exit'), entry('rt-pre-live')]);
    assert.doesNotMatch(tmux('show-hooks', '-g').stdout, /rt-pre-exit/);

    await discoverHost(LOCAL, {}, discoverDeps());
    assert.match(tmux('show-hooks', '-g').stdout, /hook_session_name\},rt-pre-exit\}/);

    tmux('send-keys', '-t', 'rt-pre-exit', 'exit', 'Enter');
    await pollUntil(() => marker().includes('rt-pre-exit'), { what: 'the marker names the exited shell', timeout: 8000, interval: 50 });
    const { chats } = await discoverHost(LOCAL, {}, discoverDeps());
    assert.deepEqual(chats.map((c) => [c.session, c.active]), [['rt-pre-live', true]]);
    assert.deepEqual(readCatalog().map((e) => e.session), ['rt-pre-live']);
    tmux('kill-session', '-t', 'rt-pre-live');
  });

  it('discoverAll arms an unarmed shell too, and kill-session of it drops the entry', async () => {
    _resetArmedClosedHooks();
    fs.rmSync(markerPath, { force: true });
    tmux('new-session', '-d', '-s', 'rt-pre-all');
    seed([entry('rt-pre-all')]);
    await discoverAll([], {}, {}, discoverDeps());
    tmux('kill-session', '-t', 'rt-pre-all');
    await pollUntil(() => marker().includes('rt-pre-all'), { what: 'the marker names the killed shell', timeout: 8000, interval: 50 });
    const { chats } = await discoverAll([], {}, {}, discoverDeps());
    assert.deepEqual(chats, []);
    assert.deepEqual(readCatalog(), []);
  });

  it('a session lost with its tmux server (process killed) leaves nothing, and its saved entry stays restorable', async () => {
    fs.rmSync(markerPath, { force: true });
    seed([entry('rt-lost')]);
    // Armed by DISCOVERY (not spawn): the arm path must stay silent on server loss too.
    tmux('new-session', '-d', '-s', 'rt-lost');
    _resetArmedClosedHooks();
    await discoverHost(LOCAL, {}, discoverDeps());
    assert.match(tmux('show-hooks', '-g').stdout, /hook_session_name\},rt-lost\}/);
    // Server loss as a reboot or crash delivers it: the process dies without running
    // any hook. (A polite `tmux kill-server` races its own teardown and can still
    // deliver session-closed for sessions it is destroying, so it is not the
    // simulation used here.)
    const pid = Number(tmux('display-message', '-p', '#{pid}').stdout.trim());
    assert.ok(pid > 1, 'found the tmux server pid');
    process.kill(pid, 'SIGKILL');
    await pollUntil(() => tmux('has-session', '-t', 'keepalive').status !== 0, { what: 'the killed server stops answering', timeout: 5000, interval: 25 });
    await sleep(800);
    assert.deepEqual(marker(), []);
    const { chats } = await discoverHost(LOCAL, {}, {
      runLocalTmux: async () => ({ ok: true, stdout: '' }),
      localAliveSessions: async () => ({ ok: true, alive: new Set() }),
      discover: async () => ({ ok: true, chats: [] }),
    });
    assert.deepEqual(chats.map((c) => [c.session, c.active]), [['rt-lost', false]]);
    assert.deepEqual(readCatalog().map((e) => e.session), ['rt-lost']);
  });

  // WARDEN-2319: a LOCAL cmd chat records a clean exit (status 0) of its command.
  const cmdChat = (session, cmd) => ({ host: LOCAL, session, cwd: '', cmd });
  // An earlier test SIGKILLs the tmux server; start a fresh one so a session
  // ending never takes the server down with it.
  const freshServer = () => { if (tmux('has-session', '-t', 'keepalive').status !== 0) tmux('new-session', '-d', '-s', 'keepalive'); };

  it('WARDEN-2319: a cmd chat whose command exits 0 leaves its name in the marker and discovery drops the entry; exit 3 leaves nothing and the entry stays stopped', async () => {
    freshServer();
    fs.rmSync(markerPath, { force: true });
    await tmuxMod.spawn(cmdChat('rt-c0', 'sh -c "exit 0"'), {}, deps);
    await tmuxMod.spawn(cmdChat('rt-c3', 'sh -c "exit 3"'), {}, deps);
    await pollUntil(() => marker().includes('rt-c0') && tmux('has-session', '-t', 'rt-c3').status !== 0, { what: 'rt-c0 recorded and rt-c3 gone', timeout: 8000, interval: 50 });
    await sleep(300);
    assert.deepEqual(marker(), ['rt-c0'], 'only the clean exit is recorded; no set-hook was armed for either');
    seed([entry('rt-c0', { cmd: 'sh -c "exit 0"' }), entry('rt-c3', { cmd: 'sh -c "exit 3"' })]);
    const { chats } = await discoverHost(LOCAL, {}, discoverDeps());
    assert.deepEqual(chats.map((c) => [c.session, c.active]), [['rt-c3', false]]);
    assert.deepEqual(readCatalog().map((e) => e.session), ['rt-c3']);
  });

  it('WARDEN-2319: warden\'s own kill and kill-session of a running cmd chat leave no marker line', async () => {
    freshServer();
    fs.rmSync(markerPath, { force: true });
    await tmuxMod.spawn(cmdChat('rt-ck', 'sh -c "trap \'exit 0\' HUP TERM; sleep 100 & wait"'), {}, deps);
    await tmuxMod.spawn(cmdChat('rt-ck2', 'sleep 100'), {}, deps);
    await sleep(300);
    await tmuxMod.kill(cmdChat('rt-ck', ''), {}, deps);
    tmux('kill-session', '-t', 'rt-ck2');
    await sleep(800);
    assert.equal(tmux('has-session', '-t', 'rt-ck').status, 1);
    assert.deepEqual(marker(), [], 'a killed session is not a clean exit, even when the command traps the signal and exits 0');
  });

  it('WARDEN-2319: a respawned cmd chat is not dropped by a stale marker line from its previous run', async () => {
    freshServer();
    mark('rt-again');
    await tmuxMod.spawn(cmdChat('rt-again', 'sleep 100'), {}, deps);
    assert.deepEqual(marker(), []);
    seed([entry('rt-again', { cmd: 'sleep 100' })]);
    const { chats } = await discoverHost(LOCAL, {}, discoverDeps());
    assert.deepEqual(chats.map((c) => [c.session, c.active]), [['rt-again', true]]);
    tmux('kill-session', '-t', 'rt-again');
  });

  it('WARDEN-2319: `tmux kill-server` while a cmd chat\'s command (that traps HUP/TERM and exits 0) runs leaves no marker line', async () => {
    freshServer();
    fs.rmSync(markerPath, { force: true });
    await tmuxMod.spawn(cmdChat('rt-cks', 'sh -c "trap \'exit 0\' HUP TERM; sleep 100 & wait"'), {}, deps);
    await sleep(300);
    tmux('kill-server');
    await pollUntil(() => tmux('has-session', '-t', 'keepalive').status !== 0, { what: 'the server is gone', timeout: 5000, interval: 25 });
    await sleep(800);
    assert.deepEqual(marker(), []);
    seed([entry('rt-cks', { cmd: 'sh -c "trap"' })]);
    const { chats } = await discoverHost(LOCAL, {}, {
      runLocalTmux: async () => ({ ok: true, stdout: '' }),
      localAliveSessions: async () => ({ ok: true, alive: new Set() }),
      discover: async () => ({ ok: true, chats: [] }),
    });
    assert.deepEqual(chats.map((c) => [c.session, c.active]), [['rt-cks', false]]);
  });

  it('WARDEN-2319: a cmd chat lost with its tmux server (process killed) leaves no marker line and stays restorable', async () => {
    freshServer();
    fs.rmSync(markerPath, { force: true });
    await tmuxMod.spawn(cmdChat('rt-clost', 'sleep 100'), {}, deps);
    await sleep(200);
    const pid = Number(tmux('display-message', '-p', '#{pid}').stdout.trim());
    assert.ok(pid > 1, 'found the tmux server pid');
    process.kill(pid, 'SIGKILL');
    await pollUntil(() => tmux('has-session', '-t', 'keepalive').status !== 0, { what: 'the killed server stops answering', timeout: 5000, interval: 25 });
    await sleep(800);
    assert.deepEqual(marker(), []);
    seed([entry('rt-clost', { cmd: 'sleep 100' })]);
    const { chats } = await discoverHost(LOCAL, {}, {
      runLocalTmux: async () => ({ ok: true, stdout: '' }),
      localAliveSessions: async () => ({ ok: true, alive: new Set() }),
      discover: async () => ({ ok: true, chats: [] }),
    });
    assert.deepEqual(chats.map((c) => [c.session, c.active]), [['rt-clost', false]]);
    assert.deepEqual(readCatalog().map((e) => e.session), ['rt-clost']);
  });
});

// WARDEN-2323: the LAST session on a tmux server. Real tmux on its own private
// socket with NO keepalive session, so the shell under test is the only one.
(hasTmux ? describe : describe.skip)('closing the only shell on the server (WARDEN-2323)', () => {
  const sockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-last-sock-'));
  const sock = path.join(sockDir, 'tmux.sock');
  const env = { ...process.env };
  delete env.TMUX; delete env.TMUX_PANE;
  const tmux = (...args) => spawnSync('tmux', ['-S', sock, ...args], { encoding: 'utf8', env });
  const runTmux = async (_chat, args) => {
    const r = tmux(...args);
    return { ok: r.status === 0, code: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
  };
  const deps = { runTmux, isCompanionTransportEnabled: () => false, isNativeLocal: () => false };
  const chat = (session) => ({ host: LOCAL, session, cwd: '', cmd: '' });
  const marker = () => (readMarker() || '').split('\n').filter(Boolean);
  const serverUp = () => tmux('list-sessions').status === 0 || !/no server running|error connecting/.test(tmux('list-sessions').stderr);
  // The real discovery probe over this socket: an empty-but-answered server must read ok:true.
  const probe = async () => {
    const res = await runTmux(null, ['list-sessions', '-F', '#{session_name}']);
    return localAliveSessions(async () => res);
  };
  const discoverDeps = () => ({
    runLocalTmux: async (args) => runTmux(null, args),
    localAliveSessions: probe,
    discover: async () => ({ ok: true, chats: [] }),
    armLocalClosedHook: (session) => tmuxMod.armLocalClosedHook(session, { runTmux, isNativeLocal: () => false }),
  });

  beforeEach(() => { tmux('kill-server'); fs.rmSync(markerPath, { force: true }); });
  after(() => { tmux('kill-server'); fs.rmSync(sockDir, { recursive: true, force: true }); });

  it('`exit` in the only shell writes the marker, the server stays up with no sessions, and discovery drops the entry', async () => {
    await tmuxMod.spawn(chat('last-exit'), {}, deps);
    assert.equal(tmux('show-options', '-sv', 'exit-empty').stdout.trim(), 'off');
    seed([entry('last-exit')]);
    tmux('send-keys', '-t', 'last-exit', 'exit', 'Enter');
    await pollUntil(() => marker().includes('last-exit'), { what: 'the marker names the last shell', timeout: 8000, interval: 50 });
    assert.equal(serverUp(), true, 'the empty server lingers');
    const p = await probe();
    assert.equal(p.ok, true, 'an empty living server is an ANSWERED probe');
    assert.equal(p.alive.size, 0);
    const { chats } = await discoverHost(LOCAL, {}, discoverDeps());
    assert.deepEqual(chats, []);
    assert.deepEqual(readCatalog(), []);
  });

  it('a last shell armed by DISCOVERY (it predates the update) is dropped on `exit` too', async () => {
    _resetArmedClosedHooks();
    tmux('new-session', '-d', '-s', 'last-pre');
    assert.equal(tmux('show-options', '-sv', 'exit-empty').stdout.trim(), 'on');
    seed([entry('last-pre')]);
    await discoverHost(LOCAL, {}, discoverDeps());
    assert.equal(tmux('show-options', '-sv', 'exit-empty').stdout.trim(), 'off');
    tmux('send-keys', '-t', 'last-pre', 'exit', 'Enter');
    await pollUntil(() => marker().includes('last-pre'), { what: 'the marker names the last shell', timeout: 8000, interval: 50 });
    const { chats } = await discoverHost(LOCAL, {}, discoverDeps());
    assert.deepEqual(chats, []);
    assert.deepEqual(readCatalog(), []);
  });

  it('`kill-server` (and SIGTERM) with the only shell armed leaves no marker line and the entry stays restorable (Stopped)', async () => {
    for (const how of ['kill-server', 'sigterm']) {
      fs.rmSync(markerPath, { force: true });
      await tmuxMod.spawn(chat('last-lost'), {}, deps);
      assert.equal(tmux('show-options', '-sv', 'exit-empty').stdout.trim(), 'off');
      seed([entry('last-lost')]);
      if (how === 'kill-server') tmux('kill-server');
      else process.kill(Number(tmux('display-message', '-p', '#{pid}').stdout.trim()), 'SIGTERM');
      await pollUntil(() => tmux('list-sessions').status !== 0, { what: 'the server is gone', timeout: 5000, interval: 25 });
      await sleep(500);
      assert.deepEqual(marker(), [], how);
      const { chats } = await discoverHost(LOCAL, {}, {
        runLocalTmux: async (args) => runTmux(null, args),
        localAliveSessions: probe,
        discover: async () => ({ ok: true, chats: [] }),
      });
      assert.deepEqual(chats.map((c) => [c.session, c.active]), [['last-lost', false]], how);
      assert.deepEqual(readCatalog().map((e) => e.session), ['last-lost'], how);
    }
  });

  it('warden\'s own kill of the LAST session (Stop) leaves no marker line and the entry stays restorable', async () => {
    await tmuxMod.spawn(chat('last-stop'), {}, deps);
    seed([entry('last-stop')]);
    await tmuxMod.kill(chat('last-stop'), {}, deps);
    await sleep(800);
    assert.deepEqual(marker(), []);
    const { chats } = await discoverHost(LOCAL, {}, discoverDeps());
    assert.deepEqual(chats.map((c) => [c.session, c.active]), [['last-stop', false]]);
    assert.deepEqual(readCatalog().map((e) => e.session), ['last-stop']);
  });

  it('a user who already set exit-empty off keeps it, and the hook still fires', async () => {
    tmux('new-session', '-d', '-s', 'last-user');
    tmux('set-option', '-s', 'exit-empty', 'off');
    const seen = [];
    const spy = async (c, args) => { seen.push(args); return runTmux(c, args); };
    await tmuxMod.armLocalClosedHook('last-user', { runTmux: spy, isNativeLocal: () => false });
    assert.equal(seen.some((a) => a[0] === 'set-option'), false);
    tmux('send-keys', '-t', 'last-user', 'exit', 'Enter');
    await pollUntil(() => marker().includes('last-user'), { what: 'the marker names the shell', timeout: 8000, interval: 50 });
  });
});
