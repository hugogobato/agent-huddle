# Agent Huddle — Ubuntu Multi-Agent Fork Plan

## Goal
Port `agent-huddle` to **Ubuntu Linux (GNOME 50 / Wayland + X11 fallback)** as a lightweight, top-left desktop session HUD for **Claude Code**, **Codex CLI**, and **Antigravity (`agy`)** running in both **standalone Linux terminals** (Ptyxis, GNOME Terminal, Kitty, WezTerm, Alacritty, Konsole, tmux) and **VS Code integrated terminals**.

Because the user runs agents with full permissions (`--dangerously-skip-permissions` / `--yolo`), interactive permission-approval blocking is intentionally omitted. All hook calls are fast, non-blocking, and fire-and-forget. The focus is on **instant visibility of where every session is, what it is doing, whether it finished or is asking a question, and one-click jumping (`↗`) or closing (`×`) without hunting through VS Code tabs or terminals.**

---

## Shared System Contracts

### 1. Shared State Directory
All components (daemon, hook script, VS Code extension, GNOME extension, GTK4 UI, CLI) resolve the state directory in the same order:
```js
const STATE_DIR = process.env.AGENT_HUDDLE_HOME || path.join(os.userInfo().homedir, ".agent-huddle");
```
Using `os.userInfo().homedir` (rather than `os.homedir()` / `$HOME`) guarantees that `agy` sessions launched inside `agy-profiles` (where `$HOME` is overridden) still communicate with `/home/hugo/.agent-huddle`.

Files inside `$STATE_DIR` (dir mode `0700`, files `0600`):
- `server.json`: `{"port": 51234, "token": "<uuid>", "pid": 12345, "started_at": "<iso>"}`
- `state.json`: atomically written snapshot of all active sessions (consumed by GNOME Shell extension, GTK4 app, and CLI).
- `ui-prefs.json`: saved HUD position, collapsed state, and mute preference.
- `commands/*.json`: focus/close requests consumed by the VS Code helper extension.
- `wm-commands/*.json`: OS window raise requests consumed by the GNOME Shell extension (or X11/tmux fallback).

### 2. Canonical Hook Event Payload (`POST /event` with `Authorization: Bearer <token>`)
```json
{
  "agent": "claude" | "codex" | "agy",
  "session_id": "string",
  "event": "SessionStart" | "UserPromptSubmit" | "PreToolUse" | "PostToolUse" | "PostToolUseFailure" | "Notification" | "Stop" | "SubagentStart" | "SubagentStop" | "SessionEnd",
  "cwd": "/abs/path",
  "transcript_path": "/abs/path/to/transcript.jsonl",
  "prompt": "optional user prompt text",
  "tool_name": "optional tool name",
  "tool_input": {},
  "notification_type": "optional",
  "agent_pid": 12345,
  "agent_ppid": 12300,
  "ancestor_pids": [12345, 12300, 12100],
  "in_vscode": true,
  "panel": false,
  "terminal_app": "vscode" | "ptyxis" | "gnome-terminal" | "kitty" | "wezterm" | "alacritty" | "konsole" | "terminal",
  "tmux_pane": "%1",
  "kitty_window_id": "12",
  "wezterm_pane": "3"
}
```

### 3. Daemon HTTP API (`127.0.0.1:<port>`)
- `GET /health` (no auth): `{"ok": true, "pid": 12345, "sessions": 2}`
- `POST /event` (Bearer token): updates session state, writes `state.json`, broadcasts SSE update, replies `200 {"ok": true}` immediately.
- `GET /state` (Bearer token): returns full `state.json` snapshot.
- `GET /events` (Bearer token): Server-Sent Events (`text/event-stream`) emitting `event: state` on every change.
- `POST /focus` (Bearer token): body `{"session_id": "..."}` → writes `commands/*.json` (if `in_vscode` or `panel`) and `wm-commands/*.json` (and invokes non-GNOME WM fallback if needed).
- `POST /close` (Bearer token): body `{"session_id": "..."}` → writes `commands/*.json` `action:"close"` for VS Code terminals, or dismisses standalone terminal rows from store.

### 4. `state.json` Snapshot Schema
```json
{
  "updated_at": "2026-12-10T12:00:00.000Z",
  "daemon_pid": 12345,
  "port": 51234,
  "counts": { "total": 2, "working": 1, "needs_you": 1, "idle": 0 },
  "agents": [
    {
      "id": "claude:abc-123",
      "session_id": "abc-123",
      "agent": "claude",
      "name": "Fix login race",
      "project": "agent-huddle",
      "cwd": "/home/hugo/Stuff/Personal/agent-huddle",
      "mood": "working" | "needs_you" | "idle" | "done",
      "detail": "editing server.mjs",
      "helpers": 0,
      "in_vscode": true,
      "panel": false,
      "terminal_app": "vscode",
      "host_label": "VS Code",
      "agent_pid": 12345,
      "agent_ppid": 12300,
      "ancestor_pids": [12345, 12300],
      "last_seen": 1796904000000,
      "ended_at": null,
      "actions": [
        { "id": "toolu_1", "tool": "Edit", "title": "server.mjs", "path": "daemon/server.mjs", "state": "done" }
      ]
    }
  ]
}
```
*(Session keys are namespaced as `${agent}:${session_id}` internally to guarantee zero collisions across tools.)*

### 5. VS Code & WM Command Files
- `~/.agent-huddle/commands/<ts>-<rand>.json`:
  ```json
  {
    "action": "focus" | "close",
    "agent": "claude" | "codex" | "agy",
    "session_id": "abc-123",
    "claude_pid": 12345,
    "claude_ppid": 12300,
    "agent_pid": 12345,
    "agent_ppid": 12300,
    "ancestor_pids": [12345, 12300, 12100],
    "cwd": "/home/hugo/Stuff/Personal/agent-huddle",
    "panel": false,
    "at": 1796904000
  }
  ```
- `~/.agent-huddle/wm-commands/<ts>-<rand>.json`:
  ```json
  {
    "action": "focus",
    "agent": "claude" | "codex" | "agy",
    "in_vscode": true,
    "terminal_app": "vscode" | "ptyxis" | ...,
    "cwd": "/home/hugo/Stuff/Personal/agent-huddle",
    "project": "agent-huddle",
    "agent_pid": 12345,
    "ancestor_pids": [12345, 12300, 12100],
    "tmux_pane": "",
    "kitty_window_id": "",
    "wezterm_pane": "",
    "at": 1796904000
  }
  ```

---

## Phased Execution Plan (1 Subagent per Phase)

### Phase 1 — Core Multi-Agent Daemon & Transcript Tailer
- **Files:** `package.json`, `daemon/protocol.mjs`, `daemon/store.mjs`, `daemon/transcripts.mjs`, `daemon/server.mjs`, `test/daemon.test.mjs`
- **Tasks:**
  1. Create root `package.json` (`"type": "module"`, zero external runtime deps, Node 22 built-ins only, `npm test` script).
  2. Implement `daemon/protocol.mjs` with shared path resolver (`os.userInfo().homedir`), atomic file write helpers (`0600`), and schema constants.
  3. Implement `daemon/store.mjs` managing multi-agent sessions (`claude`, `codex`, `agy`), moods (`idle`, `working`, `needs_you` when `AskUserQuestion`/`ask_question`/`Notification`, `done`), project extraction, tool descriptions for all 3 CLIs, sorting (`needs_you` → `working` → `idle` → `done`), PID liveness sweeping (`tidy()`), and `focus`/`close` command emitters.
  4. Implement `daemon/transcripts.mjs` incremental JSONL tailer supporting Claude Code, Codex CLI, and Antigravity (`agy`) transcript formats.
  5. Implement `daemon/server.mjs` HTTP + SSE server on `127.0.0.1:0` with bearer token, single-instance guard, `SIGTERM`/`SIGINT` cleanup, and periodic `tidy` + transcript polling.
- **Tests (`test/daemon.test.mjs`):**
  - Auth rejection (401/403), `/health`, single-instance lock.
  - Full lifecycle for `claude`, `codex`, and `agy` sessions (including `ask_question` → `needs_you` → `PostToolUse` → `working` → `Stop` → `idle` → dead PID → `done` → pruned).
  - Incremental transcript tailing across synthetic Claude, Codex, and Agy JSONL fixtures.
  - SSE stream event delivery, atomic `state.json` snapshot validation, and `/focus` + `/close` command file creation.

### Phase 2 — Unified Hook Client & Multi-Agent Hook Manager
- **Files:** `hooks/hook.mjs`, `hooks/manage-hooks.mjs`, `test/hooks.test.mjs`
- **Tasks:**
  1. Implement `hooks/hook.mjs` (executable Node script, zero deps):
     - Reads JSON from `stdin`, supports `--agent claude|codex|agy` and `--event <name>`.
     - Fast Linux `/proc/<pid>/stat` + `/proc/<pid>/cmdline` walker capturing `agent_pid`, `agent_ppid`, `ancestor_pids`, `in_vscode`, `terminal_app`, `tmux_pane`, `kitty_window_id`, `wezterm_pane`.
     - Normalizes Claude Code, Codex CLI (including `Interrupt`), and Antigravity (`agy` camelCase protojson: `conversationId`, `hookEventName`, `toolCall.name`/`args`, `PreInvocation` `invocationNum === 0` → `UserPromptSubmit`, `transcriptPath`) into the canonical event schema.
     - Always replies `{}` on stdout for `agy` hooks (protojson compliance), exits `0` cleanly within <800ms even if daemon is offline.
  2. Implement `hooks/manage-hooks.mjs`:
     - Idempotently adds/removes/checks Agent Huddle hooks for:
       - Claude Code (`~/.claude/settings.json`),
       - Codex CLI (`~/.codex/hooks.json`),
       - Antigravity (`~/.gemini/config/hooks.json` + any `~/.local/share/agy-profiles/*/home/.gemini/config/hooks.json`).
     - Preserves all existing hooks (especially `ai-memory`) and creates one-time `.agent-huddle-backup` files.
- **Tests (`test/hooks.test.mjs`):**
  - Normalization unit tests for Claude, Codex, and Agy payloads (including verifying `agy` stdout is strictly `{}`).
  - `/proc` ancestor walker and terminal/VS Code env detection tests.
  - `manage-hooks.mjs` add, idempotent re-add, and remove tests on realistic fixtures containing existing `ai-memory` hooks for all 3 configs.
  - End-to-end test piping synthetic stdin into `hooks/hook.mjs` against a live `daemon/server.mjs` instance.

### Phase 3 — Multi-Agent VS Code Helper Extension & Linux WM Fallback
- **Files:** `vscode-ext/extension.js`, `vscode-ext/package.json`, `vscode-ext/build-vsix.sh`, `linux-wm/focus-window.mjs`, `test/vscode-ext.test.mjs`
- **Tasks:**
  1. Upgrade `vscode-ext/extension.js` to resolve shared state dir via `os.userInfo().homedir`, match integrated terminals against `cmd.ancestor_pids` (plus `agent_pid`/`agent_ppid`/`claude_pid`/`claude_ppid`), reveal (`show(false)`) or close (`dispose()`), retain Claude chat-panel support, and trigger VS Code window focus when matched.
  2. Update `vscode-ext/package.json` (version `0.3.0`, multi-agent description) and add `vscode-ext/build-vsix.sh` using standard `zip` to rebuild `vscode-ext/agent-huddle.vsix` cleanly on Ubuntu.
  3. Implement `linux-wm/focus-window.mjs` for non-GNOME / immediate window activation (tmux pane selection, Kitty remote focus, WezTerm CLI, and X11 `xdotool`/`wmctrl` fallback).
  4. Wire daemon `/focus` to trigger `linux-wm/focus-window.mjs` (best-effort, non-blocking) alongside writing `wm-commands/*.json` for the GNOME Shell extension.
- **Tests (`test/vscode-ext.test.mjs`):**
  - Mocked `vscode` unit tests verifying terminal matching by `ancestor_pids`, multi-window atomic `claim()`, `focus` vs `close`, and Claude panel fallback.
  - VSIX build test verifying `build-vsix.sh` produces a valid `.vsix` zip archive with expected manifest and `extension.js`.
  - `linux-wm/focus-window.mjs` tests verifying command selection for VS Code, Ptyxis, tmux, and X11.

### Phase 4 — Ubuntu Desktop UI: GNOME Shell 50 Top-Left Floating HUD + GTK4 Fallback
- **Files:** `gnome-ext/agent-huddle@local/metadata.json`, `gnome-ext/agent-huddle@local/matcher.js`, `gnome-ext/agent-huddle@local/stylesheet.css`, `gnome-ext/agent-huddle@local/extension.js`, `gtk-app/agent-huddle-ui.py`, `test/ui.test.mjs`, `test/test_gtk_app.py`
- **Tasks:**
  1. Implement **GNOME Shell 50 Floating HUD (`gnome-ext/agent-huddle@local`)**:
     - Pure ESM targeting GNOME Shell `50` (`St`, `Clutter`, `Gio`, `GLib`, `Meta`, `Soup 3.0`).
     - Floating dark-glass HUD added via `Main.layoutManager.addChrome`, anchored **top-left by default** (`monitor.x + 14`, `monitor.y + topBarHeight + 14`), draggable (saving coordinates to `ui-prefs.json`), collapsible to a compact pill, always-on-top across workspaces, never stealing keyboard focus.
     - Subtle top-bar panel button showing active session count & status dot (click toggles HUD visibility; menu option resets position to top-left).
     - Non-blocking `Gio.FileMonitor` + `load_contents_async` reading `~/.agent-huddle/state.json`.
     - Per-session row: color-coded agent badge (`CLAUDE` / `CODEX` / `AGY`), mood indicator (`working`, `needs_you`, `idle`, `done`), title + project folder + host label (`VS Code` / `Ptyxis` / `Terminal`), live tool detail, expandable recent actions list, **`↗` Jump** button, and two-click **`×` Close/Dismiss** button.
     - Extract pure window-matching logic into `matcher.js` (matches `MetaWindow` by PID/ancestor PID, WM_CLASS `code`/`ptyxis`/etc., and project title substring) and activate matched windows natively on Wayland via `metaWindow.activate(global.get_current_time())` (plus watch `wm-commands/*.json` so GTK4/CLI can also raise Wayland windows!).
  2. Implement **GTK4 Immediate Fallback (`gtk-app/agent-huddle-ui.py`)**:
     - Pure Python 3 + PyGObject GTK4 dark floating window (works immediately without logging out of GNOME, and works outside GNOME).
     - Reads `state.json`, renders the same session list with agent badges, expandable actions, `↗` Jump (POST `/focus`), `×` Close (POST `/close`), and collapse toggle.
- **Tests (`test/ui.test.mjs` & `test/test_gtk_app.py`):**
  - Validate `metadata.json` (`shell-version` includes `"50"`), `stylesheet.css`, and GJS ESM syntax of `extension.js` + `matcher.js`.
  - Unit tests for `matcher.js` scoring exact VS Code multi-window title match, Ptyxis PID match, and fallback behavior.
  - Python `py_compile` + unit tests for `gtk-app/agent-huddle-ui.py` state parsing, badge formatting, and HTTP request building.

### Phase 5 — Ubuntu Installer, `systemd --user` Service, CLI Helper, Docs & End-to-End Live Verification
- **Files:** `install-linux.sh`, `uninstall-linux.sh`, `bin/huddle`, `test/run-all.sh`, `README.md`
- **Tasks:**
  1. Create `bin/huddle` CLI helper (`huddle status`, `huddle ui`, `huddle focus <id>`, `huddle restart`, `huddle logs`, `huddle demo` to spawn synthetic Claude/Codex/Agy sessions for quick visual inspection).
  2. Create `install-linux.sh` and `uninstall-linux.sh`:
     - Configures `~/.config/systemd/user/agent-huddle.service` (auto-start on login, restarts on failure) and starts it now.
     - Copies `hooks/hook.mjs` to `~/.agent-huddle/hook.mjs` and runs `hooks/manage-hooks.mjs add` across Claude Code, Codex CLI, and Antigravity (`agy` + `agy-profiles`) without touching `ai-memory`.
     - Rebuilds & installs `vscode-ext/agent-huddle.vsix` via `code --install-extension`.
     - Installs `gnome-ext/agent-huddle@local` into `~/.local/share/gnome-shell/extensions/agent-huddle@local` and enables it if GNOME Shell recognizes it (printing clear instructions if a GNOME Wayland re-login is needed for first-time discovery).
     - Links `bin/huddle` into `~/.local/bin/huddle`.
  3. Create `test/run-all.sh` running every test suite from Phases 1–4.
  4. Update `README.md` with Ubuntu installation, usage, multi-agent notes, and upstream MIT attribution.
  5. Run full `test/run-all.sh`, run `./install-linux.sh` on this machine, verify live daemon + existing `ai-memory` hooks intact + synthetic Claude/Codex/Agy E2E smoke test via `huddle status` (then clean up synthetic sessions).
- **Tests:**
  - All Phase 1–4 test suites passing via `test/run-all.sh`.
  - Live install & E2E verification passing with zero regressions to existing `~/.claude/settings.json`, `~/.codex/hooks.json`, or `~/.gemini/config/hooks.json`.
