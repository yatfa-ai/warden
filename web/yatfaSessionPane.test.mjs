// WARDEN-2286 — a yatfa agent's Session pane: the pane-id helper, the typed
// prepare wrapper, the sidebar click for running-but-unmatched agents, and static
// source guards for the PaneGrid / tile wiring (no DOM runner in this repo; real
// TS/TSX is loaded through Vite's OXC transform like yatfaAgents.test.mjs).
//
// Run: node --test yatfaSessionPane.test.mjs   (from web/)
import { transformWithOxc } from 'vite';
import { readFileSync, writeFileSync, mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const __dirname = dirname(fileURLToPath(import.meta.url));
const tmpDir = mkdtempSync(join(__dirname, '.tmp-yatfasession-test-'));
after(() => rmSync(tmpDir, { recursive: true, force: true }));

const SPECS = {
  '@/lib/yatfaAgents': './yatfaAgents.mjs',
  '@/lib/yatfaSessionPane': './yatfaSessionPane.mjs',
  '@/lib/useYatfaAgents': './useYatfaAgents.mjs',
  '@/lib/uiStore': './uiStoreStub.mjs',
  '@/components/StatusDot': './statusDot.mjs',
  '@/components/ui/button': './ui.mjs',
  '@/components/ui/switch': './ui.mjs',
  '@/components/ui/dropdown-menu': './ui.mjs',
};
const rewrite = (code) => {
  let out = code;
  for (const [spec, to] of Object.entries(SPECS)) for (const q of ["'", '"']) out = out.replaceAll(`${q}${spec}${q}`, `'${to}'`);
  return out;
};
async function load(srcRel, name) {
  const p = resolve(__dirname, srcRel);
  const { code } = await transformWithOxc(readFileSync(p, 'utf8'), p, {});
  writeFileSync(join(tmpDir, name), rewrite(code));
}
await load('src/lib/yatfaAgents.ts', 'yatfaAgents.mjs');
await load('src/lib/yatfaSessionPane.ts', 'yatfaSessionPane.mjs');
await load('src/lib/electron.ts', 'electron.mjs');
writeFileSync(join(tmpDir, 'useYatfaAgents.mjs'), 'export function useYatfaAgents() { throw new Error("hook not under test"); }\n');
// WARDEN-2307: the section reads its filter from the uiStore; the stub is never rendered through the hooks here.
writeFileSync(join(tmpDir, 'uiStoreStub.mjs'), 'export function useYatfaAgentFilter() { throw new Error("store hook not under test"); }\nexport function useSetYatfaAgentFilter() { throw new Error("store hook not under test"); }\nexport function useYatfaOpenWith() { throw new Error("store hook not under test"); }\nexport function useSetYatfaOpenWith() { throw new Error("store hook not under test"); }\n');
writeFileSync(join(tmpDir, 'statusDot.mjs'), `import { createElement as h } from 'react';
export function StatusDot(p) { return h('i', { 'data-dot': '1', 'data-tone': p.tone, 'data-label': p.label }); }\n`);
// Radix ui primitives (WARDEN-2303 filter controls) stubbed as plain elements.
writeFileSync(join(tmpDir, 'ui.mjs'), `import { createElement as h } from 'react';
export const Button = ({ children, variant, size, asChild, ...p }) => h('button', p, children);
export const Switch = ({ checked, onCheckedChange, size, ...p }) => h('button', { role: 'switch', 'aria-checked': String(!!checked), ...p });
export const DropdownMenu = ({ children }) => h('div', null, children);
export const DropdownMenuTrigger = ({ children }) => children;
export const DropdownMenuContent = ({ children }) => h('div', { role: 'menu' }, children);
export const DropdownMenuCheckboxItem = ({ children, checked, onSelect, onCheckedChange, ...p }) => h('div', { role: 'menuitemcheckbox', 'aria-checked': String(!!checked), ...p }, children);
`);
await load('src/components/sidebar/YatfaAgentsSection.tsx', 'YatfaAgentsSection.mjs');

const L = await import(join(tmpDir, 'yatfaAgents.mjs'));
const P = await import(join(tmpDir, 'yatfaSessionPane.mjs'));
const E = await import(join(tmpDir, 'electron.mjs'));
const V = await import(join(tmpDir, 'YatfaAgentsSection.mjs'));
const read = (rel) => readFileSync(resolve(__dirname, rel), 'utf8');

const A1 = 'aaaaaaaa-0000-4000-8000-000000000001';
const A2 = 'aaaaaaaa-0000-4000-8000-000000000002';
const A3 = 'aaaaaaaa-0000-4000-8000-000000000003';

test('pane id: round trips for a canonical UUID, either case', () => {
  assert.equal(P.yatfaSessionPaneId(A1), `yatfa-session:${A1}`);
  assert.equal(P.parseYatfaSessionPaneId(`yatfa-session:${A1}`), A1);
  const upper = A1.toUpperCase();
  assert.equal(P.parseYatfaSessionPaneId(P.yatfaSessionPaneId(upper)), upper);
});

test('pane id: look-alikes and non-UUID agent ids are rejected', () => {
  for (const bad of [
    '', 'yatfa-session:', 'yatfa-session:abc', `yatfa-session: ${A1}`, `yatfa-session:${A1} `, `yatfa-session:${A1}/x`,
    `yatfa-session:${A1}?x=1`, `Yatfa-session:${A1}`, `yatfa-sessions:${A1}`, ` yatfa-session:${A1}`, `xyatfa-session:${A1}`,
    `yatfa-session:yatfa-session:${A1}`, A1, 'host:container', 42, null, undefined, {},
  ]) assert.equal(P.parseYatfaSessionPaneId(bad), null, String(bad));
  for (const bad of ['', 'a1', `${A1}/session`, `${A1}\n`, 42, null, undefined]) assert.equal(P.yatfaSessionPaneId(bad), null, String(bad));
});

test('notices: every failure has plain words, and none echoes a reason code', () => {
  for (const r of ['no_desktop', 'feature_off', 'not_connected', 'failed']) {
    const t = P.yatfaSessionPaneNotice(r);
    assert.ok(t.length > 10, r);
    assert.doesNotMatch(t, /_|undefined|null/, r);
  }
  assert.equal(P.yatfaSessionPaneName('worker-a'), 'worker-a');
  for (const n of [null, undefined, '']) assert.equal(P.yatfaSessionPaneName(n), 'yatfa agent');
});

const withWindow = async (w, fn) => {
  const prev = globalThis.window;
  globalThis.window = w;
  try { return await fn(); } finally { globalThis.window = prev; }
};

test('prepareYatfaPane: no bridge or an older preload is no_desktop', async () => {
  assert.deepEqual(await withWindow({}, () => E.prepareYatfaPane(A1)), { ok: false, reason: 'no_desktop' });
  assert.deepEqual(await withWindow({ wardenWindow: {} }, () => E.prepareYatfaPane(A1)), { ok: false, reason: 'no_desktop' });
});

test('prepareYatfaPane: passes the id, returns src verbatim, maps reasons, never rejects', async () => {
  const seen = [];
  const bridge = (reply) => ({ wardenWindow: { prepareYatfaPane: async (id) => { seen.push(id); if (reply instanceof Error) throw reply; return reply; } } });
  const SRC = `https://yatfa.example.com/warden/agents/${A1}/session`;
  const PART = `yatfa-pane:${A1}`;
  assert.deepEqual(await withWindow(bridge({ ok: true, src: SRC, partition: PART }), () => E.prepareYatfaPane(A1)), { ok: true, src: SRC, partition: PART });
  assert.deepEqual(seen, [A1]);
  for (const reason of ['feature_off', 'not_connected', 'failed']) {
    assert.deepEqual(await withWindow(bridge({ ok: false, reason }), () => E.prepareYatfaPane(A1)), { ok: false, reason });
  }
  for (const odd of [null, undefined, 'x', { ok: true }, { ok: true, src: '' }, { ok: true, src: 7 }, { ok: true, src: SRC }, { ok: true, src: SRC, partition: '' },
    { ok: true, src: SRC, partition: 7 }, { ok: true, src: SRC, partition: `persist:${PART}` }, { ok: true, src: SRC, partition: 'persist:shared' },
    { ok: true, src: SRC, partition: 'yatfa-pane:abc' }, { ok: true, src: SRC, partition: `${PART}x` }, { ok: true, src: SRC, partition: ` ${PART}` }, { ok: false, reason: 'weird' }, { ok: false }, new Error('boom')]) {
    assert.deepEqual(await withWindow(bridge(odd), () => E.prepareYatfaPane(A1)), { ok: false, reason: 'failed' }, String(odd));
  }
});

const agent = (id, name, extra = {}) => ({
  id, name, container_name: `c-${id}`, role: 'worker', project_id: 'p1', project_name: 'Alpha',
  host: { id: 'h', name: 'box' }, running: false, liveness: 'dead', waiting_for_person: false, ...extra,
});
const stateOf = (agents) => L.applyYatfaFrame(L.INITIAL_YATFA_AGENTS, JSON.stringify({ type: 'agents', version: 'v1', projects: [{ id: 'p1', name: 'Alpha', agents }] }));
const render = (state, props) => renderToStaticMarkup(React.createElement(V.YatfaAgentsView, { state, ...props }));
// The agent ROWS' buttons only (the filter controls render buttons too).
const rowButtons = (html) => html.match(/<button[^>]*data-testid="yatfa-agent-[^"]*"/g) ?? [];
const chat = (container) => ({ id: `box:${container}`, key: container, kind: 'yatfa', host: 'box', container, active: true });

test('sidebar: running + unmatched is ONE button to the session pane; matched keeps its terminal button; not-running stays inert', () => {
  const s = stateOf([
    agent(A1, 'unmatched-running', { running: true }),
    agent(A2, 'matched-running', { running: true, container_name: 'm2' }),
    agent(A3, 'stopped', { running: false }),
  ]);
  const html = render(s, { chats: [chat('m2')], onOpenChat: () => {}, filter: { projects: [], roles: [], showStopped: true } });
  assert.equal(rowButtons(html).length, 2);
  assert.match(html, new RegExp(`<button[^>]*title="Open its session"[^>]*data-testid="yatfa-agent-${A1}"`));
  assert.match(html, new RegExp(`<button[^>]*title="Open its terminal"[^>]*data-testid="yatfa-agent-${A2}"`));
  assert.match(html, new RegExp(`<div[^>]*data-testid="yatfa-agent-${A3}"`));
});

test('sidebar: without an open handler, or with a non-UUID agent id, a running row is inert', () => {
  assert.equal(rowButtons(render(stateOf([agent(A1, 'r', { running: true })]), { chats: [] })).length, 0);
  assert.equal(rowButtons(render(stateOf([agent('a1', 'r', { running: true })]), { chats: [], onOpenChat: () => {} })).length, 0);
});

test('sidebar source: the session click opens the yatfa-session pane id through the same onOpenChat', () => {
  const src = read('src/components/sidebar/YatfaAgentsSection.tsx');
  assert.match(src, /onClick=\{\(\) => onOpenChat\(target\.id\)\}/);
  assert.match(src, /resolveYatfaOpen\(a, chat, openWith\)/);
  // WARDEN-2313: the session pane id itself comes from the pure resolver.
  assert.match(read('src/lib/yatfaAgents.ts'), /yatfaSessionPaneId\(agent\.id\)/);
});

test('PaneGrid branches on the helper, closes via onClose only, and the tile gets no token and builds no URL', () => {
  const grid = read('src/components/PaneGrid.tsx');
  assert.match(grid, /const sessionAgentId = parseYatfaSessionPaneId\(t\.id\)/);
  assert.match(grid, /sessionAgentId !== null \? \(\s*<YatfaSessionTile /);
  const i = grid.indexOf('<YatfaSessionTile');
  const tileUse = grid.slice(i, grid.indexOf('/>', i));
  assert.match(tileUse, /onClose=\{\(\) => onClose\(t\.id\)\}/);
  assert.doesNotMatch(tileUse, /onForceKill|onKill|token|src=/);
  assert.match(grid, /useYatfaAgents\(\{ active: hasSessionPane \}\)/);
  assert.match(grid, /yatfaSessionPaneName\(yatfaAgentName\(agentId\)\)/);

  // Comments are prose about the contract (they name tokens and the URL shape); the guard reads code only.
  const tile = read('src/components/YatfaSessionTile.tsx').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.equal((tile.match(/<webview /g) ?? []).length, 1);
  // WARDEN-2297: the partition is an attribute of the web view (a guest joins the session named when it is created),
  // taken from the prepare state, before src, and never built in the renderer.
  assert.match(tile, /<webview partition=\{state\.partition\} src=\{state\.src\}/);
  assert.doesNotMatch(tile, /yatfa-pane:|persist:/);
  assert.match(tile, /prepareYatfaPane\(agentId\)/);
  assert.doesNotMatch(tile, /token|Authorization|\/warden\/agents|https?:\/\/|api\/kill|fetch\(/i);
  assert.doesNotMatch(tile, /allowpopups|preload|nodeintegration/i);
  assert.deepEqual(tile.match(/\bpartition\b[^,}]*/g).map((x) => x.trim()), ['partition: string', 'partition: r.partition', 'partition={state.partition'], 'every partition use is a pass-through of the prepare result');
});

test('<webview is rendered only by YatfaSessionTile; a close never reaches /api/kill', () => {
  const found = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(tsx?|jsx?)$/.test(e.name) && readFileSync(p, 'utf8').includes('<webview')) found.push(e.name);
    }
  };
  walk(resolve(__dirname, 'src'));
  assert.deepEqual(found, ['YatfaSessionTile.tsx']);
});
