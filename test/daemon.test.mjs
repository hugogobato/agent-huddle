import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  MOODS,
  VALID_AGENTS,
  atomicWriteJson,
  ensureStateDir,
  getStateDir,
  makeSessionKey,
} from "../daemon/protocol.mjs";
import {
  Store,
  computeHostLabel,
  describeTool,
  nameForPrompt,
  skillName,
} from "../daemon/store.mjs";
import { TranscriptTailer } from "../daemon/transcripts.mjs";
import {
  checkExistingInstance,
  createDaemonServer,
} from "../daemon/server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_SCRIPT = path.resolve(__dirname, "../daemon/server.mjs");

function makeTempDir(prefix = "agent-huddle-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmDirSafe(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function httpRequest({ port, method = "GET", reqPath = "/", token = null, body = null }) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (token !== null) {
      headers.Authorization = `Bearer ${token}`;
    }
    let payload = null;
    if (body !== null) {
      payload = Buffer.from(JSON.stringify(body), "utf8");
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = payload.length;
    }
    const req = http.request(
      { hostname: "127.0.0.1", port, path: reqPath, method, headers },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // non-JSON
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function connectSse({ port, token }) {
  return new Promise((resolve, reject) => {
    const events = [];
    const waiters = [];
    let buffer = "";

    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: "/events",
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      },
      (res) => {
        if (res.statusCode !== 200) {
          reject(new Error(`Unexpected SSE status: ${res.statusCode}`));
          return;
        }
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          buffer += chunk;
          let idx;
          while ((idx = buffer.indexOf("\n\n")) !== -1) {
            const raw = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            if (!raw.trim() || raw.startsWith(":")) continue;
            let eventName = "message";
            const dataLines = [];
            for (const line of raw.split("\n")) {
              if (line.startsWith("event:")) {
                eventName = line.slice(6).trim();
              } else if (line.startsWith("data:")) {
                dataLines.push(line.slice(5).trim());
              }
            }
            const dataStr = dataLines.join("\n");
            const evt = {
              event: eventName,
              data: dataStr ? JSON.parse(dataStr) : null,
            };
            events.push(evt);
            while (waiters.length > 0) {
              const w = waiters.shift();
              if (events.length >= w.count) {
                clearTimeout(w.timer);
                w.resolve(events[w.count - 1]);
              } else {
                waiters.unshift(w);
                break;
              }
            }
          }
        });

        resolve({
          events,
          waitForCount(count, timeoutMs = 3000) {
            if (events.length >= count) {
              return Promise.resolve(events[count - 1]);
            }
            return new Promise((resWait, rejWait) => {
              const timer = setTimeout(() => {
                rejWait(new Error(`Timed out waiting for SSE event #${count}`));
              }, timeoutMs);
              waiters.push({ count, resolve: resWait, timer });
            });
          },
          close() {
            req.destroy();
          },
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

test("protocol helpers: stateDir, permissions, atomicWriteJson, session keys", () => {
  assert.deepEqual(VALID_AGENTS, ["claude", "codex", "agy"]);
  assert.equal(makeSessionKey("claude", "abc"), "claude:abc");

  // AGENT_HUDDLE_HOME overrides default
  assert.equal(
    getStateDir({ AGENT_HUDDLE_HOME: "/tmp/custom-huddle", HOME: "/tmp/ignored" }),
    "/tmp/custom-huddle"
  );
  // Default uses os.userInfo().homedir, NOT overridden $HOME
  assert.equal(
    getStateDir({ HOME: "/tmp/fake-agy-profile-home" }),
    path.join(os.userInfo().homedir, ".agent-huddle")
  );

  const dir = makeTempDir();
  try {
    ensureStateDir(dir);
    for (const d of [dir, path.join(dir, "commands"), path.join(dir, "wm-commands")]) {
      const mode = fs.statSync(d).mode & 0o777;
      assert.equal(mode, 0o700);
    }

    const file = path.join(dir, "sample.json");
    atomicWriteJson(file, { hello: "world", n: 42 }, 0o600);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { hello: "world", n: 42 });

    // No temp files left behind
    const leftover = fs.readdirSync(dir).filter((f) => f.endsWith(".tmp"));
    assert.deepEqual(leftover, []);
  } finally {
    rmDirSafe(dir);
  }
});

test("store: 3-agent lifecycle, namespacing, tool descriptions, sorting, tidy", () => {
  const dir = makeTempDir();
  try {
    const alivePids = new Set([1001, 2002, 3003]);
    const isAlive = (pid) => alivePids.has(pid);
    const store = new Store({ stateDir: dir, isPidAlive: isAlive });
    let now = 1_700_000_000_000;

    // Host label mapping
    assert.equal(computeHostLabel(true, false, "ptyxis"), "VS Code");
    assert.equal(computeHostLabel(false, true, "terminal"), "VS Code");
    assert.equal(computeHostLabel(false, false, "ptyxis"), "Ptyxis");
    assert.equal(computeHostLabel(false, false, "gnome-terminal"), "GNOME Terminal");
    assert.equal(computeHostLabel(false, false, "kitty"), "Kitty");
    assert.equal(computeHostLabel(false, false, "wezterm"), "WezTerm");
    assert.equal(computeHostLabel(false, false, "alacritty"), "Alacritty");
    assert.equal(computeHostLabel(false, false, "konsole"), "Konsole");
    assert.equal(computeHostLabel(false, false, "terminal"), "Terminal");

    // Prompt & slash-command naming
    assert.equal(skillName("/review auth flow"), "Review · auth flow");
    assert.equal(skillName("<system>ignored</system>\n/plan-feature login"), "Plan Feature · login");
    assert.equal(nameForPrompt("Fix the race condition in login handler"), "Fix the race condition in");

    // Tool descriptions across Claude, Codex, and Agy
    assert.equal(describeTool("Bash", { description: "Run tests" }), "Run tests");
    assert.equal(describeTool("Edit", { file_path: "/a/b/server.mjs" }), "editing server.mjs");
    assert.equal(describeTool("Read", { file_path: "/a/b/store.mjs" }), "reading store.mjs");
    assert.equal(describeTool("Grep", { pattern: "TODO" }), "searching TODO");
    assert.equal(describeTool("Agent", { description: "Explore repo" }), "helper: Explore repo");
    assert.equal(describeTool("WebFetch", { url: "https://example.com" }), "browsing the web");
    assert.equal(describeTool("mcp__github__create_issue", {}), "using github · create issue");

    assert.equal(describeTool("shell", { command: ["bash", "-lc", "npm test"] }), "bash -lc npm test");
    assert.equal(describeTool("exec_command", { cmd: "git status" }), "git status");
    assert.equal(
      describeTool("apply_patch", { patch: "*** Begin Patch\n*** Update File: daemon/store.mjs\n" }),
      "patching store.mjs"
    );
    assert.equal(describeTool("update_plan", {}), "updating plan");
    assert.equal(describeTool("view_image", { path: "/tmp/shot.png" }), "viewing shot.png");
    assert.equal(describeTool("write_stdin", {}), "interacting with terminal");

    assert.equal(describeTool("run_command", { toolSummary: "Unit tests" }), "Unit tests");
    assert.equal(describeTool("edit_file", { Path: "/repo/app.mjs" }), "editing app.mjs");
    assert.equal(describeTool("write_file", { Path: "/repo/new.mjs" }), "writing new.mjs");
    assert.equal(describeTool("read_file", { Path: "/repo/README.md" }), "reading README.md");
    assert.equal(describeTool("search_web", { query: "GNOME 50" }), "searching web: GNOME 50");
    assert.equal(describeTool("invoke_subagent", { Role: "Code Reviewer" }), "helper: Code Reviewer");
    assert.equal(describeTool("manage_task", {}), "checking background task");

    // Same raw session_id "s1" across claude and codex must not collide
    store.handleEvent(
      {
        agent: "claude",
        session_id: "s1",
        event: "SessionStart",
        cwd: "/home/hugo/proj-alpha",
        agent_pid: 1001,
        agent_ppid: 1000,
        ancestor_pids: [1001, 1000, 900],
        in_vscode: true,
        terminal_app: "vscode",
      },
      now
    );
    store.handleEvent(
      {
        agent: "codex",
        session_id: "s1",
        event: "SessionStart",
        cwd: "/home/hugo/proj-beta",
        agent_pid: 2002,
        terminal_app: "ptyxis",
      },
      now + 10
    );
    store.handleEvent(
      {
        agent: "agy",
        session_id: "s2",
        event: "SessionStart",
        cwd: "/home/hugo/proj-gamma",
        agent_pid: 3003,
        terminal_app: "kitty",
        kitty_window_id: "42",
      },
      now + 20
    );

    assert.equal(store.shownAgents().length, 3);
    assert.deepEqual(
      store.shownAgents().map((a) => [a.id, a.mood, a.detail, a.project, a.host_label]),
      [
        ["claude:s1", MOODS.IDLE, "ready", "proj-alpha", "VS Code"],
        ["codex:s1", MOODS.IDLE, "ready", "proj-beta", "Ptyxis"],
        ["agy:s2", MOODS.IDLE, "ready", "proj-gamma", "Kitty"],
      ]
    );

    // Claude starts working, spawns a subagent, then asks a question
    store.handleEvent(
      { agent: "claude", session_id: "s1", event: "UserPromptSubmit", prompt: "Fix login race" },
      now + 100
    );
    store.handleEvent(
      { agent: "claude", session_id: "s1", event: "SubagentStart" },
      now + 110
    );
    assert.equal(store.findAgent("claude:s1").helpers, 1);
    store.handleEvent(
      {
        agent: "claude",
        session_id: "s1",
        event: "PreToolUse",
        tool_name: "AskUserQuestion",
        tool_input: {},
      },
      now + 120
    );
    assert.equal(store.findAgent("claude:s1").mood, MOODS.NEEDS_YOU);
    assert.equal(store.findAgent("claude:s1").detail, "has a question for you");

    // Codex starts working
    store.handleEvent(
      { agent: "codex", session_id: "s1", event: "UserPromptSubmit", prompt: "/review parser" },
      now + 130
    );
    store.handleEvent(
      {
        agent: "codex",
        session_id: "s1",
        event: "PreToolUse",
        tool_name: "exec_command",
        tool_input: { cmd: "npm test" },
      },
      now + 140
    );
    assert.equal(store.findAgent("codex:s1").name, "Review · parser");
    assert.equal(store.findAgent("codex:s1").mood, MOODS.WORKING);
    assert.equal(store.findAgent("codex:s1").detail, "npm test");

    // Agy asks a question via ask_question, then answers via PostToolUse, then Stop -> idle
    store.handleEvent(
      { agent: "agy", session_id: "s2", event: "PreToolUse", tool_name: "ask_question" },
      now + 150
    );
    assert.equal(store.findAgent("agy:s2").mood, MOODS.NEEDS_YOU);

    // Sorting check: needs_you (claude:s1, agy:s2 in arrival order) -> working (codex:s1)
    assert.deepEqual(
      store.shownAgents().map((a) => a.id),
      ["claude:s1", "agy:s2", "codex:s1"]
    );

    // Agy question answered -> working, then failure -> stays working, then Stop -> idle
    store.handleEvent({ agent: "agy", session_id: "s2", event: "PostToolUse" }, now + 160);
    assert.equal(store.findAgent("agy:s2").mood, MOODS.WORKING);
    store.handleEvent(
      { agent: "agy", session_id: "s2", event: "PostToolUseFailure", tool_name: "run_command" },
      now + 170
    );
    assert.equal(store.findAgent("agy:s2").mood, MOODS.WORKING);
    assert.equal(store.findAgent("agy:s2").detail, "run_command failed");

    store.handleEvent({ agent: "agy", session_id: "s2", event: "Stop" }, now + 180);
    assert.equal(store.findAgent("agy:s2").mood, MOODS.IDLE);
    assert.equal(store.findAgent("agy:s2").detail, "done · waiting for you");

    // Claude finishes turn -> helpers reset to 0, Notification -> needs_you
    store.handleEvent({ agent: "claude", session_id: "s1", event: "SubagentStop" }, now + 185);
    assert.equal(store.findAgent("claude:s1").helpers, 0);
    store.handleEvent({ agent: "claude", session_id: "s1", event: "Stop" }, now + 190);
    assert.equal(store.findAgent("claude:s1").mood, MOODS.IDLE);
    store.handleEvent(
      {
        agent: "claude",
        session_id: "s1",
        event: "Notification",
        notification_type: "elicitation_dialog",
      },
      now + 200
    );
    assert.equal(store.findAgent("claude:s1").mood, MOODS.NEEDS_YOU);

    // Kill codex PID -> tidy marks it done; sorting puts done last
    alivePids.delete(2002);
    assert.equal(store.tidy(now + 1000, isAlive), true);
    assert.equal(store.findAgent("codex:s1").mood, MOODS.DONE);

    // Order: needs_you (claude:s1) -> idle (agy:s2) -> done (codex:s1)
    assert.deepEqual(
      store.shownAgents().map((a) => [a.id, a.mood]),
      [
        ["claude:s1", MOODS.NEEDS_YOU],
        ["agy:s2", MOODS.IDLE],
        ["codex:s1", MOODS.DONE],
      ]
    );

    // After >15s, done session is pruned
    assert.equal(store.tidy(now + 17_000, isAlive), true);
    assert.equal(store.findAgent("codex:s1"), null);

    // PID-less session pruned after 2h
    store.handleEvent(
      { agent: "codex", session_id: "ghost", event: "SessionStart" },
      now + 17_000
    );
    assert.ok(store.findAgent("codex:ghost"));
    assert.equal(store.tidy(now + 17_000 + 2 * 60 * 60 * 1000 + 1, isAlive), true);
    assert.equal(store.findAgent("codex:ghost"), null);

    // Stale command files (>20s) are swept by tidy()
    ensureStateDir(dir);
    const staleCmd = path.join(dir, "commands", "old.json");
    const staleWm = path.join(dir, "wm-commands", "old-wm.json");
    atomicWriteJson(staleCmd, { action: "focus" });
    atomicWriteJson(staleWm, { action: "focus" });
    const oldTime = new Date(Date.now() - 30_000);
    fs.utimesSync(staleCmd, oldTime, oldTime);
    fs.utimesSync(staleWm, oldTime, oldTime);
    store.tidy(Date.now(), isAlive);
    assert.equal(fs.existsSync(staleCmd), false);
    assert.equal(fs.existsSync(staleWm), false);
  } finally {
    rmDirSafe(dir);
  }
});

test("transcript tailer: Claude, Codex, and Agy JSONL initial, incremental, truncation, and cap", () => {
  const dir = makeTempDir();
  try {
    const store = new Store({ stateDir: dir });
    const tailer = new TranscriptTailer({ maxInitialBytes: 2048 });

    const claudeLog = path.join(dir, "claude.jsonl");
    const codexLog = path.join(dir, "codex.jsonl");
    const agyLog = path.join(dir, "agy.jsonl");

    // Claude fixture
    fs.writeFileSync(
      claudeLog,
      [
        JSON.stringify({ type: "ai-title", aiTitle: "Fix daemon race" }),
        JSON.stringify({
          type: "assistant",
          message: {
            content: [
              {
                type: "tool_use",
                id: "toolu_1",
                name: "Edit",
                input: { file_path: "/repo/daemon/server.mjs" },
              },
            ],
          },
        }),
      ].join("\n") + "\n"
    );

    // Codex fixture
    fs.writeFileSync(
      codexLog,
      [
        JSON.stringify({ type: "session_meta", payload: { title: "Codex refactor" } }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "function_call",
            call_id: "call_1",
            name: "exec_command",
            arguments: JSON.stringify({ cmd: "npm test" }),
          },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "custom_tool_call",
            call_id: "call_2",
            name: "apply_patch",
            input: "*** Begin Patch\n*** Update File: /repo/daemon/store.mjs\n",
          },
        }),
      ].join("\n") + "\n"
    );

    // Agy fixture (with mixed shapes and a malformed line to ensure resilience)
    fs.writeFileSync(
      agyLog,
      [
        "not valid json at all",
        JSON.stringify({
          stepType: "tool_call",
          toolCalls: [
            {
              id: "agy_1",
              name: "read_file",
              args: { Path: "/repo/docs/linux-plan.md" },
            },
          ],
        }),
        JSON.stringify({
          type: "tool_call",
          toolCall: {
            id: "agy_2",
            name: "run_command",
            args: { toolSummary: "Run unit tests", CommandLine: "npm test" },
            status: "completed",
          },
        }),
      ].join("\n") + "\n"
    );

    store.handleEvent({
      agent: "claude",
      session_id: "c1",
      event: "SessionStart",
      cwd: "/repo",
      transcript_path: claudeLog,
    });
    store.handleEvent({
      agent: "codex",
      session_id: "x1",
      event: "SessionStart",
      cwd: "/repo",
      transcript_path: codexLog,
    });
    store.handleEvent({
      agent: "agy",
      session_id: "a1",
      event: "SessionStart",
      cwd: "/repo",
      transcript_path: agyLog,
    });

    assert.equal(tailer.poll(store), true);
    // Second poll with no new data returns false
    assert.equal(tailer.poll(store), false);

    const cAgent = store.findAgent("claude:c1");
    assert.equal(cAgent.name, "Fix daemon race");
    assert.equal(cAgent.actions.length, 1);
    assert.deepEqual(cAgent.actions[0], {
      id: "toolu_1",
      tool: "Edit",
      title: "server.mjs",
      path: "daemon/server.mjs",
      state: "running",
    });

    const xAgent = store.findAgent("codex:x1");
    assert.equal(xAgent.name, "Codex refactor");
    assert.equal(xAgent.actions.length, 2);
    assert.equal(xAgent.actions[0].id, "call_1");
    assert.equal(xAgent.actions[0].title, "npm test");
    assert.equal(xAgent.actions[1].title, "store.mjs");
    assert.equal(xAgent.actions[1].path, "daemon/store.mjs");

    const aAgent = store.findAgent("agy:a1");
    assert.equal(aAgent.actions.length, 2);
    assert.equal(aAgent.actions[0].state, "running");
    assert.equal(aAgent.actions[0].title, "linux-plan.md");
    assert.equal(aAgent.actions[1].state, "done");
    assert.equal(aAgent.actions[1].title, "Run unit tests");

    // Incremental append: tool results + custom-title (beats ai-title) + partial line
    const partialLine = JSON.stringify({
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: "toolu_1", is_error: false }],
      },
    });
    fs.appendFileSync(
      claudeLog,
      JSON.stringify({ type: "custom-title", customTitle: "Custom Tab Name" }) +
        "\n" +
        partialLine.slice(0, 20)
    );
    assert.equal(tailer.poll(store), true);
    assert.equal(store.findAgent("claude:c1").name, "Custom Tab Name");
    assert.equal(store.findAgent("claude:c1").actions[0].state, "running");

    // Complete the partial line
    fs.appendFileSync(claudeLog, partialLine.slice(20) + "\n");
    assert.equal(tailer.poll(store), true);
    assert.equal(store.findAgent("claude:c1").actions[0].state, "done");

    // Codex tool outputs (one done, one failed)
    fs.appendFileSync(
      codexLog,
      [
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "call_1",
            output: JSON.stringify({ exit_code: 0, stdout: "ok" }),
          },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "custom_tool_call_output",
            call_id: "call_2",
            output: JSON.stringify({ metadata: { exit_code: 1 } }),
          },
        }),
      ].join("\n") + "\n"
    );
    assert.equal(tailer.poll(store), true);
    assert.equal(store.findAgent("codex:x1").actions[0].state, "done");
    assert.equal(store.findAgent("codex:x1").actions[1].state, "failed");

    // Agy tool_result for agy_1
    fs.appendFileSync(
      agyLog,
      JSON.stringify({ type: "tool_result", toolCallId: "agy_1", isError: true }) + "\n"
    );
    assert.equal(tailer.poll(store), true);
    assert.equal(store.findAgent("agy:a1").actions[0].state, "failed");

    // Truncation / rotation recovery
    fs.writeFileSync(
      claudeLog,
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "toolu_after_rotate",
              name: "Read",
              input: { file_path: "/repo/package.json" },
            },
          ],
        },
      }) + "\n"
    );
    assert.equal(tailer.poll(store), true);
    assert.equal(
      store.findAgent("claude:c1").actions.some((a) => a.id === "toolu_after_rotate"),
      true
    );

    // Large file cap (> maxInitialBytes) skips partial first line cleanly
    const bigLog = path.join(dir, "big.jsonl");
    const padding = JSON.stringify({ type: "noop", pad: "x".repeat(400) }) + "\n";
    const bigContent =
      padding.repeat(10) +
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "toolu_tail_end",
              name: "Bash",
              input: { description: "Tail end cmd" },
            },
          ],
        },
      }) +
      "\n";
    fs.writeFileSync(bigLog, bigContent);
    store.handleEvent({
      agent: "claude",
      session_id: "big",
      event: "SessionStart",
      transcript_path: bigLog,
    });
    assert.equal(tailer.poll(store), true);
    assert.equal(
      store.findAgent("claude:big").actions.some((a) => a.id === "toolu_tail_end"),
      true
    );
  } finally {
    rmDirSafe(dir);
  }
});

test("daemon server: auth, health, SSE, atomic state.json, focus/close, single-instance", async () => {
  const dir = makeTempDir();
  const focusCalls = [];
  const daemon = createDaemonServer({
    stateDir: dir,
    port: 0,
    tidyIntervalMs: 0,
    pollIntervalMs: 0,
    heartbeatIntervalMs: 0,
    focusFallbackFn: async (wmCmd, agent) => {
      focusCalls.push({ wmCmd, agentId: agent.id });
    },
  });

  try {
    const info = await daemon.start();
    assert.ok(info.port > 0);
    assert.ok(info.token.length >= 16);

    // server.json and state.json exist with 0600 permissions
    const serverFile = path.join(dir, "server.json");
    const stateFile = path.join(dir, "state.json");
    assert.equal(fs.statSync(serverFile).mode & 0o777, 0o600);
    assert.equal(fs.statSync(stateFile).mode & 0o777, 0o600);

    const srvMeta = JSON.parse(fs.readFileSync(serverFile, "utf8"));
    assert.equal(srvMeta.port, info.port);
    assert.equal(srvMeta.token, info.token);
    assert.equal(srvMeta.pid, process.pid);
    assert.ok(typeof srvMeta.started_at === "string");

    // GET /health works without auth
    const health = await httpRequest({ port: info.port, reqPath: "/health" });
    assert.equal(health.status, 200);
    assert.deepEqual(health.json, { ok: true, pid: process.pid, sessions: 0 });

    // Auth rejections (missing token, wrong token)
    for (const badToken of [null, "wrong-token"]) {
      const r1 = await httpRequest({ port: info.port, reqPath: "/state", token: badToken });
      assert.equal(r1.status, 403);
      const r2 = await httpRequest({
        port: info.port,
        method: "POST",
        reqPath: "/event",
        token: badToken,
        body: { agent: "claude", session_id: "s1", event: "SessionStart" },
      });
      assert.equal(r2.status, 403);
    }

    // Connect SSE client and verify initial snapshot
    const sse = await connectSse({ port: info.port, token: info.token });
    try {
      const initial = await sse.waitForCount(1);
      assert.equal(initial.event, "state");
      assert.equal(initial.data.counts.total, 0);

      // Post VS Code Claude session event
      const ev1 = await httpRequest({
        port: info.port,
        method: "POST",
        reqPath: "/event",
        token: info.token,
        body: {
          agent: "claude",
          session_id: "vs-1",
          event: "UserPromptSubmit",
          prompt: "Implement phase 1 daemon",
          cwd: "/home/hugo/Stuff/Personal/agent-huddle",
          agent_pid: process.pid,
          agent_ppid: process.ppid,
          ancestor_pids: [process.pid, process.ppid],
          in_vscode: true,
          panel: false,
          terminal_app: "vscode",
        },
      });
      assert.equal(ev1.status, 200);
      assert.deepEqual(ev1.json, { ok: true });

      const push1 = await sse.waitForCount(2);
      assert.equal(push1.event, "state");
      assert.equal(push1.data.counts.total, 1);
      assert.equal(push1.data.counts.working, 1);
      assert.equal(push1.data.agents[0].id, "claude:vs-1");
      assert.equal(push1.data.agents[0].host_label, "VS Code");
      assert.equal(push1.data.agents[0].project, "agent-huddle");

      // Post standalone Ptyxis Codex session event
      const ev2 = await httpRequest({
        port: info.port,
        method: "POST",
        reqPath: "/event",
        token: info.token,
        body: {
          agent: "codex",
          session_id: "term-1",
          event: "PreToolUse",
          tool_name: "ask_question",
          cwd: "/home/hugo/other-repo",
          agent_pid: process.pid,
          in_vscode: false,
          terminal_app: "ptyxis",
          tmux_pane: "%2",
        },
      });
      assert.equal(ev2.status, 200);

      const push2 = await sse.waitForCount(3);
      assert.equal(push2.data.counts.total, 2);
      assert.equal(push2.data.counts.needs_you, 1);
      // needs_you sorted before working
      assert.equal(push2.data.agents[0].id, "codex:term-1");
      assert.equal(push2.data.agents[1].id, "claude:vs-1");

      // Verify state.json on disk matches GET /state
      const stateRes = await httpRequest({
        port: info.port,
        reqPath: "/state",
        token: info.token,
      });
      assert.equal(stateRes.status, 200);
      const diskState = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      assert.equal(diskState.counts.total, 2);
      assert.equal(diskState.agents[0].id, stateRes.json.agents[0].id);
      assert.equal(diskState.port, info.port);
      assert.equal(diskState.daemon_pid, process.pid);

      // POST /focus on VS Code session -> writes commands/ AND wm-commands/
      const foc1 = await httpRequest({
        port: info.port,
        method: "POST",
        reqPath: "/focus",
        token: info.token,
        body: { id: "claude:vs-1" },
      });
      assert.equal(foc1.status, 200);
      const vsCmdFiles = fs.readdirSync(path.join(dir, "commands")).filter((f) => f.endsWith(".json"));
      const wmCmdFiles = fs.readdirSync(path.join(dir, "wm-commands")).filter((f) => f.endsWith(".json"));
      assert.equal(vsCmdFiles.length, 1);
      assert.equal(wmCmdFiles.length, 1);

      const vsCmd = JSON.parse(fs.readFileSync(path.join(dir, "commands", vsCmdFiles[0]), "utf8"));
      assert.equal(vsCmd.action, "focus");
      assert.equal(vsCmd.agent, "claude");
      assert.equal(vsCmd.session_id, "vs-1");
      assert.equal(vsCmd.agent_pid, process.pid);
      assert.equal(vsCmd.claude_pid, process.pid);
      assert.deepEqual(vsCmd.ancestor_pids, [process.pid, process.ppid]);

      const wmCmd = JSON.parse(fs.readFileSync(path.join(dir, "wm-commands", wmCmdFiles[0]), "utf8"));
      assert.equal(wmCmd.action, "focus");
      assert.equal(wmCmd.in_vscode, true);
      assert.equal(wmCmd.project, "agent-huddle");

      // POST /focus on standalone terminal -> writes only wm-commands/ (no extra commands/)
      const foc2 = await httpRequest({
        port: info.port,
        method: "POST",
        reqPath: "/focus",
        token: info.token,
        body: { session_id: "term-1" },
      });
      assert.equal(foc2.status, 200);
      assert.equal(
        fs.readdirSync(path.join(dir, "commands")).filter((f) => f.endsWith(".json")).length,
        1
      );
      assert.equal(
        fs.readdirSync(path.join(dir, "wm-commands")).filter((f) => f.endsWith(".json")).length,
        2
      );
      // Wait a tick for best-effort async fallback callback
      await new Promise((r) => setImmediate(r));
      assert.equal(focusCalls.length, 2);
      assert.equal(focusCalls[1].wmCmd.tmux_pane, "%2");

      // POST /close on standalone terminal -> removes immediately
      const closeTerm = await httpRequest({
        port: info.port,
        method: "POST",
        reqPath: "/close",
        token: info.token,
        body: { id: "codex:term-1" },
      });
      assert.equal(closeTerm.status, 200);
      assert.equal(closeTerm.json.removed, true);
      const push3 = await sse.waitForCount(4);
      assert.equal(push3.data.counts.total, 1);

      // POST /close on live VS Code session -> writes close command & marks detail "closing…"
      const closeVs = await httpRequest({
        port: info.port,
        method: "POST",
        reqPath: "/close",
        token: info.token,
        body: { id: "claude:vs-1" },
      });
      assert.equal(closeVs.status, 200);
      assert.equal(closeVs.json.removed, false);
      const push4 = await sse.waitForCount(5);
      assert.equal(push4.data.agents[0].detail, "closing…");
      const cmdAfterClose = fs
        .readdirSync(path.join(dir, "commands"))
        .filter((f) => f.endsWith(".json"))
        .map((f) => JSON.parse(fs.readFileSync(path.join(dir, "commands", f), "utf8")));
      assert.ok(cmdAfterClose.some((c) => c.action === "close" && c.session_id === "vs-1"));

      // Single-instance check: another CLI invocation sees our live PID and exits 0 without clobbering server.json
      const checkSelf = checkExistingInstance(dir, () => true);
      assert.equal(checkSelf.running, false); // own PID is ignored

      const childExit = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [SERVER_SCRIPT], {
          env: { ...process.env, AGENT_HUDDLE_HOME: dir },
          stdio: "ignore",
        });
        child.on("error", reject);
        child.on("exit", (code) => resolve(code));
      });
      assert.equal(childExit, 0);
      const srvMetaAfter = JSON.parse(fs.readFileSync(serverFile, "utf8"));
      assert.equal(srvMetaAfter.token, info.token);
    } finally {
      sse.close();
    }

    // Stop server -> removes server.json cleanly
    await daemon.stop();
    assert.equal(fs.existsSync(serverFile), false);
  } finally {
    await daemon.stop();
    rmDirSafe(dir);
  }
});

test("daemon CLI entrypoint: startup, health, single-instance guard, SIGTERM cleanup", async () => {
  const dir = makeTempDir();
  const serverFile = path.join(dir, "server.json");

  const child = spawn(process.execPath, [SERVER_SCRIPT], {
    env: { ...process.env, AGENT_HUDDLE_HOME: dir },
    stdio: "ignore",
  });

  try {
    // Wait up to 3s for server.json to appear
    const deadline = Date.now() + 3000;
    let info = null;
    while (Date.now() < deadline) {
      if (fs.existsSync(serverFile)) {
        try {
          info = JSON.parse(fs.readFileSync(serverFile, "utf8"));
          if (info?.port > 0) break;
        } catch {
          // retry
        }
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(info && info.port > 0, "CLI daemon should write server.json");
    assert.equal(info.pid, child.pid);

    const health = await httpRequest({ port: info.port, reqPath: "/health" });
    assert.equal(health.status, 200);
    assert.equal(health.json.pid, child.pid);

    // Unknown session on /focus and /close returns 404
    const missingFocus = await httpRequest({
      port: info.port,
      method: "POST",
      reqPath: "/focus",
      token: info.token,
      body: { id: "claude:nonexistent" },
    });
    assert.equal(missingFocus.status, 404);

    const missingClose = await httpRequest({
      port: info.port,
      method: "POST",
      reqPath: "/close",
      token: info.token,
      body: { id: "claude:nonexistent" },
    });
    assert.equal(missingClose.status, 404);

    // Send SIGTERM and verify clean exit 0 + server.json cleanup
    const exitCode = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CLI daemon did not exit on SIGTERM")), 3000);
      child.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
      child.kill("SIGTERM");
    });
    assert.equal(exitCode, 0);
    assert.equal(fs.existsSync(serverFile), false);
  } finally {
    if (child.exitCode === null) {
      child.kill("SIGKILL");
    }
    rmDirSafe(dir);
  }
});
