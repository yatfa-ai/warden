// The lab: an isolated world for one Warden run. Everything a run touches lives under one temp
// directory — the app's HOME (Warden's state dir, ~/.ssh/config), its Electron profile, a private
// tmux server per machine, and one private sshd per SSH machine — so nothing of the user's own
// config, hosts or tmux is read or written, and nothing leaks out when the lab is removed.
//
// Machines:
//   lab.local            the "this machine" host, with its own tmux server
//   lab.ssh(alias, opts) an SSH machine: an sshd on 127.0.0.1 whose login lands in its own HOME with
//                        its own tmux server. `down()` / `up()` make it unreachable and bring it back.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const LOCAL = '(local)';

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

function sessionIdFor(name) {
  return name.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'shell';
}

async function waitPort(port, up, timeoutMs = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const ok = await new Promise((resolve) => {
      const s = net.connect(port, '127.0.0.1');
      s.once('connect', () => { s.destroy(); resolve(true); });
      s.once('error', () => resolve(false));
    });
    if (ok === up) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`port ${port} did not become ${up ? 'reachable' : 'unreachable'}`);
}

class Machine {
  constructor(lab, host, tmuxDir, rootDir) {
    this.lab = lab; this.host = host; this.tmuxDir = tmuxDir; this.rootDir = rootDir;
    this.entries = []; // chats.json rows owned by this machine
    fs.mkdirSync(tmuxDir, { recursive: true });
    fs.mkdirSync(path.join(rootDir, 'projects'), { recursive: true });
  }

  tmuxEnv() { return { ...process.env, ...this.lab.toolEnv, TMUX_TMPDIR: this.tmuxDir, LANG: 'C.UTF-8', HOME: this.rootDir }; }

  tmux(args) {
    const r = spawnSync(this.lab.tools.tmux, args, { env: this.tmuxEnv(), encoding: 'utf8' });
    return { ok: r.status === 0, out: `${r.stdout || ''}${r.stderr || ''}`.trim() };
  }

  sessions() {
    const r = this.tmux(['list-sessions', '-F', '#{session_name}']);
    return r.ok ? r.out.split('\n').filter(Boolean) : [];
  }

  isRunning(session) { return this.sessions().includes(session); }

  capture(session) { return this.tmux(['capture-pane', '-p', '-t', session]).out; }

  sendKeys(session, text, { enter = true } = {}) {
    this.tmux(['send-keys', '-t', session, '-l', text]);
    if (enter) this.tmux(['send-keys', '-t', session, 'Enter']);
  }

  dir(name) {
    const d = path.join(this.rootDir, 'projects', name);
    fs.mkdirSync(d, { recursive: true });
    return d;
  }

  /** A RUNNING terminal. `name` makes it a saved (listed) session; omit it for a temporary one. */
  shell({ name, cwd, folder } = {}) {
    const temporary = !name;
    const session = temporary ? `shell-${Math.random().toString(36).slice(2, 8)}` : sessionIdFor(name);
    const dir = cwd || this.dir(folder || (temporary ? 'scratch' : session));
    const r = this.tmux(['new-session', '-d', '-s', session, '-c', dir, '-x', '120', '-y', '30']);
    if (!r.ok) throw new Error(`tmux new-session failed on ${this.host}: ${r.out}`);
    const entry = { kind: 'tmux', host: this.host, session, name: temporary ? session : name, cwd: dir, cmd: '', ...(temporary ? { temporary: true } : {}) };
    this.entries.push(entry);
    return { session, name: entry.name, cwd: dir, temporary };
  }

  /** `count` STOPPED saved sessions: kept in Warden's list, nothing running behind them. */
  stopped(count, { prefix = 'old', names } = {}) {
    const out = [];
    for (let i = 0; i < count; i++) {
      const name = names?.[i] ?? `${prefix} ${String(i + 1).padStart(2, '0')}`;
      const session = sessionIdFor(`${prefix}-${i + 1}-${sessionIdFor(name)}`);
      const cwd = `/work/${prefix}/project-${i + 1}`;
      this.entries.push({ kind: 'tmux', host: this.host, session, name, cwd, cmd: '', lastActivity: Date.now() - (i + 1) * 3_600_000 });
      out.push({ session, name, cwd });
    }
    return out;
  }

  killAll() {
    this.tmux(['kill-server']);
  }
}

class RemoteMachine extends Machine {
  constructor(lab, alias, port, rootDir, tmuxDir) {
    super(lab, alias, tmuxDir, rootDir);
    this.alias = alias; this.port = port; this.child = null;
    this.confPath = path.join(rootDir, 'sshd_config');
  }

  async up() {
    if (this.child) return;
    const { sshd, sshdArgs, env } = this.lab.tools.ssh;
    this.child = spawn(sshd, ['-D', '-e', '-f', this.confPath], {
      env: { ...process.env, ...env }, stdio: ['ignore', 'ignore', 'pipe'], detached: true,
    });
    let err = '';
    this.child.stderr.on('data', (d) => { err += d; });
    this.child.once('exit', () => { this.child = null; });
    try { await waitPort(this.port, true); } catch (e) { throw new Error(`${e.message}\n${err}`); }
    void sshdArgs;
  }

  async down() {
    const c = this.child;
    if (!c) return;
    try { process.kill(c.pid, 'SIGKILL'); } catch { /* gone */ }
    this.child = null;
    // Existing multiplexed connections die with their sshd children; wait for the port to close.
    await waitPort(this.port, false);
  }

  get reachable() { return !!this.child; }
}

export async function createLab(tools, { name = 'run', log = () => {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wui-'));
  const lab = {
    tools, dir, log,
    home: path.join(dir, 'home'),
    userData: path.join(dir, 'profile'),
    tmp: path.join(dir, 'tmp'),
    bin: path.join(dir, 'bin'),
    keys: path.join(dir, 'keys'),
    toolEnv: { ...tools.ssh.env },
    machines: [],
    config: {},
    name,
  };
  for (const d of [lab.home, lab.userData, lab.tmp, lab.bin, lab.keys, path.join(lab.home, '.ssh'), path.join(lab.home, '.yatfa-warden')]) fs.mkdirSync(d, { recursive: true });

  // Host + client keys shared by every sshd of this lab.
  for (const k of ['host', 'client']) {
    const r = spawnSync(tools.ssh.keygen, ['-q', '-t', 'ed25519', '-N', '', '-f', path.join(lab.keys, k)], { env: { ...process.env, ...tools.ssh.env }, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`ssh-keygen failed: ${r.stderr}`);
  }
  // `ssh` for the app is a wrapper that pins the lab's ssh_config (OpenSSH reads the passwd home,
  // not $HOME, so without -F it would read the user's real ~/.ssh/config).
  const sshConfig = path.join(lab.home, '.ssh', 'config');
  fs.writeFileSync(path.join(lab.bin, 'ssh'), `#!/bin/sh\nexec "${tools.ssh.ssh}" -F "${sshConfig}" "$@"\n`, { mode: 0o755 });

  lab.local = new Machine(lab, LOCAL, path.join(dir, 'tmux-local'), path.join(dir, 'local-root'));
  lab.machines.push(lab.local);

  lab.ssh = async (alias, { sessions = true } = {}) => {
    void sessions;
    const port = await freePort();
    const root = path.join(dir, `remote-${alias}`);
    const m = new RemoteMachine(lab, alias, port, root, path.join(dir, `tmux-${alias}`));
    fs.mkdirSync(root, { recursive: true });
    const user = os.userInfo().username;
    const pub = fs.readFileSync(path.join(lab.keys, 'client.pub'), 'utf8').trim();
    // The login's environment is pinned per key: its own HOME and its own tmux server.
    fs.writeFileSync(path.join(root, 'authorized_keys'),
      `environment="HOME=${root}",environment="TMUX_TMPDIR=${m.tmuxDir}",environment="LANG=C.UTF-8" ${pub}\n`, { mode: 0o600 });
    fs.writeFileSync(m.confPath, [
      `Port ${port}`, 'ListenAddress 127.0.0.1', `HostKey ${path.join(lab.keys, 'host')}`,
      `AuthorizedKeysFile ${path.join(root, 'authorized_keys')}`, `PidFile ${path.join(root, 'sshd.pid')}`,
      'UsePAM no', 'PasswordAuthentication no', 'KbdInteractiveAuthentication no', 'StrictModes no',
      'PermitUserEnvironment yes', 'LogLevel ERROR', 'Subsystem sftp internal-sftp',
      ...tools.ssh.sshdArgs,
    ].join('\n') + '\n');
    fs.appendFileSync(sshConfig, [
      `Host ${alias}`, '  HostName 127.0.0.1', `  Port ${port}`, `  User ${user}`,
      `  IdentityFile ${path.join(lab.keys, 'client')}`, '  IdentitiesOnly yes', '  StrictHostKeyChecking no',
      '  UserKnownHostsFile /dev/null', '  LogLevel ERROR', '  BatchMode yes', '  ConnectTimeout 5', '',
    ].join('\n'));
    await m.up();
    lab.machines.push(m);
    return m;
  };

  /** Environment for the app process (and anything it spawns: ssh, tmux). */
  lab.appEnv = (extra = {}) => ({
    ...process.env, ...tools.ssh.env,
    HOME: lab.home, XDG_CONFIG_HOME: path.join(lab.home, '.config'), XDG_CACHE_HOME: path.join(lab.home, '.cache'),
    TMPDIR: lab.tmp, TMUX_TMPDIR: lab.local.tmuxDir, LANG: 'C.UTF-8',
    PATH: `${lab.bin}${path.delimiter}${process.env.PATH}`,
    ...extra,
  });

  /** Write chats.json + config.json (Warden's state) from what the machines were told to hold. */
  lab.flush = () => {
    const catalog = lab.machines.flatMap((m) => m.entries);
    fs.writeFileSync(path.join(lab.home, '.yatfa-warden', 'chats.json'), JSON.stringify(catalog, null, 2));
    const hosts = lab.machines.filter((m) => m.host !== LOCAL).map((m) => m.host);
    fs.writeFileSync(path.join(lab.home, '.yatfa-warden', 'config.json'), JSON.stringify({ hosts, ...lab.config }, null, 2));
  };

  lab.catalog = () => {
    try { return JSON.parse(fs.readFileSync(path.join(lab.home, '.yatfa-warden', 'chats.json'), 'utf8')); } catch { return []; }
  };

  lab.cleanup = async ({ keep = false } = {}) => {
    for (const m of lab.machines) {
      if (m instanceof RemoteMachine) await m.down().catch(() => {});
      m.killAll();
    }
    if (!keep) fs.rmSync(dir, { recursive: true, force: true });
  };
  return lab;
}
