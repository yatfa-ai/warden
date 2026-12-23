#!/usr/bin/env node
// Agent UI toolset: drive the REAL Warden desktop app (Electron) on Linux with no physical display.
// See scripts/ui/README.md. `node scripts/ui/ui.mjs help` lists every command.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureTools, describeTools, ensureBuilt } from './lib/tools.mjs';
import { serve, readSession, rpc, SESSION_FILE } from './lib/session.mjs';
import { scenarioNames, runScenario } from './lib/scenario.mjs';
import { fixtureNames } from './lib/fixtures.mjs';

const HERE = fileURLToPath(import.meta.url);
const log = (m) => console.error(`[ui] ${m}`);

const HELP = `Warden UI toolset — drive the real Electron app headlessly (Linux).

  setup                         check/install Electron, Xvfb, OpenSSH, tmux; build the web UI if stale
  start [--fixture NAME]        start an isolated session (own HOME, profile, tmux, sshd). fixtures: ${fixtureNames().join(', ')}
  stop                          stop the app, the machines and the display
  status                        where the session is (url, lab dir, screenshots)
  restart                       quit and relaunch the app keeping its profile and state

  click TARGET | rightclick TARGET | dblclick TARGET | hover TARGET
  type TEXT | fill TARGET TEXT | press COMBO        (COMBO: Enter, Escape, Control+K, Control+Shift+P …)
  paste [--text T] [--image FILE.png]               real ClipboardEvent into the focused element
  wait TARGET [seconds]                             wait until an element is visible
  text [TARGET]                                     visible text of the page or of one element
  terminals                                         visible contents of every open terminal (JSON)
  shot [NAME]                                       screenshot → prints the PNG path
  errors                                            console errors, uncaught exceptions, failed requests (JSON)
  eval EXPR                                         evaluate JS in the page
  api METHOD ROUTE [JSON]                           call Warden's own HTTP API
  down MACHINE | up MACHINE                         make an SSH machine unreachable / reachable again

  scenarios                                         list recorded scenarios
  scenario NAME|all [--keep]                        run scenario(s); exit 1 on failure; artifacts/<name>/ has screenshots

TARGET: text=Foo (default) · exact=Foo · label=Foo (aria-label/title) · testid=host-row-(local) · css=SELECTOR · append " >> nth=2".
Machines in the 'standard' fixture: local = (local); SSH: box, empty, flaky.`;

function flag(args, name) {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return null;
  const v = args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : true;
  args.splice(i, v === true ? 1 : 2);
  return v;
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const args = [...rest];
  switch (cmd) {
    case undefined: case 'help': case '--help': console.log(HELP); return;
    case 'setup': {
      const t = ensureTools({ log }); console.log(describeTools(t)); ensureBuilt({ log }); console.log('ready'); return;
    }
    case '__serve': { await serve({ fixture: flag(args, 'fixture') || 'standard', log }); return 'stay'; }
    case 'start': {
      if (readSession()) throw new Error('a session is already running — `ui stop` first');
      ensureTools({ log }); ensureBuilt({ log });
      const fixture = flag(args, 'fixture') || 'standard';
      fs.mkdirSync(path.dirname(SESSION_FILE), { recursive: true });
      const logFile = path.join(path.dirname(SESSION_FILE), 'daemon.log');
      const out = fs.openSync(logFile, 'w');
      const child = spawn(process.execPath, [HERE, '__serve', '--fixture', fixture], { detached: true, stdio: ['ignore', out, out] });
      child.unref();
      for (let i = 0; i < 240; i++) {
        if (readSession()) { console.log(JSON.stringify(await rpc(readSession(), 'status'), null, 2)); return; }
        await new Promise((r) => setTimeout(r, 500));
      }
      throw new Error(`session did not come up:\n${fs.readFileSync(logFile, 'utf8').slice(-2000)}`);
    }
    case 'scenarios': console.log(scenarioNames().join('\n')); return;
    case 'scenario': {
      const keep = !!flag(args, 'keep');
      const names = args[0] === 'all' || !args[0] ? scenarioNames() : [args[0]];
      let failed = 0;
      for (const n of names) {
        console.log(`scenario ${n}`);
        const r = await runScenario(n, { log: (m) => console.log(m), keep });
        console.log(`${r.ok ? 'PASS' : 'FAIL'} ${n} (${(r.ms / 1000).toFixed(1)}s) → ${r.out}`);
        if (!r.ok) { failed++; console.log(r.error); }
      }
      process.exitCode = failed ? 1 : 0;
      return;
    }
    default: break;
  }
  const s = readSession();
  if (!s) throw new Error('no session — run `ui start` first');
  const one = (m, a) => rpc(s, m, a);
  const print = (v) => console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 2));
  switch (cmd) {
    case 'stop': await rpc(s, 'stop').catch(() => {}); console.log('stopped'); return;
    case 'status': case 'restart': case 'terminals': case 'errors': print(await one(cmd)); return;
    case 'click': case 'rightclick': case 'dblclick': case 'hover': await one(cmd, { target: args.join(' ') }); return;
    case 'type': await one('type', { text: args.join(' ') }); return;
    case 'fill': await one('fill', { target: args[0], text: args.slice(1).join(' ') }); return;
    case 'press': await one('press', { combo: args[0] }); return;
    case 'paste': await one('paste', { text: flag(args, 'text') || undefined, image: flag(args, 'image') || undefined }); return;
    case 'wait': await one('wait', { target: args[0], timeout: args[1] ? Number(args[1]) : 10 }); return;
    case 'text': print(await one('text', { target: args.join(' ') || undefined })); return;
    case 'shot': print(await one('shot', { name: args[0] })); return;
    case 'eval': print(await one('eval', { expression: args.join(' ') })); return;
    case 'api': print(await one('api', { method: args[0], route: args[1], body: args[2] ? JSON.parse(args[2]) : undefined })); return;
    case 'down': case 'up': print(await one(cmd, { machine: args[0] })); return;
    default: throw new Error(`unknown command "${cmd}" — try \`ui help\``);
  }
}

main().then((r) => { if (r !== 'stay') process.exit(process.exitCode || 0); }).catch((e) => { console.error(`ui: ${e.message}`); process.exit(1); });
