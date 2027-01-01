#!/usr/bin/env bash
# Run via SSH from deploy-test.sh. Fail closed if the base, target or dependency tree changed.
set -euo pipefail
rev=$1
site=$2
phase=$3
run=$4
[[ "$rev" =~ ^[0-9a-f]{40}$ && "$run" =~ ^[0-9a-f]{16}$ ]]
case "$site" in
  test)
    [[ $(hostname) = qcloud4c8g && $USER = ubuntu ]]
    base=$HOME/cassia
    origin=https://cassiatest.cypggs.com
    port=3000
    priority=80 ;;
  insta)
    [[ $USER = user ]]
    base=/data/workspace/cassia
    origin=https://8080-agqu7ryw65ksqqvxutk6nvttxy.instabox.tech
    port=3100
    priority=90 ;;
  *) exit 2 ;;
esac
root=$(dirname "$base")/.cassia-evolution
release=$root/releases/$rev
overlay=/etc/systemd/system/cassia-socket.service.d/$priority-evolution.conf
web_overlay=/etc/systemd/system/cassia-web.service.d/$priority-evolution.conf
state=$root/pair-$run
mkdir -p -m 700 "$root" "$root/releases" "$root/signals"
exec 9>"$root/lock"
flock -n 9
cd "$base"
current() { git -C "$(systemctl show "cassia-$1" -p WorkingDirectory --value)" rev-parse HEAD; }
health() {
  curl --retry 15 --retry-connrefused --retry-delay 1 -fsS --max-time 5 http://127.0.0.1:4000/healthz |
    python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if d["ok"] and d["release"]==sys.argv[1] and d["evolution"] and d["approvalGate"] and d["sandboxProvider"]=="local" else 1)' "$1"
}
verify() {
  test "$(current socket)" = "$rev"
  test "$(current web)" = "$rev"
  health "$rev"
  node scripts/evolution/check-chat.mjs http://127.0.0.1:4000
  for url in "http://127.0.0.1:$port" "$origin"; do
    curl --retry 12 --retry-all-errors --retry-delay 1 -fsS --max-time 12 "$url/" -o "$root/active.html"
    grep -Fq "$(cat .next/BUILD_ID)" "$root/active.html"
  done
  node scripts/evolution/check-chat.mjs "$origin"
  echo "Verified $site $rev"
}
rollback() {
  [[ -f $state/switched ]] || return 0
  cmp "$state/socket.next" "$overlay" || return 1
  if ! cmp -s "$web_overlay" "$state/web"; then cmp "$state/web.next" "$web_overlay" || return 1; fi
  for service in socket web; do
    sudo -n install -m644 "$state/$service" "/etc/systemd/system/cassia-$service.service.d/$priority-evolution.conf"
  done
  sudo -n systemctl daemon-reload
  sudo -n systemctl restart cassia-web cassia-socket
  health "$(cat "$state/previous")"
  test "$(current web)" = "$(cat "$state/previous-web")"
  curl --retry 15 --retry-connrefused --retry-delay 1 -fsS "http://127.0.0.1:$port/" >/dev/null
  rm "$state/switched"
  echo "Restored $site"
}
if [[ $phase = rollback ]]; then rollback; exit; fi
if [[ $phase = verify ]]; then cd "$release"; verify; exit; fi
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
test "$(git rev-parse "$rev:deploy")" = 52799a775cdbdeaf267607ff1a9dec9652b06805
test "$(git rev-parse "$rev:sandbox-desktop/bin")" = 76961b62e27ebc26a0995f68470509adf87a66c0
test "$(git rev-parse "$rev:shared/src/approval.ts")" = bb6dcbab1f926a867751bc68424345566956e00c
files=$(git diff --name-only "$secure" "$rev")
bad=$(printf '%s\n' "$files" | grep -Ev '^(README\.md|deploy/(install\.sh|local-sandbox/(select\.sh|install\.sh|isolate\.sh|cassia-sandbox\.service))|pnpm-lock\.yaml|socket-server/(package\.json|src/policy-worker\.mjs)|socket-server/(src|test)/.*\.ts|shared/src/(events|reply-stats|insights|schedules|approval|learning)\.ts|components/(Artifact|TextPreview|ComputerPanel|Timeline|ReplyHeader|TaskList|Insights|SchedulesPanel|Learning)\.tsx|components/(csv|sheet|filePreview)\.ts|components/insights\.css|app/(globals\.css|page\.tsx)|sandbox-desktop/bin/(relogin\.cjs|chromium\.sh)|public/cassia-viewer/(code\.js|word\.js|zip\.js|slides\.js|chart\.js|LICENSE\.txt)|sandbox-(desktop|lite)/e2b\.Dockerfile|agent-runtime/search/(README\.md|build\.sh|(read|run|search\.test)\.mjs)|agent-runtime/(test/search\.test|pi-extension/search|src/index|src/pi-client|src/idle|src/steer-turn|test/idle\.test|test/steer-turn\.test|src/model-relay|pi-extension/browser-guard|src/prompt-assembly|src/session-prompt|pi-extension/schedule-tools|pi-extension/insights|pi-extension/persistent-shell|test/persistent-shell\.test)\.ts|lib/useCassia\.ts|lib/i18n\.tsx|docs/.*\.md|scripts/(bench-handoffs\.mjs|evolution/.*))$' || :)
if [[ -n "$bad" ]]; then echo "Out of scope for controller release"; exit 1; fi
# Promote the previously transitive WASM engine without changing any installed dependency.
test "$(git rev-parse "$rev:socket-server/package.json")" = b0820df938c400c3bb9bfd28cb7f8d84dc1e22e5
test "$(git rev-parse "$rev:pnpm-lock.yaml")" = 1915fc73dba41006f3bc9c3435341ad906aec535
quickjs="$base/node_modules/.pnpm/quickjs-wasi@3.6.2/node_modules/quickjs-wasi"
(cd "$quickjs" && sha256sum -c -) <<'QUICKJS'
d4c9375f2b1ca4dc95f72c8aa2982a7a9951ac8011490d79c6582df732b4bbd9  quickjs.wasm
9662299693f6ddd8d56d6e2f91b4bd2202e2cfebe06e834bf9a2b16fa15c4e08  dist/extensions.js
91fcfc11e7f7372f3aee8d4373c0d4f969baac5cd12648663971550054217ae8  dist/index.js
14dd0021bd1ba1f786a9833abd01b89c90a4175959d3b37b4d3bb62027a0b38d  dist/version.js
79af15cf5158d181d11021158abb22541fd6d35beca569652317859819960eac  dist/wasi-shim.js
efa1d0d3b440dd7a31f55690d414f9c7f59e6a15395075efee884454c86715c2  package.json
QUICKJS
test "$(git rev-parse "$rev:agent-runtime/search")" = 6d6a4eec3f6c491528ba20f51b8ce54dde89b11a
test "$(git rev-parse "$rev:public/cassia-viewer")" = 1441f2ed7f7f97d711bb93f1aa8338331f27802a
test "$(git rev-parse "$rev:sandbox-desktop/e2b.Dockerfile")" = a5f57bcb6f2d3da3f962b05d79ac5220fb961923
test "$(git rev-parse "$rev:sandbox-lite/e2b.Dockerfile")" = 967ae8ae8752566aa71a6ef607480c38a69da1b3
# The sandbox image is released independently. Check the running artifacts too.
test "$(git rev-parse "$rev:agent-runtime/src")" = e32925aeea1e74a89419e46e5d99b8338f9a854f
test "$(git rev-parse "$rev:agent-runtime/pi-extension")" = 5a5dd7a2bf34839962bd2840e25b06dd451fda16
(cd /tmp && sudo -n -u cassia-sbx -H env XDG_RUNTIME_DIR="/run/user/$(id -u cassia-sbx)" \
  podman exec -i --workdir /opt/cassia/runtime cassia-desktop sha256sum -c -) <<'DIGESTS'
619997c4ae426d1a60ccba80a98c5f50237e5ac22b3092f05994fb18a70700c1  index.js
89720a5d2bbc4a738ae8d513f1d53f759462be9ec2394b1853cfd1f655a53fea  ../pi-extension/search.ts
677da0955bfce8cd19f018dffdc1f0aadcf1419a48b0345857fb6addef6bf7d8  ../search/providers.mjs
97c816d83585326cb4224ed73d3d6c682289e5cc9846c53136aa260845ddcb85  ../search/run.mjs
4b2c5e7a3f178b685e3040a74a19fb1e45a3dc9d7edc4c729ed3645317661435  ../search/read.mjs
366cf99eb4ef88309513b31f27627b24599505540ddb5721fa8f12b81847404b  ../search/parser.mjs
6f39785ca0877960bd91ab7753851ea4ee73c3769c5d34f5f952fc4f296aeccd  ../pi-extension/insights.ts
1884f67b3be3e5b277e176bc69e4c7afe802ff056c0b5ec33994a7a5d8f4c8de  ../pi-extension/persistent-shell.ts
710b04199f03f48a449634ff97e3968b85c6a464c23f481c8a40d8b42d5a08f1  child-env.js
ab076f57de260ddbbfebbc28873f4a11d633f35d07eca2743df57aa38035efec  model-relay.js
f3ce5bf846593e2b946edd7299a42742c6e62502bf6f93205bae0601114a5b9a  pi-client.js
a321b91b19a1dc63fbe5d2e4ba56ec04d11f4626e3dc6e5b2a04164c257e9c71  translate.js
7818200649ac2faa679b76a3b56cfca3dd772c5fcc203a9cbdd855f1090f0190  prompt-assembly.js
545d6801a5181db885a250364e1c51c1ed7c9971ce334d9e9bfef09449c4a9d1  session-prompt.js
e65fc8288f78936062438f852fc3e44ad8e515ca3cb5cc8094f1467bc02aefa1  ../pi-extension/schedule-tools.ts
1c0aff881bd48b478aaa5e8e9e7755930ed0d94ae296be184ae7d3ae8abcece2  ../node_modules/@cassia/shared/src/schedules.js
ad0b259d1113ac9e5e33e299c99bb785df7f61dba899b95d14c5b702de8b6cb2  ../pi-extension/browser-guard.ts
ae5ef2af0e1f7aca04e5595454be795c2f47071411c269aec05c4c1f77b368f8  ../node_modules/@cassia/shared/src/approval.js
1e3c003e1f503bcd529e106023b0014f4c5b869f2b7900d6893c53b85c7ad361  /opt/cassia-desktop/bin/chromium.sh
9d73f62913e73c5e3e3ef857cb3a466427ebe86761100338ae3ca633ac1607dc  /opt/cassia-desktop/bin/relogin.cjs
487e73ebb11bbcd18c46b2ec5b5d8151ad5976b003e4158108fe83de75ddd689  idle.js
11215e6877ac909319f8a0dfdb42e68460f75561cb1e6b6c9b77e8ce4e6e2b95  steer-turn.js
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
if [[ ! -e socket-server/node_modules/quickjs-wasi ]]; then
  ln -s "$quickjs" socket-server/node_modules/quickjs-wasi
fi
test "$(realpath socket-server/node_modules/quickjs-wasi)" = "$quickjs"
test "$(git rev-parse HEAD)" = "$rev"
test -z "$(git status --porcelain -- . ':!node_modules' ':!socket-server/node_modules' ':!socket-server/.workspace')"
test "$(readlink socket-server/.workspace)" = "$base/socket-server/.workspace"
for path in node_modules socket-server/node_modules; do
  test "$(readlink "$path/@cassia/shared")" = "$release/shared"
done
test -f socket-server/.workspace/cassia.db
test -x socket-server/node_modules/.bin/tsx

web_base=$(systemctl show cassia-web -p WorkingDirectory --value)
web_rev=$(git -C "$web_base" rev-parse HEAD)
if [[ $phase = prepare ]]; then
  mkdir -m700 "$state"
  current socket >"$state/previous"
  current web >"$state/previous-web"
  cp "$overlay" "$state/socket"
  cp "$web_overlay" "$state/web"
  git merge-base --is-ancestor "$(current socket)" "$rev"
  if [[ $web_rev = "$rev" ]]; then test -s .next/BUILD_ID; exit; fi
  git merge-base --is-ancestor "$web_rev" "$rev"
  export NEXT_PUBLIC_SOCKET_URL=$origin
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
if [[ $phase = prepare ]]; then exit; fi
test "$phase" = activate
test "$(current socket)" = "$(cat "$state/previous")"
test "$web_rev" = "$(cat "$state/previous-web")"
cmp "$state/socket" "$overlay"
cmp "$state/web" "$web_overlay"
test -s .next/BUILD_ID
if [[ $web_rev = "$rev" && $(current socket) = "$rev" ]]; then verify; exit; fi
# Preserve site-specific credential directives, runtime user and entry point.
for service in socket web; do
  dir=$release
  if [[ $service = socket && $site = test ]]; then dir=$release/socket-server; fi
  grep -q '^WorkingDirectory=' "$state/$service"
  sed -e "s|^WorkingDirectory=.*|WorkingDirectory=$dir|" -e "s/^Environment=CASSIA_RELEASE=.*/Environment=CASSIA_RELEASE=$rev/" "$state/$service" >"$state/$service.next"
done
trap rollback EXIT
touch "$state/switched"
sudo -n install -m644 "$state/socket.next" "$overlay"
sudo -n install -m644 "$state/web.next" "$web_overlay"
sudo -n systemctl daemon-reload
sudo -n systemctl restart cassia-socket cassia-web
verify
trap - EXIT
