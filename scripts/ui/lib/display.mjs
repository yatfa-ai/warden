// A virtual X display for Electron. Starts Xvfb on a free display number and returns a handle.
// When a DISPLAY already works (a desktop session, or CI's xvfb-run wrapper) it is reused.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';

const SIZE = process.env.WARDEN_UI_SCREEN || '1440x900x24';

function socketPath(n) { return `/tmp/.X11-unix/X${n}`; }

function canConnect(n) {
  return new Promise((resolve) => {
    const s = net.connect(socketPath(n));
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
  });
}

export async function startDisplay(tools, { log = () => {} } = {}) {
  const existing = process.env.DISPLAY;
  if (existing && /^:\d+/.test(existing) && await canConnect(parseInt(existing.slice(1), 10))) {
    log(`reusing display ${existing}`);
    return { display: existing, env: {}, owned: false, async stop() {} };
  }
  fs.mkdirSync('/tmp/.X11-unix', { recursive: true });
  let n = 90 + Math.floor(Math.random() * 100);
  for (let tries = 0; tries < 50; tries++, n++) {
    if (fs.existsSync(socketPath(n)) && await canConnect(n)) continue; // taken
    try { fs.unlinkSync(socketPath(n)); } catch { /* none */ }
    try { fs.unlinkSync(`/tmp/.X${n}-lock`); } catch { /* none */ }
    const { bin, args, env } = tools.xvfb;
    const child = spawn(bin, [`:${n}`, '-screen', '0', SIZE, '-nolisten', 'tcp', ...args], {
      env: { ...process.env, ...env }, stdio: ['ignore', 'ignore', 'pipe'], detached: true,
    });
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    let exited = false;
    child.once('exit', () => { exited = true; });
    for (let i = 0; i < 50 && !exited; i++) {
      if (await canConnect(n)) {
        child.unref();
        log(`started Xvfb on :${n}`);
        return {
          display: `:${n}`, env: {}, owned: true, pid: child.pid,
          async stop() { try { process.kill(child.pid, 'SIGTERM'); } catch { /* gone */ } },
        };
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!exited) { try { process.kill(child.pid, 'SIGKILL'); } catch { /* gone */ } }
    log(`display :${n} failed: ${err.trim().split('\n').pop() || 'no output'}`);
  }
  throw new Error('could not start a virtual display (Xvfb)');
}
