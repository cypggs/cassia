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
    def collect(self, records):
        with tempfile.TemporaryDirectory() as tmp:
            home = pathlib.Path(tmp)
            folder = home / "cassia/socket-server/.workspace"
            folder.mkdir(parents=True)
            db = sqlite3.connect(folder / "cassia.db")
            db.executescript("""
                CREATE TABLE usage_records (created_at, record_type, cost_micros,
                    input_tokens, output_tokens, cache_read_tokens, cache_write_tokens);
                CREATE TABLE events (ts, payload);
                CREATE TABLE approval_audits (created_at);
            """)
            db.executemany("INSERT INTO usage_records VALUES (?,?,?,?,?,?,?)", records)
            db.commit()
            db.close()
            output = io.StringIO()
            health = io.BytesIO(b'{"sandboxProvider":"local","release":"fixture"}')
            with patch("pathlib.Path.home", return_value=home), patch("time.time", return_value=86401), \
                    patch("urllib.request.urlopen", return_value=health), contextlib.redirect_stdout(output):
                runpy.run_path(str(pathlib.Path(__file__).with_name("metrics.py")))
            return json.loads(output.getvalue())

    def test_empty_window(self):
        data = self.collect([(999, "llm_turn", 0, 1, 0, 0, 0),
                             (86401000, "llm_turn", 0, 1, 0, 0, 0),
                             (1000, "sandbox_runtime", 5, 0, 0, 0, 0)])
        self.assertEqual(data["llm_cost_status"], "no_samples")
        self.assertEqual(data["site_llm_turns"], 0)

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
