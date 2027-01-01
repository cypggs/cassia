"""Recheck paired inventory probes and archived-session resource samples offline."""
import json
from pathlib import Path
from statistics import median
import subprocess
import sys


def examine(folder):
    paths = sorted(folder.glob("*.jsonl"))
    if not paths:
        raise ValueError("Missing inventory attempts")
    try:
        checked = json.loads(subprocess.check_output(
            ["node", str(Path(__file__).with_name("replay.mjs")), *paths], stderr=subprocess.PIPE))
    except subprocess.CalledProcessError as error:
        raise ValueError("Inconsistent replay evidence") from error
    tasks = {}
    for path, result in zip(paths, checked, strict=True):
        rows = list(map(json.loads, path.read_text().splitlines()))
        if not result["complete"] or result["replayed"] != 3 or result["metered"] != 3:
            raise ValueError("Incomplete attempt, keep the evidence and review it separately")
        key = (result["variant"], result["qty"])
        if key in tasks or any(r["model"] != rows[0]["model"] or r["version"] != rows[0]["version"] for r in rows):
            raise ValueError("Repeated task or mixed releases")
        tasks[key] = rows, result
    return tasks


def arm(tasks):
    checked = [c for rows, c in tasks.values()]
    rows = [r for trace, c in tasks.values() for r in trace]
    turns = [trace[2] for trace, c in tasks.values()]
    steered = [trace[1] for (kind, _), (trace, c) in tasks.items() if kind == "treatment"]
    samples = {(r["model"], r["version"]) for r in rows}
    if len(samples) != 1 or not all(r.get("steerAccepted") for r in steered):
        raise ValueError("Mixed conditions or unobserved edit")
    model, version = samples.pop()
    return dict(model=model, version=version, tasks=len(checked),
                correct=sum(c["numeric"] == "pass" for c in checked),
                single=sum(c["single"] == "pass" for c in checked),
                steered=len(steered), stale=sum(c.get("noStale") == "fail" for c in checked),
                restored=sum(c["restored"] == "pass" for c in checked),
                parkedBeforeResume=(sum(r["parkedBeforeResume"] for r in turns)
                                    if all(type(r.get("parkedBeforeResume")) is bool for r in turns) else None),
                calls=sum(c["calls"] for c in checked), tools=sum(r["tools"] for r in rows),
                tokens={k:sum(r["usage"][k] for r in rows) for k in ("input","output","read","write")},
                usd=sum(c["knownUsd"] for c in checked) if all(c["priced"] == 3 for c in checked) else None,
                taskMs=median(c["ms"] for c in checked),
                lastMs=median(r["ms"] for r in turns),
                lastModelMs=median(r["times"]["model"] for r in turns),
                lastResidualMs=median(r["ms"]-r["times"]["model"] for r in turns))


def archive(folder):
    samples = [line.split(maxsplit=5) for line in (folder/"archive.metrics").read_text().splitlines()]
    # Last five samples after all four archive acks and eight quiet seconds.
    tail = samples[-5:]
    if len(tail) != 5 or not all(json.loads(r[5])["ok"] for r in tail):
        raise ValueError("Missing resource evidence")
    return dict(peakPi=max(int(s[1]) for s in samples), pi=median(int(s[1]) for s in tail),
                parkedAtEnd=median(json.loads(s[5])["parked"] for s in tail)
                if all("parked" in json.loads(s[5]) for s in tail) else None,
                pids=median(int(s[3]) for s in tail),
                memoryMiB=round(median(int(s[4]) for s in tail)/1048576, 2))


def summarize(root):
    data = {}
    for series in ("","archive-"):
        a,b = [examine(root/(series+name)) for name in ("off","on")]
        if a.keys() != b.keys():
            raise ValueError("Unpaired cases")
        for name,tasks in (("off",a),("on",b)):
            item = arm(tasks)
            if not item["version"].endswith("-"+name):
                raise ValueError("Wrong arm")
            if series:
                item.update(archive(root/(series+name)))
            elif any(row[2].get("parkedBeforeResume") is not (name=="on") for row,_ in tasks.values()):
                raise ValueError("Idle condition was not observed")
            data[series+name] = item
    if len({(x["model"],x["version"].rsplit("-",1)[0]) for x in data.values()}) != 1:
        raise ValueError("Model or runtime mismatch")
    if (root/"confirm").is_dir():
        data["confirm"] = arm(examine(root/"confirm"))
    return data


if __name__ == "__main__":
    print(json.dumps(summarize(Path(sys.argv[1])), indent=2))
