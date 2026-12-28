#!/usr/bin/env node
/**
 * warden test runner (WARDEN-2299) — what `npm test` runs.
 *
 *   npm test                              # whole suite (src/)
 *   npm test -- src/foo.test.js           # ONE file, same limits
 *   npm test -- src/foo.test.js src/bar.test.js
 *   npm test -- --test-name-pattern='my test' src/foo.test.js
 *   npm test -- --test-reporter=spec src  # any `node --test` flag passes through
 *
 * Use this, not a bare `node --test`: a bare run has NO limit, so a test that
 * waits for something that never happens leaves the shell silent until the
 * tool that launched it gives up (300s for agents) — and the agent restarts.
 * Three nested limits apply here, each a failure that says what it was:
 *
 *   1. PER TEST / HOOK  WARDEN_TEST_TIMEOUT_MS  (default 30000)
 *      scripts/test-timeouts.cjs gives every test and hook its own bound; the
 *      failure is "test timed out after Nms" on THE TEST'S OWN NAME. An explicit
 *      `{ timeout }` on a test overrides it.
 *   2. PER FILE         WARDEN_TEST_FILE_TIMEOUT_MS  (default 120000)
 *      node's own `--test-timeout` (a whole-file bound on Node 20): catches a
 *      file whose handles never drain after its tests settled. On Node 24 it is a
 *      timer inside the file's own process, so it cannot stop a BLOCKED loop —
 *      limit 3 does.
 *   3. WHOLE RUN        WARDEN_TEST_RUN_TIMEOUT_MS  (default 240000)
 *      the process group is killed and the run exits 124 with a message — the
 *      backstop for a test that blocks its event loop (a sync read on a FIFO),
 *      where no in-process timer can fire. Kept under 300s on purpose.
 *
 * Set any limit to 0 to disable it (never commit that).
 *
 * FILE CONCURRENCY is sized to the CPU quota the process really has (3 files per CPU, floor 2,
 * never above cores-1), not to the host's core count; WARDEN_TEST_CONCURRENCY or an explicit
 * `--test-concurrency=N` overrides it.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const num = (name, dflt) => {
  const v = process.env[name];
  if (v === undefined || v === '') return dflt;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
};

const perTest = num('WARDEN_TEST_TIMEOUT_MS', 30000);
const perFile = num('WARDEN_TEST_FILE_TIMEOUT_MS', 120000);
const wholeRun = num('WARDEN_TEST_RUN_TIMEOUT_MS', 240000);

// Flags that take their value as the NEXT argument (`--test-name-pattern foo`); the value
// must travel with the flag, not be read as a file path.
const VALUE_FLAGS = new Set(['--test-name-pattern', '--test-skip-pattern', '--test-reporter', '--test-reporter-destination',
  '--test-concurrency', '--test-timeout', '--require', '-r', '--import']);
const argv = process.argv.slice(2);
const flags = [];
const paths = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith('-')) {
    flags.push(a);
    if (VALUE_FLAGS.has(a) && i + 1 < argv.length) flags.push(argv[++i]);
  } else {
    paths.push(a);
  }
}

const nodeArgs = [];
// The preload also reaches every test-file child process: `node --test`
// forwards the parent's execArgv.
nodeArgs.push('--require', path.join(root, 'scripts', 'test-timeouts.cjs'));
nodeArgs.push('--test');
if (perFile > 0 && !flags.some((f) => f.startsWith('--test-timeout'))) nodeArgs.push(`--test-timeout=${perFile}`);
nodeArgs.push(...flags);
nodeArgs.push(...(paths.length ? paths : ['src']));

// CPUs this process may really use. `os.availableParallelism()` ignores a container CPU quota, so on a
// 2-CPU-quota sandbox that reports every host core and `node --test` starts ~15 files at once: the files
// fight for 2 CPUs, the CPU-bound ones inflate 3-5x (a 1.7s test took 23s), and time-based assertions
// flake. Total wall time is the same — it is CPU-bound — so size the file concurrency to the quota.
function cpuQuota() {
  const host = os.availableParallelism ? os.availableParallelism() : os.cpus().length;
  try {
    const [max, period] = fs.readFileSync('/sys/fs/cgroup/cpu.max', 'utf8').trim().split(/\s+/);
    if (max !== 'max' && Number(period) > 0) return Math.min(host, Math.max(1, Number(max) / Number(period)));
  } catch { /* not cgroup v2 */ }
  try {
    const quota = Number(fs.readFileSync('/sys/fs/cgroup/cpu/cpu.cfs_quota_us', 'utf8'));
    const period = Number(fs.readFileSync('/sys/fs/cgroup/cpu/cpu.cfs_period_us', 'utf8'));
    if (quota > 0 && period > 0) return Math.min(host, Math.max(1, quota / period));
  } catch { /* not cgroup v1 */ }
  return host;
}
if (!flags.some((f) => f.startsWith('--test-concurrency'))) {
  const host = os.availableParallelism ? os.availableParallelism() : os.cpus().length;
  const override = Number(process.env.WARDEN_TEST_CONCURRENCY);
  const auto = Math.max(2, Math.min(Math.max(1, host - 1), Math.ceil(cpuQuota() * 3)));
  nodeArgs.splice(nodeArgs.indexOf('--test') + 1, 0, `--test-concurrency=${Number.isInteger(override) && override > 0 ? override : auto}`);
}

const env = { ...process.env, WARDEN_TEST_TIMEOUT_MS: String(perTest) };
const child = spawn(process.execPath, nodeArgs, { cwd: root, stdio: 'inherit', env, detached: process.platform !== 'win32' });

let timedOut = false;
const killGroup = (sig) => {
  try {
    if (process.platform === 'win32') child.kill(sig);
    else process.kill(-child.pid, sig);
  } catch { /* already gone */ }
};

let timer = null;
if (wholeRun > 0) {
  timer = setTimeout(() => {
    timedOut = true;
    console.error(`\nwarden test: the run exceeded ${Math.round(wholeRun / 1000)}s and was killed (WARDEN_TEST_RUN_TIMEOUT_MS). `
      + 'A test is blocking its event loop or a limit above was disabled; re-run the suspect file alone with `npm test -- <file>`.');
    killGroup('SIGTERM');
    setTimeout(() => killGroup('SIGKILL'), 3000).unref();
  }, wholeRun);
  timer.unref();
}

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { killGroup(sig); });

child.on('exit', (code, signal) => {
  if (timer) clearTimeout(timer);
  if (timedOut) process.exit(124);
  if (signal) process.exit(1);
  process.exit(code ?? 1);
});
