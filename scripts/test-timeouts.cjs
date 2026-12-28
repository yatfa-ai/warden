// Per-test default timeout for node:test (WARDEN-2299). Preloaded with
// `--require` by scripts/test.mjs (what `npm test` runs).
//
// WHY: `node --test --test-timeout=N` bounds a WHOLE FILE on Node 20 — a hung
// test fails the file as "/path/x.test.js: test timed out", never naming the
// test, and a file that is merely long fails with it. This preload gives every
// test and hook its own bound instead, so a regression that leaves a test
// awaiting something that never arrives is a failure naming THAT test.
//
// HOW: the named exports of the builtin `node:test` are synced from its CJS
// object, so replacing `it`/`test`/`before`/... on `require('node:test')` and
// calling `syncBuiltinESMExports()` makes `import { it } from 'node:test'` in
// every test file get the wrapped version. Subtests (`t.test`) and per-test
// hooks (`t.before`...) are wrapped on the TestContext prototype the first
// time a test body runs.
//
// An explicit `{ timeout }` on a test/hook always wins. `describe`/`suite` get
// NO default: a suite's timeout would bound the sum of its children. The
// DEFAULT-IMPORT form (`import test from 'node:test'`) is the unwrapped
// function itself and cannot be replaced — use `import { test } from
// 'node:test'`.
//
// Tune with WARDEN_TEST_TIMEOUT_MS (default 30000). 0 / Infinity disables.
'use strict';

const nodeTest = require('node:test');
const { syncBuiltinESMExports } = require('node:module');

const raw = process.env.WARDEN_TEST_TIMEOUT_MS;
const parsed = raw === undefined || raw === '' ? 30000 : Number(raw);
const LIMIT = Number.isFinite(parsed) && parsed > 0 ? parsed : Infinity;

if (LIMIT !== Infinity && !nodeTest.__wardenTimeouts) {
  // (name?, options?, fn?) — returns the args with a default timeout filled in.
  // `fnFirst` is for hooks: (fn?, options?).
  const withTimeout = (args) => {
    const out = [...args];
    const optIdx = out.findIndex((a) => a !== null && typeof a === 'object' && !Array.isArray(a));
    if (optIdx === -1) {
      const fnIdx = out.findIndex((a) => typeof a === 'function');
      const opts = { timeout: LIMIT };
      if (fnIdx === -1) out.push(opts); // skipped/todo placeholder — harmless
      else out.splice(fnIdx, 0, opts);
      return out;
    }
    if (out[optIdx].timeout === undefined) out[optIdx] = { ...out[optIdx], timeout: LIMIT };
    return out;
  };
  const hookArgs = (args) => {
    const out = [...args];
    const optIdx = out.findIndex((a) => a !== null && typeof a === 'object');
    if (optIdx === -1) out.push({ timeout: LIMIT });
    else if (out[optIdx].timeout === undefined) out[optIdx] = { ...out[optIdx], timeout: LIMIT };
    return out;
  };

  let ctxPatched = false;
  const patchContext = (t) => {
    if (ctxPatched || !t) return;
    const proto = Object.getPrototypeOf(t);
    if (!proto || proto === Object.prototype) return;
    ctxPatched = true;
    const origSub = proto.test;
    if (typeof origSub === 'function') {
      proto.test = function (...args) { return origSub.apply(this, wrapBodies(withTimeout(args))); };
    }
    for (const hook of ['before', 'after', 'beforeEach', 'afterEach']) {
      const orig = proto[hook];
      if (typeof orig === 'function') proto[hook] = function (...args) { return orig.apply(this, hookArgs(args)); };
    }
  };
  // Wrap the test body so the first context seen gets its prototype patched.
  const wrapBodies = (args) => args.map((a) => {
    if (typeof a !== 'function') return a;
    const fn = function (t, done) {
      patchContext(t);
      return a.call(this, t, done);
    };
    // node:test decides callback-style vs promise-style from fn.length.
    Object.defineProperty(fn, 'length', { value: a.length });
    return fn;
  });

  const wrapTest = (orig) => {
    const wrapped = function (...args) { return orig.apply(this, wrapBodies(withTimeout(args))); };
    for (const k of Object.keys(orig)) wrapped[k] = orig[k]; // skip/only/todo
    // The modifiers take the same (name, options, fn) shape.
    for (const k of ['skip', 'todo', 'only']) {
      if (typeof orig[k] === 'function') wrapped[k] = function (...args) { return orig[k].apply(this, wrapBodies(withTimeout(args))); };
    }
    return wrapped;
  };

  const wrappedTest = wrapTest(nodeTest.test);
  const wrappedIt = wrapTest(nodeTest.it);
  const hooks = {};
  for (const hook of ['before', 'after', 'beforeEach', 'afterEach']) {
    const orig = nodeTest[hook];
    hooks[hook] = function (...args) { return orig.apply(this, hookArgs(args)); };
  }
  // describe's own callback body registers children; children are wrapped via
  // the wrapped `it`/`test` above, so describe itself needs no change.
  nodeTest.test = wrappedTest;
  nodeTest.it = wrappedIt;
  Object.assign(nodeTest, hooks);
  nodeTest.__wardenTimeouts = true;
  syncBuiltinESMExports();
}
