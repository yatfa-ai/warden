import { describe, it } from 'node:test';
import assert from 'node:assert';
import { deferred, within } from './testGate.js';

describe('testGate.within (WARDEN-2299)', () => {
  it('resolves with the promise value when it settles in time', async () => {
    const g = deferred();
    setImmediate(() => g.resolve('v'));
    assert.strictEqual(await within(g.promise, 'the gate', 1000), 'v');
  });

  it("rejects with the promise's own error when it rejects in time", async () => {
    const g = deferred();
    setImmediate(() => g.reject(new Error('boom')));
    await assert.rejects(within(g.promise, 'the gate', 1000), /boom/);
  });

  it('a gate that is never released fails within the bound, naming what was awaited', async () => {
    const g = deferred(); // never resolved
    const started = Date.now();
    await assert.rejects(within(g.promise, 'the slow key to release', 50), /timed out \(50ms\) waiting for the slow key to release/);
    assert.ok(Date.now() - started < 2000, 'failed fast instead of hanging');
  });

  it('clears its timer on settlement: nothing fires after a timely resolve', async () => {
    const g = deferred();
    g.resolve(1);
    await within(g.promise, 'x', 30);
    await new Promise((r) => setTimeout(r, 80)); // an uncleared timer would reject unhandled here
  });
});
