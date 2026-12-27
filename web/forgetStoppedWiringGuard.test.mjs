// WARDEN-2288 — STATIC SOURCE GUARD for the host view's "Clear stopped" wiring:
// click → ChatSidebar onForgetStopped(host) → App requestForgetStopped → confirm dialog →
// forgetStopped → POST /api/forget-stopped. No DOM runner, so the seam is pinned by
// source assertions (precedent: restoreStoppedWiringGuard.test.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(resolve(dir, 'src', 'App.tsx'), 'utf8');
const sidebar = readFileSync(resolve(dir, 'src', 'components', 'ChatSidebar.tsx'), 'utf8');

test('App posts to /api/forget-stopped exactly once and passes the host', () => {
  assert.equal(app.split("'/api/forget-stopped'").length - 1, 1);
  assert.match(app, /postJson\('\/api\/forget-stopped', \{ host \}\)/);
});

test('App hands the sidebar the REQUEST leg, never forgetStopped, behind an UNGATED confirm', () => {
  assert.match(app, /useConfirmTarget\(forgetStopped\)\s*;/); // no destructive-actions predicate: a bulk clear always asks
  assert.match(app, /request: requestForgetStopped/);
  assert.match(app, /onForgetStopped=\{requestForgetStopped\}/);
  assert.doesNotMatch(app, /onForgetStopped=\{forgetStopped\}/);
  // forgetStopped is reachable only via the confirm hook: its mentions are its own definition and the hook argument.
  assert.equal(app.split(/(?<![/\w])forgetStopped(?!\w)/).length - 1, 2);
});

test('the clear dialog is destructive, opens on the target, cancel clears, confirm runs the hook, counts from the full chat list', () => {
  const i = app.indexOf('open={forgetStoppedHost !== null}');
  assert.ok(i > 0);
  const block = app.slice(i, app.indexOf('/>', i));
  assert.match(block, /onOpenChange=\{\(o\) => \{ if \(!o\) cancelForgetStopped\(\); \}\}/);
  assert.match(block, /onConfirm=\{confirmForgetStopped\}/);
  assert.match(block, /description=\{forgetStoppedPreview\?\.message\}/);
  assert.match(block, /Clear \$\{/);
  assert.match(block, /^\s*destructive\s*$/m);
  assert.match(app, /describeForgetStopped\(chats, forgetStoppedHost\)/);
});

test('forgetStopped has its own double-fire guard, refreshes the catalog and the host, and its busy state comes from the real POST leg', () => {
  const i = app.indexOf('const forgetStopped = useCallback');
  assert.ok(i > 0);
  const fn = app.slice(i, app.indexOf('}, [refresh, discoverHost', i));
  assert.match(fn, /if \(forgettingStoppedRef\.current\) return;/);
  assert.match(fn, /setForgettingStoppedHost\(host\)/);
  assert.match(fn, /void refresh\(\)/);
  assert.match(fn, /void discoverHost\(host\)/);
  assert.match(fn, /finally \{[^}]*setForgettingStoppedHost\(null\)/);
  assert.match(app, /forgettingStoppedHost=\{forgettingStoppedHost\}/);
  // the sidebar never awaits the request leg or owns the busy state
  assert.doesNotMatch(sidebar, /await onForgetStopped/);
  assert.doesNotMatch(sidebar, /setForgettingHost/);
});

test('sidebar declares the props and renders the button from its OWN stopped-tmux count', () => {
  assert.match(sidebar, /onForgetStopped: \(host: string\)/);
  assert.match(sidebar, /forgettingStoppedHost\?: string \| null/);
  assert.match(sidebar, /hostChats\.filter\(\(c\) => isClearableStopped\(c, H\)\)\.length/);
  assert.match(sidebar, /clearableCount > 0 &&/);
  assert.match(sidebar, /data-testid="clear-stopped"/);
  assert.match(sidebar, /Clear stopped \(\$\{clearableCount\}\)/);
  assert.match(sidebar, /onForgetStopped\(H\)/);
  assert.match(sidebar, /disabled=\{forgettingHost === H \|\| restoringHost === H\}/);
  // the stopped action shows when EITHER count is positive, so a host whose stopped chats lack a cmd still gets Clear
  assert.match(sidebar, /stoppedAction: restorableCount > 0 \|\| clearableCount > 0/);
});

test('"Clear stopped" is wired only in the host view (one stoppedAction use, inside renderHostView)', () => {
  assert.equal(sidebar.split('onForgetStopped(H)').length - 1, 1);
  const hostView = sidebar.indexOf('const renderHostView');
  const useSite = sidebar.indexOf('onForgetStopped(H)');
  const nextView = sidebar.indexOf('const renderCollectionView', hostView + 10);
  assert.ok(useSite > hostView && (nextView === -1 || useSite < nextView));
});
