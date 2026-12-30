#!/usr/bin/env bash
# Cassia 一键安装（极简部署，默认本地沙箱 local，也可选云端沙箱 cloud）
#
# 交互式一键（在服务器终端执行，按提示输入模型 Key / 地址）：
#   curl -fsSL https://raw.githubusercontent.com/cypggs/cassia/main/deploy/install.sh | sudo bash
#
# 非交互式一键（推荐本地沙箱，最快速度）：
#   curl -fsSL https://raw.githubusercontent.com/cypggs/cassia/main/deploy/install.sh \
#     | sudo env SANDBOX_PROVIDER=local PUBLIC_URL=http://YOUR_IP \
#         ANTHROPIC_BASE_URL=https://agent-gw.kimi.com/coding ANTHROPIC_API_KEY=sk-... \
#         PI_MODEL=anthropic/k3.2-flash bash
#
# 云端 E2B API 兼容沙箱（腾讯云 AGS 或原生 E2B）：
#   curl -fsSL https://raw.githubusercontent.com/cypggs/cassia/main/deploy/install.sh \
#     | sudo env SANDBOX_PROVIDER=cloud E2B_DOMAIN=ap-guangzhou.tencentags.com \
#         E2B_API_KEY=e2b_... E2B_TEMPLATE=cassia PUBLIC_URL=https://cassia.example.com \
#         ANTHROPIC_API_KEY=sk-... PI_MODEL=anthropic/k3.2-flash bash
#
# 常用环境变量（都有默认值，可叠加）：
#   SANDBOX_PROVIDER   local（默认，同机 rootless Podman）| cloud（E2B API 兼容）
#   APP_USER           运行 Cassia 的非 root 账号（默认 $SUDO_USER / ubuntu / cassia）
#   INSTALL_DIR        代码与配置目录（默认 $APP_HOME/cassia）
#   BRANCH / REPO_URL  分支（默认 main）/ 仓库地址
#   PUBLIC_URL         浏览器访问的完整地址（如 https://domain 或 http://IP:8080）
#   DOMAIN             有独立域名且由本机 Caddy 自动签 HTTPS 时设置（如 cassia.example.com）
#   CADDY_ADDRESS      Caddy 监听地址（默认 DOMAIN 或 :$HTTP_PORT）
#   HTTP_PORT          Caddy 监听端口（默认 80；CADDY_ADDRESS 未设时生效）
#   SKIP_CADDY         =1 时不装/不配 Caddy（前面已有反代，或平台直接转发到 WEB_PORT）
#   WEB_PORT           Next.js 端口（默认 3000）   SOCKET_PORT  控制面端口（默认 4000）
#   PI_MODEL / PI_PROVIDER / ANTHROPIC_BASE_URL / DEEPSEEK_API_KEY / ANTHROPIC_API_KEY 等模型配置
#   E2B_API_KEY / E2B_DOMAIN / E2B_TEMPLATE  cloud 模式沙箱配置
#   SBX_HOME           local 模式沙箱账号 cassia-sbx 的 home（容器镜像与 home 卷落盘位置）
#   REBUILD_IMAGE=1    已安装过本地沙箱镜像时强制重新构建（默认已存在则复用，秒级更新代码）
#   SANDBOX_IMAGE_ARCHIVE  预先 docker save / podman save 好的镜像归档路径（给定时跳过构建直接导入）
set -euo pipefail

log()  { printf '\033[1;36m[cassia-install]\033[0m %s\n' "$*" >&2; }
warn() { printf '\033[1;33m[cassia-install]\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31m[cassia-install] 错误：%s\033[0m\n' "$*" >&2; exit 1; }

[[ ${EUID:-$(id -u)} -eq 0 ]] || die '请用 root 运行：sudo bash deploy/install.sh（或 curl ... | sudo bash）'
# 若从仓库目录内直接执行，先复制到 /tmp 再跑，避免脚本自己 git checkout 覆盖正在读取的文件。
if [[ -z ${CASSIA_INSTALL_REEXEC:-} && -n ${BASH_SOURCE[0]:-} && -f ${BASH_SOURCE[0]:-} ]]; then
  _self=$(readlink -f "${BASH_SOURCE[0]}")
  _tmp=$(mktemp /tmp/cassia-install-XXXXXX.sh)
  cp "$_self" "$_tmp" && chmod 700 "$_tmp"
  if CASSIA_INSTALL_REEXEC=1 bash "$_tmp" "$@"; then _rc=0; else _rc=$?; fi
  rm -f "$_tmp"
  exit "$_rc"
fi
command -v apt-get >/dev/null 2>&1 || die '一键脚本目前支持 Debian / Ubuntu（apt-get）。其他发行版请见 docs/21-local-sandbox.md 手动安装。'

SANDBOX_PROVIDER=${SANDBOX_PROVIDER:-local}
case "$SANDBOX_PROVIDER" in local|cloud) ;; *) die 'SANDBOX_PROVIDER 只能是 local 或 cloud' ;; esac

BRANCH=${BRANCH:-main}
REPO_URL=${REPO_URL:-https://github.com/cypggs/cassia.git}
NONINTERACTIVE=${NONINTERACTIVE:-0}

# ── 0. 运行账号与目录 ─────────────────────────────────────────────
if [[ -z ${APP_USER:-} ]]; then
  if [[ -n ${SUDO_USER:-} && ${SUDO_USER} != root ]]; then APP_USER=$SUDO_USER
  elif id ubuntu >/dev/null 2>&1; then APP_USER=ubuntu
  elif id user >/dev/null 2>&1; then APP_USER=user
  else APP_USER=cassia; fi
fi
if ! id "$APP_USER" >/dev/null 2>&1; then
  [[ "$APP_USER" != root ]] || die 'APP_USER 不能是 root'
  useradd -m -s /bin/bash "$APP_USER"
fi
[[ "$APP_USER" != root ]] || die 'APP_USER 不能是 root，请指定普通用户'
APP_GROUP=$(id -gn "$APP_USER")
APP_HOME=$(getent passwd "$APP_USER" | cut -d: -f6)
[[ -n "$APP_HOME" ]] || APP_HOME="/home/$APP_USER"
INSTALL_DIR=${INSTALL_DIR:-$APP_HOME/cassia}
ENV_FILE="$INSTALL_DIR/.env.production"
SBX_HOME=${SBX_HOME:-/home/cassia-sbx}

# ── 1. 读取旧配置（重跑/升级时不丢密钥）并确定参数 ─────────────────
credential_dir=/etc/cassia-model
existing_env() {
  local key=$1
  if [[ $key =~ ^(DEEPSEEK|ANTHROPIC|OPENAI|MOONSHOT|KIMI|OPENROUTER|ZAI)_API_KEY$ && -f $credential_dir/$key ]]; then
    cat "$credential_dir/$key"
    return
  fi
  if [[ -f "$ENV_FILE" ]]; then sed -n "s/^${key}=//p" "$ENV_FILE" | tail -n 1; fi
}
pick() { # $1=当前变量名 $2=旧文件键名 $3=默认值 -> stdout
  local cur=${!1:-}
  [[ -n $cur ]] || cur=$(existing_env "$2")
  [[ -n $cur ]] || cur=${3:-}
  printf '%s' "$cur"
}

tty_read() { # $1=目标变量名 $2=提示语 $3=默认值 $4=1 表示隐藏输入
  local __var=$1 prompt=$2 def=${3:-} silent=${4:-0} input=''
  if [[ ! -r /dev/tty || "$NONINTERACTIVE" == 1 ]]; then
    printf -v "$__var" '%s' "$def"; return
  fi
  if [[ $silent == 1 ]]; then
    printf '%s%s: ' "$prompt" "${def:+ [回车保留已配置]}" > /dev/tty
    read -rs input < /dev/tty || input=''
    printf '\n' > /dev/tty
  else
    read -rp "$prompt${def:+ [$def]}: " input < /dev/tty || input=''
  fi
  [[ -n $input ]] || input=$def
  printf -v "$__var" '%s' "$input"
}

export ANTHROPIC_BASE_URL; ANTHROPIC_BASE_URL=$(pick ANTHROPIC_BASE_URL ANTHROPIC_BASE_URL "")
export PI_MODEL; PI_MODEL=$(pick PI_MODEL PI_MODEL "")
export PI_PROVIDER; PI_PROVIDER=$(pick PI_PROVIDER PI_PROVIDER "")

# 无模型 Key 且交互终端可用时，先问模型，再问 Key
has_any_model_key() {
  local k
  for k in DEEPSEEK_API_KEY ANTHROPIC_API_KEY OPENAI_API_KEY MOONSHOT_API_KEY KIMI_API_KEY OPENROUTER_API_KEY ZAI_API_KEY; do
    if [[ -n ${!k:-} || -n $(existing_env "$k") ]]; then return 0; fi
  done
  return 1
}
if ! has_any_model_key && [[ -r /dev/tty && "$NONINTERACTIVE" != 1 ]]; then
  echo >&2
  log '首次安装需要配置模型。示例：deepseek/deepseek-flash，或 anthropic/k3.2-flash（Kimi 网关）'
  tty_read PI_MODEL '模型 PI_MODEL（provider/model）' "${PI_MODEL:-$( [[ -n $ANTHROPIC_BASE_URL ]] && echo anthropic/k3.2-flash || echo deepseek/deepseek-flash )}"
  if [[ $PI_MODEL == anthropic/* && -z $ANTHROPIC_BASE_URL ]]; then
    tty_read ANTHROPIC_BASE_URL 'Anthropic 兼容网关 ANTHROPIC_BASE_URL（官方 Anthropic 直接回车留空）' ''
    export ANTHROPIC_BASE_URL
  fi
fi

PI_MODEL=$(pick PI_MODEL PI_MODEL "$( [[ -n $ANTHROPIC_BASE_URL ]] && echo anthropic/k3.2-flash || echo deepseek/deepseek-flash )")
if [[ $PI_MODEL != */* ]]; then
  PI_PROVIDER=$(pick PI_PROVIDER PI_PROVIDER "")
  PI_PROVIDER=${PI_PROVIDER:-$( [[ -n $ANTHROPIC_BASE_URL ]] && echo anthropic || echo deepseek )}
  PI_MODEL="$PI_PROVIDER/$PI_MODEL"
fi
PI_PROVIDER=${PI_PROVIDER:-${PI_MODEL%%/*}}
export PI_MODEL PI_PROVIDER

key_var_for_provider() {
  case "$1" in
    anthropic) echo ANTHROPIC_API_KEY ;;
    deepseek)  echo DEEPSEEK_API_KEY ;;
    openai)    echo OPENAI_API_KEY ;;
    openrouter) echo OPENROUTER_API_KEY ;;
    moonshotai) echo MOONSHOT_API_KEY ;;
    kimi-coding) echo KIMI_API_KEY ;;
    zai)       echo ZAI_API_KEY ;;
    *)         echo ANTHROPIC_API_KEY ;;
  esac
}
MODEL_API_KEY=${MODEL_API_KEY:-}
PRIMARY_KEY_VAR=$(key_var_for_provider "$PI_PROVIDER")
if [[ -n $MODEL_API_KEY && -z ${!PRIMARY_KEY_VAR:-} ]]; then
  printf -v "$PRIMARY_KEY_VAR" '%s' "$MODEL_API_KEY"
  export "$PRIMARY_KEY_VAR"
fi
if [[ -z ${!PRIMARY_KEY_VAR:-} && -z $(existing_env "$PRIMARY_KEY_VAR") ]]; then
  tty_read "$PRIMARY_KEY_VAR" "模型密钥 $PRIMARY_KEY_VAR（输入不回显）" '' 1
  export "$PRIMARY_KEY_VAR"
fi

# 汇总所有可用的模型 key（env 优先，其次旧 .env.production）
declare -A MODEL_KEYS=()
for k in DEEPSEEK_API_KEY ANTHROPIC_API_KEY OPENAI_API_KEY MOONSHOT_API_KEY KIMI_API_KEY OPENROUTER_API_KEY ZAI_API_KEY; do
  v=$(pick "$k" "$k" "")
  [[ -n $v ]] && MODEL_KEYS[$k]=$v
  unset "$k"
done
unset v MODEL_API_KEY
[[ ${#MODEL_KEYS[@]} -gt 0 ]] || die '未配置任何模型 API Key。请设置 ANTHROPIC_API_KEY 或 DEEPSEEK_API_KEY（或 MODEL_API_KEY）后重跑。'

# cloud 沙箱参数提前校验（fail fast，避免装完依赖才发现缺 key）
export E2B_API_KEY E2B_DOMAIN E2B_TEMPLATE
E2B_API_KEY=$(pick E2B_API_KEY E2B_API_KEY "")
E2B_DOMAIN=$(pick E2B_DOMAIN E2B_DOMAIN "")
E2B_TEMPLATE=$(pick E2B_TEMPLATE E2B_TEMPLATE "")
if [[ $SANDBOX_PROVIDER == cloud ]]; then
  [[ -n $E2B_API_KEY ]] || die 'cloud 模式需要 E2B_API_KEY（原生 E2B 或腾讯云 AGS 的 E2B 兼容 Key）'
  E2B_DOMAIN=${E2B_DOMAIN:-e2b.app}
  if [[ -z $E2B_TEMPLATE ]]; then
    if [[ $E2B_DOMAIN == *.tencentags.com ]]; then E2B_TEMPLATE=cassia; else E2B_TEMPLATE=cassia-lite; fi
  fi
fi

# 访问地址与 Caddy
DOMAIN=${DOMAIN:-}
HTTP_PORT=${HTTP_PORT:-80}
WEB_PORT=${WEB_PORT:-3000}
SOCKET_PORT=${SOCKET_PORT:-4000}
SKIP_CADDY=${SKIP_CADDY:-0}
PUBLIC_URL=$(pick PUBLIC_URL PUBLIC_URL "$(existing_env NEXT_PUBLIC_SOCKET_URL)")
CADDY_ADDRESS=${CADDY_ADDRESS:-}
if [[ -n $DOMAIN ]]; then
  CADDY_ADDRESS=${CADDY_ADDRESS:-$DOMAIN}
  PUBLIC_URL=${PUBLIC_URL:-https://$DOMAIN}
else
  CADDY_ADDRESS=${CADDY_ADDRESS:-:$HTTP_PORT}
fi
if [[ -z $PUBLIC_URL ]]; then
  DETECT_IP=$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src"){print $(i+1); exit}}')
  DETECT_IP=${DETECT_IP:-$(hostname -I 2>/dev/null | awk '{print $1}')}
  DETECT_IP=${DETECT_IP:-127.0.0.1}
  if [[ $HTTP_PORT == 80 ]]; then PUBLIC_URL="http://$DETECT_IP"; else PUBLIC_URL="http://$DETECT_IP:$HTTP_PORT"; fi
fi
PUBLIC_URL=${PUBLIC_URL%/}
SUPPORT_EMAIL=${NEXT_PUBLIC_SUPPORT_EMAIL:-$(existing_env NEXT_PUBLIC_SUPPORT_EMAIL)}
SUPPORT_EMAIL=${SUPPORT_EMAIL:-support@example.com}

log '安装计划'
log "  代码目录    : $INSTALL_DIR（分支 $BRANCH，运行用户 $APP_USER）"
log "  沙箱模式    : $SANDBOX_PROVIDER"
log "  模型        : $PI_MODEL${ANTHROPIC_BASE_URL:+（网关 $ANTHROPIC_BASE_URL）}"
log "  对外访问    : $PUBLIC_URL（Caddy: $([[ $SKIP_CADDY == 1 ]] && echo '跳过（已有反代）' || echo "$CADDY_ADDRESS")，Web :$WEB_PORT，Socket :$SOCKET_PORT）"
if [[ $SANDBOX_PROVIDER == cloud ]]; then
  log "  云端沙箱    : domain=$E2B_DOMAIN template=$E2B_TEMPLATE"
fi

# ── 2. 系统依赖（Node 22.19+ / pnpm 10 / Podman / Caddy） ────────────
export DEBIAN_FRONTEND=noninteractive
log '安装系统依赖…'
apt-get update -qq
base_pkgs=(git curl ca-certificates openssl python3 gnupg)
if [[ $SANDBOX_PROVIDER == local ]]; then
  apt-get install -y "${base_pkgs[@]}" podman catatonit uidmap slirp4netns nftables
  apt-get install -y fuse-overlayfs crun >/dev/null 2>&1 || true
else
  apt-get install -y "${base_pkgs[@]}"
fi

node_ok() {
  command -v node >/dev/null 2>&1 && node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=19)?0:1)' 2>/dev/null
}
if ! node_ok; then
  log '安装 Node.js 22…'
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
  apt-get install -y nodejs
fi
node_ok || die "Node 版本需 >= 22.19，当前 $(node -v)"

if ! command -v pnpm >/dev/null 2>&1 || [[ $(pnpm -v 2>/dev/null | cut -d. -f1) != 10 ]]; then
  npm i -g pnpm@10 >/dev/null
fi

if [[ $SANDBOX_PROVIDER == local ]]; then
  command -v docker >/dev/null 2>&1 || CONTAINER_ENGINE_DEFAULT=podman
  CONTAINER_ENGINE=${CONTAINER_ENGINE:-${CONTAINER_ENGINE_DEFAULT:-docker}}
  if [[ $CONTAINER_ENGINE == docker ]] && ! command -v docker >/dev/null 2>&1; then
    apt-get install -y docker.io
  fi
  export CONTAINER_ENGINE
fi

if [[ $SKIP_CADDY != 1 ]] && ! command -v caddy >/dev/null 2>&1; then
  log '安装 Caddy…'
  apt-get install -y debian-keyring debian-archive-keyring apt-transport-https
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
    | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
    > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -qq
  apt-get install -y caddy
fi

# 小内存机器 next build 兜底 swap（<3.5GiB 且无 swap 时加 2G）
mem_mb=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)
if (( mem_mb < 3500 )) && ! swapon --show | grep -q . && [[ ! -f /swapfile ]]; then
  log "内存 ${mem_mb}MB，创建 2G swap 兜底前端构建…"
  fallocate -l 2G /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=2048 status=none
  chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

# ── 3. 拉取代码、写 .env.production、构建前端 ──────────────────────
log "同步代码到 $INSTALL_DIR（$BRANCH）…"
if [[ -d $INSTALL_DIR/.git ]]; then
  GIT_SAFE=(-c "safe.directory=$INSTALL_DIR")
  if ! git "${GIT_SAFE[@]}" -C "$INSTALL_DIR" diff --quiet 2>/dev/null; then
    backup="/root/cassia-local-changes-$(date +%Y%m%d%H%M%S).patch"
    git "${GIT_SAFE[@]}" -C "$INSTALL_DIR" diff > "$backup" || true
    warn "已有本地改动已备份到 $backup"
  fi
  git "${GIT_SAFE[@]}" -C "$INSTALL_DIR" remote get-url origin >/dev/null 2>&1 \
    && git "${GIT_SAFE[@]}" -C "$INSTALL_DIR" remote set-url origin "$REPO_URL" \
    || git "${GIT_SAFE[@]}" -C "$INSTALL_DIR" remote add origin "$REPO_URL"
  git "${GIT_SAFE[@]}" -C "$INSTALL_DIR" fetch --no-tags --force origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH" < /dev/null
  git "${GIT_SAFE[@]}" -C "$INSTALL_DIR" checkout -f -B "$BRANCH" FETCH_HEAD < /dev/null
elif [[ -e $INSTALL_DIR ]]; then
  mv "$INSTALL_DIR" "$INSTALL_DIR.bak-$(date +%s)"
  git clone --branch "$BRANCH" --single-branch "$REPO_URL" "$INSTALL_DIR"
else
  mkdir -p "$(dirname "$INSTALL_DIR")"
  git clone --branch "$BRANCH" --single-branch "$REPO_URL" "$INSTALL_DIR"
fi

# Keep model secrets out of Next.js, build environments and sandbox processes.
install -d -m 700 -o root -g root "$credential_dir"
for k in "${!MODEL_KEYS[@]}"; do
  temp_key=$(mktemp "$credential_dir/.key.XXXXXXXX")
  printf '%s' "${MODEL_KEYS[$k]}" > "$temp_key"
  mv -f "$temp_key" "$credential_dir/$k"
done
tmp_env=$(mktemp)
{
  echo "# 由 deploy/install.sh 生成/更新（$(date -u +%FT%TZ)）"
  echo "SANDBOX_PROVIDER=$SANDBOX_PROVIDER"
  echo "SHARED_SANDBOX=1"
  echo "MAIN_SIDE_CHAT=1"
  echo "SPACES_ENABLED=1"
  echo "SCHEDULER_ENABLED=1"
  echo "PROMPT_PIPELINE=1"
  echo "SOCKET_PORT=$SOCKET_PORT"
  echo "NEXT_PUBLIC_SOCKET_URL=$PUBLIC_URL"
  echo "CORS_ORIGIN=$PUBLIC_URL"
  echo "NEXT_PUBLIC_SUPPORT_EMAIL=$SUPPORT_EMAIL"
  echo "PI_MODEL=$PI_MODEL"
  echo "PI_PROVIDER=$PI_PROVIDER"
  [[ -n $ANTHROPIC_BASE_URL ]] && echo "ANTHROPIC_BASE_URL=$ANTHROPIC_BASE_URL"
  vault_key=$(pick VAULT_MASTER_KEY VAULT_MASTER_KEY "")
  [[ -n $vault_key ]] || vault_key=$(openssl rand -hex 32)
  echo "VAULT_MASTER_KEY=$vault_key"
  if [[ $SANDBOX_PROVIDER == cloud ]]; then
    echo "E2B_API_KEY=$E2B_API_KEY"
    echo "E2B_DOMAIN=$E2B_DOMAIN"
    echo "E2B_TEMPLATE=$E2B_TEMPLATE"
  else
    [[ -n $E2B_API_KEY ]] && echo "E2B_API_KEY=$E2B_API_KEY"  # 预留给后续切 cloud；local 模式运行时不使用
    [[ -n $E2B_DOMAIN ]] && echo "E2B_DOMAIN=$E2B_DOMAIN"
    [[ -n $E2B_TEMPLATE ]] && echo "E2B_TEMPLATE=$E2B_TEMPLATE"
  fi
} > "$tmp_env"
install -m 600 -o "$APP_USER" -g "$APP_GROUP" "$tmp_env" "$ENV_FILE"
rm -f "$tmp_env"
chown -R "$APP_USER:$APP_GROUP" "$INSTALL_DIR"

ENV_PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${PATH:-}"
run_as_app() { runuser -u "$APP_USER" -- env HOME="$APP_HOME" PATH="$ENV_PATH" bash -c "cd '$INSTALL_DIR' && $*" < /dev/null; }

log '安装依赖（pnpm install）…'
run_as_app 'pnpm install --frozen-lockfile'

# ── 4. systemd 服务单元 ───────────────────────────────────────────
cat > /etc/systemd/system/cassia-socket.service <<EOF
[Unit]
Description=Cassia socket-server
After=network.target

[Service]
Type=simple
User=$APP_USER
Group=$APP_GROUP
WorkingDirectory=$INSTALL_DIR
EnvironmentFile=$ENV_FILE
$(for k in "${!MODEL_KEYS[@]}"; do printf 'LoadCredential=%s:%s/%s\n' "$k" "$credential_dir" "$k"; done)
Environment=HOME=$APP_HOME
Environment=PATH=$ENV_PATH
ExecStart=/usr/bin/env pnpm --filter @cassia/socket-server start
Restart=always
RestartSec=3
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
EOF

cat > /etc/systemd/system/cassia-web.service <<EOF
[Unit]
Description=Cassia web (Next.js)
After=network.target cassia-socket.service

[Service]
Type=simple
User=$APP_USER
Group=$APP_GROUP
WorkingDirectory=$INSTALL_DIR
EnvironmentFile=$ENV_FILE
Environment=HOME=$APP_HOME
Environment=PATH=$ENV_PATH
Environment=PORT=$WEB_PORT
ExecStart=/usr/bin/env pnpm start -p $WEB_PORT
Restart=always
RestartSec=3
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable cassia-socket cassia-web >/dev/null 2>&1 || true

# ── 5. 沙箱准备（local 镜像 + rootless Podman；或 cloud 校验） ───────
if [[ $SANDBOX_PROVIDER == local ]]; then
  log '配置本地 rootless Podman 沙箱…'
  preinstalled=0
  if [[ -z ${SANDBOX_IMAGE_ARCHIVE:-} && ${REBUILD_IMAGE:-0} != 1 ]] \
     && [[ -d /etc/cassia-sandbox ]] \
     && (cd / && runuser -u cassia-sbx -- env XDG_RUNTIME_DIR="/run/user/$(id -u cassia-sbx)" podman run --rm --pull=never --network=none --entrypoint /usr/bin/test localhost/cassia-local:installed -f /opt/cassia/runtime/model-relay.js >/dev/null 2>&1); then
    preinstalled=1
  fi
  if [[ $preinstalled == 1 ]]; then
    log '检测到已安装的本地沙箱镜像，直接复用（如需重镜像加 REBUILD_IMAGE=1）'
    APP_USER="$APP_USER" SBX_HOME="$SBX_HOME" bash "$INSTALL_DIR/deploy/local-sandbox/install.sh"
  elif [[ -n ${SANDBOX_IMAGE_ARCHIVE:-} ]]; then
    [[ -f $SANDBOX_IMAGE_ARCHIVE ]] || die "SANDBOX_IMAGE_ARCHIVE 不存在：$SANDBOX_IMAGE_ARCHIVE"
    log "从归档导入本地沙箱镜像：$SANDBOX_IMAGE_ARCHIVE"
    APP_USER="$APP_USER" SBX_HOME="$SBX_HOME" bash "$INSTALL_DIR/deploy/local-sandbox/install.sh" localhost/cassia-ags:local < "$SANDBOX_IMAGE_ARCHIVE"
  else
    log '构建本地沙箱桌面镜像（首次构建约需 5–20 分钟，镜像内无任何密钥）…'
    IMAGE_TAG=localhost/cassia-ags:local
    (cd "$INSTALL_DIR" && CONTAINER_ENGINE="$CONTAINER_ENGINE" bash sandbox-ags/build.sh "$IMAGE_TAG")
    if [[ $CONTAINER_ENGINE == docker ]]; then
      docker save "$IMAGE_TAG" | APP_USER="$APP_USER" SBX_HOME="$SBX_HOME" bash "$INSTALL_DIR/deploy/local-sandbox/install.sh" localhost/cassia-ags:local
    else
      podman save --format docker-archive "$IMAGE_TAG" | APP_USER="$APP_USER" SBX_HOME="$SBX_HOME" bash "$INSTALL_DIR/deploy/local-sandbox/install.sh" localhost/cassia-ags:local
    fi
  fi
fi

log '构建前端（NEXT_PUBLIC_SOCKET_URL 在此写入静态产物）…'
run_as_app "env NEXT_PUBLIC_SOCKET_URL='$PUBLIC_URL' NEXT_PUBLIC_SUPPORT_EMAIL='$SUPPORT_EMAIL' pnpm build"

# select.sh 负责写入 provider drop-in、启动本地沙箱、重启 socket 并做健康检查（失败自动回滚）
log "选择并启动沙箱提供方：$SANDBOX_PROVIDER"
SOCKET_PORT="$SOCKET_PORT" bash "$INSTALL_DIR/deploy/local-sandbox/select.sh" "$SANDBOX_PROVIDER"
systemctl restart cassia-web

# ── 6. Caddy 反代（可选） ─────────────────────────────────────────
if [[ $SKIP_CADDY != 1 ]]; then
  mkdir -p /etc/caddy
  cat > /etc/caddy/Caddyfile <<EOF
$CADDY_ADDRESS {
	request_body {
		max_size 200m
	}

	@cassiaSocket path /socket.io/* /sessions/* /spaces /spaces/* /schedules /schedules/* /deploy /switch-template
	handle @cassiaSocket {
		reverse_proxy 127.0.0.1:$SOCKET_PORT
	}
	handle {
		reverse_proxy 127.0.0.1:$WEB_PORT
	}
}
EOF
  systemctl enable caddy >/dev/null 2>&1 || true
  systemctl reload caddy 2>/dev/null || systemctl restart caddy
fi

# ── 7. 部署自检 ──────────────────────────────────────────────────
log '运行部署自检…'
ok=0
for _ in $(seq 1 30); do
  if curl --noproxy '*' -fsS --max-time 2 "http://127.0.0.1:$SOCKET_PORT/healthz" 2>/dev/null | grep -q "\"sandboxProvider\":\"$SANDBOX_PROVIDER\""; then
    ok=1; break
  fi
  sleep 1
done
[[ $ok == 1 ]] || die "socket-server /healthz 未返回 sandboxProvider=$SANDBOX_PROVIDER。日志：journalctl -u cassia-socket -n 80"
ok=0
for _ in $(seq 1 30); do
  if curl --noproxy '*' -fsS -o /dev/null --max-time 2 "http://127.0.0.1:$WEB_PORT/" 2>/dev/null; then ok=1; break; fi
  sleep 1
done
[[ $ok == 1 ]] || die "Web 首页（127.0.0.1:$WEB_PORT）自检未通过。日志：journalctl -u cassia-web -n 80"
if [[ $SKIP_CADDY != 1 ]]; then
  caddy_port=$HTTP_PORT
  if [[ $CADDY_ADDRESS == :* ]]; then caddy_port=${CADDY_ADDRESS#:}; fi
  ok=0
  for _ in $(seq 1 15); do
    if curl --noproxy '*' -fsS -o /dev/null --max-time 2 "http://127.0.0.1:$caddy_port/" 2>/dev/null; then ok=1; break; fi
    sleep 1
  done
  [[ $ok == 1 ]] || die "Caddy（127.0.0.1:$caddy_port）自检未通过"
fi
if [[ $SANDBOX_PROVIDER == local ]]; then
  curl --noproxy '*' -fsS -o /dev/null http://127.0.0.1:18330/healthz || die '本地沙箱 runtime 自检未通过'
fi

echo
log '✅ 部署成功！'
log "  访问地址     : $PUBLIC_URL"
log "  当前沙箱模式 : $SANDBOX_PROVIDER"
log "  配置文件     : $ENV_FILE"
log "  切换沙箱模式 : cd $INSTALL_DIR && sudo bash deploy/local-sandbox/select.sh $([[ $SANDBOX_PROVIDER == local ]] && echo cloud || echo local)"
log "  查看日志     : journalctl -u cassia-socket -u cassia-web -f"
if [[ $SANDBOX_PROVIDER == local ]]; then
  log '  本地沙箱自检 : SOCKET_URL='"$PUBLIC_URL"' node '"$INSTALL_DIR"'/scripts/e2e-local-sandbox.mjs'
fi
warn '未配置 InsForge 时为单用户开放模式：任何能打开该地址的人都共享同一个沙箱终端与模型额度。公网部署请用安全组/反代鉴权限制访问。'
