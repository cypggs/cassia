"""Paired inventory experiment -> bounded, read-only RSI evidence. No release authority."""
import json
import re
from pathlib import Path
import sys
from runtime import examine, arm


def review(root):
    off, on = [examine(root / name) for name in ('off', 'on')]
    if off.keys() != on.keys() or {k[0] for k in off} != {'control', 'treatment'}:
        raise ValueError('Require paired control and steering cases')
    base, candidate = arm(off), arm(on)
    prefix = base['version'].removesuffix('-off')
    if not re.fullmatch(r'(continuity|rollout)-[a-f0-9]{12}', prefix):
        raise ValueError('Invalid cohort')
    if (base['version'] != prefix+'-off' or candidate['version'] != prefix+'-on'
            or base['model'] != candidate['model'] or not base['model']):
        raise ValueError('Expected the same model and build')
    regressions = 0
    for key, (before, old) in off.items():
        if type(key[1]) is not int or not 10 < key[1] < 100:
            raise ValueError('Invalid inventory quantity')
        after, new = on[key]
        for rows, checks, enabled in [(before, old, False), (after, new, True)]:
            if rows[2].get('parkedBeforeResume') is not enabled:
                raise ValueError('Missing sleep condition')
            for i, row in enumerate(rows):
                edited = key[0] == 'treatment' and i == 1
                required = {'value','format','noTool','singleReply','steer'}
                if edited:
                    required.update(('afterCorrection','noStaleNumber'))
                if i == 2:
                    required.add('restoredChat')
                if set(row['checks']) != required:
                    raise ValueError('Missing or out-of-scope checks')
                attempts = row['order']
                if (not isinstance(attempts, list) or not attempts or type(attempts[-1]) is not int
                        or row['steers'] != int(edited) or row['calls'] < 1 + int(edited)
                        or row.get('modelErrors') != 0 or 'model' not in row['times']
                        or (edited and (row.get('steerAccepted') is not True
                                        or row['checks'].get('afterCorrection') not in ('pass', 'fail')))
                        or (edited and row['checks'].get('afterCorrection') != row['checks']['value'])
                        or not all(value in ('pass', 'fail') for value in row['checks'].values())
                        or attempts.count('steer') != int(edited)
                        or any(type(x) is not int and x != 'steer' for x in attempts)
                        or not all(type(n) is int and n >= 0 for n in
                                   [row['ms'], row['calls'], row['tools'], row['steers'], *row['times'].values(),
                                    *(row['usage'][k] for k in ('input','output','read','write'))])):
                    raise ValueError('Invalid trace evidence')
            if any(v == 'unknown' for v in checks.values()):
                raise ValueError('Inconclusive checks')
        # Check per case, so improvements on a different case cannot cancel regressions.
        regressions += any(new.get(k) == 'fail' for k in ('numeric','format','noTool','steer','restored','noStale','single'))
    return dict(schema=1, cohort=prefix, pairs=len(off), edited=base['steered'],
                staleBefore=base['stale'], staleAfter=candidate['stale'], failedCases=regressions,
                residualBeforeMs=base['lastResidualMs'], residualAfterMs=candidate['lastResidualMs'],
                callsBefore=base['calls'], callsAfter=candidate['calls'],
                tokensBefore=sum(base['tokens'].values()), tokensAfter=sum(candidate['tokens'].values()))


if __name__ == '__main__':
    # An incomplete run must not be emitted as a successful report.
    print(json.dumps(review(Path(sys.argv[1])), allow_nan=False, indent=2))
