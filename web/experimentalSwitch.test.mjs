// Settings → Experimental's pure half (WARDEN-2226): the PUT body one switch flip
// sends and the optimistic cache patch it applies.
import { transformWithOxc } from 'vite';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const __dirname = dirname(fileURLToPath(import.meta.url));
const srcPath = resolve(__dirname, 'src/components/settings/experimentalSwitch.ts');
const { code } = await transformWithOxc(readFileSync(srcPath, 'utf8'), srcPath, {});
const tmpDir = mkdtempSync(join(tmpdir(), 'warden-experimental-switch-test-'));
const tmpFile = join(tmpDir, 'experimentalSwitch.mjs');
writeFileSync(tmpFile, code);
const { featureSwitchBody, withFeatureSwitched } = await import(tmpFile);
rmSync(tmpDir, { recursive: true, force: true });

test('a flip PUTs only the one id, so it can never rewrite the other switches', () => {
  assert.deepEqual(featureSwitchBody('observer', true), { experimentalFeatures: { observer: true } });
  assert.deepEqual(featureSwitchBody('pins', false), { experimentalFeatures: { pins: false } });
});

test('the optimistic patch flips one switch and leaves every other key of the config alone', () => {
  const cfg = { pollIntervalMs: 60000, experimentalFeatures: { observer: false, notes: true } };
  const next = withFeatureSwitched(cfg, 'observer', true);
  assert.deepEqual(next.experimentalFeatures, { observer: true, notes: true });
  assert.equal(next.pollIntervalMs, 60000);
  assert.equal(cfg.experimentalFeatures.observer, false, 'the input is not mutated');
});

test('the patch tolerates a config body without the map, and leaves an unloaded cache unloaded', () => {
  assert.deepEqual(withFeatureSwitched({ a: 1 }, 'tags', true).experimentalFeatures, { tags: true });
  assert.equal(withFeatureSwitched(undefined, 'tags', true), undefined);
});
