"""Read-only, host-side 24 hour aggregate. Never export chat content or identifiers."""
import json
import math
import pathlib
import re
import sqlite3
import subprocess
import time
import urllib.request

home = pathlib.Path.home()
repo = home / "cassia"
folder = home / ".cassia-evolution" / "signals"
now = int(time.time())
since = now - 86400
with urllib.request.urlopen("http://127.0.0.1:4000/healthz", timeout=5) as resp:
    health = json.load(resp)
db = sqlite3.connect((repo / "socket-server/.workspace/cassia.db").as_uri() + "?mode=ro", uri=True)
db.execute("pragma query_only=on")
def counts(query):
    return dict(db.execute(query, (since * 1000,)))

data = {
    "from_epoch": since,
    "until_epoch": now,
    "controller": health.get("release") or subprocess.check_output(
        ["git", "-C", repo, "rev-parse", "HEAD"], text=True).strip(),
    "provider": health["sandboxProvider"],
    "status_events": counts("""select json_extract(payload,'$.agentStatus'), count(*) from events
        where ts>=? and json_extract(payload,'$.type')='statusUpdate'
        and json_extract(payload,'$.agentStatus') in ('running','failed','stopped') group by 1"""),
    "approval_requests": db.execute("select count(*) from approval_audits where created_at>=?", (since*1000,)).fetchone()[0],
    "llm_records_with_zero_cost": db.execute("""select count(*) from usage_records
        where created_at>=? and record_type='llm_turn' and cost_micros=0""", (since * 1000,)).fetchone()[0],
    "site_llm_recorded_usd": db.execute("""select coalesce(sum(cost_micros),0) from usage_records
        where created_at>=? and record_type='llm_turn'""", (since * 1000,)).fetchone()[0] / 1_000_000,
}
if health.get("evolution"):
    # journalctl --grep exits 1 when the selected window is empty.
    p = subprocess.run(["journalctl", "-u", "cassia-socket", "--since", "@" + str(since),
        "--quiet", "--no-pager", "-o", "cat", "--grep", r"^\[evolution\] "],
        text=True, capture_output=True)
    if p.returncode not in (0, 1) or p.stderr.strip():
        raise RuntimeError("Cannot read journal")
    samples = sorted(map(int, re.findall(r"^\[evolution\] first_text_ms=(\d+)$", p.stdout, re.M)))
    outcomes = re.findall(r"^\[evolution\] outcome=(completed|aborted|failed) steers=(\d+)$", p.stdout, re.M)
    data["first_text_ms"] = {"n": len(samples), **{
        "p" + str(k): samples[math.ceil(len(samples)*k/100)-1] if samples else None for k in (50,95)}}
    data["jobs"] = {k: sum(state == k for state,_ in outcomes) for k in ("completed","aborted","failed")}
    data["jobs"]["with_steers"] = sum(int(n) > 0 for _, n in outcomes)
    data["suggestions"] = [topic for topic in ("speed", "completion", "intervention")
        if any(f.stat().st_mtime >= since for f in folder.glob("????-??-??-" + topic))]
print(json.dumps(data))
