import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createDaemonServer } from "../daemon/server.mjs";
import {
  decodePtyPath,
  detectTerminalEnv,
  getStateDir,
  inspectProcessTree,
  normalizeEvent,
  parseCliArgs,
  parseProcStat,
  parseProcStatTtyPath,
} from "../hooks/hook.mjs";
import {
  AGY_FLAT_EVENTS,
  AGY_GROUPED_EVENTS,
  CLAUDE_EVENTS,
  CODEX_EVENTS,
  discoverAgyHookFiles,
  manageHooks,
  updateAgyHooks,
  updateClaudeSettings,
  updateCodexHooks,
} from "../hooks/manage-hooks.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOOK_SCRIPT = path.resolve(__dirname, "../hooks/hook.mjs");
const MANAGE_SCRIPT = path.resolve(__dirname, "../hooks/manage-hooks.mjs");

function makeTempDir(prefix = "agent-huddle-hooks-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmDirSafe(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function runScript(scriptPath, args = [], { stdin = "", env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      resolve({ code, signal, stdout, stderr });
    });
    child.stdin.end(stdin);
  });
}

function httpGetJson({ port, reqPath, token }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode, json: JSON.parse(text) });
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

test("hook helpers: CLI args and stateDir ignore overridden $HOME", () => {
  assert.deepEqual(parseCliArgs(["--agent", "claude", "--event", "Stop"]), {
    agent: "claude",
    eventOverride: "Stop",
  });
  assert.deepEqual(parseCliArgs(["--agent=codex", "--event=SessionStart"]), {
    agent: "codex",
    eventOverride: "SessionStart",
  });
  assert.deepEqual(parseCliArgs(["--agent", "antigravity-cli"]), {
    agent: "agy",
    eventOverride: null,
  });
  assert.deepEqual(parseCliArgs([]), { agent: null, eventOverride: null });

  assert.equal(
    getStateDir({ AGENT_HUDDLE_HOME: "/tmp/huddle-override", HOME: "/tmp/ignored" }),
    "/tmp/huddle-override"
  );
  assert.equal(
    getStateDir({ HOME: "/tmp/agy-profile-fake-home" }),
    path.join(os.userInfo().homedir, ".agent-huddle")
  );
});

test("normalizeEvent: Claude Code, Codex CLI (incl. Interrupt), and Antigravity (agy)", () => {
  const procInfo = {
    agent_pid: 4242,
    agent_ppid: 4200,
    ancestor_pids: [4242, 4200, 1000],
    in_vscode: true,
    panel: false,
    terminal_app: "vscode",
    tmux_pane: "",
    kitty_window_id: "",
    wezterm_pane: "",
  };

  // Claude Code snake_case payload
  const claudeEv = normalizeEvent(
    {
      hook_event_name: "PreToolUse",
      session_id: "claude-s1",
      cwd: "/repo/app",
      transcript_path: "/tmp/claude.jsonl",
      tool_name: "Edit",
      tool_input: { file_path: "/repo/app/index.js" },
    },
    { agent: "claude", procInfo }
  );
  assert.deepEqual(claudeEv, {
    agent: "claude",
    session_id: "claude-s1",
    event: "PreToolUse",
    cwd: "/repo/app",
    transcript_path: "/tmp/claude.jsonl",
    tool_name: "Edit",
    tool_input: { file_path: "/repo/app/index.js" },
    agent_pid: 4242,
    agent_ppid: 4200,
    ancestor_pids: [4242, 4200, 1000],
    in_vscode: true,
    panel: false,
    terminal_app: "vscode",
    tmux_pane: "",
    kitty_window_id: "",
    wezterm_pane: "",
    tty_path: "",
  });

  // Codex Interrupt -> Stop, thread_id fallback
  const codexInterrupt = normalizeEvent(
    {
      hook_event_name: "Interrupt",
      thread_id: "codex-thread-9",
      cwd: "/repo/codex-proj",
      transcript_path: "/tmp/codex.jsonl",
    },
    { agent: "codex", procInfo }
  );
  assert.equal(codexInterrupt.agent, "codex");
  assert.equal(codexInterrupt.session_id, "codex-thread-9");
  assert.equal(codexInterrupt.event, "Stop");

  // Codex user_prompt / message fallbacks + turn_id fallback
  const codexPrompt = normalizeEvent(
    {
      hook_event_name: "UserPromptSubmit",
      turn_id: "turn-55",
      user_prompt: "Refactor auth middleware",
      cwd: "/repo/codex-proj",
    },
    { agent: "codex", procInfo }
  );
  assert.equal(codexPrompt.session_id, "turn-55");
  assert.equal(codexPrompt.prompt, "Refactor auth middleware");
  assert.equal(codexPrompt.event, "UserPromptSubmit");

  // Agy SessionStart (camelCase protojson, auto-detected even without --agent)
  const agyStart = normalizeEvent(
    {
      hookEventName: "SessionStart",
      conversationId: "conv-123",
      workspacePaths: ["/home/hugo/proj-agy", "/home/hugo/secondary"],
      transcriptPath: "/tmp/agy/transcript.jsonl",
    },
    { procInfo }
  );
  assert.equal(agyStart.agent, "agy");
  assert.equal(agyStart.session_id, "conv-123");
  assert.equal(agyStart.event, "SessionStart");
  assert.equal(agyStart.cwd, "/home/hugo/proj-agy");
  assert.equal(agyStart.transcript_path, "/tmp/agy/transcript.jsonl");

  // Agy PreInvocation invocationNum: 0 -> UserPromptSubmit
  const agyPre0 = normalizeEvent(
    {
      hookEventName: "PreInvocation",
      conversationId: "conv-123",
      invocationNum: 0,
      lastUserInput: "Fix daemon reconnect bug",
      workspacePaths: ["/home/hugo/proj-agy"],
    },
    { agent: "agy", procInfo }
  );
  assert.equal(agyPre0.event, "UserPromptSubmit");
  assert.equal(agyPre0.prompt, "Fix daemon reconnect bug");

  // Agy PreInvocation with undefined invocationNum -> UserPromptSubmit
  const agyPreUndef = normalizeEvent(
    {
      hookEventName: "PreInvocation",
      conversationId: "conv-123",
      lastUserInput: "Initial turn",
    },
    { agent: "agy", procInfo }
  );
  assert.equal(agyPreUndef.event, "UserPromptSubmit");
  assert.equal(agyPreUndef.prompt, "Initial turn");

  // Agy PreInvocation invocationNum: 2 -> null (skip mid-turn heartbeat)
  const agyPre2 = normalizeEvent(
    {
      hookEventName: "PreInvocation",
      conversationId: "conv-123",
      invocationNum: 2,
      lastUserInput: "Fix daemon reconnect bug",
    },
    { agent: "agy", procInfo }
  );
  assert.equal(agyPre2, null);

  // Agy PreToolUse with toolCall.name & toolCall.args
  const agyPreTool = normalizeEvent(
    {
      hookEventName: "PreToolUse",
      conversationId: "conv-123",
      toolCall: {
        name: "edit_file",
        args: { Path: "/home/hugo/proj-agy/main.mjs" },
      },
    },
    { agent: "agy", procInfo }
  );
  assert.equal(agyPreTool.event, "PreToolUse");
  assert.equal(agyPreTool.tool_name, "edit_file");
  assert.deepEqual(agyPreTool.tool_input, { Path: "/home/hugo/proj-agy/main.mjs" });

  // Agy PostToolUse without error -> PostToolUse
  const agyPostOk = normalizeEvent(
    {
      hookEventName: "PostToolUse",
      conversationId: "conv-123",
      toolCall: { name: "run_command", args: { CommandLine: "npm test" } },
      error: "",
    },
    { agent: "agy", procInfo }
  );
  assert.equal(agyPostOk.event, "PostToolUse");
  assert.equal(agyPostOk.tool_name, "run_command");

  // Agy PostToolUse with non-empty error -> PostToolUseFailure
  const agyPostErr = normalizeEvent(
    {
      hookEventName: "PostToolUse",
      conversationId: "conv-123",
      toolCall: { name: "run_command", args: { CommandLine: "npm test" } },
      error: "Command exited with code 1",
    },
    { agent: "agy", procInfo }
  );
  assert.equal(agyPostErr.event, "PostToolUseFailure");
  assert.equal(agyPostErr.tool_name, "run_command");

  // Agy Stop + eventOverride
  const agyStop = normalizeEvent(
    {
      hookEventName: "Stop",
      conversationId: "conv-123",
    },
    { agent: "agy", procInfo }
  );
  assert.equal(agyStop.event, "Stop");

  const overridden = normalizeEvent(
    { session_id: "s-ov", hook_event_name: "PreToolUse" },
    { agent: "claude", eventOverride: "SessionEnd", procInfo }
  );
  assert.equal(overridden.event, "SessionEnd");
});

test("process tree inspection: live /proc walk, tricky comm parsing, and mocked terminals", () => {
  // Parse /proc/<pid>/stat with spaces and nested parens in comm
  const parsed = parseProcStat("9876 (Web Content (1)) S 4321 9876 9876 0 -1 4194304");
  assert.deepEqual(parsed, {
    pid: 9876,
    comm: "Web Content (1)",
    state: "S",
    ppid: 4321,
  });

  // Decode Unix98 PTY tty_nr (major 136 = 34816 -> /dev/pts/0, 34819 -> /dev/pts/3)
  assert.equal(decodePtyPath(34816), "/dev/pts/0");
  assert.equal(decodePtyPath(34819), "/dev/pts/3");
  assert.equal(decodePtyPath(0), "");
  assert.equal(parseProcStatTtyPath("87223 (agy) S 87118 87223 87118 34816 -1 4194304"), "/dev/pts/0");

  // Live /proc walk from current process.pid
  const live = inspectProcessTree(process.pid);
  assert.ok(Array.isArray(live.ancestor_pids));
  assert.ok(live.ancestor_pids.length >= 1);
  assert.equal(live.ancestor_pids[0], process.pid);
  assert.ok(live.ancestor_pids.every((p) => Number.isInteger(p) && p > 1));

  // Helper to build a fake procfs reader
  function makeMockReader(table) {
    return (filePath) => {
      const m = filePath.match(/^\/proc\/(\d+)\/(stat|cmdline)$/);
      if (!m) throw new Error("ENOENT");
      const entry = table[Number(m[1])];
      if (!entry) throw new Error("ENOENT");
      if (m[2] === "stat") {
        return `${m[1]} (${entry.comm}) S ${entry.ppid} 0 0 0 0`;
      }
      return (entry.args || []).join("\0") + "\0";
    };
  }

  // Case 1: Claude panel inside VS Code
  const vscodeTable = {
    500: { comm: "claude", ppid: 400, args: ["/home/hugo/.local/share/claude/versions/2.1.5", "--output-format", "stream-json"] },
    400: { comm: "code", ppid: 1, args: ["/usr/share/code/code"] },
  };
  const vsInfo = inspectProcessTree(500, {
    readFile: makeMockReader(vscodeTable),
    env: {},
  });
  assert.equal(vsInfo.detected_agent, "claude");
  assert.equal(vsInfo.agent_pid, 500);
  assert.equal(vsInfo.agent_ppid, 400);
  assert.deepEqual(vsInfo.ancestor_pids, [500, 400]);
  assert.equal(vsInfo.panel, true);
  assert.equal(vsInfo.in_vscode, true);
  assert.equal(vsInfo.terminal_app, "vscode");

  // Case 2: Claude CLI inside Ptyxis
  const ptyxisTable = {
    600: { comm: "claude", ppid: 550, args: ["/usr/local/bin/claude"] },
    550: { comm: "bash", ppid: 510, args: ["-bash"] },
    510: { comm: "ptyxis-agent", ppid: 500, args: ["/usr/libexec/ptyxis-agent"] },
    500: { comm: "ptyxis", ppid: 1, args: ["/usr/bin/ptyxis"] },
  };
  const ptyxisInfo = inspectProcessTree(600, {
    readFile: makeMockReader(ptyxisTable),
    env: { PTYXIS_PROFILE: "default" },
  });
  assert.equal(ptyxisInfo.detected_agent, "claude");
  assert.equal(ptyxisInfo.panel, false);
  assert.equal(ptyxisInfo.in_vscode, false);
  assert.equal(ptyxisInfo.terminal_app, "ptyxis");

  // Case 3: Codex inside Kitty + tmux
  const kittyTable = {
    700: { comm: "node", ppid: 690, args: ["/usr/bin/node", "/home/hugo/.npm/bin/codex", "--yolo"] },
    690: { comm: "tmux: server", ppid: 680, args: ["tmux"] },
    680: { comm: "kitty", ppid: 1, args: ["/usr/bin/kitty"] },
  };
  const kittyInfo = inspectProcessTree(700, {
    readFile: makeMockReader(kittyTable),
    env: { KITTY_WINDOW_ID: "14", TMUX_PANE: "%4" },
  });
  assert.equal(kittyInfo.detected_agent, "codex");
  assert.equal(kittyInfo.agent_pid, 700);
  assert.equal(kittyInfo.agent_ppid, 690);
  assert.equal(kittyInfo.in_vscode, false);
  assert.equal(kittyInfo.terminal_app, "kitty");
  assert.equal(kittyInfo.kitty_window_id, "14");
  assert.equal(kittyInfo.tmux_pane, "%4");

  // Case 4: Agy inside WezTerm
  const wezTable = {
    800: { comm: "agy", ppid: 790, args: ["/home/hugo/.local/bin/agy"] },
    790: { comm: "zsh", ppid: 780, args: ["zsh"] },
    780: { comm: "wezterm-gui", ppid: 1, args: ["/usr/bin/wezterm-gui"] },
  };
  const wezInfo = inspectProcessTree(800, {
    readFile: makeMockReader(wezTable),
    env: { WEZTERM_PANE: "9" },
  });
  assert.equal(wezInfo.detected_agent, "agy");
  assert.equal(wezInfo.agent_pid, 800);
  assert.equal(wezInfo.terminal_app, "wezterm");
  assert.equal(wezInfo.wezterm_pane, "9");

  // Case 5: detectTerminalEnv checks for VS Code env, gnome-terminal, alacritty, konsole, fallback
  assert.equal(detectTerminalEnv({ VSCODE_IPC_HOOK_CLI: "/run/user/1000/vscode.sock" }).terminal_app, "vscode");
  assert.equal(detectTerminalEnv({ VSCODE_PID: "1234" }).in_vscode, true);
  assert.equal(detectTerminalEnv({ TERM_PROGRAM: "vscode" }).in_vscode, true);
  assert.equal(detectTerminalEnv({ GNOME_TERMINAL_SCREEN: "/org/gnome/Terminal/screen/1" }).terminal_app, "gnome-terminal");
  assert.equal(detectTerminalEnv({ ALACRITTY_SOCKET: "/tmp/alacritty.sock" }).terminal_app, "alacritty");
  assert.equal(detectTerminalEnv({ KONSOLE_DBUS_SESSION: "/Sessions/1" }).terminal_app, "konsole");
  assert.equal(detectTerminalEnv({}, [{ comm: "gnome-terminal-server", args: [] }]).terminal_app, "gnome-terminal");
  assert.equal(detectTerminalEnv({}, [{ comm: "bash", args: ["bash"] }]).terminal_app, "terminal");
});

test("manage-hooks: preserves ai-memory, handles idempotent add/status/remove across Claude, Codex, Agy + profiles", async () => {
  const fakeHome = makeTempDir("agent-huddle-home-");
  try {
    // Realistic Claude settings.json with ai-memory + plugins + legacy hook.js entry
    const claudeDir = path.join(fakeHome, ".claude");
    const claudeFile = path.join(claudeDir, "settings.json");
    fs.mkdirSync(claudeDir, { recursive: true });
    const aiMemoryClaudeHook = {
      matcher: "",
      hooks: [
        {
          type: "command",
          command:
            "/home/hugo/.cargo/bin/ai-memory --data-dir /home/hugo/.local/share/ai-memory hook --event session-start --agent claude-code",
        },
      ],
    };
    const originalClaude = {
      enabledPlugins: { "vercel@claude-plugins-official": true },
      theme: "auto",
      hooks: {
        SessionStart: [structuredClone(aiMemoryClaudeHook)],
        PreCompact: [
          {
            matcher: "",
            hooks: [{ type: "command", command: "/home/hugo/.cargo/bin/ai-memory hook --event pre-compact" }],
          },
        ],
      },
    };
    fs.writeFileSync(claudeFile, JSON.stringify(originalClaude, null, 2) + "\n", { mode: 0o644 });
    fs.chmodSync(claudeFile, 0o644);

    // Realistic Codex hooks.json with ai-memory
    const codexDir = path.join(fakeHome, ".codex");
    const codexFile = path.join(codexDir, "hooks.json");
    fs.mkdirSync(codexDir, { recursive: true });
    const originalCodex = {
      hooks: {
        SessionStart: [
          {
            matcher: "",
            hooks: [{ type: "command", command: "/home/hugo/.cargo/bin/ai-memory hook --agent codex" }],
          },
        ],
        Interrupt: [
          {
            matcher: "",
            hooks: [{ type: "command", command: "/home/hugo/.cargo/bin/ai-memory hook --event stop --agent codex" }],
          },
        ],
      },
    };
    fs.writeFileSync(codexFile, JSON.stringify(originalCodex, null, 2) + "\n", { mode: 0o600 });

    // Realistic Agy primary hooks.json with ai-memory + two agy-profiles (gemini & cloud)
    const agyPrimaryDir = path.join(fakeHome, ".gemini", "config");
    const agyPrimaryFile = path.join(agyPrimaryDir, "hooks.json");
    fs.mkdirSync(agyPrimaryDir, { recursive: true });
    const originalAgy = {
      "ai-memory": {
        PreToolUse: [
          {
            matcher: "",
            hooks: [{ type: "command", command: "/home/hugo/.cargo/bin/ai-memory hook --event pre-tool-use --agent antigravity-cli" }],
          },
        ],
        PostToolUse: [
          {
            matcher: "",
            hooks: [{ type: "command", command: "/home/hugo/.cargo/bin/ai-memory hook --event post-tool-use --agent antigravity-cli" }],
          },
        ],
        SessionStart: [
          {
            type: "command",
            command: "/home/hugo/.cargo/bin/ai-memory hook --event session-start --agent antigravity-cli",
          },
        ],
        PreInvocation: [
          {
            type: "command",
            command: "/home/hugo/.cargo/bin/ai-memory hook --event pre-invocation --agent antigravity-cli",
          },
        ],
        Stop: [
          {
            type: "command",
            command: "/home/hugo/.cargo/bin/ai-memory hook --event stop --agent antigravity-cli",
          },
        ],
      },
    };
    fs.writeFileSync(agyPrimaryFile, JSON.stringify(originalAgy, null, 2) + "\n", { mode: 0o600 });

    const geminiProfileCfg = path.join(fakeHome, ".local", "share", "agy-profiles", "gemini", "home", ".gemini", "config");
    const cloudProfileCfg = path.join(fakeHome, ".local", "share", "agy-profiles", "cloud", "home", ".gemini", "config");
    fs.mkdirSync(geminiProfileCfg, { recursive: true });
    fs.mkdirSync(cloudProfileCfg, { recursive: true });

    // Verify discoverAgyHookFiles finds primary + both profile configs
    const discovered = discoverAgyHookFiles(fakeHome);
    assert.deepEqual(discovered, [
      agyPrimaryFile,
      path.join(cloudProfileCfg, "hooks.json"),
      path.join(geminiProfileCfg, "hooks.json"),
    ]);

    const hookPath = path.join(fakeHome, ".agent-huddle", "hook.mjs");

    // Dry run must NOT modify disk or create profile hooks.json
    const dryRes = manageHooks({
      mode: "add",
      target: "all",
      nodeBin: "/usr/bin/node",
      hookPath,
      dryRun: true,
      realHome: fakeHome,
    });
    assert.equal(dryRes.results.length, 5); // claude + codex + 3 agy files
    assert.deepEqual(JSON.parse(fs.readFileSync(claudeFile, "utf8")), originalClaude);
    assert.equal(fs.existsSync(path.join(geminiProfileCfg, "hooks.json")), false);
    assert.equal(fs.existsSync(`${claudeFile}.agent-huddle-backup`), false);

    // Real add
    const add1 = manageHooks({
      mode: "add",
      target: "all",
      nodeBin: "/usr/bin/node",
      hookPath,
      realHome: fakeHome,
    });
    assert.equal(add1.results.length, 5);

    // Backups created for pre-existing files, NOT for newly created profile hooks.json
    assert.equal(fs.existsSync(`${claudeFile}.agent-huddle-backup`), true);
    assert.equal(fs.existsSync(`${codexFile}.agent-huddle-backup`), true);
    assert.equal(fs.existsSync(`${agyPrimaryFile}.agent-huddle-backup`), true);
    assert.equal(fs.existsSync(path.join(geminiProfileCfg, "hooks.json.agent-huddle-backup")), false);

    // Permissions preserved (0644 on Claude, 0600 on new profile hooks.json)
    assert.equal(fs.statSync(claudeFile).mode & 0o777, 0o644);
    assert.equal(fs.statSync(path.join(geminiProfileCfg, "hooks.json")).mode & 0o777, 0o600);

    // Verify Claude settings structure + untouched ai-memory & plugins + NO PermissionRequest
    const claudeAfter = JSON.parse(fs.readFileSync(claudeFile, "utf8"));
    assert.deepEqual(claudeAfter.enabledPlugins, originalClaude.enabledPlugins);
    assert.equal(claudeAfter.theme, "auto");
    assert.deepEqual(claudeAfter.hooks.PreCompact, originalClaude.hooks.PreCompact);
    assert.deepEqual(claudeAfter.hooks.SessionStart[0], aiMemoryClaudeHook);
    assert.equal(claudeAfter.hooks.PermissionRequest, undefined);
    for (const ev of CLAUDE_EVENTS) {
      assert.ok(Array.isArray(claudeAfter.hooks[ev]), `missing Claude event ${ev}`);
      const ours = claudeAfter.hooks[ev].filter((g) =>
        g.hooks.some((h) => h.command.includes(".agent-huddle/hook"))
      );
      assert.equal(ours.length, 1);
      assert.equal(ours[0].matcher, "");
      assert.equal(ours[0].hooks[0].command, `/usr/bin/node ${hookPath} --agent claude`);
      assert.equal(ours[0].hooks[0].timeout, 5);
    }

    // Verify Codex hooks structure + untouched ai-memory
    const codexAfter = JSON.parse(fs.readFileSync(codexFile, "utf8"));
    assert.deepEqual(codexAfter.hooks.SessionStart[0], originalCodex.hooks.SessionStart[0]);
    assert.deepEqual(codexAfter.hooks.Interrupt[0], originalCodex.hooks.Interrupt[0]);
    for (const ev of CODEX_EVENTS) {
      assert.ok(Array.isArray(codexAfter.hooks[ev]), `missing Codex event ${ev}`);
      const ours = codexAfter.hooks[ev].filter((g) =>
        g.hooks.some((h) => h.command.includes(".agent-huddle/hook"))
      );
      assert.equal(ours.length, 1);
      assert.equal(ours[0].hooks[0].command, `/usr/bin/node ${hookPath} --agent codex`);
    }

    // Verify Agy primary + profile schemas (grouped PreToolUse/PostToolUse, flat SessionStart/PreInvocation/Stop)
    for (const agyFile of discovered) {
      const parsed = JSON.parse(fs.readFileSync(agyFile, "utf8"));
      if (agyFile === agyPrimaryFile) {
        // ai-memory must remain byte-for-byte / deeply identical
        assert.deepEqual(parsed["ai-memory"], originalAgy["ai-memory"]);
      }
      const ah = parsed["agent-huddle"];
      assert.ok(ah, `missing agent-huddle key in ${agyFile}`);
      for (const ev of AGY_GROUPED_EVENTS) {
        assert.deepEqual(ah[ev], [
          {
            matcher: "",
            hooks: [
              {
                type: "command",
                command: `/usr/bin/node ${hookPath} --agent agy`,
                timeout: 5,
              },
            ],
          },
        ]);
      }
      for (const ev of AGY_FLAT_EVENTS) {
        assert.deepEqual(ah[ev], [
          {
            type: "command",
            command: `/usr/bin/node ${hookPath} --agent agy`,
            timeout: 5,
          },
        ]);
      }
    }

    // Idempotent second add must produce zero duplicates and NOT overwrite backup
    const backupBefore = fs.readFileSync(`${claudeFile}.agent-huddle-backup`, "utf8");
    const add2 = manageHooks({
      mode: "add",
      target: "all",
      nodeBin: "/usr/bin/node",
      hookPath,
      realHome: fakeHome,
    });
    assert.equal(add2.results.every((r) => r.backedUp === false), true);
    assert.equal(fs.readFileSync(`${claudeFile}.agent-huddle-backup`, "utf8"), backupBefore);
    const claudeAfter2 = JSON.parse(fs.readFileSync(claudeFile, "utf8"));
    assert.deepEqual(claudeAfter2, claudeAfter);

    // Status via CLI reports installed across all 5 files
    const cliStatus = await runScript(MANAGE_SCRIPT, ["status", "--real-home", fakeHome]);
    assert.equal(cliStatus.code, 0);
    assert.match(cliStatus.stdout, /claude: installed \(10 events\)/);
    assert.match(cliStatus.stdout, /codex: installed \(10 events\)/);
    assert.match(cliStatus.stdout, /agy: installed \(5 events\)/);

    // Pure updater test: legacy .agent-huddle/hook.js + PermissionRequest cleaned up on add & remove
    const legacyClaude = {
      hooks: {
        PermissionRequest: [
          {
            matcher: "",
            hooks: [{ type: "command", command: '"/usr/bin/node" "$HOME/.agent-huddle/hook.js"', timeout: 600 }],
          },
        ],
        SessionStart: [
          structuredClone(aiMemoryClaudeHook),
          {
            matcher: "",
            hooks: [{ type: "command", command: '"/usr/bin/node" "$HOME/.agent-huddle/hook.js"', timeout: 5 }],
          },
        ],
      },
    };
    const upgraded = updateClaudeSettings(legacyClaude, "add", {
      command: `/usr/bin/node ${hookPath} --agent claude`,
    });
    assert.equal(upgraded.removed, 2);
    assert.equal(upgraded.next.hooks.PermissionRequest, undefined);
    assert.deepEqual(upgraded.next.hooks.SessionStart[0], aiMemoryClaudeHook);

    // Pure Codex & Agy updater checks
    const codexRemoved = updateCodexHooks(codexAfter, "remove");
    assert.deepEqual(codexRemoved.next, originalCodex);
    const agyRemoved = updateAgyHooks(JSON.parse(fs.readFileSync(agyPrimaryFile, "utf8")), "remove");
    assert.deepEqual(agyRemoved.next, originalAgy);

    // Full remove on disk restores original files cleanly
    manageHooks({ mode: "remove", target: "all", realHome: fakeHome });
    assert.deepEqual(JSON.parse(fs.readFileSync(claudeFile, "utf8")), originalClaude);
    assert.deepEqual(JSON.parse(fs.readFileSync(codexFile, "utf8")), originalCodex);
    assert.deepEqual(JSON.parse(fs.readFileSync(agyPrimaryFile, "utf8")), originalAgy);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(geminiProfileCfg, "hooks.json"), "utf8")), {});
    assert.equal(fs.existsSync(`${claudeFile}.agent-huddle-backup`), false);
  } finally {
    rmDirSafe(fakeHome);
  }
});

test("E2E: hook.mjs streams Claude, Codex, and Agy events to live daemon, honors agy {} stdout & offline exit 0", async () => {
  const stateDir = makeTempDir("agent-huddle-e2e-");
  const daemon = createDaemonServer({
    stateDir,
    port: 0,
    tidyIntervalMs: 0,
    pollIntervalMs: 0,
    heartbeatIntervalMs: 0,
  });

  try {
    const info = await daemon.start();
    // Enable debug logging to verify events.log is written safely with 0600 and without tool_input
    fs.writeFileSync(path.join(stateDir, "log-events"), "");

    const baseEnv = {
      AGENT_HUDDLE_HOME: stateDir,
      HOME: "/tmp/overridden-agy-profile-home",
      TERM_PROGRAM: "vscode",
    };

    // 1. Claude Code flow
    const c1 = await runScript(HOOK_SCRIPT, ["--agent", "claude"], {
      env: baseEnv,
      stdin: JSON.stringify({
        hook_event_name: "UserPromptSubmit",
        session_id: "e2e-claude-1",
        cwd: "/home/hugo/proj-claude",
        prompt: "Build hook client",
      }),
    });
    assert.equal(c1.code, 0);
    assert.equal(c1.stdout, "");
    assert.equal(c1.stderr, "");

    const c2 = await runScript(HOOK_SCRIPT, ["--agent", "claude"], {
      env: baseEnv,
      stdin: JSON.stringify({
        hook_event_name: "PreToolUse",
        session_id: "e2e-claude-1",
        cwd: "/home/hugo/proj-claude",
        tool_name: "Edit",
        tool_input: { file_path: "/home/hugo/proj-claude/hooks/hook.mjs", secret: "do-not-log" },
      }),
    });
    assert.equal(c2.code, 0);
    assert.equal(c2.stdout, "");

    // 2. Codex CLI flow including Interrupt -> Stop (idle)
    const x1 = await runScript(HOOK_SCRIPT, ["--agent", "codex"], {
      env: { AGENT_HUDDLE_HOME: stateDir, PTYXIS_PROFILE: "default", TERM_PROGRAM: "" },
      stdin: JSON.stringify({
        hook_event_name: "PreToolUse",
        session_id: "e2e-codex-1",
        cwd: "/home/hugo/proj-codex",
        tool_name: "exec_command",
        tool_input: { cmd: "npm test" },
      }),
    });
    assert.equal(x1.code, 0);
    assert.equal(x1.stdout, "");
    assert.equal(x1.stderr, "");

    const x2 = await runScript(HOOK_SCRIPT, ["--agent", "codex"], {
      env: { AGENT_HUDDLE_HOME: stateDir, PTYXIS_PROFILE: "default", TERM_PROGRAM: "" },
      stdin: JSON.stringify({
        hook_event_name: "Interrupt",
        session_id: "e2e-codex-1",
        cwd: "/home/hugo/proj-codex",
      }),
    });
    assert.equal(x2.code, 0);
    assert.equal(x2.stdout, "");

    // 3. Antigravity (agy) flow: SessionStart -> PreInvocation(0) -> PreInvocation(2 skipped) -> PreToolUse(ask_question)
    const a1 = await runScript(HOOK_SCRIPT, ["--agent", "agy"], {
      env: baseEnv,
      stdin: JSON.stringify({
        hookEventName: "SessionStart",
        conversationId: "e2e-agy-1",
        workspacePaths: ["/home/hugo/proj-agy"],
      }),
    });
    assert.equal(a1.code, 0);
    assert.equal(a1.stdout, "{}\n");
    assert.equal(a1.stderr, "");

    const a2 = await runScript(HOOK_SCRIPT, ["--agent", "agy"], {
      env: baseEnv,
      stdin: JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "e2e-agy-1",
        invocationNum: 0,
        lastUserInput: "Audit phase 2 hooks",
        workspacePaths: ["/home/hugo/proj-agy"],
      }),
    });
    assert.equal(a2.code, 0);
    assert.equal(a2.stdout, "{}\n");

    // Skipped mid-turn PreInvocation must STILL emit strictly "{}\n" for protojson
    const a3 = await runScript(HOOK_SCRIPT, ["--agent", "agy"], {
      env: baseEnv,
      stdin: JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "e2e-agy-1",
        invocationNum: 2,
        lastUserInput: "Audit phase 2 hooks",
      }),
    });
    assert.equal(a3.code, 0);
    assert.equal(a3.stdout, "{}\n");

    const a4 = await runScript(HOOK_SCRIPT, ["--agent", "agy"], {
      env: baseEnv,
      stdin: JSON.stringify({
        hookEventName: "PreToolUse",
        conversationId: "e2e-agy-1",
        toolCall: { name: "ask_question", args: { questions: [] } },
      }),
    });
    assert.equal(a4.code, 0);
    assert.equal(a4.stdout, '{"decision":"allow"}\n');

    // Verify all 3 sessions in daemon /state
    const stateRes = await httpGetJson({ port: info.port, reqPath: "/state", token: info.token });
    assert.equal(stateRes.status, 200);
    assert.equal(stateRes.json.counts.total, 3);
    assert.equal(stateRes.json.counts.needs_you, 1);
    assert.equal(stateRes.json.counts.working, 1);
    assert.equal(stateRes.json.counts.idle, 1);

    const byId = new Map(stateRes.json.agents.map((a) => [a.id, a]));
    assert.equal(byId.get("claude:e2e-claude-1").mood, "working");
    assert.equal(byId.get("claude:e2e-claude-1").detail, "editing hook.mjs");
    assert.equal(byId.get("claude:e2e-claude-1").name, "Build hook client");
    assert.equal(byId.get("claude:e2e-claude-1").host_label, "VS Code");

    assert.equal(byId.get("codex:e2e-codex-1").mood, "idle");
    assert.equal(byId.get("codex:e2e-codex-1").detail, "done · waiting for you");

    assert.equal(byId.get("agy:e2e-agy-1").mood, "needs_you");
    assert.equal(byId.get("agy:e2e-agy-1").name, "Audit phase 2 hooks");
    assert.equal(byId.get("agy:e2e-agy-1").project, "proj-agy");

    // Verify debug log exists with 0600 and does NOT contain secret tool_input
    const logPath = path.join(stateDir, "events.log");
    assert.equal(fs.statSync(logPath).mode & 0o777, 0o600);
    const logRaw = fs.readFileSync(logPath, "utf8");
    assert.equal(logRaw.includes("do-not-log"), false);
    assert.equal(logRaw.includes("e2e-claude-1"), true);

    // Stop daemon and verify hook.mjs exits 0 immediately when daemon is offline
    await daemon.stop();

    const t0 = Date.now();
    const offlineClaude = await runScript(HOOK_SCRIPT, ["--agent", "claude"], {
      env: baseEnv,
      stdin: JSON.stringify({
        hook_event_name: "Stop",
        session_id: "offline-1",
      }),
    });
    assert.equal(offlineClaude.code, 0);
    assert.equal(offlineClaude.stdout, "");
    assert.equal(offlineClaude.stderr, "");
    assert.ok(Date.now() - t0 < 2000, "offline hook took too long");

    const offlineAgy = await runScript(HOOK_SCRIPT, ["--agent", "agy"], {
      env: baseEnv,
      stdin: JSON.stringify({
        hookEventName: "Stop",
        conversationId: "offline-agy",
      }),
    });
    assert.equal(offlineAgy.code, 0);
    assert.equal(offlineAgy.stdout, "{}\n");
    assert.equal(offlineAgy.stderr, "");
  } finally {
    await daemon.stop();
    rmDirSafe(stateDir);
  }
});
