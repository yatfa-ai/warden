import express from 'express';
import { isFeatureOn } from './experimental.js';

// The yatfa connection routes (WARDEN-2256): the /api/yatfa endpoints that
// drive the connection manager (src/yatfaConnection.js). Each is a thin call to
// the manager returning its plain-words JSON.
//
//   GET  /api/yatfa/status       -> manager.status()
//   POST /api/yatfa/connect      {address} -> manager.begin(address)
//   POST /api/yatfa/cancel       -> manager.cancel()
//   POST /api/yatfa/check        -> manager.check()
//   GET  /api/yatfa/agents       -> manager.agents()   (WARDEN-2262)
//   GET  /api/yatfa/agents/stream -> SSE push of manager.follow()   (WARDEN-2270)
//   POST /api/yatfa/disconnect   -> manager.disconnect()
//
// GATE: every route answers a uniform 404 `{ error: 'feature_off' }` while the
// `yatfaAgents` experimental switch is off, and the manager is not touched. The
// switch is read PER REQUEST (cfg is mutated in place by PUT /api/config).
//
// NEVER-LEAK: no route returns the token or the device secret. The manager's
// `credential()` is deliberately not exposed; only what its other methods
// return (plain messages, no credential) reaches the wire.

// begin() error code -> HTTP status. Anything not listed is a transport /
// upstream failure.
const BEGIN_STATUS = {
  invalid_address: 400,
  already_connected: 409,
  superseded: 409,
  too_many_requests: 429,
};

export const STREAM_HEARTBEAT_MS = 15_000;

export function createYatfaRouter({ cfg, manager, heartbeatMs = STREAM_HEARTBEAT_MS }) {
  const router = express.Router();

  router.use('/api/yatfa', (_req, res, next) => {
    if (!isFeatureOn(cfg, 'yatfaAgents')) return res.status(404).json({ error: 'feature_off' });
    return next();
  });

  // Run a manager call; an unexpected throw becomes a fixed 500 so no error
  // text (which could in principle mention a credential) reaches the wire.
  const handle = (fn) => async (req, res) => {
    try {
      await fn(req, res);
    } catch {
      if (!res.headersSent) res.status(500).json({ error: 'internal_error', message: 'Something went wrong talking to yatfa.' });
    }
  };

  router.get('/api/yatfa/status', handle(async (_req, res) => {
    res.json(await manager.status());
  }));

  router.post('/api/yatfa/connect', handle(async (req, res) => {
    const address = req.body?.address;
    if (typeof address !== 'string') {
      return res.status(400).json({ ok: false, error: 'invalid_address', message: 'Enter the address of your yatfa.' });
    }
    const r = await manager.begin(address);
    if (r.ok) return res.json(r);
    return res.status(BEGIN_STATUS[r.error] ?? 502).json(r);
  }));

  router.post('/api/yatfa/cancel', handle(async (_req, res) => {
    res.json(await manager.cancel());
  }));

  router.post('/api/yatfa/check', handle(async (_req, res) => {
    res.json(await manager.check());
  }));

  router.get('/api/yatfa/agents', handle(async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await manager.agents());
  }));

  // SSE: one `event:`/`data:` JSON frame per manager event (`agents`, `state`,
  // a terminal `ended`), a `:` comment heartbeat between them. The browser never
  // sees the credential — the manager keeps it; only its events arrive here.
  router.get('/api/yatfa/agents/stream', handle(async (req, res) => {
    res.status(200);
    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    res.write(':\n\n');

    let closed = false;
    let unsubscribe = null;
    const heartbeat = setInterval(() => { if (!closed) res.write(':\n\n'); }, heartbeatMs);
    heartbeat.unref?.();
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      if (unsubscribe) unsubscribe();
    };
    res.on('close', cleanup);

    const sub = manager.follow((event) => {
      if (closed) return;
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      if (event.type === 'ended') {
        cleanup();
        res.end();
      }
    });
    if (closed) sub(); else unsubscribe = sub;
  }));

  router.post('/api/yatfa/disconnect', handle(async (_req, res) => {
    res.json(await manager.disconnect());
  }));

  return router;
}
