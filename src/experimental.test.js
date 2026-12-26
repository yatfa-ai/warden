// The experimental-feature switchboard (WARDEN-2226): the id registry, the
// all-off default, the PUT sanitizer's merge semantics, the isFeatureOn
// predicate, and the config-schema wiring (default / GET / PUT / reset).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  EXPERIMENTAL_FEATURES,
  EXPERIMENTAL_FEATURE_IDS,
  GROUP_NOT_CORE,
  GROUP_NOT_WORKING,
  defaultExperimentalFeatures,
  normalizeExperimentalFeatures,
  sanitizeExperimentalFeatures,
  isFeatureOn,
} from './experimental.js';
import { deriveDefaults, buildGetResponse, applyConfigPut, resetConfig } from './config-schema.js';

describe('experimental feature registry', () => {
  it('lists every hidden feature exactly once, in the two documented groups', () => {
    assert.equal(new Set(EXPERIMENTAL_FEATURE_IDS).size, EXPERIMENTAL_FEATURE_IDS.length, 'ids are unique');
    const notCore = EXPERIMENTAL_FEATURES.filter((f) => f.group === GROUP_NOT_CORE).map((f) => f.id);
    const notWorking = EXPERIMENTAL_FEATURES.filter((f) => f.group === GROUP_NOT_WORKING).map((f) => f.id);
    assert.deepEqual(notCore, [
      'observer', 'fleetHealth', 'tokenBudget', 'crossAgentDiff', 'snippets', 'patterns',
      'attention', 'claudeResume', 'paneExport', 'yatfaAgents',
    ]);
    assert.deepEqual(notWorking, ['gitClient', 'collections', 'tags', 'pins', 'notes', 'fileTools']);
    assert.equal(notCore.length + notWorking.length, EXPERIMENTAL_FEATURES.length, 'no feature outside a group');
  });

  it('defaults every feature OFF', () => {
    const d = defaultExperimentalFeatures();
    assert.deepEqual(Object.keys(d), EXPERIMENTAL_FEATURE_IDS);
    assert.ok(Object.values(d).every((v) => v === false));
  });
});

describe('normalizeExperimentalFeatures', () => {
  it('only an explicit true turns a feature on; junk, unknown ids and non-objects read as off', () => {
    assert.deepEqual(normalizeExperimentalFeatures(undefined), defaultExperimentalFeatures());
    assert.deepEqual(normalizeExperimentalFeatures([true]), defaultExperimentalFeatures());
    const n = normalizeExperimentalFeatures({ observer: true, pins: 'yes', notes: 1, gone: true });
    assert.equal(n.observer, true);
    assert.equal(n.pins, false);
    assert.equal(n.notes, false);
    assert.equal('gone' in n, false, 'an id no longer in the registry is dropped');
  });
});

describe('sanitizeExperimentalFeatures', () => {
  it('refuses a non-object (null → no mutation)', () => {
    for (const bad of [null, undefined, 'observer', 3, ['observer']]) {
      assert.equal(sanitizeExperimentalFeatures(bad, {}), null);
    }
  });

  it('merges known boolean switches over the stored map without flipping the others', () => {
    const out = sanitizeExperimentalFeatures({ pins: true }, { observer: true });
    assert.equal(out.pins, true);
    assert.equal(out.observer, true, 'a switch absent from the body keeps its stored value');
    assert.equal(out.notes, false);
  });

  it('ignores unknown ids and non-boolean values', () => {
    const out = sanitizeExperimentalFeatures({ nope: true, observer: 'true', notes: true }, {});
    assert.equal(out.notes, true);
    assert.equal(out.observer, false);
    assert.equal('nope' in out, false);
  });

  it('turns a stored switch off again', () => {
    assert.equal(sanitizeExperimentalFeatures({ observer: false }, { observer: true }).observer, false);
  });
});

describe('isFeatureOn', () => {
  it('is strict: missing cfg, missing map, unknown id and truthy non-true are all off', () => {
    assert.equal(isFeatureOn(undefined, 'observer'), false);
    assert.equal(isFeatureOn({}, 'observer'), false);
    assert.equal(isFeatureOn({ experimentalFeatures: { observer: 1 } }, 'observer'), false);
    assert.equal(isFeatureOn({ experimentalFeatures: { observer: true } }, 'observer'), true);
    assert.equal(isFeatureOn({ experimentalFeatures: { observer: true } }, 'pins'), false);
  });
});

describe('config-schema wiring', () => {
  it('the derived default is the all-off map, cloned (never shared by reference)', () => {
    const a = deriveDefaults();
    assert.deepEqual(a.experimentalFeatures, defaultExperimentalFeatures());
    a.experimentalFeatures.observer = true;
    assert.equal(deriveDefaults().experimentalFeatures.observer, false);
  });

  it('GET serves a COMPLETE map even for a config.json written before the field existed', () => {
    const body = buildGetResponse({});
    assert.deepEqual(body.experimentalFeatures, defaultExperimentalFeatures());
    const partial = buildGetResponse({ experimentalFeatures: { observer: true } });
    assert.equal(partial.experimentalFeatures.observer, true);
    assert.equal(partial.experimentalFeatures.pins, false);
  });

  it('PUT merges, persists only the map, and reports a non-object as refused', () => {
    const cfg = deriveDefaults();
    let r = applyConfigPut(cfg, { experimentalFeatures: { observer: true } });
    assert.deepEqual(r.refused, {});
    assert.equal(cfg.experimentalFeatures.observer, true);
    r = applyConfigPut(cfg, { experimentalFeatures: { notes: true } });
    assert.equal(cfg.experimentalFeatures.observer, true, 'a later PUT of one switch leaves the others');
    assert.equal(cfg.experimentalFeatures.notes, true);
    r = applyConfigPut(cfg, { experimentalFeatures: 'all' });
    assert.ok('experimentalFeatures' in r.refused);
    assert.equal(cfg.experimentalFeatures.observer, true, 'a refused PUT mutates nothing');
    r = applyConfigPut(cfg, {});
    assert.deepEqual(r.refused, {}, 'an omitted map is a normal untouched-field save');
  });

  it('a config reset puts every feature back off', () => {
    const cfg = deriveDefaults();
    applyConfigPut(cfg, { experimentalFeatures: { observer: true, pins: true } });
    resetConfig(cfg);
    assert.deepEqual(cfg.experimentalFeatures, defaultExperimentalFeatures());
  });
});
