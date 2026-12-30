'use strict';

// Linux AppImage self-install — PURE decision core (WARDEN-2325). Deliberately
// ELECTRON-FREE and fs-free (the updater-core.cjs split): every rule that DECIDES
// something — where the installed copy and launcher live, what the .desktop
// entry says, whether to ask / open the installed copy / offer an update /
// apply a downloaded update at startup — is a pure function asserted in
// web/linux-install-core.test.mjs. linux-install.cjs does the file work and
// main.cjs the dialogs.
//
// WHY THE INSTALLED COPY HAS NO VERSION IN ITS NAME: the release artifact is
// yatfa-warden-<version>.AppImage. electron-updater's AppImageUpdater.doInstall
// deletes the running file and, when that file's name carries a x.y.z, writes
// the new one under the NEW versioned name — a launcher pointing at the old name
// then dangles, and GNOME silently hides a .desktop entry whose Exec program is
// missing. When the existing name has no x.y.z it overwrites in place, so the
// installed copy is always ~/Applications/yatfa-warden.AppImage.
const path = require('node:path');
const updaterCore = require('./updater-core.cjs');

const APP_ID = 'yatfa-warden';
const INSTALLED_FILE_NAME = `${APP_ID}.AppImage`;
const DESKTOP_FILE_NAME = `${APP_ID}.desktop`;
const ICON_FILE_NAME = `${APP_ID}.png`;
// 512x512 is a standard hicolor size; electron/linux-icon-512.png is generated
// from build/icon.png by scripts/make-linux-icon.mjs.
const ICON_SIZE = 512;

/** True when this process is a packaged Linux AppImage (the only place any of this applies). */
function isAppImageRun({ platform, env = {}, isPackaged } = {}) {
  return platform === 'linux' && Boolean(isPackaged) && typeof env.APPIMAGE === 'string'
    && path.isAbsolute(env.APPIMAGE) && !env.APPIMAGE.includes('\0');
}

/**
 * Every path the install touches, derived from HOME and XDG_DATA_HOME (an
 * XDG_DATA_HOME that is not absolute is ignored, per the XDG spec).
 */
function resolvePaths({ home, env = {} } = {}) {
  const dataHome = typeof env.XDG_DATA_HOME === 'string' && path.isAbsolute(env.XDG_DATA_HOME)
    ? env.XDG_DATA_HOME
    : path.join(home, '.local', 'share');
  const appsDir = path.join(home, 'Applications');
  const iconDir = path.join(dataHome, 'icons', 'hicolor', `${ICON_SIZE}x${ICON_SIZE}`, 'apps');
  const desktopDir = path.join(dataHome, 'applications');
  return {
    appsDir,
    appImage: path.join(appsDir, INSTALLED_FILE_NAME),
    desktopDir,
    desktop: path.join(desktopDir, DESKTOP_FILE_NAME),
    iconDir,
    icon: path.join(iconDir, ICON_FILE_NAME),
  };
}

/**
 * Quote a program path for a .desktop Exec key (Desktop Entry spec): wrap in
 * double quotes and backslash-escape " ` $ \ ; a literal % is written %%.
 * (The spec's backslash escaping is applied twice — once by the string-value
 * rule, once by the Exec-argument rule — hence the doubled backslash.)
 */
function quoteExecArg(arg) {
  const escaped = String(arg)
    .replace(/\\/g, '\\\\\\\\')
    .replace(/(["`$])/g, '\\\\$1')
    .replace(/%/g, '%%');
  return `"${escaped}"`;
}

/** The exact .desktop text Warden writes (and later hashes to recognise as its own). */
function buildDesktopEntry({ execPath }) {
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Yatfa Warden',
    'Comment=Dashboard for AI agent chats',
    `Exec=${quoteExecArg(execPath)}`,
    `Icon=${APP_ID}`,
    'Terminal=false',
    'Categories=Development;Utility;',
    '',
  ].join('\n');
}

const sameFile = (a, b) => typeof a === 'string' && typeof b === 'string' && path.resolve(a) === path.resolve(b);

/**
 * What to do at launch, before any window. `state` is the persisted
 * linux-install.json: { answer: 'install'|'just-run'|null, install: {...}|null }.
 *
 * Returns one of:
 *  - { action: 'none' }                      not an AppImage run, or nothing to do
 *  - { action: 'record-version' }            this IS the installed copy: remember its version
 *  - { action: 'prompt-install' }            first launch from a download: ask Install / Just run
 *  - { action: 'open-installed' }            an installed copy exists and is not older: open it
 *  - { action: 'offer-update-installed' }    the file just opened is NEWER than the installed copy
 */
function decideLaunch({
  platform, env = {}, isPackaged, state = {}, installedPath, installedExists, runningVersion,
} = {}) {
  if (!isAppImageRun({ platform, env, isPackaged })) return { action: 'none' };
  const runningPath = env.APPIMAGE;
  const install = state && state.install ? state.install : null;
  if (sameFile(runningPath, installedPath)) return { action: install ? 'record-version' : 'none' };
  if (installedExists) {
    const installedVersion = install && install.version ? install.version : null;
    if (installedVersion && updaterCore.isNewerVersion(installedVersion, runningVersion)) {
      return { action: 'offer-update-installed', installedVersion };
    }
    return { action: 'open-installed' };
  }
  // An answer of 'install' whose copy has since been deleted asks again: the
  // user's installation is gone, so the old answer no longer describes anything.
  if (state && state.answer === 'just-run') return { action: 'none' };
  return { action: 'prompt-install' };
}

/** Which menu items to show (Linux AppImage only). */
function menuAvailability({ platform, env = {}, isPackaged, state = {}, installedExists } = {}) {
  if (!isAppImageRun({ platform, env, isPackaged })) return { canInstall: false, canRemove: false };
  const install = state && state.install ? state.install : null;
  return {
    // Offered whenever there is no complete installation (copy + launcher entry).
    canInstall: !(install && installedExists && install.desktop),
    canRemove: Boolean(install),
  };
}

/** `updaterCacheDirName: warden-updater` out of resources/app-update.yml. */
function parseUpdaterCacheDirName(yml) {
  if (typeof yml !== 'string') return null;
  const m = /^updaterCacheDirName:\s*['"]?([A-Za-z0-9._-]+)['"]?\s*$/m.exec(yml);
  return m ? m[1] : null;
}

/** electron-updater's cache root on Linux: $XDG_CACHE_HOME or ~/.cache. */
function updaterCacheRoot({ home, env = {}, cacheDirName }) {
  const base = typeof env.XDG_CACHE_HOME === 'string' && path.isAbsolute(env.XDG_CACHE_HOME)
    ? env.XDG_CACHE_HOME
    : path.join(home, '.cache');
  return path.join(base, cacheDirName || 'warden-updater');
}

/** "yatfa-warden-0.1.131.AppImage" -> "0.1.131" (null for anything else). */
function versionFromAppImageName(fileName) {
  if (typeof fileName !== 'string') return null;
  const m = /^[A-Za-z0-9._-]*?-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)\.AppImage$/.exec(path.basename(fileName));
  return m && updaterCore.parseVersion(m[1]) ? m[1] : null;
}

/**
 * Should an already-downloaded update be applied NOW, at startup?
 *   pending = { fileName, sha512, fileExists } from the updater's pending/update-info.json
 *   lastApply = { version, at } — the previous startup attempt, if any.
 * Applies only a strictly newer, present, never-yet-attempted version: an
 * attempt that left the running version unchanged is NOT retried, so a failure
 * can never turn into a restart loop.
 */
function decidePendingApply({ currentVersion, pending, lastApply } = {}) {
  if (!pending || !pending.fileExists || !pending.sha512) return { apply: false, reason: 'nothing-pending' };
  const version = versionFromAppImageName(pending.fileName);
  if (!version) return { apply: false, reason: 'unreadable-version' };
  if (!updaterCore.isNewerVersion(currentVersion, version)) return { apply: false, reason: 'not-newer' };
  if (lastApply && lastApply.version === version) return { apply: false, reason: 'already-attempted', version };
  return { apply: true, version };
}

/**
 * Where an applied update lands. A name without an x.y.z (the installed copy)
 * is overwritten in place; a versioned name (a downloaded file) gets the
 * pending file's own versioned name next to it and the old file is removed —
 * the same rule electron-updater's doInstall applies.
 */
function applyDestination({ runningPath, pendingFileName }) {
  const base = path.basename(runningPath);
  if (base === path.basename(pendingFileName) || !/\d+\.\d+\.\d+/.test(base)) {
    return { destination: runningPath, removeOld: false };
  }
  return { destination: path.join(path.dirname(runningPath), path.basename(pendingFileName)), removeOld: true };
}

module.exports = {
  APP_ID,
  INSTALLED_FILE_NAME,
  DESKTOP_FILE_NAME,
  ICON_FILE_NAME,
  ICON_SIZE,
  isAppImageRun,
  resolvePaths,
  quoteExecArg,
  buildDesktopEntry,
  decideLaunch,
  menuAvailability,
  parseUpdaterCacheDirName,
  updaterCacheRoot,
  versionFromAppImageName,
  decidePendingApply,
  applyDestination,
};
