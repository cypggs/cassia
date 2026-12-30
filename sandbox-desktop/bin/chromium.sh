#!/bin/bash
# 常驻 Chromium：既是用户在「画面」tab 里看到的东西，
# 也是 Agent 通过 CDP 接管的那个实例。同一个进程，所以 Agent 的每一次
# 点击、跳转、滚动都直接显示在画面上 —— 这正是「Agent 拥有一台电脑」
# 该有的观感。headless 跑一个、画面上再放一个是两台电脑，那就假了。
#
# --test-type 仅在回退 --no-sandbox 时附加，用来压掉黄色警告条「您正在使用不受支持
# 的命令行标记 --no-sandbox」（--disable-infobars 对它无效）。
set -euo pipefail

export DISPLAY="${DISPLAY:-:1}"
GEOM="${SCREEN_GEOMETRY:-1280x800x24}"
W="${GEOM%%x*}"
H="${GEOM#*x}"; H="${H%%x*}"

/opt/cassia-desktop/bin/wait-x.sh true

# 清掉残留的 Chromium profile 锁（SingletonLock/Socket/Cookie）。
# 镜像快照、卷迁移或崩溃重启会带上旧锁（记录的是构建机/前一次容器的
# hostname+pid），Chromium 首启会弹「The profile appears to be in use by
# another Chromium process ... on another computer (...)」阻塞对话框，
# 等人工点「Unlock Profile and Relaunch」。supervisord 保证同一台沙箱里
# 只有一个 chromium 实例，启动前删锁 = 自动完成 Unlock，无需人工干预。
PROFILE_DIR=/home/user/.chromium
rm -f "$PROFILE_DIR/SingletonLock" "$PROFILE_DIR/SingletonSocket" "$PROFILE_DIR/SingletonCookie"

# 启动期探测当前内核/容器是否允许 Chromium 原生 userns+chroot renderer 沙箱：
# - 支持 unprivileged userns + pid/net ns + chroot（如带 --cap-add=sys_chroot 的
#   rootless Podman）时，直接启用原生沙箱，不再传 --no-sandbox / --test-type；
# - 若宿主禁用了 userns 或 seccomp 拦截 chroot（如普通 docker run / 受限 microVM），
#   自动回退 --no-sandbox --test-type，保证浏览器始终可启动。
# - 可设 CASSIA_CHROMIUM_NO_SANDBOX=1 显式强制回退。
SANDBOX_FLAGS=()
if [[ "${CASSIA_CHROMIUM_NO_SANDBOX:-0}" == "1" ]] \
   || ! unshare -Ur --pid --fork --net chroot / true >/dev/null 2>&1; then
  if [[ -f /run/cassia-isolated ]]; then
    echo "[chromium] refusing unsandboxed local desktop" >&2
    exit 1
  fi
  echo "[chromium] native userns sandbox unavailable; falling back to --no-sandbox" >&2
  SANDBOX_FLAGS=(--no-sandbox --test-type)
else
  echo "[chromium] native userns sandbox enabled" >&2
fi

exec /usr/bin/chromium \
  "${SANDBOX_FLAGS[@]}" \
  --disable-dev-shm-usage \
  --disable-gpu \
  --disable-extensions \
  --remote-debugging-address=127.0.0.1 \
  --remote-debugging-port=9222 \
  --user-data-dir=/home/user/.chromium \
  --window-position=0,0 \
  --window-size="${W},${H}" \
  --no-first-run \
  --no-default-browser-check \
  --disable-session-crashed-bubble \
  --disable-infobars \
  --disable-features=TranslateUI,ChromeWhatsNewUI \
  about:blank
