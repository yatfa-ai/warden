// WARDEN-2295 — Warden -> yatfa Session pane (contract WARDEN-2237 section 8.2):
// the pure outbound lib (messages, diff) and static source guards for the tile
// wiring (no DOM runner in this repo).
//
// Run: node --test yatfaPaneOutbound.test.mjs   (from web/)
import { transformWithOxc } from 'vite';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';

const __dirname = dirname(fileURLToPath(import.meta.url));
const tmpDir = mkdtempSync(join(__dirname, '.tmp-yatfapaneout-test-'));
after(() => rmSync(tmpDir, { recursive: true, force: true }));

const load = async (rel, name) => {
  const p = resolve(__dirname, rel);
  const { code } = await transformWithOxc(readFileSync(p, 'utf8'), p, {});
  writeFileSync(join(tmpDir, name), code);
  return import(join(tmpDir, name));
};
const O = await load('src/lib/yatfaPaneOutbound.ts', 'yatfaPaneOutbound.mjs');
const read = (rel) => readFileSync(resolve(__dirname, rel), 'utf8');
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const S = { fontSize: 13, mode: 'dark', focused: false };

test('the lib is import-free and names the host channel', () => {
  assert.doesNotMatch(read('src/lib/yatfaPaneOutbound.ts'), /^import /m);
  assert.equal(O.YATFA_WARDEN_CHANNEL, 'yatfa-warden');
});

test('fullOutbound: all three messages, size rounded to an integer, dark and light mapped through', () => {
  assert.deepEqual(O.fullOutbound(S), [
    { type: 'font_size', size: 13 }, { type: 'theme', theme: 'dark' }, { type: 'focus', focused: false },
  ]);
  assert.deepEqual(O.fullOutbound({ fontSize: 13.6, mode: 'light', focused: true }), [
    { type: 'font_size', size: 14 }, { type: 'theme', theme: 'light' }, { type: 'focus', focused: true },
  ]);
});

test('diffOutbound: only the changed messages; nothing when equal; a sub-pixel change is not a change', () => {
  assert.deepEqual(O.diffOutbound(S, S), []);
  assert.deepEqual(O.diffOutbound(S, { ...S, focused: true }), [{ type: 'focus', focused: true }]);
  assert.deepEqual(O.diffOutbound(S, { ...S, mode: 'light' }), [{ type: 'theme', theme: 'light' }]);
  assert.deepEqual(O.diffOutbound(S, { ...S, fontSize: 15 }), [{ type: 'font_size', size: 15 }]);
  assert.deepEqual(O.diffOutbound(S, { ...S, fontSize: 13.2 }), []);
  assert.deepEqual(O.diffOutbound(S, { fontSize: 16, mode: 'light', focused: true }), O.fullOutbound({ fontSize: 16, mode: 'light', focused: true }));
});

test('tile source: the full set goes out on ready, after that only the diff, nothing before ready or after access ended', () => {
  const tile = stripComments(read('src/components/YatfaSessionTile.tsx'));
  // ready -> the full set, and the sent-state is recorded
  assert.match(tile, /msg\?\.type === 'ready'[\s\S]{0,120}sentRef\.current = currentRef\.current[\s\S]{0,80}fullOutbound\(currentRef\.current\)/);
  // changes -> the diff against what was last sent
  assert.match(tile, /diffOutbound\(prev, next\)/);
  // nothing before ready (sentRef null) ...
  assert.match(tile, /prev === null \|\| !el\) return/);
  // ... nor after access ended
  assert.match(tile, /if \(accessEnded\) \{ sentRef\.current = null; return; \}/);
  // a fresh prepare forgets the ready
  assert.match(tile, /setPane\(initialPaneView\(\)\);\s*sentRef\.current = null;/);
  // the effect re-runs on exactly the three followed facts and access end
  assert.match(tile, /\[fontSize, mode, focused, accessEnded\]/);
  // send is wrapped, goes out on the host channel, and is not gated on capabilities
  assert.match(tile, /try \{[\s\S]{0,200}\.send\(YATFA_WARDEN_CHANNEL, m\)[\s\S]{0,40}\} catch/);
  assert.doesNotMatch(tile, /capabilities/);
  // the theme comes from the resolved app theme's mode, the size from the terminal font size
  assert.match(tile, /getThemeById\(useResolvedThemeId\(\)\)\?\.mode/);
  assert.match(tile, /useTerminalFontSize\(\)/);
  // the one web view is still the only one
  assert.equal((tile.match(/<webview /g) ?? []).length, 1);
});

test('tile source: the capabilities decision is documented where a reader will look', () => {
  assert.match(read('src/components/YatfaSessionTile.tsx'), /NOT gated on the capabilities list/);
});
