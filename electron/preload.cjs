// Yatfa Warden — Electron preload (CommonJS).
//
// The minimal, explicitly-allowlisted bridge between the renderer (web bundle)
// and the Electron main process for OS-level state that lives OUTSIDE the
// renderer's localStorage (see WARDEN-263, WARDEN-278). contextBridge keeps
// nodeIntegration off: the renderer only ever sees the async functions exposed
// on `window.wardenWindow` (remember-bounds + launch-at-login).
//
// The same web bundle runs in three contexts:
//   1. Electron desktop app  → window.wardenWindow is present (this file).
//   2. `npm run dev` browser → no preload; window.wardenWindow is undefined.
//   3. `node web/smoke.cjs`   → no preload; window.wardenWindow is undefined.
// The web layer feature-detects the bridge (web/src/lib/electron.ts) and
// no-ops cleanly when it is absent, so this file only ever ships in context 1.
// electron-builder's `electron/**/*` glob includes preload.cjs automatically.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('wardenWindow', {
  // Resolve to the current persisted `remember` flag (boolean). Main is the
  // source of truth; the renderer treats this as a display mirror only.
  getRememberWindowBounds: () => ipcRenderer.invoke('window:get-remember-bounds'),
  // Write the flag through to main (which persists it to window-state.json).
  // Returns the persisted value.
  setRememberWindowBounds: (remember) => ipcRenderer.invoke('window:set-remember-bounds', remember),
  // "Launch Warden at login" — main reads/writes the OS login items via
  // app.getLoginItemSettings()/setLoginItemSettings() (no window-state.json
  // field; the OS is the source of truth). Off by default. See WARDEN-278.
  getLaunchAtLogin: () => ipcRenderer.invoke('window:get-launch-at-login'),
  setLaunchAtLogin: (openAtLogin) => ipcRenderer.invoke('window:set-launch-at-login', openAtLogin),
  // "Close to tray" — main persists this to window-state.json and attaches/
  // detaches the Tray icon. When ON, closing the window hides it to the tray
  // (backend + desktop alerts stay alive) instead of quitting. Off by default
  // (opt-in). See WARDEN-330.
  getCloseToTray: () => ipcRenderer.invoke('window:get-close-to-tray'),
  setCloseToTray: (on) => ipcRenderer.invoke('window:set-close-to-tray', on),
  // WARDEN-1256 — open an http(s) URL in the OS browser. The renderer's terminal
  // URL links call this on Ctrl/Cmd+click; main validates the scheme (http/https
  // only) and hands the URL to shell.openExternal. Returns a boolean promise
  // (true = handed to the OS). Same allowlisted-bridge contract as the rest of
  // wardenWindow: the renderer passes one string and gets one boolean.
  openExternal: (url) => ipcRenderer.invoke('window:open-external', url),
  // WARDEN-1280 — the application menu's "Settings…" (CmdOrCtrl+,) item. The
  // menu lives in MAIN; the Settings page is RENDERER state (the uiStore's
  // settingsOpen), so opening it from the menu needs a main→renderer PUSH. This
  // is that subscription: main sends 'menu:open-settings' on the click, the web
  // bundle's one effect calls the same setSettingsOpen(true) the gear button
  // calls. Mirrors wardenTelemetry.onRuntimeStatus below — returns an
  // unsubscribe, and a throwing renderer callback can never crash main. Exposed
  // on wardenWindow (the app/window domain) rather than wardenTelemetry.
  onOpenSettings: (cb) => {
    const listener = () => {
      try { cb(); } catch { /* a renderer callback must never crash main */ }
    };
    ipcRenderer.on('menu:open-settings', listener);
    return () => ipcRenderer.removeListener('menu:open-settings', listener);
  },
  // WARDEN-1356 — the application menu's Edit ▸ Select All item. The item is a
  // wired click (the bare role is inert on the agent-pane surface), main pushes
  // 'menu:select-all' on the click, and the web bundle's one effect routes by
  // real DOM focus — the focused pane's term.selectAll() or, for a focused
  // field, document.execCommand('selectAll'), which is what keeps Select All
  // working in Settings. Same shape and guarantees as onOpenSettings above.
  onSelectAll: (cb) => {
    const listener = () => {
      try { cb(); } catch { /* a renderer callback must never crash main */ }
    };
    ipcRenderer.on('menu:select-all', listener);
    return () => ipcRenderer.removeListener('menu:select-all', listener);
  },
  // WARDEN-2286 — ask main for a yatfa Session pane's URL before rendering its
  // <webview>. Resolves { ok:true, src } | { ok:false, reason }; never a token.
  prepareYatfaPane: (agentId) => ipcRenderer.invoke('yatfa-pane:prepare', agentId),
});

// Telemetry runtime-status bridge (WARDEN-631). The drift flag lives in MAIN (the
// pipeline); this is the renderer's read-only window onto it — distinct from
// `wardenWindow` (OS window state) because runtime DELIVERY state is a different
// domain. getRuntimeStatus pulls the current value (called on Settings mount);
// onRuntimeStatus subscribes to live PUSH updates (fired only when drift arms or
// clears) and returns an unsubscribe. Same three-context feature-detection story
// as wardenWindow: absent in `npm run dev` + `node web/smoke.cjs`, present only in
// the Electron app, and the web layer no-ops cleanly when it is missing.
contextBridge.exposeInMainWorld('wardenTelemetry', {
  getRuntimeStatus: () => ipcRenderer.invoke('telemetry:get-runtime-status'),
  // WARDEN-668 — pull the local transmission log of ACTUAL send outcomes (the
  // verifiability third leg). Returns a snapshot array of metadata-only entries
  // the pipeline already records on every real send; the renderer's Settings
  // verifiability panel calls this on mount + a refresh interval. Read-only: the
  // main handler returns a copy (entries()), so this never exposes the live ring.
  // Degrades to [] on the main side (readSnapshot) when the pipeline throws.
  getTransmissionLog: () => ipcRenderer.invoke('telemetry:transmission-log'),
  // WARDEN-631 — clear the drift breaker when a Test-connection probe confirms the
  // receiver is schema-matched again (the in-session recovery path for a receiver
  // fixed at the same url). No-op when drift is not armed.
  clearRuntimeDrift: () => ipcRenderer.invoke('telemetry:clear-runtime-drift'),
  // WARDEN-538 — push the focused chat/session name to main so extended-tier
  // events can attach the correlation identifier. The renderer calls this on
  // focus / active-pane change. Pure context storage on the main side; names
  // attach only when the user has opted into the extended tier.
  setContext: (ctx) => ipcRenderer.invoke('telemetry:set-context', ctx),
  onRuntimeStatus: (cb) => {
    const listener = (_event, status) => {
      try { cb(status); } catch { /* a renderer callback must never crash main */ }
    };
    ipcRenderer.on('telemetry:runtime-status', listener);
    return () => ipcRenderer.removeListener('telemetry:runtime-status', listener);
  },
  // WARDEN-637 — forward a renderer-process JS error (a React render throw caught
  // by ErrorBoundary, a global `error` event, or an unhandled promise rejection)
  // to main's consent-gated telemetry source. The web bundle serializes the error
  // to { name, message, stack } BEFORE calling this — Error instances do not
  // survive the contextBridge clone (their stack/type are lost crossing the
  // boundary), so the renderer serializes in its own main world. Fire-and-forget
  // via `send` (not `invoke`): no response is needed, and avoiding a returned
  // promise keeps the forward safe to fire from inside a global
  // `unhandledrejection` listener (a rejecting invoke promise there could
  // re-trigger the listener and loop). Main gates this on base consent and drops
  // it when off (refinement D).
  //
  // WHY THE LISTENERS LIVE IN THE WEB BUNDLE, NOT HERE: under contextIsolation
  // (enabled in main.cjs) this preload runs in an ISOLATED world whose `window`
  // is a different object than the renderer's main-world `window` (Electron
  // context-isolation docs). A `window.addEventListener('error')` installed HERE
  // does NOT fire for errors thrown in the main world (the React app) — see
  // sentry-electron#316, which hit exactly this. So the global `error` /
  // `unhandledrejection` listeners are installed by the web bundle
  // (installRendererErrorCapture in web/src/lib/electron.ts), which runs in the
  // main world and CAN hear them; it feature-detects this bridge and no-ops in
  // dev/smoke. This method is the IPC seam the web bundle forwards through.
  reportError: (serialized) => ipcRenderer.send('telemetry:renderer-error', serialized),

  // WARDEN-1385 — forward a folded pane-latency window (aggregate histograms
  // only: counts, min/avg/max, fixed-boundary buckets over closed kebab-case
  // operation literals). Fire-and-forget via `send`, mirroring reportError:
  // no response is needed, and main is the consent gate — the receipt handler
  // refuses the operational-metrics category exactly like the server windows'
  // receipt (mid-flip re-check), and the pipeline's redact → validate remain
  // the wire's last line of defense. The snapshot can never carry a pane key:
  // the sampler folds into fixed-size accumulators keyed by constant literals.
  reportPaneMetrics: (snapshot) => ipcRenderer.send('telemetry:renderer-metrics', snapshot),

  // WARDEN-1424 — forward the renderer's closed workspace-shape window (COUNTS
  // only: workspaces / panes / chats + the window's peaks — six integers and
  // two stamps; no name, no title, no path, no hostname anywhere in the shape,
  // and the schema validator rejects any key outside the shape's own set).
  // Fire-and-forget via `send`, mirroring reportPaneMetrics: main is the
  // consent gate (the receipt handler refuses the operational-metrics category,
  // the mid-flip re-check), and the pipeline's redact → validate remain the
  // wire's last line of defense.
  reportWorkspaceShape: (snapshot) => ipcRenderer.send('telemetry:renderer-shape', snapshot),

  // WARDEN-1479 — forward the renderer's closed feature-usage window (the
  // feature-adoption category's carrying event: CLOSED-SET capability names +
  // per-capability use counts; no chat name, no content, no path, no
  // credential anywhere in the shape, and the schema validator rejects any
  // key outside the shape's own set or any name outside the kebab pattern).
  // Fire-and-forget via `send`, mirroring reportWorkspaceShape: main is the
  // consent gate (the receipt handler refuses the feature-adoption category,
  // the mid-flip re-check), and the pipeline's redact → validate remain the
  // wire's last line of defense.
  reportFeatureUsage: (snapshot) => ipcRenderer.send('telemetry:renderer-usage', snapshot),
});

// Auto-update bridge (WARDEN-1887). The update machinery lives in MAIN; the
// renderer only DISPLAYS state and relays two user gestures. Deliberately no URL
// parameter anywhere: 'openDownload' opens the URL main itself recorded, so a
// compromised renderer cannot aim it elsewhere. Absent in `npm run dev` + smoke
// (the web layer feature-detects it).
contextBridge.exposeInMainWorld('wardenUpdate', {
  getState: () => ipcRenderer.invoke('update:get-state'),
  checkNow: () => ipcRenderer.invoke('update:check'),
  installNow: () => ipcRenderer.invoke('update:install'),
  openDownload: () => ipcRenderer.invoke('update:open-download'),
  onState: (cb) => {
    const listener = (_event, state) => {
      try { cb(state); } catch { /* a renderer callback must never crash main */ }
    };
    ipcRenderer.on('update:state', listener);
    return () => ipcRenderer.removeListener('update:state', listener);
  },
});
