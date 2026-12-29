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
# The UI lane is limited to the reviewed chat presentation files.
bad=$(git diff --name-only HEAD "$rev" | grep -Ev '^(agent-runtime/(src/translate|test/translate\.test)\.ts|socket-server/(src|test)/.*\.ts|shared/src/(events|reply-stats)\.ts|components/(Timeline|ReplyHeader)\.tsx|app/globals\.css|lib/useCassia\.ts|docs/.*\.md|scripts/(bench-handoffs\.mjs|evolution/.*))$' || :)
if [[ -n "$bad" ]]; then echo "Out of scope for controller release"; exit 1; fi
# Runtime images are released independently. Only admit the previously
# tested translator, and ensure its compiled artifact is actually running.
if ! git diff --quiet HEAD "$rev" -- agent-runtime/src; then
  test "$(git rev-parse "$rev:agent-runtime/src/translate.ts")" = 9476221d1bc5f5a8a997a37caefaffd02eb1ea2e
  runtime_digest=$(cd /tmp && sudo -n -u cassia-sbx -H env XDG_RUNTIME_DIR="/run/user/$(id -u cassia-sbx)" \
    podman exec cassia-desktop sha256sum /opt/cassia/runtime/translate.js)
  test "${runtime_digest%% *}" = a321b91b19a1dc63fbe5d2e4ba56ec04d11f4626e3dc6e5b2a04164c257e9c71
fi
if [[ ! -d $release ]]; then
  git worktree add --quiet --detach "$release" "$rev"
  ln -s "$base/socket-server/.workspace" "$release/socket-server/.workspace"
  # Link external dependencies individually. Linking node_modules itself
  # would resolve @cassia/shared to the base checkout's stale event types.
  for path in node_modules socket-server/node_modules; do
    mkdir -p "$release/$path/@cassia"
    for dep in "$base/$path/"* "$base/$path/.bin"; do
      [[ ${dep##*/} = @cassia ]] || ln -s "$dep" "$release/$path/"
    done
    ln -s "$release/shared" "$release/$path/@cassia/shared"
  done
fi
cd "$release"
test "$(git rev-parse HEAD)" = "$rev"
test -z "$(git status --porcelain -- . ':!node_modules' ':!socket-server/node_modules' ':!socket-server/.workspace')"
test "$(readlink socket-server/.workspace)" = "$base/socket-server/.workspace"
for path in node_modules socket-server/node_modules; do
  test "$(readlink "$path/@cassia/shared")" = "$release/shared"
done
test -f socket-server/.workspace/cassia.db
test -x socket-server/node_modules/.bin/tsx
web_overlay=/etc/systemd/system/cassia-web.service.d/80-evolution.conf
web_base=$(systemctl show cassia-web -p WorkingDirectory --value)
web_rev=$(git -C "$web_base" rev-parse HEAD)
web_changed=0
if ! git diff --quiet "$web_rev" "$rev" -- components app lib shared/src/reply-stats.ts; then
  web_changed=1
  git merge-base --is-ancestor "$web_rev" "$rev"
  export NEXT_PUBLIC_SOCKET_URL=https://cassiatest.cypggs.com
  export NEXT_TELEMETRY_DISABLED=1
  support=$(sed -n 's/^NEXT_PUBLIC_SUPPORT_EMAIL=//p' "$base/.env.production")
  if [[ -n $support ]]; then export NEXT_PUBLIC_SUPPORT_EMAIL="$support"; fi
  node_modules/.bin/next build
  node_modules/.bin/next start -H 127.0.0.1 -p 18441 >"$root/preview.log" 2>&1 &
  preview=$!
  trap 'kill "$preview" 2>/dev/null || true' EXIT
  curl --retry 12 --retry-connrefused --retry-delay 1 -fs http://127.0.0.1:18441/ -o "$root/preview.html"
  kill "$preview"
  wait "$preview" || true
  trap - EXIT
  grep -Fq "$(cat .next/BUILD_ID)" "$root/preview.html"
fi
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
web_old=$(mktemp "$root/web-previous.XXXXXXXX")
if [[ -f $web_overlay ]]; then cp "$web_overlay" "$web_old"; fi
echo "Previous web override saved in $web_old (empty = no override)"
rollback() {
  echo "Activation failed, restoring previous controller" >&2
  if [[ -s $old ]]; then sudo -n install -m 644 "$old" "$overlay"; else sudo -n rm -f "$overlay"; fi
  if [[ $web_changed == 1 ]]; then
    if [[ -s $web_old ]]; then sudo -n install -m 644 "$web_old" "$web_overlay"; else sudo -n rm -f "$web_overlay"; fi
  fi
  sudo -n systemctl daemon-reload
  if [[ $web_changed == 1 ]]; then sudo -n systemctl restart cassia-web; fi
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
if [[ $web_changed == 1 ]]; then
  printf '[Service]\nWorkingDirectory=%s\n' "$release" > "$root/web-next.conf"
  sudo -n install -D -m 644 "$root/web-next.conf" "$web_overlay"
  sudo -n systemctl daemon-reload
  sudo -n systemctl restart cassia-web
  curl --retry 12 --retry-connrefused --retry-delay 1 -fs http://127.0.0.1:3000/ -o "$root/active.html"
  grep -Fq "$(cat .next/BUILD_ID)" "$root/active.html"
fi
curl -fsS --max-time 12 https://cassiatest.cypggs.com/ -o "$root/public.html"
if [[ $web_changed == 1 ]]; then grep -Fq "$(cat .next/BUILD_ID)" "$root/public.html"; fi
node scripts/evolution/check-chat.mjs https://cassiatest.cypggs.com
trap - EXIT
echo "Active test controller $rev"
