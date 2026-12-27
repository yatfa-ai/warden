// Feature-detected bridge to the Electron main process for OS-level window
// state that lives OUTSIDE the renderer's localStorage (WARDEN-263).
//
// Window bounds (size/position/maximize) must be readable at Electron
// createWindow() time — BEFORE the renderer loads — so they cannot live in
// localStorage (UiState). They live in main's window-state.json instead, and
// the only renderer↔main channel is this IPC bridge, exposed by preload.cjs as
// `window.wardenWindow`.
//
// The same web bundle runs in three contexts; in two of them there is no bridge:
//   1. Electron desktop app  → window.wardenWindow present.
//   2. `npm run dev` browser → undefined (no preload).
//   3. `node web/smoke.cjs`   → undefined (no preload).
// Every call below gracefully no-ops when the bridge is missing, so SettingsPage
// never needs to branch on its host. Defaults differ per pref: remember-bounds
// defaults ON (in a browser there is no OS window state to remember anyway),
// while launch-at-login and close-to-tray default OFF (consent — auto-start
// modifies the OS login items; close-to-tray changes what the close button
// does; see WARDEN-278, WARDEN-330). Each accessor
// resolves to its own pref's default when the bridge is absent.

interface WardenWindowBridge {
  getRememberWindowBounds: () => Promise<boolean>;
  setRememberWindowBounds: (remember: boolean) => Promise<boolean>;
  getLaunchAtLogin: () => Promise<boolean>;
  setLaunchAtLogin: (openAtLogin: boolean) => Promise<boolean>;
  getCloseToTray: () => Promise<boolean>;
  setCloseToTray: (on: boolean) => Promise<boolean>;
  // WARDEN-1256 — hand an http(s) URL to the OS browser (shell.openExternal in
  // main, which enforces the http/https allow-list). Resolves true when the URL
  // was handed to the OS.
  openExternal?: (url: string) => Promise<boolean>;
  // WARDEN-1280 — subscribe to the application menu's "Settings…" (CmdOrCtrl+,)
  // click, pushed from main. Returns an unsubscribe. Optional: an older preload
  // that predates the menu simply lacks it, and the helper below degrades to a
  // no-op unsubscribe rather than throwing.
  onOpenSettings?: (cb: () => void) => () => void;
  // WARDEN-1356 — subscribe to the application menu's Edit ▸ Select All click,
  // pushed from main ('menu:select-all'). Optional for the same reason: an
  // older preload lacks it and the helper below degrades to a no-op
  // unsubscribe.
  onSelectAll?: (cb: () => void) => () => void;
  // WARDEN-2286 — ask main for a yatfa Session pane's URL before rendering its
  // webview. Optional: an older preload lacks it.
  prepareYatfaPane?: (agentId: string) => Promise<unknown>;
}

interface WindowWithWarden extends Window {
  wardenWindow?: WardenWindowBridge;
}

function bridge(): WardenWindowBridge | undefined {
  return (window as WindowWithWarden).wardenWindow;
}

// True only inside the Electron desktop app (the preload bridge is present).
// Callers use this to decide whether a window-state control is interactive.
export function hasWindowBridge(): boolean {
  return typeof bridge() !== 'undefined';
}

// ---------------------------------------------------------------------------
// The six window-state preference accessors (WARDEN-1250). They once each
// hand-copied the same guard envelope; the envelope now lives once, below, and
// each call site supplies only what genuinely differs: the bridge method, the
// argument, and the fallback.
// ---------------------------------------------------------------------------

// The six bridge methods the shared envelope serves. An explicit union, NOT
// `keyof WardenWindowBridge`: `openExternal` must stay out — its fallback
// story (browser window.open path, false on failure) is deliberately a
// different envelope; see openExternalUrl below.
type WindowPrefMethod =
  | 'getRememberWindowBounds'
  | 'setRememberWindowBounds'
  | 'getLaunchAtLogin'
  | 'setLaunchAtLogin'
  | 'getCloseToTray'
  | 'setCloseToTray';

// THE guard envelope the six window-state preference accessors share. The
// deliberate contract it encodes, in full — these calls NEVER reject:
//   - bridge absent (browser / `npm run dev` / smoke) → resolve to `fallback`;
//   - the bridge method throws → warn and resolve to `fallback`;
//   - otherwise → resolve to what the bridge reported.
// `fallback` is a REQUIRED argument with NO default in this helper, by design:
// the getters' fallbacks are deliberately NOT uniform (remember-bounds degrades
// to ON; the two consent-gated prefs degrade to OFF — the divergence pinned by
// an explicit electron.test.mjs assertion), and a setter's fallback is the
// value it was passed, so the interface stays optimistic when main never
// answers. Baking a default in here is exactly the unification that pin
// exists to catch.
async function windowStatePref(
  method: WindowPrefMethod,
  arg: boolean | undefined,
  fallback: boolean,
): Promise<boolean> {
  const b = bridge();
  if (!b) return fallback;
  try {
    // Getters and setters are distinct signatures on the bridge interface;
    // this envelope treats them uniformly (a getter's `arg` is undefined). One
    // local cast keeps the six call sites cast-free, and arity is preserved —
    // a getter is invoked with no argument, exactly as the hand-written
    // envelopes did.
    const call = b[method] as (v?: boolean) => Promise<boolean>;
    return arg === undefined ? await call() : await call(arg);
  } catch (e) {
    console.warn(`[warden:electron] ${method} failed`, e);
    return fallback;
  }
}

// Read the persisted "remember window position and size" flag from main. Resolves
// to `true` when the bridge is absent: the pref defaults to ON, and in a browser
// there is no OS window state to remember anyway. Never rejects.
export function getRememberWindowBounds(): Promise<boolean> {
  return windowStatePref('getRememberWindowBounds', undefined, true);
}

// Write the flag through to main (which persists it to window-state.json). A
// clean no-op when the bridge is absent: resolves to the value passed in so the
// caller's optimistic UI still feels responsive in a browser. Never rejects.
export function setRememberWindowBounds(remember: boolean): Promise<boolean> {
  return windowStatePref('setRememberWindowBounds', remember, remember);
}

// "Launch Warden at login" — main reads/writes the OS login items via
// app.getLoginItemSettings()/setLoginItemSettings() (no window-state.json field;
// the OS is the source of truth, unlike remember-bounds). See WARDEN-278.
//
// CRITICAL DIFFERENCE from remember-bounds: this pref defaults OFF (consent —
// auto-start modifies the OS login items), so the accessors resolve to `false`
// (NOT `true`) when the bridge is absent. In a browser there is no OS to
// register with regardless. Never rejects; a rejecting platform (Linux) degrades
// to false (off) on the main side too.
export function getLaunchAtLogin(): Promise<boolean> {
  return windowStatePref('getLaunchAtLogin', undefined, false);
}

// Write the launch-at-login flag through to main (which writes the OS login
// items). Resolves to the OS-reported value when the bridge is present and to
// the value passed in (so the caller's optimistic UI stays responsive) when the
// bridge is absent. Never rejects.
export function setLaunchAtLogin(openAtLogin: boolean): Promise<boolean> {
  return windowStatePref('setLaunchAtLogin', openAtLogin, openAtLogin);
}

// "Close to tray" — main persists this to window-state.json and attaches/
// detaches a Tray icon (no OS API for "hide on close"; the file is the source of
// truth, unlike launch-at-login). See WARDEN-330.
//
// Like launch-at-login this pref defaults OFF (consent — changing what the close
// button does is surprising, and in a browser there is no window to hide
// anyway), so the accessors resolve to `false` when the bridge is absent. The
// setter creates/destroys the tray on the main side; it resolves to the
// persisted value (the value passed in when the bridge is absent). Never rejects.
export function getCloseToTray(): Promise<boolean> {
  return windowStatePref('getCloseToTray', undefined, false);
}

export function setCloseToTray(on: boolean): Promise<boolean> {
  return windowStatePref('setCloseToTray', on, on);
}

// WARDEN-1256 — open an http(s) URL in the user's SYSTEM browser. The terminal's
// URL links (Ctrl/Cmd+click, web/src/lib/url-links.ts recognition) call this;
// the call is routed over the wardenWindow bridge to main's shell.openExternal
// so it reaches the OS default browser — NOT an internal Electron window, and
// the app window never navigates away.
//
// Outside Electron the call degrades cleanly, feature-detected the same way as
// every other accessor here:
//   - `npm run dev` in a plain browser: window.open(url, '_blank', 'noopener')
//     — a new browser tab IS that host's system-browser equivalent, so the
//     affordance keeps working instead of silently doing nothing.
//   - `node web/smoke.cjs` headless / any host without window.open: a caught
//     no-op resolving to false.
// The method is optional on the bridge interface (an older preload that
// predates WARDEN-1256 simply lacks it) — absence falls through to the same
// browser path as a missing bridge. Never rejects.
export async function openExternalUrl(url: string): Promise<boolean> {
  const b = bridge();
  if (!b || typeof b.openExternal !== 'function') {
    try {
      if (typeof window !== 'undefined' && typeof window.open === 'function') {
        window.open(url, '_blank', 'noopener,noreferrer');
        return true;
      }
    } catch (e) {
      console.warn('[warden:electron] browser window.open fallback failed', e);
    }
    return false;
  }
  try {
    return (await b.openExternal(url)) === true;
  } catch (e) {
    console.warn('[warden:electron] openExternal failed', e);
    return false;
  }
}

// WARDEN-1280 — subscribe to the application menu's "Settings…" (CmdOrCtrl+,)
// item. The menu lives in MAIN; the Settings page is renderer state, so the menu
// reaches it through a main→renderer push. AppMenuBridge.tsx installs ONE effect on this
// that calls the same setSettingsOpen(true) the gear button calls, so the menu
// item and the gear are literally the same destination.
//
// Same three-context story as everything else here: no preload (the `npm run
// dev` browser, `node web/smoke.cjs`) means no bridge, which means no
// subscription at all — those hosts have no application menu to fire it, and
// this returns a no-op unsubscribe so the caller's useEffect cleanup stays safe.
// An older preload that predates the menu lacks the method and takes the same
// path. Never throws into the caller.
export function onOpenSettings(cb: () => void): () => void {
  const b = bridge();
  if (!b || typeof b.onOpenSettings !== 'function') return () => {};
  try {
    return b.onOpenSettings(cb) ?? (() => {});
  } catch (e) {
    console.warn('[warden:electron] onOpenSettings failed', e);
    return () => {};
  }
}

// ---------------------------------------------------------------------------
// WARDEN-1356 — subscribe to the application menu's Edit ▸ Select All item.
// The item is a wired click (the bare role is inert on the agent-pane surface),
// so this is the renderer's door into it. AppMenuBridge.tsx installs ONE effect that
// routes by real DOM focus: the focused pane's term.selectAll(), or
// document.execCommand('selectAll') for a focused field (Settings) — which is
// what keeps Select All working there. Same three-context story as
// onOpenSettings: no preload (browser / smoke) means no subscription at all,
// and this returns a no-op unsubscribe so the caller's cleanup stays safe.
// ---------------------------------------------------------------------------
export function onSelectAll(cb: () => void): () => void {
  const b = bridge();
  if (!b || typeof b.onSelectAll !== 'function') return () => {};
  try {
    return b.onSelectAll(cb) ?? (() => {});
  } catch (e) {
    console.warn('[warden:electron] onSelectAll failed', e);
    return () => {};
  }
}

// ---------------------------------------------------------------------------
// Telemetry runtime-status bridge (WARDEN-631). The schema-drift flag lives in
// MAIN (the pipeline); this is the renderer's read-only window onto it. Same
// three-context feature-detection story as the window bridge above: present only
// inside the Electron desktop app (preload exposes `window.wardenTelemetry`),
// absent in `npm run dev` and `node web/smoke.cjs`. When absent the accessors
// degrade to "not drifted" and the subscription is a no-op unsubscribe, so the
// Settings telemetry section renders cleanly in every host without branching.

/**
 * The runtime status pushed/pulled over the bridge. Metadata only.
 * - drifted (WARDEN-631): the current endpoint rejected the current schema (415);
 *   the per-endpoint breaker is armed and sending is PAUSED.
 * - deliveryFailing (WARDEN-808): the most recent N send outcomes were ALL dropped
 *   (receiver down, persistent 5xx, broken network) — the non-415 twin of `drifted`.
 *   Pure observability: sending is NOT paused (the client keeps retrying; the next
 *   'ok' self-heals it), unlike `drifted` which gates dispatch.
 */
export interface TelemetryRuntimeStatus {
  drifted: boolean;
  deliveryFailing: boolean;
}

// WARDEN-668 — one metadata-only entry in the local transmission log of ACTUAL
// send outcomes (verifiability's third leg). Mirrors the FIXED shape the CJS
// module stores (electron/telemetry-transmission-log.cjs): exactly these seven
// fields, nothing else. `endpointHost` is hostname[:port] ONLY (never the full
// URL with path/query); `status`/`outcome`/`endpointHost`/`schemaVersion` are
// nullable for a malformed/unreachable send. No payload content, no identifiers.
export interface TransmissionLogEntry {
  timestamp: number;
  endpointHost: string | null;
  schemaVersion: number | null;
  eventCount: number;
  outcome: 'ok' | 'dropped' | 'rejected' | null;
  attempts: number;
  status: number | null;
}

interface WardenTelemetryBridge {
  getRuntimeStatus: () => Promise<TelemetryRuntimeStatus>;
  clearRuntimeDrift: () => Promise<TelemetryRuntimeStatus>;
  // WARDEN-538 — push the focused chat/session name to main so extended-tier
  // events can attach it. Fire-and-forget context; resolves once main has stored it.
  setContext: (ctx: TelemetryContext) => Promise<void>;
  // WARDEN-668 — pull the bounded, session-scoped log of actual send outcomes.
  // Resolves to a snapshot array (metadata only); degrades to [] on the main side.
  getTransmissionLog: () => Promise<TransmissionLogEntry[]>;
  onRuntimeStatus: (cb: (status: TelemetryRuntimeStatus) => void) => () => void;
  // WARDEN-637 — forward a serialized renderer JS error { name, message, stack }
  // to main's consent-gated source. Fire-and-forget (send); resolves to void.
  reportError: (serialized: RendererErrorPayload) => void;
  // WARDEN-1385 — forward a folded pane-latency window (aggregate histograms
  // over the felt input path: echo e2e, paint, long tasks). Fire-and-forget
  // (send); MAIN is the consent gate (the receipt handler refuses the
  // operational-metrics category exactly like the server windows' receipt).
  reportPaneMetrics: (snapshot: unknown) => void;
  // WARDEN-1424 — forward the renderer's closed workspace-shape window (COUNTS
  // only — six integers + two stamps; never names, never titles, never paths).
  // Fire-and-forget (send); MAIN is the consent gate (the receipt handler
  // refuses the operational-metrics category, the mid-flip re-check).
  reportWorkspaceShape: (snapshot: unknown) => void;
  reportFeatureUsage: (snapshot: unknown) => void;
}

/** A renderer-process error serialized for the telemetry forward (WARDEN-637). */
export interface RendererErrorPayload {
  name: string;
  message: string;
  stack: string;
}

interface WindowWithWardenTelemetry extends Window {
  wardenTelemetry?: WardenTelemetryBridge;
}

function telemetryBridge(): WardenTelemetryBridge | undefined {
  return (window as WindowWithWardenTelemetry).wardenTelemetry;
}

// Pull the current runtime status from main. Called when the Settings telemetry
// section mounts so a window opened AFTER a status armed shows the correct state
// (the push below handles live updates while Settings is open). Resolves to
// `{ drifted: false, deliveryFailing: false }` when the bridge is absent
// (browser/dev/smoke) — a non-Electron host has no main-process status to report.
// Never rejects.
export async function getTelemetryRuntimeStatus(): Promise<TelemetryRuntimeStatus> {
  const b = telemetryBridge();
  if (!b) return { drifted: false, deliveryFailing: false };
  try {
    const status = await b.getRuntimeStatus();
    if (status && typeof status === 'object') {
      return {
        drifted: status.drifted === true,
        deliveryFailing: status.deliveryFailing === true,
      };
    }
    return { drifted: false, deliveryFailing: false };
  } catch (e) {
    console.warn('[warden:electron] getTelemetryRuntimeStatus failed', e);
    return { drifted: false, deliveryFailing: false };
  }
}

// Subscribe to LIVE runtime drift transitions (main pushes only when drift arms
// or clears). Returns an unsubscribe. A clean no-op when the bridge is absent:
// returns an unsubscribe that does nothing, so the caller's useEffect cleanup is
// safe in a browser/dev/smoke host. Never throws into the caller.
export function onTelemetryRuntimeStatus(
  cb: (status: TelemetryRuntimeStatus) => void,
): () => void {
  const b = telemetryBridge();
  if (!b) return () => {};
  try {
    return b.onRuntimeStatus(cb) ?? (() => {});
  } catch (e) {
    console.warn('[warden:electron] onTelemetryRuntimeStatus failed', e);
    return () => {};
  }
}

// Tell main to clear the runtime drift breaker — called when a "Test connection"
// probe confirms the receiver is schema-matched again (WARDEN-631). A receiver
// fixed at the SAME url cannot otherwise clear the breaker in-session, so this is
// the user-driven recovery path. Resolves to the post-clear status; a clean no-op
// ({ drifted: false, deliveryFailing: <current> }) when the bridge is absent.
// Never rejects.
export async function clearTelemetryRuntimeDrift(): Promise<TelemetryRuntimeStatus> {
  const b = telemetryBridge();
  if (!b) return { drifted: false, deliveryFailing: false };
  try {
    const status = await b.clearRuntimeDrift();
    if (status && typeof status === 'object') {
      return {
        drifted: status.drifted === true,
        deliveryFailing: status.deliveryFailing === true,
      };
    }
    return { drifted: false, deliveryFailing: false };
  } catch (e) {
    console.warn('[warden:electron] clearTelemetryRuntimeDrift failed', e);
    return { drifted: false, deliveryFailing: false };
  }
}

// WARDEN-668 — pull the bounded, session-scoped log of ACTUAL send outcomes (the
// verifiability third leg: promise → preview → ACTUAL). The ring lives in MAIN
// (the pipeline records one metadata-only entry per real send); this is the
// renderer's read-only window onto it, called when the Settings verifiability
// panel mounts (and on a refresh interval while open). Resolves to [] when the
// bridge is absent (browser/dev/smoke — a non-Electron host has no main-process
// ring) — the panel then renders its honest "no sends this session yet" state
// rather than crashing, identical to an empty ring. Never rejects: a throwing
// bridge (or a non-array result) also degrades to [] so the panel always renders.
export async function getTelemetryTransmissionLog(): Promise<TransmissionLogEntry[]> {
  const b = telemetryBridge();
  // An absent bridge (browser/dev/smoke) OR an older preload that predates
  // WARDEN-668 (no getTransmissionLog method) both degrade SILENTLY to [] — the
  // panel's refresh interval re-pulls every few seconds, so a console.warn here
  // would spam on an older bridge that simply lacks the method. Only a present
  // method that genuinely THROWS warns (a real main-side failure worth surfacing).
  if (!b || typeof b.getTransmissionLog !== 'function') return [];
  try {
    const entries = await b.getTransmissionLog();
    return Array.isArray(entries) ? (entries as TransmissionLogEntry[]) : [];
  } catch (e) {
    console.warn('[warden:electron] getTelemetryTransmissionLog failed', e);
    return [];
  }
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// WARDEN-538 — push the FOCUSED chat/session name to main so the telemetry
// source can attach it to extended-tier events. App.tsx calls this on focus /
// active-pane change with `{ chatName: focusedChat?.name }` (sessionName is left
// unset for now — the focused Chat carries no distinct Claude session name; see
// the WARDEN-538 planner decision). Main stores it in the source's context
// holder; names attach ONLY when the user has opted into the extended tier, so
// this payload is inert until then. A clean no-op when the bridge is absent
// (browser/dev/smoke have no main-process telemetry source). Never rejects.
// ---------------------------------------------------------------------------

/** The focused-name context pushed to main for extended-tier event attachment. */
export interface TelemetryContext {
  chatName?: string;
  sessionName?: string;
}

export async function setTelemetryContext(ctx: TelemetryContext): Promise<void> {
  const b = telemetryBridge();
  if (!b) return;
  try {
    await b.setContext(ctx ?? {});
  } catch (e) {
    console.warn('[warden:electron] setTelemetryContext failed', e);
  }
}

// ---------------------------------------------------------------------------
// Renderer-process JS error forward (WARDEN-637). The warden UI is a React app,
// so most "warden broke" moments are renderer-side. The main-process telemetry
// source sees only process-level signals (render-process-gone, unresponsive), so
// a non-fatal renderer error would be invisible without this forward. The React
// ErrorBoundary's `onError` (and any future direct caller) hands the error here;
// this serializes it to { name, message, stack } and forwards it to main's
// consent-gated `recordRendererError` over the `wardenTelemetry` bridge.
//
// Error instances do NOT survive the contextBridge clone with their prototype, so
// the serialization happens HERE (in the renderer's main world) before the call —
// main's buildErrorEvent then reads the fields directly (it recognizes this
// serialized shape). Both the React `onError` path and the global window
// `error`/`unhandledrejection` listeners (installed by installRendererErrorCapture
// below) forward through this same bridge. Those listeners MUST run in the web
// bundle (the renderer's main world), NOT in preload — under contextIsolation a
// listener attached in the preload's isolated world does not fire for main-world
// errors (sentry-electron#316).
//
// Same three-context feature-detection story: a clean no-op when the bridge is
// absent (`npm run dev` browser, `node web/smoke.cjs`), so callers never branch.

// Coerce an error-like value into the serializable { name, message, stack } shape
// the forward channel expects. Handles Error instances, plain objects, and
// strings. `componentStack` (React's errorInfo.componentStack, when available) is
// appended to the stack: its `at Component (file:line:col)` frames then parse
// into the event's frames array (basename-only — no identifier leak). The schema
// carries no separate componentStack field, so the stack is the one slot the
// component tree can reach without a schema change.
function serializeErrorForTelemetry(
  error: unknown,
  componentStack?: string | null,
): RendererErrorPayload {
  let name = 'Error';
  let message = '';
  let stack = '';
  if (error instanceof Error) {
    name = error.name || 'Error';
    message = error.message || '';
    stack = error.stack || '';
  } else if (error !== null && typeof error === 'object') {
    const e = error as { name?: unknown; message?: unknown; stack?: unknown };
    if (typeof e.name === 'string' && e.name) name = e.name;
    if (typeof e.message === 'string') message = e.message;
    if (typeof e.stack === 'string') stack = e.stack;
  } else if (typeof error === 'string') {
    message = error;
  }
  if (typeof componentStack === 'string' && componentStack.length > 0) {
    stack = stack ? `${stack}\n${componentStack}` : componentStack;
  }
  return { name, message, stack };
}

// Forward a renderer-process error (React render throw from ErrorBoundary, or any
// direct caller) to main's consent-gated telemetry source. A clean no-op when the
// bridge is absent (browser/dev/smoke) — never throws into the caller. Main drops
// the forward while base consent is off, so this captures nothing until the user
// opts in. Never rejects (fire-and-forget over `send`).
export function forwardRendererError(error: unknown, componentStack?: string | null): void {
  const b = telemetryBridge();
  if (!b || typeof b.reportError !== 'function') return;
  try {
    b.reportError(serializeErrorForTelemetry(error, componentStack));
  } catch (e) {
    console.warn('[warden:electron] forwardRendererError failed', e);
  }
}

// WARDEN-1385 — forward a folded pane-latency window to main's receipt handler
// (which consent-gates before recording). A clean no-op when the bridge or the
// method is absent (browser/dev/smoke) — never throws into the caller.
export function forwardPaneMetrics(snapshot: unknown): void {
  const b = telemetryBridge();
  if (!b || typeof b.reportPaneMetrics !== 'function') return;
  try {
    b.reportPaneMetrics(snapshot);
  } catch (e) {
    console.warn('[warden:electron] forwardPaneMetrics failed', e);
  }
}

// WARDEN-1424 — forward the renderer's closed workspace-shape window (COUNTS
// only) to main's consent-gated receipt. Same three-context feature-detection
// story as forwardPaneMetrics: present only inside the Electron desktop app,
// a clean no-op in browser/dev/smoke hosts.
export function forwardWorkspaceShape(snapshot: unknown): void {
  const b = telemetryBridge();
  if (!b || typeof b.reportWorkspaceShape !== 'function') return;
  try {
    b.reportWorkspaceShape(snapshot);
  } catch (e) {
    console.warn('[warden:electron] forwardWorkspaceShape failed', e);
  }
}

// WARDEN-1479 — forward the renderer's closed feature-usage window (the
// feature-adoption category's carrying event: closed-set capability names +
// counts) to main's consent-gated receipt. Same three-context
// feature-detection story as forwardWorkspaceShape: present only inside the
// Electron desktop app, a clean no-op in browser/dev/smoke hosts.
export function forwardFeatureUsage(snapshot: unknown): void {
  const b = telemetryBridge();
  if (!b || typeof b.reportFeatureUsage !== 'function') return;
  try {
    b.reportFeatureUsage(snapshot);
  } catch (e) {
    console.warn('[warden:electron] forwardFeatureUsage failed', e);
  }
}

// Install the renderer's global `error` + `unhandledrejection` listeners — the
// NON-React half of WARDEN-637 (an unhandled promise rejection or a window error
// NOT caught by an ErrorBoundary). These MUST live in the web bundle (the
// renderer's MAIN world): under contextIsolation the preload's isolated-world
// `window` is a different object, so a listener installed there does NOT fire for
// main-world errors (sentry-electron#316). Each listener serializes via the same
// path as the React `onError` forward and no-ops when the bridge is absent
// (`npm run dev` browser / `node web/smoke.cjs`), satisfying the three-context
// feature-detection requirement (refinement C). Idempotent — a guard prevents
// stacking duplicate listeners on repeat calls (e.g. Vite HMR module re-eval in
// dev, where the forward no-ops anyway). Installed once at App module load.
let rendererErrorCaptureInstalled = false;
export function installRendererErrorCapture(): void {
  if (rendererErrorCaptureInstalled) return;
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  rendererErrorCaptureInstalled = true;

  window.addEventListener('error', (event) => {
    // ErrorEvent.error is the thrown value (preferred); for resource-load errors
    // where .error is absent, fall back to the event's message string.
    const err =
      event && event.error != null
        ? event.error
        : event && typeof event.message === 'string'
          ? { message: event.message }
          : null;
    if (err != null) forwardRendererError(err);
  });

  window.addEventListener('unhandledrejection', (event) => {
    // PromiseRejectionEvent.reason is whatever the promise rejected with.
    if (event && event.reason != null) forwardRendererError(event.reason);
  });
}

// ---------------------------------------------------------------------------
// Auto-update bridge (WARDEN-1887). The update machinery lives in MAIN; the
// renderer only displays state and relays two user gestures. Same three-context
// feature detection as everything above: `window.wardenUpdate` exists only in
// the packaged/Electron app, so `npm run dev` and `node web/smoke.cjs` get a
// no-op everywhere here. Nothing takes a URL — main opens the one it recorded.
// ---------------------------------------------------------------------------
export type UpdateStatus =
  | 'disabled' | 'idle' | 'checking' | 'available' | 'downloading' | 'ready' | 'up-to-date' | 'error';

export interface UpdateState {
  status: UpdateStatus;
  currentVersion: string | null;
  version: string | null;
  percent: number | null;
  silent: boolean;
  downloadUrl: string | null;
  error: string | null;
  lastCheckedAt: number | null;
}

interface WardenUpdateBridge {
  getState: () => Promise<UpdateState | null>;
  checkNow: () => Promise<UpdateState | null>;
  installNow: () => Promise<boolean>;
  openDownload: () => Promise<boolean>;
  onState: (cb: (s: UpdateState) => void) => () => void;
}

function updateBridge(): WardenUpdateBridge | undefined {
  return (window as unknown as { wardenUpdate?: WardenUpdateBridge }).wardenUpdate;
}

export async function getUpdateState(): Promise<UpdateState | null> {
  try { return (await updateBridge()?.getState()) ?? null; } catch { return null; }
}

export async function installUpdateNow(): Promise<boolean> {
  try { return (await updateBridge()?.installNow()) ?? false; } catch { return false; }
}

export async function openUpdateDownload(): Promise<boolean> {
  try { return (await updateBridge()?.openDownload()) ?? false; } catch { return false; }
}

export function onUpdateState(cb: (s: UpdateState) => void): () => void {
  const b = updateBridge();
  if (!b || typeof b.onState !== 'function') return () => {};
  try {
    return b.onState(cb) ?? (() => {});
  } catch (e) {
    console.warn('[warden:electron] onUpdateState failed', e);
    return () => {};
  }
}

// WARDEN-2286 — the result of asking Electron main to prepare a yatfa Session
// pane. `src` is the exact URL for the webview, used verbatim; it never carries
// a token. `partition` is the session partition the web view must be created
// with (WARDEN-2297), passed through verbatim from main and accepted only in its
// exact `yatfa-pane:<uuid>` shape. `no_desktop` is the web layer's own reason (no bridge: browser / dev /
// smoke); the rest mirror the credential handoff in electron/yatfa-pane.cjs.
export type PrepareYatfaPaneFailure = 'no_desktop' | 'feature_off' | 'not_connected' | 'failed';
export type PrepareYatfaPaneResult =
  | { ok: true; src: string; partition: string }
  | { ok: false; reason: PrepareYatfaPaneFailure };

const PREPARE_FAILURES: readonly string[] = ['feature_off', 'not_connected', 'failed'];
const PANE_PARTITION_RE = /^yatfa-pane:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Feature-detected like openExternalUrl: no bridge (or an older preload without
// the method) resolves { ok:false, reason:'no_desktop' }. Never rejects; any
// answer that is not a well-formed { ok:true, src:<string>, partition:<yatfa-pane:uuid> }
// (a `persist:` or malformed partition included) is 'failed'.
export async function prepareYatfaPane(agentId: string): Promise<PrepareYatfaPaneResult> {
  const b = bridge();
  if (!b || typeof b.prepareYatfaPane !== 'function') return { ok: false, reason: 'no_desktop' };
  try {
    const r = await b.prepareYatfaPane(agentId);
    if (r && typeof r === 'object') {
      const o = r as { ok?: unknown; src?: unknown; partition?: unknown; reason?: unknown };
      if (o.ok === true && typeof o.src === 'string' && o.src !== ''
        && typeof o.partition === 'string' && PANE_PARTITION_RE.test(o.partition)) {
        return { ok: true, src: o.src, partition: o.partition };
      }
      if (o.ok === false && typeof o.reason === 'string' && PREPARE_FAILURES.includes(o.reason)) {
        return { ok: false, reason: o.reason as PrepareYatfaPaneFailure };
      }
    }
    return { ok: false, reason: 'failed' };
  } catch {
    return { ok: false, reason: 'failed' };
  }
}
