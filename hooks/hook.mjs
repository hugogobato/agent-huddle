#!/usr/bin/env node
// Agent Huddle unified multi-agent hook client for Linux (Claude Code, Codex CLI, Antigravity).
// Self-contained (zero external deps, zero local relative imports) so it can be copied directly
// to ~/.agent-huddle/hook.mjs. Fast, non-blocking, fire-and-forget.
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const VALID_AGENTS = new Set(["claude", "codex", "agy"]);
const VSCODE_BINARIES = new Set(["code", "code-insiders", "codium", "cursor", "windsurf"]);
const RUNTIME_BINARIES = new Set(["node", "nodejs", "bun", "deno", "python", "python3", "env", "bash", "sh", "zsh"]);
const MAX_ANCESTOR_DEPTH = 14;
const POST_TIMEOUT_MS = 800;

/**
 * Resolve shared state dir using os.userInfo().homedir (never os.homedir() / $HOME)
 * so agy-profiles with overridden $HOME still share ~/.agent-huddle.
 */
export function getStateDir(env = process.env) {
  if (env && env.AGENT_HUDDLE_HOME) {
    return env.AGENT_HUDDLE_HOME;
  }
  return path.join(os.userInfo().homedir, ".agent-huddle");
}

function canonicalAgentName(value) {
  if (typeof value !== "string") return null;
  const v = value.trim().toLowerCase();
  if (!v) return null;
  if (v === "claude" || v === "claude-code" || v === "claude_code") return "claude";
  if (v === "codex" || v === "codex-cli" || v === "codex_cli") return "codex";
  if (v === "agy" || v === "antigravity" || v === "antigravity-cli" || v === "antigravity_cli") return "agy";
  return VALID_AGENTS.has(v) ? v : null;
}

/**
 * Parse CLI arguments: --agent claude|codex|agy, --event <EventName>
 */
export function parseCliArgs(argv = process.argv.slice(2)) {
  let agent = null;
  let eventOverride = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--agent" && i + 1 < argv.length) {
      agent = canonicalAgentName(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith("--agent=")) {
      agent = canonicalAgentName(arg.slice("--agent=".length));
    } else if (arg === "--event" && i + 1 < argv.length) {
      const val = String(argv[i + 1] || "").trim();
      eventOverride = val || null;
      i += 1;
    } else if (arg.startsWith("--event=")) {
      const val = arg.slice("--event=".length).trim();
      eventOverride = val || null;
    }
  }

  return { agent, eventOverride };
}

/**
 * Safely parse /proc/<pid>/stat even when comm contains spaces or parentheses.
 */
export function parseProcStat(statText) {
  if (typeof statText !== "string" || !statText) return null;
  const openIdx = statText.indexOf("(");
  const closeIdx = statText.lastIndexOf(")");
  if (openIdx < 0 || closeIdx <= openIdx) return null;

  const pid = Number(statText.slice(0, openIdx).trim());
  const comm = statText.slice(openIdx + 1, closeIdx);
  const rest = statText.slice(closeIdx + 1).trim().split(/\s+/);
  if (rest.length < 2) return null;

  const state = rest[0];
  const ppid = Number(rest[1]);
  if (!Number.isInteger(pid) || !Number.isInteger(ppid)) return null;

  return { pid, comm, state, ppid };
}

/**
 * Decode Linux /proc/<pid>/stat tty_nr field into /dev/pts/<minor> for Unix98 PTYs.
 */
export function decodePtyPath(ttyNr) {
  const n = Number(ttyNr);
  if (!Number.isInteger(n) || n <= 0) return "";
  const major = (n >> 8) & 0xfff;
  const minor = (n & 0xff) | ((n >> 12) & 0xfff00);
  if (major >= 136 && major <= 143) {
    return `/dev/pts/${minor}`;
  }
  return "";
}

/**
 * Extract /dev/pts/<N> directly from a raw /proc/<pid>/stat line, if attached to a Unix98 PTY.
 */
export function parseProcStatTtyPath(statText) {
  if (typeof statText !== "string") return "";
  const closeIdx = statText.lastIndexOf(")");
  if (closeIdx < 0) return "";
  const rest = statText.slice(closeIdx + 1).trim().split(/\s+/);
  // rest: [0]=state, [1]=ppid, [2]=pgrp, [3]=session, [4]=tty_nr
  if (rest.length < 5) return "";
  return decodePtyPath(rest[4]);
}

/**
 * Parse NUL-separated /proc/<pid>/cmdline content into argv array.
 */
export function parseProcCmdline(cmdlineText) {
  if (typeof cmdlineText !== "string" || !cmdlineText) return [];
  return cmdlineText.split("\0").filter((part) => part.length > 0);
}

function baseLower(p) {
  if (typeof p !== "string" || !p) return "";
  return path.basename(p).toLowerCase();
}

function classifyAgentProcess(comm, args) {
  const commLow = String(comm || "").toLowerCase();
  const cmd0 = args[0] || "";
  const base0 = baseLower(cmd0);

  // Check executable path / comm directly first
  if (
    commLow === "claude" ||
    base0 === "claude" ||
    cmd0.includes("/share/claude/versions/") ||
    /\/claude$/.test(cmd0)
  ) {
    return "claude";
  }
  if (commLow === "codex" || base0 === "codex" || /\/codex$/.test(cmd0)) {
    return "codex";
  }
  if (
    commLow === "agy" ||
    commLow === "antigravity" ||
    commLow === "agy-cli" ||
    base0 === "agy" ||
    base0 === "antigravity" ||
    base0 === "agy-cli" ||
    /\/(?:agy|antigravity|agy-cli)$/.test(cmd0)
  ) {
    return "agy";
  }

  // If invoked via a script runtime (node /path/to/codex, env claude, etc.), check script arg
  if (RUNTIME_BINARIES.has(base0) || RUNTIME_BINARIES.has(commLow)) {
    for (let i = 1; i < Math.min(args.length, 4); i += 1) {
      const a = args[i];
      if (!a || a.startsWith("-")) continue;
      // Avoid matching our own hook script or unrelated flags
      if (a.includes(".agent-huddle/hook") || a.endsWith("/hooks/hook.mjs")) continue;
      const b = baseLower(a);
      if (
        b === "claude" ||
        b === "claude.js" ||
        b === "claude.mjs" ||
        a.includes("/share/claude/versions/") ||
        /\/claude-code\//.test(a)
      ) {
        return "claude";
      }
      if (b === "codex" || b === "codex.js" || b === "codex.mjs" || /\/codex(?:\/|$)/.test(a)) {
        return "codex";
      }
      if (
        b === "agy" ||
        b === "agy.js" ||
        b === "agy.mjs" ||
        b === "antigravity" ||
        /\/antigravity-cli\//.test(a)
      ) {
        return "agy";
      }
      break;
    }
  }

  return null;
}

function ancestorTerminalName(anc) {
  const names = [
    String(anc?.comm || "").toLowerCase(),
    baseLower(anc?.args?.[0] || ""),
  ];
  const full0 = String(anc?.args?.[0] || "").toLowerCase();

  for (const n of names) {
    if (!n) continue;
    if (VSCODE_BINARIES.has(n)) return "vscode";
  }
  for (const n of names) {
    if (!n) continue;
    if (n === "ptyxis" || n.startsWith("ptyxis-")) return "ptyxis";
    if (n === "kitty") return "kitty";
    if (n === "wezterm" || n === "wezterm-gui" || n === "wezterm-mux-server") return "wezterm";
    if (n === "gnome-terminal-server" || n === "gnome-terminal") return "gnome-terminal";
    if (n === "alacritty") return "alacritty";
    if (n === "konsole") return "konsole";
  }
  if (full0.includes("/ptyxis")) return "ptyxis";
  if (full0.includes("/gnome-terminal")) return "gnome-terminal";
  return null;
}

/**
 * Detect terminal environment and VS Code presence from env vars + ancestor processes.
 */
export function detectTerminalEnv(env = process.env, ancestors = []) {
  const safeEnv = env || {};
  const list = Array.isArray(ancestors) ? ancestors : [];

  let ancestorVsCode = false;
  let ancestorTerminal = null;

  for (const anc of list) {
    const t = ancestorTerminalName(anc);
    if (t === "vscode") {
      ancestorVsCode = true;
    } else if (t && !ancestorTerminal) {
      ancestorTerminal = t;
    }
  }

  const in_vscode =
    safeEnv.TERM_PROGRAM === "vscode" ||
    Boolean(safeEnv.VSCODE_IPC_HOOK_CLI) ||
    Boolean(safeEnv.VSCODE_PID) ||
    ancestorVsCode;

  let terminal_app = "terminal";
  if (in_vscode) {
    terminal_app = "vscode";
  } else if (safeEnv.PTYXIS_PROFILE || safeEnv.PTYXIS_VERSION) {
    terminal_app = "ptyxis";
  } else if (safeEnv.KITTY_WINDOW_ID || safeEnv.TERM_PROGRAM === "kitty") {
    terminal_app = "kitty";
  } else if (safeEnv.WEZTERM_PANE || safeEnv.TERM_PROGRAM === "WezTerm") {
    terminal_app = "wezterm";
  } else if (safeEnv.GNOME_TERMINAL_SCREEN || safeEnv.GNOME_TERMINAL_SERVICE) {
    terminal_app = "gnome-terminal";
  } else if (safeEnv.ALACRITTY_SOCKET || safeEnv.ALACRITTY_LOG || safeEnv.ALACRITTY_WINDOW_ID) {
    terminal_app = "alacritty";
  } else if (safeEnv.KONSOLE_DBUS_SESSION || safeEnv.KONSOLE_VERSION) {
    terminal_app = "konsole";
  } else if (ancestorTerminal) {
    terminal_app = ancestorTerminal;
  }

  return {
    in_vscode,
    terminal_app,
    tmux_pane: String(safeEnv.TMUX_PANE || ""),
    kitty_window_id: String(safeEnv.KITTY_WINDOW_ID || ""),
    wezterm_pane: String(safeEnv.WEZTERM_PANE || ""),
  };
}

/**
 * Walk Linux /proc/<pid> ancestors up to 14 levels to identify the agent process,
 * ancestor PID chain, VS Code / terminal host, and multiplexer metadata.
 */
export function inspectProcessTree(startPid = process.ppid, options = {}) {
  const {
    env = process.env,
    procRoot = "/proc",
    readFile = (filePath) => fs.readFileSync(filePath, "utf8"),
    maxDepth = MAX_ANCESTOR_DEPTH,
    agentHint = null,
  } = options;

  const preferredAgent = canonicalAgentName(agentHint);
  const ancestors = [];
  const ancestor_pids = [];
  const visited = new Set();

  let pid = Number(startPid);
  for (let depth = 0; depth < maxDepth && Number.isInteger(pid) && pid > 1; depth += 1) {
    if (visited.has(pid)) break;
    visited.add(pid);

    let statText;
    try {
      statText = readFile(path.join(procRoot, String(pid), "stat"));
    } catch {
      break;
    }

    const parsed = parseProcStat(statText);
    if (!parsed) break;

    let cmdlineText = "";
    try {
      cmdlineText = readFile(path.join(procRoot, String(pid), "cmdline"));
    } catch {
      cmdlineText = "";
    }
    const args = parseProcCmdline(cmdlineText);

    ancestor_pids.push(parsed.pid);
    ancestors.push({
      pid: parsed.pid,
      ppid: parsed.ppid,
      comm: parsed.comm,
      args,
      tty_path: parseProcStatTtyPath(statText),
    });

    pid = parsed.ppid;
  }

  let matched = null;
  let fallbackMatch = null;

  for (const anc of ancestors) {
    const kind = classifyAgentProcess(anc.comm, anc.args);
    if (!kind) continue;
    if (!fallbackMatch) {
      fallbackMatch = { kind, anc };
    }
    if (preferredAgent && kind === preferredAgent) {
      matched = { kind, anc };
      break;
    }
    if (!preferredAgent) {
      matched = { kind, anc };
      break;
    }
  }

  const chosen = matched || fallbackMatch;
  const agent_pid = chosen ? chosen.anc.pid : 0;
  const agent_ppid = chosen ? chosen.anc.ppid : 0;
  const detected_agent = chosen ? chosen.kind : null;
  const panel = Boolean(
    chosen &&
      chosen.kind === "claude" &&
      chosen.anc.args.some((a) => typeof a === "string" && a.includes("stream-json"))
  );

  // Pick tty_path starting from the matched agent process (and walking up to its shell),
  // avoiding any child sub-PTY spawned for tool execution.
  let tty_path = "";
  const startIdx = chosen ? ancestors.indexOf(chosen.anc) : 0;
  for (let i = Math.max(0, startIdx); i < ancestors.length; i += 1) {
    if (ancestors[i].tty_path) {
      tty_path = ancestors[i].tty_path;
      break;
    }
  }

  const termEnv = detectTerminalEnv(env, ancestors);

  return {
    agent_pid,
    agent_ppid,
    ancestor_pids,
    detected_agent,
    panel,
    tty_path,
    in_vscode: termEnv.in_vscode,
    terminal_app: termEnv.terminal_app,
    tmux_pane: termEnv.tmux_pane,
    kitty_window_id: termEnv.kitty_window_id,
    wezterm_pane: termEnv.wezterm_pane,
  };
}

function firstNonEmptyString(...values) {
  for (const v of values) {
    if (typeof v === "string" && v.trim()) {
      return v.trim();
    }
  }
  return "";
}

function toPlainObject(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      // ignore non-JSON strings
    }
  }
  return {};
}

function hasNonEmptyError(err) {
  if (err === null || err === undefined || err === false) return false;
  if (typeof err === "string") return err.trim().length > 0;
  if (typeof err === "object") return Object.keys(err).length > 0;
  return Boolean(err);
}

/**
 * Determine whether a raw hook payload looks like an Antigravity (agy) camelCase protojson payload.
 */
export function isAgyPayload(raw) {
  if (!raw || typeof raw !== "object") return false;
  return (
    raw.conversationId !== undefined ||
    raw.hookEventName !== undefined ||
    raw.workspacePaths !== undefined ||
    raw.toolCall !== undefined ||
    raw.transcriptPath !== undefined ||
    raw.invocationNum !== undefined
  );
}

function detectAgentFromRaw(raw, explicitAgent, procInfo) {
  const fromCli = canonicalAgentName(explicitAgent);
  if (fromCli) return fromCli;

  const fromRaw = canonicalAgentName(raw?.agent);
  if (fromRaw) return fromRaw;

  if (isAgyPayload(raw)) return "agy";

  if (
    raw?.hook_event_name === "Interrupt" ||
    raw?.thread_id !== undefined ||
    raw?.turn_id !== undefined
  ) {
    return "codex";
  }

  const fromProc = canonicalAgentName(procInfo?.detected_agent);
  if (fromProc) return fromProc;

  return "claude";
}

/**
 * Normalize raw hook stdin payload from Claude Code, Codex CLI, or Antigravity (agy)
 * into the canonical Agent Huddle daemon event schema. Returns null if event should be skipped.
 */
export function normalizeEvent(raw, { agent = null, eventOverride = null, procInfo = {} } = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }

  const resolvedAgent = detectAgentFromRaw(raw, agent, procInfo);
  const override = typeof eventOverride === "string" ? eventOverride.trim() : "";

  let session_id = "";
  let cwd = "";
  let transcript_path = "";
  let event = "";
  let prompt = "";
  let tool_name = "";
  let tool_input = {};
  let hasToolInput = false;
  let notification_type = "";

  if (resolvedAgent === "agy") {
    session_id = firstNonEmptyString(raw.conversationId, raw.session_id, raw.sessionId);
    const firstWorkspace =
      Array.isArray(raw.workspacePaths) && raw.workspacePaths.length > 0
        ? raw.workspacePaths[0]
        : "";
    cwd = firstNonEmptyString(raw.cwd, firstWorkspace);
    transcript_path = firstNonEmptyString(raw.transcriptPath, raw.transcript_path);

    const rawEvent = override || firstNonEmptyString(raw.hookEventName, raw.hook_event_name, raw.event);

    switch (rawEvent) {
      case "SessionStart":
        event = "SessionStart";
        break;
      case "PreInvocation":
        if (raw.invocationNum === 0 || raw.invocationNum === undefined || raw.invocationNum === null) {
          event = "UserPromptSubmit";
          prompt = firstNonEmptyString(raw.lastUserInput, raw.prompt);
        } else {
          // Skip noisy mid-turn model-call heartbeats; PreToolUse/PostToolUse already update state.
          return null;
        }
        break;
      case "PreToolUse":
        event = "PreToolUse";
        tool_name = firstNonEmptyString(raw.toolCall?.name, raw.tool_name, raw.toolName);
        tool_input = toPlainObject(raw.toolCall?.args ?? raw.tool_input ?? raw.toolInput);
        hasToolInput = true;
        break;
      case "PostToolUse":
        event = hasNonEmptyError(raw.error) ? "PostToolUseFailure" : "PostToolUse";
        tool_name = firstNonEmptyString(raw.toolCall?.name, raw.tool_name, raw.toolName);
        tool_input = toPlainObject(raw.toolCall?.args ?? raw.tool_input ?? raw.toolInput);
        hasToolInput = true;
        break;
      case "Stop":
        event = "Stop";
        break;
      default:
        event = rawEvent;
        prompt = firstNonEmptyString(raw.lastUserInput, raw.prompt);
        tool_name = firstNonEmptyString(raw.toolCall?.name, raw.tool_name, raw.toolName);
        if (raw.toolCall?.args !== undefined || raw.tool_input !== undefined) {
          tool_input = toPlainObject(raw.toolCall?.args ?? raw.tool_input);
          hasToolInput = true;
        }
        notification_type = firstNonEmptyString(raw.notificationType, raw.notification_type);
        break;
    }
  } else if (resolvedAgent === "codex") {
    session_id = firstNonEmptyString(raw.session_id, raw.thread_id, raw.turn_id);
    cwd = firstNonEmptyString(raw.cwd);
    transcript_path = firstNonEmptyString(raw.transcript_path);

    const rawEvent = override || firstNonEmptyString(raw.hook_event_name, raw.event);
    event = rawEvent === "Interrupt" ? "Stop" : rawEvent;

    prompt = firstNonEmptyString(raw.prompt, raw.user_prompt, raw.message);
    tool_name = firstNonEmptyString(raw.tool_name);
    if (raw.tool_input !== undefined) {
      tool_input = toPlainObject(raw.tool_input);
      hasToolInput = true;
    }
    notification_type = firstNonEmptyString(raw.notification_type);
  } else {
    // Claude Code (snake_case)
    session_id = firstNonEmptyString(raw.session_id);
    cwd = firstNonEmptyString(raw.cwd);
    transcript_path = firstNonEmptyString(raw.transcript_path);
    event = override || firstNonEmptyString(raw.hook_event_name, raw.event);
    prompt = firstNonEmptyString(raw.prompt);
    tool_name = firstNonEmptyString(raw.tool_name);
    if (raw.tool_input !== undefined) {
      tool_input = toPlainObject(raw.tool_input);
      hasToolInput = true;
    }
    notification_type = firstNonEmptyString(raw.notification_type);
  }

  if (!session_id || !event) {
    return null;
  }

  const payload = {
    agent: resolvedAgent,
    session_id,
    event,
    cwd,
    transcript_path,
    agent_pid: Number.isInteger(procInfo?.agent_pid) && procInfo.agent_pid > 0 ? procInfo.agent_pid : 0,
    agent_ppid: Number.isInteger(procInfo?.agent_ppid) && procInfo.agent_ppid > 0 ? procInfo.agent_ppid : 0,
    ancestor_pids: Array.isArray(procInfo?.ancestor_pids)
      ? procInfo.ancestor_pids.filter((n) => Number.isInteger(n) && n > 0)
      : [],
    in_vscode: Boolean(procInfo?.in_vscode),
    panel: Boolean(procInfo?.panel),
    terminal_app: firstNonEmptyString(procInfo?.terminal_app) || "terminal",
    tmux_pane: typeof procInfo?.tmux_pane === "string" ? procInfo.tmux_pane : "",
    kitty_window_id: typeof procInfo?.kitty_window_id === "string" ? procInfo.kitty_window_id : "",
    wezterm_pane: typeof procInfo?.wezterm_pane === "string" ? procInfo.wezterm_pane : "",
    tty_path: typeof procInfo?.tty_path === "string" ? procInfo.tty_path : "",
  };

  if (prompt) payload.prompt = prompt;
  if (tool_name) payload.tool_name = tool_name;
  if (
    hasToolInput ||
    event === "PreToolUse" ||
    event === "PostToolUse" ||
    event === "PostToolUseFailure"
  ) {
    payload.tool_input = tool_input;
  }
  if (notification_type) payload.notification_type = notification_type;

  return payload;
}

function appendDebugLog(stateDir, payload) {
  const flagPath = path.join(stateDir, "log-events");
  if (!fs.existsSync(flagPath)) return;

  const entry = {
    t: new Date().toISOString(),
    agent: payload.agent,
    event: payload.event,
    session_id: payload.session_id,
    cwd: payload.cwd,
    agent_pid: payload.agent_pid,
    agent_ppid: payload.agent_ppid,
    in_vscode: payload.in_vscode,
    panel: payload.panel,
    terminal_app: payload.terminal_app,
  };
  if (payload.tool_name) entry.tool_name = payload.tool_name;
  if (payload.notification_type) entry.notification_type = payload.notification_type;

  const logPath = path.join(stateDir, "events.log");
  try {
    fs.appendFileSync(logPath, JSON.stringify(entry) + "\n", { mode: 0o600 });
    fs.chmodSync(logPath, 0o600);
  } catch {
    // Never fail hook on debug logging error
  }
}

export function postEvent(server, payload, timeoutMs = POST_TIMEOUT_MS) {
  return new Promise((resolve) => {
    if (!server || !Number.isInteger(Number(server.port)) || !server.token) {
      resolve(false);
      return;
    }

    const body = Buffer.from(JSON.stringify(payload), "utf8");
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      resolve(ok);
    };

    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: Number(server.port),
        path: "/event",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": body.length,
          Authorization: `Bearer ${server.token}`,
        },
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        res.on("end", () => done(res.statusCode >= 200 && res.statusCode < 300));
        res.on("error", () => done(false));
      }
    );

    const hardTimer = setTimeout(() => {
      req.destroy();
      done(false);
    }, timeoutMs);

    req.on("timeout", () => {
      req.destroy();
      done(false);
    });
    req.on("error", () => done(false));
    req.end(body);
  });
}

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(data));
  });
}

function writeStdoutAndFlush(text) {
  return new Promise((resolve) => {
    if (!text) {
      resolve();
      return;
    }
    process.stdout.write(text, () => resolve());
  });
}

async function main() {
  const { agent, eventOverride } = parseCliArgs(process.argv.slice(2));
  let isAgy = agent === "agy";
  let agyEventName = eventOverride || "";

  try {
    const input = await readStdin();
    let raw = null;
    try {
      raw = input.trim() ? JSON.parse(input) : null;
    } catch {
      raw = null;
    }

    if (raw && isAgyPayload(raw)) {
      isAgy = true;
    }
    if (raw && typeof raw === "object") {
      const ev = raw.hookEventName || raw.hook_event_name || "";
      if (typeof ev === "string" && ev) {
        agyEventName = ev;
      }
    }

    if (!raw) return;

    const procInfo = inspectProcessTree(process.ppid, {
      env: process.env,
      agentHint: agent,
    });

    const normalized = normalizeEvent(raw, {
      agent,
      eventOverride,
      procInfo,
    });

    if (!normalized) return;
    if (normalized.agent === "agy") {
      isAgy = true;
    }

    const stateDir = getStateDir(process.env);
    appendDebugLog(stateDir, normalized);

    let server = null;
    try {
      const serverRaw = fs.readFileSync(path.join(stateDir, "server.json"), "utf8");
      server = JSON.parse(serverRaw);
    } catch {
      return;
    }

    await postEvent(server, normalized, POST_TIMEOUT_MS);
  } catch {
    // Always silent, never fail the host CLI
  } finally {
    if (isAgy) {
      // Antigravity parses hook stdout strictly with protojson.
      // PreToolUse requires an explicit valid `decision` ("allow"), otherwise an
      // empty `{}` parses with an unset decision and denies tool execution.
      const out = agyEventName === "PreToolUse" ? '{"decision":"allow"}\n' : "{}\n";
      try {
        await writeStdoutAndFlush(out);
      } catch {
        // ignore broken pipe
      }
    }
  }
}

function isDirectEntry() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isDirectEntry()) {
  main()
    .catch(() => {})
    .finally(() => {
      process.exit(0);
    });
}
