#!/usr/bin/env bash
# Agent Huddle — Ubuntu Linux installer (idempotent).
# Installs daemon (systemd --user), multi-agent hooks (Claude Code, Codex CLI,
# Antigravity agy + agy-profiles), VS Code helper, GNOME Shell 50 HUD, and `huddle` CLI.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [ "$(uname -s)" != "Linux" ]; then
  echo "Error: install-linux.sh is for Linux. On macOS, run ./install.sh instead." >&2
  exit 1
fi

NODE="$(command -v node || true)"
if [ -z "$NODE" ]; then
  echo "Error: Node.js 18+ (22+ recommended) is required but 'node' was not found in PATH." >&2
  exit 1
fi

NODE_MAJOR="$("$NODE" -p 'Number(process.versions.node.split(".")[0])' 2>/dev/null || echo 0)"
if [ "$NODE_MAJOR" -lt 18 ]; then
  echo "Error: Node.js 18+ is required (found $("$NODE" -v))." >&2
  exit 1
fi
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "Note: Node.js $("$NODE" -v) detected; Node 22+ is recommended for full test suite support."
fi

resolve_real_home() {
  local h=""
  h="$("$NODE" -e 'process.stdout.write(require("os").userInfo().homedir)' 2>/dev/null || true)"
  if [ -z "$h" ] && command -v getent >/dev/null 2>&1; then
    h="$(getent passwd "$(id -un)" | cut -d: -f6 || true)"
  fi
  if [ -z "$h" ]; then
    h="$HOME"
  fi
  printf '%s' "$h"
}

REAL_HOME="$(resolve_real_home)"
STATE_DIR="${AGENT_HUDDLE_HOME:-$REAL_HOME/.agent-huddle}"
USER_UID="$(id -u)"
REAL_RUNTIME_DIR="/run/user/${USER_UID}"
REAL_BUS_PATH="${REAL_RUNTIME_DIR}/bus"
REAL_BUS_ADDR="unix:path=${REAL_BUS_PATH}"
SERVICE_NAME="agent-huddle.service"
SERVICE_DIR="$REAL_HOME/.config/systemd/user"
SERVICE_FILE="$SERVICE_DIR/$SERVICE_NAME"
EXT_UUID="agent-huddle@local"
EXT_SRC="$HERE/gnome-ext/$EXT_UUID"
EXT_DEST="$REAL_HOME/.local/share/gnome-shell/extensions/$EXT_UUID"
BIN_DIR="$REAL_HOME/.local/bin"
BIN_LINK="$BIN_DIR/huddle"

run_systemctl_user() {
  if [ -S "$REAL_BUS_PATH" ] && {
    ! systemctl --user show-environment >/dev/null 2>&1 ||
    [ "${DBUS_SESSION_BUS_ADDRESS:-}" != "$REAL_BUS_ADDR" ] ||
    [ "$HOME" != "$REAL_HOME" ]
  }; then
    XDG_RUNTIME_DIR="$REAL_RUNTIME_DIR" \
    DBUS_SESSION_BUS_ADDRESS="$REAL_BUS_ADDR" \
    HOME="$REAL_HOME" \
      systemctl --user "$@"
  else
    systemctl --user "$@"
  fi
}

run_gnome_extensions() {
  if [ -S "$REAL_BUS_PATH" ] && {
    ! gnome-extensions list >/dev/null 2>&1 ||
    [ "${DBUS_SESSION_BUS_ADDRESS:-}" != "$REAL_BUS_ADDR" ] ||
    [ "$HOME" != "$REAL_HOME" ]
  }; then
    XDG_RUNTIME_DIR="$REAL_RUNTIME_DIR" \
    DBUS_SESSION_BUS_ADDRESS="$REAL_BUS_ADDR" \
    HOME="$REAL_HOME" \
      gnome-extensions "$@"
  else
    gnome-extensions "$@"
  fi
}

echo "Installing Agent Huddle for Linux"
echo "  Repo:       $HERE"
echo "  Real home:  $REAL_HOME"
echo "  State dir:  $STATE_DIR"
echo "  Node:       $NODE ($("$NODE" -v))"
echo ""

# ---------------------------------------------------------------------------
# Step 1/6: Shared state directory & hook script
# ---------------------------------------------------------------------------
echo "[1/6] Preparing state directory and hook client..."
mkdir -p "$STATE_DIR" "$STATE_DIR/commands" "$STATE_DIR/wm-commands"
chmod 700 "$STATE_DIR" "$STATE_DIR/commands" "$STATE_DIR/wm-commands"
cp "$HERE/hooks/hook.mjs" "$STATE_DIR/hook.mjs"
chmod 755 "$STATE_DIR/hook.mjs"
echo "      Installed $STATE_DIR/hook.mjs (dir mode 0700)"

# ---------------------------------------------------------------------------
# Step 2/6: Multi-agent hooks (Claude Code, Codex CLI, Antigravity)
# ---------------------------------------------------------------------------
echo "[2/6] Configuring hooks for Claude Code, Codex CLI, and Antigravity..."
"$NODE" "$HERE/hooks/manage-hooks.mjs" add \
  --node "$NODE" \
  --hook "$STATE_DIR/hook.mjs" \
  --real-home "$REAL_HOME" | sed 's/^/      /'

# ---------------------------------------------------------------------------
# Step 3/6: systemd --user daemon service
# ---------------------------------------------------------------------------
echo "[3/6] Installing and starting systemd --user service ($SERVICE_NAME)..."
mkdir -p "$SERVICE_DIR"
cat > "$SERVICE_FILE" <<EOF
[Unit]
Description=Agent Huddle multi-agent session daemon
After=default.target

[Service]
Type=simple
ExecStart="$NODE" "$HERE/daemon/server.mjs"
Environment=AGENT_HUDDLE_HOME=$STATE_DIR
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target
EOF

run_systemctl_user daemon-reload
run_systemctl_user enable --now "$SERVICE_NAME"
# Ensure a running older instance reloads the updated unit/daemon cleanly
run_systemctl_user restart "$SERVICE_NAME"

HEALTH_LINE=""
for _ in $(seq 1 40); do
  if [ -f "$STATE_DIR/server.json" ]; then
    HEALTH_LINE="$("$NODE" -e '
      const fs = require("fs");
      const http = require("http");
      const p = process.argv[1];
      let info;
      try { info = JSON.parse(fs.readFileSync(p, "utf8")); } catch { process.exit(1); }
      if (!info || !info.port) process.exit(1);
      const req = http.get({ host: "127.0.0.1", port: info.port, path: "/health", timeout: 1000 }, (res) => {
        let data = "";
        res.on("data", (c) => data += c);
        res.on("end", () => {
          try {
            const j = JSON.parse(data);
            if (res.statusCode === 200 && j && j.ok) {
              process.stdout.write(`pid=${j.pid} port=${info.port}`);
              process.exit(0);
            }
          } catch {}
          process.exit(1);
        });
      });
      req.on("error", () => process.exit(1));
      req.on("timeout", () => { req.destroy(); process.exit(1); });
    ' "$STATE_DIR/server.json" 2>/dev/null || true)"
    if [ -n "$HEALTH_LINE" ]; then
      break
    fi
  fi
  sleep 0.2
done

if [ -z "$HEALTH_LINE" ]; then
  echo "Error: $SERVICE_NAME did not pass /health check within 8s." >&2
  echo "Inspect logs with: journalctl --user -u $SERVICE_NAME -n 50 --no-pager" >&2
  exit 1
fi
echo "      Daemon healthy ($HEALTH_LINE)"

# ---------------------------------------------------------------------------
# Step 4/6: VS Code helper extension
# ---------------------------------------------------------------------------
echo "[4/6] Building and installing VS Code helper extension..."
VSCODE_STATUS="skipped (code CLI not found)"
if command -v code >/dev/null 2>&1; then
  bash "$HERE/vscode-ext/build-vsix.sh" "$HERE/vscode-ext/agent-huddle.vsix" | sed 's/^/      /'
  if HOME="$REAL_HOME" code --install-extension "$HERE/vscode-ext/agent-huddle.vsix" --force >/dev/null 2>&1; then
    VSCODE_STATUS="installed (agent-huddle.agent-huddle)"
    echo "      Installed VS Code extension into $REAL_HOME/.vscode/extensions"
  else
    VSCODE_STATUS="warning (code --install-extension failed)"
    echo "      Warning: 'code --install-extension' failed; retry manually with:"
    echo "        HOME=\"$REAL_HOME\" code --install-extension \"$HERE/vscode-ext/agent-huddle.vsix\" --force"
  fi
else
  echo "      VS Code ('code') not found in PATH; skipping."
fi

# ---------------------------------------------------------------------------
# Step 5/6: GNOME Shell 50 floating HUD extension
# ---------------------------------------------------------------------------
echo "[5/6] Installing GNOME Shell extension ($EXT_UUID)..."
rm -rf "$EXT_DEST"
mkdir -p "$(dirname "$EXT_DEST")"
cp -R "$EXT_SRC" "$EXT_DEST"
echo "      Copied extension to $EXT_DEST"

GNOME_STATUS="installed (no gnome-extensions CLI)"
if command -v gnome-extensions >/dev/null 2>&1; then
  if run_gnome_extensions enable "$EXT_UUID" >/dev/null 2>&1; then
    GNOME_STATUS="enabled"
    echo "      Enabled GNOME Shell extension ($EXT_UUID)"
  else
    GNOME_STATUS="installed (log out & back in once to activate on Wayland)"
    echo "      Note: GNOME Shell on Wayland only discovers newly added extension UUIDs"
    echo "      on login. Log out and back in once, then run:"
    echo "        gnome-extensions enable $EXT_UUID"
    echo "      In the meantime, run 'huddle ui' to use the GTK4 floating HUD right away!"
  fi
else
  echo "      'gnome-extensions' not found (non-GNOME session). Use 'huddle ui' for the GTK4 HUD."
fi

# ---------------------------------------------------------------------------
# Step 6/6: CLI symlink (~/.local/bin/huddle)
# ---------------------------------------------------------------------------
echo "[6/6] Linking CLI helper ($BIN_LINK)..."
chmod 755 "$HERE/bin/huddle"
mkdir -p "$BIN_DIR"
ln -sf "$HERE/bin/huddle" "$BIN_LINK"
echo "      Linked $BIN_LINK -> $HERE/bin/huddle"

# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------
echo ""
echo "=================================================================="
echo "Agent Huddle installed!"
echo "  Daemon:      active ($HEALTH_LINE)"
echo "  VS Code:     $VSCODE_STATUS"
echo "  GNOME HUD:   $GNOME_STATUS"
echo "  CLI:         $BIN_LINK"
echo ""
echo "Quick start:"
echo "  huddle status         # inspect live daemon & sessions"
echo "  huddle demo           # spawn 3 sample sessions (claude/codex/agy)"
echo "  huddle ui             # launch standalone GTK4 floating HUD now"
echo "  huddle demo --clear   # remove sample sessions"
echo "  huddle logs           # view systemd journal & event logs"
echo ""
echo "Notes:"
echo "  - Existing hooks (including ai-memory) were preserved untouched."
echo "  - Codex CLI may show a one-time '/hooks' trust prompt the next time"
echo "    you launch it after hooks.json is updated; approve it once."
if [[ ":$PATH:" != *":$BIN_DIR:"* ]]; then
  echo "  - Add '$BIN_DIR' to your PATH to invoke 'huddle' without full path."
fi
echo "=================================================================="
