#!/usr/bin/env python3
"""Focus the exact tab in Ptyxis (or GNOME Terminal) owning a given /dev/pts/N.

Mechanism:
1. Validate that the target TTY is a Unix98 PTY (/dev/pts/<N>) owned by the
   current user.
2. Push the tab's current terminal title onto VTE's title stack (CSI 22;0t)
   and set a short unique probe title (OSC 0), always restoring the original
   title in `finally` via CSI 23;0t.
3. Use AT-SPI (org.a11y.Bus) to locate the exact tab bearing the probe title:
   - Fast path 1: already active in a terminal frame.
   - Fast path 2: direct tab widget click/activate if exposed in the tab bar.
   - Fallback path 3: cycle tabs via frame action `page.next` until the probe
     title appears (wrapping guard prevents infinite loops).
"""

from __future__ import annotations

import argparse
import os
import re
import secrets
import stat
import sys
import time

PTS_RE = re.compile(r"^/dev/pts/\d+$")
APP_MATCHERS = {
    "ptyxis": ("ptyxis",),
    "gnome-terminal": ("gnome-terminal", "gnome-terminal-server"),
    "terminal": ("ptyxis", "gnome-terminal", "gnome-terminal-server"),
}


def validate_tty_path(tty_path: str, uid: int | None = None) -> str:
    """Ensure tty_path is a user-owned /dev/pts/<N> character device."""
    if not isinstance(tty_path, str) or not PTS_RE.match(tty_path):
        raise ValueError(f"Invalid PTY path: {tty_path!r}")
    st = os.stat(tty_path)
    if not stat.S_ISCHR(st.st_mode):
        raise ValueError(f"Not a character device: {tty_path}")
    expected_uid = os.getuid() if uid is None else uid
    if st.st_uid != expected_uid:
        raise PermissionError(f"PTY {tty_path} is not owned by uid {expected_uid}")
    return tty_path


def write_pty_escape(tty_path: str, seq: bytes) -> None:
    fd = os.open(tty_path, os.O_WRONLY | os.O_NONBLOCK)
    try:
        os.write(fd, seq)
    finally:
        os.close(fd)


def _action_index(node, names: tuple[str, ...]) -> tuple[object | None, int]:
    try:
        iface = node.get_action_iface()
    except Exception:
        return None, -1
    if not iface:
        return None, -1
    try:
        count = iface.get_n_actions()
    except Exception:
        return None, -1
    for idx in range(count):
        try:
            act_name = iface.get_action_name(idx) or ""
        except Exception:
            continue
        if act_name in names:
            return iface, idx
    return None, -1


def _subtree_contains_text(node, needle: str, depth: int = 0) -> bool:
    if not node or depth > 5:
        return False
    try:
        if needle in (node.get_name() or ""):
            return True
        count = min(node.get_child_count(), 20)
    except Exception:
        return False
    for idx in range(count):
        try:
            child = node.get_child_at_index(idx)
        except Exception:
            continue
        if _subtree_contains_text(child, needle, depth + 1):
            return True
    return False


def _try_click_tab_widget(root, probe_tag: str, max_depth: int = 16) -> bool:
    """If the tab bar exposes individual tab buttons/pages in AT-SPI, click directly."""
    stack = [(root, 0)]
    visited = 0
    while stack and visited < 400:
        node, depth = stack.pop()
        visited += 1
        if not node or depth > max_depth:
            continue
        try:
            role = (node.get_role_name() or "").lower()
            name = node.get_name() or ""
        except Exception:
            continue

        if role in ("page tab", "toggle button", "radio button", "push button", "button"):
            if probe_tag in name or _subtree_contains_text(node, probe_tag, 0):
                iface, idx = _action_index(node, ("click", "activate", "press", "select"))
                if iface is not None and idx >= 0:
                    try:
                        iface.do_action(idx)
                        return True
                    except Exception:
                        pass

        try:
            child_count = min(node.get_child_count(), 40)
        except Exception:
            continue
        for i in range(child_count - 1, -1, -1):
            try:
                stack.append((node.get_child_at_index(i), depth + 1))
            except Exception:
                continue
    return False


def _iter_matching_frames(app_hint: str):
    import gi

    gi.require_version("Atspi", "2.0")
    from gi.repository import Atspi

    hints = APP_MATCHERS.get((app_hint or "ptyxis").lower(), APP_MATCHERS["terminal"])
    desktop = Atspi.get_desktop(0)
    if not desktop:
        return []

    frames = []
    for i in range(desktop.get_child_count()):
        try:
            app = desktop.get_child_at_index(i)
            app_name = (app.get_name() or "").lower() if app else ""
        except Exception:
            continue
        if not any(h in app_name for h in hints):
            continue
        try:
            n_win = app.get_child_count()
        except Exception:
            continue
        for j in range(n_win):
            try:
                frame = app.get_child_at_index(j)
                if frame:
                    frames.append(frame)
            except Exception:
                continue
    return frames


def focus_tab_by_tty(tty_path: str, app_hint: str = "ptyxis", max_steps: int = 30) -> bool:
    validate_tty_path(tty_path)
    frames = _iter_matching_frames(app_hint)
    if not frames:
        return False

    probe_tag = f"AH_TAB_{os.getpid()}_{secrets.token_hex(3)}"
    push_and_set = f"\x1b[22;0t\x1b]0;{probe_tag}\x07".encode("ascii")
    pop_title = b"\x1b[23;0t"

    write_pty_escape(tty_path, push_and_set)
    try:
        # Let VTE process the OSC sequence and update AT-SPI accessible names.
        time.sleep(0.06)

        # Fast path 1: already the active tab in one of the terminal windows.
        for frame in frames:
            try:
                if probe_tag in (frame.get_name() or ""):
                    return True
            except Exception:
                continue

        # Fast path 2: click the tab directly if exposed in AT-SPI tab bar.
        for frame in frames:
            if _try_click_tab_widget(frame, probe_tag):
                time.sleep(0.03)
                try:
                    if probe_tag in (frame.get_name() or ""):
                        return True
                except Exception:
                    return True

        # Fallback path 3: cycle via `page.next` (Ptyxis/AdwTabView action).
        for frame in frames:
            iface, next_idx = _action_index(frame, ("page.next", "win.tab-switch-right"))
            if iface is None or next_idx < 0:
                continue
            try:
                initial_title = frame.get_name() or ""
            except Exception:
                initial_title = ""

            for step in range(max_steps):
                try:
                    iface.do_action(next_idx)
                except Exception:
                    break
                time.sleep(0.035)
                try:
                    cur_title = frame.get_name() or ""
                except Exception:
                    cur_title = ""
                if probe_tag in cur_title:
                    return True
                if cur_title and cur_title == initial_title and step >= 0:
                    # Wrapped all the way back to starting tab in this window.
                    break
        return False
    finally:
        try:
            write_pty_escape(tty_path, pop_title)
        except Exception:
            pass


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Focus exact Ptyxis/VTE terminal tab by PTY device.")
    parser.add_argument("--tty", required=True, help="Controlling PTY path, e.g. /dev/pts/0")
    parser.add_argument("--app", default="ptyxis", help="Terminal app hint (ptyxis, gnome-terminal, terminal)")
    parser.add_argument("--max-steps", type=int, default=30, help="Maximum tab steps per window")
    args = parser.parse_args(argv)

    try:
        matched = focus_tab_by_tty(args.tty, app_hint=args.app, max_steps=max(1, min(args.max_steps, 60)))
        return 0 if matched else 1
    except Exception:
        return 1


if __name__ == "__main__":
    sys.exit(main())
