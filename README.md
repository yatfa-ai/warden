# Yatfa Warden

### See and control all your AI agents from one screen.

[![License: ISC](https://img.shields.io/badge/License-ISC-blue.svg)](LICENSE)

Yatfa Warden is a desktop terminal for people whose **AI agents run on several machines** — open every agent's live terminal side by side, type directly into any of them, and manage sessions across multiple hosts. Works with [yatfa](https://yatfa.com) agents (auto-discovered) or any SSH + tmux terminal.

## Features

- **Live terminals** — real interactive terminals (xterm.js). Every agent's full TUI, colors, cursor. Type directly.
- **Many at once** — several terminals in one window; expand one to fill it and restore the grid; group them into tabs.
- **Cross-host** — agents spread across servers? One sidebar, every host, open a terminal on any of them.
- **Image paste** — paste an image into a terminal, including one running inside Docker.
- **Search** — search inside a terminal, or across every open terminal from the header.
- **Spawn / kill** — spawn shells on any host. Force-kill stuck sessions.
- **100% local** — no cloud, no sync, no third-party analytics. Optional, off-by-default telemetry (anonymous errors/crashes) can send to a self-hosted receiver only if you turn it on. Your credentials stay on your machine.

## Quick start

```bash
git clone https://github.com/yatfa-ai/warden.git
cd warden
npm install && npm --prefix web install
npm start
# → http://localhost:7421
```

**Requires tmux** on Linux/macOS, and on every **remote** host you connect to (native package: `tmux`).
**On Windows, local terminals need nothing extra** — they run natively through ConPTY (the same primitive
VSCode's integrated terminal uses), so you get PowerShell/cmd rather than bash, and no MSYS2 install.
Remote hosts you SSH into still need tmux on their side. (Local Windows sessions live in the Warden
process and, like a VSCode terminal, don't survive Warden being closed; set `WARDEN_WIN_TMUX=1` to fall
back to the old MSYS2-tmux behavior, or `WARDEN_WIN_SHELL=C:\path\to\shell.exe` to spawn a shell other
than the auto-detected PowerShell/cmd.)

**Requires Node.js 18+** (tested on v24).

## How it works

```
┌─────────────────────────────────────────────────┐
│ Yatfa Warden                                     │
│┌──────────┬────────────────────────────────────┐│
││ sidebar  │  terminals                          ││
││          │                                     ││
││ ▸ host-1 │  ┌──────────────────┐ ┌───────────┐ ││
││   agent-1│  │ agent-1           │ │ agent-2    │ ││
││   agent-2│  │ ❯ working…        │ │ ❯ idle     │ ││
││ ▸ host-2 │  └──────────────────┘ └───────────┘ ││
││   shell  │                                     ││
││          │                                     ││
││ + new    │                                     ││
│└──────────┴────────────────────────────────────┘│
└─────────────────────────────────────────────────┘
```

Warden opens as a terminal and nothing else. Features outside that core — for example the Observer, fleet and health views, token budgets, snippets, the git client and collections — are off by default and can be turned on one at a time in **Settings → Experimental**. Nothing is removed; turning a feature off hides it and stops its background work, and turning it back on returns it as it was.

Each agent runs in a **tmux session** (inside a Docker container for yatfa, or directly on a host). Yatfa Warden attaches to those sessions over SSH and streams them to your browser as live terminals.

## Installing on Linux (AppImage)

Download `yatfa-warden-<version>.AppImage` from the [releases page](https://github.com/yatfa-ai/warden/releases), allow it to run (`chmod +x`, or the file manager's *Allow executing file as program*) and open it. Like any AppImage it needs `libfuse2` and, like the rest of Warden, `tmux`.

The first time you open it from a download, Warden asks whether to add itself to your application list:

- **Install** copies the file to `~/Applications/yatfa-warden.AppImage` (no version in the name, so updates overwrite it in place), adds `yatfa-warden.desktop` to `~/.local/share/applications/` and an icon under `~/.local/share/icons/hicolor/512x512/apps/`, then reopens Warden from the installed copy. It then appears in your application list and keeps itself updated.
- **Just run** changes nothing on disk — no copy, entry or icon — and you are not asked again. Install later from **Help ▸ Add to Application List…**.

Good to know:

- Opening a downloaded AppImage while an installed copy exists opens the installed copy; if the file you opened is newer, Warden offers to update the installed copy first.
- Updates download in the background. They are applied when you quit Warden, and — because a laptop that sleeps or loses power never quits cleanly — also at the next start, before the window opens. This works offline (it uses the download already on disk). If applying fails for any reason Warden opens the current version, and it does not try the same version again.
- **Help ▸ Remove Yatfa Warden from This System…** deletes the installed copy, entry and icon that Warden created. An application-list entry or icon that already existed, or that you edited, is never overwritten and never removed. Your settings and chats (`~/.yatfa-warden/`) are kept.
- Warden records what it created in `linux-install.json` in its app-data folder (`~/.config/Yatfa Warden/` or similar).

## Config

Edit `~/.yatfa-warden/config.json`:
```jsonc
{
  "hosts": ["my-server"],   // SSH aliases from ~/.ssh/config
  "tmuxSession": "agent"    // tmux session name (yatfa default: "agent")
}
```

Or use the CLI: `warden config edit`.

## Restoring a chat after tmux is lost

A program running inside a chat can tell Warden how to bring it back. Record the command from inside the pane:

```bash
tmux set-option @warden_restore_cmd 'claude --resume X'
```

Warden reads the option while the chat is alive and keeps it in `~/.yatfa-warden/chats.json`. If the tmux session is later lost (a reboot, a killed server), restoring the chat rebuilds the shell in its folder and asks `Run claude --resume X? [y/N]` first. Warden only **stores** the string, never runs it itself, and restore always asks before anything runs.

When the program has finished and the command should no longer be offered, take it back by setting the option to the single word `-`:

```bash
tmux set-option @warden_restore_cmd -
```

The next discovery pass forgets the recorded command. Leaving the option **blank or unset never clears** it: a respawned shell has no option until the process records again, so a blank must not erase what a later restore needs. Clearing happens only while the chat is alive and answering, so an unreachable session keeps its command.

The command must be a single line with no tabs, at most 4096 characters (`RESTORE_CMD_MAX`); anything else is ignored (it neither stores nor clears).

## CLI

```bash
warden scan                    # discover chats
warden tail <id>               # print current pane
warden send <id> "message"     # send a chat message
warden attach <id>             # full interactive attach
warden ui                      # launch the web dashboard
```

## Troubleshooting: the app felt frozen

Warden's backend is a single-threaded process, so one slow blocking call stalls
every request, WebSocket message and pane poll at once — which is what a hang
"for no reason" (a spinner that sits for seconds) usually is. The backend watches
its own event loop and records every multi-second block, always on, no setup:

```bash
cat ~/.yatfa-warden/stalls.jsonl        # newest last, one JSON line per stall
curl localhost:7421/api/diagnostics/stalls   # same records, newest first
```

Each record says how long the loop was blocked (`lagMs`) and what was running
while it was (`attribution` — the request, the background sweep, and the
individual synchronous call, with the time each covered):

```jsonc
{ "type": "performance-stall", "runtime": "server", "lagMs": 3507,
  "attribution": [{ "label": "fs.readFileSync", "overlapMs": 3506, "durationMs": 4004 }] }
```

An empty file means the backend has not stalled. Stalls are also printed as
`[warden:stall] …` lines, and records older than 7 days are dropped at startup.
This is local-only and unrelated to telemetry (which stays off by default).

## Development

```bash
npm run dev          # Vite HMR (5173) + node API (7421)
npm run build        # production build → web/dist
node web/smoke.cjs   # headless smoke test (puppeteer)
```

Stack: **Node.js** (backend: Express, ws, node-pty) + **React + TypeScript + Tailwind v4 + shadcn/ui** (frontend, xterm.js terminals).

## Privacy & security

- **100% local.** Runs entirely on your machine. No data leaves your computer unless you explicitly opt into optional telemetry (off by default).
- **Credentials stay yours.** API keys, SSH keys — all stay in the app process.
- **No remote access.** Binds to localhost only.

## License

[ISC](LICENSE) — free to use, modify, and distribute.

---

<p align="center">
  <a href="https://yatfa.com">
    <img src="assets/built-with-yatfa.png" alt="Built with yatfa — a team of AI agents that plans, builds &amp; ships software." width="100%">
  </a>
</p>
