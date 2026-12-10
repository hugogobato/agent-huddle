#!/usr/bin/env python3
"""Agent Huddle — GTK4 Immediate Fallback Floating UI.

Pure Python 3 stdlib + PyGObject GTK4 (zero third-party pip packages).
Pure state/formatting/HTTP helpers are top-level and display-independent so
they can be imported and unit-tested headlessly.
"""

from __future__ import annotations

import json
import os
import pwd
import sys
import threading
import urllib.error
import urllib.request
from typing import Any, Mapping, Optional, Tuple

VALID_MOODS = ("needs_you", "working", "idle", "done")

BADGE_MAP = {
    "claude": ("CLAUDE", "badge-claude"),
    "codex": ("CODEX", "badge-codex"),
    "agy": ("AGY", "badge-agy"),
}

MOOD_FALLBACK_DETAIL = {
    "needs_you": "waiting for your input",
    "working": "working…",
    "idle": "done · waiting for you",
    "done": "session ended",
}

MOOD_LABELS = {
    "needs_you": "Needs you",
    "working": "Working",
    "idle": "Idle",
    "done": "Done",
}

ACTION_GLYPHS = {
    "done": ("✓", "action-done"),
    "running": ("⋯", "action-running"),
    "failed": ("✕", "action-failed"),
}


def resolve_state_dir(env: Optional[Mapping[str, str]] = None) -> str:
    """Resolve the shared Agent Huddle state directory.

    Uses AGENT_HUDDLE_HOME when set, otherwise falls back to the real user's
    passwd home directory (matching os.userInfo().homedir in Node) so sessions
    launched under overridden $HOME profiles still share the same state dir.
    """
    source_env = os.environ if env is None else env
    override = source_env.get("AGENT_HUDDLE_HOME")
    if override:
        return override
    try:
        home_dir = pwd.getpwuid(os.getuid()).pw_dir
    except KeyError:
        home_dir = os.path.expanduser("~")
    return os.path.join(home_dir, ".agent-huddle")


def empty_state() -> dict[str, Any]:
    """Return a clean empty snapshot matching state.json schema."""
    return {
        "updated_at": None,
        "daemon_pid": None,
        "port": 0,
        "counts": {"total": 0, "working": 0, "needs_you": 0, "idle": 0},
        "agents": [],
    }


def load_state(state_dir: Optional[str] = None) -> dict[str, Any]:
    """Read and parse <state_dir>/state.json safely."""
    base_dir = state_dir or resolve_state_dir()
    state_path = os.path.join(base_dir, "state.json")
    try:
        with open(state_path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, json.JSONDecodeError, ValueError):
        return empty_state()

    if not isinstance(data, dict):
        return empty_state()

    agents = data.get("agents")
    if not isinstance(agents, list):
        agents = []
    counts = data.get("counts")
    if not isinstance(counts, dict):
        counts = {
            "total": len(agents),
            "working": sum(1 for a in agents if isinstance(a, dict) and a.get("mood") == "working"),
            "needs_you": sum(1 for a in agents if isinstance(a, dict) and a.get("mood") == "needs_you"),
            "idle": sum(1 for a in agents if isinstance(a, dict) and a.get("mood") == "idle"),
        }

    return {
        "updated_at": data.get("updated_at"),
        "daemon_pid": data.get("daemon_pid"),
        "port": data.get("port", 0),
        "counts": {
            "total": int(counts.get("total", len(agents))),
            "working": int(counts.get("working", 0)),
            "needs_you": int(counts.get("needs_you", 0)),
            "idle": int(counts.get("idle", 0)),
        },
        "agents": [a for a in agents if isinstance(a, dict)],
    }


def load_server_info(state_dir: Optional[str] = None) -> Optional[dict[str, Any]]:
    """Read and validate <state_dir>/server.json."""
    base_dir = state_dir or resolve_state_dir()
    server_path = os.path.join(base_dir, "server.json")
    try:
        with open(server_path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, json.JSONDecodeError, ValueError):
        return None

    if not isinstance(data, dict):
        return None
    try:
        port = int(data.get("port", 0))
    except (TypeError, ValueError):
        return None
    token = data.get("token")
    if port <= 0 or not isinstance(token, str) or not token.strip():
        return None
    return {
        "port": port,
        "token": token.strip(),
        "pid": int(data.get("pid", 0) or 0),
    }


def format_agent_row(agent: Mapping[str, Any]) -> dict[str, Any]:
    """Normalize a raw session dict into a display-ready row model."""
    raw_agent = str(agent.get("agent") or "agent").strip().lower()
    badge_text, badge_class = BADGE_MAP.get(
        raw_agent, (raw_agent.upper() or "AGENT", "badge-default")
    )

    raw_mood = str(agent.get("mood") or "idle").strip().lower()
    mood = raw_mood if raw_mood in VALID_MOODS else "idle"

    session_id = str(agent.get("session_id") or "")
    agent_id = str(agent.get("id") or f"{raw_agent}:{session_id}")

    project = str(agent.get("project") or "").strip()
    host_label = str(agent.get("host_label") or "").strip()
    cwd = str(agent.get("cwd") or "").strip()
    subtitle_parts = [p for p in (project, host_label) if p]
    subtitle = " · ".join(subtitle_parts) if subtitle_parts else cwd

    name = str(agent.get("name") or "").strip() or project or "Untitled session"
    detail = str(agent.get("detail") or "").strip() or MOOD_FALLBACK_DETAIL[mood]

    try:
        helpers = max(0, int(agent.get("helpers") or 0))
    except (TypeError, ValueError):
        helpers = 0

    raw_actions = agent.get("actions")
    formatted_actions = []
    if isinstance(raw_actions, list):
        for act in raw_actions[-5:]:
            if not isinstance(act, dict):
                continue
            act_state = str(act.get("state") or "done").strip().lower()
            glyph, glyph_class = ACTION_GLYPHS.get(act_state, ACTION_GLYPHS["done"])
            formatted_actions.append(
                {
                    "id": str(act.get("id") or ""),
                    "tool": str(act.get("tool") or "tool"),
                    "title": str(act.get("title") or act.get("path") or ""),
                    "state": act_state,
                    "glyph": glyph,
                    "glyph_class": glyph_class,
                }
            )

    return {
        "id": agent_id,
        "session_id": session_id,
        "agent": raw_agent,
        "badge": badge_text,
        "badge_class": badge_class,
        "mood": mood,
        "mood_dot": "●",
        "mood_label": MOOD_LABELS[mood],
        "name": name,
        "helpers": helpers,
        "helpers_badge": f"+{helpers}" if helpers > 0 else "",
        "subtitle": subtitle,
        "detail": detail,
        "actions": formatted_actions,
    }


def post_daemon_action(
    endpoint: str,
    payload: Mapping[str, Any],
    state_dir: Optional[str] = None,
    server_info: Optional[Mapping[str, Any]] = None,
    timeout: float = 1.5,
) -> Tuple[bool, int, dict[str, Any]]:
    """Send an authenticated JSON POST to the local Agent Huddle daemon."""
    info = dict(server_info) if server_info is not None else load_server_info(state_dir)
    if not info or not info.get("port") or not info.get("token"):
        return False, 0, {"ok": False, "error": "daemon_offline"}

    clean_endpoint = "/" + str(endpoint).lstrip("/")
    url = f"http://127.0.0.1:{int(info['port'])}{clean_endpoint}"
    body_bytes = json.dumps(dict(payload)).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body_bytes,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {info['token']}",
        },
    )

    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            status = getattr(resp, "status", 200)
            raw = resp.read().decode("utf-8", errors="replace").strip()
            parsed = json.loads(raw) if raw else {"ok": True}
            return (200 <= status < 300), status, parsed if isinstance(parsed, dict) else {"ok": True}
    except urllib.error.HTTPError as exc:
        raw = ""
        try:
            raw = exc.read().decode("utf-8", errors="replace").strip()
            parsed = json.loads(raw) if raw else {"ok": False, "error": str(exc)}
        except (OSError, ValueError):
            parsed = {"ok": False, "error": raw or str(exc)}
        finally:
            try:
                exc.close()
            except OSError:
                pass
        return False, exc.code, parsed if isinstance(parsed, dict) else {"ok": False}
    except (urllib.error.URLError, OSError, TimeoutError, ValueError) as exc:
        return False, 0, {"ok": False, "error": str(exc)}


GTK_CSS = """
window.ah-window {
    background-color: #12141a;
    color: #eef2f7;
}

.ah-root {
    background-color: #12141a;
    padding: 8px 10px;
}

.ah-header {
    padding-bottom: 6px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.09);
}

.ah-header-collapsed {
    padding-bottom: 0;
    border-bottom: none;
}

.ah-title {
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.7px;
    color: #dbe4f0;
}

.ah-count-pill {
    font-size: 10px;
    font-weight: 700;
    padding: 1px 7px;
    border-radius: 8px;
    background-color: rgba(255, 255, 255, 0.09);
    color: #cbd5e1;
}

.ah-count-working {
    background-color: rgba(56, 189, 248, 0.22);
    color: #bae6fd;
}

.ah-count-needs_you {
    background-color: #d7ff3f;
    color: #111827;
}

.ah-header-btn {
    min-width: 22px;
    min-height: 22px;
    padding: 0 6px;
    border-radius: 6px;
    background-color: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 255, 255, 0.10);
    color: #cbd5e1;
    font-weight: 700;
}

.ah-header-btn:hover {
    background-color: rgba(255, 255, 255, 0.16);
    color: #ffffff;
}

.ah-empty {
    font-size: 11px;
    color: #94a3b8;
    padding: 14px 6px;
}

.ah-row {
    background-color: rgba(255, 255, 255, 0.045);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 9px;
    padding: 7px 8px;
}

.ah-row-needs_you {
    background-color: rgba(215, 255, 63, 0.09);
    border: 1px solid rgba(215, 255, 63, 0.58);
}

.ah-row-working {
    border: 1px solid rgba(56, 189, 248, 0.32);
}

.ah-row-done {
    background-color: rgba(255, 255, 255, 0.02);
    border: 1px solid rgba(148, 163, 184, 0.09);
}

.badge {
    font-size: 9px;
    font-weight: 800;
    padding: 1px 5px;
    border-radius: 5px;
}

.badge-claude {
    color: #fb923c;
    background-color: rgba(249, 115, 22, 0.22);
    border: 1px solid rgba(249, 115, 22, 0.45);
}

.badge-codex {
    color: #34d399;
    background-color: rgba(16, 185, 129, 0.22);
    border: 1px solid rgba(16, 185, 129, 0.45);
}

.badge-agy {
    color: #60a5fa;
    background-color: rgba(59, 130, 246, 0.22);
    border: 1px solid rgba(59, 130, 246, 0.45);
}

.badge-default {
    color: #cbd5e1;
    background-color: rgba(148, 163, 184, 0.20);
    border: 1px solid rgba(148, 163, 184, 0.40);
}

.dot-needs_you { color: #d7ff3f; font-size: 10px; }
.dot-working { color: #38bdf8; font-size: 10px; }
.dot-idle { color: #94a3b8; font-size: 10px; }
.dot-done { color: #64748b; font-size: 10px; }

.ah-name {
    font-size: 12px;
    font-weight: 600;
    color: #f1f5f9;
}

.ah-name-done {
    color: #8b9bb0;
}

.ah-helpers {
    font-size: 10px;
    font-weight: 700;
    color: #7dd3fc;
    background-color: rgba(56, 189, 248, 0.16);
    border-radius: 5px;
    padding: 0 4px;
}

.ah-subtitle {
    font-size: 10px;
    color: #94a3b8;
}

.ah-detail {
    font-size: 11px;
    color: #cbd5e1;
}

.ah-detail-needs_you {
    color: #ebff8c;
    font-weight: 600;
}

.ah-detail-done {
    color: #64748b;
}

.ah-body-btn {
    background: transparent;
    border: none;
    box-shadow: none;
    padding: 0;
    min-height: 0;
}

.ah-btn {
    min-width: 24px;
    min-height: 22px;
    padding: 0 6px;
    border-radius: 6px;
    font-size: 11px;
    font-weight: 700;
    color: #cbd5e1;
    background-color: rgba(255, 255, 255, 0.07);
    border: 1px solid rgba(255, 255, 255, 0.11);
}

.ah-btn-jump:hover {
    color: #ffffff;
    background-color: rgba(56, 189, 248, 0.28);
    border-color: #38bdf8;
}

.ah-btn-close:hover {
    color: #fecaca;
    background-color: rgba(248, 113, 113, 0.24);
    border-color: #f87171;
}

.ah-btn-close-armed {
    color: #ffffff;
    background-color: rgba(239, 68, 68, 0.44);
    border-color: #ef4444;
    font-size: 10px;
}

.ah-actions {
    margin-top: 4px;
    padding-top: 5px;
    border-top: 1px solid rgba(255, 255, 255, 0.08);
}

.action-done { color: #34d399; font-size: 10px; font-weight: 700; }
.action-running { color: #38bdf8; font-size: 10px; font-weight: 700; }
.action-failed { color: #f87171; font-size: 10px; font-weight: 700; }
.action-tool { color: #94a3b8; font-size: 10px; font-weight: 700; }
.action-title { color: #cbd5e1; font-size: 10px; }
"""


def run_app() -> int:
    """Launch the GTK4 Agent Huddle fallback window."""
    import gi

    gi.require_version("Gtk", "4.0")
    from gi.repository import Gdk, GLib, Gtk, Pango

    class HuddleWindow(Gtk.ApplicationWindow):
        def __init__(self, app: Gtk.Application) -> None:
            super().__init__(application=app, title="Agent Huddle")
            self.add_css_class("ah-window")
            self.set_default_size(320, 260)
            self.set_size_request(320, 44)
            self.set_resizable(True)

            self.state_dir = resolve_state_dir()
            self.state_path = os.path.join(self.state_dir, "state.json")
            self.last_mtime_ns: Optional[int] = None
            self.collapsed = False
            self.expanded_ids: set[str] = set()
            self.armed_close: dict[str, int] = {}
            self.current_state = empty_state()

            self.root_box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6)
            self.root_box.add_css_class("ah-root")
            self.set_child(self.root_box)

            self.header = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=6)
            self.header.add_css_class("ah-header")

            title = Gtk.Label(label="AGENT HUDDLE", xalign=0.0)
            title.add_css_class("ah-title")
            title.set_hexpand(True)
            self.header.append(title)

            self.count_pill = Gtk.Label(label="0")
            self.count_pill.add_css_class("ah-count-pill")
            self.header.append(self.count_pill)

            self.collapse_btn = Gtk.Button(label="−")
            self.collapse_btn.add_css_class("ah-header-btn")
            self.collapse_btn.connect("clicked", self._on_toggle_collapse)
            self.header.append(self.collapse_btn)

            self.root_box.append(self.header)

            self.scrolled = Gtk.ScrolledWindow()
            self.scrolled.set_policy(Gtk.PolicyType.NEVER, Gtk.PolicyType.AUTOMATIC)
            self.scrolled.set_vexpand(True)
            self.scrolled.set_propagate_natural_height(True)
            self.scrolled.set_max_content_height(460)

            self.list_box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6)
            self.scrolled.set_child(self.list_box)
            self.root_box.append(self.scrolled)

            self._reload_state(force=True)
            self.poll_source = GLib.timeout_add(500, self._poll_state)
            self.connect("close-request", self._on_close_request)

        def _on_close_request(self, _win: Gtk.Window) -> bool:
            if self.poll_source:
                GLib.source_remove(self.poll_source)
                self.poll_source = 0
            for timer_id in list(self.armed_close.values()):
                GLib.source_remove(timer_id)
            self.armed_close.clear()
            return False

        def _on_toggle_collapse(self, _btn: Gtk.Button) -> None:
            self.collapsed = not self.collapsed
            self.scrolled.set_visible(not self.collapsed)
            self.collapse_btn.set_label("+" if self.collapsed else "−")
            if self.collapsed:
                self.header.add_css_class("ah-header-collapsed")
                self.set_default_size(320, 46)
            else:
                self.header.remove_css_class("ah-header-collapsed")
                self.set_default_size(320, 260)

        def _poll_state(self) -> bool:
            self._reload_state(force=False)
            return True

        def _reload_state(self, force: bool = False) -> None:
            try:
                mtime_ns = os.stat(self.state_path).st_mtime_ns
            except OSError:
                mtime_ns = None
            if not force and mtime_ns == self.last_mtime_ns:
                return
            self.last_mtime_ns = mtime_ns
            self.current_state = load_state(self.state_dir)
            self._render()

        def _clear_list(self) -> None:
            child = self.list_box.get_first_child()
            while child is not None:
                nxt = child.get_next_sibling()
                self.list_box.remove(child)
                child = nxt

        def _render(self) -> None:
            self._clear_list()
            counts = self.current_state.get("counts", {})
            agents = self.current_state.get("agents", [])
            total = int(counts.get("total", len(agents)))
            needs_you = int(counts.get("needs_you", 0))
            working = int(counts.get("working", 0))

            self.count_pill.set_label(str(total))
            self.count_pill.remove_css_class("ah-count-needs_you")
            self.count_pill.remove_css_class("ah-count-working")
            if needs_you > 0:
                self.count_pill.add_css_class("ah-count-needs_you")
            elif working > 0:
                self.count_pill.add_css_class("ah-count-working")

            active_ids = {format_agent_row(a)["id"] for a in agents}
            self.expanded_ids.intersection_update(active_ids)

            if not agents:
                empty = Gtk.Label(label="No active agent sessions")
                empty.add_css_class("ah-empty")
                self.list_box.append(empty)
                return

            for raw_agent in agents:
                row_data = format_agent_row(raw_agent)
                self.list_box.append(self._build_row(row_data))

        def _build_row(self, row: dict[str, Any]) -> Gtk.Widget:
            mood = row["mood"]
            is_done = mood == "done"
            agent_id = row["id"]

            card = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=3)
            card.add_css_class("ah-row")
            card.add_css_class(f"ah-row-{mood}")

            top = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=5)

            badge = Gtk.Label(label=row["badge"])
            badge.add_css_class("badge")
            badge.add_css_class(row["badge_class"])
            top.append(badge)

            dot = Gtk.Label(label=row["mood_dot"])
            dot.add_css_class(f"dot-{mood}")
            top.append(dot)

            name_lbl = Gtk.Label(label=row["name"], xalign=0.0)
            name_lbl.set_ellipsize(Pango.EllipsizeMode.END)
            name_lbl.set_hexpand(True)
            name_lbl.add_css_class("ah-name")
            if is_done:
                name_lbl.add_css_class("ah-name-done")
            top.append(name_lbl)

            if row["helpers_badge"]:
                helper_lbl = Gtk.Label(label=row["helpers_badge"])
                helper_lbl.add_css_class("ah-helpers")
                top.append(helper_lbl)

            jump_btn = Gtk.Button(label="↗")
            jump_btn.set_tooltip_text("Jump to session")
            jump_btn.add_css_class("ah-btn")
            jump_btn.add_css_class("ah-btn-jump")
            jump_btn.connect("clicked", lambda _b, r=row: self._send_focus(r))
            top.append(jump_btn)

            armed = agent_id in self.armed_close
            close_btn = Gtk.Button(label="Close?" if armed else "×")
            close_btn.set_tooltip_text("Click twice to close/dismiss")
            close_btn.add_css_class("ah-btn")
            close_btn.add_css_class("ah-btn-close-armed" if armed else "ah-btn-close")
            close_btn.connect("clicked", lambda _b, r=row: self._on_close_click(r))
            top.append(close_btn)

            card.append(top)

            body_box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=2)
            if row["subtitle"]:
                sub_lbl = Gtk.Label(label=row["subtitle"], xalign=0.0)
                sub_lbl.set_ellipsize(Pango.EllipsizeMode.END)
                sub_lbl.add_css_class("ah-subtitle")
                body_box.append(sub_lbl)

            detail_lbl = Gtk.Label(label=row["detail"], xalign=0.0)
            detail_lbl.set_ellipsize(Pango.EllipsizeMode.END)
            detail_lbl.add_css_class("ah-detail")
            if mood == "needs_you":
                detail_lbl.add_css_class("ah-detail-needs_you")
            elif is_done:
                detail_lbl.add_css_class("ah-detail-done")
            body_box.append(detail_lbl)

            body_btn = Gtk.Button()
            body_btn.add_css_class("ah-body-btn")
            body_btn.set_child(body_box)
            body_btn.connect("clicked", lambda _b, aid=agent_id: self._toggle_expand(aid))
            card.append(body_btn)

            if agent_id in self.expanded_ids:
                actions_box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=3)
                actions_box.add_css_class("ah-actions")
                if not row["actions"]:
                    none_lbl = Gtk.Label(label="No recent tool actions", xalign=0.0)
                    none_lbl.add_css_class("ah-subtitle")
                    actions_box.append(none_lbl)
                else:
                    for act in row["actions"]:
                        arow = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=6)
                        g_lbl = Gtk.Label(label=act["glyph"])
                        g_lbl.add_css_class(act["glyph_class"])
                        t_lbl = Gtk.Label(label=act["tool"])
                        t_lbl.add_css_class("action-tool")
                        desc_lbl = Gtk.Label(label=act["title"], xalign=0.0)
                        desc_lbl.set_ellipsize(Pango.EllipsizeMode.END)
                        desc_lbl.set_hexpand(True)
                        desc_lbl.add_css_class("action-title")
                        arow.append(g_lbl)
                        arow.append(t_lbl)
                        arow.append(desc_lbl)
                        actions_box.append(arow)
                card.append(actions_box)

            return card

        def _toggle_expand(self, agent_id: str) -> None:
            if agent_id in self.expanded_ids:
                self.expanded_ids.remove(agent_id)
            else:
                self.expanded_ids.add(agent_id)
            self._render()

        def _send_focus(self, row: dict[str, Any]) -> None:
            payload = {"id": row["id"], "session_id": row["session_id"]}
            threading.Thread(
                target=post_daemon_action,
                args=("/focus", payload, self.state_dir),
                daemon=True,
            ).start()

        def _on_close_click(self, row: dict[str, Any]) -> None:
            agent_id = row["id"]
            if agent_id in self.armed_close:
                timer_id = self.armed_close.pop(agent_id)
                GLib.source_remove(timer_id)
                payload = {"id": agent_id, "session_id": row["session_id"]}
                threading.Thread(
                    target=post_daemon_action,
                    args=("/close", payload, self.state_dir),
                    daemon=True,
                ).start()
                self._render()
                return

            def disarm() -> bool:
                self.armed_close.pop(agent_id, None)
                self._render()
                return False

            self.armed_close[agent_id] = GLib.timeout_add_seconds(3, disarm)
            self._render()

    app = Gtk.Application(application_id="local.agent_huddle.ui")

    def on_activate(application: Gtk.Application) -> None:
        provider = Gtk.CssProvider()
        provider.load_from_data(GTK_CSS.encode("utf-8"))
        display = Gdk.Display.get_default()
        if display is not None:
            Gtk.StyleContext.add_provider_for_display(
                display, provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION
            )
        win = application.props.active_window
        if win is None:
            win = HuddleWindow(application)
        win.present()

    app.connect("activate", on_activate)
    return app.run(sys.argv)


if __name__ == "__main__":
    raise SystemExit(run_app())
