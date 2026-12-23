// Scenario runner. A scenario is a recorded walk: a file in scripts/ui/scenarios/ exporting
//   export default { name, description, fixture, async run(ctx) {…} }
// ctx = { app, lab, machines, step, shot, expect, flush }. A scenario FAILS when an expectation fails,
// when the page throws an uncaught exception, or when the app cannot start. Screenshots of every
// `shot()` (and of the failure itself) are left in artifacts/<scenario>/.
import fs from 'node:fs';
import path from 'node:path';
import { REPO, ensureBuilt } from './tools.mjs';
import { openWorld } from './session.mjs';

export const SCENARIO_DIR = path.join(REPO, 'scripts', 'ui', 'scenarios');

export function scenarioNames() {
  return fs.readdirSync(SCENARIO_DIR).filter((f) => f.endsWith('.mjs')).map((f) => f.replace(/\.mjs$/, '')).sort();
}

class ExpectationError extends Error {}

function makeExpect(app) {
  const fail = (m) => { throw new ExpectationError(m); };
  const body = async () => (await app.text()) || '';
  return {
    async text(s, msg) { const t = await body(); if (!t.includes(s)) fail(`${msg || 'expected the screen to show'} ${JSON.stringify(s)}\n--- visible text ---\n${t.slice(0, 1500)}`); },
    async noText(s, msg) { const t = await body(); if (t.includes(s)) fail(`${msg || 'expected the screen NOT to show'} ${JSON.stringify(s)}\n--- visible text ---\n${t.slice(0, 1500)}`); },
    async exists(target, msg) { if (!(await app.exists(target))) fail(`${msg || 'expected an element'} for ${JSON.stringify(target)} — none visible`); },
    async absent(target, msg) { if (await app.exists(target)) fail(`${msg || 'expected NO element'} for ${JSON.stringify(target)}, but one is visible`); },
    async count(target, n, msg) { const c = await app.count(target); if (c !== n) fail(`${msg || 'expected count'} ${JSON.stringify(target)} = ${n}, got ${c}`); },
    equal(a, b, msg) { if (a !== b) fail(`${msg || 'expected equal'}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`); },
    ok(v, msg) { if (!v) fail(msg || 'expected a truthy value'); },
    async terminalIncludes(s, msg) { const ts = await app.terminals(); if (!ts.some((t) => t.includes(s))) fail(`${msg || 'expected an open terminal to contain'} ${JSON.stringify(s)}; terminals: ${JSON.stringify(ts)}`); },
  };
}

/** Poll an async predicate until truthy (UI updates ride polls); throws an ExpectationError on timeout. */
export async function eventually(fn, { timeout = 15000, interval = 250, what = 'condition' } = {}) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeout) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e.message; }
    await new Promise((r) => setTimeout(r, interval));
  }
  throw new ExpectationError(`timed out after ${timeout}ms waiting for ${what}${typeof last === 'string' ? ` (${last})` : ''}`);
}

export async function runScenario(name, { log = console.log, keep = false, outRoot } = {}) {
  const mod = (await import(path.join(SCENARIO_DIR, `${name}.mjs`))).default;
  const out = path.join(outRoot || path.join(REPO, 'artifacts'), name);
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  ensureBuilt({ log });
  const t0 = Date.now();
  let world; let failure = null; const steps = [];
  try {
    world = await openWorld({ fixture: mod.fixture || 'bare', log, outDir: out, start: mod.autoStart !== false });
    const { app, lab, machines } = world;
    const ctx = {
      app, lab, machines, expect: makeExpect(app), eventually, flush: world.flush, world,
      shot: (n) => app.screenshot(n),
      step: async (label, fn) => { steps.push(label); log(`  • ${label}`); return fn ? fn() : undefined; },
    };
    await mod.run(ctx);
    const ex = app.problems().exceptions;
    if (ex.length) throw new ExpectationError(`the page threw uncaught exceptions:\n${ex.map((x) => x.text).join('\n')}`);
  } catch (e) {
    failure = e;
    try { await world?.app.screenshot('FAILURE'); } catch { /* app gone */ }
    try { fs.writeFileSync(path.join(out, 'problems.json'), JSON.stringify(world?.app.problems(), null, 2)); } catch { /* none */ }
  } finally {
    await world?.close({ keep }).catch(() => {});
  }
  const result = { name, ok: !failure, ms: Date.now() - t0, out, steps, error: failure ? failure.message : null };
  fs.writeFileSync(path.join(out, 'result.json'), JSON.stringify(result, null, 2));
  return result;
}
