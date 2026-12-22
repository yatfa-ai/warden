// The Reset section's copy (WARDEN-2226): it names a feature's data only while
// that feature is ON, so a switched-off feature leaves no trace in Settings.
import { transformWithOxc } from 'vite';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const __dirname = dirname(fileURLToPath(import.meta.url));
async function load(rel, name) {
  const p = resolve(__dirname, rel);
  const { code } = await transformWithOxc(readFileSync(p, 'utf8'), p, {});
  writeFileSync(join(tmpDir, name), code);
}
const tmpDir = mkdtempSync(join(tmpdir(), 'warden-reset-copy-test-'));
await load('src/lib/experimentalFeatures.ts', 'experimentalFeatures.mjs');
await load('src/components/settings/resetCopy.ts', 'resetCopy.mjs');
const { resetCopy } = await import(join(tmpDir, 'resetCopy.mjs'));
const { ALL_FEATURES_OFF, FEATURE_IDS } = await import(join(tmpDir, 'experimentalFeatures.mjs'));
rmSync(tmpDir, { recursive: true, force: true });

const allOn = Object.fromEntries(FEATURE_IDS.map((id) => [id, true]));
const joined = (c) => Object.values(c).join('\n').toLowerCase();

test('with every feature off, the copy mentions none of them', () => {
  const text = joined(resetCopy(ALL_FEATURES_OFF));
  for (const word of ['observer', 'snippet', 'watch pattern', 'attention', 'token budget', 'pinned', 'notes', 'tags']) {
    assert.equal(text.includes(word), false, `"${word}" must not appear while its feature is off`);
  }
  assert.ok(text.includes('every experimental feature'), 'the backend reset says it switches the experiments back off');
});

test('each feature that is on is named again, and only that one', () => {
  assert.ok(joined(resetCopy({ ...ALL_FEATURES_OFF, snippets: true })).includes('snippet'));
  assert.equal(joined(resetCopy({ ...ALL_FEATURES_OFF, snippets: true })).includes('observer'), false);
  assert.ok(joined(resetCopy({ ...ALL_FEATURES_OFF, patterns: true })).includes('watch patterns'));
  assert.ok(joined(resetCopy({ ...ALL_FEATURES_OFF, observer: true })).includes('observer'));
  assert.ok(joined(resetCopy({ ...ALL_FEATURES_OFF, attention: true })).includes('attention thresholds'));
  assert.ok(joined(resetCopy({ ...ALL_FEATURES_OFF, tokenBudget: true })).includes('token budget'));
});

test('with every feature on, the copy keeps the full pre-existing disclosure', () => {
  const c = resetCopy(allOn);
  assert.ok(c.prefsInline.includes('four starters'));
  assert.ok(c.prefsDialog.includes('four starters'));
  assert.ok(c.backendInline.includes('observer, webhook, and telemetry auth tokens'));
  assert.ok(c.backendInline.includes('watch patterns'));
  assert.ok(c.backendDialog.includes('observer, webhook, and telemetry'));
});

test('the prefs-reset copy always discloses the per-host labels it clears, and that open panes are preserved', () => {
  for (const f of [ALL_FEATURES_OFF, allOn]) {
    const c = resetCopy(f);
    assert.ok(c.prefsInline.includes('per-host display labels'));
    assert.ok(c.prefsDialog.includes('open tabs, panes, focus, and panel layout are preserved'));
  }
});
