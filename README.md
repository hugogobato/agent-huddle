# Agent Huddle (Ubuntu Linux Multi-Agent Fork)

A lightweight, floating desktop session HUD for **Ubuntu Linux (GNOME Shell Wayland + X11 / GTK4 fallback)** that tracks every running **Claude Code**, **Codex CLI**, and **Antigravity (`agy`)** session across standalone Linux terminals and VS Code integrated terminals, with **one-click jumping to the exact window and tab**.

> **Upstream credit:** Forked from [helloaiwithalex-oss/agent-huddle](https://github.com/helloaiwithalex-oss/agent-huddle) (MIT License). The original macOS SwiftUI app and scripts (`app/`, `install.sh`, `uninstall.sh`, `build.sh`, `hook.js`, `hooks.mjs`) remain untouched in this repository.

## Features

- **Unified multi-agent HUD** for **Claude Code** (`CLAUDE`), **Codex CLI** (`CODEX`), and **Antigravity** (`AGY`) running in standalone terminals (Ptyxis, GNOME Terminal, Kitty, WezTerm, Alacritty, Konsole, tmux) or VS Code integrated terminals.
- **Fast, non-blocking, fire-and-forget hooks** built for full-permission workflows (`--dangerously-skip-permissions` / `--yolo`): hooks never block agent execution, never prompt for tool approvals, and exit cleanly even if the daemon is stopped.
- **Work-area-aware top-left placement & drag-to-move**: automatically clears the Ubuntu Dock and GNOME top bar, can be dragged anywhere on the desktop via the `⋮⋮ AGENT HUDDLE` header (grab-free, never interferes with desktop clicks or buttons), remembers its position in `~/.agent-huddle/ui-prefs.json`, and includes `Reset Position to Top-Left` in the top-bar menu.
- **Desktop-Only vs. Float Above Windows (`Desk` / `Top`)**: defaults to **Desktop Only** (`Desk`) so it stays cleanly on your desktop behind open browser/editor tabs; click **`Desk`** in the header (or flip **`Float Above Windows`** in the top-bar indicator menu) whenever you want it floating above active windows (`Top`).
- **One-click exact tab & pane jumping (`↗`) and closing (`×`)**:
  - **VS Code integrated terminals:** raises the exact VS Code window (disambiguated by project folder when multiple windows are open) and switches directly to the exact integrated terminal tab (or closes it with two-click `×`).
  - **Ptyxis & GNOME Terminal:** raises the terminal window and switches directly to the exact tab owning the session's `/dev/pts/N` (via VTE title-stack probe + AT-SPI, automatically restoring your original tab title).
  - **tmux, Kitty, WezTerm:** focuses the exact pane/window via native CLI IPC.
- **Live activity & status:** sorts sessions needing input first (`needs_you` → `working` → `idle` → `done`), shows the current tool/command/file, and expands on click to show recent actions from the session's JSONL transcript.
- **Profile-safe & local-only:** resolves `~/.agent-huddle` via `os.userInfo().homedir` (so profile wrappers that override `$HOME`, such as `agy-profiles`, share the same daemon) and listens strictly on `127.0.0.1` with a per-start random bearer token (`0600` in `~/.agent-huddle/server.json`).

## Architecture

```text
Claude Code / Codex CLI / Antigravity (agy)
        │  hook JSON on stdin (fire-and-forget)
        ▼
~/.agent-huddle/hook.mjs  (normalizes payload + /proc ancestor, PTY & terminal detection)
        │  HTTP POST 127.0.0.1:<port>/event  (Bearer token)
        ▼
daemon/server.mjs  (systemd --user service + incremental JSONL transcript tailer)
        │
        ├──▶ ~/.agent-huddle/state.json & SSE (/events)
        │         ├──▶ GNOME Shell Floating HUD (gnome-ext/agent-huddle@local)
        │         ├──▶ GTK4 Floating UI fallback (gtk-app/agent-huddle-ui.py / `huddle ui`)
        │         └──▶ `huddle` CLI (`bin/huddle`)
        │
        └──▶ Focus / Close requests
                  ├──▶ ~/.agent-huddle/commands/*.json     ──▶ VS Code extension (exact terminal tab focus/close)
                  ├──▶ ~/.agent-huddle/wm-commands/*.json  ──▶ GNOME Shell Wayland window activation
                  └──▶ linux-wm/focus-window.mjs           ──▶ Ptyxis/GNOME Terminal exact tab (AT-SPI), tmux/Kitty/WezTerm, X11 fallback
```

## Requirements (Ubuntu / Linux)

- **Node.js 18+** (Node 22+ recommended)
- **systemd user session** (`systemctl --user`)
- **zip** (for packaging the VS Code `.vsix` helper extension)
- **Python 3 + PyGObject** (`python3-gi`):
  - `gir1.2-atspi-2.0` (included on Ubuntu Desktop) for exact tab switching in Ptyxis / GNOME Terminal
  - `gir1.2-gtk-4.0` (included on Ubuntu Desktop) for the standalone `huddle ui` GTK4 window
- **GNOME Shell 50** (Ubuntu 26.04) for the native Wayland floating HUD — users on GNOME Shell 46–49 can add their version to `gnome-ext/agent-huddle@local/metadata.json`, or use `huddle ui` on any Linux desktop/WM (X11 or Wayland)
- Any combination of **Claude Code**, **Codex CLI**, and **Antigravity (`agy`)**

## Quick Install

```bash
git clone https://github.com/hugogobato/agent-huddle.git
cd agent-huddle
./install-linux.sh
```

The installer is idempotent and runs 6 steps:
1. Creates `~/.agent-huddle` (`0700`) and installs `~/.agent-huddle/hook.mjs`.
2. Registers non-blocking hooks via `hooks/manage-hooks.mjs` across:
   - **Claude Code** (`~/.claude/settings.json`)
   - **Codex CLI** (`~/.codex/hooks.json`)
   - **Antigravity (`agy`)** (`~/.gemini/config/hooks.json` plus any `~/.local/share/agy-profiles/*/home/.gemini/config/hooks.json`)
   Pre-existing hooks (such as `ai-memory`) and settings are preserved untouched, with one-time `.agent-huddle-backup` backups created on first install.
3. Installs, enables, and starts `~/.config/systemd/user/agent-huddle.service` and verifies `GET /health`.
4. Rebuilds and installs `vscode-ext/agent-huddle.vsix` via `code --install-extension` (if `code` is installed; reload or open a new VS Code window to activate it).
5. Copies `gnome-ext/agent-huddle@local` into `~/.local/share/gnome-shell/extensions/agent-huddle@local` and enables it if GNOME Shell already knows the UUID.
6. Symlinks `bin/huddle` to `~/.local/bin/huddle`.

### First-Time Notes

- **GNOME Shell on Wayland (first install only):** GNOME Shell scans newly installed extension UUIDs at session login. If `install-linux.sh` notes that `agent-huddle@local` is not discovered yet, **log out and back in once**, then run:
  ```bash
  gnome-extensions enable agent-huddle@local
  ```
  In the meantime (or on non-GNOME desktops), run `huddle ui` to open the standalone GTK4 floating window immediately.
- **Codex CLI `/hooks` trust prompt:** On your first Codex CLI launch after `~/.codex/hooks.json` is updated, Codex may show a one-time `/hooks` trust prompt. Approve it once to enable Codex session tracking.
- **Updating after `git pull`:** Re-run `./install-linux.sh`. If `gnome-ext/` changed on Wayland, log out and back in once so GNOME Shell reloads the updated ESM extension module.

## HUD Controls

| Control | Action |
|---|---|
| Drag `⋮⋮ AGENT HUDDLE` | Move the HUD anywhere within the usable desktop work area (saved automatically) |
| **`Desk` / `Top`** pill | Toggle **Desktop Only** (hides when an open window covers it) vs. **Float Above Windows** |
| **`−` / `+`** | Collapse or expand the session list |
| **`×`** (header) | Hide the HUD (re-open anytime from the top-bar `● N` indicator) |
| Click a session row | Expand or collapse that session's recent tool actions |
| **`↗`** (row) | Raise the owning window and jump directly to the exact terminal tab / pane |
| **`×`** (row, two clicks) | Close the integrated terminal tab in VS Code or dismiss a standalone terminal row |
| Top-bar **`● N`** indicator | Shows active session count & status dot, **`Float Above Windows`** switch, Show/Hide, and **`Reset Position to Top-Left`** |

## CLI Usage (`huddle`)

```bash
huddle status              # Daemon health + formatted table of active sessions
huddle status --json       # Machine-readable JSON snapshot + daemon status
huddle ui                  # Launch the standalone GTK4 floating HUD (detached)
huddle demo                # Inject 3 sample sessions (claude, codex, agy) to preview the HUD
huddle demo --clear        # End and clear the 3 sample sessions
huddle focus <id-prefix>   # Jump to a session's window and exact terminal tab
huddle close <id-prefix>   # Close a VS Code terminal tab or dismiss a standalone session
huddle restart             # Restart agent-huddle.service and wait for /health
huddle logs [-n 50]        # View recent systemd journal logs (and events.log if enabled)
huddle hooks status        # Inspect hook registration across Claude, Codex, and Antigravity
```

## Uninstall

```bash
./uninstall-linux.sh
```

Stops and removes `agent-huddle.service`, removes only Agent Huddle's hook entries (leaving pre-existing hooks and settings intact), disables and deletes `agent-huddle@local`, removes `~/.local/bin/huddle` and `~/.agent-huddle` runtime files, and uninstalls `agent-huddle.agent-huddle` from VS Code if installed.

## Testing

Run the full automated suite (shell syntax checks, Node daemon/hooks/VS Code/UI tests, Python GTK4 tests, and CLI smoke test):

```bash
./test/run-all.sh
# or:
npm run test:all
```

Run only the Node test suites:

```bash
npm test
```

## Repository Layout

| Path | Purpose |
|---|---|
| `daemon/` | Zero-dependency Node HTTP + SSE daemon (`server.mjs`, `store.mjs`, `transcripts.mjs`, `protocol.mjs`) |
| `hooks/` | Unified Linux hook client (`hook.mjs`) and idempotent multi-agent hook manager (`manage-hooks.mjs`) |
| `gnome-ext/agent-huddle@local/` | GNOME Shell 50 ESM floating HUD, work-area & occlusion logic (`matcher.js`), and Wayland window matcher |
| `gtk-app/agent-huddle-ui.py` | Standalone Python 3 / GTK4 floating HUD fallback |
| `vscode-ext/` | Multi-agent VS Code terminal focus/close helper extension and `build-vsix.sh` |
| `linux-wm/` | Exact Ptyxis/GNOME Terminal AT-SPI tab switcher (`focus-ptyxis-tab.py`) and tmux/Kitty/WezTerm/X11 focus bridge (`focus-window.mjs`) |
| `bin/huddle` | Zero-dependency CLI helper |
| `install-linux.sh` / `uninstall-linux.sh` | Ubuntu Linux installer and uninstaller |
| `test/` | Automated test suites (`daemon.test.mjs`, `hooks.test.mjs`, `vscode-ext.test.mjs`, `ui.test.mjs`, `test_gtk_app.py`, `run-all.sh`) |
| `app/`, `install.sh`, `uninstall.sh`, `build.sh` | Original macOS SwiftUI app and scripts (upstream, untouched) |

## License

MIT. See [LICENSE](LICENSE). Based on [helloaiwithalex-oss/agent-huddle](https://github.com/helloaiwithalex-oss/agent-huddle).
