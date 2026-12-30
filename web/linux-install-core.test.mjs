// Pure decision core of the Linux AppImage self-install (WARDEN-2325): paths, the
// .desktop text, and every "what do we do at launch / at startup" decision.
// electron/linux-install-core.cjs is electron- and fs-free, so nothing is stubbed.
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { test, describe } from 'node:test';

const require = createRequire(import.meta.url);
const core = require('../electron/linux-install-core.cjs');
const updaterCore = require('../electron/updater-core.cjs');

const HOME = '/home/ann';
const INSTALLED = '/home/ann/Applications/yatfa-warden.AppImage';
const appImageEnv = (p) => ({ APPIMAGE: p });
const base = { platform: 'linux', isPackaged: true, installedPath: INSTALLED, runningVersion: '0.1.131' };

describe('resolvePaths', () => {
  test('puts the unversioned copy, entry and standard-size icon where GNOME looks', () => {
    const p = core.resolvePaths({ home: HOME, env: {} });
    assert.equal(p.appImage, INSTALLED);
    assert.equal(p.desktop, '/home/ann/.local/share/applications/yatfa-warden.desktop');
    assert.equal(p.icon, '/home/ann/.local/share/icons/hicolor/512x512/apps/yatfa-warden.png');
  });
  test('honours an absolute XDG_DATA_HOME and ignores a relative one (XDG spec)', () => {
    assert.equal(core.resolvePaths({ home: HOME, env: { XDG_DATA_HOME: '/data/x' } }).desktop, '/data/x/applications/yatfa-warden.desktop');
    assert.equal(core.resolvePaths({ home: HOME, env: { XDG_DATA_HOME: 'rel' } }).desktop, '/home/ann/.local/share/applications/yatfa-warden.desktop');
  });
  test('the installed file name carries no x.y.z, so electron-updater overwrites it in place', () => {
    assert.doesNotMatch(core.INSTALLED_FILE_NAME, /\d+\.\d+\.\d+/);
  });
});

describe('.desktop entry', () => {
  test('Exec is the absolute installed path, quoted; Icon is the theme name', () => {
    const t = core.buildDesktopEntry({ execPath: INSTALLED });
    assert.match(t, /^\[Desktop Entry\]\n/);
    assert.match(t, /^Exec="\/home\/ann\/Applications\/yatfa-warden\.AppImage"$/m);
    assert.match(t, /^Icon=yatfa-warden$/m);
    assert.match(t, /^Type=Application$/m);
    assert.match(t, /^Name=Yatfa Warden$/m);
  });
  test('quoteExecArg escapes the characters the Desktop Entry spec reserves', () => {
    assert.equal(core.quoteExecArg('/a b/c'), '"/a b/c"');
    assert.equal(core.quoteExecArg('/a"b'), '"/a\\\\"b"');
    assert.equal(core.quoteExecArg('/a$b`c'), '"/a\\\\$b\\\\`c"');
    assert.equal(core.quoteExecArg('/a\\b'), '"/a\\\\\\\\b"');
    assert.equal(core.quoteExecArg('/100%'), '"/100%%"');
  });
  test('is deterministic (its hash is how Warden later recognises it as its own)', () => {
    assert.equal(core.buildDesktopEntry({ execPath: INSTALLED }), core.buildDesktopEntry({ execPath: INSTALLED }));
  });
});

describe('isAppImageRun', () => {
  test('only a packaged Linux run with an absolute APPIMAGE', () => {
    assert.equal(core.isAppImageRun({ platform: 'linux', isPackaged: true, env: appImageEnv('/x/y.AppImage') }), true);
    assert.equal(core.isAppImageRun({ platform: 'linux', isPackaged: false, env: appImageEnv('/x/y.AppImage') }), false);
    assert.equal(core.isAppImageRun({ platform: 'linux', isPackaged: true, env: {} }), false);
    assert.equal(core.isAppImageRun({ platform: 'linux', isPackaged: true, env: appImageEnv('y.AppImage') }), false);
    assert.equal(core.isAppImageRun({ platform: 'win32', isPackaged: true, env: appImageEnv('/x/y.AppImage') }), false);
    assert.equal(core.isAppImageRun({ platform: 'darwin', isPackaged: true, env: appImageEnv('/x/y.AppImage') }), false);
  });
});

describe('decideLaunch', () => {
  const dl = appImageEnv('/home/ann/Downloads/yatfa-warden-0.1.131.AppImage');
  test('first launch from a download with no answer → ask', () => {
    assert.deepEqual(core.decideLaunch({ ...base, env: dl, state: {}, installedExists: false }), { action: 'prompt-install' });
  });
  test('"Just run" is remembered: never asked again, nothing else happens', () => {
    assert.deepEqual(core.decideLaunch({ ...base, env: dl, state: { answer: 'just-run' }, installedExists: false }), { action: 'none' });
  });
  test('an answer of install whose copy was deleted asks again', () => {
    assert.equal(core.decideLaunch({ ...base, env: dl, state: { answer: 'install', install: { version: '0.1.131' } }, installedExists: false }).action, 'prompt-install');
  });
  test('installed copy exists and is not older → open it', () => {
    const state = { answer: 'install', install: { version: '0.1.131' } };
    assert.equal(core.decideLaunch({ ...base, env: dl, state, installedExists: true }).action, 'open-installed');
    assert.equal(core.decideLaunch({ ...base, env: dl, state: { answer: 'install', install: { version: '0.1.140' } }, installedExists: true }).action, 'open-installed');
  });
  test('the opened file is newer than the installed copy → offer to update it', () => {
    const d = core.decideLaunch({ ...base, env: dl, state: { answer: 'install', install: { version: '0.1.124' } }, installedExists: true });
    assert.deepEqual(d, { action: 'offer-update-installed', installedVersion: '0.1.124' });
  });
  test('an installed copy of unknown version is opened, never replaced blindly', () => {
    assert.equal(core.decideLaunch({ ...base, env: dl, state: { answer: 'install', install: {} }, installedExists: true }).action, 'open-installed');
  });
  test('running the installed copy itself: record its version, never relaunch', () => {
    const state = { answer: 'install', install: { version: '0.1.124' } };
    assert.equal(core.decideLaunch({ ...base, env: appImageEnv(INSTALLED), state, installedExists: true }).action, 'record-version');
    assert.equal(core.decideLaunch({ ...base, env: appImageEnv(INSTALLED), state: {}, installedExists: true }).action, 'none');
  });
  test('not an AppImage run → nothing, on every other platform', () => {
    for (const platform of ['win32', 'darwin']) assert.equal(core.decideLaunch({ ...base, platform, env: dl, state: {}, installedExists: false }).action, 'none');
    assert.equal(core.decideLaunch({ ...base, isPackaged: false, env: dl, state: {}, installedExists: false }).action, 'none');
    assert.equal(core.decideLaunch({ ...base, env: {}, state: {}, installedExists: false }).action, 'none');
  });
});

describe('menuAvailability', () => {
  const env = appImageEnv('/home/ann/Downloads/yatfa-warden-0.1.131.AppImage');
  const m = (state, installedExists, e = env) => core.menuAvailability({ platform: 'linux', env: e, isPackaged: true, state, installedExists });
  test('just-run user can install later; nothing to remove', () => {
    assert.deepEqual(m({ answer: 'just-run' }, false), { canInstall: true, canRemove: false });
  });
  test('after install: remove is offered, install is not', () => {
    assert.deepEqual(m({ answer: 'install', install: { desktop: '/x.desktop' } }, true), { canInstall: false, canRemove: true });
  });
  test('an install whose launcher entry was never created (foreign file) can retry', () => {
    assert.deepEqual(m({ answer: 'install', install: { desktop: null } }, true), { canInstall: true, canRemove: true });
  });
  test('neither item exists off an AppImage run', () => {
    assert.deepEqual(m({}, false, {}), { canInstall: false, canRemove: false });
  });
});

describe('startup update apply decision', () => {
  const pending = (over = {}) => ({ fileName: 'yatfa-warden-0.1.131.AppImage', sha512: 'abc', fileExists: true, ...over });
  test('applies a strictly newer pending download', () => {
    assert.deepEqual(core.decidePendingApply({ currentVersion: '0.1.124', pending: pending() }), { apply: true, version: '0.1.131' });
  });
  test('same or older version, missing file, no checksum or no pending → no', () => {
    assert.equal(core.decidePendingApply({ currentVersion: '0.1.131', pending: pending() }).apply, false);
    assert.equal(core.decidePendingApply({ currentVersion: '0.1.140', pending: pending() }).apply, false);
    assert.equal(core.decidePendingApply({ currentVersion: '0.1.124', pending: pending({ fileExists: false }) }).apply, false);
    assert.equal(core.decidePendingApply({ currentVersion: '0.1.124', pending: pending({ sha512: '' }) }).apply, false);
    assert.equal(core.decidePendingApply({ currentVersion: '0.1.124', pending: null }).apply, false);
  });
  test('a version already attempted is never retried — the restart-loop guard', () => {
    const d = core.decidePendingApply({ currentVersion: '0.1.124', pending: pending(), lastApply: { version: '0.1.131', at: 1 } });
    assert.deepEqual(d, { apply: false, reason: 'already-attempted', version: '0.1.131' });
  });
  test('a later release than the failed one is attempted', () => {
    const d = core.decidePendingApply({ currentVersion: '0.1.124', pending: pending({ fileName: 'yatfa-warden-0.1.132.AppImage' }), lastApply: { version: '0.1.131', at: 1 } });
    assert.equal(d.apply, true);
  });
  test('an unreadable file name is not applied', () => {
    assert.equal(core.decidePendingApply({ currentVersion: '0.1.124', pending: pending({ fileName: 'weird.AppImage' }) }).apply, false);
  });
  test('versionFromAppImageName', () => {
    assert.equal(core.versionFromAppImageName('yatfa-warden-0.1.131.AppImage'), '0.1.131');
    assert.equal(core.versionFromAppImageName('/x/yatfa-warden-1.2.3-beta.1.AppImage'), '1.2.3-beta.1');
    assert.equal(core.versionFromAppImageName('yatfa-warden.AppImage'), null);
  });
  test('a name without x.y.z (installed copy) is overwritten in place; a versioned one is replaced by the new versioned name', () => {
    assert.deepEqual(core.applyDestination({ runningPath: INSTALLED, pendingFileName: 'yatfa-warden-0.1.131.AppImage' }), { destination: INSTALLED, removeOld: false });
    assert.deepEqual(
      core.applyDestination({ runningPath: '/d/yatfa-warden-0.1.124.AppImage', pendingFileName: 'yatfa-warden-0.1.131.AppImage' }),
      { destination: '/d/yatfa-warden-0.1.131.AppImage', removeOld: true },
    );
  });
  test('updater cache location: app-update.yml name, XDG_CACHE_HOME or ~/.cache', () => {
    assert.equal(core.parseUpdaterCacheDirName('provider: github\nupdaterCacheDirName: warden-updater\n'), 'warden-updater');
    assert.equal(core.parseUpdaterCacheDirName('provider: github\n'), null);
    assert.equal(core.updaterCacheRoot({ home: HOME, env: {}, cacheDirName: 'warden-updater' }), '/home/ann/.cache/warden-updater');
    assert.equal(core.updaterCacheRoot({ home: HOME, env: { XDG_CACHE_HOME: '/c' }, cacheDirName: 'w' }), '/c/w');
    assert.equal(core.updaterCacheRoot({ home: HOME, env: {} }), '/home/ann/.cache/warden-updater');
  });
});

describe('updater dialog text matches what actually happens (WARDEN-2325 #7)', () => {
  const ready = { status: 'ready', version: '0.1.131', currentVersion: '0.1.124' };
  test('Linux promises quit-or-next-start, because linux-install applies a pending download at start', () => {
    const r = updaterCore.describeManualResult(ready, { platform: 'linux' });
    assert.match(r.detail, /when you quit Yatfa Warden, or at its next start if it was not closed cleanly/);
  });
  test('Windows does not promise a start-time apply (NSIS installs on quit only)', () => {
    const r = updaterCore.describeManualResult(ready, { platform: 'win32' });
    assert.match(r.detail, /when you quit Yatfa Warden\./);
    assert.doesNotMatch(r.detail, /next start|next time/);
  });
  test('the old "next time the app starts" promise is gone from every state', () => {
    for (const platform of ['linux', 'win32', undefined]) {
      for (const status of ['ready', 'downloading']) {
        assert.doesNotMatch(updaterCore.describeManualResult({ ...ready, status, percent: 10 }, { platform }).detail, /next time the app starts/);
      }
    }
  });
});

test('the shipped hicolor icon is a 512x512 PNG', async () => {
  const { readFileSync } = await import('node:fs');
  const png = readFileSync(new URL('../electron/linux-icon-512.png', import.meta.url));
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(png.readUInt32BE(16), core.ICON_SIZE);
  assert.equal(png.readUInt32BE(20), core.ICON_SIZE);
});
