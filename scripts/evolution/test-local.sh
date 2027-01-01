#!/usr/bin/env bash
# Local model-free smoke, with a clean home, database and environment.
set -euo pipefail
cd "$(dirname "$0")/../.."
dir=$(mktemp -d)
trap 'kill "${socket:-}" "${runtime:-}" 2>/dev/null || true; wait || true; rm -rf "$dir"' EXIT
mkdir "$dir/ws" "$dir/report" "$dir/host"
node --input-type=module - "$dir/host" <<'JS'
import { generateKeyPairSync } from 'node:crypto'
import { writeFileSync } from 'node:fs'
const { privateKey, publicKey } = generateKeyPairSync('ed25519')
writeFileSync(process.argv[2] + '/CASSIA_SIGNING_KEY', privateKey.export({type:'pkcs8',format:'pem'}), {mode:0o600})
writeFileSync(process.argv[2] + '/public', publicKey.export({type:'spki',format:'der'}).toString('base64'))
JS
host=("CREDENTIALS_DIRECTORY=$dir/host")
# Restrict the two CI listeners to loopback even when the developer is on shared WiFi.
cat > "$dir/local.cjs" <<'JS'
const { Server } = require('node:net')
const listen = Server.prototype.listen
Server.prototype.listen = function (port, ...rest) {
  if (typeof port === 'number' && rest[0] === undefined) rest[0] = '127.0.0.1'
  if (typeof port === 'number' && typeof rest[0] === 'function') rest.unshift('127.0.0.1')
  return listen.call(this, port, ...rest)
}
JS
clean=(env -i "PATH=$PWD/agent-runtime/node_modules/.bin:$PATH" "HOME=$dir" "WORKSPACE=$dir/ws" "NODE_OPTIONS=--require=$dir/local.cjs" PI_MODEL=ci-invalid-provider/invalid-model)
if [[ ${1:-} == --replay || ${1:-} == --continuity ]]; then
  mkdir -p "$dir/.pi/agent"
  node --import ./socket-server/node_modules/tsx/dist/loader.mjs --input-type=module -e "
    import { buildSandboxModelsJson } from './socket-server/src/models.ts'
    console.log(buildSandboxModelsJson('anthropic/local-replay',{ CASSIA_RELAY_PORT: '18434' }))
  " > "$dir/.pi/agent/models.json"
  clean+=(PI_MODEL=anthropic/local-replay AUX_LLM_DISABLED=1)
  printf 'local-replay-only' > "$dir/host/ANTHROPIC_API_KEY"
  host+=(ANTHROPIC_BASE_URL=http://127.0.0.1:18433 "CASSIA_HTML_DELIVERY=${CASSIA_HTML_DELIVERY:-0}")
fi
watchdog=10000
if [[ ${1:-} == --continuity ]]; then
  watchdog=450
  clean+=(CASSIA_PI_IDLE_MS=1400 CASSIA_STEER_REVISIONS=1)
fi
"${clean[@]}" CASSIA_RELAY_PORT=18434 CASSIA_REQUIRE_SIGNATURE=1 CASSIA_RUNTIME_PUBLIC_KEY="$(cat "$dir/host/public")" PORT=18431 PI_WATCHDOG_MS="$watchdog" node --import ./agent-runtime/node_modules/tsx/dist/loader.mjs agent-runtime/src/index.ts >"$dir/runtime.log" 2>&1 &
runtime=$!
"${clean[@]}" "${host[@]}" DB_PATH="$dir/db" CASSIA_EVOLUTION_DIR="$dir/report" SOCKET_PORT=18432 AGENT_RUNTIME_URL=http://127.0.0.1:18431 node --import ./socket-server/node_modules/tsx/dist/loader.mjs socket-server/src/index.ts >"$dir/socket.log" 2>&1 &
socket=$!
for i in {1..80}; do
  if curl -sf http://127.0.0.1:18431/healthz >/dev/null && curl -sf http://127.0.0.1:18432/healthz >/dev/null; then break; fi
  sleep .25
done
kill -0 "$socket" "$runtime" || { tail "$dir/"*.log; exit 1; }
if [[ ${1:-} == --continuity ]]; then
  node scripts/evolution/continuity.mjs "$dir/ws" || { tail -50 "$dir/"*.log; exit 1; }
  exit 0
fi
node scripts/evolution/check-runtime-auth.mjs "$dir/host/CASSIA_SIGNING_KEY" "${1:-}"
node scripts/evolution/check-chat.mjs http://127.0.0.1:18432
if [[ ${1:-} == --replay ]]; then
  node scripts/evolution/replay.mjs || { tail "$dir/"*.log; exit 1; }
  grep -F '[evolution]' "$dir/socket.log"
  test "$(grep -c '^\[evolution\] start_ms=' "$dir/socket.log")" = 4
  test "$(grep -c '^\[evolution\] first_activity_ms=' "$dir/socket.log")" = 3
  test "$(grep -c '^\[evolution\] first_text_ms=' "$dir/socket.log")" = 3
  test "$(grep -c '^\[evolution\] outcome=completed steers=0' "$dir/socket.log")" = 3
  test "$(grep -c '^\[evolution\] outcome=failed steers=0' "$dir/socket.log")" = 1
  exit 0
fi
SOCKET_URL=http://127.0.0.1:18432 node scripts/e2e-smoke.mjs || { tail "$dir/"*.log; exit 1; }
