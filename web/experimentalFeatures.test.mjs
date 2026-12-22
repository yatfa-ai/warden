// The experimental-feature switchboard, client side (WARDEN-2226): the registry
// mirrors the server's, the all-off default, the strict normalizer, and the
// Settings-section gating map. Loads the REAL src/lib/experimentalFeatures.ts
// (TS -> ESM via Vite's OXC transform) and the REAL src/experimental.js.
import { transformWithOxc } from 'vite';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const __dirname = dirname(fileURLToPath(import.meta.url));
const srcPath = resolve(__dirname, 'src/lib/experimentalFeatures.ts');
const { code } = await transformWithOxc(readFileSync(srcPath, 'utf8'), srcPath, {});
const tmpDir = mkdtempSync(join(tmpdir(), 'warden-experimental-features-test-'));
const tmpFile = join(tmpDir, 'experimentalFeatures.mjs');
writeFileSync(tmpFile, code);
const web = await import(tmpFile);
rmSync(tmpDir, { recursive: true, force: true });
const server = await import(resolve(__dirname, '../src/experimental.js'));

test('the web registry mirrors the server registry: same ids, same order, same groups', () => {
  assert.deepEqual([...web.FEATURE_IDS], server.EXPERIMENTAL_FEATURE_IDS);
  for (const f of server.EXPERIMENTAL_FEATURES) {
    assert.equal(web.FEATURES.find((w) => w.id === f.id)?.group, f.group, `${f.id} group`);
  }
});

test('every feature has a label, a description, and sits in a declared group', () => {
  const groups = new Set(web.FEATURE_GROUPS.map((g) => g.id));
  assert.equal(groups.size, 2);
  for (const f of web.FEATURES) {
    assert.ok(f.label.trim() && f.description.trim(), f.id);
    assert.ok(groups.has(f.group), `${f.id} group`);
  }
  assert.equal(new Set(web.FEATURES.map((f) => f.label)).size, web.FEATURES.length, 'labels are distinct');
});

test('all features are off until config says otherwise', () => {
  assert.ok(Object.values(web.ALL_FEATURES_OFF).every((v) => v === false));
  assert.deepEqual(Object.keys(web.ALL_FEATURES_OFF), [...web.FEATURE_IDS]);
  for (const junk of [undefined, null, 'on', 3, [], [true]]) {
    assert.deepEqual(web.normalizeFeatureMap(junk), web.ALL_FEATURES_OFF);
  }
});

test('normalizeFeatureMap: only an explicit true is on; unknown ids are dropped; the map is complete', () => {
  const m = web.normalizeFeatureMap({ observer: true, pins: 1, notes: 'true', ghost: true });
  assert.equal(m.observer, true);
  assert.equal(m.pins, false);
  assert.equal(m.notes, false);
  assert.equal('ghost' in m, false);
  assert.deepEqual(Object.keys(m), [...web.FEATURE_IDS]);
});

test('settings sections tied to a feature are hidden exactly while it is off', () => {
  const off = web.ALL_FEATURES_OFF;
  const on = web.normalizeFeatureMap(Object.fromEntries(web.FEATURE_IDS.map((id) => [id, true])));
  for (const section of ['observer', 'attention', 'tokenbudget', 'snippets', 'patterns']) {
    assert.equal(web.sectionHiddenByFeatures(section, off), true, `${section} hidden when off`);
    assert.equal(web.sectionHiddenByFeatures(section, on), false, `${section} shown when on`);
  }
  // Core sections never depend on a feature.
  for (const section of ['hosts', 'safety', 'performance', 'telemetry', 'display', 'appearance', 'newchats', 'notifications', 'experimental']) {
    assert.equal(web.sectionHiddenByFeatures(section, off), false, `${section} always shown`);
  }
  // One feature on shows only its own section.
  const justObserver = web.normalizeFeatureMap({ observer: true });
  assert.equal(web.sectionHiddenByFeatures('observer', justObserver), false);
  assert.equal(web.sectionHiddenByFeatures('tokenbudget', justObserver), true);
});
