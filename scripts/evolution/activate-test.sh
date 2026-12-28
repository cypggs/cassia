#!/usr/bin/env bash
# Run via SSH from deploy-test.sh. Fail closed if the base, target or dependency tree changed.
set -euo pipefail
rev=$1
[[ "$rev" =~ ^[0-9a-f]{40}$ && "$(hostname)" = qcloud4c8g && "$USER" = ubuntu ]]
base=$HOME/cassia
root=$HOME/.cassia-evolution
release=$root/releases/$rev
overlay=/etc/systemd/system/cassia-socket.service.d/80-evolution.conf
mkdir -p -m 700 "$root" "$root/releases" "$root/signals"
exec 9>"$root/lock"
flock -n 9
cd "$base"
test -z "$(git status --porcelain)"
git merge-base --is-ancestor HEAD "$rev"
# Only controller sources, a type-only feature declaration, tests and docs in this release lane.
bad=$(git diff --name-only HEAD "$rev" | grep -Ev '^(socket-server/(src|test)/.*\.ts|shared/src/events\.ts|docs/.*\.md|scripts/(bench-handoffs\.mjs|evolution/.*))$' || :)
if [[ -n "$bad" ]]; then echo "Out of scope for controller release"; exit 1; fi
if [[ ! -d $release ]]; then
  git worktree add --quiet --detach "$release" "$rev"
  for path in node_modules socket-server/node_modules socket-server/.workspace; do
    ln -s "$base/$path" "$release/$path"
  done
fi
cd "$release"
test "$(git rev-parse HEAD)" = "$rev"
test -z "$(git status --porcelain -- . ':!node_modules' ':!socket-server/node_modules' ':!socket-server/.workspace')"
for path in node_modules socket-server/node_modules socket-server/.workspace; do
  test "$(readlink "$path")" = "$base/$path"
done
test -f socket-server/.workspace/cassia.db
test -x socket-server/node_modules/.bin/tsx
# An active task, approval or schedule must not be interrupted by a restart.
python3 - <<'PY'
import sqlite3
db=sqlite3.connect('file:socket-server/.workspace/cassia.db?mode=ro',uri=True)
if db.execute("select count(*) from sessions where agent_status='running'").fetchone()[0] or db.execute("select count(*) from approval_audits where status='pending'").fetchone()[0]:
    raise SystemExit('Busy sessions or approvals')
if db.execute("select count(*) from scheduled_task_runs where status='running'").fetchone()[0]:
    raise SystemExit('Busy scheduled task')
if db.execute("select count(*) from space_runs where status in ('running','queued')").fetchone()[0]:
    raise SystemExit('Busy space action')
PY
old=$(mktemp "$root/previous.XXXXXXXX")
if [[ -f "$overlay" ]]; then
  cp "$overlay" "$old"
  previous=$(sed -n 's/^Environment=CASSIA_RELEASE=//p' "$old")
  git merge-base --is-ancestor "$previous" "$rev"
fi
echo "Previous override saved in $old (empty = no override)"
rollback() {
  echo "Activation failed, restoring previous controller" >&2
  if [[ -s $old ]]; then sudo -n install -m 644 "$old" "$overlay"; else sudo -n rm -f "$overlay"; fi
  sudo -n systemctl daemon-reload
  sudo -n systemctl restart cassia-socket
  curl --retry 12 --retry-connrefused --retry-delay 1 -fs http://127.0.0.1:4000/healthz >/dev/null
}
cat > "$root/next.conf" <<CONFIG
[Service]
WorkingDirectory=$release/socket-server
ExecStart=
ExecStart=/usr/bin/node --import tsx src/index.ts
Environment=CASSIA_EVOLUTION_DIR=$root/signals
Environment=CASSIA_RELEASE=$rev
CONFIG
trap rollback EXIT
sudo -n install -m 644 "$root/next.conf" "$overlay"
sudo -n systemctl daemon-reload
sudo -n systemctl restart cassia-socket
curl --retry 15 --retry-connrefused --retry-delay 1 -fs http://127.0.0.1:4000/healthz |
  python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if d["ok"] and d["release"]==sys.argv[1] and d["evolution"] and d["approvalGate"] and d["sandboxProvider"]=="local" else 1)' "$rev"
node scripts/evolution/check-chat.mjs http://127.0.0.1:4000
curl -fsS --max-time 10 https://cassiatest.cypggs.com/ -o /dev/null
node scripts/evolution/check-chat.mjs https://cassiatest.cypggs.com
trap - EXIT
echo "Active test controller $rev"
