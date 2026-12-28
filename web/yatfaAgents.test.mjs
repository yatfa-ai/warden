// yatfa agents in the sidebar (WARDEN-2274): the pure reducer + grouping
// (src/lib/yatfaAgents.ts), the section markup (YatfaAgentsSection.tsx's
// YatfaAgentsView) and source guards for the gating (ChatSidebar + the hook).
//
// No DOM runner in this repo: like agentGroups.test.mjs the REAL TSX is loaded via
// Vite's OXC transform into a tmp dir under web/, `@/...` specifiers are rewritten,
// and only the leaf (StatusDot) and the feed hook are stubbed.
//
// Run: node --test yatfaAgents.test.mjs   (from web/)
import { transformWithOxc } from 'vite';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const __dirname = dirname(fileURLToPath(import.meta.url));
const tmpDir = mkdtempSync(join(__dirname, '.tmp-yatfaagents-test-'));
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
writeFileSync(join(tmpDir, 'useYatfaAgents.mjs'), 'export function useYatfaAgents() { throw new Error("hook not under test"); }\n');
writeFileSync(join(tmpDir, 'uiStoreStub.mjs'), 'export function useYatfaAgentFilter() { throw new Error("store hook not under test"); }\nexport function useSetYatfaAgentFilter() { throw new Error("store hook not under test"); }\nexport function useYatfaOpenWith() { throw new Error("store hook not under test"); }\nexport function useSetYatfaOpenWith() { throw new Error("store hook not under test"); }\n');
writeFileSync(join(tmpDir, 'statusDot.mjs'), `import { createElement as h } from 'react';
export function StatusDot(p) { return h('i', { 'data-dot': '1', 'data-tone': p.tone, 'data-label': p.label }); }\n`);
// The ui primitives are Radix wrappers (portals, no DOM here): stubbed as plain
// elements, with the dropdown content always rendered so its options are assertable.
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
const V = await import(join(tmpDir, 'YatfaAgentsSection.mjs'));
const { applyYatfaFrame, groupYatfaProjects, INITIAL_YATFA_AGENTS, ACCESS_ENDED_LINE, DEFAULT_YATFA_AGENT_FILTER } = L;

const agent = (id, name, extra = {}) => ({
  id, name, container_name: `c-${id}`, role: 'worker', project_id: 'p1', project_name: 'Alpha',
  host: { id: 'h', name: 'box' }, running: false, liveness: 'dead', waiting_for_person: false, ...extra,
});
const frame = (obj) => JSON.stringify(obj);
const agentsFrame = (projects, version = 'v1') => frame({ type: 'agents', version, projects });
const TWO = [
  { id: 'p2', name: 'beta', prefix: 'BET', agents: [agent('a3', 'zed', { project_id: 'p2', project_name: 'beta', running: true })] },
  { id: 'p1', name: 'Alpha', prefix: 'ALP', agents: [
    agent('a2', 'worker-b', { waiting_for_person: true }),
    agent('a1', 'worker-a', { running: true, role: null }),
  ] },
];

test('agents frame replaces the project list and records the version', () => {
  const s1 = applyYatfaFrame(INITIAL_YATFA_AGENTS, agentsFrame(TWO, 'v1'));
  assert.equal(s1.version, 'v1');
  assert.equal(s1.projects.length, 2);
  const s2 = applyYatfaFrame(s1, agentsFrame([TWO[0]], 'v2'));
  assert.equal(s2.version, 'v2');
  assert.deepEqual(s2.projects.map((p) => p.id), ['p2']);
});

test('state frame records the connection state and keeps the list', () => {
  const s1 = applyYatfaFrame(INITIAL_YATFA_AGENTS, agentsFrame(TWO));
  const s2 = applyYatfaFrame(s1, frame({ type: 'state', state: 'reconnecting' }));
  assert.equal(s2.connection, 'reconnecting');
  assert.equal(s2.projects.length, 2);
});

test('ended access_ended keeps the credential-free message and the list; disconnected clears it', () => {
  const s1 = applyYatfaFrame(INITIAL_YATFA_AGENTS, agentsFrame(TWO));
  const s2 = applyYatfaFrame(s1, frame({ type: 'ended', state: 'access_ended', message: 'Your access ended.' }));
  assert.deepEqual(s2.ended, { state: 'access_ended', message: 'Your access ended.' });
  assert.equal(s2.connection, 'ended');
  assert.equal(s2.projects.length, 2);
  const s3 = applyYatfaFrame(s1, frame({ type: 'ended', state: 'disconnected', message: 'Disconnected.' }));
  assert.deepEqual(s3.projects, []);
  assert.equal(s3.ended.state, 'disconnected');
  assert.equal(s3.version, null);
});

test('malformed JSON, unknown types and bad bodies are ignored without throwing', () => {
  const s1 = applyYatfaFrame(INITIAL_YATFA_AGENTS, agentsFrame(TWO));
  for (const bad of ['{nope', '', 'null', '[]', '"x"', 42, null, undefined,
    frame({ type: 'mystery' }), frame({ type: 'agents', projects: [] }), frame({ type: 'agents', version: 'v', projects: 'x' }),
    frame({ type: 'state' })]) {
    assert.equal(applyYatfaFrame(s1, bad), s1, `ignored: ${String(bad)}`);
  }
});

test('the reducer drops agents/projects without an id or name instead of throwing', () => {
  const s = applyYatfaFrame(INITIAL_YATFA_AGENTS, agentsFrame([
    { id: 'p1', name: 'A', agents: [agent('a1', 'ok'), { id: 'x' }, null, agent('', 'noid')] },
    { name: 'no id', agents: [] }, 'junk',
  ]));
  assert.equal(s.projects.length, 1);
  assert.deepEqual(s.projects[0].agents.map((a) => a.id), ['a1']);
});

test('grouping: two projects ordered by name A→Z, agents by name, counts per group', () => {
  const s = applyYatfaFrame(INITIAL_YATFA_AGENTS, agentsFrame(TWO));
  const groups = groupYatfaProjects(s.projects);
  assert.deepEqual(groups.map((g) => g.name), ['Alpha', 'beta']);
  assert.deepEqual(groups[0].agents.map((a) => a.name), ['worker-a', 'worker-b']);
  assert.equal(groups[1].agents.length, 1);
  assert.equal(groups[0].agents[0].role, null);
  assert.equal(groups[0].agents[1].waitingForPerson, true);
  assert.equal(groups[0].agents[0].running, true);
});

test('grouping: ties on name break on id', () => {
  const s = applyYatfaFrame(INITIAL_YATFA_AGENTS, agentsFrame([
    { id: 'pb', name: 'Same', agents: [agent('a1', 'x', { project_id: 'pb', project_name: 'Same' })] },
    { id: 'pa', name: 'Same', agents: [agent('a2', 'y', { project_id: 'pa', project_name: 'Same' })] },
  ]));
  assert.deepEqual(groupYatfaProjects(s.projects).map((g) => g.id), ['pa', 'pb']);
});

test('grouping: an agent with no project goes to a trailing "Other" group, never dropped', () => {
  const s = applyYatfaFrame(INITIAL_YATFA_AGENTS, agentsFrame([
    { id: 'p0', name: 'Aardvark', agents: [agent('n1', 'loose', { project_id: null, project_name: null })] },
    ...TWO,
  ]));
  const groups = groupYatfaProjects(s.projects);
  assert.deepEqual(groups.map((g) => g.name), ['Alpha', 'beta', 'Other']);
  assert.equal(groups[2].id, null);
  assert.deepEqual(groups[2].agents.map((a) => a.id), ['n1']);
});

const render = (state, props = {}) => renderToStaticMarkup(React.createElement(V.YatfaAgentsView, { state, ...props }));
const ALL = { ...DEFAULT_YATFA_AGENT_FILTER, showStopped: true };
// Only the agent ROWS' buttons, not the filter controls'.
const rowButtons = (html) => html.match(/<button[^>]*data-testid="yatfa-agent-[^"]*"/g) ?? [];

test('markup: two projects render two groups with counts, running and waiting markers', () => {
  const html = render(applyYatfaFrame(INITIAL_YATFA_AGENTS, agentsFrame(TWO)), { filter: ALL });
  assert.match(html, /data-testid="yatfa-project-p1"/);
  assert.match(html, /data-testid="yatfa-project-p2"/);
  assert.ok(html.indexOf('yatfa-project-p1') < html.indexOf('yatfa-project-p2'));
  assert.match(html, />3 agents</);
  assert.match(html, /Alpha<\/span><span class="flex-none">2</);
  assert.equal((html.match(/waiting for you/g) ?? []).length, 1);
  assert.equal((html.match(/data-label="running"/g) ?? []).length, 2);
  assert.equal((html.match(/data-label="not running"/g) ?? []).length, 1);
  assert.doesNotMatch(html, /null/);
  assert.equal(rowButtons(html).length, 0);
  assert.doesNotMatch(html, /onclick/i);
});

test('reducer carries containerName/hostName and tolerates a missing or odd host', () => {
  const s = applyYatfaFrame(INITIAL_YATFA_AGENTS, agentsFrame([{ id: 'p1', name: 'A', agents: [
    agent('a1', 'one', { container_name: 'acme-worker-2', host: { id: 'h', name: 'Box' } }),
    agent('a2', 'two', { container_name: undefined, host: undefined }),
    agent('a3', 'three', { host: 'nope' }),
    agent('a4', 'four', { host: { id: 'h' }, container_name: 7 }),
  ] }]));
  const [a1, a2, a3, a4] = s.projects[0].agents;
  assert.equal(a1.containerName, 'acme-worker-2');
  assert.equal(a1.hostName, 'Box');
  assert.deepEqual([a2.containerName, a2.hostName], [null, null]);
  assert.equal(a3.hostName, null);
  assert.deepEqual([a4.containerName, a4.hostName], [null, null]);
  assert.equal(groupYatfaProjects(s.projects)[0].agents.find((a) => a.id === 'a1').containerName, 'acme-worker-2');
});

const chat = (host, container, extra = {}) => ({ id: `${host}:${container}`, key: container, kind: 'yatfa', host, container, active: true, ...extra });
const ag = (containerName, hostName = null) => ({ containerName, hostName });

test('matcher: a unique container match wins, whatever the host', () => {
  const c = chat('(local)', 'acme-worker-2');
  assert.equal(L.matchYatfaAgentToChat(ag('acme-worker-2', 'Laptop'), [chat('h', 'other'), c]), c);
  assert.equal(L.matchYatfaAgentToChat(ag('acme-worker-2'), [c]), c);
});

test('matcher: the same container on two hosts is resolved by host name, case-insensitively', () => {
  const a = chat('Box-A', 'acme-worker-2');
  const b = chat('box-b', 'acme-worker-2');
  assert.equal(L.matchYatfaAgentToChat(ag('acme-worker-2', 'box-a'), [a, b]), a);
  assert.equal(L.matchYatfaAgentToChat(ag('acme-worker-2', 'BOX-B'), [a, b]), b);
});

test('matcher: two hosts that cannot be told apart give no match', () => {
  const a = chat('box-a', 'acme-worker-2');
  const b = chat('box-b', 'acme-worker-2');
  assert.equal(L.matchYatfaAgentToChat(ag('acme-worker-2', 'elsewhere'), [a, b]), null);
  assert.equal(L.matchYatfaAgentToChat(ag('acme-worker-2', null), [a, b]), null);
  assert.equal(L.matchYatfaAgentToChat(ag('acme-worker-2', 'box-a'), [a, chat('BOX-A', 'acme-worker-2', { id: 'dup' })]), null);
});

test('matcher: null container, no candidate, and non-yatfa chats give no match', () => {
  assert.equal(L.matchYatfaAgentToChat(ag(null, 'box'), [chat('box', 'x')]), null);
  assert.equal(L.matchYatfaAgentToChat(ag('x'), []), null);
  assert.equal(L.matchYatfaAgentToChat(ag('x'), [chat('box', 'x', { kind: 'tmux' }), chat('box', 'x', { kind: undefined })]), null);
});

test('matcher: a stopped chat still matches', () => {
  const c = chat('box', 'x', { active: false });
  assert.equal(L.matchYatfaAgentToChat(ag('x'), [c]), c);
});

const ONE = [{ id: 'p1', name: 'Alpha', agents: [
  agent('a1', 'acme-worker-2', { container_name: 'acme-worker-2', host: { id: 'h', name: 'box-a' } }),
  agent('a2', 'acme-worker-3', { container_name: 'acme-worker-3', host: { id: 'h', name: 'nowhere' } }),
] }];

test('markup: a matched row is ONE button wired to the open path; an unmatched row stays inert', () => {
  const s = applyYatfaFrame(INITIAL_YATFA_AGENTS, agentsFrame(ONE));
  const chats = [chat('box-a', 'acme-worker-2'), chat('box-a', 'acme-worker-3'), chat('box-b', 'acme-worker-3')];
  const html = render(s, { chats, onOpenChat: () => {}, filter: ALL });
  assert.equal((html.match(/data-testid="yatfa-agent-a1"/g) ?? []).length, 1);
  assert.equal((html.match(/data-testid="yatfa-agent-a2"/g) ?? []).length, 1);
  assert.equal(rowButtons(html).length, 1);
  assert.match(html, /<button[^>]*title="Open its terminal"[^>]*data-testid="yatfa-agent-a1"/);
  assert.match(html, /<div[^>]*data-testid="yatfa-agent-a2"/);
  assert.match(html, />acme-worker-2</);
});

test('markup: without chats or an open handler no row is a button', () => {
  const s = applyYatfaFrame(INITIAL_YATFA_AGENTS, agentsFrame(ONE));
  assert.equal(rowButtons(render(s, { filter: ALL })).length, 0);
  assert.equal(rowButtons(render(s, { filter: ALL, chats: [chat('box-a', 'acme-worker-2')] })).length, 0);
});

test('the click calls onOpenChat with the resolved target (the matched chat key || id under the default pref)', () => {
  const src = readFileSync(resolve(__dirname, 'src/components/sidebar/YatfaAgentsSection.tsx'), 'utf8');
  assert.match(src, /onClick=\{\(\) => onOpenChat\(target\.id\)\}/);
  assert.match(src, /resolveYatfaOpen\(a, chat, openWith\)/);
  const cs = readFileSync(resolve(__dirname, 'src/components/ChatSidebar.tsx'), 'utf8');
  assert.match(cs, /<YatfaAgentsSection chats=\{chats\} onOpenChat=\{onOpenChat\} \/>/);
});

test('markup: access_ended shows the one line and no rows', () => {
  const s1 = applyYatfaFrame(INITIAL_YATFA_AGENTS, agentsFrame(TWO));
  const html = render(applyYatfaFrame(s1, frame({ type: 'ended', state: 'access_ended', message: 'x@y.z lost access' })));
  assert.match(html, new RegExp(ACCESS_ENDED_LINE));
  assert.doesNotMatch(html, /data-testid="yatfa-agent-/);
  assert.doesNotMatch(html, /lost access/);
});

test('markup: nothing renders for an empty list (and after disconnect)', () => {
  assert.equal(render(INITIAL_YATFA_AGENTS), '');
  const s = applyYatfaFrame(applyYatfaFrame(INITIAL_YATFA_AGENTS, agentsFrame(TWO)), frame({ type: 'ended', state: 'disconnected', message: 'm' }));
  assert.equal(render(s), '');
});

test('markup: reconnecting keeps the rows and says so', () => {
  const html = render(applyYatfaFrame(INITIAL_YATFA_AGENTS, agentsFrame(TWO)), { reconnecting: true });
  assert.match(html, /reconnecting…/);
  assert.match(html, /data-testid="yatfa-agent-a1"/);
});

test('source guard: ChatSidebar mounts the section only behind the yatfaAgents switch', () => {
  const src = readFileSync(resolve(__dirname, 'src/components/ChatSidebar.tsx'), 'utf8');
  assert.match(src, /yatfaAgents: yatfaAgentsOn/);
  assert.match(src, /\{yatfaAgentsOn && <YatfaAgentsSection /);
  assert.equal((src.match(/<YatfaAgentsSection/g) ?? []).length, 1);
});

test('source guard: the hook opens its EventSource only when enabled, closes it, and stops after ended', () => {
  const src = readFileSync(resolve(__dirname, 'src/lib/useYatfaAgents.ts'), 'utf8');
  assert.match(src, /useFeature\('yatfaAgents'\)/);
  assert.equal((src.match(/new EventSource\(/g) ?? []).length, 1);
  assert.ok(src.indexOf('if (!enabled) return undefined;') < src.indexOf('new EventSource('), 'the off-guard precedes the only EventSource');
  assert.match(src, /if \(name === 'ended'\) \{ done = true; es\.close\(\); \}/);
  assert.match(src, /source\?\.close\(\)/);
  assert.match(src, /\/api\/yatfa\/agents\/stream/);
});

// ---- filter (WARDEN-2303) ---------------------------------------------------

// 2 projects, 5 agents, 2 stopped: Alpha{a1 worker run, a2 worker stop, a3 reviewer run}, Beta{b1 worker run, b2 null-role stop}.
const FIVE = [
  { id: 'pa', name: 'Alpha', agents: [
    agent('a1', 'a-one', { project_id: 'pa', project_name: 'Alpha', running: true }),
    agent('a2', 'a-two', { project_id: 'pa', project_name: 'Alpha', running: false }),
    agent('a3', 'a-three', { project_id: 'pa', project_name: 'Alpha', running: true, role: 'reviewer' }),
  ] },
  { id: 'pb', name: 'Beta', agents: [
    agent('b1', 'b-one', { project_id: 'pb', project_name: 'Beta', running: true }),
    agent('b2', 'b-two', { project_id: 'pb', project_name: 'Beta', running: false, role: null }),
  ] },
];
const fiveState = applyYatfaFrame(INITIAL_YATFA_AGENTS, agentsFrame(FIVE));
const fiveGroups = groupYatfaProjects(fiveState.projects);
const ids = (groups) => groups.flatMap((g) => g.agents.map((a) => a.id));
const flt = (extra) => ({ ...DEFAULT_YATFA_AGENT_FILTER, ...extra });

test('filter: the default hides stopped agents; showStopped reveals them', () => {
  assert.deepEqual(ids(L.filterYatfaGroups(fiveGroups, DEFAULT_YATFA_AGENT_FILTER)), ['a1', 'a3', 'b1']);
  assert.deepEqual(ids(L.filterYatfaGroups(fiveGroups, flt({ showStopped: true }))), ['a1', 'a3', 'a2', 'b1', 'b2']);
  assert.equal(DEFAULT_YATFA_AGENT_FILTER.showStopped, false);
  assert.equal(L.isYatfaFilterActive(DEFAULT_YATFA_AGENT_FILTER), false);
});

test('filter: project, type and their AND combination', () => {
  const all = { showStopped: true };
  assert.deepEqual(ids(L.filterYatfaGroups(fiveGroups, flt({ ...all, projects: ['pa'] }))), ['a1', 'a3', 'a2']);
  assert.deepEqual(ids(L.filterYatfaGroups(fiveGroups, flt({ ...all, roles: ['worker'] }))), ['a1', 'a2', 'b1']);
  assert.deepEqual(ids(L.filterYatfaGroups(fiveGroups, flt({ ...all, projects: ['pa'], roles: ['worker'] }))), ['a1', 'a2']);
  assert.deepEqual(ids(L.filterYatfaGroups(fiveGroups, flt({ projects: ['pa'], roles: ['worker'] }))), ['a1']);
  assert.deepEqual(ids(L.filterYatfaGroups(fiveGroups, flt({ projects: ['pa', 'pb'], roles: ['reviewer', 'worker'] }))), ['a1', 'a3', 'b1']);
  assert.equal(L.isYatfaFilterActive(flt({ roles: ['worker'] })), true);
  assert.equal(L.isYatfaFilterActive(flt({ showStopped: true })), true);
});

test('filter: a group left empty is dropped; an unmatched combination is empty', () => {
  assert.deepEqual(L.filterYatfaGroups(fiveGroups, flt({ roles: ['reviewer'] })).map((g) => g.id), ['pa']);
  assert.deepEqual(L.filterYatfaGroups(fiveGroups, flt({ projects: ['pb'], roles: ['reviewer'] })), []);
});

test('filter: the "Other" group is selectable by its sentinel id', () => {
  const s = applyYatfaFrame(INITIAL_YATFA_AGENTS, agentsFrame([
    { id: 'p0', name: 'Aardvark', agents: [agent('n1', 'loose', { project_id: null, project_name: null, running: true })] },
    ...FIVE,
  ]));
  const groups = groupYatfaProjects(s.projects);
  const opts = L.yatfaFilterOptions(groups);
  assert.ok(opts.projects.some((p) => p.id === L.OTHER_PROJECT_FILTER_ID && p.name === 'Other' && p.count === 1));
  assert.deepEqual(ids(L.filterYatfaGroups(groups, flt({ projects: [L.OTHER_PROJECT_FILTER_ID] }))), ['n1']);
});

test('filter: a null-role agent is hidden once a type is selected', () => {
  assert.ok(ids(L.filterYatfaGroups(fiveGroups, flt({ showStopped: true }))).includes('b2'));
  assert.ok(!ids(L.filterYatfaGroups(fiveGroups, flt({ showStopped: true, roles: ['worker', 'reviewer'] }))).includes('b2'));
});

test('filter: a vanished selected project or type is ignored instead of emptying the list', () => {
  assert.deepEqual(ids(L.filterYatfaGroups(fiveGroups, flt({ projects: ['gone'] }))), ['a1', 'a3', 'b1']);
  assert.deepEqual(ids(L.filterYatfaGroups(fiveGroups, flt({ roles: ['ghost'] }))), ['a1', 'a3', 'b1']);
  assert.deepEqual(ids(L.filterYatfaGroups(fiveGroups, flt({ projects: ['gone', 'pb'] }))), ['b1']);
});

test('filter options come from ALL agents, whatever is selected or running', () => {
  const opts = L.yatfaFilterOptions(fiveGroups);
  assert.deepEqual(opts.projects, [{ id: 'pa', name: 'Alpha', count: 3 }, { id: 'pb', name: 'Beta', count: 2 }]);
  assert.deepEqual(opts.roles, [{ role: 'reviewer', count: 1 }, { role: 'worker', count: 3 }]);
});

test('markup: the default shows the 3 running rows, "3 of 5 agents", and the controls', () => {
  const html = render(fiveState);
  assert.deepEqual([...html.matchAll(/data-testid="(yatfa-agent-[a-z0-9]+)"/g)].map((m) => m[1]), ['yatfa-agent-a1', 'yatfa-agent-a3', 'yatfa-agent-b1']);
  assert.match(html, />3 of 5 agents</);
  assert.match(html, /data-testid="yatfa-filter-show-stopped"[^>]*>|role="switch" aria-checked="false"/);
  assert.match(html, /data-testid="yatfa-filter-projects"/);
  assert.match(html, /data-testid="yatfa-filter-roles"/);
  assert.doesNotMatch(html, /data-testid="yatfa-no-match"|data-testid="yatfa-no-running"/);
});

test('markup: showStopped lists all 5 and the count is plain "5 agents"', () => {
  const html = render(fiveState, { filter: ALL });
  assert.equal((html.match(/data-testid="yatfa-agent-/g) ?? []).length, 5);
  assert.match(html, />5 agents</);
  assert.match(html, /role="switch" aria-checked="true"/);
});

test('markup: project A + type worker shows exactly the matching rows and group counts', () => {
  const html = render(fiveState, { filter: flt({ projects: ['pa'], roles: ['worker'], showStopped: true }) });
  assert.deepEqual([...html.matchAll(/data-testid="(yatfa-agent-[a-z0-9]+)"/g)].map((m) => m[1]), ['yatfa-agent-a1', 'yatfa-agent-a2']);
  assert.doesNotMatch(html, /data-testid="yatfa-project-pb"/);
  assert.match(html, />2 of 5 agents</);
  assert.match(html, /Projects · 1/);
  assert.match(html, /Types · 1/);
});

test('markup: an all-stopped account still renders the controls and "No running agents"', () => {
  const s = applyYatfaFrame(INITIAL_YATFA_AGENTS, agentsFrame([{ id: 'p1', name: 'Alpha', agents: [agent('a1', 'x'), agent('a2', 'y')] }]));
  const html = render(s);
  assert.match(html, /data-testid="yatfa-no-running"[^>]*>No running agents</);
  assert.match(html, /data-testid="yatfa-filter-show-stopped"/);
  assert.doesNotMatch(html, /data-testid="yatfa-agent-/);
  assert.doesNotMatch(html, /yatfa-no-match/);
  assert.match(render(s, { filter: ALL }), /data-testid="yatfa-agent-a1"/);
});

test('markup: a filter matching nothing shows one line and a Clear filter button that resets to the default', () => {
  let got = null;
  const html = render(fiveState, { filter: flt({ projects: ['pb'], roles: ['reviewer'] }), onFilterChange: (f) => { got = f; } });
  assert.equal((html.match(/No agents match this filter/g) ?? []).length, 1);
  assert.match(html, /<button[^>]*data-testid="yatfa-filter-clear"[^>]*>Clear filter</);
  assert.doesNotMatch(html, /yatfa-no-running|data-testid="yatfa-agent-/);
  // The button's handler is the reset (rendered output carries no handlers; walk the element tree).
  const tree = V.YatfaAgentsView({ state: fiveState, filter: flt({ projects: ['pb'], roles: ['reviewer'] }), onFilterChange: (f) => { got = f; } });
  const find = (n) => {
    if (Array.isArray(n)) return n.map(find).find(Boolean);
    if (!n || typeof n !== 'object' || !n.props) return null;
    return n.props['data-testid'] === 'yatfa-filter-clear' ? n : find(n.props.children);
  };
  find(tree).props.onClick();
  assert.deepEqual(got, DEFAULT_YATFA_AGENT_FILTER);
});

test('markup: access_ended keeps precedence — no controls, no rows', () => {
  const html = render(applyYatfaFrame(fiveState, frame({ type: 'ended', state: 'access_ended', message: 'x' })), { filter: ALL });
  assert.match(html, new RegExp(ACCESS_ENDED_LINE));
  assert.doesNotMatch(html, /yatfa-agents-filter|data-testid="yatfa-agent-/);
});

test('rows under the filter: Docker-matched stopped agent appears only after Show stopped; session pane and inert rows hold', () => {
  const s = applyYatfaFrame(INITIAL_YATFA_AGENTS, agentsFrame([{ id: 'p1', name: 'Alpha', agents: [
    agent('d1', 'docker-stopped', { container_name: 'c-d1', running: false }),
    agent('11111111-2222-3333-4444-555555555555', 'pane-running', { container_name: null, running: true }),
    agent('r2', 'docker-running', { container_name: 'c-r2', running: true }),
  ] }]));
  const chats = [chat('box', 'c-d1'), chat('box', 'c-r2')];
  const def = render(s, { chats, onOpenChat: () => {} });
  assert.doesNotMatch(def, /yatfa-agent-d1/);
  assert.match(def, /<button[^>]*title="Open its session"[^>]*data-testid="yatfa-agent-11111111-2222-3333-4444-555555555555"/);
  assert.match(def, /<button[^>]*title="Open its terminal"[^>]*data-testid="yatfa-agent-r2"/);
  const all = render(s, { chats, onOpenChat: () => {}, filter: ALL });
  assert.match(all, /<button[^>]*title="Open its terminal"[^>]*data-testid="yatfa-agent-d1"/);
  // A stopped agent with no Docker match stays inert.
  const s2 = applyYatfaFrame(INITIAL_YATFA_AGENTS, agentsFrame([{ id: 'p1', name: 'A', agents: [agent('z1', 'z', { container_name: null, running: false })] }]));
  const z1 = render(s2, { chats, onOpenChat: () => {}, filter: ALL });
  assert.match(z1, /<div[^>]*data-testid="yatfa-agent-z1"/);
  assert.equal(rowButtons(z1).length, 0);
  assert.match(z1, /data-testid="yatfa-agent-z1-why"[^>]*>Not running — nothing to open</);
});

test('markup: a not-openable row says why (title + aria-disabled + notice); openable and read-only rows carry none', () => {
  const s = applyYatfaFrame(INITIAL_YATFA_AGENTS, agentsFrame([{ id: 'p1', name: 'Alpha', agents: [
    agent('z1', 'stopped-none', { container_name: null, running: false }),
    agent('not-a-uuid', 'running-badid', { container_name: null, running: true }),
    agent('d1', 'docker-stopped', { container_name: 'c-d1', running: false }),
    agent(UUID_A, 'pane-running', { container_name: null, running: true }),
  ] }]));
  const chats = [chat('box', 'c-d1')];
  const html = render(s, { chats, onOpenChat: () => {}, filter: ALL });
  // running + non-canonical id: still a non-clickable div, with the no-session notice
  assert.match(html, /<div[^>]*title="No session available for this agent"[^>]*aria-disabled="true"[^>]*data-testid="yatfa-agent-not-a-uuid"/);
  assert.match(html, /data-testid="yatfa-agent-not-a-uuid-why"[^>]*>No session available for this agent</);
  assert.match(html, /<div[^>]*title="Not running — nothing to open"[^>]*data-testid="yatfa-agent-z1"/);
  // openable rows: buttons, no -why element
  assert.doesNotMatch(html, /yatfa-agent-d1-why/);
  assert.doesNotMatch(html, new RegExp(`yatfa-agent-${UUID_A}-why`));
  assert.equal(rowButtons(html).length, 2);
  // read-only render (no handler): nothing added
  const ro = render(s, { filter: ALL });
  assert.doesNotMatch(ro, /-why"/);
  assert.doesNotMatch(ro, /aria-disabled/);
});

test('source guard: explainYatfaNotOpenable has one call site, fed the same target the click uses', () => {
  const src = readFileSync(resolve(__dirname, 'src/components/sidebar/YatfaAgentsSection.tsx'), 'utf8');
  assert.equal((src.match(/explainYatfaNotOpenable\(/g) ?? []).length, 1);
  assert.match(src, /explainYatfaNotOpenable\(a, target\)/);
});

test('source guard: the section reads the filter from the uiStore (WARDEN-2307), the view is controlled', () => {
  const src = readFileSync(resolve(__dirname, 'src/components/sidebar/YatfaAgentsSection.tsx'), 'utf8');
  assert.match(src, /filter=\{filter\}/);
  assert.match(src, /onFilterChange=\{setFilter\}/);
});

// ── a SAVED filter naming ids that no longer exist (WARDEN-2307) ──
// The filter now survives restarts, so it can name a project or type that has
// since vanished. It must never produce an empty list with no explanation.
test('pruneYatfaFilter drops ids that are no longer offered and keeps the rest', () => {
  const opts = L.yatfaFilterOptions(fiveGroups);
  const pruned = L.pruneYatfaFilter(flt({ projects: ['gone', 'pb'], roles: ['ghost', 'worker'], showStopped: true }), opts);
  assert.deepEqual([...pruned.projects], ['pb']);
  assert.deepEqual([...pruned.roles], ['worker']);
  assert.equal(pruned.showStopped, true);
});

test('pruneYatfaFilter returns the SAME object when nothing is stale, and never prunes against an empty feed', () => {
  const f = flt({ projects: ['pa'], roles: ['worker'] });
  assert.equal(L.pruneYatfaFilter(f, L.yatfaFilterOptions(fiveGroups)), f);
  const stale = flt({ projects: ['gone'], roles: ['ghost'] });
  assert.equal(L.pruneYatfaFilter(stale, L.yatfaFilterOptions([])), stale);
});

test('markup: a saved filter naming only a vanished project never yields an empty list without explanation', () => {
  const html = render(fiveState, { filter: flt({ projects: ['gone'], roles: ['ghost'] }) });
  // Pruned view: the stale ids are not a selection, so the default running-only list shows.
  assert.deepEqual([...html.matchAll(/data-testid="(yatfa-agent-[a-z0-9]+)"/g)].map((m) => m[1]), ['yatfa-agent-a1', 'yatfa-agent-a3', 'yatfa-agent-b1']);
  assert.doesNotMatch(html, /Projects · |Types · /);
  assert.doesNotMatch(html, /data-testid="yatfa-no-match"/);
});

test('markup: a stale id beside nothing running shows "No running agents", not a silent empty list', () => {
  const s = applyYatfaFrame(INITIAL_YATFA_AGENTS, agentsFrame([{ id: 'p1', name: 'Alpha', agents: [agent('a1', 'x'), agent('a2', 'y')] }]));
  const html = render(s, { filter: flt({ projects: ['gone'] }) });
  assert.match(html, /data-testid="yatfa-no-running"/);
  assert.doesNotMatch(html, /Projects · /);
});

test('markup: a residual no-match (valid ids, no rows) still offers a working Clear filter', () => {
  // 'pb' + 'reviewer' are both real ids but share no agent: not a stale case, so the row and Clear remain.
  const html = render(fiveState, { filter: flt({ projects: ['pb', 'gone'], roles: ['reviewer'] }) });
  assert.equal((html.match(/No agents match this filter/g) ?? []).length, 1);
  assert.match(html, /data-testid="yatfa-filter-clear"/);
});

test('a picker write from a stale saved filter starts from the pruned selection', () => {
  let got = null;
  const tree = V.YatfaAgentsView({ state: fiveState, filter: flt({ projects: ['gone', 'pa'] }), onFilterChange: (f) => { got = f; } });
  const find = (n) => {
    if (Array.isArray(n)) return n.map(find).find(Boolean);
    if (!n || typeof n !== 'object' || !n.props) return null;
    return n.props['data-testid'] === 'yatfa-filter-show-stopped' ? n : find(n.props.children);
  };
  find(tree).props.onCheckedChange(true);
  assert.deepEqual(got.projects, ['pa']);
  assert.equal(got.showStopped, true);
});

test('YatfaAgentsSection reads the filter from the uiStore, not section-local state', () => {
  const src = readFileSync(resolve(__dirname, 'src/components/sidebar/YatfaAgentsSection.tsx'), 'utf8');
  assert.match(src, /useYatfaAgentFilter\(\)/);
  assert.match(src, /useSetYatfaAgentFilter\(\)/);
  assert.doesNotMatch(src, /useState|Session-only/);
});

// ── "Open with" (WARDEN-2313) ──
const UUID_A = '11111111-2222-3333-4444-555555555555';
const PANE_A = `yatfa-session:${UUID_A}`;
const dchat = { id: 'box:c-x', key: 'c-x' };

test('resolveYatfaOpen: no chat + running → session; no chat + not running → null (either pref)', () => {
  for (const w of ['terminal', 'session']) {
    assert.deepEqual(L.resolveYatfaOpen({ id: UUID_A, running: true }, null, w), { kind: 'session', id: PANE_A });
    assert.equal(L.resolveYatfaOpen({ id: UUID_A, running: false }, null, w), null);
  }
});

test('explainYatfaNotOpenable: null for an open target; not-running and no-session texts for a null target', () => {
  const open = L.resolveYatfaOpen({ id: UUID_A, running: true }, null, 'terminal');
  assert.equal(L.explainYatfaNotOpenable({ id: UUID_A, running: true }, open), null);
  assert.equal(L.explainYatfaNotOpenable({ id: UUID_A, running: true }, { kind: 'terminal', id: 'c-x' }), null);
  const stopped = L.resolveYatfaOpen({ id: UUID_A, running: false }, null, 'terminal');
  assert.equal(L.explainYatfaNotOpenable({ id: UUID_A, running: false }, stopped), 'Not running — nothing to open');
  const badId = L.resolveYatfaOpen({ id: 'nope', running: true }, null, 'terminal');
  assert.equal(badId, null);
  assert.equal(L.explainYatfaNotOpenable({ id: 'nope', running: true }, badId), 'No session available for this agent');
});

test('resolveYatfaOpen: chat + terminal → terminal (key || id), running or not', () => {
  assert.deepEqual(L.resolveYatfaOpen({ id: UUID_A, running: true }, dchat, 'terminal'), { kind: 'terminal', id: 'c-x' });
  assert.deepEqual(L.resolveYatfaOpen({ id: UUID_A, running: false }, dchat, 'terminal'), { kind: 'terminal', id: 'c-x' });
  assert.deepEqual(L.resolveYatfaOpen({ id: UUID_A, running: true }, { id: 'box:c-y' }, 'terminal'), { kind: 'terminal', id: 'box:c-y' });
});

test('resolveYatfaOpen: chat + session + running → session; chat + session + NOT running → terminal', () => {
  assert.deepEqual(L.resolveYatfaOpen({ id: UUID_A, running: true }, dchat, 'session'), { kind: 'session', id: PANE_A });
  assert.deepEqual(L.resolveYatfaOpen({ id: UUID_A, running: false }, dchat, 'session'), { kind: 'terminal', id: 'c-x' });
});

test('resolveYatfaOpen: an agent id that is not a UUID has no Session pane — terminal when matched, else null', () => {
  assert.deepEqual(L.resolveYatfaOpen({ id: 'r2', running: true }, dchat, 'session'), { kind: 'terminal', id: 'c-x' });
  assert.equal(L.resolveYatfaOpen({ id: 'r2', running: true }, null, 'session'), null);
});

test('resolveYatfaOpen composes with the matcher: an unresolvable tie (no match) falls to the session pane, a null containerName too', () => {
  const tied = [chat('h1', 'c-t'), chat('h2', 'c-t')];
  const a = { id: UUID_A, containerName: 'c-t', hostName: 'nowhere', running: true };
  assert.equal(L.matchYatfaAgentToChat(a, tied), null);
  assert.deepEqual(L.resolveYatfaOpen(a, L.matchYatfaAgentToChat(a, tied), 'terminal'), { kind: 'session', id: PANE_A });
  const nc = { id: UUID_A, containerName: null, hostName: null, running: true };
  assert.deepEqual(L.resolveYatfaOpen(nc, L.matchYatfaAgentToChat(nc, tied), 'session'), { kind: 'session', id: PANE_A });
});

const bothState = applyYatfaFrame(INITIAL_YATFA_AGENTS, agentsFrame([{ id: 'p1', name: 'Alpha', agents: [
  agent(UUID_A, 'both', { container_name: 'c-both', running: true }),
] }]));
const bothChats = [chat('box', 'c-both')];

test('markup: pref terminal (default) keeps a matched running row on "Open its terminal"; the control is shown with Terminal pressed', () => {
  const html = render(bothState, { chats: bothChats, onOpenChat: () => {} });
  assert.match(html, new RegExp(`<button[^>]*title="Open its terminal"[^>]*data-testid="yatfa-agent-${UUID_A}"`));
  assert.match(html, /data-testid="yatfa-open-with"/);
  assert.match(html, /<button[^>]*aria-pressed="true"[^>]*data-testid="yatfa-open-with-terminal"/);
  assert.match(html, /<button[^>]*aria-pressed="false"[^>]*data-testid="yatfa-open-with-session"/);
});

test('markup: pref session makes a matched running row render "Open its session"', () => {
  const html = render(bothState, { chats: bothChats, onOpenChat: () => {}, openWith: 'session' });
  assert.match(html, new RegExp(`<button[^>]*title="Open its session"[^>]*data-testid="yatfa-agent-${UUID_A}"`));
  assert.doesNotMatch(html, /Open its terminal/);
  assert.match(html, /<button[^>]*aria-pressed="true"[^>]*data-testid="yatfa-open-with-session"/);
});

test('markup: a click opens the resolved target through onOpenChat only (terminal key, or the session pane id)', () => {
  const find = (n, id) => {
    if (Array.isArray(n)) return n.map((c) => find(c, id)).find(Boolean);
    if (!n || typeof n !== 'object' || !n.props) return null;
    return n.props['data-testid'] === id ? n : find(n.props.children, id);
  };
  for (const [openWith, expected] of [['terminal', 'c-both'], ['session', PANE_A]]) {
    const opened = [];
    const tree = V.YatfaAgentsView({ state: bothState, chats: bothChats, onOpenChat: (id) => opened.push(id), openWith });
    find(tree, `yatfa-agent-${UUID_A}`).props.onClick();
    assert.deepEqual(opened, [expected], openWith);
  }
});

test('markup: a stopped matched agent still opens its terminal under pref session', () => {
  const s = applyYatfaFrame(INITIAL_YATFA_AGENTS, agentsFrame([{ id: 'p1', name: 'Alpha', agents: [
    agent(UUID_A, 'stopped', { container_name: 'c-both', running: false }),
  ] }]));
  const html = render(s, { chats: bothChats, onOpenChat: () => {}, openWith: 'session', filter: ALL });
  assert.match(html, new RegExp(`<button[^>]*title="Open its terminal"[^>]*data-testid="yatfa-agent-${UUID_A}"`));
  // No running agent has both ways to open, so the choice is not offered.
  assert.doesNotMatch(html, /yatfa-open-with/);
});

test('markup: the control is hidden when no listed running agent has a Docker match, or when rows cannot open', () => {
  assert.doesNotMatch(render(bothState, { chats: [], onOpenChat: () => {} }), /yatfa-open-with/);
  assert.doesNotMatch(render(bothState, { chats: bothChats }), /yatfa-open-with/);
  // A matched agent filtered out of the list does not count.
  const two = applyYatfaFrame(INITIAL_YATFA_AGENTS, agentsFrame([{ id: 'p1', name: 'Alpha', agents: [
    agent(UUID_A, 'both', { container_name: 'c-both', running: true }),
    agent('22222222-2222-3333-4444-555555555555', 'plain', { container_name: null, running: true, role: 'reviewer' }),
  ] }]));
  assert.match(render(two, { chats: bothChats, onOpenChat: () => {}, filter: flt({ roles: ['worker'] }) }), /yatfa-open-with/);
  assert.doesNotMatch(render(two, { chats: bothChats, onOpenChat: () => {}, filter: flt({ roles: ['reviewer'] }) }), /yatfa-open-with/);
});

test('markup: the control\'s buttons call onOpenWithChange with the chosen value', () => {
  const find = (n, id) => {
    if (Array.isArray(n)) return n.map((c) => find(c, id)).find(Boolean);
    if (!n || typeof n !== 'object' || !n.props) return null;
    return n.props['data-testid'] === id ? n : find(n.props.children, id);
  };
  let got = null;
  const tree = V.YatfaAgentsView({ state: bothState, chats: bothChats, onOpenChat: () => {}, onOpenWithChange: (v) => { got = v; } });
  // OpenWithControl is a function component element: expand it by calling its type.
  const ctl = find(tree, 'yatfa-open-with') ?? null;
  assert.equal(ctl, null, 'the control is a component element, not inlined host markup');
  const el = (function walk(n) {
    if (Array.isArray(n)) return n.map(walk).find(Boolean);
    if (!n || typeof n !== 'object' || !n.props) return null;
    return typeof n.type === 'function' && 'onChange' in n.props && 'value' in n.props ? n : walk(n.props.children);
  })(tree);
  assert.ok(el, 'OpenWithControl element present');
  find(el.type(el.props), 'yatfa-open-with-session').props.onClick();
  assert.equal(got, 'session');
});

test('source guard: the section reads the choice from the uiStore (WARDEN-2313)', () => {
  const src = readFileSync(resolve(__dirname, 'src/components/sidebar/YatfaAgentsSection.tsx'), 'utf8');
  assert.match(src, /openWith=\{openWith\}/);
  assert.match(src, /onOpenWithChange=\{setOpenWith\}/);
  assert.match(src, /useYatfaOpenWith\(\)/);
});
