import { describe, it } from 'node:test';
import assert from 'node:assert';
import { advanceUntilSettled } from './testClock.js';

describe('testClock.advanceUntilSettled (WARDEN-2299)', () => {
  it('crosses a long timeout armed AFTER some async setup, without waiting it out', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const started = Date.now();
    const op = (async () => {
      await new Promise((r) => setImmediate(r)); // async setup before the timer is armed
      await new Promise((_, reject) => setTimeout(() => reject(new Error('op timed out')), 60_000));
    })();
    await assert.rejects(advanceUntilSettled(t.mock.timers, op, { what: 'the op' }), /op timed out/);
    assert.ok(Date.now() - started < 5000, 'the 60s timeout was crossed on the mocked clock');
  });

  it('resolves with the operation value when it settles', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const op = new Promise((resolve) => setTimeout(() => resolve('done'), 1000));
    assert.strictEqual(await advanceUntilSettled(t.mock.timers, op), 'done');
  });

  it('an operation that never settles fails naming it, instead of hanging', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    await assert.rejects(
      advanceUntilSettled(t.mock.timers, new Promise(() => {}), { what: 'the stuck op', maxTurns: 5 }),
      /the stuck op did not settle after advancing the mocked clock 5 times/,
    );
  });
});
