#!/usr/bin/env node
// Idempotent multi-agent hook manager for Agent Huddle on Linux.
// Safely adds, removes, or inspects Agent Huddle hooks for:
//   - Claude Code (~/.claude/settings.json)
//   - Codex CLI (~/.codex/hooks.json)
//   - Antigravity (~/.gemini/config/hooks.json + ~/.local/share/agy-profiles/*/home/.gemini/config/hooks.json)
// Never modifies or removes other hooks (e.g., ai-memory), plugins, or unrelated settings.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const HOOK_MARKER = ".agent-huddle/hook";
export const AGY_GROUP_KEY = "agent-huddle";

export const CLAUDE_EVENTS = Object.freeze([
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "Notification",
  "Stop",
  "SubagentStart",
  "SubagentStop",
  "SessionEnd",
]);

export const CODEX_EVENTS = Object.freeze([
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "Notification",
  "Stop",
  "Interrupt",
  "SubagentStart",
  "SubagentStop",
  "SessionEnd",
]);

export const AGY_GROUPED_EVENTS = Object.freeze(["PreToolUse", "PostToolUse"]);
export const AGY_FLAT_EVENTS = Object.freeze(["SessionStart", "PreInvocation", "Stop"]);
export const AGY_EVENTS = Object.freeze([...AGY_GROUPED_EVENTS, ...AGY_FLAT_EVENTS]);

const VALID_MODES = new Set(["add", "remove", "status"]);
const VALID_TARGETS = new Set(["all", "claude", "codex", "agy"]);

function quoteShellArg(arg) {
  const s = String(arg);
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(s)) {
    return s;
  }
  return `"${s.replace(/(["\\$`])/g, "\\$1")}"`;
}

export function buildHookCommand(nodeBin, hookPath, agent) {
  return `${quoteShellArg(nodeBin)} ${quoteShellArg(hookPath)} --agent ${agent}`;
}

export function isAgentHuddleCommand(cmd, hookPath = "") {
  if (typeof cmd !== "string") return false;
  if (cmd.includes(HOOK_MARKER)) return true;
  if (hookPath && cmd.includes(hookPath)) return true;
  return false;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cloneDoc(doc) {
  if (!isPlainObject(doc)) return {};
  return structuredClone(doc);
}

function updateGroupedHooksDoc(doc, mode, eventsList, { command, hookPath = "" } = {}) {
  const next = cloneDoc(doc);
  const existingHooks = isPlainObject(next.hooks) ? next.hooks : {};
  const hooks = isPlainObject(next.hooks) ? next.hooks : {};

  let removed = 0;
  const existingEvents = [];

  for (const [eventName, groups] of Object.entries(existingHooks)) {
    if (!Array.isArray(groups)) continue;
    let foundInEvent = false;
    const keptGroups = [];

    for (const group of groups) {
      if (!isPlainObject(group) || !Array.isArray(group.hooks)) {
        keptGroups.push(group);
        continue;
      }
      const keptInner = [];
      for (const h of group.hooks) {
        if (isAgentHuddleCommand(h?.command, hookPath)) {
          foundInEvent = true;
          removed += 1;
        } else {
          keptInner.push(h);
        }
      }
      if (keptInner.length > 0) {
        keptGroups.push({ ...group, hooks: keptInner });
      }
    }

    if (foundInEvent) {
      existingEvents.push(eventName);
    }

    if (mode !== "status") {
      if (keptGroups.length > 0) {
        hooks[eventName] = keptGroups;
      } else {
        delete hooks[eventName];
      }
    }
  }

  if (mode === "status") {
    return {
      next,
      removed: 0,
      added: 0,
      existingCount: removed,
      installed: removed > 0,
      events: existingEvents,
      changed: false,
    };
  }

  let added = 0;
  if (mode === "add") {
    if (!command) {
      throw new Error("Hook command is required for add mode");
    }
    for (const eventName of eventsList) {
      if (!Array.isArray(hooks[eventName])) {
        hooks[eventName] = [];
      }
      hooks[eventName].push({
        matcher: "",
        hooks: [
          {
            type: "command",
            command,
            timeout: 5,
          },
        ],
      });
      added += 1;
    }
  }

  if (Object.keys(hooks).length > 0) {
    next.hooks = hooks;
  } else {
    delete next.hooks;
  }

  const finalEvents = mode === "add" ? [...eventsList] : [];
  const changed = JSON.stringify(doc || {}) !== JSON.stringify(next);

  return {
    next,
    removed,
    added,
    existingCount: removed,
    installed: mode === "add",
    events: finalEvents,
    changed,
  };
}

/**
 * Pure updater for Claude Code (~/.claude/settings.json).
 */
export function updateClaudeSettings(settings, mode, { command, hookPath = "" } = {}) {
  return updateGroupedHooksDoc(settings, mode, CLAUDE_EVENTS, { command, hookPath });
}

/**
 * Pure updater for Codex CLI (~/.codex/hooks.json).
 */
export function updateCodexHooks(doc, mode, { command, hookPath = "" } = {}) {
  return updateGroupedHooksDoc(doc, mode, CODEX_EVENTS, { command, hookPath });
}

function countAgyGroupEntries(groupObj) {
  if (!isPlainObject(groupObj)) return { count: 0, events: [] };
  let count = 0;
  const events = [];
  for (const [eventName, list] of Object.entries(groupObj)) {
    if (!Array.isArray(list) || list.length === 0) continue;
    let eventCount = 0;
    for (const item of list) {
      if (isPlainObject(item) && Array.isArray(item.hooks)) {
        eventCount += item.hooks.length;
      } else if (isPlainObject(item) && typeof item.command === "string") {
        eventCount += 1;
      }
    }
    if (eventCount > 0) {
      count += eventCount;
      events.push(eventName);
    }
  }
  return { count, events };
}

/**
 * Pure updater for Antigravity (~/.gemini/config/hooks.json and agy-profiles).
 * Manages ONLY top-level doc["agent-huddle"], leaving doc["ai-memory"] and all other keys untouched.
 */
export function updateAgyHooks(doc, mode, { command } = {}) {
  const next = cloneDoc(doc);
  const hadKey = Object.prototype.hasOwnProperty.call(next, AGY_GROUP_KEY);
  const existing = countAgyGroupEntries(next[AGY_GROUP_KEY]);

  if (mode === "status") {
    return {
      next,
      removed: 0,
      added: 0,
      existingCount: existing.count,
      installed: hadKey && existing.count > 0,
      events: existing.events,
      changed: false,
    };
  }

  const removed = hadKey ? Math.max(existing.count, 1) : 0;
  let added = 0;

  if (mode === "remove") {
    delete next[AGY_GROUP_KEY];
  } else if (mode === "add") {
    if (!command) {
      throw new Error("Hook command is required for add mode");
    }
    const agyBlock = {};
    for (const eventName of AGY_GROUPED_EVENTS) {
      agyBlock[eventName] = [
        {
          matcher: "",
          hooks: [
            {
              type: "command",
              command,
              timeout: 5,
            },
          ],
        },
      ];
      added += 1;
    }
    for (const eventName of AGY_FLAT_EVENTS) {
      agyBlock[eventName] = [
        {
          type: "command",
          command,
          timeout: 5,
        },
      ];
      added += 1;
    }
    next[AGY_GROUP_KEY] = agyBlock;
  }

  const finalEvents = mode === "add" ? [...AGY_EVENTS] : [];
  const changed = JSON.stringify(doc || {}) !== JSON.stringify(next);

  return {
    next,
    removed,
    added,
    existingCount: existing.count,
    installed: mode === "add",
    events: finalEvents,
    changed,
  };
}

function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * Discover all Antigravity hooks.json files:
 *   - <realHome>/.gemini/config/hooks.json
 *   - <realHome>/.local/share/agy-profiles/<profile>/home/.gemini/config/hooks.json
 *     (for every discovered profile whose .gemini/config directory exists)
 * Deduplicates symlinks pointing to the same real directory or file.
 */
export function discoverAgyHookFiles(realHome = os.userInfo().homedir) {
  const results = [];
  const seenFiles = new Set();
  const seenConfigDirs = new Set();

  const primaryConfigDir = path.join(realHome, ".gemini", "config");
  const primaryHookFile = path.join(primaryConfigDir, "hooks.json");
  results.push(primaryHookFile);
  if (fs.existsSync(primaryConfigDir)) {
    seenConfigDirs.add(safeRealpath(primaryConfigDir));
  }
  if (fs.existsSync(primaryHookFile)) {
    seenFiles.add(safeRealpath(primaryHookFile));
  }

  const profilesRoot = path.join(realHome, ".local", "share", "agy-profiles");
  let entries = [];
  try {
    entries = fs.readdirSync(profilesRoot, { withFileTypes: true });
  } catch {
    return results;
  }

  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const profileDir = path.join(profilesRoot, entry.name);
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      try {
        isDir = fs.statSync(profileDir).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) continue;

    const configDir = path.join(profileDir, "home", ".gemini", "config");
    let configDirIsDir = false;
    try {
      configDirIsDir = fs.statSync(configDir).isDirectory();
    } catch {
      configDirIsDir = false;
    }
    if (!configDirIsDir) continue;

    const realConfigDir = safeRealpath(configDir);
    if (seenConfigDirs.has(realConfigDir)) continue;

    const hookFile = path.join(configDir, "hooks.json");
    if (fs.existsSync(hookFile)) {
      const realFile = safeRealpath(hookFile);
      if (seenFiles.has(realFile)) continue;
      seenFiles.add(realFile);
    }

    seenConfigDirs.add(realConfigDir);
    results.push(hookFile);
  }

  return results;
}

function atomicWriteFile(filePath, content, mode = 0o600) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });

  const base = path.basename(filePath);
  const rand = crypto.randomBytes(6).toString("hex");
  const tmpPath = path.join(dir, `.${base}.${process.pid}.${rand}.tmp`);
  const buf = Buffer.from(content, "utf8");

  let fd;
  try {
    fd = fs.openSync(
      tmpPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
      mode
    );
    fs.writeFileSync(fd, buf);
    fs.closeSync(fd);
    fd = undefined;
    fs.chmodSync(tmpPath, mode);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

function processTargetFile({ target, filePath, mode, updater, command, hookPath, dryRun }) {
  const exists = fs.existsSync(filePath);
  let raw = "";
  let doc = {};
  let fileMode = 0o600;

  if (exists) {
    const stat = fs.statSync(filePath);
    fileMode = stat.mode & 0o777;
    raw = fs.readFileSync(filePath, "utf8");
    if (raw.trim()) {
      try {
        doc = JSON.parse(raw);
      } catch (err) {
        throw new Error(`${filePath} is not valid JSON (${err.message}); nothing was changed.`);
      }
      if (!isPlainObject(doc)) {
        throw new Error(`${filePath} is not a JSON object; nothing was changed.`);
      }
    }
  } else if (mode === "status" || mode === "remove") {
    return {
      target,
      path: filePath,
      exists: false,
      installed: false,
      removed: 0,
      added: 0,
      events: [],
      changed: false,
      backedUp: false,
      dryRun,
    };
  }

  const res = updater(doc, mode, { command, hookPath });
  const backupPath = `${filePath}.agent-huddle-backup`;
  let backedUp = false;

  if (mode === "add") {
    const shouldBackup = exists && raw.trim().length > 0 && res.removed === 0 && !fs.existsSync(backupPath);
    if (shouldBackup) {
      backedUp = true;
      if (!dryRun) {
        atomicWriteFile(backupPath, raw, fileMode);
      }
    }
    if (!dryRun && (!exists || res.changed)) {
      atomicWriteFile(filePath, JSON.stringify(res.next, null, 2) + "\n", fileMode);
    }
  } else if (mode === "remove") {
    if (!dryRun && res.removed > 0) {
      atomicWriteFile(filePath, JSON.stringify(res.next, null, 2) + "\n", fileMode);
      fs.rmSync(backupPath, { force: true });
    }
  }

  return {
    target,
    path: filePath,
    exists: mode === "add" ? (dryRun ? exists : true) : exists,
    installed: res.installed,
    removed: res.removed,
    added: res.added,
    events: res.events,
    changed: res.changed || (mode === "add" && !exists),
    backedUp,
    dryRun,
  };
}

/**
 * Execute add, remove, or status across selected targets.
 */
export function manageHooks({
  mode = "status",
  target = "all",
  nodeBin = process.execPath,
  hookPath = null,
  dryRun = false,
  realHome = os.userInfo().homedir,
} = {}) {
  if (!VALID_MODES.has(mode)) {
    throw new Error(`Invalid mode "${mode}". Expected one of: add, remove, status`);
  }
  if (!VALID_TARGETS.has(target)) {
    throw new Error(`Invalid target "${target}". Expected one of: all, claude, codex, agy`);
  }

  const resolvedHookPath = hookPath || path.join(realHome, ".agent-huddle", "hook.mjs");
  const results = [];

  if (target === "all" || target === "claude") {
    results.push(
      processTargetFile({
        target: "claude",
        filePath: path.join(realHome, ".claude", "settings.json"),
        mode,
        updater: updateClaudeSettings,
        command: buildHookCommand(nodeBin, resolvedHookPath, "claude"),
        hookPath: resolvedHookPath,
        dryRun,
      })
    );
  }

  if (target === "all" || target === "codex") {
    results.push(
      processTargetFile({
        target: "codex",
        filePath: path.join(realHome, ".codex", "hooks.json"),
        mode,
        updater: updateCodexHooks,
        command: buildHookCommand(nodeBin, resolvedHookPath, "codex"),
        hookPath: resolvedHookPath,
        dryRun,
      })
    );
  }

  if (target === "all" || target === "agy") {
    const agyFiles = discoverAgyHookFiles(realHome);
    const agyCommand = buildHookCommand(nodeBin, resolvedHookPath, "agy");
    for (const filePath of agyFiles) {
      results.push(
        processTargetFile({
          target: "agy",
          filePath,
          mode,
          updater: updateAgyHooks,
          command: agyCommand,
          hookPath: resolvedHookPath,
          dryRun,
        })
      );
    }
  }

  return {
    mode,
    target,
    dryRun,
    realHome,
    nodeBin,
    hookPath: resolvedHookPath,
    results,
  };
}

export function parseManageArgs(argv = process.argv.slice(2)) {
  let mode = null;
  let target = "all";
  let nodeBin = process.execPath;
  let hookPath = null;
  let dryRun = false;
  let realHome = os.userInfo().homedir;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("-") && !mode) {
      mode = arg;
    } else if (arg === "--target" && i + 1 < argv.length) {
      target = argv[++i];
    } else if (arg.startsWith("--target=")) {
      target = arg.slice("--target=".length);
    } else if (arg === "--node" && i + 1 < argv.length) {
      nodeBin = argv[++i];
    } else if (arg.startsWith("--node=")) {
      nodeBin = arg.slice("--node=".length);
    } else if (arg === "--hook" && i + 1 < argv.length) {
      hookPath = argv[++i];
    } else if (arg.startsWith("--hook=")) {
      hookPath = arg.slice("--hook=".length);
    } else if (arg === "--real-home" && i + 1 < argv.length) {
      realHome = argv[++i];
    } else if (arg.startsWith("--real-home=")) {
      realHome = arg.slice("--real-home=".length);
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { mode, target, nodeBin, hookPath, dryRun, realHome };
}

function formatSummaryLine(r, mode) {
  const prefix = r.dryRun ? "[dry-run] " : "";
  if (mode === "status") {
    if (!r.exists) return `${r.target}: missing (${r.path})`;
    if (!r.installed) return `${r.target}: not installed (${r.path})`;
    return `${r.target}: installed (${r.events.length} events) (${r.path})`;
  }
  if (mode === "add") {
    const backupNote = r.backedUp ? " [backup saved]" : "";
    return `${prefix}${r.target}: added ${r.added} events -> ${r.path}${backupNote}`;
  }
  if (!r.exists) {
    return `${prefix}${r.target}: skipped (missing) ${r.path}`;
  }
  return `${prefix}${r.target}: removed ${r.removed} entries <- ${r.path}`;
}

function runCli() {
  let opts;
  try {
    opts = parseManageArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`error: ${err.message}`);
    console.error(
      "usage: node hooks/manage-hooks.mjs add|remove|status [--target all|claude|codex|agy] [--node <nodeBin>] [--hook <hookPath>] [--dry-run] [--real-home <dir>]"
    );
    process.exit(2);
  }

  if (!opts.mode || !VALID_MODES.has(opts.mode)) {
    console.error(
      "usage: node hooks/manage-hooks.mjs add|remove|status [--target all|claude|codex|agy] [--node <nodeBin>] [--hook <hookPath>] [--dry-run] [--real-home <dir>]"
    );
    process.exit(2);
  }

  try {
    const summary = manageHooks(opts);
    for (const r of summary.results) {
      console.log(formatSummaryLine(r, opts.mode));
    }
  } catch (err) {
    console.error(`error: ${err.message}`);
    process.exit(1);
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
  runCli();
}
