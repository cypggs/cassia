import csv
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from sales import verify_sales


class SalesTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        east = [["东区", "2", "12.50", "完成", "25"],
                ["东区", "1", "12.5", "退货", "-12.50"],
                ["东区", "2", "1.25", "完成", "2.5"]]
        west = [["西区", "1", "10", "完成", "10"], ["西区", "3", "2", "完成", "6"]]
        self.views = []
        for label, region, net, rows in (("all", "全部", 31, east + west),
                                        ("east", "东区", 15, east), ("west", "西区", 16, west)):
            self.views.append(dict(label=label, v=region, rows=rows,
                                   visible=f"本月净销售\n净额（元）\n{net}.00\n计入笔数\n{len(rows)}"))
            self.export(label, rows[::-1])
        self.sizes = [dict(width=w, page=w, table=w-20, container=w-20, issues=[])
                      for w in (360, 390, 430, 1280)]

    def export(self, label, rows):
        with (self.root / f"{label}.csv").open("w", encoding="utf-8-sig", newline="") as f:
            writer = csv.writer(f)
            writer.writerow(["区域", "数量", "单价", "状态", "净额"])
            writer.writerows(rows)

    def check(self):
        (self.root / "sales.json").write_text(json.dumps(self.views))
        (self.root / "geometry.json").write_text(json.dumps(self.sizes))
        return verify_sales(self.root)

    def test_equivalent_prices_and_sort_order(self):
        self.assertTrue(self.check()["ok"])

    def test_filtered_summary_and_region(self):
        self.views[1].update(v="全部", visible="本月净销售\n净额（元）\n31\n计入笔数\n3")
        self.views[2]["visible"] = "本月净销售\n净额（元）\n16\n计入笔数\n5"
        self.assertEqual(self.check()["issues"], ["east.filter", "east.summary", "west.summary"])

    def test_cancelled_duplicate_and_wrong_region(self):
        self.views[0]["rows"].append(["西区", "3", "8", "取消", "24"])
        self.views[1]["rows"][1] = self.views[1]["rows"][0]
        self.export("west", self.views[1]["rows"][:2])
        self.assertEqual(self.check()["issues"], ["all.dom", "east.dom", "west.csv"])

    def test_bad_value_in_both_outputs(self):
        rows = self.views[1]["rows"]
        for bad in ("12.5", "-12.500001", "=0-12.5", "NaN", "-125e-1", ""):
            with self.subTest(value=bad):
                rows[1][-1] = bad
                self.export("east", rows)
                self.assertEqual(self.check()["issues"], ["all.dom", "east.csv", "east.dom"])

    def test_header_and_missing_file(self):
        file = self.root / "all.csv"
        file.write_bytes(file.read_bytes().replace("数量".encode(), b"count"))
        (self.root / "west.csv").unlink()
        self.assertEqual(self.check()["issues"], ["all.header", "west.csv", "west.header"])

    def test_layout_separate_from_content(self):
        self.sizes[0]["table"] = 420
        self.sizes[1]["issues"] = ["table-horizontal-overflow"]
        self.sizes[2]["page"] = 480
        self.assertEqual(self.check(), {"ok": False, "issues": ["page.overflow", "table.overflow"],
                                       "clippedWidths": [360, 390]})

    def test_incomplete_captures_cannot_pass(self):
        self.views[1] = self.views[0]
        self.sizes.pop()
        issues = self.check()["issues"]
        self.assertIn("geometry.missing", issues)
        self.assertIn("east.dom", issues)
