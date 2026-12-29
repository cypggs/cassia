"""Exercise the standalone SSH collector against a temporary SQLite database."""
import contextlib
import io
import json
import pathlib
import runpy
import sqlite3
import tempfile
import unittest
from unittest.mock import patch


class MetricsTest(unittest.TestCase):
    def collect(self, records, events=(), release="fixture"):
        with tempfile.TemporaryDirectory() as tmp:
            home = pathlib.Path(tmp)
            folder = home / "cassia/socket-server/.workspace"
            folder.mkdir(parents=True)
            db = sqlite3.connect(folder / "cassia.db")
            db.executescript("""
                CREATE TABLE usage_records (created_at, record_type, cost_micros,
                    input_tokens, output_tokens, cache_read_tokens, cache_write_tokens);
                CREATE TABLE events (session_id, ts, payload);
                CREATE TABLE approval_audits (created_at);
            """)
            db.executemany("INSERT INTO usage_records VALUES (?,?,?,?,?,?,?)", records)
            db.executemany("INSERT INTO events VALUES (?,?,?)",
                           ((sid, ts, json.dumps(event)) for sid, ts, event in events))
            db.commit()
            db.close()
            output = io.StringIO()
            health = io.BytesIO(json.dumps(dict(sandboxProvider="local", release=release)).encode())
            with patch("pathlib.Path.home", return_value=home), patch("time.time", return_value=86401), \
                    patch("urllib.request.urlopen", return_value=health), contextlib.redirect_stdout(output):
                runpy.run_path(str(pathlib.Path(__file__).with_name("metrics.py")))
            return json.loads(output.getvalue())

    def test_legacy_release_uses_running_worktree(self):
        with patch("subprocess.check_output", side_effect=["123", "running-sha"]) as run:
            self.assertEqual(self.collect([], release=None)["controller"], "running-sha")
            self.assertIn("/proc/123/cwd", run.call_args.args[0])
        with patch("subprocess.check_output", side_effect=OSError):
            self.assertEqual(self.collect([], release=None)["controller"], "unknown")

    def test_empty_window(self):
        data = self.collect([(999, "llm_turn", 0, 1, 0, 0, 0),
                             (86401000, "llm_turn", 0, 1, 0, 0, 0),
                             (1000, "sandbox_runtime", 5, 0, 0, 0, 0)])
        self.assertEqual(data["llm_cost_status"], "no_samples")
        self.assertEqual(data["site_llm_turns"], 0)

    def test_stream_and_legacy_are_not_mixed(self):
        user = dict(type="chat", sender="user")
        reply = dict(type="chat", sender="assistant")
        stream = dict(firstAt=1500, firstTokens=3, tokens=62)
        end = dict(type="statusUpdate", agentStatus="stopped")
        result = self.collect([], [
            ("a", 1000, user), ("b", 1100, user), ("b", 1200, dict(type="toolUsed")),
            ("b", 1250, dict(type="toolUsed")), ("a", 1300, dict(user, steer=True)), ("b", 1350, dict(reply, origin={"kind": "scheduled"})),
            ("a", 2500, dict(reply, stream=stream)), ("b", 1600, dict(reply, stream=stream)),
            ("a", 2700, end), ("b", 2700, end), ("c", 2000, user), ("c", 2010, end),
            ("d", 2000, user), ("d", 2400, reply), ("d", 2500, end),
            ("e", 2500, dict(reply, stream=dict(stream, firstAt=2800))),
        ])["retained_chat"]
        self.assertEqual(result["estimated_visible_tps"], dict(n=1, p50=59, p95=59))
        self.assertEqual(result["sampled_replies"], 2)
        self.assertEqual(result["unsampled_replies"], 2)
        self.assertEqual(result["first_text_before_tools_ms"]["p50"], 500)
        self.assertEqual(result["first_text_after_tools_ms"]["p50"], 400)
        self.assertEqual(result["ended_without_text"], 1)
        self.assertEqual(result["first_tool_before_text_ms"], dict(n=1, p50=100, p95=100))

    def test_mixed_pricing_preserves_usage(self):
        data = self.collect([(1000, "llm_turn", 0, 10, 2, 100, 0),
                             (2000, "llm_turn", 125000, 3, 1, 0, 4)])
        self.assertEqual(data["llm_cost_status"], "unknown")
        self.assertEqual(data["llm_records_with_zero_cost"], 1)
        self.assertEqual(data["site_llm_recorded_usd"], 0.125)
        self.assertEqual(data["site_llm_tokens"], dict(input=13, output=3, cache_read=100, cache_write=4))

    def test_recorded(self):
        data = self.collect([(2000, "llm_turn", 5, 3, 1, 0, 4)])
        self.assertEqual(data["llm_cost_status"], "recorded")


if __name__ == "__main__":
    unittest.main()
