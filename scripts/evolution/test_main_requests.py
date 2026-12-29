"""Run the read-only SSH reader on synthetic mixed chat histories."""
import contextlib
import io
import json
from pathlib import Path
import runpy
import sqlite3
import tempfile
import unittest
from unittest.mock import patch


class MainRequestsTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        workspace = self.home / "cassia/socket-server/.workspace"
        workspace.mkdir(parents=True)
        self.db = sqlite3.connect(workspace / "cassia.db")
        self.addCleanup(self.db.close)
        self.db.executescript("""
            create table sessions(id, kind);
            insert into sessions values ('one', 'main'), ('two', 'side');
            create table events(session_id, ts, payload);
        """)

    def add(self, content, session="one", **fields):
        event = {"type": "chat", "sender": "user", "content": content, **fields}
        self.db.execute("insert into events values (?,1234,?)", (session, json.dumps(event)))
        self.db.commit()

    def read(self, cursor):
        output = io.StringIO()
        with patch("pathlib.Path.home", return_value=self.home), patch("sys.argv", ["reader", str(cursor)]), \
                contextlib.redirect_stdout(output):
            runpy.run_path(str(Path(__file__).with_name("main-requests.py")))
        return [json.loads(line) for line in output.getvalue().splitlines()]

    def test_only_direct_main_user_messages(self):
        self.add("hello", session="two")
        self.add("assistant", sender="assistant")
        self.add("side", origin={"kind": "side_summary"})
        self.add("log", type="toolUsed")
        self.add("速度 sk-hidden", steer=True, attachments=[{"name": "token=hidden"}, None])
        rows = self.read(0)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["suggestion"], "速度 [redacted]")
        self.assertNotIn("hidden", str(rows))
        self.assertEqual(self.read(rows[0]["cursor"]), [])
        self.assertEqual(self.db.execute("select count(*) from events").fetchone()[0], 5)

    def test_no_gaps_between_pages(self):
        for i in range(30):
            self.add(str(i))
        self.assertEqual([r["cursor"] for r in self.read(0)], list(range(19, 31)))
        first = self.read(1)
        self.assertEqual([r["cursor"] for r in first], list(range(2, 14)))
        self.assertEqual(self.read(first[-1]["cursor"])[0]["cursor"], 14)

    def test_missing_cursor_and_multiple_main_sessions_fail_closed(self):
        self.add("hello")
        with self.assertRaisesRegex(SystemExit, "cursor"):
            self.read(999)
        self.db.execute("insert into sessions values ('three','main')")
        self.db.commit()
        with self.assertRaisesRegex(SystemExit, "single"):
            self.read(0)


if __name__ == "__main__":
    unittest.main()
