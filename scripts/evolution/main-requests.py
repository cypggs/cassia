"""Run on the test host only. Print recent direct main-chat requests for local triage."""
import datetime
import json
import pathlib
import re
import sqlite3
import sys

# Caller advances the cursor only after reviewing all returned entries.
after = int(sys.argv[1]) if len(sys.argv) > 1 else 0
dbpath = pathlib.Path.home() / "cassia/socket-server/.workspace/cassia.db"
db = sqlite3.connect(dbpath.as_uri() + "?mode=ro", uri=True)
db.execute("pragma query_only=on")
if db.execute("select count(*) from sessions where kind='main'").fetchone()[0] != 1:
    raise SystemExit("Expected a single test-site main session")
order = "asc" if after else "desc"
rows = db.execute(f"""
    select rowid, ts, payload from events
    where session_id=(select id from sessions where kind='main')
    and rowid > ? and json_extract(payload,'$.type')='chat'
    and json_extract(payload,'$.sender')='user' and json_extract(payload,'$.origin') is null
    order by rowid {order} limit 12
""", (after,)).fetchall()
zone = datetime.timezone(datetime.timedelta(hours=8))
for cursor, ts, raw in rows if after else reversed(rows):
    event = json.loads(raw)
    text = event['content']
    text = re.sub(r'(?i)(?:bearer\s+|sk-|gh[pousr]_|(?:token|api[_-]?key|password|密码|密钥)\s*[:=：]\s*)\S+', '[redacted]', text)
    print(json.dumps({
        "cursor": cursor, "time": datetime.datetime.fromtimestamp(ts/1000, zone).isoformat(),
        "suggestion": text[:3000], "truncated": len(text)>3000,
        "attachments": [a['name'] for a in event.get('attachments') or [] if 'name' in a],
    }, ensure_ascii=False))
