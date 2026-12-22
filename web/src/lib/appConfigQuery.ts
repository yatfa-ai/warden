// appConfigQuery — the pure seam behind the shared /api/config fact held in the
// TanStack Query cache (WARDEN-1696, client-state slice 50). First fact moved:
// `companionTransportEnabled` (previously an App.tsx useState set from
// refreshConfigPrefs and prop-drilled App → HealthPanel → HealthDashboard).
//
// PURITY CONTRACT (same as gitStatusQuery.ts): NO React, NO @tanstack import,
// NO other imports — the key, the fetcher and the selector are plain functions
// with an injectable `fetcher`, so `node --test` drives them directly. The
// bounded fetcher is injected from the React glue (appConfigHooks.ts).
//
// WARDEN-1701 (slice 51) moved the two observer lifecycle prefs here too.
// Later slices can reuse this key with their own `select` (pollIntervalMs,
// ...). Settings' draft editor
// (useBackendConfig) is a separate concern. WARDEN-1724 (slice 56) moved the four
// toast-gate notify* prefs here too (the former useNotificationPrefs module
// singleton is gone).

/** The ONE cache key for the app-level /api/config fact. */
export const APP_CONFIG_KEY = 'app-config' as const;

/** `['app-config']`. */
export function appConfigQueryKey(): readonly [typeof APP_CONFIG_KEY] {
  return [APP_CONFIG_KEY] as const;
}

/**
 * The /api/config body. Index signature is `any` because App.refreshConfigPrefs
 * has always read its many prefs off an untyped body (`r.json()`); later slices
 * narrow per-fact selectors rather than typing the whole body here.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AppConfig = { companionTransportEnabled?: boolean | null; [key: string]: any };

/**
 * GET /api/config → parsed body. Throws on a non-ok HTTP status so a failure
 * lands in the query's error state rather than being read as a config.
 * `fetcher` is injectable for node --test.
 */
export async function fetchAppConfig(fetcher: typeof fetch = fetch): Promise<AppConfig> {
  const r = await fetcher('/api/config');
  if (!r.ok) throw new Error(`config HTTP ${r.status}`);
  return (await r.json()) as AppConfig;
}

/**
 * WARDEN-882 — companion transport toggle. Defaults TRUE (the Remove-companion
 * affordance is shown before config loads, and when the key is absent/null).
 */
export function selectCompanionTransportEnabled(cfg: AppConfig | null | undefined): boolean {
  return cfg?.companionTransportEnabled ?? true;
}

/** WARDEN-332 — observer auto-start. Defaults false (config not loaded / key absent). */
export function selectObserverAutoStart(cfg: AppConfig | null | undefined): boolean {
  return cfg?.observerAutoStart ?? false;
}

/**
 * WARDEN-332 — observer idle auto-close timeout (minutes), or null = disabled.
 * TWO-ARMED default (load-bearing): before any config body exists the boot
 * default is 30 (config.js fresh-install value); once a body has loaded, an
 * ABSENT key coalesces to null (fail-safe — never auto-close when unknown) and
 * an explicit null stays null (user cleared the field; WARDEN-1172/1178).
 */
export function selectObserverSessionTimeout(cfg: AppConfig | null | undefined): number | null {
  return cfg ? (cfg.observerSessionTimeout ?? null) : 30;
}

/**
 * WARDEN-1706 — "confirm before destructive actions" pref. Defaults TRUE (before
 * config loads, on a failed first fetch, or when the key is absent/null). `??`
 * not `||` so an explicit false passes through.
 */
export function selectConfirmDestructiveActions(cfg: AppConfig | null | undefined): boolean {
  return cfg?.confirmDestructiveActions ?? true;
}

/**
 * WARDEN-2226 — the experimental-feature switches (Settings → Experimental). The
 * RAW map off the body: complete `{ id: boolean }` from the server, absent until
 * config loads. Normalization (all-off default, only `=== true` is on) is composed
 * in appConfigHooks.ts so this module keeps its no-imports contract.
 */
export function selectExperimentalFeaturesRaw(cfg: AppConfig | null | undefined): unknown {
  return cfg?.experimentalFeatures;
}

/** WARDEN-37 — show the host tag in pane headers. Defaults TRUE (before config loads / key absent). */
export function selectShowHostTags(cfg: AppConfig | null | undefined): boolean {
  return cfg?.showHostTags ?? true;
}

/**
 * WARDEN-1388: issue-key link integration master toggle (server config, off by
 * default — `=== true` keeps a missing/absent field OFF, the same strict reading
 * the server's boolean default encodes).
 */
export function selectIssueLinksEnabled(cfg: AppConfig | null | undefined): boolean {
  return cfg?.issueLinksEnabled === true;
}

/**
 * WARDEN-1388: the RAW tracker mapping off the body (untouched — GET is a raw
 * arrayOrEmpty passthrough). Normalization is composed in appConfigHooks.ts so
 * this module keeps its no-imports contract.
 */
export function selectIssueLinkTrackersRaw(cfg: AppConfig | null | undefined): unknown {
  return cfg?.issueLinkTrackers;
}

// Notification preference categories (WARDEN-1724). Each gates a distinct set of toasts:
//   notifyChatOps  — chat operations: session kill, chat kill, resume, rename
//   notifyErrors   — generic error toasts (fetch failures, session create errors)
//   notifySuccess  — generic success toasts (e.g. new observer session created)
//   notifyObserver — observer events (connection timeout)
export interface NotificationPrefs {
  notifyChatOps: boolean;
  notifyErrors: boolean;
  notifySuccess: boolean;
  notifyObserver: boolean;
}

/** All-true: the values in force before config loads (or on a failed first fetch). */
export const NOTIFICATION_PREF_DEFAULTS: NotificationPrefs = {
  notifyChatOps: true,
  notifyErrors: true,
  notifySuccess: true,
  notifyObserver: true,
};

/**
 * WARDEN-1724 — the four toast-gate prefs. Each defaults TRUE (config not loaded /
 * key absent / null); `??` not `||` so an explicit false passes through.
 */
export function selectNotificationPrefs(cfg: AppConfig | null | undefined): NotificationPrefs {
  return {
    notifyChatOps: cfg?.notifyChatOps ?? true,
    notifyErrors: cfg?.notifyErrors ?? true,
    notifySuccess: cfg?.notifySuccess ?? true,
    notifyObserver: cfg?.notifyObserver ?? true,
  };
}
