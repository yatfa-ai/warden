// The test runner's limits (WARDEN-2299): a test whose awaited condition never
// happens must FAIL FAST, naming the test, instead of leaving the shell silent.
// These run the real `scripts/test.mjs` on throwaway test files with tiny limits.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const RUNNER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'test.mjs');

describe('scripts/test.mjs limits', () => {
  let dir;
  before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-runner-')); });
  after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const write = (name, body) => {
    const f = path.join(dir, name);
    fs.writeFileSync(f, body);
    return f;
  };
  const run = (file, env, extraArgs = []) => new Promise((resolve) => {
    const started = Date.now();
    // NODE_TEST_CONTEXT marks THIS process as a test child; inherited, it would make the
    // nested `node --test` refuse to run files ("called recursively").
    const { NODE_TEST_CONTEXT, ...base } = process.env;
    const child = spawn(process.execPath, [RUNNER, ...extraArgs, file], { env: { ...base, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const guard = setTimeout(() => child.kill('SIGKILL'), 20000); // the harness's own bound
    child.on('close', (code) => { clearTimeout(guard); resolve({ code, out, ms: Date.now() - started }); });
  });

  it('a test awaiting something that never happens fails within the limit, naming the test (a live handle does not hide it)', async () => {
    const f = write('hang.test.js', `
      import { it } from 'node:test';
      const keepAlive = setInterval(() => {}, 1000); // a live handle: the loop never "drains"
      it('waits for a gate nobody releases', async () => { await new Promise(() => {}); });
      it('still runs and passes', () => {});
      setTimeout(() => clearInterval(keepAlive), 1500).unref();
    `);
    const r = await run(f, { WARDEN_TEST_TIMEOUT_MS: '400', WARDEN_TEST_RUN_TIMEOUT_MS: '15000' }, ['--test-reporter=spec']);
    assert.notStrictEqual(r.code, 0, r.out);
    assert.match(r.out, /waits for a gate nobody releases/);
    assert.match(r.out, /test timed out after 400ms/);
    assert.match(r.out, /still runs and passes/);
    assert.ok(r.ms < 15000, `failed fast, not by the harness bound (${r.ms}ms)`);
  });

  it('an explicit { timeout } on the test wins over the default; hooks and subtests are bounded too', async () => {
    const f = write('own-bound.test.js', `
      import { describe, it, before } from 'node:test';
      const keepAlive = setInterval(() => {}, 1000);
      describe('suite', () => {
        before(async () => { await new Promise(() => {}); });
        it('never runs because its hook hung', () => {});
      });
      it('has its own bound', { timeout: 250 }, async () => { await new Promise(() => {}); });
      it('hangs in a subtest', async (t) => { await t.test('inner hang', async () => { await new Promise(() => {}); }); });
      setTimeout(() => clearInterval(keepAlive), 1500).unref();
    `);
    const r = await run(f, { WARDEN_TEST_TIMEOUT_MS: '600', WARDEN_TEST_RUN_TIMEOUT_MS: '15000' }, ['--test-reporter=spec']);
    assert.notStrictEqual(r.code, 0, r.out);
    assert.match(r.out, /has its own bound/);
    assert.match(r.out, /test timed out after 250ms/, 'the explicit bound is the one reported');
    assert.match(r.out, /test timed out after 600ms/, 'hook / body / subtest use the default');
    assert.match(r.out, /inner hang/);
  });

  // Which limit stops a blocked event loop depends on the Node line: on Node 20 the per-file limit
  // (`--test-timeout`) is enforced from the parent and fires; on Node 24 it is a timer inside the
  // blocked file's own process and cannot, so the whole-run limit kills the group (exit 124). The
  // guarantee either way: the run ENDS, red, naming the limit — never a silent hang.
  it('a test that blocks its own event loop cannot hang the run: a limit ends it, red and named', async () => {
    const f = write('block.test.js', `
      import { it } from 'node:test';
      it('blocks the event loop (no timer can fire)', () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000); });
    `);
    const r = await run(f, { WARDEN_TEST_TIMEOUT_MS: '400', WARDEN_TEST_FILE_TIMEOUT_MS: '1500', WARDEN_TEST_RUN_TIMEOUT_MS: '6000' });
    assert.notStrictEqual(r.code, 0, r.out);
    assert.match(r.out, /timed out after 1500ms|the run exceeded 6s and was killed/);
    assert.ok(r.ms < 12000, `ended by a limit, not left to hang (${r.ms}ms)`);
  });

  it('the whole-run limit kills the process group and exits 124 with a message', async () => {
    const f = write('whole-run.test.js', `
      import { it } from 'node:test';
      it('blocks with every inner limit disabled', () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000); });
    `);
    const r = await run(f, { WARDEN_TEST_TIMEOUT_MS: '0', WARDEN_TEST_FILE_TIMEOUT_MS: '0', WARDEN_TEST_RUN_TIMEOUT_MS: '1500' });
    assert.strictEqual(r.code, 124, r.out);
    assert.match(r.out, /the run exceeded 2s and was killed/);
    assert.ok(r.ms < 15000, `killed at the run limit (${r.ms}ms)`);
  });
});

describe('every test file gets the per-test limit', () => {
  it("imports node:test by NAME — the default export is the unwrapped function, so `import test from 'node:test'` would skip the limit", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const offenders = [];
    for (const dir of ['src', 'web']) {
      for (const f of fs.readdirSync(path.join(root, dir))) {
        if (!/\.test\.(js|mjs|cjs)$/.test(f)) continue;
        const text = fs.readFileSync(path.join(root, dir, f), 'utf8');
        if (/^\s*import\s+[A-Za-z_$][\w$]*\s*(,\s*\{[^}]*\}\s*)?from\s+['"]node:test['"]/m.test(text)) offenders.push(`${dir}/${f}`);
      }
    }
    assert.deepStrictEqual(offenders, [], `use \`import { test } from 'node:test'\` in: ${offenders.join(', ')}`);
  });
});
