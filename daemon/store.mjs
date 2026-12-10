import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  MOODS,
  MOOD_PRIORITY,
  VALID_AGENTS,
  atomicWriteJson,
  defaultIsPidAlive,
  ensureStateDir,
  getStateDir,
  makeSessionKey,
} from "./protocol.mjs";

const MAX_ACTIONS = 20;
const DONE_TTL_MS = 15_000;
const CLOSE_GRACE_MS = 5_000;
const PIDLESS_TTL_MS = 2 * 60 * 60 * 1000;
const COMMAND_TTL_MS = 20_000;

const DEFAULT_NAMES = Object.freeze({
  claude: "Claude",
  codex: "Codex",
  agy: "Antigravity",
});

const TERMINAL_LABELS = Object.freeze({
  vscode: "VS Code",
  ptyxis: "Ptyxis",
  "gnome-terminal": "GNOME Terminal",
  gnome_terminal: "GNOME Terminal",
  kitty: "Kitty",
  wezterm: "WezTerm",
  alacritty: "Alacritty",
  konsole: "Konsole",
  tilix: "Tilix",
  foot: "Foot",
  ghostty: "Ghostty",
  warp: "Warp",
  tmux: "tmux",
  terminal: "Terminal",
});

export function clip(str, maxLen) {
  const s = String(str ?? "").trim();
  if (s.length <= maxLen) return s;
  return s.slice(0, Math.max(0, maxLen - 1)) + "…";
}

export function baseName(filePath) {
  if (typeof filePath !== "string" || !filePath.trim()) return "a file";
  const cleaned = filePath.replace(/\/+$/, "");
  const parts = cleaned.split("/").filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : "a file";
}

export function projectFromCwd(cwd) {
  if (typeof cwd !== "string" || !cwd.trim()) return "";
  const cleaned = cwd.replace(/\/+$/, "");
  if (!cleaned) return "/";
  return path.basename(cleaned);
}

export function computeHostLabel(inVscode, panel, terminalApp) {
  if (inVscode || panel) return "VS Code";
  const key = String(terminalApp || "").trim().toLowerCase();
  if (!key) return "Terminal";
  if (TERMINAL_LABELS[key]) return TERMINAL_LABELS[key];
  return key.charAt(0).toUpperCase() + key.slice(1);
}

/**
 * First meaningful line typed by the user (skipping injected XML/markdown blocks).
 */
export function firstLine(prompt) {
  const lines = String(prompt ?? "")
    .split("\n")
    .map((l) => l.trim());
  return (
    lines.find((l) => l && !l.startsWith("<") && !l.startsWith("#")) ??
    lines.find(Boolean) ??
    String(prompt ?? "").trim()
  );
}

/**
 * "/review auth flow" -> "Review · auth flow", or null if prompt is not a slash command.
 */
export function skillName(prompt) {
  const line = firstLine(prompt);
  const match = line.match(/^\/([A-Za-z0-9][A-Za-z0-9:_-]*)(?:\s+(.*))?$/);
  if (!match) return null;
  const cmdPart = match[1].split(":").pop() || match[1];
  const label = cmdPart
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
  const rest = (match[2] || "").trim();
  if (!rest) return label;
  const words = rest.split(/\s+/).slice(0, 4).join(" ");
  return `${label} · ${clip(words, 24)}`;
}

export function nameForPrompt(prompt) {
  const line = firstLine(prompt);
  const words = line.split(/\s+/).filter(Boolean).slice(0, 5).join(" ");
  return clip(words || "Session", 30);
}

/**
 * mcp__github__create_issue -> "github · create issue"
 */
export function mcpName(toolName) {
  const parts = String(toolName || "").split("__").slice(1);
  if (parts.length === 0) return String(toolName || "tool");
  const server = parts[0].replace(/^claude_ai_/, "").replace(/_/g, " ");
  const tool = parts.slice(1).join(" ").replace(/_/g, " ");
  return tool ? `${server} · ${tool}` : server;
}

function formatCommand(cmd) {
  if (Array.isArray(cmd)) {
    const joined = cmd.map(String).join(" ").trim();
    return joined;
  }
  if (typeof cmd === "string") {
    return cmd.trim();
  }
  return "";
}

function extractPatchFile(input) {
  if (!input || typeof input !== "object") return "";
  if (typeof input.file_path === "string" && input.file_path) return input.file_path;
  if (typeof input.path === "string" && input.path) return input.path;
  const raw =
    typeof input.patch === "string"
      ? input.patch
      : typeof input.input === "string"
        ? input.input
        : "";
  if (!raw) return "";
  const m = raw.match(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/m);
  return m ? m[1].trim() : "";
}

export function toolLabel(toolName) {
  const t = String(toolName || "");
  if (!t) return "tool";
  if (t.startsWith("mcp__")) return mcpName(t);
  return t;
}

/**
 * Human-friendly status string for PreToolUse across Claude Code, Codex CLI, and Agy.
 */
export function describeTool(toolName, toolInput) {
  const tool = String(toolName || "");
  const input = toolInput && typeof toolInput === "object" ? toolInput : {};

  switch (tool) {
    // Question tools
    case "AskUserQuestion":
    case "ask_question":
      return "has a question for you";

    // Claude Code tools
    case "Bash":
      return clip(input.description || formatCommand(input.command) || "running a command", 60);
    case "Edit":
    case "Write":
    case "MultiEdit":
    case "NotebookEdit":
      return `editing ${baseName(input.file_path || input.notebook_path)}`;
    case "Read":
      return `reading ${baseName(input.file_path)}`;
    case "Grep":
    case "Glob":
      return input.pattern ? `searching ${clip(input.pattern, 40)}` : "searching files";
    case "Skill":
      return `running ${input.skill || "a skill"}`;
    case "Agent":
    case "Task":
      return `helper: ${clip(input.description || "working", 40)}`;
    case "WebFetch":
    case "WebSearch":
      return "browsing the web";

    // Codex CLI tools
    case "shell":
    case "exec_command":
    case "shell_command": {
      const cmd = input.description || formatCommand(input.cmd ?? input.command);
      return clip(cmd || "running a command", 60);
    }
    case "apply_patch": {
      const file = extractPatchFile(input);
      return file ? `patching ${baseName(file)}` : "applying patch";
    }
    case "update_plan":
      return "updating plan";
    case "view_image":
      return `viewing ${baseName(input.path || input.file_path)}`;
    case "write_stdin":
      return "interacting with terminal";

    // Antigravity (agy) tools
    case "run_command":
      return clip(
        input.toolSummary || formatCommand(input.CommandLine ?? input.command) || "running a command",
        60
      );
    case "edit_file":
      return `editing ${baseName(input.Path || input.path || input.file_path)}`;
    case "write_file":
      return `writing ${baseName(input.Path || input.path || input.file_path)}`;
    case "read_file":
      return `reading ${baseName(input.Path || input.path || input.file_path)}`;
    case "search_web":
      return input.query ? `searching web: ${clip(input.query, 40)}` : "searching the web";
    case "invoke_subagent":
      return `helper: ${clip(input.Role || input.role || input.TypeName || "working", 40)}`;
    case "manage_task":
      return "checking background task";

    default: {
      if (!tool) return "working…";
      const lower = tool.toLowerCase();
      if (lower.includes("firecrawl") || lower.includes("chrome")) {
        return "browsing the web";
      }
      return `using ${toolLabel(tool)}`;
    }
  }
}

function normalizeAgent(raw) {
  const s = String(raw || "claude").trim().toLowerCase();
  return VALID_AGENTS.includes(s) ? s : "claude";
}

function sanitizePidList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    const n = Number(item);
    if (Number.isInteger(n) && n > 0) out.push(n);
  }
  return out;
}

export class Store {
  constructor({ stateDir, isPidAlive = defaultIsPidAlive } = {}) {
    this.stateDir = stateDir || getStateDir();
    this.isPidAlive = isPidAlive;
    this.agents = [];
  }

  _getOrCreate(agentType, sessionId, now) {
    const key = makeSessionKey(agentType, sessionId);
    let existing = this.agents.find((a) => a.id === key);
    if (existing) return existing;

    existing = {
      id: key,
      session_id: sessionId,
      agent: agentType,
      name: DEFAULT_NAMES[agentType] || "Agent",
      named: false,
      title_rank: 0,
      seen: false,
      project: "",
      cwd: "",
      mood: MOODS.IDLE,
      detail: "starting up",
      helpers: 0,
      in_vscode: false,
      panel: false,
      terminal_app: "terminal",
      host_label: "Terminal",
      agent_pid: 0,
      agent_ppid: 0,
      ancestor_pids: [],
      tmux_pane: "",
      kitty_window_id: "",
      wezterm_pane: "",
      tty_path: "",
      transcript_path: null,
      last_seen: now,
      ended_at: null,
      closing_at: null,
      actions: [],
    };
    this.agents.push(existing);
    return existing;
  }

  findAgent(idOrSessionId) {
    if (!idOrSessionId || typeof idOrSessionId !== "string") return null;
    return (
      this.agents.find((a) => a.id === idOrSessionId) ||
      this.agents.find((a) => a.session_id === idOrSessionId) ||
      null
    );
  }

  _findAgentIndex(idOrSessionId) {
    if (!idOrSessionId || typeof idOrSessionId !== "string") return -1;
    const exact = this.agents.findIndex((a) => a.id === idOrSessionId);
    if (exact >= 0) return exact;
    return this.agents.findIndex((a) => a.session_id === idOrSessionId);
  }

  handleEvent(payload, now = Date.now()) {
    if (!payload || typeof payload !== "object") {
      return { ok: false, error: "invalid_payload" };
    }
    const sessionId = typeof payload.session_id === "string" ? payload.session_id.trim() : "";
    if (!sessionId) {
      return { ok: false, error: "missing_session_id" };
    }

    const agentType = normalizeAgent(payload.agent);
    const event = String(payload.event || payload.hook_event_name || "").trim();
    const a = this._getOrCreate(agentType, sessionId, now);

    a.last_seen = now;
    if (event !== "SessionEnd") {
      a.ended_at = null;
      a.closing_at = null;
    }

    const pid = Number(payload.agent_pid ?? payload.claude_pid);
    if (Number.isInteger(pid) && pid > 0) a.agent_pid = pid;

    const ppid = Number(payload.agent_ppid ?? payload.claude_ppid);
    if (Number.isInteger(ppid) && ppid > 0) a.agent_ppid = ppid;

    const ancestors = sanitizePidList(payload.ancestor_pids);
    if (ancestors.length > 0) a.ancestor_pids = ancestors;

    if (typeof payload.in_vscode === "boolean") a.in_vscode = payload.in_vscode;
    if (typeof payload.panel === "boolean") a.panel = payload.panel;
    if (typeof payload.terminal_app === "string" && payload.terminal_app.trim()) {
      a.terminal_app = payload.terminal_app.trim().toLowerCase();
      if (a.terminal_app === "vscode") a.in_vscode = true;
    }
    a.host_label = computeHostLabel(a.in_vscode, a.panel, a.terminal_app);

    if (typeof payload.tmux_pane === "string" && payload.tmux_pane) {
      a.tmux_pane = payload.tmux_pane;
    }
    if (typeof payload.kitty_window_id === "string" && payload.kitty_window_id) {
      a.kitty_window_id = payload.kitty_window_id;
    }
    if (typeof payload.wezterm_pane === "string" && payload.wezterm_pane) {
      a.wezterm_pane = payload.wezterm_pane;
    }
    if (typeof payload.tty_path === "string" && /^\/dev\/pts\/\d+$/.test(payload.tty_path.trim())) {
      a.tty_path = payload.tty_path.trim();
    }
    if (typeof payload.transcript_path === "string" && payload.transcript_path.trim()) {
      a.transcript_path = payload.transcript_path.trim();
    }
    if (typeof payload.cwd === "string" && payload.cwd.trim() && !a.cwd) {
      a.cwd = payload.cwd.trim();
      a.project = projectFromCwd(a.cwd);
    }

    switch (event) {
      case "SessionStart":
        a.seen = true;
        a.mood = MOODS.IDLE;
        a.detail = "ready";
        break;

      case "UserPromptSubmit":
        a.seen = true;
        if (!a.named && typeof payload.prompt === "string" && payload.prompt.trim()) {
          a.named = true;
          const skill = skillName(payload.prompt);
          if (skill) {
            a.name = skill;
            a.title_rank = 3;
          } else if (a.title_rank === 0) {
            a.name = nameForPrompt(payload.prompt);
          }
        }
        a.mood = MOODS.WORKING;
        a.detail = "thinking…";
        break;

      case "PreToolUse": {
        a.seen = true;
        const tool = String(payload.tool_name || "");
        if (tool === "AskUserQuestion" || tool === "ask_question") {
          a.mood = MOODS.NEEDS_YOU;
          a.detail = "has a question for you";
        } else {
          a.mood = MOODS.WORKING;
          a.detail = describeTool(tool, payload.tool_input);
        }
        break;
      }

      case "PostToolUse":
        a.seen = true;
        if (a.mood === MOODS.NEEDS_YOU) {
          a.mood = MOODS.WORKING;
          a.detail = "answered · back to work";
        } else if (a.mood === MOODS.IDLE) {
          a.mood = MOODS.WORKING;
          a.detail = "working…";
        }
        break;

      case "PostToolUseFailure": {
        a.seen = true;
        if (a.mood === MOODS.NEEDS_YOU || a.mood === MOODS.IDLE) {
          a.mood = MOODS.WORKING;
        }
        const label = payload.tool_name ? toolLabel(payload.tool_name) : "";
        a.detail = label ? `${label} failed` : "tool failed";
        break;
      }

      case "Notification": {
        a.seen = true;
        const ntype = String(payload.notification_type || "");
        if (ntype === "elicitation_dialog" || ntype === "agent_needs_input") {
          a.mood = MOODS.NEEDS_YOU;
          a.detail = `has a question for you in ${a.host_label}`;
        } else if (ntype === "permission_prompt") {
          a.mood = MOODS.NEEDS_YOU;
          a.detail = `needs permission · answer in ${a.host_label}`;
        }
        break;
      }

      case "SubagentStart":
        a.seen = true;
        a.helpers += 1;
        break;

      case "SubagentStop":
        a.helpers = Math.max(0, a.helpers - 1);
        break;

      case "Stop":
        a.seen = true;
        a.helpers = 0;
        a.mood = MOODS.IDLE;
        a.detail = "done · waiting for you";
        break;

      case "SessionEnd":
        a.mood = MOODS.DONE;
        a.detail = "session closed";
        a.ended_at = now;
        break;

      default:
        break;
    }

    return { ok: true, id: a.id };
  }

  applyTranscriptUpdate(agentId, update) {
    if (!update) return false;
    const a = this.agents.find((item) => item.id === agentId);
    if (!a) return false;

    let changed = false;

    if (
      typeof update.title === "string" &&
      update.title.trim() &&
      Number.isFinite(update.titleRank) &&
      update.titleRank >= a.title_rank
    ) {
      const nextTitle = update.title.trim();
      if (a.name !== nextTitle || a.title_rank !== update.titleRank) {
        a.name = nextTitle;
        a.title_rank = update.titleRank;
        changed = true;
      }
    }

    if (Array.isArray(update.actions) && update.actions.length > 0) {
      for (const act of update.actions) {
        if (!act || !act.id) continue;
        const existingIdx = a.actions.findIndex((x) => x.id === act.id);
        if (existingIdx >= 0) {
          a.actions[existingIdx] = {
            ...a.actions[existingIdx],
            ...act,
          };
        } else {
          a.actions.push({
            id: act.id,
            tool: act.tool || "tool",
            title: act.title || act.tool || "tool",
            path: act.path || "",
            state: act.state || "running",
          });
        }
        changed = true;
      }
      if (a.actions.length > MAX_ACTIONS) {
        a.actions = a.actions.slice(-MAX_ACTIONS);
      }
    }

    if (Array.isArray(update.results) && update.results.length > 0) {
      for (const res of update.results) {
        if (!res || !res.id) continue;
        for (let i = a.actions.length - 1; i >= 0; i -= 1) {
          if (a.actions[i].id === res.id) {
            const nextState = res.state === "failed" ? "failed" : "done";
            if (a.actions[i].state !== nextState) {
              a.actions[i].state = nextState;
              changed = true;
            }
            break;
          }
        }
      }
    }

    if (changed) {
      a.seen = true;
    }
    return changed;
  }

  shownAgents() {
    return this.agents
      .filter((a) => a.seen)
      .slice()
      .sort((x, y) => {
        const px = MOOD_PRIORITY[x.mood] ?? 99;
        const py = MOOD_PRIORITY[y.mood] ?? 99;
        return px - py;
      });
  }

  _writeCommandFile(subdir, payload, now) {
    ensureStateDir(this.stateDir);
    const dir = path.join(this.stateDir, subdir);
    const rand = crypto.randomInt(1000, 10000);
    const filePath = path.join(dir, `${now}-${rand}.json`);
    atomicWriteJson(filePath, payload, 0o600);
    return filePath;
  }

  focus(idOrSessionId, now = Date.now()) {
    const a = this.findAgent(idOrSessionId);
    if (!a) {
      return { ok: false, error: "not_found" };
    }

    const at = Math.floor(now / 1000);
    let commandFile = null;

    if (a.in_vscode || a.panel) {
      const vsCmd = {
        action: "focus",
        agent: a.agent,
        session_id: a.session_id,
        claude_pid: a.agent_pid,
        claude_ppid: a.agent_ppid,
        agent_pid: a.agent_pid,
        agent_ppid: a.agent_ppid,
        ancestor_pids: [...a.ancestor_pids],
        cwd: a.cwd,
        panel: a.panel,
        at,
      };
      commandFile = this._writeCommandFile("commands", vsCmd, now);
    }

    const wmCommand = {
      action: "focus",
      agent: a.agent,
      in_vscode: a.in_vscode,
      terminal_app: a.terminal_app,
      cwd: a.cwd,
      project: a.project,
      agent_pid: a.agent_pid,
      ancestor_pids: [...a.ancestor_pids],
      tmux_pane: a.tmux_pane,
      kitty_window_id: a.kitty_window_id,
      wezterm_pane: a.wezterm_pane,
      tty_path: a.tty_path,
      at,
    };
    const wmCommandFile = this._writeCommandFile("wm-commands", wmCommand, now);

    return {
      ok: true,
      agent: a,
      commandFile,
      wmCommandFile,
      wmCommand,
    };
  }

  close(idOrSessionId, now = Date.now(), isPidAlive = this.isPidAlive) {
    const idx = this._findAgentIndex(idOrSessionId);
    if (idx < 0) {
      return { ok: false, error: "not_found" };
    }

    const a = this.agents[idx];
    const isVsCodeSession = a.in_vscode || a.panel;
    const confirmedDead = !a.panel && a.agent_pid > 0 && !isPidAlive(a.agent_pid);

    if (a.ended_at !== null || !isVsCodeSession || confirmedDead) {
      this.agents.splice(idx, 1);
      return { ok: true, removed: true, commandFile: null };
    }

    const at = Math.floor(now / 1000);
    const closeCmd = {
      action: "close",
      agent: a.agent,
      session_id: a.session_id,
      claude_pid: a.agent_pid,
      claude_ppid: a.agent_ppid,
      agent_pid: a.agent_pid,
      agent_ppid: a.agent_ppid,
      ancestor_pids: [...a.ancestor_pids],
      cwd: a.cwd,
      panel: a.panel,
      at,
    };
    if (a.title_rank === 1 || a.title_rank === 2) {
      closeCmd.title = a.name;
    }

    const commandFile = this._writeCommandFile("commands", closeCmd, now);
    a.detail = "closing…";
    a.closing_at = now;

    return { ok: true, removed: false, commandFile };
  }

  tidy(now = Date.now(), isPidAlive = this.isPidAlive) {
    let changed = false;

    for (const a of this.agents) {
      if (a.ended_at === null && a.agent_pid > 0 && !isPidAlive(a.agent_pid)) {
        a.mood = MOODS.DONE;
        a.detail = "session closed";
        a.ended_at = now;
        changed = true;
      }
    }

    const beforeCount = this.agents.length;
    this.agents = this.agents.filter((a) => {
      if (a.closing_at !== null) {
        const pidDead = a.agent_pid > 0 && !isPidAlive(a.agent_pid);
        if (pidDead || now - a.closing_at >= CLOSE_GRACE_MS) {
          return false;
        }
      }
      if (a.ended_at !== null) {
        return now - a.ended_at <= DONE_TTL_MS;
      }
      if (a.agent_pid === 0 && now - a.last_seen > PIDLESS_TTL_MS) {
        return false;
      }
      return true;
    });

    if (this.agents.length !== beforeCount) {
      changed = true;
    }

    this._sweepCommandDir(path.join(this.stateDir, "commands"), now);
    this._sweepCommandDir(path.join(this.stateDir, "wm-commands"), now);

    return changed;
  }

  _sweepCommandDir(dirPath, now) {
    let entries;
    try {
      entries = fs.readdirSync(dirPath);
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry);
      try {
        const stat = fs.statSync(fullPath);
        if (now - stat.mtimeMs > COMMAND_TTL_MS) {
          fs.unlinkSync(fullPath);
        }
      } catch {
        // file may already have been claimed or removed
      }
    }
  }

  snapshot(meta = {}) {
    const shown = this.shownAgents();
    const counts = {
      total: shown.length,
      working: 0,
      needs_you: 0,
      idle: 0,
    };

    for (const a of shown) {
      if (a.mood === MOODS.WORKING) counts.working += 1;
      else if (a.mood === MOODS.NEEDS_YOU) counts.needs_you += 1;
      else if (a.mood === MOODS.IDLE) counts.idle += 1;
    }

    return {
      updated_at: new Date(meta.now ?? Date.now()).toISOString(),
      daemon_pid: meta.daemon_pid ?? process.pid,
      port: meta.port ?? 0,
      counts,
      agents: shown.map((a) => ({
        id: a.id,
        session_id: a.session_id,
        agent: a.agent,
        name: a.name,
        project: a.project,
        cwd: a.cwd,
        mood: a.mood,
        detail: a.detail,
        helpers: a.helpers,
        in_vscode: a.in_vscode,
        panel: a.panel,
        terminal_app: a.terminal_app,
        host_label: a.host_label,
        agent_pid: a.agent_pid,
        agent_ppid: a.agent_ppid,
        ancestor_pids: [...a.ancestor_pids],
        tty_path: a.tty_path,
        last_seen: a.last_seen,
        ended_at: a.ended_at,
        actions: a.actions.slice(-MAX_ACTIONS).map((act) => ({
          id: act.id,
          tool: act.tool,
          title: act.title,
          path: act.path,
          state: act.state,
        })),
      })),
    };
  }
}
