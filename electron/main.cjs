// Yatfa Warden — Electron main process (CommonJS).
// Spawns the backend server (ESM) as a child process, then opens a window.
const { app, BrowserWindow, dialog, screen, ipcMain, Tray, Menu, shell, powerMonitor, safeStorage, session } = require('electron');
const { fork, execSync } = require('child_process');
const path = require('path');
const { pathToFileURL } = require('url');
const fs = require('fs');
const os = require('os');
const http = require('http');
// Pure window-bounds decision logic (no electron dependency) — see file header.
// main.cjs wires the live electron APIs (screen, win.getBounds/isMaximized, fs)
// to these decisions so the core logic is unit-testable in web/window-state.test.mjs.
const {
  resolveInitialBounds,
  captureBounds,
  captureMaximized,
  rememberIsActive,
  closeToTrayIsActive,
  withRemember,
  withCloseToTray,
  parseWindowState,
  MIN_WIDTH,
  MIN_HEIGHT,
} = require('./window-state.cjs');
// Collision-proof atomic writers (WARDEN-1376 audit fix) — one per logical
// target. The WARDEN-1376 async cut staged every persist to a single fixed
// `${file}.tmp`, which is only collision-free while writes are sequential;
// with steady-state saves now ASYNC, two writers could interleave on that one
// path (torn/empty file) and a stale write could outlive the quit-path sync
// twin. See electron/atomic-persist.cjs for the mechanism: unique per-write
// temp names + a per-target generation gate so the last-REQUESTED snapshot is
// always what lands.
const { createAtomicFileWriter } = require('./atomic-persist.cjs');
const yatfaCipher = require('./yatfa-cipher.cjs');
const yatfaPane = require('./yatfa-pane.cjs');
const { classifyNavigation } = require('./external-nav.cjs');
// Telemetry SOURCE layer (WARDEN-463) — turns main-process failure/freeze
// signals into consent-gated base-tier events routed to `record()`. Off by
// default; see the wiring block in app.whenReady() below. Pure/testable logic
// lives in this CJS module (same pattern as window-state.cjs above). The schema
// constants + validator it exports (SCHEMA_VERSION, validateBaseEvent) are the
// shared cross-module contract the pipeline threads.
const { createTelemetrySource, SCHEMA_VERSION, validateBaseEvent } = require('./telemetry-source.cjs');
// Crash sentinel (WARDEN-687) — pure decision logic that detects a main-process
// HARD kill (segfault / OOM-kill / SIGKILL / abrupt exit) on the NEXT launch via
// per-PID marker files. Same pattern as window-state.cjs above: main.cjs wires
// the live fs + process APIs to these pure decisions; the behavior is unit-tested
// in web/crash-sentinel.test.mjs. Wired into app.whenReady() + before-quit below.
const {
  parseMarker,
  markerFileName,
  isCrashSentinelFile,
  detectCrashes,
  describePaneLatencyCulprit,
} = require('./crash-sentinel.cjs');
// Telemetry PIPELINE assembly (WARDEN-486) + the CJS redact mirror + the pure
// tier resolver (WARDEN-524). main.cjs constructs the pipeline with the REAL
// injected implementations and binds the source's record sink to it — the
// capstone wiring that turns the off-by-default modules into a functioning path:
//   source signal → record() → resolveTier → redact (CJS mirror) → validate → send
const { createTelemetryPipeline } = require('./telemetry-pipeline.cjs');
// WARDEN-1258 — the server-child metrics-window → schema-event builder.
const { buildOperationalMetricsEvent } = require('./telemetry-metrics-event.cjs');
const { buildServerStallEvent } = require('./telemetry-stall-event.cjs');
// WARDEN-1416 — the server-child workspace-names window → schema-event builder
// (the `names` category's own carrying event).
const { buildWorkspaceNamesEvent } = require('./telemetry-names-event.cjs');
const { buildWorkspaceShapeEvent } = require('./telemetry-shape-event.cjs');
const { buildFeatureUsageEvent } = require('./telemetry-usage-event.cjs');
// WARDEN-1508 — the process-memory window builders (one per producer path: main's
// own sampler vs the server child's IPC) + the bounded sampling producer.
const { buildMainProcessMemoryEvent, buildServerProcessMemoryEvent } = require('./telemetry-process-memory-event.cjs');
const { createMainSource, createRendererSource } = require('./telemetry-process-memory-sources.cjs');
const { createProcessMemoryProducer } = require('../src/telemetry-process-memory.cjs');
// WARDEN-1468 — the ONE consent-gated window receipt (see createWindowReceipt
// in telemetry-receipt.cjs): the five hand-copied consent-gate → build → record
// receipts below collapse onto it, and web/telemetry-receipt.test.mjs pins
// WHICH consent category each named receipt rides.
const { createWindowReceipt } = require('./telemetry-receipt.cjs');
const { redact: redactTelemetry } = require('./telemetry-redact.cjs');
const { resolveTelemetryConsent, readTelemetryPrefs } = require('./telemetry-config.cjs');
const { TELEMETRY_CATEGORIES } = require('../src/telemetry-consent.cjs');
const { createTransmissionLog, readSnapshot, parseTransmissionLog } = require('./telemetry-transmission-log.cjs');
// Application menu (WARDEN-1280). Warden shipped Electron's STOCK template — which
// advertises "About Electron", Help links to electronjs.org, and a File > New
// Window that boots a second instance whose killStalePort() kills the FIRST
// instance's backend. The template below replaces it with items that each lead
// somewhere real; it is electron-free (same split as window-state.cjs) so the
// menu's shape is unit-tested in web/menu-template.test.mjs, and main injects the
// live actions. The stall-journal reduction the Diagnostics item shows is pure
// too (web/stall-summary.test.mjs).
const { buildMenuTemplate, windowNeedsRestore } = require('./menu-template.cjs');
const { summarizeStalls, formatStallSummary } = require('./stall-summary.cjs');
// WARDEN-1376 — pure suspend-window tracker: main wires Electron's powerMonitor
// ('suspend'/'resume') into it, and BOTH stall detectors (the telemetry source's
// heartbeat and the local attribution monitor below) consult it so a suspended
// machine is never reported as a blocked one. Pure/testable (suspend-clock.test.mjs);
// main.cjs wires the live events.
const { createSuspendClock } = require('./suspend-clock.cjs');
// Auto-update (WARDEN-1887): the pure core + the injectable controller. The
// live electron-updater is required LAZILY inside getAutoUpdater (silent path
// only, packaged only) so dev runs and the macOS manual path never load it.
const updaterCore = require('./updater-core.cjs');
const { createUpdater } = require('./updater.cjs');
// Linux AppImage self-install + startup update-apply (WARDEN-2325). Electron-free
// logic in linux-install-core.cjs / linux-install.cjs; this file wires dialogs.
const linuxInstallCore = require('./linux-install-core.cjs');
const { createLinuxInstaller } = require('./linux-install.cjs');

// --- Single-instance lock (WARDEN-1346) ----------------------------------------
// Warden is a SINGLE-INSTANCE app: every instance shares one backend port
// (PORT below) and one ~/.yatfa-warden state dir (chats.json, activity,
// stalls.jsonl), so two concurrent instances don't just collide — they
// corrupt each other. Concretely: this module's killStalePort() runs on every
// boot BEFORE forking its own backend and force-kills every PID LISTENING on
// the port, with no way to tell a crashed previous run's stale backend from
// the healthy backend of the instance running right now. Without a lock, a
// double-launch (ordinary on Windows, the shipping platform) reaches
// whenReady, taskkill /F's the LIVE instance's backend mid-request (a torn
// write into the shared state WARDEN-988 serialized within-process only),
// forks its own backend onto the same port, and opens a second window —
// leaving window #1 silently served by a foreign process.
//
// requestSingleInstanceLock() makes the second launch a no-op: the losing
// instance quits HERE, at module scope — before whenReady, before
// installApplicationMenu(), before killStalePort(), before the backend fork,
// before any window — and the 'second-instance' event below raises the
// existing window instead. Crash-sentinel safety is unaffected: markers are
// written inside whenReady (writeThisInstanceMarker) and cleared per-PID
// (crash-sentinel-<pid>.json), so the losing instance writes none of A's.
//
// DELIBERATE CONSEQUENCE — multi-instance is now UNSUPPORTED, including
// packaged + dev side-by-side and two different WARDEN_PORT instances. That
// is the point: coexistence of two instances is precisely what corrupts the
// shared state today. A bare `node scripts/dev.mjs server` (no Electron) is
// untouched — the lock lives only in this Electron main process.
//
// killStalePort() itself stays UNCHANGED: with the lock held, any PID on the
// port at boot is by construction a stale leftover from a crashed previous
// run (the lock was released), which is exactly the case it was written for.
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) app.quit();

const PORT = parseInt(process.env.WARDEN_PORT || '7421', 10);
const HOST = '127.0.0.1';

let serverProcess = null;
// WARDEN-2252 — { available, backend } of the OS keychain, set once after the fork.
let yatfaCipherState = { available: false, backend: 'none' };
// WARDEN-2282 — main's side of the Session-pane credential handoff, and the
// yatfa ORIGIN (not the token) last seen in a reply, so the sync will-attach-webview
// vet has something exact to pin to. The token is never stored here.
const yatfaPaneCredentials = yatfaPane.createPaneCredentialClient({ send: (m) => sendToServer(m) });
let yatfaPaneOrigin = null;
let win = null;
// Close-to-tray (WARDEN-330): when ON, closing the window hides it to a tray
// icon instead of quitting, so the backend (and renderer-side desktop alerts)
// keep running. `isQuitting` distinguishes a REAL quit (tray Quit / Cmd+Q /
// OS shutdown) from the X-button hide so the close intercept lets real quits
// proceed and tears the backend down. `closeToTray` is the live cached flag
// (mirror of the persisted window-state.json value); `tray` is the Tray icon.
let isQuitting = false;
let closeToTray = false;
let tray = null;

// --- Suspend clock + MAIN loop monitor (WARDEN-1376) ---------------------------
// Live evidence, 2026-09: 6 of 9 retained main-runtime `stall:event-loop`
// telemetry events carry lagMs between 44 minutes and 12 HOURS — a suspended
// machine measuring its own absence through the heartbeat, not a blocked loop —
// and 2 of the 3 human-scale events fired at the same wall-clock second as a
// wake (the OS resume storm). The main process had NO local stall evidence at
// all (the attribution journal is server-only), so its real freezes were
// undiagnosable by construction. This block fixes both:
//
//   1. `suspendClock` — powerMonitor suspend/resume windows (wired in
//      app.whenReady, where powerMonitor exists). Both detectors consult it:
//      a lag window above the magnitude ceiling (60s — no live process blocks
//      that long) or spanning a suspend→resume is a suspension, not a stall.
//   2. `mainLoopMonitor` — the SAME pure monitor the server child uses
//      (src/loop-monitor.js, created with runtime:'main'), started post-ready:
//      it instruments main's sync fs/child_process members, attributes every
//      stall to the work that was blocking the loop, prints one
//      `[warden:stall] main …` stderr line, and appends to the SHARED
//      ~/.yatfa-warden/stalls.jsonl journal (records already carry a runtime
//      field, so the Stall Diagnostics dialog and GET /api/diagnostics/stalls
//      read main records with zero changes). Runs regardless of telemetry
//      consent — a local journal needs none — and never blocks the loop it
//      watches (the journal write is async; the heartbeat is unref'd).
const suspendClock = createSuspendClock({ now: () => Date.now() });
// Ceiling shared by both detectors: a single-threaded loop blocked longer than
// this while the process stays alive is a suspension by definition.
const MAX_CREDIBLE_LAG_MS = 60000;
let mainLoopMonitor = null;

// WARDEN-1406 — forward an authoritative suspend-window message to the server
// fork. The fork cannot see powerMonitor (only main can), so main is the
// source of truth for when the machine slept; without these windows the child
// arms no predicate it could trust and its own sleeps keep reading as freezes.
// Best-effort and guarded: the fork may not exist yet (a suspend before boot
// finishes), may have died, or its channel may be closed — a missed message
// costs at most one misread window and must never break the host.
function sendSuspendToServer(msg) {
  try {
    if (serverProcess && serverProcess.connected && typeof serverProcess.send === 'function') {
      serverProcess.send(msg);
    }
  } catch { /* never the host's problem */ }
}

// Generic name for the same guarded fork send (the helper above predates
// non-suspend traffic; WARDEN-2252's cipher messages ride it too).
const sendToServer = sendSuspendToServer;

// Start the main-process loop monitor. Post-ready (dynamic ESM import of the
// shared src/ modules — the same move main already makes for the telemetry
// transport and the stall-journal read). A failure degrades to "no local main
// stall evidence" and never breaks boot or the window.
async function startMainLoopMonitor() {
  try {
    const monitorMod = await import(srcModuleUrl('loop-monitor.js'));
    const stallLogMod = await import(srcModuleUrl('stall-log.js'));
    mainLoopMonitor = monitorMod.createLoopMonitor({
      runtime: 'main',
      maxCredibleLagMs: MAX_CREDIBLE_LAG_MS,
      isSuspendBoundary: (from, to) => suspendClock.spansSuspend(from, to),
    });
    mainLoopMonitor.setOnStall((record) => {
      console.error(`${monitorMod.formatStallLine(record)} | recorded in ${stallLogMod.stallLogFile()}`);
      stallLogMod.appendStall(record).catch((e) => {
        console.warn(`[warden:stall] could not append to ${stallLogMod.stallLogFile()}: ${e.message}`);
      });
    });
    // Attribute the sync work main actually does: the boot-time sentinel scan
    // + killStalePort's netstat/taskkill execSyncs, the remaining sync window-
    // state / transmission-log writes (close + quit paths), and any sync fs a
    // dependency performs. One patch on the module object covers every call
    // site (imports share the same object), exactly as in the server child.
    monitorMod.instrumentSyncIo(mainLoopMonitor, { fs, childProcess: require('child_process') });
    mainLoopMonitor.start();
  } catch (e) {
    console.warn('[warden:stall] main loop monitor failed to start (stalls stay telemetry-only)', e);
    mainLoopMonitor = null;
  }
}

// --- Telemetry SOURCE + PIPELINE wiring (WARDEN-463 / WARDEN-486 / WARDEN-524) -
// Optional, OFF-by-default instrumentation (roadmap WARDEN-446 / design
// WARDEN-443). The source subscribes to main-process uncaught errors/rejections,
// to renderer crash/unresponsive signals, and to an event-loop freeze heartbeat —
// turning each into a schema-valid base-tier event routed to `record()`, which is
// bound to the assembled pipeline (redact → validate → transport) below.
//
// WARDEN-1116 — consent is a set of INDEPENDENT per-category switches
// (telemetryIncidentsEnabled / telemetryNamesEnabled), each off by default, none
// implying another. TWO LAYERS OF "off = nothing", both driven from the persisted
// prefs — read at boot and kept live over the fork's IPC channel on a Settings
// change:
//   1. CONSENT defaults to everything off. With nothing collecting the source
//      subscribes to NOTHING and builds/records NOTHING. applyTelemetryConfig()
//      calls `telemetry.setConsent(consent)` with the initial value AND on every
//      live change (the source re-evaluates on toggle — no restart).
//   2. RECORD is bound to the pipeline's entry point (telemetry.setRecord). The
//      pipeline's own consent resolver (resolveTelemetryConsent) is a SECOND
//      off-gate, and the transport is the LAST — nothing collecting OR
//      no-endpoint sends nothing.
const telemetry = createTelemetrySource({
  // The source's record sink is bound to the pipeline's entry point below — a
  // source signal then flows source → record() → pipeline (resolveTier → redact
  // → validate → transport). record stays inert until baseConsent is read from
  // the persisted config in app.whenReady() (the source only emits with consent
  // on), so binding it captures nothing on its own.
  record: null,
  now: () => Date.now(),
  // Non-identifying app release label (WARDEN-665): stamped on every emitted event
  // so a maintainer can attribute volume to a release. Read live from package.json
  // via Electron's app.getVersion() (0.1.19 today); injected here so the source
  // module stays testable without Electron (tests pass appVersion explicitly).
  appVersion: app.getVersion(),
  // Non-identifying OS label (WARDEN-684): stamped on every emitted event so a
  // maintainer can attribute volume to an OS (darwin/win32/linux). Coarser than
  // appVersion (identical for millions of users, no version/host/user/device
  // detail) → same BASE-tier trust posture, no redaction change. Read directly
  // from the Electron main process's process.platform; injected here so the
  // source module stays testable without Electron (tests pass platform explicitly).
  platform: process.platform,
});

// The live telemetry prefs (off / empty-endpoint by default). Driven from the
// persisted config at boot and, on a live Settings change, from the server child
// over the fork's IPC channel (applyTelemetryConfig below). Held in a mutable
// object so the pipeline's consent resolver reads the CURRENT value on every
// record() without being re-wired.
const telemetryPrefs = {
  telemetryEndpoint: '',
  telemetryAuthToken: '',
};
// Every consent category starts OFF. Derived from the category registry so a new
// category needs no edit here.
for (const cat of TELEMETRY_CATEGORIES) telemetryPrefs[cat.configKey] = false;

// The local transmission log of ACTUAL send outcomes (WARDEN-583) — verifiability's
// third leg. Bounded, metadata-only; records one entry per real send the pipeline
// initiates (outcome ok | dropped). It introduces NO new data leaving the machine —
// it is a user-owned local audit of sends the client already made. WARDEN-782 makes
// it DURABLE: the ring is seeded from the persisted file on startup (so a restart
// no longer blanks the verifiability panel) and debounced-saved on each record(),
// flushed on quit. The reference is held here so the IPC handler reads
// `telemetryTransmissionLog.entries()` without re-wiring the pipeline.
//
// --- Persistence helpers (WARDEN-782) -----------------------------------------
// Same userData dir + atomic-rewrite + debounce + skip-malformed discipline as
// window-state.json (the in-repo template at lines ~262-339; both writers below
// stage through the same collision-proof writer, createAtomicFileWriter). The file
// is NDJSON
// (one metadata-only entry per line); the ring is already capped in memory, so the
// file is bounded over the app's lifetime (never append-only growth). METADATA ONLY
// by construction — the ring never holds payload content / redacted fields / chat-or-
// session identifiers, so the file cannot either.
const TRANSMISSION_LOG_DEBOUNCE_MS = 500; // mirror CAPTURE_DEBOUNCE_MS

function transmissionLogPath() {
  return path.join(app.getPath('userData'), 'telemetry-transmission-log.json');
}

// Read + skip-malformed parse. Missing/unreadable file → [] (a fresh install or a
// first run has no audit yet), never throws.
function loadTransmissionLog() {
  try {
    return parseTransmissionLog(fs.readFileSync(transmissionLogPath(), 'utf8'));
  } catch {
    return [];
  }
}

// Atomic rewrite (temp file + rename) so a partial write is never observable — the
// reader sees either the previous complete file or the new one, never a torn write.
// catch + warn (never throws): a persist failure must not break the send path.
//
// WARDEN-1376 — ASYNC (steady state) + SYNC (quit). During a telemetry-on
// session the debounced save fires at least every 500ms while events flow —
// exactly the "busy panes, streaming output, telemetry running" condition of
// the freeze report — and a sync create+write+rename on Windows can block the
// main loop for hundreds of ms under real-time AV. The debounced writer is
// therefore async; flushSave() (before-quit) uses the SYNC twin so the final
// entries are durable before process exit. Both twins stage through the shared
// collision-proof writer (unique per-write temp name + generation gate, see
// atomic-persist.cjs): a save superseded while in flight — a debounced save
// racing a maximize-path save, or an async save in flight when flushSave's
// sync twin fires at quit — discards itself instead of landing stale or torn
// bytes over the newer snapshot.
const transmissionLogWriter = createAtomicFileWriter();

async function saveTransmissionLog(filePath, entries) {
  try {
    const text = entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
    await transmissionLogWriter.write(filePath, text);
  } catch (e) {
    console.warn('[warden:telemetry-transmission-log] failed to persist', e);
  }
}

// The SYNC twin — quit path only (flushSave). Same durability argument as
// saveWindowStateSync: an async write fired at quit races process teardown.
function saveTransmissionLogSync(filePath, entries) {
  try {
    const text = entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
    transmissionLogWriter.writeSync(filePath, text);
  } catch (e) {
    console.warn('[warden:telemetry-transmission-log] failed to persist', e);
  }
}

const telemetryTransmissionLog = createTransmissionLog({
  // Lazy path resolution (constraint A): the arrow runs only when save fires —
  // always POST-ready, since record() fires only after baseConsent is read in
  // app.whenReady(). So app.getPath('userData') is never touched at require() time
  // (a top-level getPath would throw before whenReady → boot-loop).
  save: (entries) => saveTransmissionLog(transmissionLogPath(), entries),
  // WARDEN-1376 — SYNC writer for the quit path (flushSave): the final entries
  // must be on disk before process exit, which an async write cannot promise.
  saveSync: (entries) => saveTransmissionLogSync(transmissionLogPath(), entries),
  debounceMs: TRANSMISSION_LOG_DEBOUNCE_MS,
});

// The pipeline assembly (WARDEN-486). Constructed with the REAL injected
// implementations: the CJS redact mirror (telemetry-redact.cjs), the source's
// schema validator (validateBaseEvent) + version (SCHEMA_VERSION), and a consent
// resolver that reads telemetryPrefs live. The transport (src/telemetry-send.js,
// ESM) cannot be require()'d from CJS, so it is dynamically imported and
// hot-swapped in app.whenReady() via the setSend seam; until then the pipeline's
// default noop transport sends nothing — and nothing reaches it anyway until
// baseConsent is read (also in app.whenReady()). The endpoint is pushed in via
// setEndpoint (applyTelemetryConfig) so the transport's own final gate (consent +
// endpoint) is the last line of defense for "off / unconfigured = nothing".
const telemetryPipeline = createTelemetryPipeline({
  consent: () => resolveTelemetryConsent(telemetryPrefs),
  redact: redactTelemetry,
  validate: validateBaseEvent,
  schemaVersion: SCHEMA_VERSION,
  transmissionLog: telemetryTransmissionLog,
  // WARDEN-631 — the runtime drift bridge tap. When the per-endpoint breaker arms
  // (a 415 schema mismatch) or clears (endpoint/schema change or a later success),
  // the pipeline invokes this so main can PUSH the live status to the renderer's
  // Settings telemetry section (see broadcastTelemetryRuntimeStatus below). The
  // pipeline fires ONLY on a real transition, so this never spams the renderer.
  onRuntimeStatus: (status) => broadcastTelemetryRuntimeStatus(status),
});

// Bind the source's record sink to the pipeline entry point — the wiring that was
// deferred (record: null) until the pipeline landed. The source emits only with
// baseConsent on (off by default), so this binding alone captures nothing until
// app.whenReady() reads the persisted consent.
telemetry.setRecord(telemetryPipeline.record);

// WARDEN-1468 — the ONE consent-gated window receipt every metrics / incidents
// / names window rides (the five named receipt functions below collapse onto
// it; their IPC and server-message call sites keep their names). The gate lives
// HERE — `consent()` reads telemetryPrefs live, exactly as the pipeline's
// resolver above does — and the labels stay read PER CALL from the same seams
// the removed hand-copies used (the Electron app's release label,
// process.platform). `now` is passed through as the function reference the
// builders invoke, exactly as every removed copy passed `now: Date.now`.
const receiveTelemetryWindow = createWindowReceipt({
  consent: () => resolveTelemetryConsent(telemetryPrefs),
  record: (e) => telemetryPipeline.record(e),
  schemaVersion: SCHEMA_VERSION,
  labels: () => ({ appVersion: app.getVersion(), platform: process.platform }),
  now: Date.now,
});

// WARDEN-1258 — turn a server-child metrics window (the 'telemetry-metrics' IPC
// message) into an `operational-metrics` schema event and record it through the
// standard pipeline. The per-category consent gate lives HERE at the producer
// (mirroring how the incidents source gates at build time): the server child
// already refuses to record while the category is off and drops the window at
// flush time, and this receipt-side re-check closes the mid-flip gap for a
// window that was in flight when the user revoked. The snapshot is AGGREGATES
// ONLY by construction of its producer, and the pipeline's own redact →
// validate stages remain the wire's last line of defense — a malformed or
// hostile snapshot is dropped pre-send, never trusted because it came from our
// child.
//
// WARDEN-1606 — recorded with `runtime: 'server'`: this function's ONLY caller
// is the server child's IPC channel, and every producer on it (file-exists,
// pane-input, request, ssh, companion-rpc) lives in the backend child. Without
// the extra the builder fell back to 'main' and mislabelled them (the sibling
// server receipts — stall, names, process-memory — already pass 'server').
function recordOperationalMetricsWindow(snapshot) {
  receiveTelemetryWindow('operational-metrics', buildOperationalMetricsEvent, snapshot, { runtime: 'server' });
}

// WARDEN-1385 — the RENDERER's pane-latency window (web/src/lib/paneLatency.ts,
// forwarded over the telemetry:renderer-metrics bridge). Same double gate as
// the server windows: the sampler retains only fixed-size accumulators, and
// THIS receipt refuses the operational-metrics category before anything is
// built or recorded. Recorded with `runtime: 'renderer'` so the felt-path
// histograms (echo e2e, paint, long tasks) are attributable to the surface the
// user types on, beside the server's write/round-trip histograms.
//
// The accepted window is ALSO persisted (tiny, overwritten per window) as the
// crash sentinel's culprit data: when the NEXT launch detects this instance
// died unexpectedly, the last felt-latency state before the death is on disk
// to be named alongside the crash (recordCrashCulprit below) — the
// unexpected-termination class gets its own evidence loop instead of a bare
// exit code. The file is written ONLY on accepted windows (consent-gated by
// construction), so nothing out-of-consent is ever persisted.
function recordRendererPaneMetrics(snapshot) {
  const e = receiveTelemetryWindow('operational-metrics', buildOperationalMetricsEvent, snapshot, { runtime: 'renderer' });
  if (e) persistLastPaneLatency(snapshot);
}

// WARDEN-1424 — the RENDERER's workspace-shape COUNT window
// (web/src/lib/workspaceShapeTelemetry.ts, forwarded over the
// telemetry:renderer-shape bridge). Same double gate as the pane windows: the
// sampler retains only the six counts + two stamps it reports, and THIS
// receipt refuses the operational-metrics category before anything is built
// or recorded (the mid-flip re-check — a window can be in flight when the
// user revokes). Recorded with `runtime: 'renderer'` so the shape snapshot is
// attributable to the surface the user actually shaped. Unlike the names
// producer, an idle app still reports (the event doubles as the consented
// liveness signal); unlike the pane windows, nothing here persists to disk —
// counts of the CURRENT workspace are not culprit data.
function recordWorkspaceShapeWindow(snapshot) {
  receiveTelemetryWindow('operational-metrics', buildWorkspaceShapeEvent, snapshot);
}

// WARDEN-1479 — the RENDERER's feature-usage window
// (web/src/lib/featureUsageTelemetry.ts, forwarded over the
// telemetry:renderer-usage bridge). Same double gate as the shape windows:
// the sampler retains only the closed-set name + count map it reports, and
// THIS receipt refuses the feature-adoption category before anything is
// built or recorded (the mid-flip re-check — a window can be in flight when
// the user revokes). Recorded with `runtime: 'renderer'` so the counts are
// attributable to the surface the capabilities were exercised on (the
// builder pins the same value; the extra states the receipt's intent beside
// its sibling receipts). Unlike the shape producer, an idle window sends
// nothing at the producer — feature-usage is not a liveness signal.
function recordFeatureUsageWindow(snapshot) {
  receiveTelemetryWindow('feature-adoption', buildFeatureUsageEvent, snapshot, { runtime: 'renderer' });
}

// WARDEN-1508 — a process-memory window sampled by MAIN for the `main` or
// `renderer` runtime (its own process.memoryUsage() / app.getAppMetrics()).
// Same double gate as the shape window: the producer takes no sample while
// `operational-metrics` is off, and THIS receipt re-checks the category before
// anything is built or recorded (the mid-flip gap). The main-path builder
// REFUSES `server`: a main-sampled window cannot masquerade as the backend.
// Nothing persists to disk — a memory gauge is not culprit data (embedding the
// last sample in the crash-sentinel file is a named follow-up).
function recordMainProcessMemoryWindow(snapshot, runtime) {
  receiveTelemetryWindow('operational-metrics', buildMainProcessMemoryEvent, snapshot, { runtime });
}

// WARDEN-1508 — the forked server child's process-memory window (the
// 'telemetry-process-memory' IPC message). Same gate; the runtime is FIXED to
// `server` here — a message arriving over the child's channel can never claim
// another runtime, and the server-path builder refuses anything but `server`.
function recordServerProcessMemoryWindow(snapshot) {
  receiveTelemetryWindow('operational-metrics', buildServerProcessMemoryEvent, snapshot, { runtime: 'server' });
}

// WARDEN-1508 — main's own slow memory sampler (main + renderer vantage). ~30s
// samples folded into fixed-size accumulators, one window per runtime per 5
// minutes, unref'd timers: the instrument must not itself lag the app. Consent
// is resolved LIVE (telemetryPrefs) — while `operational-metrics` is off no
// sample is even taken. Armed in app.whenReady().
const processMemoryProducer = createProcessMemoryProducer({
  sources: [
    createMainSource({ memoryUsage: () => process.memoryUsage(), uptimeSeconds: () => process.uptime() }),
    createRendererSource({ getAppMetrics: () => app.getAppMetrics(), now: Date.now }),
  ],
  // SAMPLE-time gate (not a receipt): resolved LIVE, so no sample is taken while
  // the category is off. Bound to a local first so this is not a hand-copied
  // per-category receipt gate (web/telemetry-receipt.test.mjs pins the count).
  consent: () => {
    const categories = resolveTelemetryConsent(telemetryPrefs);
    return categories['operational-metrics'] === true;
  },
  send: (runtime, snapshot) => recordMainProcessMemoryWindow(snapshot, runtime),
  now: Date.now,
});

// WARDEN-1385 — crash-sentinel culprit data (userData/pane-latency-last.json).
// Overwrite-per-write, aggregates only, bounded content (the window the sampler
// flushes is fixed-size by construction). Every failure is warned and swallowed:
// culprit data is additive evidence, never a crash of its own.
function paneLatencyCulpritPath() {
  try { return path.join(app.getPath('userData'), 'pane-latency-last.json'); }
  catch { return null; }
}

function persistLastPaneLatency(snapshot) {
  const file = paneLatencyCulpritPath();
  if (!file) return;
  try { fs.writeFileSync(file, JSON.stringify(snapshot)); }
  catch (e) { console.warn('[warden:pane-latency] failed to persist culprit snapshot', e); }
}

function readLastPaneLatency() {
  const file = paneLatencyCulpritPath();
  if (!file) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return null; }
}

// WARDEN-1278 — turn a server-child STALL window (the 'telemetry-stalls' IPC
// message) into a `server-stall` schema event and record it through the standard
// pipeline. Same double gate as the metrics receipt above: the server child
// already refuses to record while `incidents` is off and drops the window at
// flush time, and this receipt-side re-check closes the mid-flip gap for a
// window that was in flight when the user revoked.
//
// It rides `incidents` because a multi-second freeze IS an incident — the same
// category the main process's own `performance-stall` already travels under. No
// new category was added for it, and none should be.
function recordServerStallWindow(snapshot) {
  receiveTelemetryWindow('incidents', buildServerStallEvent, snapshot);
}

// WARDEN-1416 — turn a server-child workspace-NAMES window (the
// 'telemetry-names' IPC message) into a `workspace-names` schema event and
// record it through the standard pipeline. Same double gate as the metrics and
// stall receipts above: the server child already refuses to flush while the
// `names` category is off and drops the window at flush time, and this
// receipt-side re-check closes the mid-flip gap for a window that was in
// flight when the user revoked.
//
// It rides ONLY the `names` category — this is the identifying-data category,
// and its event goes nowhere without its own conscious opt-in. It is never
// gated by (or folded into) a metrics category.
function recordWorkspaceNamesWindow(snapshot) {
  receiveTelemetryWindow('names', buildWorkspaceNamesEvent, snapshot);
}

// Apply the current telemetry prefs to the source + pipeline. Called at boot
// (prefs read from the persisted config) and on every live Settings change
// (forwarded over the fork's IPC channel from the server child, where PUT
// /api/config is serviced + persisted). Drives BOTH layers of the double gate:
//   • the source's consent — arms/disarms the uncaught / rejection / render /
//     unresponsive / heartbeat signal subscriptions (the FIRST "off = nothing")
//     and the name-attachment gate, per category and independently.
//   • the pipeline's endpoint — threads to the transport's final gate (consent +
//     endpoint), the LAST "off / unconfigured = nothing". The pipeline's consent
//     resolver reads telemetryPrefs live, so the effective per-category consent is
//     current on the next record() with no extra wiring and no restart.
// Idempotent + defensive: a malformed/missing field is ignored, and the source's
// setConsent is itself a no-op for the arm/disarm side when nothing changed.
function applyTelemetryConfig(prefs) {
  if (!prefs || typeof prefs !== 'object') return;
  // Per-category consent, applied independently and driven by the registry: a
  // malformed/missing value leaves that category untouched (and it started off).
  for (const cat of TELEMETRY_CATEGORIES) {
    if (typeof prefs[cat.configKey] === 'boolean') {
      telemetryPrefs[cat.configKey] = prefs[cat.configKey];
    }
  }
  if (typeof prefs.telemetryEndpoint === 'string') {
    telemetryPrefs.telemetryEndpoint = prefs.telemetryEndpoint;
  }
  // Auth token (WARDEN-569) — same live-threading as the endpoint: held in
  // telemetryPrefs (cleartext; main-process internal) and pushed to the pipeline
  // so the transport sends `Authorization: Bearer <token>`. An empty/missing
  // token clears the pipeline's token (→ no header → works against an open
  // receiver). Forwarded over the fork's IPC channel alongside endpoint.
  if (typeof prefs.telemetryAuthToken === 'string') {
    telemetryPrefs.telemetryAuthToken = prefs.telemetryAuthToken;
  }
  // WARDEN-1116 — one call applies every category. No ordering dependency exists
  // any more: the categories are independent, so there is no clamp that requires
  // one to be applied before another.
  telemetry.setConsent(resolveTelemetryConsent(telemetryPrefs));
  telemetryPipeline.setEndpoint(telemetryPrefs.telemetryEndpoint || '');
  telemetryPipeline.setAuthToken(telemetryPrefs.telemetryAuthToken || '');
}

// WARDEN-631 — PUSH the runtime telemetry drift status to the renderer. The drift
// flag lives in MAIN (the pipeline constructed above); the status renders in the
// RENDERER's Settings telemetry section. There was previously NO main→renderer
// channel for runtime DELIVERY state (the renderer derived status purely from
// CONFIG prefs). This is that bridge: when the breaker arms/clears, the pipeline's
// onRuntimeStatus tap calls this, which sends 'telemetry:runtime-status' to the
// focused window's webContents. The renderer ALSO pulls the current value on
// Settings mount (telemetry:get-runtime-status below) so a window opened AFTER
// drift armed shows the correct state immediately — the push handles liveness
// (the status appears the moment drift arms, without reopening Settings).
//
// Metadata only: { drifted: boolean, deliveryFailing: boolean }. Never the
// payload, the endpoint URL, or any identifier — consistent with the transmission
// log's discipline. `deliveryFailing` (WARDEN-808) is the sustained non-415
// delivery-failure signal the pipeline derives from the transmission-log ring;
// it is pure observability (sending is NOT paused — unlike `drifted`).
// Defensive: a missing/destroyed window or a throwing webContents is swallowed
// (telemetry status must never crash the host); before any window exists this is
// a no-op.
function broadcastTelemetryRuntimeStatus(status) {
  try {
    if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
      win.webContents.send('telemetry:runtime-status', {
        drifted: status ? status.drifted === true : false,
        deliveryFailing: status ? status.deliveryFailing === true : false,
      });
    }
  } catch {
    /* a status broadcast must never break the host */
  }
}

// --- Application menu (WARDEN-1280) -------------------------------------------
// Replaces Electron's stock template. The template SHAPE lives in the
// electron-free menu-template.cjs (unit-tested); everything below is the wiring
// main alone can do — the live Electron APIs behind each item.
//
// The data dir is computed HERE rather than imported: package.json is
// `"type": "module"` so everything under src/ is ESM, and this file is CJS and
// cannot require() it. src/config.js:8 and src/activity.js:13 each already
// compute this same path independently, so a third independent computation is
// the established in-tree shape rather than a new one. (The stall JOURNAL read
// below does NOT duplicate anything: it dynamically imports the REAL readStalls,
// which CJS→ESM dynamic import supports inside the packaged asar since Electron
// 28 — the same move main already makes for the telemetry transport.)
function wardenDataDir() {
  return path.join(os.homedir(), '.yatfa-warden');
}

// Resolve an ESM module under src/ to a specifier `import()` accepts on EVERY
// platform. A bare `path.join(...)` result is NOT such a specifier: on win32 it
// is a drive-letter path (`C:\...\src\stall-log.js`) whose leading `C:` Node's
// ESM loader parses as a URL SCHEME and rejects before touching the filesystem
// (`ERR_UNSUPPORTED_ESM_URL_SCHEME: ... Received protocol 'c:'`). Electron's main
// process uses Node's own ESM loader, so this is Node's documented behavior, not
// an Electron quirk. POSIX absolute paths happen to URL-resolve, which is exactly
// why the bug is invisible on macOS/Linux — and warden ships a Windows NSIS
// installer. `pathToFileURL().href` is the standard fix.
function srcModuleUrl(...segments) {
  return pathToFileURL(path.join(__dirname, '..', 'src', ...segments)).href;
}

// Push a main→renderer message defensively. Copied from
// broadcastTelemetryRuntimeStatus's discipline: a missing/destroyed window or a
// throwing webContents is swallowed, because a menu click must never crash the
// host. Before any window exists this is a no-op (the menu is installed before
// the window loads, and a click can also race a close).
function sendToRenderer(channel, payload) {
  try {
    if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
      win.webContents.send(channel, payload);
      return true;
    }
  } catch {
    /* a menu action must never break the host */
  }
  return false;
}

// About (Windows/Linux). `role: 'about'` renders the native About panel only on
// macOS, so the other platforms take this dialog — carrying the SAME facts and no
// others: the product name, the real app.getVersion(), and the package
// description. Deliberately NO website/credits/authors: package.json carries no
// repository/homepage/bugs/author fields, and an About box that invents a
// destination is exactly what this ticket removes.
//
// The description is READ from package.json rather than transcribed, so an edit
// to the manifest cannot silently drift out of the About box (app.getVersion()
// already reads that same manifest for the version). package.json is JSON, so
// require() crosses no ESM boundary, and it ships inside the asar (build.files).
// A read failure falls back to the product name alone rather than throwing.
function appDescription() {
  try {
    const desc = require('../package.json').description;
    if (typeof desc === 'string' && desc.trim()) return desc.trim();
  } catch (e) {
    console.warn('[warden:menu] package description unreadable', e);
  }
  return 'Yatfa Warden';
}

function showAboutDialog() {
  try {
    dialog.showMessageBox(win && !win.isDestroyed() ? win : undefined, {
      type: 'info',
      title: 'About Yatfa Warden',
      message: 'Yatfa Warden',
      detail: `Version ${app.getVersion()}\n${appDescription()}`,
      buttons: ['OK'],
      noLink: true,
    });
  } catch (e) {
    console.warn('[warden:menu] About dialog failed', e);
  }
}

// Open ~/.yatfa-warden/ in the OS file manager. The directory is created on
// demand by its writers (stall-log / activity / config), so on a brand-new
// install it may not exist yet — create it rather than showing the owner an
// openPath error for a folder that is merely empty.
async function openDataFolder() {
  const dir = wardenDataDir();
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    console.warn('[warden:menu] could not create data dir', e);
  }
  try {
    const err = await shell.openPath(dir);
    if (err) console.warn(`[warden:menu] openPath failed: ${err}`);
  } catch (e) {
    console.warn('[warden:menu] openPath threw', e);
  }
}

// Stall diagnostics. The server writes ~/.yatfa-warden/stalls.jsonl (WARDEN-977)
// and serves it at GET /api/diagnostics/stalls — a surface with zero UI consumers,
// reachable only by knowing the path by heart. This item is the person-facing
// read: the SAME journal, through the SAME reader (readStalls, dynamically
// imported across the ESM boundary), bounded by the same 500-record ceiling the
// endpoint applies, reduced to count / last / top culprit by the pure summarizer.
// Every failure mode degrades to a readable dialog: an unloadable module or an
// unreadable journal reports that rather than throwing out of the click handler.
async function showStallDiagnostics() {
  const journal = path.join(wardenDataDir(), 'stalls.jsonl');
  let summaryText;
  try {
    const stallLog = await import(srcModuleUrl('stall-log.js'));
    const stalls = await stallLog.readStalls({ limit: 500 });
    summaryText = formatStallSummary(summarizeStalls(stalls), { logFile: journal });
  } catch (e) {
    console.warn('[warden:menu] stall diagnostics read failed', e);
    summaryText = `Could not read the stall journal.\n\nJournal: ${journal}`;
  }
  try {
    const res = await dialog.showMessageBox(win && !win.isDestroyed() ? win : undefined, {
      type: 'info',
      title: 'Stall Diagnostics',
      message: 'Event-loop stalls (backend server + app main process)',
      detail: summaryText,
      buttons: ['Open Data Folder', 'Close'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    if (res && res.response === 0) await openDataFolder();
  } catch (e) {
    console.warn('[warden:menu] stall diagnostics dialog failed', e);
  }
}


// --- Auto-update wiring (WARDEN-1887) -----------------------------------------
// The orchestration lives in updater.cjs (unit-tested); this block only supplies
// the live Electron/network APIs and the UI surfaces (menu item, native dialog,
// renderer push). Inert unless app.isPackaged: `npm run dev` / `electron .` never
// construct anything that touches the network.
let updater = null;
let lastMenuUpdateLabel = null;

async function fetchTextWithTimeout(url, { timeoutMs }) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, redirect: 'follow', headers: { 'User-Agent': 'yatfa-warden-updater' } });
    if (!res.ok) throw new Error(`update feed HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(t);
  }
}

function installAutoUpdater() {
  try {
    updater = createUpdater({
      currentVersion: app.getVersion(),
      isPackaged: app.isPackaged,
      platform: process.platform,
      env: process.env,
      getAutoUpdater: () => require('electron-updater').autoUpdater,
      fetchText: fetchTextWithTimeout,
      log: (...a) => console.warn('[warden:updater]', ...a),
      onStateChange: (state) => {
        sendToRenderer('update:state', state);
        // Reflect a pending update in the menu label ("Restart to Apply…").
        const label = updaterCore.menuLabelFor(state);
        if (label !== lastMenuUpdateLabel) installApplicationMenu();
      },
    });
    updater.start();
  } catch (e) {
    // An updater failure must never stop the app from booting.
    console.warn('[warden:updater] install failed', e);
    updater = null;
  }
}

// Help ▸ Check for Updates… — reports honestly, including "up to date".
async function manualUpdateCheck() {
  try {
    if (!updater) {
      await dialog.showMessageBox(win && !win.isDestroyed() ? win : undefined, {
        type: 'info', title: 'Check for Updates', buttons: ['OK'], noLink: true,
        ...updaterCore.describeManualResult({ status: 'disabled', currentVersion: app.getVersion() }, { platform: process.platform }),
      });
      return;
    }
    const state = await updater.checkNow();
    const r = updaterCore.describeManualResult(state, { platform: process.platform });
    const buttons = r.action ? [r.actionLabel, 'Later'] : ['OK'];
    const res = await dialog.showMessageBox(win && !win.isDestroyed() ? win : undefined, {
      type: 'info', title: 'Check for Updates', message: r.message, detail: r.detail,
      buttons, defaultId: 0, cancelId: buttons.length - 1, noLink: true,
    });
    if (res && res.response === 0 && r.action === 'install') updater.installNow();
    if (res && res.response === 0 && r.action === 'download') await openUpdateDownload();
  } catch (e) {
    console.warn('[warden:updater] manual check failed', e);
  }
}

// The URL comes from main's own state — never from the renderer — and is
// re-validated as https before it reaches shell.openExternal.
async function openUpdateDownload() {
  const url = updater && updater.getState().downloadUrl;
  if (typeof url !== 'string' || !/^https:\/\//i.test(url)) return false;
  try { await shell.openExternal(url); return true; } catch (e) {
    console.warn('[warden:updater] openExternal failed', e);
    return false;
  }
}

ipcMain.handle('update:get-state', () => (updater ? updater.getState() : null));
ipcMain.handle('update:check', async () => (updater ? updater.checkNow() : null));
ipcMain.handle('update:install', () => (updater ? updater.installNow() : false));
ipcMain.handle('update:open-download', () => openUpdateDownload());


// --- Linux AppImage install + startup update (WARDEN-2325) ----------------------
// Inert off Linux / outside an AppImage run (createLinuxInstaller().active is
// false). On the first launch from a downloaded AppImage the user is asked once
// whether to add Warden to the application list; a downloaded update that no
// clean quit ever applied is applied at the next start. All of it is
// failure-safe: any error opens the current version normally.
let linuxInstaller = null;

function getLinuxInstaller() {
  if (linuxInstaller) return linuxInstaller;
  const parent = () => (win && !win.isDestroyed() ? win : undefined);
  const notify = ({ message, detail }) => dialog.showMessageBox(parent(), {
    type: 'info', title: 'Yatfa Warden', message, detail, buttons: ['OK'], noLink: true,
  });
  let cacheDirName = null;
  try { cacheDirName = linuxInstallCore.parseUpdaterCacheDirName(fs.readFileSync(path.join(process.resourcesPath, 'app-update.yml'), 'utf8')); } catch { /* dev/unpackaged */ }
  linuxInstaller = createLinuxInstaller({
    platform: process.platform,
    env: process.env,
    isPackaged: app.isPackaged,
    home: os.homedir(),
    stateFile: path.join(app.getPath('userData'), 'linux-install.json'),
    iconSource: path.join(__dirname, 'linux-icon-512.png'),
    appVersion: app.getVersion(),
    cacheRoot: linuxInstallCore.updaterCacheRoot({ home: os.homedir(), env: process.env, cacheDirName }),
    log: (...a) => console.warn('[warden:linux-install]', ...a),
    ui: {
      notify,
      askInstall: async () => {
        const r = await dialog.showMessageBox(parent(), {
          type: 'question', title: 'Yatfa Warden', noLink: true,
          message: 'Add Yatfa Warden to your application list?',
          detail: 'Install copies this file to ~/Applications/yatfa-warden.AppImage, adds an entry and icon to your application list, and keeps Warden updated from there.\n\n'
            + 'Just run changes nothing on disk, and you will not be asked again. You can install later from Help ▸ Add to Application List….',
          buttons: ['Install', 'Just run'], defaultId: 0, cancelId: 1,
        });
        return r && r.response === 0 ? 'install' : 'just-run';
      },
      offerUpdate: async ({ installedVersion, runningVersion }) => {
        const r = await dialog.showMessageBox(parent(), {
          type: 'question', title: 'Yatfa Warden', noLink: true,
          message: `Update the installed Yatfa Warden to ${runningVersion}?`,
          detail: `The installed copy is ${installedVersion}; the file you opened is ${runningVersion}.`,
          buttons: ['Update and open', `Open installed ${installedVersion}`], defaultId: 0, cancelId: 1,
        });
        return r && r.response === 0 ? 'update' : 'open-installed';
      },
    },
    relaunch: (execPath) => {
      // The child must start as a fresh AppImage, not inherit this mount's identity.
      delete process.env.APPIMAGE;
      delete process.env.APPDIR;
      app.relaunch({ execPath, args: [] });
      // Before the backend exists there is nothing to tear down; afterwards a
      // normal quit runs before-quit's cleanup.
      if (serverProcess) app.quit(); else app.exit(0);
    },
    refreshCaches: (p) => {
      const { execFile } = require('child_process');
      const quiet = () => {};
      execFile('update-desktop-database', [p.desktopDir], { timeout: 5000 }, quiet);
      execFile('gtk-update-icon-cache', ['-f', '-t', path.join(p.iconDir, '..', '..', '..')], { timeout: 5000 }, quiet);
    },
  });
  return linuxInstaller;
}

// Resolves true when this process is handing over to another copy and must not boot.
async function runLinuxStartup() {
  try { return await getLinuxInstaller().startup(); } catch (e) {
    console.warn('[warden:linux-install] startup failed', e);
    return false;
  }
}

function linuxInstallMenuState() {
  try { return getLinuxInstaller().availability(); } catch { return { canInstall: false, canRemove: false }; }
}

async function installToSystemFromMenu() {
  try {
    const { handedOver } = await getLinuxInstaller().installNow();
    if (!handedOver) installApplicationMenu();
  } catch (e) {
    console.warn('[warden:linux-install] install failed', e);
  }
}

async function removeFromSystemFromMenu() {
  try {
    const inst = getLinuxInstaller();
    const parent = win && !win.isDestroyed() ? win : undefined;
    const ask = await dialog.showMessageBox(parent, {
      type: 'question', title: 'Yatfa Warden', noLink: true,
      message: 'Remove Yatfa Warden from this system?',
      detail: 'This deletes the copy in ~/Applications and the application-list entry and icon that Warden created. Anything you edited or created yourself is left alone, and your Warden settings and data are kept.',
      buttons: ['Remove', 'Cancel'], defaultId: 1, cancelId: 1,
    });
    if (!ask || ask.response !== 0) return;
    const out = await inst.removeNow();
    if (out.removedRunningCopy && updater) updater.suspendInstall();
    const lines = [];
    if (out.removed.length) lines.push(`Removed:\n${out.removed.join('\n')}`);
    if (out.kept.length) lines.push(`Left in place:\n${out.kept.map((k) => `${k.file} (${k.why})`).join('\n')}`);
    if (out.removedRunningCopy) lines.push('Warden keeps running until you quit it, and will not update itself any more.');
    await dialog.showMessageBox(parent, { type: 'info', title: 'Yatfa Warden', message: 'Yatfa Warden was removed from this system', detail: lines.join('\n\n') || 'Nothing was installed.', buttons: ['OK'], noLink: true });
    installApplicationMenu();
  } catch (e) {
    console.warn('[warden:linux-install] removal failed', e);
  }
}

// Install the application menu. Called from app.whenReady() (and re-run when the
// update state changes the menu label), replacing the
// stock template for every window in the app.
function installApplicationMenu() {
  lastMenuUpdateLabel = updaterCore.menuLabelFor(updater ? updater.getState() : null);
  try {
    // The macOS About panel's contents (what the `role: 'about'` item renders).
    // Name + version only — the same no-invented-destinations rule as the
    // Windows/Linux dialog above.
    if (process.platform === 'darwin') {
      app.setAboutPanelOptions({
        applicationName: 'Yatfa Warden',
        applicationVersion: app.getVersion(),
      });
    }
    Menu.setApplicationMenu(
      Menu.buildFromTemplate(
        buildMenuTemplate({
          platform: process.platform,
          appName: 'Yatfa Warden',
          updateLabel: updaterCore.menuLabelFor(updater ? updater.getState() : null),
          linuxInstall: linuxInstallMenuState(),
          handlers: {
            // WARDEN-2325: Help ▸ Add to Application List… / Remove … (Linux AppImage only).
            installToSystem: () => { void installToSystemFromMenu(); },
            removeFromSystem: () => { void removeFromSystemFromMenu(); },
            // WARDEN-1333: the template wraps every window-targeting action
            // below with this restore-first guard (Open Data Folder is the one
            // deliberate exemption — its destination is the OS file manager,
            // not the app window).
            ensureMainWindowVisible,
            // The menu's Settings… item opens the SAME Settings page the gear
            // button opens: main pushes this, the renderer's one effect calls
            // setSettingsOpen(true). No preload (browser / smoke) → no
            // subscription → those contexts are byte-unaffected.
            openSettings: () => sendToRenderer('menu:open-settings'),
            showAbout: () => showAboutDialog(),
            // WARDEN-1887: Help ▸ Check for Updates… (also the apply gesture
            // while a downloaded update is pending).
            checkForUpdates: () => { void manualUpdateCheck(); },
            showStallDiagnostics: () => { void showStallDiagnostics(); },
            openDataFolder: () => { void openDataFolder(); },
            // Window > Maximize / Restore (Windows/Linux only — macOS keeps
            // role:'zoom', which AppKit executes natively). Electron 43's `zoom`
            // role carries no windowMethod off darwin, so the stock item was
            // inert; this does the real thing against the live window. The
            // resulting maximize/unmaximize events are already wired to
            // flushMaximizedCapture, so the state is persisted exactly as it is
            // when the user hits the title-bar button. WARDEN-1313.
            toggleMaximize: () => {
              const target = BrowserWindow.getFocusedWindow() || win;
              if (!target || target.isDestroyed()) return;
              if (target.isMaximized()) target.unmaximize();
              else target.maximize();
            },
            // WARDEN-1356: Edit ▸ Select All is a wired click item (the bare
            // role is inert on the agent-pane surface — xterm's helper textarea
            // is empty and webContents.selectAll() fires no DOM event the pane
            // could intercept). This push is the item's whole implementation:
            // the renderer routes by REAL DOM focus — the focused pane's
            // term.selectAll(), or document.execCommand('selectAll') for a
            // focused field (Settings), which is what keeps Select All working
            // there. See web/src/lib/terminalEdit.ts for the routing decision.
            selectAll: () => sendToRenderer('menu:select-all'),
          },
        }),
      ),
    );
  } catch (e) {
    // A menu failure must never stop the app from booting — the window and the
    // backend matter more than the menu bar.
    console.warn('[warden:menu] application menu install failed', e);
  }
}

// Kill anything occupying the port (stale server from a previous run)
function killStalePort() {
  try {
    const out = execSync(`netstat -ano | findstr ":${PORT} " | findstr LISTENING`, { encoding: 'utf8' });
    const pids = [...new Set(out.trim().split('\n').map(l => l.trim().split(/\s+/).pop()))];
    for (const pid of pids) {
      if (pid && pid !== '0') {
        try { execSync(`taskkill /F /PID ${pid}`, { stdio: 'ignore' }); } catch {}
      }
    }
  } catch { /* port is free */ }
}

function waitForServer(cb) {
  let attempts = 0;
  const tryConnect = () => {
    if (attempts++ > 50) {
      console.error('Server did not start in time. Exiting.');
      dialog.showErrorBox(
        'Yatfa Warden',
        `The backend server did not start in time (port ${PORT}). Check that the port is free and retry.`,
      );
      cleanup();
      app.quit();
      return;
    }
    const req = http.get(`http://${HOST}:${PORT}/`, (res) => {
      if (res.statusCode === 200) cb();
      else setTimeout(tryConnect, 200);
      res.destroy();
    });
    req.on('error', () => setTimeout(tryConnect, 200));
    req.setTimeout(1000, () => { req.destroy(); setTimeout(tryConnect, 200); });
  };
  tryConnect();
}

// --- OS window bounds persistence (WARDEN-263) --------------------------------
// The window's size/position/maximize state is remembered across launches in a
// small JSON file under userData. This is OWNED BY THE MAIN PROCESS (not the
// renderer's localStorage): createWindow() builds the BrowserWindow BEFORE the
// renderer loads, so the renderer's localStorage cannot be read in time to size
// the window. The Settings toggle writes the `remember` flag through to here via
// IPC (preload.cjs). All decision logic is in window-state.cjs (pure/testable);
// these helpers only do the I/O + live-API wiring.

const CAPTURE_DEBOUNCE_MS = 500;
let captureTimer = null;

function windowStatePath() {
  return path.join(app.getPath('userData'), 'window-state.json');
}

// Read + defensively parse the saved state. Missing/unreadable/malformed file →
// null (fall back to defaults), never throws (WARDEN-89 spirit).
function loadWindowState() {
  try {
    return parseWindowState(fs.readFileSync(windowStatePath(), 'utf8'));
  } catch {
    return null;
  }
}

// Atomic rewrite (temp file + rename), mirroring saveTransmissionLog above so a
// partial write is never observable — an interrupted write (OS logout/shutdown
// mid-write) leaves either the previous complete state or the new one, never a
// truncated file the loader would read as absent (defaults). catch + warn (never
// throws): a persist failure must not break the save path.
//
// WARDEN-1376 — ASYNC on every steady-state path. The write+rename pair is the
// one blocking mechanism warden's own code puts on the main loop during normal
// use: a resize/move debounce fires it 500ms later and maximize/unmaximize
// fires it immediately, and on Windows a create+write+rename of even a tiny
// file can stall for hundreds of ms under real-time antivirus scanning (worst
// case: seconds). Steady-state callers fire-and-forget the promise; the
// terminal moments (window close, before-quit) keep the SYNC twin below so the
// final state is durable before the process exits. Both twins stage through
// the shared collision-proof writer (unique per-write temp name + generation
// gate, see atomic-persist.cjs): a save superseded while in flight — a
// maximize capture racing a pending debounce write, or an async save in
// flight when a quit/close sync twin fires — discards itself instead of
// landing stale or torn bytes over the newer snapshot. Before the gate, the
// maximize-vs-debounce race was last-FINISHED-wins: a stale predecessor could
// beat the newer snapshot and the user's final window arrangement was lost.
const windowStateWriter = createAtomicFileWriter();

async function saveWindowState(state) {
  try {
    await windowStateWriter.write(windowStatePath(), JSON.stringify(state, null, 2));
  } catch (e) {
    console.warn('[warden:window-state] failed to persist', e);
  }
}

// The SYNC twin, for the two paths where durability beats latency: the window
// 'close' flush and before-quit. An async write fired at quit races process
// teardown and can lose the final state; a once-per-session sync write of a
// few hundred bytes costs nothing a user can see.
function saveWindowStateSync(state) {
  try {
    windowStateWriter.writeSync(windowStatePath(), JSON.stringify(state, null, 2));
  } catch (e) {
    console.warn('[warden:window-state] failed to persist', e);
  }
}

// Persist the current normal-state bounds. No-op when the pref is off or the
// window is maximized (so un-maximize restores the last normal bounds).
function flushBoundsCapture(window) {
  if (!window || window.isDestroyed()) return;
  const b = window.getBounds();
  const next = captureBounds(loadWindowState(), b, window.isMaximized());
  if (next) saveWindowState(next);
}

// Persist a maximize/unmaximize transition (immediate, not debounced) so the
// flag is current even if the app closes during a debounce window.
function flushMaximizedCapture(window, isMaximized) {
  if (!window || window.isDestroyed()) return;
  const next = captureMaximized(loadWindowState(), isMaximized);
  if (next) saveWindowState(next);
}

function scheduleBoundsCapture(window) {
  if (captureTimer) clearTimeout(captureTimer);
  captureTimer = setTimeout(() => {
    captureTimer = null;
    flushBoundsCapture(window);
  }, CAPTURE_DEBOUNCE_MS);
}

// Wire the live window's lifecycle events to the capture helpers.
function attachWindowStateCapture(window) {
  window.on('resize', () => scheduleBoundsCapture(window));
  window.on('move', () => scheduleBoundsCapture(window));
  window.on('maximize', () => flushMaximizedCapture(window, true));
  window.on('unmaximize', () => flushMaximizedCapture(window, false));
  // Flush any pending debounced capture on close so the last arrangement is
  // durable even if the app is closed mid-debounce. When close-to-tray is ON
  // and this is not a real quit (isQuitting), intercept the close: hide the
  // window to the tray instead of destroying it. Hiding (not closing) keeps
  // both the renderer (desktop alerts) and the backend alive — and since the
  // window still exists, window-all-closed never fires, so the default quit
  // path is naturally bypassed. WARDEN-330.
  window.on('close', (e) => {
    if (closeToTray && !isQuitting) { e.preventDefault(); window.hide(); return; }
    if (captureTimer) { clearTimeout(captureTimer); captureTimer = null; }
    // Terminal moment → SYNC save (WARDEN-1376): the write must land before the
    // window is gone, and a once-per-close sync write costs nothing visible.
    {
      const b = window.getBounds();
      const next = captureBounds(loadWindowState(), b, window.isMaximized());
      if (next) saveWindowStateSync(next);
    }
  });
}

// --- Crash sentinel (WARDEN-687) ------------------------------------------------
// Detect a main-process HARD kill (native segfault / OOM-kill / SIGKILL / power
// loss / abrupt process.exit) on the NEXT launch. Such a kill bypasses
// uncaughtExceptionMonitor (which intercepts JS exceptions only), so the prior
// instance died emitting NOTHING; a per-PID marker file turns that undetectable
// death into one normal base-tier crash event. Pure decision logic lives in
// crash-sentinel.cjs (same pattern as window-state.cjs); these helpers only do
// the fs I/O + live-liveness wiring. Wired in app.whenReady() + before-quit.

// A per-startup nonce written into THIS instance's marker. Guards against PID
// reuse (a stale marker whose pid the OS recycled) and gives each instance a
// distinct, traceable marker. crypto.randomUUID() is available in the Electron
// main process (Node ≥ 19) and is unique per startup; the fallback keeps the
// nonce non-empty on any older runtime.
const thisInstanceNonce =
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${process.pid}-${Math.random().toString(36).slice(2)}`;

function crashSentinelDir() {
  return app.getPath('userData');
}

// True iff `pid` identifies a LIVE process. signal-0 (`process.kill(pid, 0)`)
// throws ESRCH for a dead pid and EPERM for an alive pid the user may not signal
// (same-user warden processes are signalable, so EPERM is rare — but it still
// means the process EXISTS → alive). Never throws.
function isPidAlive(pid) {
  if (typeof pid !== 'number' || !Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return !!(e && e.code === 'EPERM');
  }
}

// Read every crash-sentinel-<pid>.json in userData into parsed markers. Returns
// [] when userData is unreadable/empty (a fresh install — nothing to detect).
function readCrashSentinelMarkers() {
  let files = [];
  try {
    files = fs.readdirSync(crashSentinelDir());
  } catch {
    return [];
  }
  const markers = [];
  for (const name of files) {
    if (!isCrashSentinelFile(name)) continue;
    let raw;
    try {
      raw = fs.readFileSync(path.join(crashSentinelDir(), name), 'utf8');
    } catch {
      continue; // a marker file vanished mid-scan → skip it
    }
    const marker = parseMarker(raw);
    if (marker) markers.push(marker);
  }
  return markers;
}

// The startup detection pass. For each marker whose PID is dead (a prior instance
// died hard) emit exactly ONE consent-gated main-crash event, then delete the
// marker file. The DELETE is consent-INdependent (so a second relaunch never
// re-emits — DONE criterion #4); the EMIT is consent-gated inside recordMainCrash
// (off → nothing built or recorded — DONE criterion #3). Markers whose PID is
// still alive belong to a concurrent instance and are LEFT untouched (DONE
// criterion #6). At most one emit per crashed instance.
function runCrashSentinelDetection() {
  const markers = readCrashSentinelMarkers();
  const { crashed } = detectCrashes(markers, isPidAlive);
  if (crashed.length) {
    // WARDEN-1385 — the death's own culprit data: name the last felt-latency
    // window the dead instance persisted (if any) beside the crash, on the
    // owner's local channel. Absent file → silent (nothing was ever measured;
    // inventing an empty summary would fabricate a reading).
    const culprit = describePaneLatencyCulprit(readLastPaneLatency());
    if (culprit) console.warn(`[warden:crash-sentinel] unexpected termination — ${culprit}`);
  }
  for (const marker of crashed) {
    try {
      telemetry.recordMainCrash();
    } catch {
      /* a telemetry emit must never crash the host */
    }
    try {
      fs.unlinkSync(path.join(crashSentinelDir(), markerFileName(marker.pid)));
    } catch {
      /* a marker we failed to clear may re-emit next launch — safe direction */
    }
  }
}

// Write THIS instance's marker AFTER the detection pass (so the pass never
// detects the current instance): crash-sentinel-<pid>.json holding the pid +
// per-startup nonce. A hard kill skips before-quit, leaving this file for the
// next launch to detect. Overwrites any stale same-pid file (warden PID reuse).
function writeThisInstanceMarker() {
  try {
    fs.writeFileSync(
      path.join(crashSentinelDir(), markerFileName(process.pid)),
      JSON.stringify({ pid: process.pid, nonce: thisInstanceNonce }),
    );
  } catch (e) {
    console.warn('[warden:crash-sentinel] failed to write marker', e);
  }
}

// before-quit: clear ONLY this instance's marker (per-PID keying — a concurrent
// instance's marker is untouched). A real quit covers every clean-exit path; a
// hard kill never reaches here, so the marker stays for the next launch (as
// intended). DONE criterion #2 (a clean quit → relaunch lands zero events).
function clearThisInstanceMarker() {
  try {
    fs.unlinkSync(path.join(crashSentinelDir(), markerFileName(process.pid)));
  } catch {
    /* already gone (fresh launch that never wrote one) — nothing to clear */
  }
}

function createWindow() {
  // Resolve the seed bounds from saved state vs the current displays. A saved
  // window on a now-unplugged monitor falls back to the visible default.
  const saved = loadWindowState();
  const displays = screen.getAllDisplays().map((d) => ({ bounds: d.bounds }));
  const init = resolveInitialBounds(saved, displays);

  const opts = {
    width: init.width,
    height: init.height,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    title: 'Yatfa Warden',
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, 'preload.cjs'),
      // WARDEN-2286: a yatfa Session pane is a <webview>. Safe to enable because
      // EVERY attach goes through will-attach-webview -> vetPaneAttach (exact
      // pane URL on the connected yatfa origin, preload/nodeintegration stripped).
      webviewTag: true,
    },
  };
  if (init.x != null && init.y != null) {
    opts.x = init.x;
    opts.y = init.y;
  }

  win = new BrowserWindow(opts);

  // WARDEN-1906: Electron's default for window.open / <a target="_blank"> is a
  // SECOND in-app BrowserWindow on the remote page. Route every such navigation
  // through classifyNavigation: http(s) goes to the OS browser, nothing ever
  // opens in-app, and the app's own origin is never navigated away from.
  const appOrigin = `http://${HOST}:${PORT}`;
  const openExternally = (url) => {
    if (classifyNavigation(url, appOrigin) === 'external') {
      shell.openExternal(url).catch(() => {});
    }
  };
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternally(url);
    return { action: 'deny' };
  });
  const guardNavigation = (event, url) => {
    if (classifyNavigation(url, appOrigin) === 'allow') return;
    event.preventDefault();
    openExternally(url);
  };
  win.webContents.on('will-navigate', guardNavigation);
  win.webContents.on('will-redirect', guardNavigation);
  // We persist maximize but never fullscreen, so always start un-fullscreened
  // and then re-apply the saved maximize flag.
  win.setFullScreen(false);
  if (init.maximized) win.maximize();

  // Fresh frontend after an update is already guaranteed WITHOUT clearing the
  // session, so we load directly: the `?_t=` cache-buster forces a fresh
  // index.html, the server serves HTML with `Cache-Control: no-cache, no-store,
  // must-revalidate`, and Vite's content-hashed asset names mean a new build
  // references brand-new files that are never served stale. session.clearCache()
  // was removed (WARDEN-181): it is redundant for freshness (HTTP-cache-only)
  // and was the original suspect for wiping client state on launch — clearing
  // it every launch is unnecessary surface area. localStorage/IndexedDB live in
  // the userData dir and are not touched by loadURL here.
  win.loadURL(`http://${HOST}:${PORT}/?_t=${Date.now()}`);
  attachWindowStateCapture(win);
  win.on('closed', () => { win = null; });

  // Telemetry source (WARDEN-463): attach the RENDERER signal taps —
  // render-process-gone (→ crash) and unresponsive (→ performance-stall) — to
  // this window's webContents. Re-attached per window (createWindow runs again
  // if the window is recreated); with base consent off this subscribes to
  // nothing. See the main-process block in app.whenReady() for the consent seam.
  if (win.webContents) telemetry.attachRenderer(win.webContents);

  // Cache the persisted close-to-tray flag for the close intercept (avoids a
  // sync fs read on every close attempt) and, when ON, create the tray icon so
  // the first window close hides to tray. Only arm the intercept when the tray
  // actually attaches — otherwise the next close would hide the window with no
  // tray to restore it (stranded window). This mirrors the set handler's
  // refuse-on-failure self-heal (the 'window:set-close-to-tray' handler below).
  // A launch-time failure requires the platform to have degraded between a
  // successful toggle and this launch (e.g. an AppIndicator/SNI drop, a removed
  // build/icon.png, or a headless/Xvfb run); when it happens, self-heal the
  // persisted value to false so the next launch doesn't re-attempt and re-strand
  // (keeps cache == file == Settings display == behavior == false). WARDEN-330.
  const persistedCloseToTray = closeToTrayIsActive(saved);
  if (persistedCloseToTray) {
    closeToTray = createTray();
    if (!closeToTray) {
      saveWindowState(withCloseToTray(loadWindowState(), false));
    }
  } else {
    closeToTray = false;
  }
}

// --- Close-to-tray tray icon + menu (WARDEN-330) -------------------------------
// A persistent system-tray icon shown only while the pref is ON. Click (or the
// "Show" menu item) restores a hidden window; "Quit" sets isQuitting before
// app.quit() so the close intercept lets the quit through and before-quit tears
// the backend down. The tray lives for the app session; it is created/destroyed
// by createTray/destroyTray as the pref is toggled.
function showMainWindow() {
  if (win && !win.isDestroyed()) {
    win.show();
    win.focus();
  }
}

// WARDEN-1333 — the reachability guard the APPLICATION menu's window-targeting
// actions run through (the template wraps every injected action with it; see
// the REACHABILITY block in menu-template.cjs). With close-to-tray ON the
// window is hidden but alive, and the menu bar stays clickable in exactly that
// state — so a Settings push or a modal parented to the hidden window lands
// where nobody can see it. This restores the window ONLY when it is hidden:
// showMainWindow() is unconditional (that is what the tray's "Show" wants),
// but a menu action must not raise or steal focus from a window that is
// already visible. The pure decision lives in menu-template.cjs
// (windowNeedsRestore), electron-free and unit-tested; this is the live
// wiring the template's wrap calls before every window-targeting action.
function ensureMainWindowVisible() {
  if (windowNeedsRestore(win)) showMainWindow();
}

function buildTrayMenu() {
  return Menu.buildFromTemplate([
    { label: 'Show', click: () => showMainWindow() },
    { type: 'separator' },
    {
      label: 'Quit',
      click: () => {
        // Set isQuitting BEFORE app.quit() so (a) the window close intercept
        // (fired as app.quit() closes windows) lets the close proceed instead
        // of hiding to tray, and (b) before-quit's cleanup() tears the backend
        // down on a real quit. Mirrors the isQuitting flag set in before-quit.
        isQuitting = true;
        app.quit();
      },
    },
  ]);
}

function createTray() {
  if (tray) return true; // idempotent — never stack two icons
  // Mirror launch-at-login's graceful degradation (WARDEN-278): wrap the
  // platform call so an unsupported desktop, misconfigured AppIndicator/SNI,
  // bad image decode, or headless env can't throw out of the IPC handler or
  // createWindow — a throw at launch would boot-loop (the pref is persisted ON).
  // Returns whether the tray attached; the set handler refuses + keeps the flag
  // OFF on failure so the window is never hidden with no tray to restore it.
  // WARDEN-330.
  try {
    tray = new Tray(path.join(__dirname, '..', 'build', 'icon.png'));
    tray.setToolTip('Yatfa Warden');
    tray.setContextMenu(buildTrayMenu());
    tray.on('click', () => showMainWindow());
    return true;
  } catch (e) {
    console.warn('[warden:close-to-tray] Tray creation failed', e);
    tray = null;
    return false;
  }
}

function destroyTray() {
  if (!tray) return;
  tray.destroy();
  tray = null;
}

// IPC bridge (preload.cjs exposes these to the renderer as window.wardenWindow).
// The Settings toggle reads/writes the `remember` flag through these channels;
// main's window-state.json remains the single source of truth.
ipcMain.handle('window:get-remember-bounds', () => {
  return rememberIsActive(loadWindowState());
});
ipcMain.handle('window:set-remember-bounds', (_event, remember) => {
  const next = withRemember(loadWindowState(), remember === true);
  saveWindowState(next);
  return next.remember;
});

// Launch-at-login: the OS (not Warden's own file) is the source of truth, so
// unlike remember-bounds this reads/writes app.getLoginItemSettings() directly
// and needs no window-state.json field. Fully supported on macOS/Windows;
// limited on Linux — both handlers are wrapped in try/catch so a rejecting
// platform degrades to `false` (off) and never crashes. See WARDEN-278.
ipcMain.handle('window:get-launch-at-login', () => {
  try {
    return app.getLoginItemSettings().openAtLogin === true;
  } catch (e) {
    console.warn('[warden:launch-at-login] getLoginItemSettings failed', e);
    return false;
  }
});
ipcMain.handle('window:set-launch-at-login', (_event, openAtLogin) => {
  try {
    app.setLoginItemSettings({ openAtLogin: openAtLogin === true });
  } catch (e) {
    console.warn('[warden:launch-at-login] setLoginItemSettings failed', e);
  }
  try {
    return app.getLoginItemSettings().openAtLogin === true;
  } catch (e) {
    console.warn('[warden:launch-at-login] getLoginItemSettings failed', e);
    return false;
  }
});

// Close-to-tray (WARDEN-330): persisted in window-state.json (the simpler fit —
// there is no OS API for "hide on close"). Unlike launch-at-login the source of
// truth is Warden's own file, so the get handler returns the cached live flag
// (the same value the close intercept uses — initialized from the persisted file
// at createWindow and updated atomically with the file on set), guaranteeing the
// Settings toggle reflects the behavior the close button will actually have.
ipcMain.handle('window:get-close-to-tray', () => {
  return closeToTray === true;
});
ipcMain.handle('window:set-close-to-tray', (_event, on) => {
  if (on === true) {
    // Attach the tray BEFORE flipping the flag / persisting. If the platform
    // rejects the tray (createTray returns false), refuse the toggle: keep the
    // flag + persisted state OFF and return false. This mirrors launch-at-login
    // (WARDEN-278) and prevents stranding the window (hidden on next close with
    // no tray to restore it) and poisoning the next launch with a persisted-ON
    // but no-tray state. WARDEN-330.
    if (!createTray()) {
      closeToTray = false;
      saveWindowState(withCloseToTray(loadWindowState(), false));
      return false;
    }
  } else {
    destroyTray();
  }
  closeToTray = on === true;
  saveWindowState(withCloseToTray(loadWindowState(), closeToTray));
  return closeToTray;
});

// WARDEN-1256 — open an http(s) URL in the user's SYSTEM browser. The renderer's
// terminal URL links (Ctrl/Cmd+click in an agent pane) invoke this over the
// wardenWindow bridge; main is the only place with shell access, so the hardened
// webPreferences (contextIsolation: true, nodeIntegration: false) stay exactly as
// they are. shell.openExternal delegates to the OS default browser (not an
// Electron window, and it never navigates the app window). The scheme allow-list
// is enforced HERE, not in the renderer: a compromised renderer must not be able
// to aim openExternal at file:// or other OS handlers — only http/https are in
// scope for this feature (and for this handler). Returns true when the URL was
// handed to the OS, false when it was refused or the OS open failed.
ipcMain.handle('window:open-external', (_event, url) => {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
    console.warn('[warden:open-external] refused non-http(s) url:',
      typeof url === 'string' ? url.slice(0, 100) : typeof url);
    return false;
  }
  return shell.openExternal(url)
    .then(() => true)
    .catch((e) => {
      // openExternal rejects (no OS handler / OS refusal) rather than throwing
      // synchronously; degrade to false so the renderer never sees a rejection.
      console.warn('[warden:open-external] shell.openExternal failed', e);
      return false;
    });
});

// WARDEN-631 — PULL the current runtime telemetry drift status. The renderer queries
// this when the Settings telemetry section mounts so a window opened AFTER drift
// armed shows the correct state immediately (the push channel 'telemetry:runtime-
// status' handles live updates while Settings is open). Read-only; metadata only.
// Defensive: a pipeline failure degrades to { drifted: false } (no false alarm).
ipcMain.handle('telemetry:get-runtime-status', () => {
  try {
    return telemetryPipeline.getRuntimeStatus();
  } catch {
    return { drifted: false, deliveryFailing: false };
  }
});

// WARDEN-631 — clear the runtime drift breaker. The renderer invokes this when a
// "Test connection" probe returns 'connected' (the receiver is schema-matched
// again). A receiver fixed at the SAME url cannot otherwise clear the breaker
// in-session (setEndpoint no-ops on an unchanged url), so this is the recovery
// path that unwedges the user without an endpoint change or restart. clearRuntime-
// Drift is a no-op when drift is not armed, and emits the clear over the push
// channel so the renderer's warning dismisses itself. Returns the new status.
ipcMain.handle('telemetry:clear-runtime-drift', () => {
  try {
    telemetryPipeline.clearRuntimeDrift();
    return telemetryPipeline.getRuntimeStatus();
  } catch {
    return { drifted: false, deliveryFailing: false };
  }
});

// WARDEN-668 — PULL the local transmission log of ACTUAL send outcomes —
// verifiability's THIRD leg (the promise + preview legs ship in the renderer's
// TelemetryTransparency panel; this is what really landed on the wire). The ring
// is the same in-memory, session-scoped, bounded (cap 200) log the pipeline feeds
// on every real send (WARDEN-583). Read-only: readSnapshot returns entries() — a
// SNAPSHOT copy — so the renderer can never mutate pipeline state through it.
// Defensive: any failure degrades to [] (readSnapshot also guards a non-log),
// so the verifiability panel shows an honest "no sends" rather than crashing.
// Metadata only (entry shape: timestamp, endpointHost, schemaVersion, eventCount,
// outcome, attempts, status — host-only, never the full URL or payload). No new
// consent flag, no new data leaving the machine — this only makes already-
// recorded, user-owned data visible to the user who owns it.
ipcMain.handle('telemetry:transmission-log', () => readSnapshot(telemetryTransmissionLog));

// WARDEN-538 — RECEIVE the focused chat/session name context from the renderer.
// The renderer pushes { chatName?, sessionName? } on focus / active-pane change;
// main forwards it to the source's context holder so an extended-tier event can
// attach the correlation identifier. Pure context storage: the source attaches
// names ONLY when extended consent is on (which requires base), so this stores
// nothing-identifying-useful until the user has opted into the extended tier —
// and even then the sink's live-tier redactor is the final retain/drop gate.
// Always forwarded (not skipped when base is off): storing two strings is cheap,
// and keeping the context current means a name attaches the instant extended is
// later enabled rather than waiting for the next focus change. Defensive: a bad
// payload is normalized to "no context" by setContext itself.
ipcMain.handle('telemetry:set-context', (_event, ctx) => {
  try {
    telemetry.setContext(ctx);
  } catch {
    /* a context update must never crash the host */
  }
});

// WARDEN-637 — forward a renderer-process JS error to the consent-gated source.
// The renderer (React UI) forwards errors the main-process source cannot see on
// its own: a React render throw caught by ErrorBoundary (via the `wardenTelemetry`
// bridge's reportError), and global window `error` / `unhandledrejection` events
// (installed by installRendererErrorCapture in the web bundle — NOT preload; see
// the WARDEN-637 note in preload.cjs for the contextIsolation rationale).
// Both arrive on this one channel as a serializable
// { name, message, stack } (Error instances do not survive the contextBridge
// clone). recordRendererError builds a renderer-runtime error event from those
// fields (buildErrorEvent reads the serialized shape directly — refinement B) and
// routes it through the SAME consent-gated record() pipeline as main-process
// errors. It is a no-op while base consent is off (refinement D): the renderer
// forwards unconditionally, main drops it here — nothing is built, recorded, or
// sent until the user opts in. Paired with `ipcRenderer.send` (fire-and-forget,
// no return value) — NOT `invoke`/`handle`, so the forward is safe to fire from
// inside a global `unhandledrejection` listener with no floating promise to loop.
ipcMain.on('telemetry:renderer-error', (_event, serialized) => {
  try {
    telemetry.recordRendererError(serialized);
  } catch {
    /* a telemetry forward must never crash the host */
  }
});

// WARDEN-1385 — the renderer's folded pane-latency window (echo e2e / paint /
// long-task histograms, aggregates only, no pane keys by construction).
// Fire-and-forget `send`, same discipline as the error forward above: main is
// the consent gate (recordRendererPaneMetrics refuses the operational-metrics
// category), so the renderer forwarding unconditionally captures nothing until
// the user opts in. A malformed snapshot yields null from the builder and is
// dropped here — never trusted because it came from our own window.
ipcMain.on('telemetry:renderer-metrics', (_event, snapshot) => {
  try {
    recordRendererPaneMetrics(snapshot);
  } catch {
    /* a telemetry forward must never crash the host */
  }
});

// WARDEN-1424 — the renderer's workspace-shape COUNT window (six integers +
// two stamps, counts only — never a name, a title, a path or a hostname; the
// schema's closed-key check drops any injected extra). Fire-and-forget `send`,
// same discipline as the pane-metrics forward above: main is the consent gate
// (recordWorkspaceShapeWindow refuses the operational-metrics category), so
// the renderer forwarding unconditionally captures nothing until the user
// opts in. A malformed snapshot yields null from the builder and is dropped
// here — never trusted because it came from our own window.
ipcMain.on('telemetry:renderer-shape', (_event, snapshot) => {
  try {
    recordWorkspaceShapeWindow(snapshot);
  } catch {
    /* a telemetry forward must never crash the host */
  }
});

// WARDEN-1479 — the renderer's feature-usage window (closed-set capability
// names + per-capability counts, the feature-adoption category's carrying
// event; never a chat name, a title, a path or a hostname — the schema's
// closed-key + kebab-name checks drop any injected extra). Fire-and-forget
// `send`, same discipline as the shape forward above: main is the consent
// gate (recordFeatureUsageWindow refuses the feature-adoption category), so
// the renderer forwarding unconditionally captures nothing until the user
// opts in. A malformed snapshot yields null from the builder and is dropped
// here — never trusted because it came from our own window.
ipcMain.on('telemetry:renderer-usage', (_event, snapshot) => {
  try {
    recordFeatureUsageWindow(snapshot);
  } catch {
    /* a telemetry forward must never crash the host */
  }
});

// WARDEN-2282 — host a yatfa Session pane safely (contract WARDEN-2237 7.2/7.4).
// A pane is a <webview> on the yatfa origin (`webviewTag` is enabled on the main
// window, WARDEN-2286); this hook is what every attach goes through. Every attach is vetted synchronously against the
// connected yatfa origin (refused when it is unknown), the pane is pinned to its
// one URL, and the bearer is attached by the pane partition's header hook — to
// that origin only, fetched from the server child per request.
async function refreshYatfaPaneOrigin() {
  const r = await yatfaPaneCredentials.request();
  yatfaPaneOrigin = r.ok ? r.origin : null;
}

// WARDEN-2286 — the renderer asks for a pane's URL BEFORE it renders the
// <webview>, because the attach vet below is synchronous and only knows the yatfa
// origin once a credential reply has been seen. Returns { ok:true, src, partition } or
// { ok:false, reason }; never a token (preparePane keeps it out of the result).
ipcMain.handle('yatfa-pane:prepare', async (_event, agentId) => {
  const r = await yatfaPane.preparePane({ request: () => yatfaPaneCredentials.request(), agentId });
  if (r.ok) {
    yatfaPaneOrigin = r.origin;
    return { ok: true, src: r.src, partition: r.partition };
  }
  yatfaPaneOrigin = null;
  return { ok: false, reason: r.reason };
});

app.on('web-contents-created', (_event, contents) => {
  contents.on('will-attach-webview', (event, webPreferences, params) => {
    const m = params && typeof params.src === 'string'
      ? /^https?:\/\/[^/]+\/warden\/agents\/([^/]+)\/session$/.exec(params.src)
      : null;
    const expected = m && yatfaPaneOrigin ? yatfaPane.paneUrl(yatfaPaneOrigin, m[1]) : null;
    const vet = expected ? yatfaPane.vetPaneAttach(params, { expectedPaneUrl: expected, webPreferences }) : { ok: false };
    if (!vet.ok) {
      event.preventDefault();
      // The origin may simply not be known yet; learn it so a retry can succeed.
      refreshYatfaPaneOrigin().catch(() => {});
      return;
    }
    const origin = yatfaPaneOrigin;
    const paneSession = session.fromPartition(vet.partition);
    yatfaPane.installPaneAuth(paneSession, {
      origin,
      getToken: async () => {
        const r = await yatfaPaneCredentials.request();
        // A reply for a different origin than the pane's is not this pane's credential.
        return r.ok && r.origin === origin ? r.token : null;
      },
    });
    const onAttached = (_e, guest) => {
      if (guest.session !== paneSession) return; // another pane's attach
      contents.off('did-attach-webview', onAttached);
      yatfaPane.guardPane(guest, {
        paneUrl: expected,
        openExternal: (url) => { shell.openExternal(url).catch(() => {}); },
      });
    };
    contents.on('did-attach-webview', onAttached);
  });
});

app.whenReady().then(async () => {
  // Single-instance belt-and-braces (WARDEN-1346): a losing instance already
  // called app.quit() at module scope; this guards the quit-before-ready race
  // so no lock-held-only work (menu install, killStalePort, backend fork,
  // window) can ever run without the lock.
  if (!gotTheLock) return;

  // WARDEN-1376 — powerMonitor is only valid post-ready. Feed the suspend
  // clock, arm the telemetry heartbeat's suspension discriminator, and start
  // the local main-process stall monitor (attribution + shared journal, always
  // on — it needs no consent). Also: the OS-shutdown gesture. On Windows a
  // session end / update reboot does not run before-quit, and with
  // close-to-tray ON the window-close intercept HIDES the window instead of
  // letting the quit through — the process is then force-killed with its
  // crash-sentinel marker in place, and the NEXT launch reports an
  // unexpected-termination for what was a normal shutdown. Mark the quit,
  // clear the marker, tear down — best-effort, each guarded, because the OS
  // may kill us mid-flight anyway.
  try {
    powerMonitor.on('suspend', () => {
      try {
        // WARDEN-1406 — one authoritative stamp, two consumers: the local
        // suspendClock AND the fork (open marker). Stamping here (rather than
        // letting each consumer call Date.now()) keeps both sides' windows on
        // the same instant, and the fork's tracker accepts an explicit stamp
        // for exactly this reason.
        const at = Date.now();
        suspendClock.onSuspend(at);
        sendSuspendToServer({ type: 'telemetry-suspend-open', at });
      } catch { /* never the host's problem */ }
    });
    powerMonitor.on('resume', () => {
      try {
        const to = Date.now();
        // onResume returns the window it just closed (WARDEN-1406) — forwarded
        // verbatim so the fork's tracker holds the SAME {from, to} main's does.
        const closed = suspendClock.onResume(to);
        if (closed) sendSuspendToServer({ type: 'telemetry-suspend-close', from: closed.from, to: closed.to });
      } catch { /* never the host's problem */ }
    });
    powerMonitor.on('shutdown', () => {
      isQuitting = true;
      try { clearThisInstanceMarker(); } catch { /* best effort */ }
      try { telemetryTransmissionLog.flushSave(); } catch { /* best effort */ }
      cleanup();
      // Graceful window teardown if the OS gives us the milliseconds; before-quit
      // will re-run the marker clear + flushes, all idempotent.
      try { app.quit(); } catch { /* best effort */ }
    });
  } catch (e) {
    console.warn('[warden:power] powerMonitor wiring failed (suspension split disabled)', e);
  }
  telemetry.setSuspendClock((from, to) => suspendClock.spansSuspend(from, to));
  void startMainLoopMonitor();

  // Replace Electron's STOCK application menu (WARDEN-1280). Installed FIRST —
  // before the backend fork and the window — so the app never briefly shows the
  // stock template's "About Electron" / electronjs.org / New Window items, and so
  // a menu failure surfaces before anything depends on it. installApplicationMenu
  // swallows its own errors, so this can never block boot.
  installApplicationMenu();

  // WARDEN-2325 — Linux AppImage only: ask once whether to install, open the
  // installed copy, and apply an update a clean quit never applied. Runs before
  // the backend fork and the window, so handing over to another copy leaves
  // nothing to tear down. A no-op everywhere else.
  if (await runLinuxStartup()) return;
  // The startup step may have changed what the Help menu offers.
  installApplicationMenu();

  // WARDEN-1887 — packaged-only background update checks (startup delay +
  // periodic timer); a no-op in dev/unpackaged runs.
  installAutoUpdater();

  // WARDEN-1508 — arm main's process-memory sampler (unref'd timers; inert
  // while operational-metrics consent is off).
  processMemoryProducer.start();

  // Kill any stale server from a previous run
  killStalePort();

  // Restore the transmission-log ring from the persisted audit file BEFORE any send
  // can fire (constraint A: the file is read post-ready; the ring is seeded before
  // the transport is swapped + consent applied below, so no record() can race the
  // seed). A routine Warden restart no longer blanks Settings → telemetry →
  // "Recent send outcomes" — the pre-restart audit is restored. WARDEN-782.
  telemetryTransmissionLog.seed(loadTransmissionLog());

  // Start the backend (ESM — can't require() it, so fork it). The explicit 4th
  // 'ipc' stdio slot documents + guarantees the fork's built-in IPC channel,
  // which the server child uses to forward telemetry pref changes here (where
  // the source + pipeline live) so a Settings flip takes effect on the next
  // signal without a restart. stdout/stderr remain piped (fds 0–2 unchanged).
  // WARDEN-524.
  serverProcess = fork(path.join(__dirname, '..', 'src', 'server.js'), [], {
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
  });
  // WARDEN-1406 — replay the suspend history ONCE at fork spawn. The fork is
  // born at app boot with no memory of any suspend that happened before it
  // existed (a crash-restart after the lid was closed, or the same session's
  // earlier doze cycles), so its discrimination would start blank and the first
  // post-spawn sleep could still read as a freeze. The replay carries the
  // retained closed windows plus any in-flight suspend; the child applies them
  // into the same pure tracker main uses. Node buffers fork IPC until the
  // child registers its listener, so ordering (replay before any live
  // open/close) is guaranteed.
  try {
    const snap = suspendClock.snapshot();
    sendSuspendToServer({
      type: 'telemetry-suspend-replay',
      windows: snap.closed,
      openAt: snap.openFrom,
    });
  } catch { /* best effort — the child degrades to ceiling-only discrimination */ }
  // WARDEN-2252 — the OS-keychain cipher for the yatfa credential store. The
  // server child cannot reach safeStorage, so push whether a REAL keychain is
  // available once (Node buffers fork IPC until the child listens) and answer
  // its encrypt/decrypt requests in the message handler below. Nothing is
  // logged: requests carry the token.
  try {
    yatfaCipherState = yatfaCipher.describeCipher({ safeStorage, platform: process.platform });
    sendToServer({ type: yatfaCipher.STATUS_TYPE, available: yatfaCipherState.available });
  } catch { /* best effort — the child stays cipher-unavailable (file fallback) */ }
  serverProcess.stdout.on('data', (d) => console.log(`[server] ${d.toString().trim()}`));
  serverProcess.stderr.on('data', (d) => console.error(`[server] ${d.toString().trim()}`));
  serverProcess.on('exit', (code) => {
    console.error(`[server] exited with code ${code}`);
  });

  // Live telemetry-config channel (WARDEN-524). PUT /api/config is serviced
  // inside the server child (which also persists + clamps the prefs); this
  // listener forwards its telemetry-config messages to the main-process
  // source/pipeline so a consent/endpoint toggle starts/stops capture
  // immediately — the success criterion that a runtime change needs no restart.
  serverProcess.on('message', (msg) => {
    // WARDEN-2282 — Session-pane credential reply from the server child. Never logged.
    if (yatfaPaneCredentials.handleMessage(msg)) return;
    // WARDEN-2252 — keychain cipher request from the server child.
    if (msg && msg.type === yatfaCipher.REQUEST_TYPE) {
      sendToServer(yatfaCipher.handleCipherRequest(
        { safeStorage, available: yatfaCipherState.available },
        msg,
      ));
      return;
    }
    // WARDEN-1258 — the server child's file-exists probe metrics window. The
    // server aggregates (counts / ok-fail / latency histograms, aggregates
    // only — never a path or hostname) and forwards the closed window here,
    // because the consent-gated pipeline + transport live in MAIN. Building
    // the schema event and recording it routes through the SAME gates every
    // other event passes: consent → redact → validate → send. A malformed
    // snapshot is dropped pre-send by the pipeline's validator (never sent).
    if (msg && msg.type === 'telemetry-metrics') {
      recordOperationalMetricsWindow(msg.snapshot);
    }
    // WARDEN-1278 — the server child's event-loop STALL window. Same shape of
    // channel as the metrics window above and the same gates; the difference is
    // the event it builds carries `runtime: 'server'`, which the v6 schema
    // introduced precisely so a freeze in the backend child can be reported as
    // having happened THERE. The owner's local stall channels (stalls.jsonl,
    // the stderr line, /api/diagnostics/stalls) are untouched by this path.
    if (msg && msg.type === 'telemetry-stalls') {
      recordServerStallWindow(msg.snapshot);
    }
    // WARDEN-1416 — the server child's workspace-NAMES window, the `names`
    // category's own carrying event (that category's dead switch, closed).
    // Same channel shape as the two windows above and the same gates: the
    // producer gates on `names` alone and drops out-of-consent windows at
    // flush; this receipt re-checks `names` before building. The event carries
    // the bounded sidebar-name list + the true count — never content, never a
    // path or hostname (the redactor scrubs the names like any retained
    // string).
    if (msg && msg.type === 'telemetry-names') {
      recordWorkspaceNamesWindow(msg.snapshot);
    }
    // WARDEN-1508 — the server child's process-memory window (RSS / heap /
    // process age, numbers only). Same channel shape and gates as the windows
    // above; the runtime is fixed to `server` by the receipt.
    if (msg && msg.type === 'telemetry-process-memory') {
      recordServerProcessMemoryWindow(msg.snapshot);
    }
    if (msg && msg.type === 'telemetry-config') {
      // The server forwards the already-sanitized per-category consent under
      // `categories` ({ incidents: bool, names: bool }); map it back onto the
      // registry's config keys. Anything absent stays as it was (and defaults off).
      const categories = msg.categories && typeof msg.categories === 'object' ? msg.categories : {};
      const forwarded = {};
      for (const cat of TELEMETRY_CATEGORIES) {
        if (typeof categories[cat.id] === 'boolean') forwarded[cat.configKey] = categories[cat.id];
      }
      applyTelemetryConfig({
        ...forwarded,
        telemetryEndpoint: msg.endpoint,
        telemetryAuthToken: msg.authToken,
      });
    }
  });

  // Clean up server when Electron is killed externally
  process.on('SIGTERM', cleanup);
  process.on('SIGINT', cleanup);

  // Wire the real transport (src/telemetry-send.js — ESM, so dynamic import) and
  // hot-swap it into the pipeline via the setSend seam. Dynamic import() of an
  // ESM src/ file is supported inside the packaged asar since Electron 28
  // (warden ships Electron 43) and electron/ is unbundled, so this is not
  // transpiled. The pipeline was constructed with the default noop transport, so
  // a load failure leaves telemetry inert (sends nothing) rather than half-wired
  // — and nothing reaches the transport until baseConsent is applied below, so
  // the ordering is safe. WARDEN-524.
  try {
    const transport = await import(srcModuleUrl('telemetry-send.js'));
    telemetryPipeline.setSend(transport.send);
  } catch (e) {
    console.warn('[warden:telemetry] transport module failed to load; telemetry stays inert', e);
  }

  // Telemetry source (WARDEN-463): attach the MAIN-process signal taps. With
  // base consent off (the default) this subscribes to nothing; it only begins
  // capturing once applyTelemetryConfig turns a collecting category on from the persisted
  // pref. The renderer taps are attached per-window inside createWindow()
  // (win.webContents).
  telemetry.attachMain(process);
  // CONSENT + ENDPOINT, read from the persisted config at boot (the live-change
  // channel is the fork's IPC, not re-reads). Replaces the old hardcoded
  // hardcoded all-off consent: a user who opted in (a collecting category on +
  // endpoint set) now captures for real, while off-by-default / consent-off /
  // no-endpoint are all preserved (the transport is the last gate). WARDEN-524.
  applyTelemetryConfig(readTelemetryPrefs());

  // Crash sentinel (WARDEN-687): detect a main-process hard kill from a PRIOR
  // run BEFORE writing this instance's marker (so the pass never detects itself).
  // Emits one consent-gated crash per dead-PID marker (off → nothing), clears
  // those markers (consent-independent — no re-emit on a second relaunch), then
  // writes THIS instance's marker. Runs synchronously at startup — before the
  // window loads — so a crash during window load is still captured next launch.
  runCrashSentinelDetection();
  writeThisInstanceMarker();

  waitForServer(createWindow);
});

function cleanup() {
  try { if (updater) updater.stop(); } catch {}
  // Tear down the telemetry taps so no listener outlives quit (defensive; the
  // process is exiting anyway).
  try { telemetry.dispose(); } catch {}
  // Stop the local main-process stall monitor (WARDEN-1376) — its unref'd
  // heartbeat must never be (or keep) work on the quit path.
  try { if (mainLoopMonitor) mainLoopMonitor.stop(); } catch {}
  if (serverProcess) {
    try { serverProcess.kill('SIGTERM'); } catch {}
    // Force kill after 2s if still alive
    setTimeout(() => { try { serverProcess.kill('SIGKILL'); } catch {} }, 2000);
  }
}

app.on('window-all-closed', () => { cleanup(); app.quit(); });

// Single-instance raise (WARDEN-1346): the ONE thing a second launch does
// instead of booting — it asks the running instance to come forward. Covers
// the two real hidden-alive states: close-to-tray (WARDEN-330) hides the
// window but leaves it alive, and minimize. showMainWindow() (above) is the
// unconditional show+focus gesture — correct here because a second launch IS
// an explicit request to be raised, unlike the menu's
// ensureMainWindowVisible(), which deliberately restores only when hidden.
app.on('second-instance', () => {
  if (win && !win.isDestroyed() && win.isMinimized()) win.restore();
  showMainWindow();
  // macOS: also bring the whole app forward (Dock behavior), like a Dock
  // icon click would — Linux/Windows already focus via win.focus() above.
  if (process.platform === 'darwin') app.focus({ steal: true });
});

app.on('before-quit', () => {
  // Mark a real quit BEFORE the window close events fire (app.quit() runs
  // before-quit, then closes each window) so the close-to-tray intercept does
  // not hide the window and block the quit. Covers every real-quit path — tray
  // Quit, Cmd+Q / Alt+F4→quit, OS logout/shutdown — not just the tray menu.
  // WARDEN-330.
  isQuitting = true;
  // Flush any pending bounds capture as a safety net (the window 'close' handler
  // already flushes; this covers an app.quit() that bypasses per-window close).
  // SYNC save (WARDEN-1376): at quit the async write would race process teardown.
  if (win && !win.isDestroyed()) {
    if (captureTimer) { clearTimeout(captureTimer); captureTimer = null; }
    {
      const b = win.getBounds();
      const next = captureBounds(loadWindowState(), b, win.isMaximized());
      if (next) saveWindowStateSync(next);
    }
  }
  // Crash sentinel (WARDEN-687): clear THIS instance's marker on a real quit so a
  // clean quit → relaunch lands ZERO crash events (DONE criterion #2). Per-PID
  // keying means a concurrent instance's marker is untouched. A hard kill never
  // reaches before-quit, so the marker stays for the next launch to detect.
  clearThisInstanceMarker();
  // Transmission log (WARDEN-782): flush any pending debounced save so the last
  // sends are durable if the app closes mid-debounce (mirrors the window-state
  // flush-on-quit above). No-op when nothing is pending; never breaks the quit path.
  try { telemetryTransmissionLog.flushSave(); } catch {}
  cleanup();
});
