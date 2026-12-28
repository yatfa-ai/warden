import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { parseDisplayProbe } from './chatMeta.js';
import { buildNamesSnapshot } from './workspaceNamesTelemetry.js';

/**
 * WARDEN-2234 — persist each live tmux chat's real working directory into
 * chats.json at discovery (stampCatalogCwd), so /api/respawn can rebuild a lost
 * session in the right folder.
 *
 * config.js computes its catalog path from os.homedir() at import, so HOME is
 * pointed at a throwaway dir BEFORE the dynamic imports (node --test runs each
 * file in its own process).
 */
const TAB = '\t';
const SECS = 1789088272;
const MS = SECS * 1000;

describe('parseDisplayProbe (tab / legacy / blank shapes)', () => {
  it('tab shape: cwd and activity are both read', () => {
    assert.deepStrictEqual(parseDisplayProbe(`/tmp/x${TAB}${SECS}\n`), { cwd: '/tmp/x', ts: MS, restoreCmd: null });
  });
  it('legacy no-tab shape: activity only, cwd null', () => {
    assert.deepStrictEqual(parseDisplayProbe(`${SECS}\n`), { cwd: null, ts: MS, restoreCmd: null });
  });
  it('blank path: cwd null, activity still parsed', () => {
    assert.deepStrictEqual(parseDisplayProbe(`${TAB}${SECS}\n`), { cwd: null, ts: MS, restoreCmd: null });
  });
  it('garbage activity: ts null, cwd kept', () => {
    assert.deepStrictEqual(parseDisplayProbe(`/tmp/x${TAB}oops\n`), { cwd: '/tmp/x', ts: null, restoreCmd: null });
  });
  it('empty / nullish stdout reads nothing', () => {
    assert.deepStrictEqual(parseDisplayProbe(''), { cwd: null, ts: null, restoreCmd: null });
    assert.deepStrictEqual(parseDisplayProbe(undefined), { cwd: null, ts: null, restoreCmd: null });
  });
  it('a path containing a tab survives (only the LAST tab splits)', () => {
    assert.deepStrictEqual(parseDisplayProbe(`/tmp/a${TAB}b${TAB}${SECS}`), { cwd: `/tmp/a${TAB}b`, ts: MS, restoreCmd: null });
  });
  it('3-field shape reads restoreCmd; an unset option (empty third field) is null', () => {
    assert.deepStrictEqual(parseDisplayProbe(`/tmp/x${TAB}${SECS}${TAB}echo hello\n`), { cwd: '/tmp/x', ts: MS, restoreCmd: 'echo hello' });
    assert.deepStrictEqual(parseDisplayProbe(`/tmp/x${TAB}${SECS}${TAB}\n`), { cwd: '/tmp/x', ts: MS, restoreCmd: null });
  });
  it('3-field shape with a tab in the path and an unset option keeps cwd/ts', () => {
    assert.deepStrictEqual(parseDisplayProbe(`/tmp/a${TAB}b${TAB}${SECS}${TAB}\n`), { cwd: `/tmp/a${TAB}b`, ts: MS, restoreCmd: null });
  });
  it('a tab or newline inside the restore value is invalid and never corrupts cwd/ts', () => {
    assert.deepStrictEqual(parseDisplayProbe(`/tmp/x${TAB}${SECS}${TAB}a${TAB}b\n`), { cwd: '/tmp/x', ts: MS, restoreCmd: null });
    assert.deepStrictEqual(parseDisplayProbe(`/tmp/x${TAB}${SECS}${TAB}line1\nline2\n`), { cwd: '/tmp/x', ts: MS, restoreCmd: null });
    assert.deepStrictEqual(parseDisplayProbe(`/tmp/x${TAB}${SECS}${TAB}line1\n\n`), { cwd: '/tmp/x', ts: MS, restoreCmd: null });
  });
});

describe('stampCatalogCwd + discovery sites (WARDEN-2234)', () => {
  let stampCatalogCwd, stampCatalogActivity, stampCatalogRestoreCmd, clearCatalogRestoreCmd, normalizeRestoreCmd, isRestoreCmdClear, mutateCatalog;
  let discoverManual, discoverAll, discoverHost;
  let originalHome, tempHome, catPath;

  const entry = (session, extra = {}) => ({ kind: 'tmux', host: '(local)', session, name: session, ...extra });
  const seed = (entries) => fs.writeFileSync(catPath, JSON.stringify(entries, null, 2) + '\n');
  const readCatalog = () => JSON.parse(fs.readFileSync(catPath, 'utf8'));

  before(async () => {
    originalHome = process.env.HOME;
    tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-cwdstamp-'));
    process.env.HOME = tempHome;
    fs.mkdirSync(path.join(tempHome, '.yatfa-warden'), { recursive: true });
    catPath = path.join(tempHome, '.yatfa-warden', 'chats.json');
    ({ stampCatalogCwd, stampCatalogActivity, stampCatalogRestoreCmd, clearCatalogRestoreCmd, normalizeRestoreCmd, isRestoreCmdClear, mutateCatalog } = await import('./config.js'));
    ({ discoverManual, discoverAll, discoverHost } = await import('./chats.js'));
  });
  after(() => {
    if (originalHome !== undefined) process.env.HOME = originalHome;
    try { fs.rmSync(tempHome, { recursive: true, force: true }); } catch { /* noop */ }
  });
  beforeEach(() => seed([]));

  describe('stampCatalogCwd contract', () => {
    it('persists a cwd and returns true; an identical value is a no-op (false, no rewrite)', async () => {
      seed([entry('s')]);
      assert.strictEqual(await stampCatalogCwd('(local)', 's', '/tmp/x'), true);
      assert.strictEqual(readCatalog()[0].cwd, '/tmp/x');
      const before = fs.readFileSync(catPath, 'utf8');
      assert.strictEqual(await stampCatalogCwd('(local)', 's', '/tmp/x'), false);
      assert.strictEqual(fs.readFileSync(catPath, 'utf8'), before);
    });

    it('observation OVERWRITES a stale stored value', async () => {
      seed([entry('s', { cwd: '/old' })]);
      assert.strictEqual(await stampCatalogCwd('(local)', 's', '/new'), true);
      assert.strictEqual(readCatalog()[0].cwd, '/new');
    });

    it('blank / non-string cwd writes nothing', async () => {
      seed([entry('s', { cwd: '/keep' })]);
      const before = fs.readFileSync(catPath, 'utf8');
      for (const bad of ['', '   ', null, undefined, 42, {}]) {
        assert.strictEqual(await stampCatalogCwd('(local)', 's', bad), false);
      }
      assert.strictEqual(fs.readFileSync(catPath, 'utf8'), before);
    });

    it('a missing entry is a no-op (never creates one)', async () => {
      seed([entry('known')]);
      const before = fs.readFileSync(catPath, 'utf8');
      assert.strictEqual(await stampCatalogCwd('(local)', 'ghost', '/tmp/x'), false);
      assert.strictEqual(fs.readFileSync(catPath, 'utf8'), before);
    });

    it('concurrent with stampCatalogActivity: both fields land, nothing is lost', async () => {
      seed([entry('s'), entry('t')]);
      await Promise.all([
        stampCatalogCwd('(local)', 's', '/tmp/x'),
        stampCatalogActivity('(local)', 's', 900),
        stampCatalogCwd('(local)', 't', '/tmp/y'),
        stampCatalogActivity('(local)', 't', 800),
      ]);
      const cat = readCatalog();
      const s = cat.find((c) => c.session === 's');
      const t = cat.find((c) => c.session === 't');
      assert.deepStrictEqual([s.cwd, s.lastActivity, t.cwd, t.lastActivity], ['/tmp/x', 900, '/tmp/y', 800]);
    });

    it('concurrent with a kill: the killed chat is not resurrected', async () => {
      for (let i = 0; i < 20; i++) {
        seed([entry('keepme'), entry('killme')]);
        await Promise.all([
          stampCatalogCwd('(local)', 'killme', '/tmp/x'),
          mutateCatalog((cat) => cat.filter((c) => c.session !== 'killme')),
          stampCatalogCwd('(local)', 'keepme', '/tmp/k'),
        ]);
        const cat = readCatalog();
        assert.deepStrictEqual(cat.map((c) => c.session), ['keepme']);
        assert.strictEqual(cat[0].cwd, '/tmp/k');
      }
    });
  });

  describe('stampCatalogCwd name backfill (WARDEN-2258)', () => {
    it('a saved shell named by its session id gets the folder-based name + nameAuto', async () => {
      seed([entry('shell-0fipj8')]);
      assert.strictEqual(await stampCatalogCwd('(local)', 'shell-0fipj8', '/home/u/repo'), true);
      const [e] = readCatalog();
      assert.deepStrictEqual([e.cwd, e.name, e.nameAuto], ['/home/u/repo', 'repo', true]);
    });

    it('an empty name counts as generated', async () => {
      seed([entry('s', { name: '' })]);
      assert.strictEqual(await stampCatalogCwd('(local)', 's', '/home/u/repo'), true);
      assert.deepStrictEqual([readCatalog()[0].name, readCatalog()[0].nameAuto], ['repo', true]);
    });

    it('a cwd already stamped but a still-generated name is named on the next pass (no early return)', async () => {
      seed([entry('shell-0fipj8', { cwd: '/home/u/repo' })]);
      assert.strictEqual(await stampCatalogCwd('(local)', 'shell-0fipj8', '/home/u/repo'), true);
      const [e] = readCatalog();
      assert.deepStrictEqual([e.name, e.nameAuto], ['repo', true]);
      // and now it is a true no-op: nothing left to change, no rewrite
      const before = fs.readFileSync(catPath, 'utf8');
      assert.strictEqual(await stampCatalogCwd('(local)', 'shell-0fipj8', '/home/u/repo'), false);
      assert.strictEqual(fs.readFileSync(catPath, 'utf8'), before);
    });

    it('a temporary (unsaved) shell gets its cwd but is never renamed here', async () => {
      seed([entry('shell-tmp', { temporary: true })]);
      assert.strictEqual(await stampCatalogCwd('(local)', 'shell-tmp', '/home/u/repo'), true);
      const [e] = readCatalog();
      assert.deepStrictEqual([e.cwd, e.name], ['/home/u/repo', 'shell-tmp']);
      assert.ok(!('nameAuto' in e));
    });

    it('a user-given name is never touched, and a later cwd change does not rename an auto name again', async () => {
      seed([entry('u', { name: 'Release train' }), entry('shell-aaaaaa')]);
      await stampCatalogCwd('(local)', 'u', '/home/u/repo');
      assert.strictEqual(readCatalog()[0].name, 'Release train');
      assert.ok(!('nameAuto' in readCatalog()[0]));
      await stampCatalogCwd('(local)', 'shell-aaaaaa', '/home/u/first');
      assert.strictEqual(await stampCatalogCwd('(local)', 'shell-aaaaaa', '/home/u/second'), true);
      const e = readCatalog()[1];
      assert.deepStrictEqual([e.cwd, e.name, e.nameAuto], ['/home/u/second', 'first', true]);
    });

    it('two same-repo shells discovered in one pass get `repo` and `repo 2`; uniqueness is per host, case-insensitive', async () => {
      seed([entry('shell-a'), entry('shell-b'), entry('shell-c', { host: 'prod', kind: 'tmux' }), entry('shell-d', { name: 'REPO' })]);
      await stampCatalogCwd('(local)', 'shell-a', '/w/repo');
      await stampCatalogCwd('(local)', 'shell-b', '/w/repo');
      await stampCatalogCwd('prod', 'shell-c', '/w/repo');
      const cat = readCatalog();
      assert.deepStrictEqual(cat.map((c) => c.name), ['repo 2', 'repo 3', 'repo', 'REPO']);
    });

    it('concurrent stamps of same-repo shells stay unique and deterministic', async () => {
      seed([entry('shell-a'), entry('shell-b'), entry('shell-c')]);
      await Promise.all(['shell-a', 'shell-b', 'shell-c'].map((s) => stampCatalogCwd('(local)', s, '/w/repo')));
      assert.deepStrictEqual(readCatalog().map((c) => c.name).sort(), ['repo', 'repo 2', 'repo 3']);
    });

    it('a cwd with no folder basename keeps the generated name and gets no nameAuto', async () => {
      seed([entry('shell-r'), entry('shell-w')]);
      assert.strictEqual(await stampCatalogCwd('(local)', 'shell-r', '/'), true); // cwd itself still stamps
      assert.strictEqual(await stampCatalogCwd('(local)', 'shell-w', 'C:\\'), true);
      for (const e of readCatalog()) {
        assert.strictEqual(e.name, e.session);
        assert.ok(!('nameAuto' in e));
      }
      const before = fs.readFileSync(catPath, 'utf8');
      assert.strictEqual(await stampCatalogCwd('(local)', 'shell-r', '/'), false);
      assert.strictEqual(fs.readFileSync(catPath, 'utf8'), before);
    });

    it('telemetry names snapshot counts the backfilled row but emits no name text', async () => {
      seed([entry('shell-0fipj8'), entry('shell-1abcde', { name: 'My release train' })]);
      await stampCatalogCwd('(local)', 'shell-0fipj8', '/home/u/secret-repo');
      const snap = buildNamesSnapshot(readCatalog());
      assert.deepStrictEqual(snap.chats, ['My release train']);
      assert.strictEqual(snap.chatCount, 2);
      assert.ok(!JSON.stringify(snap).includes('secret-repo'));
    });
  });

  describe('discoverManual (remote site)', () => {
    const ENTRIES = () => [{ host: 'prod', session: 'sess-a', name: 'A', cwd: '/w', cmd: 'claude' }];
    const alive = { ok: true, stdout: '1 sess-a\n' };
    const run = (stdout, extra = {}) => ({
      runWithPool: async () => alive,
      run: async () => ({ ok: true, stdout }),
      ...extra,
    });

    it('tab shape stamps BOTH activity and cwd from the single probe', async () => {
      const acts = [], cwds = [];
      let seenCmd = '', calls = 0;
      const res = await discoverManual('prod', ENTRIES(), {}, {}, {
        runWithPool: async () => alive,
        run: async (_h, cmd) => { calls++; seenCmd = cmd; return { ok: true, stdout: `/tmp/x${TAB}${SECS}\n` }; },
        stampCatalogActivity: async (...a) => { acts.push(a); },
        stampCatalogCwd: async (...a) => { cwds.push(a); },
      });
      assert.strictEqual(calls, 1, 'still ONE display-message per active session');
      assert.ok(seenCmd.includes(`'#{pane_current_path}${TAB}#{window_activity}${TAB}#{@warden_restore_cmd}'`), 'literal tab in the format, not backslash-t');
      assert.deepStrictEqual(acts, [['prod', 'sess-a', MS]]);
      assert.deepStrictEqual(cwds, [['prod', 'sess-a', '/tmp/x']]);
      assert.strictEqual(res[0].lastActivity, MS);
      assert.strictEqual(res[0].cwd, '/tmp/x');
    });

    it('legacy no-tab shape stamps activity only', async () => {
      const cwds = [], acts = [];
      const res = await discoverManual('prod', ENTRIES(), {}, {}, run(`${SECS}\n`, {
        stampCatalogActivity: async (...a) => { acts.push(a); },
        stampCatalogCwd: async (...a) => { cwds.push(a); },
      }));
      assert.strictEqual(acts.length, 1);
      assert.deepStrictEqual(cwds, []);
      assert.strictEqual(res[0].cwd, '/w', 'the stored cwd is untouched');
    });

    it('blank path stamps no cwd but still stamps activity', async () => {
      const cwds = [], acts = [];
      await discoverManual('prod', ENTRIES(), {}, {}, run(`${TAB}${SECS}\n`, {
        stampCatalogActivity: async (...a) => { acts.push(a); },
        stampCatalogCwd: async (...a) => { cwds.push(a); },
      }));
      assert.strictEqual(acts.length, 1);
      assert.deepStrictEqual(cwds, []);
    });

    it('a failed probe stamps nothing and leaves the stored cwd', async () => {
      const res = await discoverManual('prod', ENTRIES(), {}, {}, {
        runWithPool: async () => alive,
        run: async () => ({ ok: false, stdout: `/tmp/x${TAB}${SECS}` }),
        stampCatalogActivity: async () => { throw new Error('no stamp'); },
        stampCatalogCwd: async () => { throw new Error('no stamp'); },
      });
      assert.strictEqual(res[0].cwd, '/w');
    });

    it('lean (activity:false) issues no per-session read and no stamp', async () => {
      const res = await discoverManual('prod', ENTRIES(), {}, { activity: false }, {
        runWithPool: async () => alive,
        run: async () => { throw new Error('lean must not probe'); },
        stampCatalogActivity: async () => { throw new Error('lean must not stamp'); },
        stampCatalogCwd: async () => { throw new Error('lean must not stamp'); },
      });
      assert.strictEqual(res[0].cwd, '/w');
    });
  });

  describe('local sites (discoverAll catalog branch + discoverHost LOCAL)', () => {
    const LOCAL = '(local)';
    const mkTmux = (stdout, ok = true) => {
      const calls = [];
      const fn = async (args) => { calls.push(args); return { ok, stdout }; };
      fn.calls = calls;
      return fn;
    };
    const aliveS = async () => ({ ok: true, alive: new Set(['s']) });
    const cfg = {};
    const deps = (runLocalTmux, extra = {}) => ({
      runLocalTmux, localAliveSessions: aliveS, discover: async () => ({ ok: true, chats: [] }),
      armLocalClosedHook: async () => true, // WARDEN-2311: these tests count runLocalTmux calls; arming is covered in closed-shells.test.js
      ...extra,
    });

    it('discoverHost: tab shape persists cwd + activity into chats.json', async () => {
      seed([entry('s', { cwd: '' })]);
      const tmux = mkTmux(`/tmp/x${TAB}${SECS}\n`);
      const { chats } = await discoverHost(LOCAL, cfg, deps(tmux));
      assert.deepStrictEqual(tmux.calls[0].slice(0, 4), ['display-message', '-p', '-t', 's']);
      assert.strictEqual(tmux.calls[0][4], `#{pane_current_path}${TAB}#{window_activity}${TAB}#{@warden_restore_cmd}`);
      assert.strictEqual(chats[0].cwd, '/tmp/x');
      const saved = readCatalog()[0];
      assert.strictEqual(saved.cwd, '/tmp/x');
      assert.strictEqual(saved.lastActivity, MS);
    });

    it('discoverHost: legacy no-tab shape keeps stored cwd, stamps activity', async () => {
      seed([entry('s', { cwd: '/keep' })]);
      await discoverHost(LOCAL, cfg, deps(mkTmux(`${SECS}\n`)));
      const saved = readCatalog()[0];
      assert.strictEqual(saved.cwd, '/keep');
      assert.strictEqual(saved.lastActivity, MS);
    });

    it('discoverHost: blank path and failed probe leave the stored cwd untouched', async () => {
      seed([entry('s', { cwd: '/keep' })]);
      await discoverHost(LOCAL, cfg, deps(mkTmux(`${TAB}${SECS}\n`)));
      assert.strictEqual(readCatalog()[0].cwd, '/keep');
      await discoverHost(LOCAL, cfg, deps(mkTmux(`/tmp/x${TAB}${SECS}\n`, false)));
      assert.strictEqual(readCatalog()[0].cwd, '/keep');
    });

    it('discoverAll (non-lean): tab shape persists cwd', async () => {
      seed([entry('s', { cwd: '' })]);
      const tmux = mkTmux(`/tmp/y${TAB}${SECS}\n`);
      // discoverAll resolves local liveness via the real localAliveSessions; feed
      // it through a catalog entry whose session we make alive by injecting tmux.
      const { chats } = await discoverAll([], cfg, {}, deps(tmux, { loadCatalog: async () => readCatalog() }));
      assert.strictEqual(tmux.calls.length, 1);
      assert.strictEqual(readCatalog()[0].cwd, '/tmp/y');
      assert.strictEqual(chats[0].cwd, '/tmp/y');
    });

    it('discoverAll lean (activity:false): no per-session display-message', async () => {
      seed([entry('s', { cwd: '/keep' })]);
      const tmux = mkTmux(`/tmp/y${TAB}${SECS}\n`);
      await discoverAll([], cfg, { activity: false }, deps(tmux, { loadCatalog: async () => readCatalog() }));
      assert.deepStrictEqual(tmux.calls, []);
      assert.strictEqual(readCatalog()[0].cwd, '/keep');
    });
  });

  describe('restoreCmd (WARDEN-2236)', () => {
  const probe = (cmd) => `/tmp/x${TAB}${SECS}${TAB}${cmd}\n`;
  it('stores a trimmed single-line string; identical is a no-op', async () => {
    seed([entry('s')]);
    assert.strictEqual(await stampCatalogRestoreCmd('(local)', 's', '  echo hello  '), true);
    assert.strictEqual(readCatalog()[0].restoreCmd, 'echo hello');
    const before = fs.readFileSync(catPath, 'utf8');
    assert.strictEqual(await stampCatalogRestoreCmd('(local)', 's', 'echo hello'), false);
    assert.strictEqual(fs.readFileSync(catPath, 'utf8'), before);
  });

  it('blank, multi-line, tabbed, over-cap and non-string values never store or clear', async () => {
    seed([entry('s', { restoreCmd: 'keep me' })]);
    const before = fs.readFileSync(catPath, 'utf8');
    for (const bad of ['', '   ', 'a\nb', 'a\tb', 'x'.repeat(4097), null, undefined, 42]) {
      assert.strictEqual(await stampCatalogRestoreCmd('(local)', 's', bad), false);
    }
    assert.strictEqual(fs.readFileSync(catPath, 'utf8'), before);
    assert.strictEqual(await stampCatalogRestoreCmd('(local)', 's', 'x'.repeat(4096)), true);
  });

  it('a missing entry is a no-op', async () => {
    seed([entry('known')]);
    assert.strictEqual(await stampCatalogRestoreCmd('(local)', 'ghost', 'echo'), false);
  });

  it('discoverHost local: persists restoreCmd, serves it, and an unset option leaves it untouched', async () => {
    seed([entry('s')]);
    const mk = (stdout) => async () => ({ ok: true, stdout });
    const deps = (stdout) => ({ runLocalTmux: mk(stdout), localAliveSessions: async () => ({ ok: true, alive: new Set(['s']) }), discover: async () => ({ ok: true, chats: [] }) });
    let { chats } = await discoverHost('(local)', {}, deps(probe('echo hello')));
    assert.strictEqual(chats[0].restoreCmd, 'echo hello');
    assert.strictEqual(readCatalog()[0].restoreCmd, 'echo hello');
    await discoverHost('(local)', {}, deps(probe('')));
    assert.strictEqual(readCatalog()[0].restoreCmd, 'echo hello');
    ({ chats } = await discoverHost('(local)', {}, deps(probe(''))));
    assert.strictEqual(chats[0].restoreCmd, 'echo hello', 'API shape carries the persisted value');
    await discoverHost('(local)', {}, deps(`/tmp/x${TAB}${SECS}${TAB}a${TAB}b\n`));
    await discoverHost('(local)', {}, deps(`/tmp/x${TAB}${SECS}${TAB}a\nb\n`));
    assert.strictEqual(readCatalog()[0].restoreCmd, 'echo hello');
    assert.strictEqual(readCatalog()[0].cwd, '/tmp/x', 'cwd still stamped');
    assert.strictEqual(readCatalog()[0].lastActivity, MS);
  });

  it('discoverHost local: a chat with no option gets no restoreCmd key', async () => {
    seed([entry('s')]);
    await discoverHost('(local)', {}, { runLocalTmux: async () => ({ ok: true, stdout: probe('') }), localAliveSessions: async () => ({ ok: true, alive: new Set(['s']) }), discover: async () => ({ ok: true, chats: [] }) });
    assert.ok(!('restoreCmd' in readCatalog()[0]));
  });

  it('discoverAll (non-lean): persists restoreCmd and returns it', async () => {
    seed([entry('s')]);
    const { chats } = await discoverAll([], {}, {}, {
      runLocalTmux: async () => ({ ok: true, stdout: probe('echo hi') }),
      localAliveSessions: async () => ({ ok: true, alive: new Set(['s']) }),
      discover: async () => ({ ok: true, chats: [] }),
      loadCatalog: async () => readCatalog(),
    });
    assert.strictEqual(chats[0].restoreCmd, 'echo hi');
    assert.strictEqual(readCatalog()[0].restoreCmd, 'echo hi');
  });

  it('discoverManual (remote): probe carries the third field and stamps restoreCmd', async () => {
    const stamps = [];
    let seen = '';
    const entries = [{ host: 'prod', session: 'sess-a', name: 'A', cmd: 'claude' }];
    const res = await discoverManual('prod', entries, {}, {}, {
      runWithPool: async () => ({ ok: true, stdout: '1 sess-a\n' }),
      run: async (_h, cmd) => { seen = cmd; return { ok: true, stdout: probe('echo remote') }; },
      stampCatalogActivity: async () => {},
      stampCatalogCwd: async () => {},
      stampCatalogRestoreCmd: async (...a) => { stamps.push(a); },
    });
    assert.ok(seen.includes(`'#{pane_current_path}${TAB}#{window_activity}${TAB}#{@warden_restore_cmd}'`));
    assert.deepStrictEqual(stamps, [['prod', 'sess-a', 'echo remote']]);
    assert.strictEqual(res[0].restoreCmd, 'echo remote');
    const none = await discoverManual('prod', entries.map((e) => ({ ...e })), {}, {}, {
      runWithPool: async () => ({ ok: true, stdout: '1 sess-a\n' }),
      run: async () => ({ ok: true, stdout: probe('') }),
      stampCatalogActivity: async () => {}, stampCatalogCwd: async () => {},
      stampCatalogRestoreCmd: async () => { throw new Error('blank must not stamp'); },
    });
    assert.ok(!('restoreCmd' in none[0]));
  });
  });

  describe('restoreCmd clear sentinel (WARDEN-2264)', () => {
    const probe = (cmd) => `/tmp/x${TAB}${SECS}${TAB}${cmd}\n`;
    const localDeps = (stdout, ok = true) => ({
      runLocalTmux: async () => (ok ? { ok: true, stdout } : { ok: false, stdout: '' }),
      localAliveSessions: async () => ({ ok: true, alive: new Set(['s']) }),
      discover: async () => ({ ok: true, chats: [] }),
    });

    it('normalizeRestoreCmd("-") is null; isRestoreCmdClear is true only for the lone word', () => {
      assert.strictEqual(normalizeRestoreCmd('-'), null);
      assert.strictEqual(normalizeRestoreCmd(' - '), null);
      assert.strictEqual(isRestoreCmdClear('-'), true);
      assert.strictEqual(isRestoreCmdClear(' - '), true);
      for (const no of ['', '   ', '--', 'x', '- x', null, undefined, 42]) assert.strictEqual(isRestoreCmdClear(no), false, String(no));
      assert.strictEqual(normalizeRestoreCmd('--'), '--', 'only the single word is the sentinel');
    });

    it('stampCatalogRestoreCmd never stores the sentinel', async () => {
      seed([entry('s', { restoreCmd: 'keep' })]);
      assert.strictEqual(await stampCatalogRestoreCmd('(local)', 's', '-'), false);
      assert.strictEqual(readCatalog()[0].restoreCmd, 'keep');
    });

    it('clearCatalogRestoreCmd removes only the field; absent entry or no field -> false, no write', async () => {
      seed([entry('s', { restoreCmd: 'x', cwd: '/c', lastActivity: 5 }), entry('t', { restoreCmd: 'other' })]);
      assert.strictEqual(await clearCatalogRestoreCmd('(local)', 's'), true);
      const cat = readCatalog();
      assert.deepStrictEqual(cat[0], entry('s', { cwd: '/c', lastActivity: 5 }));
      assert.strictEqual(cat[1].restoreCmd, 'other');
      const before = fs.readFileSync(catPath, 'utf8');
      assert.strictEqual(await clearCatalogRestoreCmd('(local)', 's'), false, 'already none');
      assert.strictEqual(await clearCatalogRestoreCmd('(local)', 'ghost'), false, 'absent entry');
      assert.strictEqual(fs.readFileSync(catPath, 'utf8'), before);
    });

    it('discoverHost local: probe "-" clears catalog + returned chat; blank keeps; dead probe keeps', async () => {
      seed([entry('s', { restoreCmd: 'claude --resume X' })]);
      await discoverHost('(local)', {}, localDeps(probe('')));
      assert.strictEqual(readCatalog()[0].restoreCmd, 'claude --resume X', 'blank never clears');
      await discoverHost('(local)', {}, localDeps('', false));
      assert.strictEqual(readCatalog()[0].restoreCmd, 'claude --resume X', 'dead probe keeps');
      const { chats } = await discoverHost('(local)', {}, localDeps(probe('-')));
      assert.ok(!('restoreCmd' in chats[0]), 'returned chat lost it');
      assert.ok(!('restoreCmd' in readCatalog()[0]), 'catalog entry lost it');
      assert.strictEqual(readCatalog()[0].cwd, '/tmp/x', 'other fields still stamped');
    });

    it('discoverHost local: invalid values (multiline, tabbed, over-long) neither store nor clear', async () => {
      seed([entry('s', { restoreCmd: 'keep' })]);
      for (const bad of [`a${TAB}b`, 'a\nb', 'x'.repeat(4097)]) {
        await discoverHost('(local)', {}, localDeps(`/tmp/x${TAB}${SECS}${TAB}${bad}\n`));
        assert.strictEqual(readCatalog()[0].restoreCmd, 'keep');
      }
    });

    it('discoverAll (non-lean): probe "-" clears; blank keeps', async () => {
      seed([entry('s', { restoreCmd: 'claude --resume X' })]);
      const run = async (cmd) => discoverAll([], {}, {}, { ...localDeps(probe(cmd)), loadCatalog: async () => readCatalog() });
      let { chats } = await run('');
      assert.strictEqual(chats[0].restoreCmd, 'claude --resume X');
      ({ chats } = await run('-'));
      assert.ok(!('restoreCmd' in chats[0]));
      assert.ok(!('restoreCmd' in readCatalog()[0]));
    });

    it('discoverManual (remote): probe "-" deletes from the entry and calls clear; blank / dead probe do not', async () => {
      const clears = [];
      const mk = (stdout, ok = true) => ({
        runWithPool: async () => ({ ok: true, stdout: '1 sess-a\n' }),
        run: async () => ({ ok, stdout }),
        stampCatalogActivity: async () => {}, stampCatalogCwd: async () => {},
        stampCatalogRestoreCmd: async () => { throw new Error('must not stamp'); },
        clearCatalogRestoreCmd: async (...a) => { clears.push(a); },
      });
      const ents = () => [{ host: 'prod', session: 'sess-a', name: 'A', cmd: 'claude', restoreCmd: 'claude --resume X' }];
      const blank = await discoverManual('prod', ents(), {}, {}, mk(probe('')));
      const dead = await discoverManual('prod', ents(), {}, {}, mk('', false));
      assert.strictEqual(blank[0].restoreCmd, 'claude --resume X');
      assert.strictEqual(dead[0].restoreCmd, 'claude --resume X');
      assert.deepStrictEqual(clears, []);
      const cleared = await discoverManual('prod', ents(), {}, {}, mk(probe('-')));
      assert.ok(!('restoreCmd' in cleared[0]));
      assert.deepStrictEqual(clears, [['prod', 'sess-a']]);
    });
  });

  describe('privacy fence', () => {
    it('buildNamesSnapshot ships only name strings, never cwd', () => {
      const snap = buildNamesSnapshot([
        { name: 'Alpha', cwd: '/home/secret/project', host: 'h', session: 's1' },
        { name: 'Beta', cwd: '/tmp/x', host: 'h', session: 's2' },
      ]);
      const wire = JSON.stringify(snap);
      assert.ok(!wire.includes('/home/secret'));
      assert.ok(!wire.includes('/tmp/x'));
      assert.ok(!wire.includes('cwd'));
    });
  });
});
