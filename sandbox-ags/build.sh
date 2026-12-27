#!/usr/bin/env bash
# 复用桌面模板。额外的多阶段 COPY 只给 Docker/Podman 使用，E2B CLI 不支持。
# 默认使用 docker（存在时），否则回退 podman；可用 CONTAINER_ENGINE 显式指定。
set -euo pipefail
cd "$(dirname "$0")/.."
ENGINE="${CONTAINER_ENGINE:-$(command -v docker >/dev/null 2>&1 && echo docker || echo podman)}"
extra_args=()
if [[ "$ENGINE" == docker ]]; then
  export DOCKER_BUILDKIT=1
  # 关闭默认 provenance 证明清单，避免 docker save 出 OCI 多清单索引导致部分 podman load 版本兼容问题
  extra_args+=(--provenance=false)
fi
{
  cat sandbox-desktop/e2b.Dockerfile
  cat <<'DOCKERFILE'

COPY --from=ccr.ccs.tencentyun.com/ags-image/envd:v0.5.14 --chmod=755 /usr/bin/envd /usr/bin/envd
# E2B 构建器会自动创建 user，普通 Docker 构建需要显式创建。
RUN useradd --create-home --shell /bin/bash user && chown -R user:user /home/user
COPY --chmod=755 sandbox-ags/start.sh /opt/cassia-desktop/start-ags.sh
EXPOSE 49983
CMD ["/opt/cassia-desktop/start-ags.sh"]
DOCKERFILE
} | "$ENGINE" build --platform linux/amd64 "${extra_args[@]}" -f - -t "${1:-cassia-ags:local}" .
