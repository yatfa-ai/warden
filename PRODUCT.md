# Yatfa Warden

### See and control all your AI agents from one screen.

---

## The problem

You've got AI agents working for you — planning, coding, reviewing, researching. They're powerful, but they're scattered across terminals, SSH sessions, and Docker containers. Checking on them means switching between windows. Giving them instructions means typing into raw terminals. Keeping track of what's happening is a mess.

**You're managing a team of autonomous workers with a terminal and a prayer.**

---

## What warden does

warden is a **terminal for your agents**. One window, every agent's terminal open side by side, full control.

- **Many terminals in one window.** Every agent's live output in its own pane — side by side, real-time. Expand one to fill the window, restore the grid, group panes into tabs. No more terminal switching.
- **Type directly into any agent.** Click a pane, type. It's a real terminal — your keystrokes go straight to the agent, exactly like being in its session.
- **Know where the output is.** A badge appears on any pane that has new output while you're looking elsewhere.
- **Manage agents across machines.** Your agents run on different servers? No problem. warden connects to all of them over SSH. Build server, CI box, local machine — all in one sidebar. Pick a host, open a terminal on it.
- **Paste images.** Paste an image into a terminal — including one running inside Docker — and the agent gets it.
- **Search.** Search inside a terminal's scrollback, or across every open terminal from the header.
- **Spawn new sessions.** Need a shell on a host? Two clicks — it's running in a persistent tmux session that survives warden restarting.

Everything else is **off by default**. Settings → Experimental lists the features that are hidden until you turn them on, one switch each; turning one back on returns it as it was.

---

## Who it's for

**Teams and individuals running multiple AI coding agents** (Claude Code, yatfa agents, or any terminal-based AI) who are tired of juggling terminals.

If you've ever had 5 agent windows open and lost track of which one is which — warden is for you.

---

## How it works

```
┌─────────────────────────────────────────────────┐
│ warden                                           │
│┌──────────┬────────────────────────────────────┐│
││ sidebar  │  terminals                          ││
││          │                                     ││
││ ▸ build  │  ┌──────────────────┐ ┌───────────┐ ││
││   planner│  │ agent-planner     │ │ cham-worker││
││   worker │  │ ❯ roadmap active  │ │ ❯ running  ││
││ ▸ ci-box │  │                   │ │   tests…   ││
││   claude │  └──────────────────┘ └───────────┘ ││
││ ▸ local  │                                     ││
││   shell  │                                     ││
││ + new    │                                     ││
│└──────────┴────────────────────────────────────┘│
└─────────────────────────────────────────────────┘
```

**Two parts:**
1. **Sidebar** — your hosts. Pick one, see its saved sessions, open a terminal on it, start a shell.
2. **Terminals** — live terminals for the agents you're watching. Type directly. Search scrollback. Maximize one when you need focus. New output badges tell you where to look.

---

## Key features

### Live terminals
Every agent is a real, interactive terminal. You see exactly what the agent sees — its full TUI, colors, cursor, everything. Type to interact. No watered-down preview.

### Activity badges
When an agent produces output while you're looking at another pane, a **`new`** badge appears. You always know where to look without checking every pane manually.

### Cross-host management
Agents spread across your build server, CI box, or your local machine? warden connects to all of them. One sidebar, every host, every agent.

### Keyboard shortcuts
**Pane navigation:**
- `Alt+←/→` or `Ctrl+Tab/Shift+Tab`: Switch between open panes
- `Alt+1` through `Alt+9`: Jump directly to the Nth open pane
- `Alt+0`: Jump to the last pane (for 9+ open panes)

**Pane actions:**
- `Ctrl+W`: Close focused pane
- `Alt+Enter`: Maximize focused pane
- `Alt+Escape`: Restore pane grid (exit maximized view)

**Search and panels:**
- `Ctrl+Shift+F`: Search across every open terminal
- `Alt+S`: Toggle sidebar visibility

### Spawn and manage
- **Spawn** a shell on any host — directly in warden.
- **Kill** a stuck session with one click (force-terminate, not just Ctrl-C).
- **Persist** — sessions run in tmux, so they survive warden restarting. Come back tomorrow, your agents are still running.

---

## Works with yatfa

warden is a **showcase project for [yatfa](https://yatfa.com)** — it auto-discovers yatfa agent containers and gives you a dashboard to manage them.

- Detects `{project}-{role}` containers automatically (planners, workers, reviewers, researchers).
- Shows the agent-bridge TUI live — exactly what the agent is doing.

**Don't use yatfa?** warden works standalone with any SSH-accessible tmux session.

---

## Download

warden is a **desktop app** (Electron). Download for your platform:

- **Windows**: `warden-setup.exe`
- **macOS**: `warden.dmg`
- **Linux**: `warden.AppImage`

No server to set up. No cloud account. No network configuration. Download, run, connect to your hosts.

---

## Privacy & security

- **100% local.** warden runs entirely on your machine. No data leaves your computer unless you opt into optional, off-by-default telemetry — anonymous error/crash reports sent only to a self-hosted receiver (no third-party analytics), with credentials, chat content, file paths, and hostnames redacted before collection.
- **Your credentials stay yours.** API keys, SSH keys, tokens — all stay in the app process. Nothing is transmitted to any external service.
- **No remote access.** The app binds to localhost only. No one can reach your warden from another machine.

---

## Open source

warden is **ISC licensed** — free to use, modify, and distribute.

Contribute, fork, or just star it: [github.com/yatfa-ai/warden](https://github.com/yatfa-ai/warden)

---

## Quick start

1. **Download** warden for your platform.
2. **Run** the app.
3. **Open** the sidebar → click a host (e.g. `build-server`) → click an agent.
4. The agent's live terminal opens in a pane. Type to interact.
5. Want more? Settings → Experimental lists everything that is off by default.

That's it. No config files, no terminal, no setup wizard.

---

*warden — your agents, one screen, full control.*
