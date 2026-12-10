import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const VALID_AGENTS = Object.freeze(["claude", "codex", "agy"]);

export const MOODS = Object.freeze({
  WORKING: "working",
  NEEDS_YOU: "needs_you",
  IDLE: "idle",
  DONE: "done",
});

export const VALID_MOODS = Object.freeze([
  MOODS.WORKING,
  MOODS.NEEDS_YOU,
  MOODS.IDLE,
  MOODS.DONE,
]);

export const MOOD_PRIORITY = Object.freeze({
  [MOODS.NEEDS_YOU]: 0,
  [MOODS.WORKING]: 1,
  [MOODS.IDLE]: 2,
  [MOODS.DONE]: 3,
});

export const VALID_EVENTS = Object.freeze([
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

/**
 * Resolve the shared Agent Huddle state directory.
 * Uses os.userInfo().homedir (not $HOME) so sessions running inside
 * agy-profiles with overridden $HOME still share the same state dir.
 */
export function getStateDir(env = process.env) {
  if (env && env.AGENT_HUDDLE_HOME) {
    return env.AGENT_HUDDLE_HOME;
  }
  return path.join(os.userInfo().homedir, ".agent-huddle");
}

/**
 * Build a collision-free internal session key across agents.
 */
export function makeSessionKey(agent, sessionId) {
  return `${agent}:${sessionId}`;
}

/**
 * Ensure the state directory and its command subdirectories exist with 0700 permissions.
 */
export function ensureStateDir(stateDir) {
  const dirs = [
    stateDir,
    path.join(stateDir, "commands"),
    path.join(stateDir, "wm-commands"),
  ];
  for (const dir of dirs) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  }
  return stateDir;
}

/**
 * Atomically write JSON to disk with strict file permissions (default 0600).
 * Creates a unique temp file with O_CREAT | O_EXCL in the target directory,
 * writes, closes, enforces mode, and renames into place.
 */
export function atomicWriteJson(filePath, obj, mode = 0o600) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const base = path.basename(filePath);
  const rand = crypto.randomBytes(6).toString("hex");
  const tmpPath = path.join(dir, `.${base}.${process.pid}.${rand}.tmp`);
  const payload = Buffer.from(JSON.stringify(obj, null, 2) + "\n", "utf8");

  let fd;
  try {
    fd = fs.openSync(
      tmpPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
      mode
    );
    fs.writeFileSync(fd, payload);
    fs.closeSync(fd);
    fd = undefined;
    fs.chmodSync(tmpPath, mode);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close errors on failure path
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore unlink errors if temp file was not created
    }
    throw err;
  }
}

/**
 * Check whether a PID is currently alive via kill(pid, 0).
 * EPERM means the process exists but belongs to another user.
 */
export function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}
