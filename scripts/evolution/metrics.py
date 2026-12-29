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
    return dict(db.execute(query, (since * 1000, now * 1000)))

# A gateway may return nonzero usage with zero prices. Keep measured
# tokens available even when the provider bill cannot be inferred.
turns, zero_cost, micros, inputs, outputs, reads, writes = db.execute("""
    SELECT count(*), count(*) FILTER (WHERE cost_micros = 0),
           coalesce(sum(cost_micros),0), coalesce(sum(input_tokens),0),
           coalesce(sum(output_tokens),0), coalesce(sum(cache_read_tokens),0),
           coalesce(sum(cache_write_tokens),0)
    FROM usage_records WHERE record_type='llm_turn' AND created_at>=? AND created_at<?
""", (since * 1000, now * 1000)).fetchone()

data = {
    "from_epoch": since,
    "until_epoch": now,
    "controller": health.get("release") or subprocess.check_output(
        ["git", "-C", repo, "rev-parse", "HEAD"], text=True).strip(),
    "provider": health["sandboxProvider"],
    "status_events": counts("""select json_extract(payload,'$.agentStatus'), count(*) from events
        where ts>=? and ts<? and json_extract(payload,'$.type')='statusUpdate'
        and json_extract(payload,'$.agentStatus') in ('running','failed','stopped') group by 1"""),
    "approval_requests": db.execute("select count(*) from approval_audits where created_at>=? and created_at<?", (since*1000, now*1000)).fetchone()[0],
    "site_llm_turns": turns,
    "site_llm_tokens": {"input": inputs, "output": outputs, "cache_read": reads, "cache_write": writes},
    "llm_records_with_zero_cost": zero_cost,
    "site_llm_recorded_usd": micros / 1_000_000,
    "llm_cost_status": "no_samples" if not turns else "unknown" if zero_cost else "recorded",
}
if health.get("evolution"):
    # journalctl --grep exits 1 when the selected window is empty.
    p = subprocess.run(["journalctl", "-u", "cassia-socket", "--since", "@" + str(since),
        "--quiet", "--no-pager", "-o", "cat", "--grep", r"^\[evolution\] "],
        text=True, capture_output=True)
    if p.returncode not in (0, 1) or p.stderr.strip():
        raise RuntimeError("Cannot read journal")
    for name in ("start_ms", "first_activity_ms", "first_text_ms", "tool_first_activity_ms"):
        samples = sorted(map(int, re.findall(r"^\[evolution\] " + name + r"=(\d+)$", p.stdout, re.M)))
        data[name] = {"n": len(samples), **{
            "p" + str(k): samples[math.ceil(len(samples)*k/100)-1] if samples else None for k in (50,95)}}
    outcomes = re.findall(r"^\[evolution\] outcome=(completed|aborted|failed) steers=(\d+)$", p.stdout, re.M)
    data["jobs"] = {k: sum(state == k for state,_ in outcomes) for k in ("completed","aborted","failed")}
    data["jobs"]["with_steers"] = sum(int(n) > 0 for _, n in outcomes)
    data["suggestions"] = [topic for topic in ("speed", "completion", "intervention")
        if any(f.stat().st_mtime >= since for f in folder.glob("????-??-??-" + topic))]
print(json.dumps(data))
