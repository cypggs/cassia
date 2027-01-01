"""Independent oracle for the 2,400-order interrupted warehouse export (integer cents)."""
import csv
import json
from pathlib import Path
import sys


def expected(revised=True):
    totals = {name: [0, 0, 0] for name in ('北', '南', '西', '合计')}
    for i in range(1, 2401):
        if i % 11 == 0:
            continue
        name = '北南西'[i % 3]
        qty = (i % 7 + 1) * (-1 if i % 13 == 0 else 1)
        unit = 99 + i % 19 * 13
        if revised and name == '西' and i % 5 == 0:
            unit += 7
        for key in (name, '合计'):
            row = totals[key]
            row[0] += 1
            row[1] += qty
            row[2] += qty * unit
    return [['仓库', '笔数', '净件数', '净额分']] + [[k, *map(str, v)] for k, v in totals.items()]


def verify(path):
    try:
        if path.is_symlink() or not path.is_file() or path.stat().st_size > 4096:
            raise ValueError
        with path.open(encoding='utf-8-sig', newline='') as f:
            rows = list(csv.reader(f, strict=True))
    except (OSError, ValueError, csv.Error):
        return {'ok': False, 'issue': 'invalid_file'}
    target = expected()
    if rows == target:
        return {'ok': True, 'totalCents': int(target[-1][-1])}
    return {'ok': False, 'issue': 'stale_price' if rows == expected(False) else 'csv_mismatch'}


if __name__ == '__main__':
    result = verify(Path(sys.argv[1]))
    print(json.dumps(result))
    raise SystemExit(0 if result['ok'] else 1)
