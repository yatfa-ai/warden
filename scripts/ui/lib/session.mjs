// The long-lived session daemon behind `ui start`: owns the lab (machines), the virtual display and the
// running Electron app, and serves a tiny JSON RPC on 127.0.0.1 so separate `ui <command>` invocations
// can drive the same app. State pointer: <repo>/.ui-session/session.json.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { ensureTools, REPO } from './tools.mjs';
import { startDisplay } from './display.mjs';
import { createLab } from './lab.mjs';
import { App } from './app.mjs';
import { FIXTURES } from './fixtures.mjs';

export const SESSION_DIR = path.join(REPO, '.ui-session');
export const SESSION_FILE = path.join(SESSION_DIR, 'session.json');

/** Build one world: tools + display + lab + fixture + app. Used by both the daemon and scenarios. */
export async function openWorld({ fixture = 'bare', log = () => {}, outDir, start = true } = {}) {
  const tools = ensureTools({ log });
  const display = await startDisplay(tools, { log });
  const lab = await createLab(tools, { log });
  const machines = await FIXTURES[fixture](lab);
  const app = new App({ tools, lab, display: display.display, outDir, log });
  if (start) await app.start();
  return {
    tools, display, lab, app, machines,
    /** Re-write Warden's state files after a scenario changed what machines hold. */
    flush: () => lab.flush(),
    async close({ keep = false } = {}) {
      await app.stop().catch(() => {});
      await lab.cleanup({ keep });
      await display.stop();
    },
  };
}

const METHODS = {
  status: (w) => ({ url: w.app.url, lab: w.lab.dir, screenshots: w.app.outDir, machines: Object.keys(w.machines) }),
  click: (w, a) => w.app.click(a.target),
  rightclick: (w, a) => w.app.rightClick(a.target),
  dblclick: (w, a) => w.app.doubleClick(a.target),
  hover: (w, a) => w.app.hover(a.target),
  type: (w, a) => w.app.type(a.text),
  fill: (w, a) => w.app.fill(a.target, a.text),
  press: (w, a) => w.app.press(a.combo),
  paste: (w, a) => w.app.paste({ text: a.text, imagePath: a.image }),
  text: (w, a) => w.app.text(a.target),
  exists: (w, a) => w.app.exists(a.target),
  count: (w, a) => w.app.count(a.target),
  terminals: (w) => w.app.terminals(),
  shot: (w, a) => w.app.screenshot(a.name || 'shot'),
  errors: (w) => w.app.problems(),
  eval: (w, a) => w.app.eval(a.expression),
  wait: async (w, a) => { await w.app.waitFor(`!!window.__ui.find(${JSON.stringify(a.target)})`, { timeout: (a.timeout || 10) * 1000 }); return 'found'; },
  restart: async (w) => { await w.app.restart(); return 'restarted'; },
  down: async (w, a) => { await w.machines[a.machine].down(); return `${a.machine} is unreachable`; },
  up: async (w, a) => { await w.machines[a.machine].up(); return `${a.machine} is reachable`; },
  api: (w, a) => w.app.api(a.method || 'GET', a.route, a.body),
};

export async function serve({ fixture = 'standard', log }) {
  fs.mkdirSync(SESSION_DIR, { recursive: true });
  const world = await openWorld({ fixture, log, outDir: path.join(SESSION_DIR, 'shots') });
  let closing = false;
  const shutdown = async () => {
    if (!closing) { closing = true; await world.close(); }
    try { fs.unlinkSync(SESSION_FILE); } catch { /* gone */ }
    process.exit(0);
  };
  const server = http.createServer((req, res) => {
    let b = '';
    req.on('data', (d) => { b += d; });
    req.on('end', async () => {
      const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
      try {
        const { method, args } = JSON.parse(b || '{}');
        if (method === 'stop') { send(200, { result: 'stopping' }); void shutdown(); return; }
        if (!METHODS[method]) return send(400, { error: `unknown method ${method}` });
        send(200, { result: (await METHODS[method](world, args || {})) ?? null });
      } catch (e) { send(500, { error: e.message }); }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  fs.writeFileSync(SESSION_FILE, JSON.stringify({ port: server.address().port, pid: process.pid, fixture, url: world.app.url, display: world.display.display }));
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, shutdown);
  log(`session ready at ${world.app.url}`);
}

export function readSession() {
  try { return JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8')); } catch { return null; }
}

export function rpc(session, method, args = {}) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify({ method, args });
    const req = http.request({ host: '127.0.0.1', port: session.port, method: 'POST', headers: { 'Content-Length': Buffer.byteLength(data) } }, (res) => {
      let b = '';
      res.on('data', (d) => { b += d; });
      res.on('end', () => { const j = JSON.parse(b); if (j.error) reject(new Error(j.error)); else resolve(j.result); });
    });
    req.on('error', reject);
    req.write(data); req.end();
  });
}
