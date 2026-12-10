#!/usr/bin/env bash
# Agent Huddle — Ubuntu Linux uninstaller.
# Stops daemon, removes Agent Huddle hooks (preserving ai-memory and all other settings),
# removes GNOME Shell extension, VS Code extension, CLI symlink, and runtime state.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE="$(command -v node || true)"

resolve_real_home() {
  local h=""
  if [ -n "$NODE" ]; then
    h="$("$NODE" -e 'process.stdout.write(require("os").userInfo().homedir)' 2>/dev/null || true)"
  fi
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
SERVICE_FILE="$REAL_HOME/.config/systemd/user/$SERVICE_NAME"
EXT_UUID="agent-huddle@local"
EXT_DEST="$REAL_HOME/.local/share/gnome-shell/extensions/$EXT_UUID"
BIN_LINK="$REAL_HOME/.local/bin/huddle"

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

echo "Uninstalling Agent Huddle for Linux (real home: $REAL_HOME)..."

echo "[1/5] Stopping and removing systemd --user service..."
if command -v systemctl >/dev/null 2>&1; then
  run_systemctl_user disable --now "$SERVICE_NAME" >/dev/null 2>&1 || true
  rm -f "$SERVICE_FILE"
  run_systemctl_user daemon-reload >/dev/null 2>&1 || true
else
  rm -f "$SERVICE_FILE"
fi
echo "      Removed $SERVICE_FILE"

echo "[2/5] Removing Agent Huddle hooks (preserving ai-memory and other settings)..."
if [ -n "$NODE" ] && [ -f "$HERE/hooks/manage-hooks.mjs" ]; then
  "$NODE" "$HERE/hooks/manage-hooks.mjs" remove --real-home "$REAL_HOME" | sed 's/^/      /'
else
  echo "      Warning: node or hooks/manage-hooks.mjs missing; skipped hook removal."
fi

echo "[3/5] Removing GNOME Shell extension ($EXT_UUID)..."
if command -v gnome-extensions >/dev/null 2>&1; then
  run_gnome_extensions disable "$EXT_UUID" >/dev/null 2>&1 || true
fi
rm -rf "$EXT_DEST"
echo "      Removed $EXT_DEST"

echo "[4/5] Removing CLI symlink and runtime state ($STATE_DIR)..."
if [ -L "$BIN_LINK" ] || [ -f "$BIN_LINK" ]; then
  rm -f "$BIN_LINK"
  echo "      Removed $BIN_LINK"
fi
rm -f \
  "$STATE_DIR/hook.mjs" \
  "$STATE_DIR/server.json" \
  "$STATE_DIR/state.json" \
  "$STATE_DIR/ui-prefs.json" \
  "$STATE_DIR/events.log" \
  "$STATE_DIR/log-events"
rm -rf "$STATE_DIR/commands" "$STATE_DIR/wm-commands"
rmdir "$STATE_DIR" 2>/dev/null || true
echo "      Cleaned runtime files in $STATE_DIR"

echo "[5/5] Uninstalling VS Code helper extension (if installed)..."
if command -v code >/dev/null 2>&1; then
  if HOME="$REAL_HOME" code --list-extensions 2>/dev/null | grep -qx "agent-huddle.agent-huddle"; then
    HOME="$REAL_HOME" code --uninstall-extension agent-huddle.agent-huddle >/dev/null 2>&1 || true
    echo "      Uninstalled agent-huddle.agent-huddle from VS Code"
  else
    echo "      VS Code extension not installed; skipped."
  fi
else
  echo "      'code' CLI not found; skipped."
fi

echo ""
echo "Agent Huddle uninstalled. Pre-existing hooks (such as ai-memory) were left intact."
