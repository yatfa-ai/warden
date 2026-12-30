'use strict';

// Linux AppImage self-install and startup update-apply (WARDEN-2325) — the
// file work behind linux-install-core.cjs. Electron-free by injection like
// updater.cjs: `fs`, the dialogs (`ui`), the relaunch and the cache refresh are
// passed in, so web/linux-install.test.mjs drives every scenario against a
// real temp directory with fake dialogs. main.cjs wires the live Electron APIs.
//
// WHAT WARDEN WRITES, AND ONLY WHEN THE USER SAYS "INSTALL":
//   ~/Applications/yatfa-warden.AppImage                          the copy (no version in the name)
//   $XDG_DATA_HOME/applications/yatfa-warden.desktop              the application-list entry
//   $XDG_DATA_HOME/icons/hicolor/512x512/apps/yatfa-warden.png    its icon
// plus, in the app's userData, linux-install.json recording what it created
// (a SHA-256 of each text/icon file as written). "Just run" stores only
// { answer: 'just-run' } there and touches nothing else.
//
// OWNERSHIP RULE: a file is Warden's only while its current hash equals the one
// recorded when Warden wrote it. A .desktop entry (or icon) that exists but does
// not match — made by hand, by another tool, or edited by the user — is never
// overwritten and never removed.
const nodeFs = require('node:fs');
const nodePath = require('node:path');
const crypto = require('node:crypto');
const core = require('./linux-install-core.cjs');

const STATE_VERSION = 1;

function emptyState() {
  return { v: STATE_VERSION, answer: null, install: null, lastApply: null };
}

function loadState(file, fs = nodeFs) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!j || typeof j !== 'object') return emptyState();
    return {
      ...emptyState(),
      answer: j.answer === 'install' || j.answer === 'just-run' ? j.answer : null,
      install: j.install && typeof j.install === 'object' ? j.install : null,
      lastApply: j.lastApply && typeof j.lastApply === 'object' ? j.lastApply : null,
    };
  } catch {
    return emptyState();
  }
}

function saveState(file, state, fs = nodeFs) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(nodePath.dirname(file), { recursive: true });
  // Null members are not written: after "Just run" the file holds only the answer.
  const out = { v: STATE_VERSION };
  for (const [k, v] of Object.entries(state)) if (v !== null && v !== undefined && k !== 'v') out[k] = v;
  fs.writeFileSync(tmp, JSON.stringify(out, null, 2));
  fs.renameSync(tmp, file);
}

function exists(fs, p) {
  try { fs.statSync(p); return true; } catch { return false; }
}

function sha(data, algo = 'sha256', enc = 'hex') {
  return crypto.createHash(algo).update(data).digest(enc);
}

/** Streaming file hash (an AppImage is ~100 MB — never read it into one Buffer). */
function hashFile(fs, file, algo = 'sha256', enc = 'hex') {
  const h = crypto.createHash(algo);
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1024 * 1024);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return h.digest(enc);
}

function readTextIfExists(fs, file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

/** Copy next to the destination, then rename over it: the destination is never half-written or absent. */
function copyAtomic(fs, src, dest, mode) {
  const tmp = `${dest}.${process.pid}.${Date.now().toString(36)}.tmp`;
  try {
    fs.copyFileSync(src, tmp);
    if (mode != null) fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, dest);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* nothing staged */ }
    throw e;
  }
}

function writeAtomic(fs, dest, data) {
  const tmp = `${dest}.${process.pid}.${Date.now().toString(36)}.tmp`;
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, dest);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* nothing staged */ }
    throw e;
  }
}

const errMsg = (e) => (e && e.message ? e.message : String(e));

/**
 * Copy the AppImage, then write its launcher entry and icon. Returns
 * { state, result } — the caller persists `state`. `result.appImage` is
 * 'copied' | 'unchanged' | 'error'; the launcher entry is only created when the
 * copy is in place (an entry pointing at a missing program is exactly the bug
 * this feature exists to prevent).
 */
function installToSystem({ fs = nodeFs, paths, state, sourceAppImage, iconSource, version, refreshCaches = () => {} }) {
  const prev = state.install || {};
  const result = { appImage: 'error', desktop: 'skipped', icon: 'skipped', errors: [] };
  const install = {
    appImage: paths.appImage,
    desktop: null,
    icon: null,
    desktopSha256: null,
    iconSha256: null,
    createdAppsDir: Boolean(prev.createdAppsDir),
    version: version || null,
  };

  try {
    if (!exists(fs, paths.appsDir)) install.createdAppsDir = true;
    fs.mkdirSync(paths.appsDir, { recursive: true });
    if (nodePath.resolve(sourceAppImage) === nodePath.resolve(paths.appImage)) {
      result.appImage = 'unchanged';
    } else {
      copyAtomic(fs, sourceAppImage, paths.appImage, 0o755);
      result.appImage = 'copied';
    }
  } catch (e) {
    result.errors.push(`copy: ${errMsg(e)}`);
    return { state: { ...state, install: state.install || null }, result };
  }

  // Icon: write when absent, or when it is still byte-for-byte what Warden wrote.
  try {
    const iconBytes = fs.readFileSync(iconSource);
    const iconSha = sha(iconBytes);
    const existing = exists(fs, paths.icon) ? hashFile(fs, paths.icon) : null;
    if (existing === null || (prev.iconSha256 && existing === prev.iconSha256)) {
      fs.mkdirSync(paths.iconDir, { recursive: true });
      if (existing !== iconSha) writeAtomic(fs, paths.icon, iconBytes);
      install.icon = paths.icon;
      install.iconSha256 = iconSha;
      result.icon = existing === null ? 'created' : (existing === iconSha ? 'unchanged' : 'updated');
    } else {
      result.icon = 'kept-existing';
      // Still Warden's by earlier record (merely edited since): keep the record so Remove reports it kept.
      if (prev.icon && prev.iconSha256) { install.icon = prev.icon; install.iconSha256 = prev.iconSha256; }
    }
  } catch (e) {
    result.icon = 'error';
    result.errors.push(`icon: ${errMsg(e)}`);
  }

  // Launcher entry: never overwrite one Warden did not write unedited.
  try {
    const text = core.buildDesktopEntry({ execPath: paths.appImage });
    const existing = readTextIfExists(fs, paths.desktop);
    const mine = existing !== null && prev.desktopSha256 && sha(existing) === prev.desktopSha256;
    if (existing === null || mine) {
      fs.mkdirSync(paths.desktopDir, { recursive: true });
      if (existing !== text) writeAtomic(fs, paths.desktop, text);
      install.desktop = paths.desktop;
      install.desktopSha256 = sha(text);
      result.desktop = existing === null ? 'created' : (existing === text ? 'unchanged' : 'updated');
    } else {
      result.desktop = 'kept-existing';
      if (prev.desktop && prev.desktopSha256) { install.desktop = prev.desktop; install.desktopSha256 = prev.desktopSha256; }
    }
  } catch (e) {
    result.desktop = 'error';
    result.errors.push(`launcher: ${errMsg(e)}`);
  }

  try { refreshCaches(paths); } catch { /* best effort: GNOME also watches the directories */ }
  return { state: { ...state, answer: 'install', install }, result };
}

/** Overwrite the installed copy with a newer downloaded AppImage. */
function updateInstalledCopy({ fs = nodeFs, paths, state, sourceAppImage, version }) {
  copyAtomic(fs, sourceAppImage, paths.appImage, 0o755);
  const install = { ...(state.install || { appImage: paths.appImage, desktop: null, icon: null, desktopSha256: null, iconSha256: null, createdAppsDir: false }), version: version || null };
  return { ...state, install };
}

/**
 * Delete what Warden created and nothing else. A launcher entry or icon whose
 * content no longer matches what Warden wrote stays on disk and is reported in
 * `kept`.
 */
function removeFromSystem({ fs = nodeFs, paths, state, refreshCaches = () => {} }) {
  const install = state.install;
  const removed = [];
  const kept = [];
  if (!install) return { state: { ...state, answer: null }, removed, kept };

  const dropIfOurs = (file, recordedSha, hasher) => {
    if (!file || !exists(fs, file)) return;
    if (recordedSha && hasher(file) === recordedSha) {
      try { fs.unlinkSync(file); removed.push(file); } catch (e) { kept.push({ file, why: errMsg(e) }); }
    } else {
      kept.push({ file, why: 'not created by Warden or edited since' });
    }
  };
  dropIfOurs(install.desktop, install.desktopSha256, (f) => sha(fs.readFileSync(f, 'utf8')));
  dropIfOurs(install.icon, install.iconSha256, (f) => hashFile(fs, f));

  const copy = install.appImage || paths.appImage;
  if (exists(fs, copy)) {
    try { fs.unlinkSync(copy); removed.push(copy); } catch (e) { kept.push({ file: copy, why: errMsg(e) }); }
  }
  if (install.createdAppsDir) {
    try { fs.rmdirSync(nodePath.dirname(copy)); } catch { /* not empty: the user keeps their other files */ }
  }
  try { refreshCaches(paths); } catch { /* best effort */ }
  // Back to "never asked": opening a downloaded AppImage offers to install again.
  return { state: { ...state, answer: null, install: null }, removed, kept };
}

/** The updater's pending download, as electron-updater left it (pending/update-info.json). */
function readPending({ fs = nodeFs, cacheRoot }) {
  const dir = nodePath.join(cacheRoot, 'pending');
  try {
    const info = JSON.parse(fs.readFileSync(nodePath.join(dir, 'update-info.json'), 'utf8'));
    if (!info || typeof info.fileName !== 'string' || typeof info.sha512 !== 'string') return null;
    const base = nodePath.basename(info.fileName);
    if (base !== info.fileName) return null; // a name carrying a path is not ours
    const file = nodePath.join(dir, base);
    return { dir, file, fileName: base, sha512: info.sha512, fileExists: exists(fs, file) };
  } catch {
    return null;
  }
}

/**
 * Swap the verified pending AppImage in for the running one. The new file is
 * staged next to its destination and renamed into place, so the app is never
 * absent from disk mid-apply.
 */
function applyPendingUpdate({ fs = nodeFs, pending, runningPath }) {
  const sum = hashFile(fs, pending.file, 'sha512', 'base64');
  if (sum !== pending.sha512) return { applied: false, reason: 'checksum-mismatch' };
  const { destination, removeOld } = core.applyDestination({ runningPath, pendingFileName: pending.fileName });
  copyAtomic(fs, pending.file, destination, 0o755);
  if (removeOld) { try { fs.unlinkSync(runningPath); } catch { /* already gone */ } }
  try { fs.unlinkSync(pending.file); } catch { /* the cache is disposable */ }
  try { fs.unlinkSync(nodePath.join(pending.dir, 'update-info.json')); } catch { /* ditto */ }
  return { applied: true, destination };
}

/**
 * The whole feature, behind one object. Never throws out of `startup()`: any
 * failure is logged and the app opens normally.
 *
 * @param {object} o
 * @param {string} o.platform @param {object} o.env @param {boolean} o.isPackaged
 * @param {string} o.home @param {string} o.stateFile  userData/linux-install.json
 * @param {string} o.iconSource  path of the 512px PNG shipped with the app
 * @param {string} o.appVersion
 * @param {string} o.cacheRoot   electron-updater's cache dir (holds pending/)
 * @param {object} o.ui  { askInstall(): 'install'|'just-run', offerUpdate({installedVersion, runningVersion}): 'update'|'open-installed',
 *                         notify({message, detail}) }
 * @param {(execPath:string)=>void} o.relaunch  start `execPath` and end this process
 */
function createLinuxInstaller({
  fs = nodeFs, platform, env = {}, isPackaged, home, stateFile, iconSource, appVersion, cacheRoot,
  ui, relaunch, refreshCaches = () => {}, now = () => Date.now(), log = () => {},
} = {}) {
  const paths = core.resolvePaths({ home, env });
  const real = (p) => { try { return fs.realpathSync(p); } catch { return nodePath.resolve(p); } };
  const active = core.isAppImageRun({ platform, env, isPackaged });
  const runningPath = active ? real(env.APPIMAGE) : null;
  // Set by a process that is handing over to another copy: the receiving process
  // must not hand over again (the loop guard), and must not leak the flag into
  // the shells it spawns, so it is consumed here.
  const handoff = Boolean(env.WARDEN_LINUX_HANDOFF);
  delete env.WARDEN_LINUX_HANDOFF;

  const load = () => loadState(stateFile, fs);
  const save = (s) => { try { saveState(stateFile, s, fs); } catch (e) { log('state save failed', errMsg(e)); } };

  function availability() {
    if (!active) return { canInstall: false, canRemove: false };
    return core.menuAvailability({
      platform, env, isPackaged, state: load(), installedExists: exists(fs, paths.appImage),
    });
  }

  function handOverTo(execPath) {
    relaunch(execPath);
    return true;
  }

  // Menu "Add to Application List…" and the first-launch "Install" answer.
  // Returns true when the process is handing over to the installed copy.
  async function installNow() {
    if (!active) return { handedOver: false, result: null };
    const { state, result } = installToSystem({
      fs, paths, state: load(), sourceAppImage: runningPath, iconSource, version: appVersion, refreshCaches,
    });
    if (result.appImage !== 'error') save(state);
    if (result.appImage === 'error') {
      await ui.notify({ message: "Couldn't install Yatfa Warden", detail: `${result.errors.join('\n')}\n\nWarden keeps running from where it is; nothing was added to your application list.` });
      return { handedOver: false, result };
    }
    const notes = [];
    if (result.desktop === 'kept-existing') notes.push(`An application-list entry named ${core.DESKTOP_FILE_NAME} already exists and was not created by Warden (or was edited), so it was left untouched. Warden is installed but may not appear in the list.`);
    if (result.icon === 'kept-existing') notes.push('An icon with the same name already exists and was left untouched.');
    for (const e of result.errors) notes.push(e);
    if (notes.length) await ui.notify({ message: 'Yatfa Warden was installed', detail: notes.join('\n\n') });
    // Relaunch from the installed copy so the process the user sees is the one that updates in place.
    if (result.appImage === 'copied') { env.WARDEN_LINUX_HANDOFF = '1'; return { handedOver: handOverTo(paths.appImage), result }; }
    return { handedOver: false, result };
  }

  async function removeNow() {
    const state = load();
    if (!state.install) return { removed: [], kept: [] };
    const runningCopy = runningPath != null && real(state.install.appImage || paths.appImage) === runningPath;
    const out = removeFromSystem({ fs, paths, state, refreshCaches });
    save(out.state);
    return { ...out, removedRunningCopy: runningCopy && out.removed.includes(state.install.appImage || paths.appImage) };
  }

  // Everything that must happen before the first window. Resolves true when the
  // process is relaunching (the caller must not carry on booting).
  async function startup() {
    if (!active) return false;
    try {
      let state = load();
      if (!handoff) {
        const installedExists = exists(fs, paths.appImage);
        const decision = core.decideLaunch({
          platform, env: { ...env, APPIMAGE: runningPath }, isPackaged, state,
          installedPath: installedExists ? real(paths.appImage) : paths.appImage,
          installedExists, runningVersion: appVersion,
        });
        if (decision.action === 'record-version') {
          if (state.install.version !== appVersion) { state = { ...state, install: { ...state.install, version: appVersion } }; save(state); }
        } else if (decision.action === 'open-installed') {
          env.WARDEN_LINUX_HANDOFF = '1';
          return handOverTo(paths.appImage);
        } else if (decision.action === 'offer-update-installed') {
          const choice = await ui.offerUpdate({ installedVersion: decision.installedVersion, runningVersion: appVersion });
          if (choice === 'update') {
            try {
              state = updateInstalledCopy({ fs, paths, state, sourceAppImage: runningPath, version: appVersion });
              save(state);
            } catch (e) {
              await ui.notify({ message: "Couldn't update the installed copy", detail: `${errMsg(e)}\n\nOpening the installed version instead.` });
            }
          }
          env.WARDEN_LINUX_HANDOFF = '1';
          return handOverTo(paths.appImage);
        } else if (decision.action === 'prompt-install') {
          const choice = await ui.askInstall();
          if (choice === 'install') {
            const r = await installNow();
            if (r.handedOver) return true;
          } else {
            state = { ...state, answer: 'just-run' };
            save(state);
          }
        }
      }
      return applyPendingAtStartup();
    } catch (e) {
      log('linux startup failed; opening normally', errMsg(e));
      return false;
    }
  }

  // Apply an update downloaded earlier (and never applied — a clean quit is not
  // guaranteed: sleep, power loss, kill). Offline-capable: it reads the cache
  // electron-updater already filled and checks its recorded SHA-512. One attempt
  // per version, recorded BEFORE the attempt, so a failure opens the current
  // version normally and can never loop.
  function applyPendingAtStartup() {
    try {
      const state = load();
      const pending = readPending({ fs, cacheRoot });
      const decision = core.decidePendingApply({ currentVersion: appVersion, pending, lastApply: state.lastApply });
      if (!decision.apply) return false;
      save({ ...state, lastApply: { version: decision.version, at: now() } });
      const res = applyPendingUpdate({ fs, pending, runningPath });
      if (!res.applied) { log('pending update not applied', res.reason); return false; }
      env.WARDEN_LINUX_HANDOFF = '1';
      return handOverTo(res.destination);
    } catch (e) {
      log('applying the pending update failed; opening the current version', errMsg(e));
      return false;
    }
  }

  return { paths, active, availability, installNow, removeNow, startup, applyPendingAtStartup };
}

module.exports = {
  createLinuxInstaller,
  installToSystem,
  updateInstalledCopy,
  removeFromSystem,
  readPending,
  applyPendingUpdate,
  loadState,
  saveState,
  hashFile,
  emptyState,
};
