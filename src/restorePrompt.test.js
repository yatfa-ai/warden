import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { buildRestorePromptArgv, RESTORE_PROMPT_SCRIPT } from './restorePrompt.js';
import { spawn } from './tmux.js';
import { runLocalTmux } from './ssh.js';
import { pollUntil } from './testWait.js';

// WARDEN-2242 — restore asks, never silently runs.

const NASTY = `echo 'a' "b" $(touch /tmp/pwn) ; ls && echo \`id\` | cat`;

describe('buildRestorePromptArgv', () => {
  it('carries restoreCmd verbatim as the single positional parameter, never in the script text', () => {
    const argv = buildRestorePromptArgv(NASTY);
    assert.equal(argv.length, 5);
    assert.deepEqual(argv.slice(0, 2), ['sh', '-c']);
    assert.equal(argv[2], RESTORE_PROMPT_SCRIPT);
    assert.equal(argv[3], 'warden-restore');
    assert.equal(argv[4], NASTY);
    assert.ok(!argv[2].includes('touch /tmp/pwn'), 'script text is fixed');
  });

  it('the script always ends in exec of the user shell', () => {
    assert.match(RESTORE_PROMPT_SCRIPT, /\nexec "\$\{SHELL:-sh\}"$/);
  });
});

describe('tmux spawn() with chat.argv (WARDEN-2242)', () => {
  const run = async (chat) => {
    const seen = [];
    await spawn(chat, {}, {
      runTmux: async (_c, args) => { seen.push(args); return { ok: true }; },
      isCompanionTransportEnabled: () => false,
    });
    return seen[0];
  };

  it('chat.argv replaces the split cmd as ONE intact argv per element', async () => {
    const argv = buildRestorePromptArgv(NASTY);
    const args = await run({ host: '(local)', session: 's', cwd: '', cmd: '', argv });
    assert.deepEqual(args, ['new-session', '-d', '-s', 's', '-x', '120', '-y', '32', ...argv]);
    assert.equal(args[args.length - 1], NASTY);
  });

  it('without chat.argv the argv is unchanged', async () => {
    assert.deepEqual(await run({ host: '(local)', session: 's', cwd: '/w', cmd: 'bash -l' }),
      ['new-session', '-d', '-s', 's', '-x', '120', '-y', '32', '-c', '/w', 'bash', '-l']);
    assert.deepEqual(await run({ host: '(local)', session: 's', cwd: '', cmd: '' }),
      ['new-session', '-d', '-s', 's', '-x', '120', '-y', '32']);
  });
});

const tmuxPresent = (() => {
  try { execFileSync('tmux', ['-V'], { stdio: 'ignore' }); return true; } catch { return false; }
})();

describe('restore prompt (real local tmux)', { skip: !tmuxPresent && 'tmux not installed' }, () => {
  const tag = `${process.pid}-${Math.random().toString(36).slice(2, 6)}`;
  const sessions = [];
  after(async () => { for (const s of sessions) { try { await runLocalTmux(['kill-session', '-t', s]); } catch { /* best effort */ } } });

  // Concurrent tmux-spawning test files can lose a server-start race
  // (WARDEN-1592): retry until the session is really there.
  async function start(name) {
    const session = `warden-test-restore-${name}-${tag}`;
    sessions.push(session);
    const chat = { host: '(local)', session, cwd: '/tmp', cmd: '', argv: buildRestorePromptArgv('echo RESTORED-OK') };
    for (let i = 0; i < 10; i++) {
      try { await spawn(chat, {}); } catch { /* retry */ }
      if ((await runLocalTmux(['has-session', '-t', session])).ok) return session;
      await new Promise((r) => setTimeout(r, 100 * (i + 1)));
    }
    throw new Error(`could not start ${session}`);
  }
  const pane = async (s) => (await runLocalTmux(['capture-pane', '-p', '-t', s])).stdout;
  const type = (s, ...keys) => runLocalTmux(['send-keys', '-t', s, ...keys]);

  it('n leaves an ordinary shell and never runs the command; y runs it', async () => {
    const no = await start('no');
    await pollUntil(async () => /Run it\? \[y\/N\]/.test(await pane(no)), { what: 'the prompt', timeout: 8000 });
    assert.match(await pane(no), /This chat was running:\n\s+echo RESTORED-OK/);
    assert.ok(!(await pane(no)).split('\n').some((l) => l.trim() === 'RESTORED-OK'));
    await type(no, 'n', 'Enter');
    await new Promise((r) => setTimeout(r, 500));
    await type(no, 'echo plain$((1+1))', 'Enter');
    await pollUntil(async () => /^plain2$/m.test(await pane(no)), { what: 'a live shell after n', timeout: 8000 });
    assert.ok(!(await pane(no)).split('\n').some((l) => l.trim() === 'RESTORED-OK'), 'the command never ran');

    const yes = await start('yes');
    await pollUntil(async () => /Run it\? \[y\/N\]/.test(await pane(yes)), { what: 'the prompt', timeout: 8000 });
    await type(yes, 'y', 'Enter');
    await pollUntil(async () => (await pane(yes)).split('\n').some((l) => l.trim() === 'RESTORED-OK'), { what: 'RESTORED-OK output', timeout: 8000 });
  });
});
