// Agent Huddle helper: the desktop HUD can't click tabs inside VS Code, so the daemon drops small
// request files in ~/.agent-huddle/commands/ (or $AGENT_HUDDLE_HOME/commands/) and this extension
// carries them out:
//   {action: "focus" | "close", agent, agent_pid, agent_ppid, ancestor_pids, claude_pid, claude_ppid, session_id, cwd, panel}
// - Terminal sessions (Claude Code, Codex CLI, Antigravity `agy`): found by matching any terminal
//   processId against ancestor_pids or agent/claude pids, then focused (`show(false)`) or closed (`dispose()`).
// - Chat-panel sessions (Claude Code): opened by session id through the Claude Code extension's own
//   command, then closed if asked.
// Only the window that owns the terminal, or has the session's folder open, acts. It never types anything.
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

function resolveStateDir(env = process.env) {
  return (env && env.AGENT_HUDDLE_HOME) || path.join(os.userInfo().homedir, ".agent-huddle");
}

function resolveCommandsDir(env = process.env) {
  return path.join(resolveStateDir(env), "commands");
}

const STATE_DIR = resolveStateDir(process.env);
const COMMANDS = path.join(STATE_DIR, "commands");
const SESSION_ID = /^[0-9a-f-]{36}$/i;

function isPositiveInt(value) {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

/**
 * Check whether a VS Code integrated terminal's PID matches a command payload
 * from Claude Code, Codex CLI, or Antigravity (`agy`).
 */
function matchesTerminalPid(termPid, cmd) {
  if (!isPositiveInt(termPid) || !cmd || typeof cmd !== "object") {
    return false;
  }

  if (Array.isArray(cmd.ancestor_pids)) {
    for (const pid of cmd.ancestor_pids) {
      if (isPositiveInt(pid) && pid === termPid) {
        return true;
      }
    }
  }

  const directPids = [cmd.agent_pid, cmd.agent_ppid, cmd.claude_pid, cmd.claude_ppid];
  for (const pid of directPids) {
    if (isPositiveInt(pid) && pid === termPid) {
      return true;
    }
  }

  return false;
}

function tryLoadVscode() {
  try {
    return require("vscode");
  } catch {
    return null;
  }
}

/**
 * Is this session's folder open in this VS Code window?
 */
function ownsFolder(cwd, vscodeApi) {
  if (!cwd || typeof cwd !== "string") return false;
  const api = vscodeApi || tryLoadVscode();
  const folders = (api && api.workspace && api.workspace.workspaceFolders) || [];
  return folders.some((f) => {
    const root = f && f.uri && f.uri.fsPath;
    if (!root) return false;
    const prefix = root.endsWith(path.sep) ? root : root + path.sep;
    return cwd === root || cwd.startsWith(prefix);
  });
}

let claimSeq = 0;

/**
 * Atomically claim a command file so only one VS Code window acts on it.
 */
function claim(file) {
  claimSeq += 1;
  const claimed = file.replace(/\.json$/, `.claimed-${process.pid}-${claimSeq}`);
  try {
    fs.renameSync(file, claimed);
  } catch {
    return false;
  }
  try {
    fs.unlinkSync(claimed);
  } catch {
    // Already cleaned up
  }
  return true;
}

/**
 * Create a testable controller bound to a (real or mocked) vscode API and commands directory.
 */
function createController({
  vscode,
  commandsDir = resolveCommandsDir(process.env),
  closePanelDelayMs = 400,
  debounceMs = 100,
  pollIntervalMs = 5000,
} = {}) {
  const api = vscode || tryLoadVscode();
  let running = false;
  let watcher = null;
  let timer = null;
  let poll = null;

  async function runCommands() {
    if (running || !api) return;
    running = true;
    try {
      let names;
      try {
        names = fs.readdirSync(commandsDir).filter((n) => n.endsWith(".json")).sort();
      } catch {
        return;
      }
      if (!names.length) return;

      const terminals = (api.window && api.window.terminals) || [];
      const terms = await Promise.all(
        terminals.map(async (t) => {
          try {
            return [t, await t.processId];
          } catch {
            return [t, undefined];
          }
        })
      );

      for (const name of names) {
        const file = path.join(commandsDir, name);
        let cmd;
        try {
          cmd = JSON.parse(fs.readFileSync(file, "utf8"));
        } catch {
          continue;
        }
        if (!cmd || (cmd.action !== "focus" && cmd.action !== "close")) continue;

        // Integrated terminal session (Claude Code, Codex CLI, Antigravity)
        const hit = terms.find(([, pid]) => matchesTerminalPid(pid, cmd));
        if (hit) {
          if (!claim(file)) continue;
          if (cmd.action === "close") {
            hit[0].dispose();
          } else {
            // false => preserveFocus=false, bringing keyboard focus straight to this terminal
            hit[0].show(false);
          }
          continue;
        }

        // Claude chat-panel session: open by id (reveals or reopens tab), close if asked
        if (cmd.panel && SESSION_ID.test(cmd.session_id || "") && ownsFolder(cmd.cwd, api)) {
          if (!claim(file)) continue;
          try {
            await api.commands.executeCommand("claude-vscode.primaryEditor.open", cmd.session_id);
          } catch {
            continue; // Claude Code extension missing or too old
          }
          if (cmd.action === "close") {
            if (closePanelDelayMs > 0) {
              await new Promise((r) => setTimeout(r, closePanelDelayMs));
            }
            const tab =
              api.window &&
              api.window.tabGroups &&
              api.window.tabGroups.activeTabGroup &&
              api.window.tabGroups.activeTabGroup.activeTab;
            // Only ever close a Claude chat tab
            if (
              tab &&
              api.TabInputWebview &&
              tab.input instanceof api.TabInputWebview &&
              /claudeVSCodePanel/.test(tab.input.viewType)
            ) {
              await api.window.tabGroups.close(tab);
            }
          }
        }
      }
    } finally {
      running = false;
    }
  }

  function dispose() {
    if (watcher) {
      try {
        watcher.close();
      } catch {
        // ignore
      }
      watcher = null;
    }
    if (poll) {
      clearInterval(poll);
      poll = null;
    }
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function start(context) {
    fs.mkdirSync(commandsDir, { recursive: true });
    watcher = fs.watch(commandsDir, () => {
      clearTimeout(timer);
      timer = setTimeout(runCommands, debounceMs);
    });
    poll = setInterval(runCommands, pollIntervalMs); // in case a file event is missed
    if (context && Array.isArray(context.subscriptions)) {
      context.subscriptions.push({ dispose });
    }
    runCommands(); // handle clicks made while VS Code was starting
  }

  return {
    commandsDir,
    runCommands,
    start,
    dispose,
  };
}

function activate(context) {
  const vscode = require("vscode");
  const controller = createController({
    vscode,
    commandsDir: resolveCommandsDir(process.env),
  });
  controller.start(context);
  return controller;
}

module.exports = {
  activate,
  createController,
  matchesTerminalPid,
  ownsFolder,
  claim,
  resolveStateDir,
  resolveCommandsDir,
  STATE_DIR,
  COMMANDS,
  SESSION_ID,
};
