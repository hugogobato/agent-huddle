import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_TIMEOUT_MS = 1200;
const PTYXIS_TAB_TIMEOUT_MS = 2500;
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PTYXIS_TAB_HELPER = path.join(THIS_DIR, "focus-ptyxis-tab.py");
const PTS_PATH_RE = /^\/dev\/pts\/\d+$/;

const WM_CLASS_MAP = {
  vscode: "code",
  code: "code",
  ptyxis: "ptyxis",
  "gnome-terminal": "gnome-terminal",
  kitty: "kitty",
  wezterm: "wezterm",
  alacritty: "alacritty",
  konsole: "konsole",
  tilix: "tilix",
  terminator: "terminator",
  "xfce4-terminal": "xfce4-terminal",
  foot: "foot",
  ghostty: "ghostty",
};

function sanitizeToken(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("-")) return "";
  return trimmed;
}

function sanitizePidList(ancestorPids, agentPid) {
  const seen = new Set();
  const out = [];
  const push = (raw) => {
    const n = typeof raw === "number" ? raw : Number(raw);
    if (Number.isInteger(n) && n > 0 && !seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
  };
  if (Array.isArray(ancestorPids)) {
    for (const pid of ancestorPids) push(pid);
  }
  push(agentPid);
  return out;
}

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function resolveWmClass(wmCommand) {
  if (wmCommand?.in_vscode) return "code";
  const app = String(wmCommand?.terminal_app || "").trim().toLowerCase();
  if (!app) return "";
  return WM_CLASS_MAP[app] || "";
}

function resolveProject(wmCommand) {
  const direct = typeof wmCommand?.project === "string" ? wmCommand.project.trim() : "";
  if (direct) return direct;
  const cwd = typeof wmCommand?.cwd === "string" ? wmCommand.cwd.trim() : "";
  if (!cwd) return "";
  return path.basename(cwd);
}

/**
 * Determine Linux display session type ("x11", "wayland", or "headless").
 */
export function detectSessionType(env = process.env) {
  const xdg = String(env?.XDG_SESSION_TYPE || "").trim().toLowerCase();
  const wayland = String(env?.WAYLAND_DISPLAY || "").trim();
  const display = String(env?.DISPLAY || "").trim();

  if (xdg === "x11") return "x11";
  if (xdg === "wayland" || wayland) return "wayland";
  if (display) return "x11";
  return "headless";
}

/**
 * Build a pure, deterministic focus execution plan from a daemon wmCommand payload.
 *
 * - Always schedules terminal-internal IPC (tmux, Kitty, WezTerm) when identifiers are present.
 * - On X11, adds ordered xdotool / wmctrl candidates to raise the OS window.
 * - On Wayland (e.g. GNOME Shell 50), omits OS-level X11 commands because wm-commands/*.json
 *   is already consumed natively by the GNOME Shell extension.
 */
export function buildFocusPlan(wmCommand, env = process.env) {
  const cmd = wmCommand && typeof wmCommand === "object" ? wmCommand : {};
  const sessionType = detectSessionType(env);
  const isX11 = sessionType === "x11";
  const isWayland = sessionType === "wayland";

  const terminalSteps = [];
  const windowSteps = [];

  const tmuxPane = sanitizeToken(cmd.tmux_pane);
  if (tmuxPane) {
    terminalSteps.push(
      { kind: "tmux", cmd: "tmux", args: ["select-window", "-t", tmuxPane] },
      { kind: "tmux", cmd: "tmux", args: ["select-pane", "-t", tmuxPane] },
      { kind: "tmux", cmd: "tmux", args: ["switch-client", "-t", tmuxPane], optional: true }
    );
  }

  const kittyId = sanitizeToken(cmd.kitty_window_id);
  if (kittyId) {
    terminalSteps.push({
      kind: "kitty",
      cmd: "kitty",
      args: ["@", "focus-window", "--match", `id:${kittyId}`],
    });
  }

  const weztermPane = sanitizeToken(cmd.wezterm_pane);
  if (weztermPane) {
    terminalSteps.push({
      kind: "wezterm",
      cmd: "wezterm",
      args: ["cli", "activate-pane", "--pane-id", weztermPane],
    });
  }

  const ttyPath = typeof cmd.tty_path === "string" ? cmd.tty_path.trim() : "";
  const termApp = String(cmd.terminal_app || "").trim().toLowerCase();
  if (
    !cmd.in_vscode &&
    !tmuxPane &&
    !kittyId &&
    !weztermPane &&
    PTS_PATH_RE.test(ttyPath) &&
    (termApp === "ptyxis" || termApp === "gnome-terminal" || termApp === "terminal")
  ) {
    terminalSteps.push({
      kind: "ptyxis-tab",
      cmd: "python3",
      args: [PTYXIS_TAB_HELPER, "--tty", ttyPath, "--app", termApp],
      timeoutMs: PTYXIS_TAB_TIMEOUT_MS,
    });
  }

  if (isX11) {
    const pids = sanitizePidList(cmd.ancestor_pids, cmd.agent_pid);
    const wmClass = resolveWmClass(cmd);
    const project = resolveProject(cmd);
    const projectRegex = project ? escapeRegex(project) : "";

    if (cmd.in_vscode || wmClass === "code") {
      // Multi-window VS Code shares a single browser PID, so class + project title is most accurate first.
      if (projectRegex) {
        windowSteps.push({
          kind: "xdotool",
          strategy: "class+title",
          cmd: "xdotool",
          args: ["search", "--onlyvisible", "--class", "code", "--name", projectRegex, "windowactivate"],
        });
        windowSteps.push({
          kind: "wmctrl",
          strategy: "title",
          cmd: "wmctrl",
          args: ["-a", project],
        });
      }
      for (const pid of pids) {
        windowSteps.push({
          kind: "xdotool",
          strategy: "pid",
          cmd: "xdotool",
          args: ["search", "--onlyvisible", "--pid", String(pid), "windowactivate"],
        });
      }
      windowSteps.push(
        {
          kind: "xdotool",
          strategy: "class",
          cmd: "xdotool",
          args: ["search", "--onlyvisible", "--class", "code", "windowactivate"],
        },
        {
          kind: "wmctrl",
          strategy: "class",
          cmd: "wmctrl",
          args: ["-xa", "code"],
        }
      );
    } else {
      for (const pid of pids) {
        windowSteps.push({
          kind: "xdotool",
          strategy: "pid",
          cmd: "xdotool",
          args: ["search", "--onlyvisible", "--pid", String(pid), "windowactivate"],
        });
      }
      if (wmClass && projectRegex) {
        windowSteps.push({
          kind: "xdotool",
          strategy: "class+title",
          cmd: "xdotool",
          args: ["search", "--onlyvisible", "--class", wmClass, "--name", projectRegex, "windowactivate"],
        });
      }
      if (wmClass) {
        windowSteps.push(
          {
            kind: "xdotool",
            strategy: "class",
            cmd: "xdotool",
            args: ["search", "--onlyvisible", "--class", wmClass, "windowactivate"],
          },
          {
            kind: "wmctrl",
            strategy: "class",
            cmd: "wmctrl",
            args: ["-xa", wmClass],
          }
        );
      }
      if (project) {
        windowSteps.push({
          kind: "wmctrl",
          strategy: "title",
          cmd: "wmctrl",
          args: ["-a", project],
        });
      }
    }
  }

  return {
    sessionType,
    isWayland,
    isX11,
    terminalSteps,
    windowSteps,
  };
}

function defaultRunner(cmd, args, { timeoutMs = DEFAULT_TIMEOUT_MS, env = process.env } = {}) {
  return new Promise((resolve) => {
    try {
      execFile(
        cmd,
        args,
        { timeout: timeoutMs, env, windowsHide: true },
        (error, stdout = "", stderr = "") => {
          if (error) {
            resolve({ ok: false, cmd, args, stdout, stderr, error: error.message });
          } else {
            resolve({ ok: true, cmd, args, stdout, stderr });
          }
        }
      );
    } catch (error) {
      resolve({ ok: false, cmd, args, stdout: "", stderr: "", error: error?.message || String(error) });
    }
  });
}

/**
 * Execute best-effort terminal-internal IPC and (on X11) OS window activation.
 * Never throws so daemon `/focus` responses stay fast and resilient.
 */
export async function focusWindow(wmCommand, _agent, opts = {}) {
  const env = opts?.env || process.env;
  const timeoutMs = Number.isFinite(opts?.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
  const runner = typeof opts?.runner === "function" ? opts.runner : defaultRunner;

  const plan = buildFocusPlan(wmCommand, env);
  const terminalResults = [];
  let windowActivated = false;
  let windowResult = null;

  for (const step of plan.terminalSteps) {
    try {
      const stepTimeout = step.timeoutMs || timeoutMs;
      const res = await runner(step.cmd, step.args, { timeoutMs: stepTimeout, env, step });
      terminalResults.push({ step, ...res });
    } catch (err) {
      terminalResults.push({ step, ok: false, error: err?.message || String(err) });
    }
  }

  for (const step of plan.windowSteps) {
    try {
      const res = await runner(step.cmd, step.args, { timeoutMs, env, step });
      windowResult = { step, ...res };
      if (res && res.ok) {
        windowActivated = true;
        break;
      }
    } catch (err) {
      windowResult = { step, ok: false, error: err?.message || String(err) };
    }
  }

  return {
    ok: true,
    sessionType: plan.sessionType,
    plan,
    terminalResults,
    windowActivated,
    windowResult,
  };
}

export default focusWindow;
