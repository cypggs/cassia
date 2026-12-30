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
# Only release descendants of the audited controller + runtime pair.
secure=2fc73f90f2083b4efd0d2e5e49bc094a29aeb0e3
git merge-base --is-ancestor "$secure" "$rev"
# The provider switcher is never executed here. Admit only the reviewed versions.
case "$(git rev-parse "$rev:deploy/local-sandbox/select.sh")" in
  7b1a0abe938d79e47f77b18989909715e48bad04|9cd99955d0897f1557e34543599623ba87e4bf05) ;;
  *) exit 1 ;;
esac
# Deployment files are reviewed separately and never executed by this release script.
test "$(git rev-parse "$rev:deploy")" = 5edd61ac6218ec42b0d921e9a5ec264e7a8d1d55
files=$(git diff --name-only "$secure" "$rev")
bad=$(printf '%s\n' "$files" | grep -Ev '^(README\.md|deploy/(install\.sh|local-sandbox/(select\.sh|install\.sh|cassia-sandbox\.service))|socket-server/(src|test)/.*\.ts|shared/src/(events|reply-stats|insights|schedules)\.ts|components/(Timeline|ReplyHeader|TaskList|Insights|SchedulesPanel)\.tsx|components/insights\.css|app/(globals\.css|page\.tsx)|agent-runtime/(src/index|src/prompt-assembly|src/session-prompt|pi-extension/schedule-tools|pi-extension/insights|pi-extension/persistent-shell|test/persistent-shell\.test)\.ts|lib/useCassia\.ts|lib/i18n\.tsx|docs/.*\.md|scripts/(bench-handoffs\.mjs|evolution/.*))$' || :)
if [[ -n "$bad" ]]; then echo "Out of scope for controller release"; exit 1; fi
# The sandbox image is released independently. Check the running artifacts too.
test "$(git rev-parse "$rev:agent-runtime/src")" = b35d680c5ae065f211d37f929e5cd216872ab379
test "$(git rev-parse "$rev:agent-runtime/pi-extension")" = d9eb6100a2b17953d7b0982cc18c89202e03d530
(cd /tmp && sudo -n -u cassia-sbx -H env XDG_RUNTIME_DIR="/run/user/$(id -u cassia-sbx)" \
  podman exec -i --workdir /opt/cassia/runtime cassia-desktop sha256sum -c -) <<'DIGESTS'
91776c98241374b93daf447058f884c34b02200b84ba37004d6cedf84f9157cd  index.js
6f39785ca0877960bd91ab7753851ea4ee73c3769c5d34f5f952fc4f296aeccd  ../pi-extension/insights.ts
cb27b66f5a0d43d843e14fb654e204f274e22c054be96e1532c94b6234a855d4  ../pi-extension/persistent-shell.ts
710b04199f03f48a449634ff97e3968b85c6a464c23f481c8a40d8b42d5a08f1  child-env.js
df15f2835d1d254f14e0618f0407535d38654beafe56776cfa16e84e3caa30fa  model-relay.js
8af534780c5ec76fe796174b3cc5bb136008f9a0684b0a075f933fa06a8cb893  pi-client.js
a321b91b19a1dc63fbe5d2e4ba56ec04d11f4626e3dc6e5b2a04164c257e9c71  translate.js
7818200649ac2faa679b76a3b56cfca3dd772c5fcc203a9cbdd855f1090f0190  prompt-assembly.js
545d6801a5181db885a250364e1c51c1ed7c9971ce334d9e9bfef09449c4a9d1  session-prompt.js
e65fc8288f78936062438f852fc3e44ad8e515ca3cb5cc8094f1467bc02aefa1  ../pi-extension/schedule-tools.ts
1c0aff881bd48b478aaa5e8e9e7755930ed0d94ae296be184ae7d3ae8abcece2  ../node_modules/@cassia/shared/src/schedules.js
DIGESTS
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
if ! git diff --quiet "$web_rev" "$rev" -- components app lib shared/src/reply-stats.ts shared/src/insights.ts shared/src/schedules.ts; then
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
Environment=SCHEDULER_TICK_MS=1000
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
