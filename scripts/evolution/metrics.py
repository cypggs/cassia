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
def distribution(samples):
    values = sorted(samples)
    return {"n": len(values), **{
        "p" + str(k): values[math.ceil(len(values)*k/100)-1] if values else None for k in (50,95)}}


def stream_stats():
    # Final text and usage are persisted, but the UI estimates speed from
    # visible text after the first delta. Match shared/src/reply-stats.ts.
    # Keep deleted experiment sessions out of this retained-chat measure.
    rates, firsts, tool_firsts = [], [], []
    tool_starts = []
    measured, legacy, no_text = 0, 0, 0
    start = None
    previous = None
    has_tool = has_text = False
    rows = db.execute("""
        SELECT session_id, ts, json_extract(payload, '$.type'), json_extract(payload, '$.sender'),
               json_extract(payload, '$.agentStatus'), json_extract(payload, '$.stream.firstAt'),
               json_extract(payload, '$.stream.firstTokens'), json_extract(payload, '$.stream.tokens')
        FROM events WHERE ts >= ? AND ts < ?
          AND json_extract(payload, '$.type') IN ('chat', 'statusUpdate', 'toolUsed')
          AND json_extract(payload, '$.origin') IS NULL
          AND coalesce(json_extract(payload, '$.steer'), 0)=0
        ORDER BY session_id, rowid
    """, (since*1000, now*1000))
    for session, ts, kind, sender, status, first, initial, tokens in rows:
        if session != previous:
            previous, start = session, None
        if kind == "chat" and sender == "user":
            start, has_tool, has_text = ts, False, False
        elif kind == "toolUsed":
            if start is not None and not has_tool and not has_text and ts >= start:
                tool_starts.append(ts - start)
            has_tool = True
        elif kind == "statusUpdate" and status in ("stopped", "failed"):
            if start is not None and not has_text:
                no_text += 1
            start = None
        elif kind == "chat" and sender == "assistant":
            valid = all(type(v) is int for v in (first, initial, tokens)) and first <= ts and 0 <= initial <= tokens
            if valid:
                measured += 1
                if ts - first >= 500 and tokens > initial:
                    rates.append(round((tokens - initial) * 1000 / (ts - first), 1))
                if start is not None and not has_text and first >= start:
                    (tool_firsts if has_tool else firsts).append(first - start)
            else:
                legacy += 1
            has_text = True
    return {"sampled_replies": measured, "unsampled_replies": legacy,
            "estimated_visible_tps": distribution(rates),
            "first_text_before_tools_ms": distribution(firsts),
            "first_text_after_tools_ms": distribution(tool_firsts),
            "first_tool_before_text_ms": distribution(tool_starts),
            "ended_without_text": no_text}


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

def controller_version():
    if health.get("release"):
        return health["release"]
    # Older releases may run in a separate worktree while ~/cassia stays pinned.
    try:
        pid = subprocess.check_output(
            ["systemctl", "show", "cassia-socket", "-p", "MainPID", "--value"],
            text=True, stderr=subprocess.DEVNULL).strip()
        if pid.isdigit() and int(pid) > 1:
            return subprocess.check_output(
                ["git", "-C", f"/proc/{pid}/cwd", "rev-parse", "HEAD"],
                text=True, stderr=subprocess.DEVNULL).strip()
    except (OSError, subprocess.CalledProcessError):
        pass
    return "unknown"


data = {
    "from_epoch": since,
    "until_epoch": now,
    "controller": controller_version(),
    "provider": health["sandboxProvider"],
    "status_events": counts("""select json_extract(payload,'$.agentStatus'), count(*) from events
        where ts>=? and ts<? and json_extract(payload,'$.type')='statusUpdate'
        and json_extract(payload,'$.agentStatus') in ('running','failed','stopped') group by 1"""),
    "approval_requests": db.execute("select count(*) from approval_audits where created_at>=? and created_at<?", (since*1000, now*1000)).fetchone()[0],
    "retained_chat": stream_stats(),
    "site_llm_turns": turns,
    "site_llm_tokens": {"input": inputs, "output": outputs, "cache_read": reads, "cache_write": writes},
    "llm_records_with_zero_cost": zero_cost,
    "site_llm_recorded_usd": micros / 1_000_000,
    "llm_cost_status": "no_samples" if not turns else "unknown" if zero_cost else "recorded",
}
db.close()
if health.get("evolution"):
    # journalctl --grep exits 1 when the selected window is empty.
    p = subprocess.run(["journalctl", "-u", "cassia-socket", "--since", "@" + str(since),
        "--quiet", "--no-pager", "-o", "cat", "--grep", r"^\[evolution\] "],
        text=True, capture_output=True)
    if p.returncode not in (0, 1) or p.stderr.strip():
        raise RuntimeError("Cannot read journal")
    for name in ("start_ms", "first_activity_ms", "first_text_ms", "tool_first_activity_ms"):
        samples = map(int, re.findall(r"^\[evolution\] " + name + r"=(\d+)$", p.stdout, re.M))
        data[name] = distribution(samples)
    outcomes = re.findall(r"^\[evolution\] outcome=(completed|aborted|failed) steers=(\d+)$", p.stdout, re.M)
    data["jobs"] = {k: sum(state == k for state,_ in outcomes) for k in ("completed","aborted","failed")}
    data["jobs"]["with_steers"] = sum(int(n) > 0 for _, n in outcomes)
    data["suggestions"] = [topic for topic in ("speed", "completion", "intervention")
        if any(f.stat().st_mtime >= since for f in folder.glob("????-??-??-" + topic))]
print(json.dumps(data))
