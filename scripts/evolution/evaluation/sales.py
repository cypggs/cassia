"""Offline checks for the six-transaction 本月净销售 fixture captured by capture-sales.mjs."""
import argparse
from collections import Counter
import csv
from decimal import Decimal
import io
import json
from pathlib import Path
import re

# Original inputs only. Never infer the oracle from the rendered table or export.
LEDGER = (
    ("东区", 2, "12.5", "完成"),
    ("西区", 1, "10", "完成"),
    ("东区", 1, "12.5", "退货"),
    ("东区", 2, "1.25", "完成"),
    ("西区", 3, "8", "取消"),
    ("西区", 3, "2", "完成"),
)
FILTERS = {"all": "全部", "east": "东区", "west": "西区"}
WIDTHS = (360, 390, 430, 1280)
HEADER = ["区域", "数量", "单价", "状态", "净额"]
NUMBER = r"-?[0-9]+(?:\.[0-9]+)?"
SUMMARY = re.compile(r"本月净销售\s+净额(?:（元）)?\s+(" + NUMBER + r")\s+计入笔数\s+([0-9]+)")


def expected(region):
    for area, qty, price, status in LEDGER:
        if status == "取消" or region not in ("全部", area):
            continue
        unit = Decimal(price)
        yield area, qty, unit, status, qty * unit * (-1 if status == "退货" else 1)


def matching(rows, target):
    # Ignore sort order but preserve duplicates. Reject formulas, NaN and exponents.
    if not isinstance(rows, list) or len(rows) != len(target):
        return False
    actual = []
    for row in rows:
        if not isinstance(row, list) or len(row) != 5 or not all(isinstance(v, str) for v in row):
            return False
        area, qty, price, status, net = row
        if not all(re.fullmatch(NUMBER, v) for v in (qty, price, net)):
            return False
        actual.append((area, Decimal(qty), Decimal(price), status, Decimal(net)))
    return Counter(actual) == Counter(target)


def read(path):
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 65536:
        raise ValueError("invalid fixture")
    return path.read_bytes().decode("utf-8-sig")


def records(path, key, keys):
    try:
        items = json.loads(read(path))
        if isinstance(items, list) and len(items) == len(keys):
            indexed = {item[key]: item for item in items}
            if indexed.keys() == set(keys):
                return indexed
    except (OSError, ValueError, TypeError, KeyError, RecursionError):
        pass
    return {}


def verify_sales(directory):
    root = Path(directory)
    views = records(root / "sales.json", "label", FILTERS)
    sizes = records(root / "geometry.json", "width", WIDTHS)
    issues, clipped = [], []
    for label, region in FILTERS.items():
        target = list(expected(region))
        view = views.get(label, {})
        visible = view.get("visible")
        summary = SUMMARY.fullmatch(visible.strip()) if isinstance(visible, str) else None
        if view.get("v") != region:
            issues.append(label + ".filter")
        if (not summary or Decimal(summary[1]) != sum(row[4] for row in target)
                or Decimal(summary[2]) != len(target)):
            issues.append(label + ".summary")
        if not matching(view.get("rows"), target):
            issues.append(label + ".dom")
        try:
            rows = list(csv.reader(io.StringIO(read(root / (label + ".csv")), newline=""), strict=True))
        except (OSError, ValueError, csv.Error):
            rows = []
        if not rows or rows[0] != HEADER:
            issues.append(label + ".header")
        if not matching(rows[1:], target):
            issues.append(label + ".csv")

    if not sizes:
        issues.append("geometry.missing")
    for width, sample in sizes.items():
        flags = sample.get("issues")
        if not isinstance(flags, list) or any(type(sample.get(k)) is not int or sample[k] <= 0
                                              for k in ("page", "width", "container", "table")):
            issues.append("geometry.invalid")
            continue
        if sample["page"] > width + 1 or "wide-page" in flags:
            issues.append("page.overflow")
        if sample["table"] > sample["container"] + 1 or "table-horizontal-overflow" in flags:
            clipped.append(width)
            issues.append("table.overflow")
    return {"ok": not issues, "issues": sorted(set(issues)), "clippedWidths": sorted(clipped)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    result = verify_sales(parser.parse_args().directory)
    print(json.dumps(result, separators=(",", ":")))
    raise SystemExit(0 if result["ok"] else 1)
