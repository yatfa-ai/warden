import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { buildCleanExitArgv, CLEAN_EXIT_SCRIPT, buildRestorePromptArgv, RESTORE_PROMPT_SCRIPT, buildFolderNoticeArgv, FOLDER_NOTICE_SCRIPT, buildOwnCmdArgv, OWN_CMD_SCRIPT } from './restorePrompt.js';
import { spawn } from './tmux.js';
import { runLocalTmux } from './ssh.js';
import { pollUntil } from './testWait.js';

// WARDEN-2242 — restore asks, never silently runs.

const NASTY = `echo 'a' "b" $(touch /tmp/pwn) ; ls && echo \`id\` | cat`;
const NASTY_CWD = `/nonexistent/it's "x" $(touch /tmp/pwn2) ; ls && echo \`id\``;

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

  it('carries the recorded folder verbatim as $2, never in the script text; no cwd keeps the 5-element argv', () => {
    const argv = buildRestorePromptArgv(NASTY, NASTY_CWD);
    assert.equal(argv.length, 6);
    assert.equal(argv[2], RESTORE_PROMPT_SCRIPT);
    assert.equal(argv[4], NASTY);
    assert.equal(argv[5], NASTY_CWD);
    assert.ok(!argv[2].includes('pwn2'), 'script text is fixed');
    // No recorded folder: still the five-element argv — $2 stays absent and the
    // script itself says so (WARDEN-2315), nothing is interpolated.
    assert.equal(buildRestorePromptArgv(NASTY).length, 5);
    assert.equal(buildRestorePromptArgv(NASTY, '').length, 5);
    assert.equal(buildRestorePromptArgv(NASTY, undefined).length, 5);
  });

  it('the script always ends in exec of the user shell', () => {
    assert.match(RESTORE_PROMPT_SCRIPT, /\nexec "\$\{SHELL:-sh\}"$/);
  });
});

describe('buildFolderNoticeArgv (WARDEN-2293)', () => {
  it('is null only for a non-string cwd; an empty cwd (never recorded) still gets the wrapper with $1 empty', () => {
    for (const bad of [undefined, null, 42, {}]) assert.equal(buildFolderNoticeArgv(bad), null, String(bad));
    assert.deepEqual(buildFolderNoticeArgv(''), ['sh', '-c', FOLDER_NOTICE_SCRIPT, 'warden-restore', '']);
  });

  it('a hostile path stays ONE argv element and never enters the script text', () => {
    const argv = buildFolderNoticeArgv(NASTY_CWD);
    assert.equal(argv.length, 5);
    assert.deepEqual(argv.slice(0, 2), ['sh', '-c']);
    assert.equal(argv[2], FOLDER_NOTICE_SCRIPT);
    assert.equal(argv[3], 'warden-restore');
    assert.equal(argv[4], NASTY_CWD);
    assert.ok(!argv[2].includes('pwn2'));
  });

  it('the script ends in exec of the user shell and never reads stdin', () => {
    assert.match(FOLDER_NOTICE_SCRIPT, /\nexec "\$\{SHELL:-sh\}"$/);
    assert.ok(!/\bread\b/.test(FOLDER_NOTICE_SCRIPT));
  });

  // The script run at sh level: SHELL=true makes the final exec return at once.
  const runScript = (cwd) => execFileSync('sh', buildFolderNoticeArgv(cwd).slice(1), {
    encoding: 'utf8', cwd: '/', env: { ...process.env, SHELL: 'true' },
  });

  it('a missing folder prints the notice naming it and where the shell started', () => {
    const gone = `/nonexistent/warden-2293-${process.pid}`;
    const out = runScript(gone);
    assert.equal(out, `Its folder is gone:\n  ${gone}\nThis shell started in:\n  /\n`);
  });

  it('an existing folder prints nothing', () => {
    assert.equal(runScript('/tmp'), '');
  });

  it('WARDEN-2315: an unrecorded folder says so and names where the shell started, never "gone"', () => {
    assert.equal(runScript(''), 'No folder was recorded for this chat.\nThis shell started in:\n  /\n');
  });

  it('WARDEN-2315: an unrecorded folder ends in an ordinary shell (the exec runs)', () => {
    const marker = `/tmp/warden-2315-shell-${process.pid}`;
    const sh = `/tmp/warden-2315-sh-${process.pid}`;
    fs.writeFileSync(sh, `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
    try {
      execFileSync('sh', buildFolderNoticeArgv('').slice(1), { encoding: 'utf8', cwd: '/', env: { ...process.env, SHELL: sh } });
      assert.ok(fs.existsSync(marker));
    } finally { fs.rmSync(marker, { force: true }); fs.rmSync(sh, { force: true }); }
  });

  it('a hostile path executes nothing', () => {
    const marker = `/tmp/pwn3-${process.pid}`;
    const out = runScript(`/nonexistent/$(touch ${marker}) ; touch ${marker}`);
    assert.ok(out.includes('Its folder is gone'));
    assert.ok(!fs.existsSync(marker));
  });
});

describe('restore prompt script with no recorded folder (WARDEN-2315)', () => {
  // The script run at sh level.
  // A stub login shell: `-i -c CMD` evals CMD (as the y branch invokes it), bare exec exits.
  const stubShell = `/tmp/warden-2315-stub-${process.pid}`;
  fs.writeFileSync(stubShell, '#!/bin/sh\n[ "$1" = -i ] && eval "$3"\nexit 0\n', { mode: 0o755 });
  after(() => fs.rmSync(stubShell, { force: true }));
  const run = (restoreCmd, cwd, input) => execFileSync('sh', buildRestorePromptArgv(restoreCmd, cwd).slice(1), {
    encoding: 'utf8', cwd: '/', input, env: { ...process.env, SHELL: stubShell },
  });
  const NOTICE = 'No folder was recorded for this chat.\nThis shell started in:\n  /\n';
  const PROMPT = 'This chat was running:\n  echo hi\nRun it? [y/N] ';

  it('an empty or absent cwd prints the notice before the unchanged y/N question', () => {
    for (const cwd of ['', undefined]) assert.equal(run('echo hi', cwd, 'n\n'), NOTICE + PROMPT, String(cwd));
  });

  it('n, empty or anything else never runs the command; only y does', () => {
    const marker = `/tmp/warden-2315-ran-${process.pid}`;
    const cmd = `touch ${marker}`;
    try {
      for (const answer of ['n\n', '\n', '', 'maybe\n']) {
        run(cmd, '', answer);
        assert.ok(!fs.existsSync(marker), JSON.stringify(answer));
      }
      run(cmd, '', 'y\n');
      assert.ok(fs.existsSync(marker), 'y runs it');
    } finally { fs.rmSync(marker, { force: true }); }
  });

  it('a real folder prints nothing extra; a vanished folder keeps the "Its folder is gone" wording', () => {
    assert.equal(run('echo hi', '/tmp', 'n\n'), PROMPT);
    const gone = `/nonexistent/warden-2315-${process.pid}`;
    assert.equal(run('echo hi', gone, 'n\n'), `Its folder is gone:\n  ${gone}\nThis shell started in:\n  /\n` + PROMPT);
  });
});

describe('tmux spawn() with chat.argv (WARDEN-2242)', () => {
  const run = async (chat, extra = {}) => {
    const seen = [];
    await spawn(chat, {}, {
      runTmux: async (_c, args) => { seen.push(args); return { ok: true }; },
      isCompanionTransportEnabled: () => false,
      ...extra,
    });
    return seen[0];
  };

  it('chat.argv replaces the split cmd as ONE intact argv per element', async () => {
    const argv = buildRestorePromptArgv(NASTY);
    const args = await run({ host: '(local)', session: 's', cwd: '', cmd: '', argv });
    assert.deepEqual(args, ['new-session', '-d', '-s', 's', '-x', '120', '-y', '32', ...argv]);
    assert.equal(args[args.length - 1], NASTY);
  });

  it('without chat.argv the argv is unchanged (a remote cmd chat is never wrapped)', async () => {
    assert.deepEqual(await run({ host: 'user@h', session: 's', cwd: '/w', cmd: 'bash -l' }),
      ['new-session', '-d', '-s', 's', '-x', '120', '-y', '32', '-c', '/w', 'bash', '-l']);
    // A native-Windows local chat has no sh to wrap with.
    assert.deepEqual(await run({ host: '(local)', session: 's', cwd: '/w', cmd: 'bash -l' }, { isNativeLocal: () => true }),
      ['new-session', '-d', '-s', 's', '-x', '120', '-y', '32', '-c', '/w', 'bash', '-l']);
    assert.deepEqual(await run({ host: '(local)', session: 's', cwd: '', cmd: '' }),
      ['new-session', '-d', '-s', 's', '-x', '120', '-y', '32']);
  });
});

describe('buildCleanExitArgv (WARDEN-2319)', () => {
  it('is null for an empty marker or session, or an empty / non-array argv', () => {
    for (const bad of ['', undefined, null, 42]) assert.equal(buildCleanExitArgv(bad, 's', ['x']), null, String(bad));
    for (const bad of ['', undefined, null, 42]) assert.equal(buildCleanExitArgv('/m', bad, ['x']), null, String(bad));
    for (const bad of [[], undefined, null, 'x']) assert.equal(buildCleanExitArgv('/m', 's', bad), null, String(bad));
  });

  it('carries marker, session and command as positional parameters, never in the script text', () => {
    const cmd = ['sh', '-c', NASTY];
    const argv = buildCleanExitArgv(NASTY_CWD, `s-${NASTY}`, cmd);
    assert.deepEqual(argv.slice(0, 4), ['sh', '-c', CLEAN_EXIT_SCRIPT, 'warden-restore']);
    assert.equal(argv[4], NASTY_CWD);
    assert.equal(argv[5], `s-${NASTY}`);
    assert.deepEqual(argv.slice(6), cmd);
    assert.ok(!argv[2].includes('pwn'), 'script text is fixed');
    assert.match(CLEAN_EXIT_SCRIPT, /^marker=\$1; session=\$2; shift 2\n"\$@"\nrc=\$\?\n/, 'the command runs as a child, not via exec');
    assert.ok(!/\bexec\b/.test(CLEAN_EXIT_SCRIPT));
  });

  const exitWith = (code, extra = []) => {
    const dir = fs.mkdtempSync('/tmp/warden-2319-');
    const marker = `${dir}/closed-sessions`;
    let rc = 0;
    try { execFileSync('sh', buildCleanExitArgv(marker, 'sess-1', ['sh', '-c', `exit ${code}`, ...extra]).slice(1), { stdio: 'ignore' }); }
    catch (e) { rc = e.status; }
    const written = fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : null;
    fs.rmSync(dir, { recursive: true, force: true });
    return { rc, written };
  };

  it('status 0 appends the session name and exits 0; any other status writes nothing and is passed through', () => {
    assert.deepEqual(exitWith(0), { rc: 0, written: 'sess-1\n' });
    assert.deepEqual(exitWith(3), { rc: 3, written: null });
    assert.deepEqual(exitWith(127), { rc: 127, written: null });
  });

  it('a missing binary writes nothing', () => {
    const dir = fs.mkdtempSync('/tmp/warden-2319-');
    const marker = `${dir}/closed-sessions`;
    let rc = 0;
    try { execFileSync('sh', buildCleanExitArgv(marker, 's', ['/nonexistent/warden-2319-bin']).slice(1), { stdio: 'ignore' }); }
    catch (e) { rc = e.status; }
    assert.notEqual(rc, 0);
    assert.equal(fs.existsSync(marker), false);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('buildOwnCmdArgv (WARDEN-2302)', () => {
  it('is null for an empty or non-string cwd, or an empty / non-array argv', () => {
    for (const bad of ['', undefined, null, 42, {}]) assert.equal(buildOwnCmdArgv(bad, ['x'], 'x'), null, String(bad));
    for (const bad of [[], undefined, null, 'x']) assert.equal(buildOwnCmdArgv('/tmp', bad, 'x'), null, String(bad));
  });

  it('a hostile cwd, display and command arrive verbatim as positional elements, never in the script text', () => {
    const cmd = ['echo', NASTY, `it's "q" $(touch /tmp/pwn4)`];
    const argv = buildOwnCmdArgv(NASTY_CWD, cmd, NASTY);
    assert.deepEqual(argv.slice(0, 4), ['sh', '-c', OWN_CMD_SCRIPT, 'warden-restore']);
    assert.deepEqual(argv.slice(4), [NASTY_CWD, NASTY, ...cmd]);
    assert.ok(!argv[2].includes('pwn'), 'script text is fixed');
  });

  // The script run at sh level. SHELL=/bin/true makes the fallback shell exit at once.
  const run = (cwd, cmd, display, input) => execFileSync('sh', buildOwnCmdArgv(cwd, cmd, display).slice(1), {
    encoding: 'utf8', cwd: '/', input, env: { ...process.env, SHELL: '/bin/true' },
  });

  it('an existing folder runs the program with NO prompt text', () => {
    assert.equal(run('/tmp', ['echo', 'ran-ok'], 'echo ran-ok', ''), 'ran-ok\n');
  });

  it('a missing folder + n or empty shows the notice and does NOT run the program', () => {
    const gone = `/nonexistent/warden-2302-${process.pid}`;
    for (const answer of ['n\n', '\n', '']) {
      const out = run(gone, ['echo', 'ran-ok'], 'echo ran-ok', answer);
      assert.equal(out, `Its folder is gone:\n  ${gone}\nThis shell started in:\n  /\nThis chat was running:\n  echo ran-ok\nRun it here instead? [y/N] `);
      assert.ok(!/^ran-ok$/m.test(out), JSON.stringify(answer));
    }
  });

  it('a missing folder + y or yes runs the program', () => {
    for (const answer of ['y\n', 'yes\n', 'Y\n']) {
      const out = run(`/nonexistent/warden-2302-${process.pid}`, ['echo', 'ran-ok'], 'echo ran-ok', answer);
      assert.ok(/\[y\/N\] ran-ok\n$/.test(out), JSON.stringify(answer));
    }
  });

  // WARDEN-2319: the clean-exit wrapper is the PROGRAM of the own-cmd wrapper.
  describe('composed with buildCleanExitArgv (WARDEN-2319)', () => {
    const composed = (cwd, answer, code) => {
      const dir = fs.mkdtempSync('/tmp/warden-2319-');
      const marker = `${dir}/closed-sessions`;
      const prog = buildCleanExitArgv(marker, 'c1', ['sh', '-c', `echo ran-ok; exit ${code}`]);
      let rc = 0;
      try { execFileSync('sh', buildOwnCmdArgv(cwd, prog, 'tool').slice(1), { encoding: 'utf8', cwd: '/', input: answer, env: { ...process.env, SHELL: '/bin/true' } }); }
      catch (e) { rc = e.status; }
      const written = fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : null;
      fs.rmSync(dir, { recursive: true, force: true });
      return { rc, written };
    };
    const gone = `/nonexistent/warden-2319-${process.pid}`;

    it('an existing folder: exit 0 is recorded, exit 3 is not', () => {
      assert.deepEqual(composed('/tmp', '', 0), { rc: 0, written: 'c1\n' });
      assert.deepEqual(composed('/tmp', '', 3), { rc: 3, written: null });
    });

    it('a missing folder + n: the ordinary shell that follows records NOTHING for the chat command (even though it exits 0)', () => {
      assert.deepEqual(composed(gone, 'n\n', 0), { rc: 0, written: null });
    });

    it('a missing folder + y runs the wrapped program: exit 0 recorded, non-zero not', () => {
      assert.deepEqual(composed(gone, 'y\n', 0), { rc: 0, written: 'c1\n' });
      assert.deepEqual(composed(gone, 'y\n', 2), { rc: 2, written: null });
    });
  });

  it('a hostile cwd and command execute nothing', () => {
    const marker = `/tmp/pwn4-${process.pid}`;
    const out = run(`/nonexistent/$(touch ${marker}) ; touch ${marker}`, ['echo', `$(touch ${marker})`], `$(touch ${marker})`, 'n\n');
    assert.ok(out.includes('Its folder is gone'));
    assert.ok(!fs.existsSync(marker));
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
  async function start(name, cwd = '/tmp') {
    const session = `warden-test-restore-${name}-${tag}`;
    sessions.push(session);
    const chat = { host: '(local)', session, cwd, cmd: '', argv: buildRestorePromptArgv('echo RESTORED-OK', cwd) };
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

  it('WARDEN-2276: a missing recorded folder is named, with where the shell started, before the unchanged prompt; command not run', async () => {
    const gone = `/nonexistent/warden-2276-${tag}`;
    const s = await start('gone', gone);
    await pollUntil(async () => /Run it\? \[y\/N\]/.test(await pane(s)), { what: 'the prompt', timeout: 8000 });
    const out = await pane(s);
    assert.match(out, /Its folder is gone:\n\s+\/nonexistent\/warden-2276-/);
    assert.ok(out.includes(gone), 'names the missing path');
    assert.match(out, /This shell started in:\n\s+\//);
    assert.ok(out.indexOf('Its folder is gone') < out.indexOf('This chat was running'), 'notice precedes the question');
    assert.ok(!out.split('\n').some((l) => l.trim() === 'RESTORED-OK'), 'the command has not run');
  });

  it('WARDEN-2276: an existing folder prints no folder notice', async () => {
    const s = await start('there', '/tmp');
    await pollUntil(async () => /Run it\? \[y\/N\]/.test(await pane(s)), { what: 'the prompt', timeout: 8000 });
    const out = await pane(s);
    assert.ok(!/Its folder is gone|This shell started in/.test(out));
    assert.match(out, /^This chat was running:/m);
  });

  it('WARDEN-2276: a hostile folder path executes nothing', async () => {
    const marker = `/tmp/pwn2-${tag}`;
    const hostile = `/nonexistent/$(touch ${marker}) ; touch ${marker}`;
    const s = await start('hostile', hostile);
    await pollUntil(async () => /Run it\? \[y\/N\]/.test(await pane(s)), { what: 'the prompt', timeout: 8000 });
    assert.ok((await pane(s)).includes('Its folder is gone'));
    assert.ok(!fs.existsSync(marker), 'hostile cwd stayed inert');
  });
});

describe('folder notice (real local tmux, WARDEN-2293)', { skip: !tmuxPresent && 'tmux not installed' }, () => {
  const tag = `${process.pid}-${Math.random().toString(36).slice(2, 6)}`;
  const sessions = [];
  after(async () => { for (const s of sessions) { try { await runLocalTmux(['kill-session', '-t', s]); } catch { /* best effort */ } } });

  async function start(name, cwd) {
    const session = `warden-test-notice-${name}-${tag}`;
    sessions.push(session);
    const chat = { host: '(local)', session, cwd, cmd: '', argv: buildFolderNoticeArgv(cwd) };
    for (let i = 0; i < 10; i++) {
      try { await spawn(chat, {}); } catch { /* retry */ }
      if ((await runLocalTmux(['has-session', '-t', session])).ok) return session;
      await new Promise((r) => setTimeout(r, 100 * (i + 1)));
    }
    throw new Error(`could not start ${session}`);
  }
  const pane = async (s) => (await runLocalTmux(['capture-pane', '-p', '-t', s])).stdout;

  it('a deleted folder: the pane names it and where the shell started, then an ordinary shell works', async () => {
    const dir = fs.mkdtempSync('/tmp/warden-2293-');
    fs.rmdirSync(dir);
    const s = await start('gone', dir);
    await pollUntil(async () => /This shell started in:\n\s+\//.test(await pane(s)), { what: 'the notice', timeout: 8000 });
    const out = await pane(s);
    assert.match(out, /^Its folder is gone:$/m);
    assert.ok(out.includes(dir), 'names the missing path');
    await runLocalTmux(['send-keys', '-t', s, 'echo live$((1+1))', 'Enter']);
    await pollUntil(async () => /^live2$/m.test(await pane(s)), { what: 'a live shell', timeout: 8000 });
  });

  it('WARDEN-2315: no recorded folder: the pane says so and where the shell started, then an ordinary shell works', async () => {
    const s = await start('unrecorded', '');
    await pollUntil(async () => /This shell started in:\n\s+\//.test(await pane(s)), { what: 'the notice', timeout: 8000 });
    const out = await pane(s);
    assert.match(out, /^No folder was recorded for this chat\.$/m);
    assert.ok(!/Its folder is gone/.test(out));
    await runLocalTmux(['send-keys', '-t', s, 'echo live$((1+1))', 'Enter']);
    await pollUntil(async () => /^live2$/m.test(await pane(s)), { what: 'a live shell', timeout: 8000 });
  });

  it('an existing folder shows no notice and the shell starts there', async () => {
    const dir = fs.mkdtempSync('/tmp/warden-2293-');
    after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const s = await start('there', dir);
    await runLocalTmux(['send-keys', '-t', s, 'echo here=$(pwd -P)', 'Enter']);
    await pollUntil(async () => /^here=\//m.test(await pane(s)), { what: 'a live shell', timeout: 8000 });
    const out = await pane(s);
    assert.ok(!/Its folder is gone|This shell started in/.test(out));
    assert.ok(out.includes(`here=${fs.realpathSync(dir)}`));
  });
});

describe('own-cmd wrapper (real local tmux, WARDEN-2302)', { skip: !tmuxPresent && 'tmux not installed' }, () => {
  const tag = `${process.pid}-${Math.random().toString(36).slice(2, 6)}`;
  const sessions = [];
  after(async () => { for (const s of sessions) { try { await runLocalTmux(['kill-session', '-t', s]); } catch { /* best effort */ } } });

  async function start(name, cwd, marker) {
    const session = `warden-test-owncmd-${name}-${tag}`;
    sessions.push(session);
    // sleep keeps the pane alive after the marker prints, so it can be captured.
    const cmd = `echo OWNCMD-${marker}`;
    const chat = { host: '(local)', session, cwd, cmd, argv: buildOwnCmdArgv(cwd, ['sh', '-c', `echo OWNCMD-${marker}; sleep 30`], cmd) };
    for (let i = 0; i < 10; i++) {
      try { await spawn(chat, {}); } catch { /* retry */ }
      if ((await runLocalTmux(['has-session', '-t', session])).ok) return session;
      await new Promise((r) => setTimeout(r, 100 * (i + 1)));
    }
    throw new Error(`could not start ${session}`);
  }
  const pane = async (s) => (await runLocalTmux(['capture-pane', '-p', '-t', s])).stdout;
  const ran = async (s, marker) => (await pane(s)).split('\n').some((l) => l.trim() === `OWNCMD-${marker}`);

  it('a deleted folder: notice shown, program not run until y', async () => {
    const gone = `/nonexistent/warden-2302-${tag}`;
    const no = await start('no', gone, 'NO');
    await pollUntil(async () => /Run it here instead\? \[y\/N\]/.test(await pane(no)), { what: 'the prompt', timeout: 8000 });
    const out = await pane(no);
    assert.ok(out.includes('Its folder is gone') && out.includes(gone));
    assert.ok(!(await ran(no, 'NO')), 'the program has not run');

    const yes = await start('yes', gone, 'YES');
    await pollUntil(async () => /Run it here instead\? \[y\/N\]/.test(await pane(yes)), { what: 'the prompt', timeout: 8000 });
    await runLocalTmux(['send-keys', '-t', yes, 'y', 'Enter']);
    await pollUntil(() => ran(yes, 'YES'), { what: 'the program output after y', timeout: 8000 });
  });

  it('an existing folder runs the program with no prompt', async () => {
    const s = await start('there', '/tmp', 'THERE');
    await pollUntil(() => ran(s, 'THERE'), { what: 'the program output', timeout: 8000 });
    assert.ok(!/Run it here instead|Its folder is gone/.test(await pane(s)));
  });
});
