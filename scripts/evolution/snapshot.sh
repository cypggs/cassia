#!/usr/bin/env bash
# Collect aggregates on the hosts, keep the private reports outside all worktrees.
set -euo pipefail
cd "$(dirname "$0")/../.."
umask 077
root=$HOME/.cassia-evolution
mkdir -p "$root/runs"
stamp=$(TZ=Asia/Shanghai date +%Y-%m-%dT%H%M%S)
dir=$(mktemp -d "$root/runs/$stamp.XXXXXX")
echo "$dir"
status=0
for site in cassiatest cassia; do
  if ssh -o BatchMode=yes -o ConnectTimeout=12 -o ServerAliveInterval=10 -o ServerAliveCountMax=2 \
    "ubuntu@$site.cypggs.com" python3 - <scripts/evolution/metrics.py >"$dir/$site.tmp" &&
    python3 -m json.tool "$dir/$site.tmp" >"$dir/$site.json"; then
    rm "$dir/$site.tmp"
    echo "$site"
    cat "$dir/$site.json"
  else
    echo "No metrics for $site" >&2
    status=1
  fi
done
exit "$status"
