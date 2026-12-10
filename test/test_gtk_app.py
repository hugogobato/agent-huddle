import http.server
import importlib.util
import json
import os
import pwd
import py_compile
import tempfile
import threading
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
GTK_APP_PATH = REPO_ROOT / "gtk-app" / "agent-huddle-ui.py"


def load_gtk_module():
    spec = importlib.util.spec_from_file_location("agent_huddle_ui", str(GTK_APP_PATH))
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class TestGtkFallbackApp(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.mod = load_gtk_module()

    def test_py_compile_succeeds(self) -> None:
        py_compile.compile(str(GTK_APP_PATH), doraise=True)

    def test_resolve_state_dir_respects_override_and_passwd_home(self) -> None:
        override = self.mod.resolve_state_dir({"AGENT_HUDDLE_HOME": "/tmp/custom-huddle"})
        self.assertEqual(override, "/tmp/custom-huddle")

        expected_home = pwd.getpwuid(os.getuid()).pw_dir
        default_dir = self.mod.resolve_state_dir({"HOME": "/tmp/fake-agy-profile-home"})
        self.assertEqual(default_dir, os.path.join(expected_home, ".agent-huddle"))

    def test_load_state_and_server_info(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            # Missing files yield safe defaults
            empty = self.mod.load_state(tmpdir)
            self.assertEqual(empty["agents"], [])
            self.assertEqual(empty["counts"]["total"], 0)
            self.assertIsNone(self.mod.load_server_info(tmpdir))

            # Corrupt JSON yields safe defaults
            Path(tmpdir, "state.json").write_text("{not valid json", encoding="utf-8")
            Path(tmpdir, "server.json").write_text("corrupt", encoding="utf-8")
            self.assertEqual(self.mod.load_state(tmpdir)["agents"], [])
            self.assertIsNone(self.mod.load_server_info(tmpdir))

            # Valid JSON loads cleanly
            snapshot = {
                "updated_at": "2026-12-10T12:00:00.000Z",
                "daemon_pid": 4321,
                "port": 51234,
                "counts": {"total": 2, "working": 1, "needs_you": 1, "idle": 0},
                "agents": [
                    {"id": "claude:s1", "session_id": "s1", "agent": "claude", "mood": "needs_you"},
                    {"id": "codex:s2", "session_id": "s2", "agent": "codex", "mood": "working"},
                ],
            }
            Path(tmpdir, "state.json").write_text(json.dumps(snapshot), encoding="utf-8")
            Path(tmpdir, "server.json").write_text(
                json.dumps({"port": 51234, "token": "secret-tok", "pid": 4321}),
                encoding="utf-8",
            )

            loaded = self.mod.load_state(tmpdir)
            self.assertEqual(loaded["counts"]["total"], 2)
            self.assertEqual(loaded["counts"]["needs_you"], 1)
            self.assertEqual(len(loaded["agents"]), 2)

            srv = self.mod.load_server_info(tmpdir)
            self.assertEqual(srv, {"port": 51234, "token": "secret-tok", "pid": 4321})

    def test_format_agent_row_across_claude_codex_agy_moods(self) -> None:
        claude_row = self.mod.format_agent_row(
            {
                "id": "claude:c1",
                "session_id": "c1",
                "agent": "claude",
                "name": "Fix login race",
                "project": "agent-huddle",
                "host_label": "VS Code",
                "mood": "needs_you",
                "detail": "has a question for you",
                "helpers": 0,
                "actions": [],
            }
        )
        self.assertEqual(claude_row["badge"], "CLAUDE")
        self.assertEqual(claude_row["badge_class"], "badge-claude")
        self.assertEqual(claude_row["mood"], "needs_you")
        self.assertEqual(claude_row["subtitle"], "agent-huddle · VS Code")
        self.assertEqual(claude_row["detail"], "has a question for you")
        self.assertEqual(claude_row["helpers_badge"], "")

        codex_row = self.mod.format_agent_row(
            {
                "id": "codex:x1",
                "session_id": "x1",
                "agent": "codex",
                "name": "Refactor parser",
                "project": "App_Savings",
                "host_label": "Ptyxis",
                "mood": "working",
                "detail": "editing server.mjs",
                "helpers": 2,
                "actions": [
                    {"id": "1", "tool": "Read", "title": "a.js", "state": "done"},
                    {"id": "2", "tool": "Read", "title": "b.js", "state": "done"},
                    {"id": "3", "tool": "Edit", "title": "c.js", "state": "done"},
                    {"id": "4", "tool": "Bash", "title": "npm test", "state": "failed"},
                    {"id": "5", "tool": "Edit", "title": "d.js", "state": "done"},
                    {"id": "6", "tool": "Bash", "title": "node --test", "state": "running"},
                ],
            }
        )
        self.assertEqual(codex_row["badge"], "CODEX")
        self.assertEqual(codex_row["badge_class"], "badge-codex")
        self.assertEqual(codex_row["helpers_badge"], "+2")
        self.assertEqual(len(codex_row["actions"]), 5)
        self.assertEqual(codex_row["actions"][0]["id"], "2")
        self.assertEqual(codex_row["actions"][2]["glyph"], "✕")
        self.assertEqual(codex_row["actions"][4]["glyph"], "⋯")

        agy_row = self.mod.format_agent_row(
            {
                "id": "agy:a1",
                "session_id": "a1",
                "agent": "agy",
                "project": "research",
                "host_label": "VS Code",
                "mood": "done",
                "detail": "",
            }
        )
        self.assertEqual(agy_row["badge"], "AGY")
        self.assertEqual(agy_row["badge_class"], "badge-agy")
        self.assertEqual(agy_row["name"], "research")
        self.assertEqual(agy_row["detail"], "session ended")

    def test_post_daemon_action_against_mock_http_server(self) -> None:
        received = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                auth = self.headers.get("Authorization", "")
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length).decode("utf-8")
                body = json.loads(raw) if raw else {}
                received.append({"path": self.path, "auth": auth, "body": body})

                if auth != "Bearer test-token-123":
                    payload = json.dumps({"ok": False, "error": "forbidden"}).encode("utf-8")
                    self.send_response(403)
                else:
                    payload = json.dumps({"ok": True, "path": self.path}).encode("utf-8")
                    self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, format, *args):  # noqa: A002
                return

        server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()

        try:
            with tempfile.TemporaryDirectory() as tmpdir:
                Path(tmpdir, "server.json").write_text(
                    json.dumps({"port": port, "token": "test-token-123", "pid": os.getpid()}),
                    encoding="utf-8",
                )

                ok, status, resp = self.mod.post_daemon_action(
                    "/focus",
                    {"id": "claude:c1", "session_id": "c1"},
                    state_dir=tmpdir,
                )
                self.assertTrue(ok)
                self.assertEqual(status, 200)
                self.assertTrue(resp["ok"])

                ok2, status2, _ = self.mod.post_daemon_action(
                    "/close",
                    {"id": "codex:x1", "session_id": "x1"},
                    server_info={"port": port, "token": "wrong-token"},
                )
                self.assertFalse(ok2)
                self.assertEqual(status2, 403)

                self.assertEqual(len(received), 2)
                self.assertEqual(received[0]["path"], "/focus")
                self.assertEqual(received[0]["auth"], "Bearer test-token-123")
                self.assertEqual(received[0]["body"], {"id": "claude:c1", "session_id": "c1"})
                self.assertEqual(received[1]["path"], "/close")

            # Missing server.json returns clean offline response without raising
            with tempfile.TemporaryDirectory() as empty_dir:
                ok_off, status_off, err_off = self.mod.post_daemon_action(
                    "/focus", {"session_id": "x"}, state_dir=empty_dir
                )
                self.assertFalse(ok_off)
                self.assertEqual(status_off, 0)
                self.assertEqual(err_off.get("error"), "daemon_offline")
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    unittest.main()
