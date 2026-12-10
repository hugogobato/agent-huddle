import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { buildFocusPlan, detectSessionType, focusWindow } from "../linux-wm/focus-window.mjs";

const require = createRequire(import.meta.url);
const ext = require("../vscode-ext/extension.js");

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, "..");
const VSCODE_EXT_DIR = path.join(REPO_ROOT, "vscode-ext");

function makeTempDir(prefix = "agent-huddle-vsext-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeCmd(commandsDir, filename, payload) {
  const filePath = path.join(commandsDir, filename);
  fs.writeFileSync(filePath, JSON.stringify(payload), "utf8");
  return filePath;
}

class MockTabInputWebview {
  constructor(viewType) {
    this.viewType = viewType;
  }
}

function createMockTerminal(pid, name = `term-${pid}`) {
  const calls = [];
  return {
    name,
    processId: Promise.resolve(pid),
    calls,
    show(preserveFocus) {
      calls.push({ method: "show", preserveFocus });
    },
    dispose() {
      calls.push({ method: "dispose" });
    },
  };
}

function createMockVscode({
  terminals = [],
  workspaceFolders = [],
  activeTab = null,
  executeCommandImpl = null,
} = {}) {
  const executedCommands = [];
  const closedTabs = [];

  return {
    TabInputWebview: MockTabInputWebview,
    executedCommands,
    closedTabs,
    workspace: {
      workspaceFolders: workspaceFolders.map((fsPath) => ({ uri: { fsPath } })),
    },
    window: {
      terminals,
      tabGroups: {
        activeTabGroup: { activeTab },
        async close(tab) {
          closedTabs.push(tab);
          return true;
        },
      },
    },
    commands: {
      async executeCommand(command, ...args) {
        executedCommands.push({ command, args });
        if (executeCommandImpl) {
          return executeCommandImpl(command, ...args);
        }
        return undefined;
      },
    },
  };
}

describe("vscode-ext/extension.js helpers", () => {
  it("matchesTerminalPid matches ancestor_pids across Claude, Codex, and Agy chains", () => {
    const claudeCmd = {
      agent: "claude",
      agent_pid: 4100,
      agent_ppid: 4050,
      ancestor_pids: [4100, 4050, 4001, 3900],
    };
    const codexCmd = {
      agent: "codex",
      agent_pid: 5200,
      agent_ppid: 5150,
      ancestor_pids: [5200, 5150, 5100, 5002],
    };
    const agyCmd = {
      agent: "agy",
      agent_pid: 6300,
      agent_ppid: 6250,
      ancestor_pids: [6300, 6250, 6200, 6100, 6003],
    };

    assert.equal(ext.matchesTerminalPid(4001, claudeCmd), true);
    assert.equal(ext.matchesTerminalPid(5002, codexCmd), true);
    assert.equal(ext.matchesTerminalPid(6003, agyCmd), true);
    assert.equal(ext.matchesTerminalPid(6300, agyCmd), true);
    assert.equal(ext.matchesTerminalPid(9999, agyCmd), false);
  });

  it("matchesTerminalPid supports legacy claude_pid and claude_ppid fields", () => {
    const legacy = { claude_pid: 7001, claude_ppid: 7000 };
    assert.equal(ext.matchesTerminalPid(7001, legacy), true);
    assert.equal(ext.matchesTerminalPid(7000, legacy), true);
    assert.equal(ext.matchesTerminalPid(7002, legacy), false);
  });

  it("matchesTerminalPid rejects zero, negative, non-integer, and invalid PIDs", () => {
    const cmd = {
      agent_pid: 0,
      agent_ppid: -5,
      claude_pid: "1234",
      claude_ppid: null,
      ancestor_pids: [0, -1, 1.5, NaN, "42", null, undefined, 8080],
    };

    assert.equal(ext.matchesTerminalPid(0, cmd), false);
    assert.equal(ext.matchesTerminalPid(-5, cmd), false);
    assert.equal(ext.matchesTerminalPid(-1, cmd), false);
    assert.equal(ext.matchesTerminalPid(1.5, cmd), false);
    assert.equal(ext.matchesTerminalPid(NaN, cmd), false);
    assert.equal(ext.matchesTerminalPid("8080", cmd), false);
    assert.equal(ext.matchesTerminalPid(undefined, cmd), false);
    assert.equal(ext.matchesTerminalPid(null, cmd), false);
    assert.equal(ext.matchesTerminalPid(8080, null), false);
    assert.equal(ext.matchesTerminalPid(8080, cmd), true);
  });

  it("resolveCommandsDir uses AGENT_HUDDLE_HOME or os.userInfo().homedir (ignoring overridden HOME)", () => {
    assert.equal(
      ext.resolveCommandsDir({ AGENT_HUDDLE_HOME: "/tmp/custom-huddle", HOME: "/tmp/fake-home" }),
      path.join("/tmp/custom-huddle", "commands")
    );
    assert.equal(
      ext.resolveCommandsDir({ HOME: "/tmp/overridden-agy-profile-home" }),
      path.join(os.userInfo().homedir, ".agent-huddle", "commands")
    );
  });

  it("ownsFolder matches exact folder and subdirectories without prefix false positives", () => {
    const mockVscode = createMockVscode({
      workspaceFolders: ["/home/hugo/Stuff/Personal/agent-huddle"],
    });
    assert.equal(ext.ownsFolder("/home/hugo/Stuff/Personal/agent-huddle", mockVscode), true);
    assert.equal(ext.ownsFolder("/home/hugo/Stuff/Personal/agent-huddle/daemon", mockVscode), true);
    assert.equal(ext.ownsFolder("/home/hugo/Stuff/Personal/agent-huddle-2", mockVscode), false);
    assert.equal(ext.ownsFolder("", mockVscode), false);
  });
});

describe("vscode-ext/extension.js controller", () => {
  it("focuses the exact integrated terminal with show(false) when ancestor_pids matches", async (t) => {
    const dir = makeTempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const termOther = createMockTerminal(1001, "other");
    const termAgy = createMockTerminal(2002, "agy-shell");
    const mockVscode = createMockVscode({ terminals: [termOther, termAgy] });

    const cmdFile = writeCmd(dir, "001-focus.json", {
      action: "focus",
      agent: "agy",
      session_id: "conv-123",
      agent_pid: 2500,
      agent_ppid: 2400,
      ancestor_pids: [2500, 2400, 2002, 1900],
      cwd: "/home/hugo/project",
      panel: false,
    });

    const controller = ext.createController({ vscode: mockVscode, commandsDir: dir });
    await controller.runCommands();

    assert.deepEqual(termOther.calls, []);
    assert.deepEqual(termAgy.calls, [{ method: "show", preserveFocus: false }]);
    assert.equal(fs.existsSync(cmdFile), false);
  });

  it("closes the exact integrated terminal with dispose() on action=close", async (t) => {
    const dir = makeTempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const termCodex = createMockTerminal(3003, "codex-shell");
    const termOther = createMockTerminal(3004, "other");
    const mockVscode = createMockVscode({ terminals: [termOther, termCodex] });

    const cmdFile = writeCmd(dir, "002-close.json", {
      action: "close",
      agent: "codex",
      session_id: "codex-99",
      agent_pid: 3500,
      agent_ppid: 3200,
      ancestor_pids: [3500, 3200, 3003],
      cwd: "/home/hugo/project",
      panel: false,
    });

    const controller = ext.createController({ vscode: mockVscode, commandsDir: dir });
    await controller.runCommands();

    assert.deepEqual(termOther.calls, []);
    assert.deepEqual(termCodex.calls, [{ method: "dispose" }]);
    assert.equal(fs.existsSync(cmdFile), false);
  });

  it("multi-window safety: non-owning window leaves command untouched and owning window claims it", async (t) => {
    const dir = makeTempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const nonOwningTerm = createMockTerminal(4001);
    const owningTerm = createMockTerminal(4002);

    const winNonOwning = ext.createController({
      vscode: createMockVscode({ terminals: [nonOwningTerm], workspaceFolders: ["/proj/other"] }),
      commandsDir: dir,
    });
    const winOwning = ext.createController({
      vscode: createMockVscode({ terminals: [owningTerm], workspaceFolders: ["/proj/main"] }),
      commandsDir: dir,
    });

    const cmdFile = writeCmd(dir, "003-focus.json", {
      action: "focus",
      agent: "claude",
      agent_pid: 4500,
      ancestor_pids: [4500, 4200, 4002],
      cwd: "/proj/main",
      panel: false,
    });

    // Non-owning window scans first -> must leave file untouched
    await winNonOwning.runCommands();
    assert.deepEqual(nonOwningTerm.calls, []);
    assert.equal(fs.existsSync(cmdFile), true);

    // Owning window scans next -> claims and focuses
    await winOwning.runCommands();
    assert.deepEqual(owningTerm.calls, [{ method: "show", preserveFocus: false }]);
    assert.equal(fs.existsSync(cmdFile), false);
  });

  it("multi-window race safety: concurrent claims execute at most once", async (t) => {
    const dir = makeTempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const termA = createMockTerminal(5001);
    const termB = createMockTerminal(5001); // Same PID to force simultaneous claim race

    const winA = ext.createController({
      vscode: createMockVscode({ terminals: [termA] }),
      commandsDir: dir,
    });
    const winB = ext.createController({
      vscode: createMockVscode({ terminals: [termB] }),
      commandsDir: dir,
    });

    const cmdFile = writeCmd(dir, "004-race.json", {
      action: "focus",
      agent: "agy",
      ancestor_pids: [5500, 5001],
    });

    await Promise.all([winA.runCommands(), winB.runCommands()]);

    const totalShowCalls = termA.calls.length + termB.calls.length;
    assert.equal(totalShowCalls, 1);
    assert.equal(fs.existsSync(cmdFile), false);
  });

  it("handles Claude chat-panel focus & close only when ownsFolder(cwd) is true", async (t) => {
    const dir = makeTempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const sessionId = "12345678-1234-4123-8123-123456789abc";
    const claudeTab = { input: new MockTabInputWebview("mainThreadWebview-claudeVSCodePanel") };
    const otherTab = { input: new MockTabInputWebview("mainThreadWebview-markdownPreview") };

    // 1. Non-owning window leaves panel focus untouched
    const nonOwnerApi = createMockVscode({
      workspaceFolders: ["/workspace/unrelated"],
      activeTab: claudeTab,
    });
    const nonOwner = ext.createController({
      vscode: nonOwnerApi,
      commandsDir: dir,
      closePanelDelayMs: 0,
    });

    const focusFile = writeCmd(dir, "005-panel-focus.json", {
      action: "focus",
      agent: "claude",
      session_id: sessionId,
      cwd: "/workspace/my-repo/src",
      panel: true,
    });

    await nonOwner.runCommands();
    assert.equal(nonOwnerApi.executedCommands.length, 0);
    assert.equal(fs.existsSync(focusFile), true);

    // 2. Owning window claims & opens Claude chat panel on focus
    const ownerApi = createMockVscode({
      workspaceFolders: ["/workspace/my-repo"],
      activeTab: claudeTab,
    });
    const owner = ext.createController({
      vscode: ownerApi,
      commandsDir: dir,
      closePanelDelayMs: 0,
    });

    await owner.runCommands();
    assert.deepEqual(ownerApi.executedCommands, [
      { command: "claude-vscode.primaryEditor.open", args: [sessionId] },
    ]);
    assert.equal(ownerApi.closedTabs.length, 0);
    assert.equal(fs.existsSync(focusFile), false);

    // 3. Owning window closes Claude chat tab on action=close
    const closeFile = writeCmd(dir, "006-panel-close.json", {
      action: "close",
      agent: "claude",
      session_id: sessionId,
      cwd: "/workspace/my-repo",
      panel: true,
    });
    await owner.runCommands();
    assert.equal(ownerApi.closedTabs.length, 1);
    assert.equal(ownerApi.closedTabs[0], claudeTab);
    assert.equal(fs.existsSync(closeFile), false);

    // 4. Never closes a non-Claude webview tab
    const safeApi = createMockVscode({
      workspaceFolders: ["/workspace/my-repo"],
      activeTab: otherTab,
    });
    const safeOwner = ext.createController({
      vscode: safeApi,
      commandsDir: dir,
      closePanelDelayMs: 0,
    });
    writeCmd(dir, "007-panel-close-nonclaude.json", {
      action: "close",
      agent: "claude",
      session_id: sessionId,
      cwd: "/workspace/my-repo",
      panel: true,
    });
    await safeOwner.runCommands();
    assert.equal(safeApi.executedCommands.length, 1);
    assert.equal(safeApi.closedTabs.length, 0);
  });
});

describe("vscode-ext/build-vsix.sh", () => {
  it("builds a valid VSIX archive with version 0.3.0 and updated extension.js", () => {
    const buildScript = path.join(VSCODE_EXT_DIR, "build-vsix.sh");
    const vsixPath = path.join(VSCODE_EXT_DIR, "agent-huddle.vsix");

    const output = execFileSync(buildScript, [], { encoding: "utf8" });
    assert.match(output, /Built VSIX:/);
    assert.equal(fs.existsSync(vsixPath), true);

    const listing = execFileSync("unzip", ["-l", vsixPath], { encoding: "utf8" });
    assert.match(listing, /\[Content_Types\]\.xml/);
    assert.match(listing, /extension\.vsixmanifest/);
    assert.match(listing, /extension\/package\.json/);
    assert.match(listing, /extension\/extension\.js/);
    assert.match(listing, /extension\/README\.md/);

    const contentTypes = execFileSync("unzip", ["-p", vsixPath, "\\[Content_Types\\].xml"], {
      encoding: "utf8",
    });
    assert.match(contentTypes, /application\/javascript/);
    assert.match(contentTypes, /application\/json/);

    const manifest = execFileSync("unzip", ["-p", vsixPath, "extension.vsixmanifest"], {
      encoding: "utf8",
    });
    assert.match(manifest, /Version="0\.3\.0"/);
    assert.match(manifest, /Path="extension\/package\.json"/);
    assert.match(manifest, /Path="extension\/README\.md"/);

    const pkg = JSON.parse(
      execFileSync("unzip", ["-p", vsixPath, "extension/package.json"], { encoding: "utf8" })
    );
    assert.equal(pkg.version, "0.3.0");
    assert.match(pkg.description, /Claude Code/);
    assert.match(pkg.description, /Codex/);
    assert.match(pkg.description, /Antigravity/);

    const bundledJs = execFileSync("unzip", ["-p", vsixPath, "extension/extension.js"], {
      encoding: "utf8",
    });
    assert.match(bundledJs, /function matchesTerminalPid/);
    assert.match(bundledJs, /os\.userInfo\(\)\.homedir/);
  });
});

describe("linux-wm/focus-window.mjs", () => {
  it("detectSessionType classifies Wayland, X11, and headless environments accurately", () => {
    assert.equal(detectSessionType({ XDG_SESSION_TYPE: "wayland", DISPLAY: ":0" }), "wayland");
    assert.equal(detectSessionType({ WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" }), "wayland");
    assert.equal(detectSessionType({ XDG_SESSION_TYPE: "x11", DISPLAY: ":0" }), "x11");
    assert.equal(detectSessionType({ DISPLAY: ":1" }), "x11");
    assert.equal(detectSessionType({}), "headless");
  });

  it("buildFocusPlan creates terminal IPC steps for tmux, Kitty, and WezTerm", () => {
    const plan = buildFocusPlan(
      {
        tmux_pane: "%3",
        kitty_window_id: "42",
        wezterm_pane: "7",
      },
      { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-0" }
    );

    assert.equal(plan.sessionType, "wayland");
    assert.equal(plan.isWayland, true);
    assert.equal(plan.windowSteps.length, 0);

    assert.deepEqual(
      plan.terminalSteps.map((s) => [s.cmd, s.args]),
      [
        ["tmux", ["select-window", "-t", "%3"]],
        ["tmux", ["select-pane", "-t", "%3"]],
        ["tmux", ["switch-client", "-t", "%3"]],
        ["kitty", ["@", "focus-window", "--match", "id:42"]],
        ["wezterm", ["cli", "activate-pane", "--pane-id", "7"]],
      ]
    );
  });

  it("buildFocusPlan rejects unsafe leading-dash terminal identifiers", () => {
    const plan = buildFocusPlan(
      {
        tmux_pane: "-evil",
        kitty_window_id: "--bad",
        wezterm_pane: "-9",
      },
      { XDG_SESSION_TYPE: "wayland" }
    );
    assert.equal(plan.terminalSteps.length, 0);
  });

  it("buildFocusPlan builds X11 xdotool + wmctrl plans for VS Code and standalone terminals", () => {
    const vsPlan = buildFocusPlan(
      {
        in_vscode: true,
        terminal_app: "vscode",
        project: "agent-huddle",
        agent_pid: 9001,
        ancestor_pids: [9001, 9000],
      },
      { XDG_SESSION_TYPE: "x11", DISPLAY: ":0" }
    );

    assert.equal(vsPlan.isX11, true);
    assert.deepEqual(vsPlan.windowSteps[0], {
      kind: "xdotool",
      strategy: "class+title",
      cmd: "xdotool",
      args: ["search", "--onlyvisible", "--class", "code", "--name", "agent-huddle", "windowactivate"],
    });
    assert.ok(vsPlan.windowSteps.some((s) => s.cmd === "wmctrl" && s.args[0] === "-a"));
    assert.ok(vsPlan.windowSteps.some((s) => s.cmd === "xdotool" && s.args.includes("9001")));
    assert.ok(vsPlan.windowSteps.some((s) => s.cmd === "wmctrl" && s.args[0] === "-xa" && s.args[1] === "code"));

    const ptyxisPlan = buildFocusPlan(
      {
        in_vscode: false,
        terminal_app: "ptyxis",
        cwd: "/home/hugo/work/my-app",
        agent_pid: 8100,
        ancestor_pids: [8100, 8050],
      },
      { DISPLAY: ":0" }
    );

    assert.equal(ptyxisPlan.isX11, true);
    assert.deepEqual(ptyxisPlan.windowSteps[0], {
      kind: "xdotool",
      strategy: "pid",
      cmd: "xdotool",
      args: ["search", "--onlyvisible", "--pid", "8100", "windowactivate"],
    });
    assert.ok(ptyxisPlan.windowSteps.some((s) => s.cmd === "xdotool" && s.args.includes("ptyxis")));
    assert.ok(ptyxisPlan.windowSteps.some((s) => s.cmd === "wmctrl" && s.args[1] === "ptyxis"));
  });

  it("focusWindow runs only terminal IPC on Wayland and short-circuits on first X11 window match", async () => {
    const waylandCalls = [];
    const waylandRes = await focusWindow(
      {
        in_vscode: false,
        terminal_app: "ptyxis",
        tmux_pane: "%1",
        ancestor_pids: [1234],
      },
      null,
      {
        env: { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-0" },
        runner: async (cmd, args) => {
          waylandCalls.push([cmd, args]);
          return { ok: true };
        },
      }
    );

    assert.equal(waylandRes.ok, true);
    assert.equal(waylandRes.sessionType, "wayland");
    assert.equal(waylandRes.windowActivated, false);
    assert.deepEqual(waylandCalls, [
      ["tmux", ["select-window", "-t", "%1"]],
      ["tmux", ["select-pane", "-t", "%1"]],
      ["tmux", ["switch-client", "-t", "%1"]],
    ]);

    const x11Calls = [];
    const x11Res = await focusWindow(
      {
        in_vscode: false,
        terminal_app: "ptyxis",
        project: "agent-huddle",
        ancestor_pids: [7777, 7700],
      },
      null,
      {
        env: { XDG_SESSION_TYPE: "x11", DISPLAY: ":0" },
        runner: async (cmd, args) => {
          x11Calls.push([cmd, args]);
          // First PID fails, second PID succeeds -> should stop immediately
          if (args.includes("7700")) {
            return { ok: true };
          }
          return { ok: false, error: "no match" };
        },
      }
    );

    assert.equal(x11Res.ok, true);
    assert.equal(x11Res.windowActivated, true);
    assert.equal(x11Calls.length, 2);
    assert.deepEqual(x11Calls[1], [
      "xdotool",
      ["search", "--onlyvisible", "--pid", "7700", "windowactivate"],
    ]);
  });

  it("buildFocusPlan schedules Ptyxis/GNOME Terminal tab focusing when valid tty_path is present", () => {
    const plan = buildFocusPlan(
      {
        in_vscode: false,
        terminal_app: "ptyxis",
        tty_path: "/dev/pts/3",
        project: "hugo",
      },
      { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-0" }
    );
    assert.equal(plan.terminalSteps.length, 1);
    assert.equal(plan.terminalSteps[0].kind, "ptyxis-tab");
    assert.equal(plan.terminalSteps[0].cmd, "python3");
    assert.ok(plan.terminalSteps[0].args[0].endsWith("focus-ptyxis-tab.py"));
    assert.deepEqual(plan.terminalSteps[0].args.slice(1), ["--tty", "/dev/pts/3", "--app", "ptyxis"]);

    // Reject invalid tty_path or VS Code sessions
    const rejected = buildFocusPlan(
      { in_vscode: false, terminal_app: "ptyxis", tty_path: "/etc/passwd" },
      { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-0" }
    );
    assert.equal(rejected.terminalSteps.length, 0);

    const vscodePlan = buildFocusPlan(
      { in_vscode: true, terminal_app: "vscode", tty_path: "/dev/pts/3" },
      { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-0" }
    );
    assert.equal(vscodePlan.terminalSteps.length, 0);
  });

  it("focusWindow never throws even if runner throws", async () => {
    const res = await focusWindow(
      { tmux_pane: "%2", terminal_app: "kitty", kitty_window_id: "5" },
      null,
      {
        env: { XDG_SESSION_TYPE: "x11", DISPLAY: ":0" },
        runner: async () => {
          throw new Error("spawn ENOENT");
        },
      }
    );
    assert.equal(res.ok, true);
    assert.equal(res.windowActivated, false);
    assert.ok(res.terminalResults.every((r) => r.ok === false));
  });
});
