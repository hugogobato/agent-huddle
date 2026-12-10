# Agent Huddle (Ubuntu Linux Multi-Agent Fork)

A lightweight, top-left floating desktop session HUD for **Ubuntu Linux (GNOME Shell 50 / Wayland + X11 fallback)** that tracks every running **Claude Code**, **Codex CLI**, and **Antigravity (`agy`)** session across both standalone Linux terminals and VS Code integrated terminals.

> **Upstream credit:** Forked from [helloaiwithalex-oss/agent-huddle](https://github.com/helloaiwithalex-oss/agent-huddle) (MIT License). The original macOS SwiftUI app and scripts (`app/`, `install.sh`, `uninstall.sh`, `build.sh`, `hook.js`, `hooks.mjs`) remain untouched in this repository.

## What it does

- **Unified multi-agent HUD** for **Claude Code** (`CLAUDE`), **Codex CLI** (`CODEX`), and **Antigravity** (`AGY`) running in standalone terminals (Ptyxis, GNOME Terminal, Kitty, WezTerm, Alacritty, Konsole, tmux) or VS Code integrated terminals.
- **Fast, non-blocking, fire-and-forget hooks** designed for full-permission workflows (`--dangerously-skip-permissions` / `--yolo`): hooks never block agent execution and exit cleanly even if the daemon is stopped.
- **Instant session visibility** anchored top-left on your desktop: see which sessions are `needs_you` (asking a question or waiting on input), `working` (live tool activity + expandable recent actions), or `idle` (finished and waiting for your next prompt).
- **One-click jumping (`↗`) and closing (`×`)**: raise the exact Wayland/X11 window and reveal the matching VS Code integrated terminal tab (or dismiss/close finished sessions) without hunting through workspaces and tabs.
- **Profile-safe state sharing**: resolves `~/.agent-huddle` via `os.userInfo().homedir` (not `$HOME`), so Antigravity sessions launched under `agy-profiles` with overridden `$HOME` still talk to the same local daemon.
- **Local-only**: the daemon listens strictly on `127.0.0.1` on an ephemeral port with a per-start random bearer token (`0600` permissions in `~/.agent-huddle/server.json`).

## Architecture

```text
Claude Code / Codex CLI / Antigravity (agy)
        │  hook JSON on stdin (fire-and-forget)
        ▼
~/.agent-huddle/hook.mjs  (normalizes payload + /proc ancestor & terminal detection)
        │  HTTP POST 127.0.0.1:<port>/event  (Bearer token)
        ▼
daemon/server.mjs  (systemd --user service + incremental JSONL transcript tailer)
        │
        ├──▶ ~/.agent-huddle/state.json & SSE (/events)
        │         ├──▶ GNOME Shell 50 Floating HUD (gnome-ext/agent-huddle@local)
        │         ├──▶ GTK4 Floating UI fallback (gtk-app/agent-huddle-ui.py / `huddle ui`)
        │         └──▶ `huddle` CLI (`bin/huddle`)
        │
        └──▶ Focus / Close requests
                  ├──▶ ~/.agent-huddle/commands/*.json     ──▶ VS Code extension (tab focus/close)
                  └──▶ ~/.agent-huddle/wm-commands/*.json  ──▶ GNOME Shell Wayland raise / linux-wm fallback
```

## Requirements (Ubuntu Linux)

- **Node.js 18+** (Node 22+ recommended)
- **systemd user session** (`systemctl --user`)
- **zip** (for building the VS Code `.vsix` package)
- **GNOME Shell 50** for the native Wayland top-left HUD, and/or **Python 3 + PyGObject GTK4** for `huddle ui`
- Any combination of **Claude Code**, **Codex CLI**, and **Antigravity (`agy`)**

## Install

```bash
./install-linux.sh
```

The installer is idempotent and performs 6 steps:
1. Creates `~/.agent-huddle` (`0700`) and installs `~/.agent-huddle/hook.mjs`.
2. Registers non-blocking hooks via `hooks/manage-hooks.mjs` across:
   - Claude Code (`~/.claude/settings.json`)
   - Codex CLI (`~/.codex/hooks.json`)
   - Antigravity (`~/.gemini/config/hooks.json` plus any `~/.local/share/agy-profiles/*/home/.gemini/config/hooks.json`)
   Pre-existing hooks (such as `ai-memory`) and settings are preserved untouched, with one-time `.agent-huddle-backup` backups created on first install.
3. Installs, enables, and starts `~/.config/systemd/user/agent-huddle.service` and verifies `GET /health`.
4. Rebuilds and installs `vscode-ext/agent-huddle.vsix` via `code --install-extension` (if `code` is installed).
5. Copies `gnome-ext/agent-huddle@local` into `~/.local/share/gnome-shell/extensions/agent-huddle@local` and attempts to enable it.
6. Symlinks `bin/huddle` to `~/.local/bin/huddle`.

### First-time GNOME Wayland & Codex Notes

- **GNOME Shell on Wayland (first install only):** GNOME Shell scans newly added extension directories when the desktop session starts. If `install-linux.sh` reports that `agent-huddle@local` could not be enabled yet, **log out and back in once**, then run:
  ```bash
  gnome-extensions enable agent-huddle@local
  ```
  In the meantime (or on non-GNOME desktops), run `huddle ui` to open the standalone GTK4 floating HUD immediately.
- **Codex CLI `/hooks` trust prompt:** On the first Codex CLI launch after `~/.codex/hooks.json` is updated, Codex may display a one-time `/hooks` trust confirmation. Approve it once to enable Codex session tracking.

## CLI Usage (`huddle`)

```bash
huddle status              # Daemon health + formatted table of active sessions
huddle status --json       # Machine-readable JSON snapshot + daemon status
huddle ui                  # Launch the standalone GTK4 floating HUD (detached)
huddle demo                # Inject 3 sample sessions (claude, codex, agy) to preview the HUD
huddle demo --clear        # End and clear the 3 sample sessions
huddle focus <id-prefix>   # Jump to a session's window / VS Code terminal tab
huddle close <id-prefix>   # Close a VS Code terminal tab or dismiss a standalone session
huddle restart             # Restart agent-huddle.service and wait for /health
huddle logs [-n 50]        # View recent systemd journal logs (and events.log if enabled)
huddle hooks status        # Inspect hook registration across Claude, Codex, and Antigravity
```

## Uninstall

```bash
./uninstall-linux.sh
```

Stops and removes `agent-huddle.service`, removes only Agent Huddle's hook entries (leaving `ai-memory` and all other settings intact), disables and deletes the GNOME Shell extension, removes the `~/.local/bin/huddle` symlink and `~/.agent-huddle` runtime files, and uninstalls `agent-huddle.agent-huddle` from VS Code if present.

## Testing

Run the complete test suite (shell syntax checks, Node daemon/hooks/VS Code/UI tests, Python GTK4 tests, and CLI smoke test):

```bash
./test/run-all.sh
# or:
npm run test:all
```

To run only the Node tests:

```bash
npm test
```

## Repository Layout

| Path | Purpose |
|---|---|
| `daemon/` | Zero-dependency Node HTTP + SSE daemon (`server.mjs`, `store.mjs`, `transcripts.mjs`, `protocol.mjs`) |
| `hooks/` | Unified Linux hook client (`hook.mjs`) and idempotent multi-agent hook manager (`manage-hooks.mjs`) |
| `gnome-ext/agent-huddle@local/` | GNOME Shell 50 ESM top-left floating HUD and Wayland window matcher |
| `gtk-app/agent-huddle-ui.py` | Standalone Python 3 / GTK4 floating HUD fallback |
| `vscode-ext/` | Multi-agent VS Code terminal focus/close helper extension and `build-vsix.sh` |
| `linux-wm/focus-window.mjs` | Non-GNOME / tmux / Kitty / WezTerm / X11 window focus fallback |
| `bin/huddle` | Zero-dependency CLI helper |
| `install-linux.sh` / `uninstall-linux.sh` | Ubuntu Linux installer and uninstaller |
| `test/` | Automated test suites (`daemon.test.mjs`, `hooks.test.mjs`, `vscode-ext.test.mjs`, `ui.test.mjs`, `test_gtk_app.py`, `run-all.sh`) |
| `app/`, `install.sh`, `uninstall.sh`, `build.sh` | Original macOS SwiftUI app and scripts (upstream, untouched) |

## License

MIT. See [LICENSE](LICENSE). Based on [helloaiwithalex-oss/agent-huddle](https://github.com/helloaiwithalex-oss/agent-huddle).
