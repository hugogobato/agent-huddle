import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  clampPosition,
  computeWorkArea,
  defaultPosition,
  isRectOccludedByWindows,
  pickBestWindow,
  scoreWindowMatch,
} from "../gnome-ext/agent-huddle@local/matcher.js";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, "..");
const EXT_DIR = path.join(REPO_ROOT, "gnome-ext", "agent-huddle@local");
const METADATA_PATH = path.join(EXT_DIR, "metadata.json");
const STYLESHEET_PATH = path.join(EXT_DIR, "stylesheet.css");
const EXTENSION_PATH = path.join(EXT_DIR, "extension.js");
const MATCHER_PATH = path.join(EXT_DIR, "matcher.js");

test("metadata.json is valid for GNOME Shell 50", () => {
  const raw = fs.readFileSync(METADATA_PATH, "utf8");
  const meta = JSON.parse(raw);

  assert.equal(meta.uuid, "agent-huddle@local");
  assert.equal(meta.name, "Agent Huddle");
  assert.ok(typeof meta.description === "string" && meta.description.length > 10);
  assert.ok(Array.isArray(meta["shell-version"]));
  assert.ok(meta["shell-version"].includes("50"));
});

test("stylesheet.css exists and defines core HUD, badge, mood, and panel classes", () => {
  const css = fs.readFileSync(STYLESHEET_PATH, "utf8");
  assert.ok(css.length > 200);

  const requiredSelectors = [
    ".ah-hud",
    ".ah-header",
    ".ah-row",
    ".ah-row-needs_you",
    ".ah-row-working",
    ".ah-row-done",
    ".ah-badge-claude",
    ".ah-badge-codex",
    ".ah-badge-agy",
    ".ah-dot-needs_you",
    ".ah-dot-working",
    ".ah-btn-jump",
    ".ah-btn-close",
    ".ah-btn-close-armed",
    ".ah-panel-dot",
  ];
  for (const selector of requiredSelectors) {
    assert.ok(css.includes(selector), `Expected stylesheet.css to contain ${selector}`);
  }
});

test("matcher: disambiguates multiple VS Code windows by project title", () => {
  const windows = [
    {
      pid: 4100,
      wmClass: "Code",
      wmClassInstance: "code",
      title: "README.md - App_Savings - Visual Studio Code",
      workspaceIndex: 0,
      windowType: "normal",
    },
    {
      pid: 4100,
      wmClass: "Code",
      wmClassInstance: "code",
      title: "server.mjs - agent-huddle - Visual Studio Code",
      workspaceIndex: 1,
      windowType: "normal",
    },
    {
      pid: 9200,
      wmClass: "firefox",
      wmClassInstance: "Navigator",
      title: "agent-huddle PR - Mozilla Firefox",
      workspaceIndex: 0,
      windowType: "normal",
    },
  ];

  const target = {
    in_vscode: true,
    terminal_app: "vscode",
    cwd: "/home/hugo/Stuff/Personal/agent-huddle",
    project: "agent-huddle",
    agent_pid: 55100,
    ancestor_pids: [55100, 55090, 4100],
  };

  const picked = pickBestWindow(windows, target);
  assert.ok(picked);
  assert.equal(picked.title, "server.mjs - agent-huddle - Visual Studio Code");
  assert.ok(
    scoreWindowMatch(windows[1], target) > scoreWindowMatch(windows[0], target)
  );
  assert.equal(scoreWindowMatch(windows[2], target), 0);
});

test("matcher: matches Ptyxis terminal by ancestor PID and disambiguates by project", () => {
  const windows = [
    {
      pid: 8800,
      wmClass: "org.gnome.Ptyxis",
      wmClassInstance: "ptyxis",
      title: "hugo@ubuntu: ~/other-project",
      workspaceIndex: 0,
      windowType: "normal",
    },
    {
      pid: 8800,
      wmClass: "org.gnome.Ptyxis",
      wmClassInstance: "ptyxis",
      title: "hugo@ubuntu: ~/Stuff/Personal/agent-huddle",
      workspaceIndex: 0,
      windowType: "normal",
    },
    {
      pid: 4100,
      wmClass: "Code",
      wmClassInstance: "code",
      title: "agent-huddle - Visual Studio Code",
      workspaceIndex: 0,
      windowType: "normal",
    },
  ];

  const target = {
    in_vscode: false,
    terminal_app: "ptyxis",
    cwd: "/home/hugo/Stuff/Personal/agent-huddle",
    project: "agent-huddle",
    agent_pid: 62120,
    ancestor_pids: [62120, 62100, 8800],
  };

  const picked = pickBestWindow(windows, target);
  assert.ok(picked);
  assert.equal(picked.title, "hugo@ubuntu: ~/Stuff/Personal/agent-huddle");
});

test("matcher: exact agent_pid match beats unrelated terminal windows", () => {
  const windows = [
    {
      pid: 3100,
      wmClass: "kitty",
      wmClassInstance: "kitty",
      title: "shell 1",
      workspaceIndex: 0,
      windowType: "normal",
    },
    {
      pid: 3200,
      wmClass: "kitty",
      wmClassInstance: "kitty",
      title: "shell 2",
      workspaceIndex: 1,
      windowType: "normal",
    },
  ];

  const target = {
    in_vscode: false,
    terminal_app: "kitty",
    cwd: "/tmp/work",
    project: "work",
    agent_pid: 3200,
    ancestor_pids: [3200],
  };

  const picked = pickBestWindow(windows, target);
  assert.ok(picked);
  assert.equal(picked.pid, 3200);
});

test("matcher: ignores desktop, dock, skipTaskbar, and unrelated app windows", () => {
  const windows = [
    {
      pid: 4100,
      wmClass: "Code",
      title: "agent-huddle",
      isDesktop: true,
      windowType: "desktop",
    },
    {
      pid: 4100,
      wmClass: "Code",
      title: "agent-huddle",
      isDock: true,
      windowType: "dock",
    },
    {
      pid: 4100,
      wmClass: "Code",
      title: "agent-huddle",
      skipTaskbar: true,
      windowType: "normal",
    },
    {
      pid: 4100,
      wmClass: "com.rastersoft.ding",
      title: "Desktop Icons",
      windowType: "normal",
    },
    {
      pid: 9999,
      wmClass: "Slack",
      title: "agent-huddle channel - Slack",
      windowType: "normal",
    },
  ];

  const target = {
    in_vscode: true,
    terminal_app: "vscode",
    cwd: "/home/hugo/Stuff/Personal/agent-huddle",
    project: "agent-huddle",
    agent_pid: 55100,
    ancestor_pids: [55100, 4100],
  };

  assert.equal(pickBestWindow(windows, target), null);
});

test("clampPosition computes top-left default and clamps within monitor bounds", () => {
  const monitor = { x: 100, y: 0, width: 1920, height: 1080 };
  const topBarHeight = 32;

  const def = defaultPosition(monitor, topBarHeight);
  assert.deepEqual(def, { x: 114, y: 46 });

  const fromUnset = clampPosition(null, undefined, 310, 240, monitor, topBarHeight);
  assert.deepEqual(fromUnset, { x: 114, y: 46 });

  const clampedTopLeft = clampPosition(-500, -100, 310, 240, monitor, topBarHeight);
  assert.deepEqual(clampedTopLeft, { x: 106, y: 38 });

  const clampedBottomRight = clampPosition(5000, 5000, 310, 240, monitor, topBarHeight);
  assert.deepEqual(clampedBottomRight, { x: 1704, y: 834 });
});

test("computeWorkArea respects Ubuntu left dock and enforces top bar floor", () => {
  const monitor = { x: 0, y: 0, width: 1920, height: 1080 };

  // When Mutter reports left dock (x=70) and top bar (y=36)
  const settled = computeWorkArea(monitor, { x: 70, y: 36, width: 1850, height: 1044 }, 36);
  assert.deepEqual(settled, { x: 70, y: 36, width: 1850, height: 1044 });
  assert.deepEqual(defaultPosition(settled, 0, 18), { x: 88, y: 54 });

  // Even if Mutter initially returns y=0 before panel struts settle, top bar floor applies
  const earlyStartup = computeWorkArea(monitor, { x: 0, y: 0, width: 1920, height: 1080 }, 36);
  assert.deepEqual(earlyStartup, { x: 0, y: 36, width: 1920, height: 1044 });
  assert.deepEqual(clampPosition(10, 0, 310, 180, settled, 0, 18), { x: 76, y: 42 });
});

test("isRectOccludedByWindows detects overlapping normal windows and ignores desktop/dock/minimized", () => {
  const hud = { x: 88, y: 54, width: 310, height: 160 };

  // Desktop, dock, DING, minimized, and non-overlapping windows do not occlude HUD
  assert.equal(
    isRectOccludedByWindows(hud, [
      { windowType: "desktop", rect: { x: 0, y: 0, width: 1920, height: 1080 } },
      { windowType: "dock", rect: { x: 0, y: 36, width: 70, height: 1044 } },
      { windowType: "normal", gtkApplicationId: "com.rastersoft.ding", rect: { x: 0, y: 0, width: 1920, height: 1080 } },
      { windowType: "normal", minimized: true, rect: { x: 80, y: 50, width: 800, height: 600 } },
      { windowType: "normal", rect: { x: 500, y: 50, width: 800, height: 600 } },
    ]),
    false
  );

  // Overlapping normal browser/editor window occludes HUD
  assert.equal(
    isRectOccludedByWindows(hud, [
      { windowType: "normal", wmClass: "Code", rect: { x: 70, y: 36, width: 1200, height: 900 } },
    ]),
    true
  );
});

test("extension.js and matcher.js pass ESM syntax validation and non-blocking checks", () => {
  // Node parses both files as ESM cleanly without executing GNOME resource:// imports
  execFileSync(process.execPath, ["--check", EXTENSION_PATH], { stdio: "pipe" });
  execFileSync(process.execPath, ["--check", MATCHER_PATH], { stdio: "pipe" });

  // Also verify matcher.js executes cleanly as an ESM module in GJS when gjs is installed
  try {
    execFileSync("gjs", ["-m", MATCHER_PATH], { stdio: "pipe" });
  } catch (err) {
    if (err?.code !== "ENOENT") {
      throw err;
    }
  }

  const src = fs.readFileSync(EXTENSION_PATH, "utf8");
  assert.match(src, /import\s+\{[\s\S]*Extension[\s\S]*\}\s+from\s+'resource:\/\/\/org\/gnome\/shell\/extensions\/extension\.js'/);
  assert.match(src, /import\s+Soup\s+from\s+'gi:\/\/Soup\?version=3\.0'/);
  assert.match(src, /from\s+'\.\/matcher\.js'/);
  assert.match(src, /export\s+default\s+class\s+\w+\s+extends\s+Extension/);
  assert.match(src, /load_contents_async\(/);
  assert.doesNotMatch(src, /\.load_contents\(/, "Must not use synchronous load_contents in compositor");
  assert.match(src, /workareas-changed/);
  assert.match(src, /alwaysOnTop/);
  assert.match(src, /_dragHandle/);
  assert.doesNotMatch(src, /global\.stage\.grab\(/, "Must never grab the global stage (can break desktop clicks)");
  assert.doesNotMatch(src, /captured-event/, "Must not hook global stage captured-event");
  assert.match(src, /disable\(\)/);
});
