// Tool discovery for the UI toolset (scripts/ui). Resolves the Electron binary, a virtual display
// server (Xvfb), the OpenSSH client/server pair and tmux — from the system when present, and from a
// no-root download into <repo>/.ui-tools/ when they are not (Debian/Ubuntu only, via `apt-get
// download`, which needs no privileges). `ensureTools()` is idempotent; `describeTools()` is what
// `ui setup` prints.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const TOOLS_DIR = path.join(REPO, '.ui-tools');
const ROOT = path.join(TOOLS_DIR, 'root'); // dpkg -x target for fallback packages
const LIBS = path.join(ROOT, 'usr', 'lib', 'x86_64-linux-gnu');
// The Xvfb fallback needs xkbcomp at a path baked into the binary as "/usr/bin". The patched copy
// points at a SAME-LENGTH path (/tmp/xkb), which we populate with xkbcomp. Root machines and CI use
// the system xvfb package and never take this path.
const XKB_SHIM = '/tmp/xkb';

const DEBS = {
  xvfb: ['xvfb', 'libxfont2', 'libunwind8', 'libfontenc1', 'x11-xkb-utils', 'xkb-data', 'xserver-common', 'libxkbfile1'],
  ssh: ['openssh-server', 'openssh-client', 'openssh-sftp-server', 'libwrap0', 'libwtmpdb0'],
};

export function which(bin, extraDirs = []) {
  const dirs = [...extraDirs, ...(process.env.PATH || '').split(path.delimiter)];
  for (const d of dirs) {
    if (!d) continue;
    const p = path.join(d, bin);
    try { fs.accessSync(p, fs.constants.X_OK); if (fs.statSync(p).isFile()) return p; } catch { /* next */ }
  }
  return null;
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  return { ok: r.status === 0, out: `${r.stdout || ''}${r.stderr || ''}` };
}

function aptFetch(pkgs) {
  if (!which('apt-get') || !which('dpkg')) {
    throw new Error(`cannot download ${pkgs[0]} automatically (no apt-get/dpkg). Install it with your package manager.`);
  }
  const dl = path.join(TOOLS_DIR, 'debs');
  fs.mkdirSync(dl, { recursive: true });
  const r = run('apt-get', ['download', ...pkgs], { cwd: dl });
  if (!r.ok) throw new Error(`apt-get download ${pkgs.join(' ')} failed:\n${r.out}`);
  for (const f of fs.readdirSync(dl)) {
    if (!f.endsWith('.deb')) continue;
    const x = run('dpkg', ['-x', path.join(dl, f), ROOT]);
    if (!x.ok) throw new Error(`dpkg -x ${f} failed:\n${x.out}`);
  }
}

function fallbackEnv() {
  return fs.existsSync(LIBS) ? { LD_LIBRARY_PATH: [LIBS, process.env.LD_LIBRARY_PATH].filter(Boolean).join(':') } : {};
}

function resolveXvfb() {
  const sys = which('Xvfb');
  if (sys) return { bin: sys, args: [], env: {}, source: 'system' };
  const bundled = path.join(TOOLS_DIR, 'Xvfb.patched');
  if (!fs.existsSync(bundled)) throw new Error('missing');
  return { bin: bundled, args: ['-xkbdir', path.join(ROOT, 'usr', 'share', 'X11', 'xkb')], env: fallbackEnv(), source: 'downloaded' };
}

function installXvfbFallback() {
  aptFetch(DEBS.xvfb);
  const src = path.join(ROOT, 'usr', 'bin', 'Xvfb');
  const buf = fs.readFileSync(src);
  const needle = Buffer.from('/usr/bin\0');
  const at = buf.indexOf(needle);
  if (at < 0) throw new Error('Xvfb binary layout not recognised; install the system xvfb package instead');
  Buffer.from('/tmp/xkb\0').copy(buf, at);
  const out = path.join(TOOLS_DIR, 'Xvfb.patched');
  fs.writeFileSync(out, buf, { mode: 0o755 });
  fs.mkdirSync(XKB_SHIM, { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'usr', 'bin', 'xkbcomp'), path.join(XKB_SHIM, 'xkbcomp'));
  fs.chmodSync(path.join(XKB_SHIM, 'xkbcomp'), 0o755);
}

function resolveSsh() {
  const sbin = ['/usr/sbin', '/usr/local/sbin'];
  const sshd = which('sshd', sbin);
  const ssh = which('ssh');
  const keygen = which('ssh-keygen');
  if (sshd && ssh && keygen) return { sshd, ssh, keygen, env: {}, sshdArgs: [], source: 'system' };
  const b = path.join(ROOT, 'usr');
  const bundled = { sshd: path.join(b, 'sbin', 'sshd'), ssh: path.join(b, 'bin', 'ssh'), keygen: path.join(b, 'bin', 'ssh-keygen') };
  if (!Object.values(bundled).every((p) => fs.existsSync(p))) throw new Error('missing');
  return {
    ...bundled,
    env: fallbackEnv(),
    // sshd re-execs its session/auth helpers from a compiled-in /usr/lib/openssh path.
    sshdArgs: [
      `SshdSessionPath ${path.join(b, 'lib', 'openssh', 'sshd-session')}`,
      `SshdAuthPath ${path.join(b, 'lib', 'openssh', 'sshd-auth')}`,
    ],
    source: 'downloaded',
  };
}

export function resolveElectron() {
  const dir = path.join(REPO, 'node_modules', 'electron');
  const dist = path.join(dir, 'dist');
  const exe = path.join(dist, process.platform === 'win32' ? 'electron.exe' : 'electron');
  return { exe, installed: fs.existsSync(exe), installer: path.join(dir, 'install.js') };
}

/**
 * node-pty ships macOS/Windows prebuilds only; on Linux it compiles at install. A checkout installed
 * with `--ignore-scripts` (or by a tool that skipped the build) has no pty.node, and Warden's server
 * then dies at start. Build it here, once (needs make + g++ + python3 — the same as `npm install`).
 */
export function ensureNodePty({ log = () => {} } = {}) {
  const dir = path.join(REPO, 'node_modules', 'node-pty');
  if (!fs.existsSync(dir)) throw new Error('dependencies are not installed — run `npm ci` in the repository root first');
  const built = ['build/Release', 'build/Debug', `prebuilds/${process.platform}-${process.arch}`]
    .some((d) => fs.existsSync(path.join(dir, d, 'pty.node')));
  if (built) return false;
  log('building node-pty (native terminal module)…');
  const gyp = path.join(REPO, 'node_modules', '.bin', 'node-gyp');
  const r = fs.existsSync(gyp) ? run(gyp, ['rebuild'], { cwd: dir }) : run('npx', ['--yes', 'node-gyp', 'rebuild'], { cwd: dir });
  if (!r.ok) throw new Error(`building node-pty failed (needs make, g++ and python3):\n${r.out.slice(-2500)}`);
  return true;
}

export function ensureTools({ log = () => {} } = {}) {
  if (process.platform !== 'linux') throw new Error('the UI toolset drives Electron on Linux (virtual display); on other platforms use the app directly');
  const tmux = which('tmux');
  if (!tmux) throw new Error('tmux is required (apt-get install tmux)');
  const el = resolveElectron();
  if (!el.installed) {
    log('installing the Electron binary…');
    const r = run(process.execPath, [el.installer], { cwd: REPO });
    if (!r.ok || !fs.existsSync(el.exe)) throw new Error(`Electron install failed:\n${r.out}`);
  }
  ensureNodePty({ log });
  let xvfb;
  try { xvfb = resolveXvfb(); } catch { log('downloading a no-root Xvfb…'); installXvfbFallback(); xvfb = resolveXvfb(); }
  let ssh;
  try { ssh = resolveSsh(); } catch { log('downloading a no-root OpenSSH…'); aptFetch(DEBS.ssh); ssh = resolveSsh(); }
  return { repo: REPO, tmux, electron: el.exe, xvfb, ssh, tmpdir: os.tmpdir() };
}

export function describeTools(t) {
  return [
    `electron : ${t.electron}`,
    `xvfb     : ${t.xvfb.bin} (${t.xvfb.source})`,
    `sshd     : ${t.ssh.sshd} (${t.ssh.source})`,
    `ssh      : ${t.ssh.ssh}`,
    `tmux     : ${t.tmux}`,
  ].join('\n');
}

/** Rebuild web/dist when it is missing or older than any web/src (or index.html) file. */
export function ensureBuilt({ log = () => {} } = {}) {
  const dist = path.join(REPO, 'web', 'dist', 'index.html');
  let newest = 0;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p); else newest = Math.max(newest, fs.statSync(p).mtimeMs);
    }
  };
  walk(path.join(REPO, 'web', 'src'));
  newest = Math.max(newest, fs.statSync(path.join(REPO, 'web', 'index.html')).mtimeMs);
  if (fs.existsSync(dist) && fs.statSync(dist).mtimeMs >= newest) return false;
  log('building the web UI (npm run build)…');
  const r = spawnSync('npm', ['--prefix', 'web', 'run', 'build'], { cwd: REPO, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`web build failed:\n${(r.stdout || '') + (r.stderr || '')}`.slice(-3000));
  return true;
}
