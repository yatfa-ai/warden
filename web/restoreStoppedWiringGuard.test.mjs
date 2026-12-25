// WARDEN-2250 — STATIC SOURCE GUARD for the host view's "Restore all" wiring:
// click → ChatSidebar onRespawnStopped(host) → App respawnStopped →
// POST /api/respawn-stopped. No DOM runner, so the seam is pinned by source
// assertions (precedent: chatCreateSeamGuard.test.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(resolve(dir, 'src', 'App.tsx'), 'utf8');
const sidebar = readFileSync(resolve(dir, 'src', 'components', 'ChatSidebar.tsx'), 'utf8');

test('App posts to /api/respawn-stopped exactly once and passes the host', () => {
  assert.equal(app.split("'/api/respawn-stopped'").length - 1, 1);
  assert.match(app, /postJson\('\/api\/respawn-stopped', \{ host \}\)/);
});

test('App hands respawnStopped to the sidebar as onRespawnStopped', () => {
  assert.match(app, /onRespawnStopped=\{respawnStopped\}/);
});

test('App re-attaches restored panes with the same key respawnChat bumps', () => {
  assert.match(app, /bumpReconnectToken\(chat \? \(chat\.key \|\| chat\.id\) : id\)/);
});

test('sidebar declares the prop and the host view renders the button, counting only respawnable rows', () => {
  assert.match(sidebar, /onRespawnStopped: \(host: string\)/);
  assert.match(sidebar, /c\.kind === 'tmux' && c\.cmd != null\)\.length/);
  assert.match(sidebar, /Restore all \(\$\{restorableCount\}\)/);
  assert.match(sidebar, /onRespawnStopped\(host\)/);
});

test('"Restore all" is wired only in the host view (one stoppedAction use, inside renderHostView)', () => {
  assert.equal(sidebar.split('stoppedAction: ').length - 1, 1);
  const hostView = sidebar.indexOf('const renderHostView');
  const useSite = sidebar.indexOf('stoppedAction: ');
  const nextView = sidebar.indexOf('const render', hostView + 10);
  assert.ok(useSite > hostView && (nextView === -1 || useSite < nextView));
});
