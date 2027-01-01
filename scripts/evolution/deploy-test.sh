#!/usr/bin/env bash
# Publish one reviewed commit to both public test sites.
set -euo pipefail
cd "$(dirname "$0")/../.."
test -z "$(git status --porcelain)"
rev=$(git rev-parse HEAD)
host=ubuntu@cassiatest.cypggs.com
node_modules/.bin/tsc --noEmit --incremental false
socket-server/node_modules/.bin/tsx --test scripts/evolution/file-preview.test.ts scripts/evolution/csv.test.ts
(cd agent-runtime && node_modules/.bin/tsc --noEmit && node_modules/.bin/tsx --test test/*.test.ts)
(cd socket-server && node_modules/.bin/tsc --noEmit && node_modules/.bin/tsx --test test/*.test.ts)
socket-server/node_modules/.bin/tsx scripts/prompt-eval.mjs
bash scripts/evolution/test-local.sh
bash scripts/evolution/test-local.sh --replay
test "$(git rev-parse HEAD)" = "$rev"
test -z "$(git status --porcelain)"
git push "$host:cassia" "$rev:refs/heads/evolution/$rev"
run=$(openssl rand -hex 8)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
base=$(instabox ssh cassia 'git -C /data/workspace/cassia rev-parse HEAD')
[[ $base =~ ^[a-f0-9]{40}$ ]]
git bundle create "$tmp/release" HEAD "^$base"
instabox ssh cassia "set -eu; cd /data/workspace/cassia; umask 077; file=../.cassia-evolution/$run.bundle; trap 'rm -f \"\$file\"' EXIT; cat >\"\$file\"; git fetch -q \"\$file\" HEAD:refs/heads/evolution/$rev; test \"\$(git rev-parse refs/heads/evolution/$rev)\" = $rev" <"$tmp/release"
remote() {
  echo "$1 $2 $rev ($run)"
  if [[ $1 = test ]]; then
    ssh -o BatchMode=yes "$host" bash -s -- "$rev" test "$2" "$run"
  else
    instabox ssh cassia "bash -s -- $rev insta $2 $run"
  fi <scripts/evolution/activate-test.sh
}
remote insta prepare &
pid=$!
status=0
remote test prepare || status=1
wait "$pid" || status=1
test "$status" = 0
restore() {
  for site in insta test; do
    remote "$site" rollback || echo "Check rollback manually: $site pair-$run" >&2
  done
  rm -rf "$tmp"
}
trap restore EXIT
remote test activate
remote insta activate
remote test verify
trap - EXIT
rm -rf "$tmp"
echo "Both sites verified at $rev"
