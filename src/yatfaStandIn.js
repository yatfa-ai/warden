// A scripted stand-in Yatfa server (WARDEN-2240) — TEST-ONLY. Never imported by
// production code; it exists so every slice of the Yatfa-connection direction can
// be tested against a real HTTP peer on 127.0.0.1 instead of a fetch mock.
//
// It implements the four connection endpoints of the Warden connection contract
// v1 (knowledge article WARDEN-2237, sections 3 and 4) with SCRIPTABLE outcomes,
// plus a request LEDGER (method, path, Authorization header, parsed body) so a test
// can assert exactly which requests carried the credential. Later slices extend it:
// add a handler to `routes` for the agents endpoint, an Action Cable upgrade
// handler on `server.on('upgrade')`, and the pane page — the ledger and the
// scripting surface are shared.
//
//   const si = await startYatfaStandIn();
//   si.script({ poll: { pending: 2, then: 'approved' } });
//   ... run the client against si.origin ...
//   si.ledger            // [{ method, path, authorization, body }]
//   await si.stop();
//
// Outcomes (per endpoint, replaced wholesale by `script()`):
//   connect:    ok | invalid_request | too_many_requests | redirect | hang | server_error
//               (+ expiresIn, interval, userCode)
//   poll:       { pending: N, interval, then: approved | declined | expired |
//               already_claimed | access_ended | not_found | redirect | hang |
//               server_error, reason }   — N x 202 first, then `then` forever
//   session:    ok | invalid_token | disconnected | access_ended | redirect | hang |
//               server_error (+ reason)
//   disconnect: same set as session ('ok' answers 204)
//   agents:     ok | invalid_token | disconnected | access_ended | redirect | hang |
//               server_error (+ reason, version, projects). `ok` answers the
//               two-project fixture (one project with no agents) with an ETag of
//               the version, and 304 when If-None-Match carries that version.
//   pane:       GET /warden/agents/:id/session (contract 7.1/7.5), the Session pane
//               page: ok (a tiny HTML page) | invalid_token | disconnected |
//               access_ended | not_found | redirect | hang | server_error
//               (+ reason). `ok` may carry `messages: [...]` (and `delayMs`): the
//               page then posts each one to its own window the way the real pane
//               does (contract 8.1; `source`/`version` default to 'yatfa-pane'/1,
//               so `{ type: 'access_ended', reason: 'account_inactive' }` is
//               the "revoked under an open pane" row). A non-UUID :id is always 404. Its ledger entry
//               carries the Authorization header like every other request.
//   cable:      the Action Cable endpoint (contract 6.2), `GET /cable` upgraded to a
//               WebSocket with subprotocol actioncable-v1-json. outcome: ok |
//               unauthorized (accepts, then sends the `disconnect` unauthorized
//               frame) | handshake_401 | handshake_403 (refused before the upgrade) |
//               redirect (302 on the handshake) | server_error (503) | hang.
//               Options: version, projects (the `agents` frame body, default the
//               two-project fixture), pingMs (default 3000; 0 = never ping).
//               A bearer other than STAND_IN_TOKEN is always `unauthorized`.
//               After `welcome` the stand-in answers `subscribe` for
//               WardenAgentsChannel with `confirm_subscription` + an `agents`
//               frame, and a `snapshot` message with another `agents` frame.
//               Live controls: si.cablePush({version, projects}), si.cableAccessEnded(reason)
//               (access_ended message, then `disconnect` reconnect:false + close),
//               si.cableDrop() (kills every cable socket without a word).
//               si.cableRaw(text) sends a raw frame (malformed / unknown kinds).
//               si.cableLedger records each welcome / subscribe / snapshot.
// `redirect` answers 302 to `${redirectTo}${path}` (the "other origin"): point
// `si.redirectTo` at a second stand-in's origin.
//
// The session endpoints answer 401 unauthenticated when no Authorization header
// arrives, exactly as the contract says, whatever the script.

import http from 'node:http';
import { WebSocketServer } from 'ws';

export const STAND_IN_TOKEN = `wdn_${'a1b2c3d4'.repeat(8)}`;
export const STAND_IN_DEVICE_SECRET = 'f'.repeat(64);
export const STAND_IN_CONNECTION_ID = '5b2c1c4e-0d7e-4a39-9a55-3f0a7a2d9b10';
export const STAND_IN_AGENTS_VERSION = '3a9c0d1e2f4b5a67';

// Contract 6.1 fixture: two projects, the second with no listed agent.
export function standInAgentsFixture() {
  return [
    {
      id: '11111111-1111-4111-8111-111111111111',
      name: 'Acme',
      prefix: 'ACME',
      agents: [
        {
          id: 'aaaaaaaa-0000-4000-8000-000000000001',
          name: 'acme-worker-2',
          container_name: 'acme-worker-2',
          role: 'worker',
          project_id: '11111111-1111-4111-8111-111111111111',
          project_name: 'Acme',
          host: { id: 'bbbbbbbb-0000-4000-8000-000000000001', name: 'build-box' },
          running: true,
          liveness: 'alive',
          waiting_for_person: false,
        },
        {
          id: 'aaaaaaaa-0000-4000-8000-000000000002',
          name: 'acme-planner',
          container_name: 'acme-planner',
          role: 'planner',
          project_id: '11111111-1111-4111-8111-111111111111',
          project_name: 'Acme',
          host: null,
          running: false,
          liveness: 'unknown',
          waiting_for_person: true,
        },
      ],
    },
    { id: '22222222-2222-4222-8222-222222222222', name: 'Zed', prefix: 'ZED', agents: [] },
  ];
}

const REASON_MESSAGES = {
  account_inactive: 'This account is no longer active.',
  email_unconfirmed: 'The email address has not been confirmed.',
  two_step_required: 'Two-step sign-in is required.',
};

function defaultScript() {
  return {
    connect: { outcome: 'ok' },
    poll: { pending: 0, then: 'approved' },
    session: { outcome: 'ok' },
    disconnect: { outcome: 'ok' },
    agents: { outcome: 'ok' },
    cable: { outcome: 'ok' },
    pane: { outcome: 'ok' },
  };
}

export async function startYatfaStandIn() {
  const state = {
    ledger: [],
    script: defaultScript(),
    pollCount: 0,
    redirectTo: null,
    cableLedger: [],
  };
  const sockets = new Set();
  const cableClients = new Set(); // { ws, subscribed, pinger }
  const wss = new WebSocketServer({ noServer: true, handleProtocols: (protocols) => (protocols.has('actioncable-v1-json') ? 'actioncable-v1-json' : false) });

  function sendJson(res, status, body, extraHeaders = {}) {
    const payload = body === undefined ? '' : JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      ...extraHeaders,
    });
    res.end(payload);
  }

  function redirect(res, path) {
    if (!state.redirectTo) return sendJson(res, 500, { error: 'no_redirect_target' });
    res.writeHead(302, { location: `${state.redirectTo}${path}` });
    res.end();
  }

  function readBody(req) {
    return new Promise((resolve) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        try { resolve(text ? JSON.parse(text) : null); } catch { resolve(null); }
      });
      req.on('error', () => resolve(null));
    });
  }

  // outcomes shared by every endpoint; returns true when it answered.
  function commonOutcome(res, path, outcome) {
    if (outcome === 'redirect') { redirect(res, path); return true; }
    if (outcome === 'hang') return true; // never answers; stop() tears the socket down
    if (outcome === 'server_error') { sendJson(res, 503, { error: 'unavailable' }); return true; }
    return false;
  }

  function accessEnded(res, reason) {
    sendJson(res, 403, { error: 'access_ended', reason, message: REASON_MESSAGES[reason] ?? 'Access has ended.' });
  }

  const routes = {
    'POST /warden/api/connect'(req, res, path) {
      const s = state.script.connect;
      if (commonOutcome(res, path, s.outcome)) return;
      if (s.outcome === 'invalid_request') {
        return sendJson(res, 400, { error: 'invalid_request', message: 'Name is required.' });
      }
      if (s.outcome === 'too_many_requests') {
        return sendJson(res, 429, { error: 'too_many_requests', message: 'Too many requests are waiting.' });
      }
      return sendJson(res, 201, {
        device_secret: STAND_IN_DEVICE_SECRET,
        user_code: s.userCode ?? 'ABCD-EFGH',
        approval_url: `${origin()}/warden/connect?code=ABCDEFGH`,
        expires_in: s.expiresIn ?? 600,
        interval: s.interval ?? 3,
      });
    },

    'POST /warden/api/connect/token'(req, res, path, body) {
      const s = state.script.poll;
      state.pollCount += 1;
      if (state.pollCount <= (s.pending ?? 0)) {
        return sendJson(res, 202, { status: 'pending', ...(s.interval === undefined ? {} : { interval: s.interval }) });
      }
      if (commonOutcome(res, path, s.then)) return;
      switch (s.then) {
        case 'approved':
          return sendJson(res, 200, {
            access_token: STAND_IN_TOKEN,
            token_type: 'Bearer',
            connection_id: STAND_IN_CONNECTION_ID,
            name: body?.name ?? "Ada's MacBook",
          });
        case 'declined': return sendJson(res, 403, { error: 'declined' });
        case 'access_ended': return accessEnded(res, s.reason);
        case 'expired': return sendJson(res, 410, { error: 'expired' });
        case 'already_claimed': return sendJson(res, 410, { error: 'already_claimed' });
        case 'not_found': return sendJson(res, 404, { error: 'invalid_request' });
        default: return sendJson(res, 500, { error: 'bad_script' });
      }
    },

    'GET /warden/api/session'(req, res, path) {
      return sessionEndpoint(req, res, path, state.script.session, () =>
        sendJson(res, 200, {
          connection: { id: STAND_IN_CONNECTION_ID, name: "Ada's MacBook", connected_at: '2026-12-25T03:00:00Z' },
          user: { name: 'Ada' },
        }));
    },

    'GET /warden/api/agents'(req, res, path) {
      const s = state.script.agents;
      return sessionEndpoint(req, res, path, s, () => {
        const version = s.version ?? STAND_IN_AGENTS_VERSION;
        const etag = `"${version}"`;
        if (req.headers['if-none-match'] === etag) {
          res.writeHead(304, { etag, 'cache-control': 'no-store' });
          return res.end();
        }
        return sendJson(res, 200, { version, projects: s.projects ?? standInAgentsFixture() }, { etag });
      });
    },

    'DELETE /warden/api/session'(req, res, path) {
      return sessionEndpoint(req, res, path, state.script.disconnect, () => {
        res.writeHead(204, { 'cache-control': 'no-store' });
        res.end();
      });
    },
  };

  const PANE_PATH = /^\/warden\/agents\/([^/]+)\/session$/;
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  // The pane's side of contract 8.1: a script that posts the scripted messages to
  // its own window, addressed to its own origin. Empty when none are scripted.
  // JSON is embedded with `<` escaped so a message can never close the tag.
  function paneScript(s) {
    if (!Array.isArray(s.messages) || s.messages.length === 0) return '';
    const msgs = s.messages.map((m) => ({ source: 'yatfa-pane', version: 1, ...m }));
    const json = JSON.stringify(msgs).replace(/</g, '\\u003c');
    const delay = Number.isFinite(s.delayMs) && s.delayMs > 0 ? s.delayMs : 0;
    return `<script>setTimeout(function(){${json}.forEach(function(m){window.postMessage(m,location.origin)})},${delay})</script>`;
  }

  // The pane page (contract 7.1 / 7.5): a plain HTML answer, never a sign-in page.
  function paneEndpoint(req, res, path, agentId) {
    const s = state.script.pane;
    if (!UUID.test(agentId)) return sendJson(res, 404, { error: 'not_found', message: 'This agent is not available to you.' });
    if (s.outcome === 'not_found') {
      return sendJson(res, 404, { error: 'not_found', message: 'This agent is not available to you.' });
    }
    return sessionEndpoint(req, res, path, s, () => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(`<!doctype html><title>Session</title><main data-agent="${agentId}">Session pane</main>${paneScript(s)}`);
    });
  }

  function sessionEndpoint(req, res, path, s, ok) {
    if (!req.headers.authorization) {
      return sendJson(res, 401, { error: 'unauthenticated', message: 'Warden is not connected to Yatfa.' });
    }
    if (commonOutcome(res, path, s.outcome)) return;
    switch (s.outcome) {
      case 'ok': return ok();
      case 'invalid_token': return sendJson(res, 401, { error: 'invalid_token', message: 'Unknown credential.' });
      case 'disconnected': return sendJson(res, 401, { error: 'disconnected', message: 'This computer was disconnected.' });
      case 'access_ended': return accessEnded(res, s.reason);
      default: return sendJson(res, 500, { error: 'bad_script' });
    }
  }

  const server = http.createServer(async (req, res) => {
    const path = new URL(req.url, 'http://stand-in.invalid').pathname;
    const body = await readBody(req);
    state.ledger.push({
      method: req.method,
      path,
      authorization: req.headers.authorization ?? null,
      body,
    });
    const pane = req.method === 'GET' ? PANE_PATH.exec(path) : null;
    if (pane) return paneEndpoint(req, res, path, pane[1]);
    const handler = routes[`${req.method} ${path}`];
    if (!handler) return sendJson(res, 404, { error: 'not_found' });
    return handler(req, res, path, body);
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  // ---- Action Cable (contract 6.2) -----------------------------------------
  const CABLE_IDENTIFIER = JSON.stringify({ channel: 'WardenAgentsChannel' });

  function cableSend(client, payload) {
    if (client.ws.readyState === 1) client.ws.send(JSON.stringify(payload));
  }

  function agentsFrame(body = {}) {
    const s = state.script.cable;
    return {
      identifier: CABLE_IDENTIFIER,
      message: {
        type: 'agents',
        version: body.version ?? s.version ?? STAND_IN_AGENTS_VERSION,
        projects: body.projects ?? s.projects ?? standInAgentsFixture(),
      },
    };
  }

  function cableDisconnect(client, reason, reconnect) {
    cableSend(client, { type: 'disconnect', reason, reconnect });
    client.ws.close();
  }

  function onCableConnection(ws, req) {
    const s = state.script.cable;
    const client = { ws, subscribed: false, pinger: null };
    cableClients.add(client);
    ws.on('close', () => { clearInterval(client.pinger); cableClients.delete(client); });
    ws.on('error', () => {});

    const authorized = req.headers.authorization === `Bearer ${STAND_IN_TOKEN}`;
    if (!authorized || s.outcome === 'unauthorized') {
      return cableDisconnect(client, 'unauthorized', false);
    }
    cableSend(client, { type: 'welcome' });
    state.cableLedger.push({ event: 'welcome' });
    const pingMs = s.pingMs ?? 3000;
    if (pingMs > 0) {
      client.pinger = setInterval(() => cableSend(client, { type: 'ping', message: Math.floor(Date.now() / 1000) }), pingMs);
      client.pinger.unref?.();
    }
    ws.on('message', (data) => {
      let msg;
      try { msg = JSON.parse(data.toString('utf8')); } catch { return; }
      if (msg?.identifier !== CABLE_IDENTIFIER) return;
      if (msg.command === 'subscribe') {
        client.subscribed = true;
        state.cableLedger.push({ event: 'subscribe', identifier: msg.identifier });
        cableSend(client, { type: 'confirm_subscription', identifier: CABLE_IDENTIFIER });
        cableSend(client, agentsFrame());
      } else if (msg.command === 'message' && client.subscribed) {
        let action = null;
        try { action = JSON.parse(msg.data)?.action; } catch { /* ignore */ }
        if (action === 'snapshot') {
          state.cableLedger.push({ event: 'snapshot' });
          cableSend(client, agentsFrame());
        }
      }
    });
  }

  server.on('upgrade', (req, socket, head) => {
    const path = new URL(req.url, 'http://stand-in.invalid').pathname;
    state.ledger.push({
      method: req.method,
      path,
      authorization: req.headers.authorization ?? null,
      body: null,
      upgrade: true,
    });
    if (path !== '/cable') {
      socket.write('HTTP/1.1 404 Not Found\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
      return socket.destroy();
    }
    const s = state.script.cable;
    const refuse = (line, extra = '') => {
      socket.write(`HTTP/1.1 ${line}\r\n${extra}connection: close\r\ncontent-length: 0\r\n\r\n`);
      socket.destroy();
    };
    switch (s.outcome) {
      case 'redirect':
        if (!state.redirectTo) return refuse('500 Internal Server Error');
        return refuse('302 Found', `location: ${state.redirectTo}${path}\r\n`);
      case 'handshake_401': return refuse('401 Unauthorized');
      case 'handshake_403': return refuse('403 Forbidden');
      case 'server_error': return refuse('503 Service Unavailable');
      case 'hang': return undefined;
      default:
        return wss.handleUpgrade(req, socket, head, (ws) => onCableConnection(ws, req));
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  function origin() { return `http://127.0.0.1:${port}`; }

  return {
    origin: origin(),
    port,
    ledger: state.ledger,
    routes, // later slices add endpoints here
    server, // ...and an Action Cable upgrade handler here
    // Replace the scripted outcome of one or more endpoints; resets the poll counter.
    script(next) {
      state.script = { ...state.script, ...next };
      if (next.poll) state.pollCount = 0;
    },
    get redirectTo() { return state.redirectTo; },
    set redirectTo(value) { state.redirectTo = value; },
    get pollCount() { return state.pollCount; },
    cableLedger: state.cableLedger,
    get cableClientCount() { return cableClients.size; },
    // Push an `agents` frame to every subscribed cable client.
    cablePush(body) {
      for (const c of cableClients) if (c.subscribed) cableSend(c, agentsFrame(body));
    },
    // Access ended: the `access_ended` message, then `disconnect` reconnect:false and close.
    cableAccessEnded(reason = 'disconnected') {
      for (const c of cableClients) {
        cableSend(c, { identifier: CABLE_IDENTIFIER, message: { type: 'access_ended', reason } });
        cableDisconnect(c, 'unauthorized', false);
      }
    },
    // Send raw text (a malformed or unknown frame) to every cable client.
    cableRaw(text) {
      for (const c of cableClients) if (c.ws.readyState === 1) c.ws.send(text);
    },
    // A scripted drop: every cable socket dies without a closing frame.
    cableDrop() {
      for (const c of cableClients) c.ws.terminate();
    },
    requests(method, path) {
      return state.ledger.filter((e) => e.method === method && e.path === path);
    },
    async stop() {
      for (const c of cableClients) clearInterval(c.pinger);
      for (const s of sockets) s.destroy();
      wss.close();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
