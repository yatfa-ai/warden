// The pure half of Settings → Experimental (WARDEN-2226): the optimistic cache
// patch a switch flip applies, and the wire body it PUTs. No React, no imports
// beyond types — `node --test` loads it by file path.
import type { FeatureId } from '@/lib/experimentalFeatures';

/** A config body carrying the (possibly absent) experimental map. */
export interface ConfigWithFeatures {
  experimentalFeatures?: Record<string, unknown>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [key: string]: any;
}

/**
 * The body a switch flip PUTs: ONLY the one id. The server merges known boolean
 * switches over its stored map, so flipping one feature can never rewrite the
 * others — two quick flips, or a flip racing a Settings Save, cannot clobber.
 */
export function featureSwitchBody(id: FeatureId, on: boolean): { experimentalFeatures: Record<string, boolean> } {
  return { experimentalFeatures: { [id]: on } };
}

/**
 * The cached /api/config body with one switch flipped — the OPTIMISTIC update, so
 * the whole app (header, rails, menus) reacts in the same frame as the click. A
 * missing cache (config not loaded) is left missing: nothing to patch.
 */
export function withFeatureSwitched<T extends ConfigWithFeatures>(cfg: T | undefined, id: FeatureId, on: boolean): T | undefined {
  if (!cfg) return cfg;
  return { ...cfg, experimentalFeatures: { ...(cfg.experimentalFeatures ?? {}), [id]: on } };
}
