// WARDEN-2309 — STATIC SOURCE GUARD: expanding a pane must HIDE the others, never
// unmount them. The grid had `visible.map(...)` (just the expanded tile), which
// removed every other terminal and re-created it on restore. There is no DOM test
// runner in this repo (WARDEN-130), so the contract is pinned on the source.
//
// Mutation check: change PaneGrid's `tiles.map((t) =>` back to `visible.map((t) =>`
// (or make the template depend on effectiveMax again) and these go red.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const read = (...p) => readFileSync(resolve(__dirname, 'src', ...p), 'utf8');
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
const grid = stripComments(read('components', 'PaneGrid.tsx'));
const resize = stripComments(read('lib', 'usePaneGridResize.ts'));

test('the grid renders EVERY open tile (never a filtered subset) while a pane is expanded', () => {
  assert.match(grid, /\{tiles\.map\(\(t\) => \{/, 'the tile loop runs over all open tiles');
  assert.ok(!/visible\.map\(/.test(grid), 'the tile loop must not run over a filtered `visible` list');
});

test('non-expanded tiles are hidden with visibility (layout kept), not display:none / removal', () => {
  assert.match(grid, /mode === 'hidden' \? 'invisible'/);
  assert.ok(!/mode === 'hidden' \? '(hidden|sr-only)'/.test(grid), 'display:none would give the session a 0x0 container');
});

test('the expanded tile is overlaid inside the SAME wrapper element, so its identity never changes', () => {
  assert.match(grid, /mode === 'expanded' \? 'absolute inset-0 z-20'/);
  // One tile element per branch, both inside the single data-pane-body wrapper.
  assert.equal((grid.match(/<PaneTile /g) || []).length, 1);
  assert.equal((grid.match(/<YatfaSessionTile /g) || []).length, 1);
});

test('expanding does not change the grid templates (the hidden panes keep their size)', () => {
  assert.ok(!/effectiveMax\s*\?\s*'minmax/.test(resize), 'templates must not branch on effectiveMax');
});

test('the grid keeps the SAME overflow while expanded (a scrollbar change would resize the hidden panes)', () => {
  assert.ok(!/effectiveMax \? 'overflow-hidden'/.test(grid), 'overflow-hidden drops a classic horizontal scrollbar and grows every row track');
  assert.match(grid, /overflow-x-auto ease-in-out/);
});

test('the scroll position is pinned while a pane is expanded', () => {
  assert.match(grid, /onScroll=\{pinExpandedScroll\}/);
  assert.match(grid, /pinnedScroll\.current = effectiveMax && g/);
});
