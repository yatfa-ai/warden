// The Linux AppImage self-install, end to end against a REAL temp directory
// (WARDEN-2325): first-launch question, install, update in place, remove,
// foreign-entry protection, opening the installed copy, and the startup apply of
// a download no clean quit ever applied — including the failure and no-loop paths.
// Only the dialogs and the relaunch are fakes.
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { test, describe, beforeEach, afterEach } from 'node:test';

const require = createRequire(import.meta.url);
const inst = require('../electron/linux-install.cjs');
const core = require('../electron/linux-install-core.cjs');

const ICON = fs.readFileSync(new URL('../electron/linux-icon-512.png', import.meta.url));
const sha512 = (buf) => crypto.createHash('sha512').update(buf).digest('base64');

let root, home, downloads, iconSource, stateFile, cacheRoot;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-linux-install-'));
  home = path.join(root, 'home');
  downloads = path.join(home, 'Downloads');
  fs.mkdirSync(downloads, { recursive: true });
  iconSource = path.join(root, 'icon.png');
  fs.writeFileSync(iconSource, ICON);
  stateFile = path.join(root, 'userData', 'linux-install.json');
  cacheRoot = path.join(home, '.cache', 'warden-updater');
});
afterEach(() => {
  fs.chmodSync(root, 0o755);
  for (const d of fs.readdirSync(home, { recursive: true })) { try { fs.chmodSync(path.join(home, d), 0o755); } catch { /* file */ } }
  fs.rmSync(root, { recursive: true, force: true });
});

const paths = () => core.resolvePaths({ home, env: {} });
const writeAppImage = (file, content) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); fs.chmodSync(file, 0o755); return file; };
const stage = (version, content = `warden ${version}`) => {
  const dir = path.join(cacheRoot, 'pending');
  fs.mkdirSync(dir, { recursive: true });
  const fileName = `yatfa-warden-${version}.AppImage`;
  fs.writeFileSync(path.join(dir, fileName), content);
  fs.writeFileSync(path.join(dir, 'update-info.json'), JSON.stringify({ fileName, sha512: sha512(Buffer.from(content)), isAdminRightsRequired: false }));
  return { dir, fileName, file: path.join(dir, fileName) };
};

function make({ running, version, answerWith = 'install', updateChoice = 'update', env = {}, platform = 'linux', isPackaged = true } = {}) {
  const calls = { ask: 0, offer: 0, notify: [], relaunch: [], refresh: 0 };
  const e = { ...(running ? { APPIMAGE: running } : {}), ...env };
  const installer = inst.createLinuxInstaller({
    platform, env: e, isPackaged, home, stateFile, iconSource, appVersion: version, cacheRoot,
    ui: {
      askInstall: async () => { calls.ask++; return answerWith; },
      offerUpdate: async () => { calls.offer++; return updateChoice; },
      notify: async (m) => { calls.notify.push(m); },
    },
    relaunch: (p) => calls.relaunch.push(p),
    refreshCaches: () => { calls.refresh++; },
  });
  return { installer, calls, env: e };
}

describe('first launch from a download', () => {
  test('"Install": copy without a version in its name, launcher entry, icon, relaunch from the copy', async () => {
    const dl = writeAppImage(path.join(downloads, 'yatfa-warden-0.1.131.AppImage'), 'bytes-0.1.131');
    const { installer, calls, env } = make({ running: dl, version: '0.1.131' });
    assert.equal(await installer.startup(), true);

    const p = paths();
    assert.equal(calls.ask, 1);
    assert.equal(fs.readFileSync(p.appImage, 'utf8'), 'bytes-0.1.131');
    assert.ok(fs.statSync(p.appImage).mode & 0o100, 'the copy is executable');
    assert.doesNotMatch(path.basename(p.appImage), /\d+\.\d+\.\d+/);
    const desktop = fs.readFileSync(p.desktop, 'utf8');
    assert.ok(desktop.includes(`Exec="${p.appImage}"`));
    assert.deepEqual(fs.readFileSync(p.icon), ICON);
    assert.match(p.icon, /hicolor\/512x512\/apps\/yatfa-warden\.png$/);
    assert.deepEqual(calls.relaunch, [p.appImage]);
    assert.equal(calls.refresh, 1);
    assert.equal(env.WARDEN_LINUX_HANDOFF, '1', 'the next process is told not to hand over again');
    const st = inst.loadState(stateFile);
    assert.equal(st.answer, 'install');
    assert.equal(st.install.version, '0.1.131');
    assert.ok(fs.existsSync(dl), 'the original download is left alone');
  });

  test('"Just run": nothing on disk but the remembered answer, and it is not asked again', async () => {
    const dl = writeAppImage(path.join(downloads, 'yatfa-warden-0.1.131.AppImage'), 'x');
    const first = make({ running: dl, version: '0.1.131', answerWith: 'just-run' });
    assert.equal(await first.installer.startup(), false);
    const p = paths();
    assert.equal(fs.existsSync(p.appsDir), false, 'no ~/Applications copy');
    assert.equal(fs.existsSync(p.desktop), false, 'no .desktop entry');
    assert.equal(fs.existsSync(p.icon), false, 'no icon');
    assert.equal(first.calls.relaunch.length, 0);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(stateFile, 'utf8'))).sort(), ['answer', 'v']);
    assert.equal(inst.loadState(stateFile).answer, 'just-run');

    const second = make({ running: dl, version: '0.1.131' });
    assert.equal(await second.installer.startup(), false);
    assert.equal(second.calls.ask, 0, 'asked exactly once, ever');
  });

  test('a failed copy creates NO launcher entry (an entry to a missing program is the bug being fixed)', async () => {
    const ghost = path.join(downloads, 'does-not-exist.AppImage');
    const { installer, calls } = make({ running: ghost, version: '0.1.131' });
    assert.equal(await installer.startup(), false, 'opens normally');
    const p = paths();
    assert.equal(fs.existsSync(p.desktop), false);
    assert.equal(fs.existsSync(p.icon), false);
    assert.equal(calls.relaunch.length, 0);
    assert.match(calls.notify[0].message, /Couldn't install/);
  });

  test('outside a Linux AppImage run nothing is asked, written or relaunched', async () => {
    for (const o of [{ platform: 'win32', running: 'C:\\x.exe' }, { platform: 'darwin', running: '/x.AppImage' }, { isPackaged: false, running: '/x.AppImage' }, { running: undefined }]) {
      const { installer, calls } = make({ version: '0.1.131', ...o });
      assert.equal(installer.active, false);
      assert.equal(await installer.startup(), false);
      assert.equal(calls.ask + calls.relaunch.length, 0);
    }
    assert.equal(fs.existsSync(stateFile), false);
  });
});

describe('after an update the launcher still works', () => {
  test('electron-updater overwrites the unversioned copy in place; the entry\'s Exec target still exists', async () => {
    const dl = writeAppImage(path.join(downloads, 'yatfa-warden-0.1.124.AppImage'), 'v124');
    await make({ running: dl, version: '0.1.124' }).installer.startup();
    const p = paths();
    // What AppImageUpdater.doInstall does to a name WITHOUT x.y.z: unlink, then mv onto the same path.
    fs.unlinkSync(p.appImage);
    fs.writeFileSync(p.appImage, 'v131');
    const execLine = /^Exec="(.*)"$/m.exec(fs.readFileSync(p.desktop, 'utf8'))[1];
    assert.equal(execLine, p.appImage);
    assert.ok(fs.existsSync(execLine));
    assert.equal(fs.readFileSync(execLine, 'utf8'), 'v131');
  });

  test('the running installed copy records its new version for the next comparison', async () => {
    const dl = writeAppImage(path.join(downloads, 'yatfa-warden-0.1.124.AppImage'), 'v124');
    await make({ running: dl, version: '0.1.124' }).installer.startup();
    const { installer, calls } = make({ running: paths().appImage, version: '0.1.131' });
    assert.equal(await installer.startup(), false);
    assert.equal(calls.relaunch.length, 0, 'the installed copy never hands over to itself');
    assert.equal(inst.loadState(stateFile).install.version, '0.1.131');
  });
});

describe('opening a downloaded AppImage when Warden is installed', () => {
  async function installed(version) {
    const dl = writeAppImage(path.join(downloads, `yatfa-warden-${version}.AppImage`), `v${version}`);
    await make({ running: dl, version }).installer.startup();
  }
  test('an equal or older download opens the installed copy', async () => {
    await installed('0.1.131');
    const dl = writeAppImage(path.join(downloads, 'again.AppImage'), 'same');
    const { installer, calls } = make({ running: dl, version: '0.1.131' });
    assert.equal(await installer.startup(), true);
    assert.deepEqual(calls.relaunch, [paths().appImage]);
    assert.equal(calls.ask + calls.offer, 0);
    assert.equal(fs.readFileSync(paths().appImage, 'utf8'), 'v0.1.131', 'untouched');
  });
  test('a newer download offers to update the installed copy; accepting overwrites it, then opens it', async () => {
    await installed('0.1.124');
    const dl = writeAppImage(path.join(downloads, 'yatfa-warden-0.1.140.AppImage'), 'v140');
    const { installer, calls } = make({ running: dl, version: '0.1.140' });
    assert.equal(await installer.startup(), true);
    assert.equal(calls.offer, 1);
    assert.equal(fs.readFileSync(paths().appImage, 'utf8'), 'v140');
    assert.equal(inst.loadState(stateFile).install.version, '0.1.140');
    assert.deepEqual(calls.relaunch, [paths().appImage]);
  });
  test('declining the update opens the installed copy unchanged', async () => {
    await installed('0.1.124');
    const dl = writeAppImage(path.join(downloads, 'yatfa-warden-0.1.140.AppImage'), 'v140');
    const { installer, calls } = make({ running: dl, version: '0.1.140', updateChoice: 'open-installed' });
    assert.equal(await installer.startup(), true);
    assert.equal(fs.readFileSync(paths().appImage, 'utf8'), 'v0.1.124');
    assert.deepEqual(calls.relaunch, [paths().appImage]);
  });
  test('a process that was handed over to never hands over again (loop guard)', async () => {
    await installed('0.1.131');
    const dl = writeAppImage(path.join(downloads, 'other.AppImage'), 'o');
    const { installer, calls, env } = make({ running: dl, version: '0.1.131', env: { WARDEN_LINUX_HANDOFF: '1' } });
    assert.equal(await installer.startup(), false);
    assert.equal(calls.relaunch.length, 0);
    assert.equal(env.WARDEN_LINUX_HANDOFF, undefined, 'the flag is consumed, not leaked into spawned shells');
  });
});

describe('never overwrite or remove what Warden did not create', () => {
  const desktopPath = () => paths().desktop;
  test('a pre-existing .desktop entry is left exactly as it was; the copy is still installed', async () => {
    fs.mkdirSync(path.dirname(desktopPath()), { recursive: true });
    fs.writeFileSync(desktopPath(), '[Desktop Entry]\nName=My own Warden launcher\nExec=/opt/mine\n');
    const dl = writeAppImage(path.join(downloads, 'yatfa-warden-0.1.131.AppImage'), 'x');
    const { installer, calls } = make({ running: dl, version: '0.1.131' });
    await installer.startup();
    assert.equal(fs.readFileSync(desktopPath(), 'utf8'), '[Desktop Entry]\nName=My own Warden launcher\nExec=/opt/mine\n');
    assert.ok(fs.existsSync(paths().appImage));
    assert.match(calls.notify[0].detail, /already exists and was not created by Warden/);
    assert.equal(inst.loadState(stateFile).install.desktop, null, 'not recorded as Warden\'s');
  });

  test('an entry Warden wrote but the user then edited is not overwritten by a reinstall, nor deleted by Remove', async () => {
    const dl = writeAppImage(path.join(downloads, 'yatfa-warden-0.1.131.AppImage'), 'x');
    await make({ running: dl, version: '0.1.131' }).installer.startup();
    fs.appendFileSync(desktopPath(), 'Keywords=mine\n');
    const edited = fs.readFileSync(desktopPath(), 'utf8');

    const again = make({ running: dl, version: '0.1.131' });
    inst.saveState(stateFile, { ...inst.loadState(stateFile), install: { ...inst.loadState(stateFile).install } });
    await again.installer.installNow();
    assert.equal(fs.readFileSync(desktopPath(), 'utf8'), edited, 'reinstall leaves the edited entry');

    const out = await again.installer.removeNow();
    assert.equal(fs.readFileSync(desktopPath(), 'utf8'), edited, 'Remove leaves the edited entry');
    assert.ok(out.kept.some((k) => k.file === desktopPath()));
    assert.equal(fs.existsSync(paths().appImage), false, 'but the copy Warden made is gone');
  });

  test('a reinstall rewrites an entry that is still byte-for-byte Warden\'s own', async () => {
    const dl = writeAppImage(path.join(downloads, 'yatfa-warden-0.1.131.AppImage'), 'x');
    await make({ running: dl, version: '0.1.131' }).installer.startup();
    const before = fs.readFileSync(desktopPath(), 'utf8');
    const r = await make({ running: dl, version: '0.1.131' }).installer.installNow();
    assert.equal(r.result.desktop, 'unchanged');
    assert.equal(fs.readFileSync(desktopPath(), 'utf8'), before);
  });

  test('an unrelated icon with Warden\'s file name is not replaced', async () => {
    fs.mkdirSync(path.dirname(paths().icon), { recursive: true });
    fs.writeFileSync(paths().icon, 'not a warden icon');
    const dl = writeAppImage(path.join(downloads, 'yatfa-warden-0.1.131.AppImage'), 'x');
    await make({ running: dl, version: '0.1.131' }).installer.startup();
    assert.equal(fs.readFileSync(paths().icon, 'utf8'), 'not a warden icon');
  });
});

describe('Remove from system', () => {
  test('deletes the copy, entry and icon Warden created — and the ~/Applications directory it created, if empty', async () => {
    const dl = writeAppImage(path.join(downloads, 'yatfa-warden-0.1.131.AppImage'), 'x');
    await make({ running: dl, version: '0.1.131' }).installer.startup();
    const p = paths();
    const { installer } = make({ running: dl, version: '0.1.131' });
    const out = await installer.removeNow();
    assert.deepEqual(out.removed.sort(), [p.appImage, p.desktop, p.icon].sort());
    assert.equal(fs.existsSync(p.appsDir), false);
    assert.equal(inst.loadState(stateFile).install, null);
    assert.equal(inst.loadState(stateFile).answer, null, 'a later download is offered the install again');
    assert.ok(fs.existsSync(dl), 'the download itself is not Warden\'s to delete');
  });
  test('keeps ~/Applications when it already existed or holds the user\'s other files', async () => {
    writeAppImage(path.join(paths().appsDir, 'other.AppImage'), 'keep me');
    const dl = writeAppImage(path.join(downloads, 'yatfa-warden-0.1.131.AppImage'), 'x');
    await make({ running: dl, version: '0.1.131' }).installer.startup();
    await make({ running: dl, version: '0.1.131' }).installer.removeNow();
    assert.equal(fs.readFileSync(path.join(paths().appsDir, 'other.AppImage'), 'utf8'), 'keep me');
  });
  test('after "Just run" there is nothing to remove, and nothing is touched', async () => {
    const dl = writeAppImage(path.join(downloads, 'yatfa-warden-0.1.131.AppImage'), 'x');
    const { installer } = make({ running: dl, version: '0.1.131', answerWith: 'just-run' });
    await installer.startup();
    assert.deepEqual(installer.availability(), { canInstall: true, canRemove: false });
    assert.deepEqual((await installer.removeNow()).removed ?? [], []);
  });
  test('removing the copy this process runs from is reported, so the updater can stand down', async () => {
    const dl = writeAppImage(path.join(downloads, 'yatfa-warden-0.1.131.AppImage'), 'x');
    await make({ running: dl, version: '0.1.131' }).installer.startup();
    const { installer } = make({ running: paths().appImage, version: '0.1.131' });
    assert.equal((await installer.removeNow()).removedRunningCopy, true);
  });
});

describe('install later from the menu', () => {
  test('a "Just run" user can install afterwards', async () => {
    const dl = writeAppImage(path.join(downloads, 'yatfa-warden-0.1.131.AppImage'), 'x');
    const first = make({ running: dl, version: '0.1.131', answerWith: 'just-run' });
    await first.installer.startup();
    const later = make({ running: dl, version: '0.1.131' });
    const r = await later.installer.installNow();
    assert.equal(r.handedOver, true);
    assert.ok(fs.existsSync(paths().desktop));
    assert.equal(inst.loadState(stateFile).answer, 'install');
    assert.deepEqual(later.installer.availability(), { canInstall: false, canRemove: true });
  });
});

describe('startup apply of a downloaded update', () => {
  test('update downloaded, process killed (no clean quit), next launch installs it into the installed copy', async () => {
    const dl = writeAppImage(path.join(downloads, 'yatfa-warden-0.1.124.AppImage'), 'v124');
    await make({ running: dl, version: '0.1.124' }).installer.startup();
    const p = paths();
    const pend = stage('0.1.131', 'v131 bytes');

    const { installer, calls } = make({ running: p.appImage, version: '0.1.124' });
    assert.equal(await installer.startup(), true);
    assert.equal(fs.readFileSync(p.appImage, 'utf8'), 'v131 bytes');
    assert.ok(fs.statSync(p.appImage).mode & 0o100);
    assert.deepEqual(calls.relaunch, [p.appImage]);
    assert.equal(fs.existsSync(pend.file), false, 'the applied download is consumed');
    assert.equal(fs.existsSync(path.join(pend.dir, 'update-info.json')), false);
    assert.ok(fs.existsSync(p.desktop) && fs.readFileSync(p.desktop, 'utf8').includes(p.appImage), 'the entry still targets a file that exists');
  });

  test('the new version then starts normally — no second apply, no restart loop', async () => {
    const dl = writeAppImage(path.join(downloads, 'yatfa-warden-0.1.124.AppImage'), 'v124');
    await make({ running: dl, version: '0.1.124' }).installer.startup();
    stage('0.1.131');
    await make({ running: paths().appImage, version: '0.1.124' }).installer.startup();
    const next = make({ running: paths().appImage, version: '0.1.131', env: { WARDEN_LINUX_HANDOFF: '1' } });
    assert.equal(await next.installer.startup(), false);
    assert.equal(next.calls.relaunch.length, 0);
  });

  test('works with no network at all: it only reads the local cache', async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = () => { throw new Error('startup apply must not touch the network'); };
    try {
      const dl = writeAppImage(path.join(downloads, 'yatfa-warden-0.1.124.AppImage'), 'v124');
      await make({ running: dl, version: '0.1.124', answerWith: 'just-run' }).installer.startup();
      stage('0.1.131', 'offline-applied');
      const { installer, calls } = make({ running: dl, version: '0.1.124' });
      assert.equal(await installer.startup(), true);
      assert.equal(calls.relaunch.length, 1);
    } finally { globalThis.fetch = realFetch; }
  });

  test('a download that is not a clean match (bad checksum) is not applied; the current version opens', async () => {
    const dl = writeAppImage(path.join(downloads, 'yatfa-warden-0.1.124.AppImage'), 'v124');
    await make({ running: dl, version: '0.1.124', answerWith: 'just-run' }).installer.startup();
    const pend = stage('0.1.131', 'good');
    fs.writeFileSync(pend.file, 'truncated or tampered');
    const { installer, calls } = make({ running: dl, version: '0.1.124' });
    assert.equal(await installer.startup(), false);
    assert.equal(calls.relaunch.length, 0);
    assert.equal(fs.readFileSync(dl, 'utf8'), 'v124', 'the running file is untouched');
  });

  test('an error while applying opens the current version and is not retried at the next start (no loop)', async () => {
    const dl = writeAppImage(path.join(downloads, 'yatfa-warden-0.1.124.AppImage'), 'v124');
    await make({ running: dl, version: '0.1.124' }).installer.startup();
    const p = paths();
    stage('0.1.131');
    fs.chmodSync(p.appsDir, 0o555); // the destination directory refuses the staged file
    const first = make({ running: p.appImage, version: '0.1.124' });
    assert.equal(await first.installer.startup(), false, 'opens the current version');
    assert.equal(first.calls.relaunch.length, 0);
    assert.equal(fs.readFileSync(p.appImage, 'utf8'), 'v124');
    assert.equal(inst.loadState(stateFile).lastApply.version, '0.1.131');

    fs.chmodSync(p.appsDir, 0o755);
    const second = make({ running: p.appImage, version: '0.1.124' });
    assert.equal(await second.installer.startup(), false, 'the failed version is not attempted again');
    assert.equal(second.calls.relaunch.length, 0);
    assert.equal(fs.readFileSync(p.appImage, 'utf8'), 'v124');
  });

  test('a newer release than the one that failed IS attempted', async () => {
    const dl = writeAppImage(path.join(downloads, 'yatfa-warden-0.1.124.AppImage'), 'v124');
    await make({ running: dl, version: '0.1.124' }).installer.startup();
    const p = paths();
    inst.saveState(stateFile, { ...inst.loadState(stateFile), lastApply: { version: '0.1.131', at: 1 } });
    stage('0.1.132', 'v132');
    const { installer, calls } = make({ running: p.appImage, version: '0.1.124' });
    assert.equal(await installer.startup(), true);
    assert.equal(fs.readFileSync(p.appImage, 'utf8'), 'v132');
    assert.equal(calls.relaunch.length, 1);
  });

  test('nothing pending, a corrupt update-info.json, or a same-version download: opens normally', async () => {
    const dl = writeAppImage(path.join(downloads, 'yatfa-warden-0.1.131.AppImage'), 'v131');
    await make({ running: dl, version: '0.1.131', answerWith: 'just-run' }).installer.startup();
    assert.equal(await make({ running: dl, version: '0.1.131' }).installer.startup(), false);
    fs.mkdirSync(path.join(cacheRoot, 'pending'), { recursive: true });
    fs.writeFileSync(path.join(cacheRoot, 'pending', 'update-info.json'), '{not json');
    assert.equal(await make({ running: dl, version: '0.1.131' }).installer.startup(), false);
    stage('0.1.131');
    assert.equal(await make({ running: dl, version: '0.1.131' }).installer.startup(), false);
  });

  test('a download opened from ~/Downloads (versioned name, "Just run") is replaced by the new versioned file and the old one removed', async () => {
    const dl = writeAppImage(path.join(downloads, 'yatfa-warden-0.1.124.AppImage'), 'v124');
    await make({ running: dl, version: '0.1.124', answerWith: 'just-run' }).installer.startup();
    stage('0.1.131', 'v131');
    const { installer, calls } = make({ running: dl, version: '0.1.124' });
    assert.equal(await installer.startup(), true);
    const next = path.join(downloads, 'yatfa-warden-0.1.131.AppImage');
    assert.equal(fs.readFileSync(next, 'utf8'), 'v131');
    assert.equal(fs.existsSync(dl), false);
    assert.deepEqual(calls.relaunch, [next]);
  });

  test('a path-carrying fileName in update-info.json is ignored', () => {
    fs.mkdirSync(path.join(cacheRoot, 'pending'), { recursive: true });
    fs.writeFileSync(path.join(cacheRoot, 'pending', 'update-info.json'), JSON.stringify({ fileName: '../../evil.AppImage', sha512: 'x' }));
    assert.equal(inst.readPending({ cacheRoot }), null);
  });
});
