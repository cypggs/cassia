#!/usr/bin/env bash
# Local model-free smoke, with a clean home, database and environment.
set -euo pipefail
cd "$(dirname "$0")/../.."
dir=$(mktemp -d)
trap 'kill "${socket:-}" "${runtime:-}" 2>/dev/null || true; wait || true; rm -rf "$dir"' EXIT
mkdir "$dir/ws" "$dir/report"
# Restrict the two CI listeners to loopback even when the developer is on shared WiFi.
cat > "$dir/local.cjs" <<'JS'
const { Server } = require('node:net')
const listen = Server.prototype.listen
Server.prototype.listen = function (port, ...rest) {
  if (typeof port === 'number' && typeof rest[0] === 'function') rest.unshift('127.0.0.1')
  return listen.call(this, port, ...rest)
}
JS
clean=(env -i "PATH=$PWD/agent-runtime/node_modules/.bin:$PATH" "HOME=$dir" "WORKSPACE=$dir/ws" "NODE_OPTIONS=--require=$dir/local.cjs" PI_MODEL=ci-invalid-provider/invalid-model)
"${clean[@]}" PORT=18431 PI_WATCHDOG_MS=10000 node --import ./agent-runtime/node_modules/tsx/dist/loader.mjs agent-runtime/src/index.ts >"$dir/runtime.log" 2>&1 &
runtime=$!
"${clean[@]}" DB_PATH="$dir/db" CASSIA_EVOLUTION_DIR="$dir/report" SOCKET_PORT=18432 AGENT_RUNTIME_URL=http://127.0.0.1:18431 node --import ./socket-server/node_modules/tsx/dist/loader.mjs socket-server/src/index.ts >"$dir/socket.log" 2>&1 &
socket=$!
for i in {1..80}; do
  if curl -sf http://127.0.0.1:18431/healthz >/dev/null && curl -sf http://127.0.0.1:18432/healthz >/dev/null; then break; fi
  sleep .25
done
kill -0 "$socket" "$runtime" || { tail "$dir/"*.log; exit 1; }
node scripts/evolution/check-chat.mjs http://127.0.0.1:18432
SOCKET_URL=http://127.0.0.1:18432 node scripts/e2e-smoke.mjs || { tail "$dir/"*.log; exit 1; }
