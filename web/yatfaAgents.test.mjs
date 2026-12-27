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
  '@/components/StatusDot': './statusDot.mjs',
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
writeFileSync(join(tmpDir, 'statusDot.mjs'), `import { createElement as h } from 'react';
export function StatusDot(p) { return h('i', { 'data-dot': '1', 'data-tone': p.tone, 'data-label': p.label }); }\n`);
await load('src/components/sidebar/YatfaAgentsSection.tsx', 'YatfaAgentsSection.mjs');

const L = await import(join(tmpDir, 'yatfaAgents.mjs'));
const V = await import(join(tmpDir, 'YatfaAgentsSection.mjs'));
const { applyYatfaFrame, groupYatfaProjects, INITIAL_YATFA_AGENTS, ACCESS_ENDED_LINE } = L;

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

test('markup: two projects render two groups with counts, running and waiting markers', () => {
  const html = render(applyYatfaFrame(INITIAL_YATFA_AGENTS, agentsFrame(TWO)));
  assert.match(html, /data-testid="yatfa-project-p1"/);
  assert.match(html, /data-testid="yatfa-project-p2"/);
  assert.ok(html.indexOf('yatfa-project-p1') < html.indexOf('yatfa-project-p2'));
  assert.match(html, />3 agents</);
  assert.match(html, /Alpha<\/span><span class="flex-none">2</);
  assert.equal((html.match(/waiting for you/g) ?? []).length, 1);
  assert.equal((html.match(/data-label="running"/g) ?? []).length, 2);
  assert.equal((html.match(/data-label="not running"/g) ?? []).length, 1);
  assert.doesNotMatch(html, /null/);
  assert.doesNotMatch(html, /<button|onclick/i);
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
  const html = render(s, { chats, onOpenChat: () => {} });
  assert.equal((html.match(/data-testid="yatfa-agent-a1"/g) ?? []).length, 1);
  assert.equal((html.match(/data-testid="yatfa-agent-a2"/g) ?? []).length, 1);
  assert.equal((html.match(/<button/g) ?? []).length, 1);
  assert.match(html, /<button[^>]*title="Open its terminal"[^>]*data-testid="yatfa-agent-a1"/);
  assert.match(html, /<div[^>]*data-testid="yatfa-agent-a2"/);
  assert.match(html, />acme-worker-2</);
});

test('markup: without chats or an open handler no row is a button', () => {
  const s = applyYatfaFrame(INITIAL_YATFA_AGENTS, agentsFrame(ONE));
  assert.doesNotMatch(render(s), /<button/);
  assert.doesNotMatch(render(s, { chats: [chat('box-a', 'acme-worker-2')] }), /<button/);
});

test('the click calls onOpenChat with the matched chat key || id', () => {
  const src = readFileSync(resolve(__dirname, 'src/components/sidebar/YatfaAgentsSection.tsx'), 'utf8');
  assert.match(src, /onClick=\{\(\) => onOpenChat\(chat\.key \|\| chat\.id\)\}/);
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
