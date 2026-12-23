// Drives the REAL Electron app (electron/main.cjs → Warden's server → the built web UI) over the
// DevTools protocol on a virtual display. One App = one run of the desktop app inside one lab.
//
// Targets for click/rightClick/exists/waitFor… are strings:
//   text=Foo        smallest visible element whose text contains "Foo" (case-insensitive)
//   exact=Foo       …whose text is exactly "Foo"
//   label=Foo       element whose aria-label / title contains "Foo"
//   testid=host-row-(local)   data-testid equality
//   css=button.x    a CSS selector
// A bare string is `text=`. Append ` >> nth=2` to pick the third match (0-based).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { Cdp, httpJson } from './cdp.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

// ---- page-side helpers, injected once per document ------------------------------------------------
const PAGE_HELPERS = `(() => {
  if (window.__ui) return;
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && cs.opacity !== '0';
  };
  const own = (el) => (el.innerText || '').replace(/\\s+/g, ' ').trim();
  const findAll = (spec) => {
    const m = /\\s>>\\s*nth=(\\d+)\\s*$/.exec(spec);
    if (m) spec = spec.slice(0, m.index);
    const pm = /^(text|exact|label|testid|css)=/.exec(spec);
    const kind = pm ? pm[1] : 'text';
    const val = pm ? spec.slice(pm[0].length) : spec;
    let hits = [];
    if (kind === 'css') hits = [...document.querySelectorAll(val)];
    else if (kind === 'testid') hits = [...document.querySelectorAll('[data-testid]')].filter((e) => e.getAttribute('data-testid') === val);
    else if (kind === 'label') {
      const v = val.toLowerCase();
      hits = [...document.querySelectorAll('[aria-label],[title]')].filter((e) => ((e.getAttribute('aria-label') || '') + ' ' + (e.getAttribute('title') || '')).toLowerCase().includes(v));
    } else {
      const v = val.toLowerCase();
      const all = [...document.body.querySelectorAll('*')].filter((e) => visible(e));
      const matches = all.filter((e) => (kind === 'exact' ? own(e).toLowerCase() === v : own(e).toLowerCase().includes(v)));
      // Deepest matches only: drop an element when one of its descendants also matches.
      hits = matches.filter((e) => !matches.some((o) => o !== e && e.contains(o)));
    }
    return hits.filter(visible);
  };
  const find = (spec) => {
    const m = /\\s>>\\s*nth=(\\d+)\\s*$/.exec(spec);
    return findAll(spec)[m ? parseInt(m[1], 10) : 0] || null;
  };
  const rectOf = (el) => { el.scrollIntoView({ block: 'center', inline: 'center' }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; };
  window.__ui = { find, findAll, rectOf, own, visible };
})()`;

const KEYS = {
  Enter: ['Enter', 13], Escape: ['Escape', 27], Tab: ['Tab', 9], Backspace: ['Backspace', 8], Delete: ['Delete', 46],
  ArrowUp: ['ArrowUp', 38], ArrowDown: ['ArrowDown', 40], ArrowLeft: ['ArrowLeft', 37], ArrowRight: ['ArrowRight', 39],
  Home: ['Home', 36], End: ['End', 35], PageUp: ['PageUp', 33], PageDown: ['PageDown', 34], Space: [' ', 32],
};
for (let i = 1; i <= 12; i++) KEYS[`F${i}`] = [`F${i}`, 111 + i];
const MODS = { Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Cmd: 4, Shift: 8 };

function keyInfo(k) {
  if (KEYS[k]) { const [key, code] = KEYS[k]; return { key, code: k, vk: code, text: key === 'Enter' ? '\r' : (key === ' ' ? ' ' : undefined) }; }
  if (k.length === 1) {
    const up = k.toUpperCase();
    const vk = /[A-Z0-9]/.test(up) ? up.charCodeAt(0) : ({ '/': 191, '.': 190, ',': 188, '-': 189, '=': 187, '[': 219, ']': 221, ';': 186, "'": 222, '`': 192, '\\': 220 }[k] || 0);
    return { key: k, code: /[a-z]/i.test(k) ? `Key${up}` : /\d/.test(k) ? `Digit${k}` : k, vk, text: k };
  }
  throw new Error(`unknown key "${k}"`);
}

export class App {
  /**
   * @param {object} o
   * @param {object} o.tools  from ensureTools()
   * @param {object} o.lab    from createLab()
   * @param {string} o.display e.g. ":99"
   * @param {string} [o.outDir] where screenshots go by default
   */
  constructor({ tools, lab, display, outDir, log = () => {} }) {
    Object.assign(this, { tools, lab, display, outDir: outDir || path.join(lab.dir, 'out'), log });
    this.child = null; this.cdp = null; this.port = null; this.cdpPort = null;
    this.consoleErrors = []; this.failedRequests = []; this.exceptions = [];
    this.shots = 0; this.stderr = '';
    fs.mkdirSync(this.outDir, { recursive: true });
  }

  get url() { return `http://127.0.0.1:${this.port}`; }

  async start({ args = [] } = {}) {
    this.port = this.port || await freePort(); // stable across restarts so a restart is the same address
    this.cdpPort = await freePort();
    const env = this.lab.appEnv({ DISPLAY: this.display, WARDEN_PORT: String(this.port), ELECTRON_ENABLE_LOGGING: '1' });
    this.stderr = '';
    this.child = spawn(this.tools.electron, [
      '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      `--user-data-dir=${this.lab.userData}`, `--remote-debugging-port=${this.cdpPort}`, ...args, this.tools.repo,
    ], { cwd: this.tools.repo, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    this.child.stdout.on('data', (d) => { this.stderr += d; if (this.stderr.length > 200000) this.stderr = this.stderr.slice(-100000); });
    this.child.stderr.on('data', (d) => { this.stderr += d; if (this.stderr.length > 200000) this.stderr = this.stderr.slice(-100000); });
    this.exited = new Promise((resolve) => this.child.once('exit', (code) => resolve(code)));
    await this.#attach();
    return this;
  }

  async #attach(timeoutMs = 45000) {
    const t0 = Date.now();
    let target = null;
    while (Date.now() - t0 < timeoutMs) {
      if (this.child.exitCode !== null) throw new Error(`Electron exited early (code ${this.child.exitCode}):\n${this.stderr.split('\n').filter((l) => !/dbus|bus\.cc/.test(l)).slice(-15).join('\n')}`);
      const dead = /\[server\] exited with code|Server did not start in time/.exec(this.stderr);
      if (dead) throw new Error(`Warden's server failed to start:\n${this.stderr.split('\n').filter((l) => !/dbus|bus\.cc|object_proxy/.test(l)).slice(-25).join('\n')}`);
      try {
        const list = await httpJson(`http://127.0.0.1:${this.cdpPort}/json/list`);
        target = list.find((t) => t.type === 'page' && t.url.startsWith(this.url));
        if (target) break;
      } catch { /* not up yet */ }
      await sleep(200);
    }
    if (!target) throw new Error(`the app window never loaded ${this.url}\n${this.stderr.split('\n').slice(-15).join('\n')}`);
    this.cdp = await Cdp.connect(target.webSocketDebuggerUrl);
    const c = this.cdp;
    c.on('Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error' || p.type === 'assert') this.consoleErrors.push({ at: Date.now(), text: p.args.map((a) => a.value ?? a.description ?? '').join(' ') });
    });
    c.on('Runtime.exceptionThrown', (p) => this.exceptions.push({ at: Date.now(), text: p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'exception' }));
    c.on('Log.entryAdded', (p) => { if (p.entry.level === 'error') this.consoleErrors.push({ at: Date.now(), text: `${p.entry.text} ${p.entry.url || ''}`.trim() }); });
    const reqs = new Map();
    c.on('Network.requestWillBeSent', (p) => reqs.set(p.requestId, p.request.url));
    c.on('Network.responseReceived', (p) => { if (p.response.status >= 400) this.failedRequests.push({ at: Date.now(), url: p.response.url, status: p.response.status }); });
    c.on('Network.loadingFailed', (p) => { if (!p.canceled) this.failedRequests.push({ at: Date.now(), url: reqs.get(p.requestId) || '?', status: 0, error: p.errorText }); });
    await Promise.all([c.send('Runtime.enable'), c.send('Page.enable'), c.send('Network.enable'), c.send('Log.enable')]);
    c.on('Page.frameNavigated', () => { /* helpers are re-injected lazily */ });
    await this.waitFor(() => document.querySelector('#root')?.children.length > 0, { timeout: 30000, what: 'the UI to render' });
    await sleep(500);
  }

  async stop() {
    if (!this.child) return;
    try { this.cdp?.close(); } catch { /* closed */ }
    const c = this.child;
    this.child = null;
    if (c.exitCode === null) {
      try { process.kill(-c.pid, 'SIGTERM'); } catch { /* gone */ }
      const done = await Promise.race([this.exited, sleep(5000).then(() => 'timeout')]);
      if (done === 'timeout') { try { process.kill(-c.pid, 'SIGKILL'); } catch { /* gone */ } await this.exited; }
    }
    // The server child is killed by the app's own cleanup; make sure the port is released.
    for (let i = 0; i < 40; i++) {
      const open = await new Promise((r) => { const s = net.connect(this.port, '127.0.0.1'); s.once('connect', () => { s.destroy(); r(true); }); s.once('error', () => r(false)); });
      if (!open) return;
      await sleep(100);
    }
  }

  /** Quit and relaunch the app against the same profile, HOME and port — i.e. a restart that keeps state. */
  async restart() {
    this.log('restarting the app');
    await this.stop();
    await this.start();
    return this;
  }

  // ---- page access ---------------------------------------------------------------------------------
  async eval(expression, { awaitPromise = true } = {}) {
    const r = await this.cdp.send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`page error: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
    return r.result.value;
  }

  async #helpers() { await this.eval(PAGE_HELPERS); }

  /** Run `fn` (a function or expression) in the page; polls until it returns truthy. */
  async waitFor(fn, { timeout = 10000, interval = 150, what } = {}) {
    const src = typeof fn === 'function' ? `(${fn.toString()})()` : String(fn);
    const t0 = Date.now();
    let last;
    while (Date.now() - t0 < timeout) {
      try { await this.#helpers(); last = await this.eval(src); if (last) return last; } catch (e) { last = e.message; }
      await sleep(interval);
    }
    throw new Error(`timed out after ${timeout}ms waiting for ${what || String(fn).slice(0, 120)}${typeof last === 'string' ? ` (${last})` : ''}`);
  }

  async #rect(target, { timeout = 8000 } = {}) {
    const s = JSON.stringify(target);
    await this.waitFor(`!!window.__ui.find(${s})`, { timeout, what: `an element for "${target}"` });
    return this.eval(`(() => { const e = window.__ui.find(${s}); return e ? window.__ui.rectOf(e) : null; })()`);
  }

  async exists(target) { await this.#helpers(); return this.eval(`!!window.__ui.find(${JSON.stringify(target)})`); }
  async count(target) { await this.#helpers(); return this.eval(`window.__ui.findAll(${JSON.stringify(target)}).length`); }
  async text(target) {
    await this.#helpers();
    if (!target) return this.eval('document.body.innerText');
    return this.eval(`(() => { const e = window.__ui.find(${JSON.stringify(target)}); return e ? e.innerText : null; })()`);
  }

  async #mouse(type, x, y, button = 'left', clickCount = 1) {
    await this.cdp.send('Input.dispatchMouseEvent', { type, x, y, button, buttons: button === 'right' ? 2 : 1, clickCount });
  }

  async hover(target) { const r = await this.#rect(target); await this.#mouse('mouseMoved', r.x, r.y, 'none', 0); }

  async click(target, { button = 'left', clickCount = 1 } = {}) {
    const r = typeof target === 'object' ? target : await this.#rect(target);
    await this.#mouse('mouseMoved', r.x, r.y, 'none', 0);
    await this.#mouse('mousePressed', r.x, r.y, button, clickCount);
    await this.#mouse('mouseReleased', r.x, r.y, button, clickCount);
    await sleep(120);
  }
  async rightClick(target) { await this.click(target, { button: 'right' }); }
  async doubleClick(target) { await this.click(target, { clickCount: 2 }); }

  /** Type text into whatever has focus (click a field first). */
  async type(text, { delay = 8 } = {}) {
    for (const ch of text) {
      await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ch, text: ch, unmodifiedText: ch });
      await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch });
      if (delay) await sleep(delay);
    }
  }

  async fill(target, text) {
    await this.click(target);
    await this.press('Control+A');
    await this.press('Backspace');
    await this.type(text);
  }

  /** A shortcut or key: "Enter", "Escape", "Control+K", "Control+Shift+P", "Alt+ArrowLeft". */
  async press(combo) {
    const parts = combo.split('+');
    const key = parts.pop();
    let modifiers = 0;
    for (const m of parts) { if (!MODS[m]) throw new Error(`unknown modifier "${m}"`); modifiers |= MODS[m]; }
    const k = keyInfo(key.length > 1 || KEYS[key] ? key : key);
    const text = modifiers & (2 | 4 | 1) ? undefined : (modifiers & 8 && k.text && k.text.length === 1 ? k.text.toUpperCase() : k.text);
    const base = { modifiers, key: modifiers & 8 && key.length === 1 ? key.toUpperCase() : k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk };
    await this.cdp.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...base, ...(text ? { text, unmodifiedText: text } : {}) });
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    await sleep(120);
  }

  /** Paste into the focused element by dispatching a real ClipboardEvent: `{text}` and/or `{imagePath}` (PNG/JPEG). */
  async paste({ text, imagePath } = {}) {
    const img = imagePath ? { b64: fs.readFileSync(imagePath).toString('base64'), type: /\.jpe?g$/i.test(imagePath) ? 'image/jpeg' : 'image/png', name: path.basename(imagePath) } : null;
    return this.eval(`(async () => {
      const dt = new DataTransfer();
      ${text != null ? `dt.setData('text/plain', ${JSON.stringify(text)});` : ''}
      ${img ? `{ const bin = atob(${JSON.stringify(img.b64)}); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
        dt.items.add(new File([u], ${JSON.stringify(img.name)}, { type: ${JSON.stringify(img.type)} })); }` : ''}
      const el = document.activeElement || document.body;
      const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
      el.dispatchEvent(ev);
      return { target: el.tagName + (el.className ? '.' + String(el.className).split(' ')[0] : ''), prevented: ev.defaultPrevented };
    })()`);
  }

  async screenshot(name = 'shot') {
    const file = name.includes(path.sep) ? name : path.join(this.outDir, `${String(++this.shots).padStart(2, '0')}-${name.replace(/[^\w.-]+/g, '-')}.png`);
    const r = await this.cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    return file;
  }

  /** Visible text of every open terminal pane (xterm rows), in document order. */
  async terminals() {
    return this.eval(`[...document.querySelectorAll('.xterm')].map((t) => {
      const rows = t.querySelector('.xterm-rows');
      return rows ? [...rows.children].map((r) => r.textContent.replace(/\\u00a0/g, ' ').replace(/\\s+$/, '')).join('\\n').replace(/\\n+$/, '') : '';
    })`);
  }

  /** Console errors, uncaught exceptions and failed (>=400 / network-failed) requests since the last clear. */
  problems() { return { consoleErrors: [...this.consoleErrors], exceptions: [...this.exceptions], failedRequests: [...this.failedRequests] }; }
  clearProblems() { this.consoleErrors = []; this.exceptions = []; this.failedRequests = []; }

  // ---- the app's own HTTP API (same origin the UI uses) --------------------------------------------
  api(method, route, body) {
    return new Promise((resolve, reject) => {
      const data = body === undefined ? null : JSON.stringify(body);
      const req = http.request(`${this.url}${route}`, {
        method, headers: { 'Content-Type': 'application/json', Origin: this.url, ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}) },
      }, (res) => {
        let b = '';
        res.on('data', (d) => { b += d; });
        res.on('end', () => { let json = null; try { json = JSON.parse(b); } catch { /* not json */ } resolve({ status: res.statusCode, json, body: b }); });
      });
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });
  }
}
