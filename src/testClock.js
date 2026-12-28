// Shared controlled-clock primitive for the test suite (WARDEN-2299).
//
// A test that exercises a TIMEOUT must not wait the production timeout. Where
// the code under test exposes no knob to shorten it, the test mocks
// `setTimeout` (`mock.timers.enable({ apis: ['setTimeout'] })`) and advances the
// mocked clock. The one fiddly part is WHEN to advance: the timer under test is
// only armed after the code has run through some async setup, and a tick that
// lands before the timer exists does nothing — leaving the test to hang.
// `advanceUntilSettled` removes the guess: it advances the mocked clock by
// `step` ms, yields a macrotask so the real I/O and microtasks the code needs can
// run, and repeats until `promise` settles. It is bounded (`maxTurns`), so a
// timeout that never arms is a failure naming `what`, not a hang.
//
// CONTRACT:
// - The caller owns `mock.timers.enable(...)` / `reset()` (use `t.mock.timers`
//   so reset is automatic). While the clock is mocked, `testWait.sleep` /
//   `pollUntil` (real setTimeout users) must not be awaited in the same test.
// - Resolves with `promise`'s settlement (value, or rejects with its error).
// - `step` should be >= the timeout being crossed; one turn then fires it.
//
// OUT OF SCOPE: the wall-clock primitives (`sleep`, `pollUntil` — testWait.js)
// and the deferred-gate primitive (testGate.js).

/**
 * Advance the mocked `setTimeout` clock until `promise` settles.
 * @param {{tick(ms:number):void}} timers  `t.mock.timers` / `mock.timers`
 * @param {Promise<any>} promise           the operation under test
 * @param {{step?:number, what?:string, maxTurns?:number}} [opts]
 */
export async function advanceUntilSettled(timers, promise, { step = 60_000, what = 'the operation', maxTurns = 500 } = {}) {
  let settled = false;
  const tracked = promise.then(
    (v) => { settled = true; return v; },
    (e) => { settled = true; throw e; },
  );
  tracked.catch(() => {}); // the caller awaits `tracked`'s result below; no unhandled rejection meanwhile
  for (let turn = 0; turn < maxTurns && !settled; turn++) {
    timers.tick(step);
    await new Promise((resolve) => setImmediate(resolve));
  }
  if (!settled) throw new Error(`${what} did not settle after advancing the mocked clock ${maxTurns} times by ${step}ms`);
  return tracked;
}
