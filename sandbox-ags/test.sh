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

# 回归：镜像快照/卷里残留的 Chromium profile 锁（其他 hostname+pid）不该再
# 弹「profile in use by another computer」阻塞框等人工 Unlock ——
# chromium.sh 启动前会清 Singleton 三件套。带陈旧锁首启，CDP 能起来即通过。
cid2=$(docker run --rm -d --entrypoint bash "${1:-cassia-ags:local}" -c \
  'mkdir -p /home/user/.chromium && printf "%s" "host-snapshot-hostname-999999" > /home/user/.chromium/SingletonLock && exec /opt/cassia-desktop/start-ags.sh')
trap 'docker stop -t 2 "$cid" "$cid2" >/dev/null' EXIT
docker exec "$cid2" bash -ec '
  for i in {1..60}; do
    if curl -fs localhost:9222/json/version >/dev/null 2>&1; then
      echo "stale-lock first boot: chromium CDP up without manual unlock"; exit 0
    fi
    sleep 1
  done
  echo "stale-lock first boot: chromium blocked on profile lock dialog"; exit 1'

