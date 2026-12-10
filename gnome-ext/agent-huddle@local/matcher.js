// Pure ESM window matching and HUD positioning helpers for Agent Huddle.
// Zero GNOME/GI imports so this module runs identically in GJS and Node.js.

const VSCODE_CLASS_HINTS = [
  'code',
  'code-insiders',
  'code-oss',
  'code-url-handler',
  'codium',
  'vscodium',
  'cursor',
  'antigravity',
];

const TERMINAL_CLASS_HINTS = {
  vscode: VSCODE_CLASS_HINTS,
  ptyxis: ['ptyxis', 'org.gnome.ptyxis'],
  'gnome-terminal': ['gnome-terminal', 'org.gnome.terminal'],
  kitty: ['kitty'],
  wezterm: ['wezterm', 'org.wezfurlong.wezterm'],
  alacritty: ['alacritty'],
  konsole: ['konsole', 'org.kde.konsole'],
  tilix: ['tilix', 'com.gexperts.tilix'],
  foot: ['foot'],
  ghostty: ['ghostty', 'com.mitchellh.ghostty'],
  xterm: ['xterm', 'uxterm'],
};

const ALL_TERMINAL_HINTS = [
  'ptyxis',
  'gnome-terminal',
  'org.gnome.terminal',
  'kitty',
  'wezterm',
  'alacritty',
  'konsole',
  'tilix',
  'foot',
  'ghostty',
  'xterm',
  'terminal',
];

const IGNORED_WM_CLASSES = [
  'gnome-shell',
  'rastersoft.ding',
  'ding',
  'gjs',
];

const INVALID_WINDOW_TYPES = new Set([
  'desktop',
  'dock',
  'menu',
  'dropdown_menu',
  'popup_menu',
  'tooltip',
  'notification',
  'splash',
  'override_other',
  'dnd',
]);

function normalizeStr(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function basenameFromPath(pathStr) {
  const cleaned = normalizeStr(pathStr).replace(/\/+$/, '');
  if (!cleaned)
    return '';
  const idx = cleaned.lastIndexOf('/');
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
}

function normalizeClassTokens(winInfo) {
  const parts = [
    normalizeStr(winInfo?.wmClass),
    normalizeStr(winInfo?.wmClassInstance),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return parts;
}

function matchesAnyHint(classText, hints) {
  if (!classText || !Array.isArray(hints) || hints.length === 0)
    return false;
  const tokens = classText.split(/[\s.,:/_-]+/).filter(Boolean);
  for (const hint of hints) {
    const h = hint.toLowerCase();
    if (classText === h || tokens.includes(h) || classText.includes(h))
      return true;
  }
  return false;
}

function isIgnoredWindow(winInfo) {
  if (!winInfo || typeof winInfo !== 'object')
    return true;
  if (winInfo.valid === false || winInfo.isDesktop || winInfo.isDock || winInfo.skipTaskbar)
    return true;
  if (typeof winInfo.windowType === 'string') {
    const wt = winInfo.windowType.toLowerCase();
    if (wt && INVALID_WINDOW_TYPES.has(wt))
      return true;
  }
  const classText = normalizeClassTokens(winInfo);
  if (!classText && !normalizeStr(winInfo.title) && !(Number(winInfo.pid) > 0))
    return true;
  for (const ignored of IGNORED_WM_CLASSES) {
    if (classText === ignored || classText.includes(ignored))
      return true;
  }
  return false;
}

function buildAncestorList(target) {
  const seen = new Set();
  const list = [];
  const add = (val) => {
    const n = Number(val);
    if (Number.isInteger(n) && n > 0 && !seen.has(n)) {
      seen.add(n);
      list.push(n);
    }
  };
  add(target?.agent_pid);
  add(target?.agent_ppid);
  if (Array.isArray(target?.ancestor_pids)) {
    for (const pid of target.ancestor_pids)
      add(pid);
  }
  return list;
}

function scoreTitleMatch(titleLower, projectLower, cwdLower) {
  if (!titleLower)
    return 0;

  let bonus = 0;
  if (projectLower) {
    // Check bounded segment match first (e.g. "server.mjs - agent-huddle - Visual Studio Code")
    const escaped = projectLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const boundaryRe = new RegExp(`(^|[\\s/\\-—–·:\\[\\(])${escaped}($|[\\s/\\-—–·\\]\\)])`, 'i');
    if (boundaryRe.test(titleLower)) {
      bonus += 260;
    } else if (titleLower.includes(projectLower)) {
      bonus += 180;
    }
  }

  if (cwdLower) {
    const homeCollapsed = cwdLower.replace(/^\/home\/[^/]+/, '~');
    if (titleLower.includes(cwdLower) || (homeCollapsed !== cwdLower && titleLower.includes(homeCollapsed))) {
      bonus += 110;
    }
  }

  return bonus;
}

/**
 * Score a candidate desktop window against a focus target.
 * Higher score wins; returns 0 when ineligible or unrelated.
 */
export function scoreWindowMatch(winInfo, target) {
  if (!target || typeof target !== 'object' || isIgnoredWindow(winInfo))
    return 0;

  const classText = normalizeClassTokens(winInfo);
  const titleLower = normalizeStr(winInfo.title).toLowerCase();
  const winPid = Number.isInteger(Number(winInfo.pid)) ? Number(winInfo.pid) : 0;

  const terminalApp = normalizeStr(target.terminal_app).toLowerCase();
  const isVsCodeTarget = Boolean(
    target.in_vscode ||
    target.panel ||
    terminalApp === 'vscode' ||
    terminalApp === 'code' ||
    terminalApp === 'cursor' ||
    terminalApp === 'codium'
  );

  const project = normalizeStr(target.project) || basenameFromPath(target.cwd);
  const projectLower = project.toLowerCase();
  const cwdLower = normalizeStr(target.cwd).toLowerCase();

  const ancestors = buildAncestorList(target);
  const agentPid = Number(target.agent_pid) || 0;
  const ancestorIndex = winPid > 0 ? ancestors.indexOf(winPid) : -1;
  const hasPidMatch = ancestorIndex >= 0;

  let score = 0;

  // 1. Exact PID / ancestor PID match gets highest base priority.
  if (winPid > 0 && winPid === agentPid) {
    score += 520;
  } else if (hasPidMatch) {
    // Closer ancestors score slightly higher than distant ancestors.
    score += Math.max(360, 440 - ancestorIndex * 8);
  }

  // 2. Application WM_CLASS matching.
  const isVsCodeWindow = matchesAnyHint(classText, VSCODE_CLASS_HINTS);
  const titleBonus = scoreTitleMatch(titleLower, projectLower, cwdLower);

  if (isVsCodeTarget) {
    if (isVsCodeWindow) {
      score += 220;
      score += titleBonus;
    } else if (hasPidMatch) {
      // Unlikely, but allow a direct PID hit with a slight penalty vs real VS Code window.
      score += Math.round(titleBonus * 0.5);
    } else {
      return 0;
    }
  } else {
    const specificHints = TERMINAL_CLASS_HINTS[terminalApp] || null;
    const matchesSpecific = specificHints ? matchesAnyHint(classText, specificHints) : false;
    const matchesGenericTerminal = matchesAnyHint(classText, ALL_TERMINAL_HINTS);

    if (matchesSpecific) {
      score += 220;
      score += titleBonus;
    } else if (!specificHints && matchesGenericTerminal) {
      score += 150;
      score += titleBonus;
    } else if (hasPidMatch) {
      if (matchesGenericTerminal)
        score += 100;
      score += titleBonus;
    } else if (matchesGenericTerminal && titleBonus > 0) {
      score += 60 + titleBonus;
    } else {
      return 0;
    }
  }

  // 3. Gentle tie-breaker: prefer non-minimized windows when otherwise equal.
  if (score > 0 && !winInfo.minimized) {
    score += 5;
  }

  return score;
}

/**
 * Pick the highest-scoring matching window from candidates, or null if none match.
 */
export function pickBestWindow(windows, target) {
  if (!Array.isArray(windows) || windows.length === 0 || !target)
    return null;

  let bestWindow = null;
  let bestScore = 0;

  for (const win of windows) {
    const score = scoreWindowMatch(win, target);
    if (score > bestScore) {
      bestScore = score;
      bestWindow = win;
    }
  }

  return bestWindow;
}

/**
 * Compute default top-left HUD placement just below the GNOME top bar.
 */
export function defaultPosition(monitor, topBarHeight = 32, margin = 14) {
  const monX = Number.isFinite(monitor?.x) ? monitor.x : 0;
  const monY = Number.isFinite(monitor?.y) ? monitor.y : 0;
  const barH = Number.isFinite(topBarHeight) && topBarHeight >= 0 ? topBarHeight : 32;
  const pad = Number.isFinite(margin) && margin >= 0 ? margin : 14;
  return {
    x: Math.round(monX + pad),
    y: Math.round(monY + barH + pad),
  };
}

/**
 * Clamp a HUD position inside the monitor bounds below the top bar.
 * When x or y is null/undefined/NaN, falls back to the default top-left position.
 */
export function clampPosition(x, y, width, height, monitor, topBarHeight = 32, margin = 14) {
  const mon = {
    x: Number.isFinite(monitor?.x) ? monitor.x : 0,
    y: Number.isFinite(monitor?.y) ? monitor.y : 0,
    width: Number.isFinite(monitor?.width) && monitor.width > 0 ? monitor.width : 1920,
    height: Number.isFinite(monitor?.height) && monitor.height > 0 ? monitor.height : 1080,
  };
  const barH = Number.isFinite(topBarHeight) && topBarHeight >= 0 ? topBarHeight : 32;
  const w = Number.isFinite(width) && width > 0 ? width : 310;
  const h = Number.isFinite(height) && height > 0 ? height : 120;
  const edgePad = 6;

  const fallback = defaultPosition(mon, barH, margin);
  const rawX = Number.isFinite(x) ? x : fallback.x;
  const rawY = Number.isFinite(y) ? y : fallback.y;

  const minX = mon.x + edgePad;
  const maxX = Math.max(minX, mon.x + mon.width - w - edgePad);
  const minY = mon.y + barH + edgePad;
  const maxY = Math.max(minY, mon.y + mon.height - h - edgePad);

  return {
    x: Math.round(Math.min(maxX, Math.max(minX, rawX))),
    y: Math.round(Math.min(maxY, Math.max(minY, rawY))),
  };
}

/**
 * Compute the safe usable desktop work area for a monitor, guaranteeing the
 * top bar inset is respected even before GNOME Shell emits workareas-changed
 * and preserving any left/right/bottom dock insets reported by Mutter.
 */
export function computeWorkArea(monitor, workArea = null, topBarHeight = 36) {
  const monX = Number.isFinite(monitor?.x) ? monitor.x : 0;
  const monY = Number.isFinite(monitor?.y) ? monitor.y : 0;
  const monW = Number.isFinite(monitor?.width) && monitor.width > 0 ? monitor.width : 1920;
  const monH = Number.isFinite(monitor?.height) && monitor.height > 0 ? monitor.height : 1080;
  const barH = Number.isFinite(topBarHeight) && topBarHeight >= 0 ? topBarHeight : 36;

  const hasArea = workArea &&
    Number.isFinite(workArea.x) &&
    Number.isFinite(workArea.y) &&
    Number.isFinite(workArea.width) && workArea.width > 0 &&
    Number.isFinite(workArea.height) && workArea.height > 0;

  const areaX = hasArea ? Math.max(monX, workArea.x) : monX;
  const areaRight = hasArea ? Math.min(monX + monW, workArea.x + workArea.width) : monX + monW;
  const areaTop = hasArea ? Math.max(workArea.y, monY + barH) : monY + barH;
  const areaBottom = hasArea ? Math.min(monY + monH, workArea.y + workArea.height) : monY + monH;

  return {
    x: Math.round(areaX),
    y: Math.round(areaTop),
    width: Math.round(Math.max(320, areaRight - areaX)),
    height: Math.round(Math.max(200, areaBottom - areaTop)),
  };
}

/**
 * Return true when any normal, visible (non-minimized, non-desktop/dock/DING)
 * window overlaps the given HUD bounding rectangle.
 */
export function isRectOccludedByWindows(rect, windows) {
  if (!rect || !Array.isArray(windows) || windows.length === 0)
    return false;
  const rx = Number(rect.x);
  const ry = Number(rect.y);
  const rw = Number(rect.width);
  const rh = Number(rect.height);
  if (!Number.isFinite(rx) || !Number.isFinite(ry) || rw <= 0 || rh <= 0)
    return false;

  for (const win of windows) {
    if (!win || win.minimized || win.showing === false)
      continue;
    const type = String(win.windowType || "normal").toLowerCase();
    if (type === "desktop" || type === "dock" || win.isDesktop || win.isDock)
      continue;
    const appId = String(win.gtkApplicationId || win.wmClass || "").toLowerCase();
    if (appId.includes("rastersoft.ding"))
      continue;
    const f = win.rect;
    if (!f || !Number.isFinite(f.x) || !Number.isFinite(f.y) || f.width <= 0 || f.height <= 0)
      continue;
    if (f.x < rx + rw && f.x + f.width > rx && f.y < ry + rh && f.y + f.height > ry)
      return true;
  }
  return false;
}
