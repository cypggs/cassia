"""Replay the 12 anonymized HTML tasks against frozen observations. Never run artifact code."""
import csv
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys

# Required page counts come from verify/cases.json. No overall pass inferred from clean diagnostics.
PAGES = {'noise': 10, 'forms': 15}


def pages(pdf):
    if not pdf.is_file():
        return None
    try:
        result = subprocess.run(['pdfinfo', str(pdf.resolve())], stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, timeout=8, check=True)
    except (OSError, subprocess.SubprocessError):
        return None
    size = re.search(rb'^Pages:\s*(\d+)', result.stdout, re.MULTILINE)
    return int(size[1]) if size else None


def evaluate(root):
    diag = json.loads((root/'measurements/diagnostics.json').read_text())
    prompts = json.loads((root/'verify/cases.json').read_text())
    records = {}
    with (root/'metrics.csv').open(newline='') as file:
        for row in csv.DictReader(file):
            key = row['key']
            if key in records or not re.fullmatch('[abcd]-(book|forms|noise|paper)', key):
                raise ValueError('Repeated or unknown case')
            group, case = key.split('-')
            trace = json.loads((root/'measurements'/(key+'.json')).read_text())
            html = root/'artifacts'/(key+'.html')
            digest = hashlib.sha256(html.read_bytes()).hexdigest() if html.is_file() else ''
            if (digest != row['sha256'] or trace['ms'] != int(row['duration_ms'])
                    or trace['version'][:10] != row['version'] or trace['state'] != row['state']
                    or sum(trace['times'].values()) != trace['ms']):
                raise ValueError('Inconsistent evidence for '+key)
            scans = diag.get(key, []) if digest else []
            expected = PAGES.get(case)
            actual = pages(html.with_suffix('.pdf')) if expected and digest else None
            problems = sorted(set(item for scan in scans for item in scan['issues']))
            if expected and str(expected) not in prompts[case]:
                raise ValueError('Check prompt revision')
            usage = trace.get('usage') or {}
            records[key] = dict(state=trace['state'], file=bool(digest), ms=trace['ms'],
                approvalMs=trace['times']['approval'], output=usage.get('output'), usd=usage.get('usd'),
                model=trace['model'], calls=trace['calls'], problems=problems,
                observedViews=len(scans), expectedPages=expected, printedPages=actual,
                printMatches=None if actual is None else actual == expected)
    pairs = {}
    for case in ('book','forms','noise','paper'):
        a, c = [records[g+'-'+case] for g in 'ac']
        if a['model'] != c['model']:
            raise ValueError('Models do not match')
        # At a cutoff an aborted observation is right censored. Report time differences
        # only for two completed turns. Completed still says nothing about usability.
        ended = all(r['state']=='ended' for r in (a,c))
        pairs[case] = {'ended':[a['state']=='ended', c['state']=='ended'],
                       'deltaMs':c['ms']-a['ms'] if ended else None,
                       'deltaOutput':c['output']-a['output'] if ended and
                         all(r['output'] is not None for r in (a,c)) else None}
    return dict(rubric=1, observations=records, pairs=pairs)


if __name__ == '__main__':
    print(json.dumps(evaluate(Path(sys.argv[1])), indent=2))
