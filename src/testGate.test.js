import { describe, it } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { deferred, within, wsBarrier, wsClose } from './testGate.js';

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

describe('testGate.wsBarrier / wsClose (WARDEN-2299)', () => {
  const start = async (onConn) => {
    const server = http.createServer();
    const wss = new WebSocketServer({ server });
    wss.on('connection', onConn);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
    await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
    const stop = () => { wss.clients.forEach((c) => c.terminate()); return new Promise((r) => server.close(r)); };
    return { ws, stop };
  };

  it('wsBarrier resolves only after the server has handled every earlier frame', async () => {
    let seen = 0;
    const { ws, stop } = await start((s) => s.on('message', () => { seen++; }));
    try {
      ws.send('a'); ws.send('b'); ws.send('c');
      await wsBarrier(ws);
      assert.strictEqual(seen, 3);
    } finally { ws.terminate(); await stop(); }
  });

  it('wsClose resolves after the server saw the close', async () => {
    let serverClosed = false;
    const { ws, stop } = await start((s) => s.on('close', () => { serverClosed = true; }));
    try {
      await wsClose(ws);
      assert.strictEqual(ws.readyState, WebSocket.CLOSED);
      await new Promise((r) => setImmediate(r));
      assert.strictEqual(serverClosed, true);
    } finally { await stop(); }
  });

  it('wsBarrier against a socket that never answers fails within the bound, naming what it awaited', async () => {
    const { ws, stop } = await start(() => {});
    try {
      const orig = ws.once.bind(ws);
      ws.once = (ev, fn) => (ev === 'pong' ? ws : orig(ev, fn)); // the pong never reaches the barrier
      await assert.rejects(wsBarrier(ws, 'the ack', 50), /timed out \(50ms\) waiting for the ack/);
    } finally { ws.terminate(); await stop(); }
  });
});
