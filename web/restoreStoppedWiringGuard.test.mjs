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

test('App hands the sidebar the REQUEST leg, not respawnStopped, and confirms before posting (WARDEN-2268)', () => {
  assert.match(app, /useConfirmTarget\(respawnStopped\)\s*;/); // ungated: no destructive-actions predicate
  assert.match(app, /request: requestRestoreAll/);
  assert.match(app, /onRespawnStopped=\{requestRestoreAll\}/);
  assert.doesNotMatch(app, /onRespawnStopped=\{respawnStopped\}/);
  // respawnStopped is reachable only via the confirm hook: its mentions are its own definition and the hook argument.
  assert.equal(app.split('respawnStopped').length - 1, 2);
});

test('the restore-all dialog is non-destructive, opens on the target, cancel clears, confirm runs the hook, counts from the full chat list', () => {
  const i = app.indexOf('open={restoreAllHost !== null}');
  assert.ok(i > 0);
  const block = app.slice(i, app.indexOf('/>', i));
  assert.match(block, /onOpenChange=\{\(o\) => \{ if \(!o\) cancelRestoreAll\(\); \}\}/);
  assert.match(block, /onConfirm=\{confirmRestoreAll\}/);
  assert.match(block, /description=\{restoreAllPreview\?\.message\}/);
  assert.match(block, /Restore \$\{/);
  assert.doesNotMatch(block, /destructive/);
  assert.match(app, /describeRestoreAll\(chats, restoreAllHost, Date\.now\(\)\)/);
});

test('the sidebar busy state is driven by the real POST leg, not the request leg (WARDEN-2268)', () => {
  const i = app.indexOf('const respawnStopped = useCallback');
  const fn = app.slice(i, app.indexOf('}, [discoverHost, bumpReconnectToken', i));
  assert.match(fn, /setRestoringStoppedHost\(host\)/);
  assert.match(fn, /finally \{[^}]*setRestoringStoppedHost\(null\)/);
  assert.match(app, /restoringStoppedHost=\{restoringStoppedHost\}/);
  // the sidebar no longer owns/clears the busy state around the (void) request leg
  assert.doesNotMatch(sidebar, /setRestoringHost/);
  assert.doesNotMatch(sidebar, /await onRespawnStopped/);
  assert.match(sidebar, /disabled=\{restoringHost === H\}/);
});

test('App re-attaches restored panes with the same key respawnChat bumps', () => {
  assert.match(app, /bumpReconnectToken\(chat \? \(chat\.key \|\| chat\.id\) : id\)/);
});

test('sidebar declares the prop and the host view renders the button, counting only respawnable rows', () => {
  assert.match(sidebar, /onRespawnStopped: \(host: string\)/);
  assert.match(sidebar, /c\.kind === 'tmux' && c\.cmd != null\)\.length/);
  assert.match(sidebar, /Restore all \(\$\{restorableCount\}\)/);
  assert.match(sidebar, /onRespawnStopped\(H\)/);
});

test('"Restore all" is wired only in the host view (one stoppedAction use, inside renderHostView)', () => {
  assert.equal(sidebar.split('stoppedAction: ').length - 1, 1);
  const hostView = sidebar.indexOf('const renderHostView');
  const useSite = sidebar.indexOf('stoppedAction: ');
  const nextView = sidebar.indexOf('const render', hostView + 10);
  assert.ok(useSite > hostView && (nextView === -1 || useSite < nextView));
});
