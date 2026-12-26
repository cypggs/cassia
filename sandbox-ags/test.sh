#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
cid=$(docker run --rm -d -p 127.0.0.1::49983 -p 127.0.0.1::8330 -p 127.0.0.1::5901 "${1:-cassia-ags:local}")
trap 'docker stop -t 2 "$cid" >/dev/null' EXIT
ENVD_URL="http://$(docker port "$cid" 49983)"
RUNTIME_URL="ws://$(docker port "$cid" 8330)"
VNC_URL="ws://$(docker port "$cid" 5901)"
export ENVD_URL RUNTIME_URL VNC_URL
docker exec "$cid" bash -ec '
  for i in {1..45}; do
    if curl -fs localhost:49983/health && curl -fs localhost:8330/healthz &&
        curl -fs localhost:9222/json/version >/dev/null && (echo >/dev/tcp/127.0.0.1/5901); then
      echo; exit 0
    fi
    sleep 1
  done
  exit 1'
socket-server/node_modules/.bin/tsx socket-server/test/ags-smoke.ts --local
