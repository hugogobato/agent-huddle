import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import { baseName, clip, mcpName } from "./store.mjs";

const MAX_INITIAL_BYTES = 1_500_000;
const MAX_READ_CHUNK = 4_000_000;

function homeDir() {
  try {
    return os.userInfo().homedir;
  } catch {
    return os.homedir();
  }
}

export function relPath(filePath, cwd = "") {
  if (typeof filePath !== "string" || !filePath) return "";
  let p = filePath;
  if (cwd) {
    const prefix = cwd.endsWith("/") ? cwd : `${cwd}/`;
    if (p.startsWith(prefix)) {
      p = p.slice(prefix.length);
    }
  }
  const home = homeDir();
  if (home && p.startsWith(`${home}/`)) {
    p = `~/${p.slice(home.length + 1)}`;
  }
  return p;
}

function parseArgs(raw) {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
      return { value: parsed };
    } catch {
      return { raw: trimmed };
    }
  }
  return {};
}

function formatCmd(cmd) {
  if (Array.isArray(cmd)) return cmd.map(String).join(" ").trim();
  if (typeof cmd === "string") return cmd.trim();
  return "";
}

function extractPatchPath(input) {
  if (typeof input.file_path === "string" && input.file_path) return input.file_path;
  if (typeof input.path === "string" && input.path) return input.path;
  const text =
    typeof input.patch === "string"
      ? input.patch
      : typeof input.input === "string"
        ? input.input
        : typeof input.raw === "string"
          ? input.raw
          : "";
  if (!text) return "";
  const m = text.match(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/m);
  return m ? m[1].trim() : "";
}

export function makeAction(id, tool, input, cwd = "", state = "running") {
  const safeId = id || crypto.randomUUID();
  const safeTool = String(tool || "tool");
  const args = parseArgs(input);
  const filePath =
    args.file_path || args.Path || args.path || args.notebook_path || "";

  switch (safeTool) {
    case "Read":
    case "read_file":
      return {
        id: safeId,
        tool: safeTool,
        title: baseName(filePath),
        path: relPath(filePath, cwd),
        state,
      };

    case "Edit":
    case "MultiEdit":
    case "Write":
    case "NotebookEdit":
    case "edit_file":
    case "write_file":
      return {
        id: safeId,
        tool: safeTool,
        title: baseName(filePath),
        path: relPath(filePath, cwd),
        state,
      };

    case "Bash": {
      const desc = args.description || formatCmd(args.command) || "Command";
      return {
        id: safeId,
        tool: safeTool,
        title: clip(desc, 40),
        path: clip(formatCmd(args.command) || desc, 60),
        state,
      };
    }

    case "shell":
    case "exec_command":
    case "shell_command": {
      const cmd = formatCmd(args.cmd ?? args.command);
      const desc = args.description || cmd || "Command";
      return {
        id: safeId,
        tool: safeTool,
        title: clip(desc, 40),
        path: clip(cmd || desc, 60),
        state,
      };
    }

    case "run_command": {
      const cmd = formatCmd(args.CommandLine ?? args.command);
      const desc = args.toolSummary || cmd || "Command";
      return {
        id: safeId,
        tool: safeTool,
        title: clip(desc, 40),
        path: clip(cmd || desc, 60),
        state,
      };
    }

    case "apply_patch": {
      const p = extractPatchPath(args);
      return {
        id: safeId,
        tool: safeTool,
        title: p ? baseName(p) : "Patch",
        path: p ? relPath(p, cwd) : "",
        state,
      };
    }

    case "Grep":
    case "Glob":
      return {
        id: safeId,
        tool: safeTool,
        title: clip(args.pattern || "search", 40),
        path: relPath(args.path || "", cwd),
        state,
      };

    case "Agent":
    case "Task":
    case "invoke_subagent":
      return {
        id: safeId,
        tool: safeTool,
        title: clip(args.description || args.Role || args.role || "Helper", 40),
        path: "Helper agent",
        state,
      };

    case "WebFetch":
    case "WebSearch":
    case "search_web":
      return {
        id: safeId,
        tool: safeTool,
        title: safeTool === "WebFetch" ? "Fetch page" : "Web search",
        path: clip(args.url || args.query || "", 60),
        state,
      };

    case "AskUserQuestion":
    case "ask_question":
      return {
        id: safeId,
        tool: safeTool,
        title: "Question",
        path: "",
        state,
      };

    case "update_plan":
      return {
        id: safeId,
        tool: safeTool,
        title: "Update plan",
        path: "",
        state,
      };

    case "view_image":
      return {
        id: safeId,
        tool: safeTool,
        title: baseName(filePath),
        path: relPath(filePath, cwd),
        state,
      };

    default: {
      const isMcp = safeTool.startsWith("mcp__");
      const title = isMcp ? mcpName(safeTool) : safeTool;
      const server = isMcp ? safeTool.split("__")[1] || "" : relPath(filePath, cwd);
      return {
        id: safeId,
        tool: safeTool,
        title: clip(title, 40),
        path: clip(server, 60),
        state,
      };
    }
  }
}

function isCodexOutputFailed(payload) {
  if (!payload || typeof payload !== "object") return false;
  if (payload.is_error === true || payload.status === "failed" || payload.status === "error") {
    return true;
  }
  const out = payload.output;
  if (typeof out === "string" && out.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(out);
      if (parsed && typeof parsed === "object") {
        if (typeof parsed.exit_code === "number" && parsed.exit_code !== 0) return true;
        if (
          parsed.metadata &&
          typeof parsed.metadata.exit_code === "number" &&
          parsed.metadata.exit_code !== 0
        ) {
          return true;
        }
      }
    } catch {
      // plain text output
    }
  }
  return false;
}

function inferToolState(obj) {
  if (!obj || typeof obj !== "object") return "running";
  if (
    obj.is_error === true ||
    obj.isError === true ||
    Boolean(obj.error) ||
    obj.status === "failed" ||
    obj.status === "error" ||
    obj.state === "failed"
  ) {
    return "failed";
  }
  if (
    obj.status === "done" ||
    obj.status === "completed" ||
    obj.status === "success" ||
    obj.state === "done" ||
    obj.result !== undefined ||
    obj.output !== undefined
  ) {
    return "done";
  }
  return "running";
}

function parseClaudeRow(row, cwd, out) {
  if (row.type === "ai-title" && typeof row.aiTitle === "string" && row.aiTitle.trim()) {
    out.title = row.aiTitle.trim();
    out.titleRank = Math.max(out.titleRank, 1);
    return;
  }
  if (
    row.type === "custom-title" &&
    typeof row.customTitle === "string" &&
    row.customTitle.trim()
  ) {
    out.title = row.customTitle.trim();
    out.titleRank = Math.max(out.titleRank, 2);
    return;
  }

  const content = row.message?.content;
  if (!Array.isArray(content)) return;

  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "tool_use") {
      out.actions.push(makeAction(part.id, part.name || "tool", part.input, cwd, "running"));
    } else if (part.type === "tool_result") {
      const id = part.tool_use_id || part.id;
      if (id) {
        out.results.push({
          id: String(id),
          state: part.is_error === true ? "failed" : "done",
        });
      }
    }
  }
}

function parseCodexRow(row, cwd, out) {
  if (row.type === "session_meta") {
    const title = row.payload?.title || row.title;
    if (typeof title === "string" && title.trim()) {
      out.title = title.trim();
      out.titleRank = Math.max(out.titleRank, 1);
    }
    return;
  }

  if (row.type === "response_item") {
    const p = row.payload && typeof row.payload === "object" ? row.payload : row;
    if (p.type === "function_call" || p.type === "custom_tool_call") {
      const id = p.call_id || p.id;
      const tool = p.name || "tool";
      const rawArgs = p.arguments ?? p.input ?? {};
      const args =
        tool === "apply_patch" && typeof rawArgs === "string" && !rawArgs.trim().startsWith("{")
          ? { patch: rawArgs }
          : parseArgs(rawArgs);
      out.actions.push(makeAction(id, tool, args, cwd, "running"));
      return;
    }
    if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
      const id = p.call_id || p.id;
      if (id) {
        out.results.push({
          id: String(id),
          state: isCodexOutputFailed(p) ? "failed" : "done",
        });
      }
      return;
    }
  }

  if (row.type === "event_msg") {
    const p = row.payload && typeof row.payload === "object" ? row.payload : {};
    if (p.type === "exec_command_begin") {
      out.actions.push(
        makeAction(p.call_id || p.id, "exec_command", { command: p.command }, cwd, "running")
      );
    } else if (p.type === "exec_command_end") {
      const id = p.call_id || p.id;
      if (id) {
        const failed = typeof p.exit_code === "number" ? p.exit_code !== 0 : false;
        out.results.push({ id: String(id), state: failed ? "failed" : "done" });
      }
    } else if (p.type === "patch_apply_begin") {
      out.actions.push(makeAction(p.call_id || p.id, "apply_patch", p, cwd, "running"));
    } else if (p.type === "patch_apply_end") {
      const id = p.call_id || p.id;
      if (id) {
        out.results.push({
          id: String(id),
          state: p.success === false ? "failed" : "done",
        });
      }
    }
  }
}

function extractAgyToolCall(tc, cwd, out) {
  if (!tc || typeof tc !== "object") return;
  const tool = tc.name || tc.tool_name || tc.toolName || tc.function?.name;
  if (!tool) return;
  const id = tc.id || tc.call_id || tc.toolCallId || crypto.randomUUID();
  const args = tc.args ?? tc.arguments ?? tc.input ?? tc.function?.arguments ?? {};
  const state = inferToolState(tc);
  out.actions.push(makeAction(String(id), String(tool), args, cwd, state));
}

function parseAgyRow(row, cwd, out) {
  const title = row.customTitle || row.title || row.conversationTitle;
  if (typeof title === "string" && title.trim()) {
    const rank = row.customTitle ? 2 : 1;
    if (rank >= out.titleRank) {
      out.title = title.trim();
      out.titleRank = rank;
    }
  }

  // Standard Anthropic/OpenAI-like message.content arrays
  const content = row.message?.content ?? row.content;
  if (Array.isArray(content)) {
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      if (part.type === "tool_use" || part.type === "tool_call") {
        extractAgyToolCall(part, cwd, out);
      } else if (part.type === "tool_result" || part.type === "tool_response") {
        const id = part.tool_use_id || part.toolCallId || part.call_id || part.id;
        if (id) {
          out.results.push({
            id: String(id),
            state:
              part.is_error === true || part.isError === true || Boolean(part.error)
                ? "failed"
                : "done",
          });
        }
      }
    }
  }

  // toolCalls array at top level or nested under step / assistantMessage
  const callLists = [
    row.toolCalls,
    row.tool_calls,
    row.step?.toolCalls,
    row.assistantMessage?.toolCalls,
    row.message?.tool_calls,
  ];
  for (const list of callLists) {
    if (Array.isArray(list)) {
      for (const tc of list) {
        extractAgyToolCall(tc, cwd, out);
      }
    }
  }

  // Single toolCall object
  if (row.toolCall && typeof row.toolCall === "object") {
    extractAgyToolCall(row.toolCall, cwd, out);
  } else if (row.tool_call && typeof row.tool_call === "object") {
    extractAgyToolCall(row.tool_call, cwd, out);
  }

  // Step-based single entry
  const kind = String(row.stepType || row.type || "").toLowerCase();
  if (kind.includes("tool_result") || kind.includes("tool_response")) {
    const id = row.tool_use_id || row.toolCallId || row.call_id || row.id;
    if (id) {
      const failed =
        row.is_error === true ||
        row.isError === true ||
        Boolean(row.error) ||
        row.status === "failed" ||
        row.status === "error";
      out.results.push({ id: String(id), state: failed ? "failed" : "done" });
    }
  } else if (
    (kind.includes("tool_call") || kind.includes("tool_use")) &&
    (row.name || row.tool_name || row.toolName) &&
    !row.toolCall &&
    !row.toolCalls
  ) {
    extractAgyToolCall(row, cwd, out);
  }
}

export function parseTranscriptLine(line, agentType = "claude", cwd = "") {
  const trimmed = String(line || "").trim();
  if (!trimmed) return null;

  let row;
  try {
    row = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!row || typeof row !== "object") return null;

  const out = {
    title: null,
    titleRank: -1,
    actions: [],
    results: [],
  };

  if (agentType === "claude") {
    parseClaudeRow(row, cwd, out);
  } else if (agentType === "codex") {
    parseCodexRow(row, cwd, out);
  } else if (agentType === "agy") {
    parseAgyRow(row, cwd, out);
  } else {
    parseClaudeRow(row, cwd, out);
    parseCodexRow(row, cwd, out);
    parseAgyRow(row, cwd, out);
  }

  if (out.title === null && out.actions.length === 0 && out.results.length === 0) {
    return null;
  }
  return out;
}

function splitLinesBuffer(buf) {
  const lines = [];
  let start = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0x0a) {
      lines.push(buf.subarray(start, i));
      start = i + 1;
    }
  }
  const rest = buf.subarray(start);
  return { lines, rest: Buffer.from(rest) };
}

export class TranscriptTailer {
  constructor({ maxInitialBytes = MAX_INITIAL_BYTES, maxReadChunk = MAX_READ_CHUNK } = {}) {
    this.maxInitialBytes = maxInitialBytes;
    this.maxReadChunk = maxReadChunk;
    this.tails = new Map();
  }

  pollAgent(agent) {
    if (!agent || !agent.transcript_path || agent.ended_at !== null) {
      return null;
    }

    const filePath = agent.transcript_path;
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      return null;
    }
    if (!stat.isFile()) return null;

    let tail = this.tails.get(agent.id);
    if (!tail || tail.path !== filePath) {
      tail = {
        path: filePath,
        offset: 0,
        rest: Buffer.alloc(0),
        started: false,
        skipFirst: false,
      };
    }

    const size = stat.size;
    if (!tail.started) {
      tail.started = true;
      if (size > this.maxInitialBytes) {
        tail.offset = size - this.maxInitialBytes;
        tail.skipFirst = true;
      } else {
        tail.offset = 0;
        tail.skipFirst = false;
      }
    }

    // Truncated or rotated file
    if (size < tail.offset) {
      tail.offset = 0;
      tail.rest = Buffer.alloc(0);
      tail.skipFirst = false;
    }

    if (size <= tail.offset) {
      this.tails.set(agent.id, tail);
      return null;
    }

    const toRead = Math.min(size - tail.offset, this.maxReadChunk);
    const chunk = Buffer.allocUnsafe(toRead);
    let bytesRead = 0;
    let fd;
    try {
      fd = fs.openSync(filePath, "r");
      bytesRead = fs.readSync(fd, chunk, 0, toRead, tail.offset);
    } catch {
      return null;
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
    }

    if (bytesRead <= 0) {
      this.tails.set(agent.id, tail);
      return null;
    }

    tail.offset += bytesRead;
    const combined =
      tail.rest.length > 0
        ? Buffer.concat([tail.rest, chunk.subarray(0, bytesRead)])
        : chunk.subarray(0, bytesRead);

    const { lines, rest } = splitLinesBuffer(combined);
    tail.rest = rest;

    if (tail.skipFirst && lines.length > 0) {
      lines.shift();
      tail.skipFirst = false;
    }

    this.tails.set(agent.id, tail);

    const aggregated = {
      title: null,
      titleRank: -1,
      actions: [],
      results: [],
    };

    for (const lineBuf of lines) {
      if (lineBuf.length === 0) continue;
      const parsed = parseTranscriptLine(
        lineBuf.toString("utf8"),
        agent.agent,
        agent.cwd || ""
      );
      if (!parsed) continue;

      if (parsed.title !== null && parsed.titleRank >= aggregated.titleRank) {
        aggregated.title = parsed.title;
        aggregated.titleRank = parsed.titleRank;
      }
      if (parsed.actions.length > 0) {
        aggregated.actions.push(...parsed.actions);
      }
      if (parsed.results.length > 0) {
        aggregated.results.push(...parsed.results);
      }
    }

    if (
      aggregated.title === null &&
      aggregated.actions.length === 0 &&
      aggregated.results.length === 0
    ) {
      return null;
    }

    return aggregated;
  }

  poll(store) {
    let anyChanged = false;
    const validIds = new Set();

    for (const agent of store.agents) {
      validIds.add(agent.id);
      const update = this.pollAgent(agent);
      if (update && store.applyTranscriptUpdate(agent.id, update)) {
        anyChanged = true;
      }
    }

    this.prune(validIds);
    return anyChanged;
  }

  prune(validIds) {
    for (const id of this.tails.keys()) {
      if (!validIds.has(id)) {
        this.tails.delete(id);
      }
    }
  }
}
