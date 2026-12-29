#!/usr/bin/env bash
# Test site only. The controller and its scripts must already have passed review.
set -euo pipefail
cd "$(dirname "$0")/../.."
test -z "$(git status --porcelain)"
rev=$(git rev-parse HEAD)
host=ubuntu@cassiatest.cypggs.com
node_modules/.bin/tsc --noEmit --incremental false
(cd agent-runtime && node_modules/.bin/tsc --noEmit && node_modules/.bin/tsx --test test/*.test.ts)
(cd socket-server && node_modules/.bin/tsc --noEmit && node_modules/.bin/tsx --test test/*.test.ts)
socket-server/node_modules/.bin/tsx scripts/prompt-eval.mjs
bash scripts/evolution/test-local.sh
bash scripts/evolution/test-local.sh --replay
test "$(git rev-parse HEAD)" = "$rev"
test -z "$(git status --porcelain)"
git push "$host:cassia" "$rev:refs/heads/evolution/$rev"
ssh -o BatchMode=yes "$host" bash -s -- "$rev" < scripts/evolution/activate-test.sh
