import copy
import csv
import json
from pathlib import Path
import tempfile
import unittest

from review import review
from warehouse import expected, verify


class Evidence(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def test_warehouse(self):
        path = self.root / 'orders.csv'
        def check(rows):
            with path.open('w', newline='', encoding='utf-8-sig') as f:
                csv.writer(f).writerows(rows)
            return verify(path)
        self.assertEqual(expected(False)[-1], ['合计', '2182', '7382', '1593602'])
        self.assertEqual(expected()[-1], ['合计', '2182', '7382', '1597067'])
        self.assertTrue(check(expected())['ok'])
        self.assertEqual(check(expected(False))['issue'], 'stale_price')
        for i, value in [(1, '728.0'), (2, '0'), (3, '=1+2')]:
            rows = expected()
            rows[1][i] = value
            self.assertFalse(check(rows)['ok'])
        self.assertFalse(check(expected()[:-1])['ok'])

    def test_paired_gate_replays_the_sequence_and_never_drops_a_case(self):
        cases = Path(__file__).parent / 'cases'
        for name in ('off', 'on'):
            (self.root/name).mkdir()
            for variant in ('control', 'treatment'):
                rows = list(map(json.loads, (cases / ('29-'+variant+'.jsonl')).read_text().splitlines()))
                for row in rows:
                    row.update(version='continuity-0123456789ab-'+name, model='fixture')
                rows[-1]['parkedBeforeResume'] = name == 'on'
                path = self.root/name/(variant+'.jsonl')
                path.write_text(''.join(json.dumps(r)+'\n' for r in rows))
        self.assertEqual(review(self.root)['failedCases'], 1)
        def change(key, value):
            modified = copy.deepcopy(rows)
            modified[1][key] = value
            path.write_text(''.join(json.dumps(r)+'\n' for r in modified))
        for key, value in [('model','wrong'), ('steerAccepted',False), ('tools',-1)]:
            change(key, value)
            with self.assertRaises(ValueError):
                review(self.root)
        partial = rows[1]['checks'].copy()
        partial.pop('afterCorrection')
        change('checks', partial)
        with self.assertRaises(ValueError):
            review(self.root)
        change('checks',dict(rows[1]['checks'],steer='skip'))
        with self.assertRaises(ValueError):
            review(self.root)
        path.unlink()
        with self.assertRaises(ValueError):
            review(self.root)
