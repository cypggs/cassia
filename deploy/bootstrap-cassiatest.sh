#!/bin/bash
# Cassia 广州竞价实例测试环境自举脚本（CAS-288 / cassiatest.cypggs.com）。
#
# 目标机：腾讯云广州 ap-guangzhou 竞价 CVM，Ubuntu 24.04，2C4G（S5.MEDIUM4），
# 系统盘 50GB CLOUD_BSSD，带宽按流量计费。要求安全组只放 22(限源)/80/443。
#
# 用法（root 执行，user-data 或 sudo bash 均可）：
#   DOMAIN=cassiatest.cypggs.com \
#   E2B_API_KEY=... E2B_TEMPLATE=cassia E2B_DOMAIN=ap-guangzhou.tencentags.com \
#   ANTHROPIC_API_KEY=... ANTHROPIC_BASE_URL=https://agent-gw.kimi.com/coding \
#   DEPLOY_REF=main \
#   bash bootstrap-cassiatest.sh
#
# 密钥也可事后由 deploy/dns-cassiatest.sh 同级的「机对机传输」步骤写入
# .env.secrets（本脚本自动 source），见 docs/20-stage8-speed-test-env.md。
# 密钥永不进 git / 日志 / issue。
#
# 做完什么：Caddy(自动 HTTPS) + Next.js :3000 + socket-server :4000 + SQLite 空库，
# 接同一套腾讯云广州 AGS 沙箱（E2B_TEMPLATE=cassia）与 Kimi 网关。
# 日志：/var/log/cassia-bootstrap.log
set -euo pipefail
exec > /var/log/cassia-bootstrap.log 2>&1

DOMAIN="${DOMAIN:?DOMAIN 未设置（如 cassiatest.cypggs.com）}"
DEPLOY_REF="${DEPLOY_REF:-main}"
E2B_DOMAIN="${E2B_DOMAIN:-ap-guangzhou.tencentags.com}"
E2B_TEMPLATE="${E2B_TEMPLATE:-cassia}"
PI_MODEL="${PI_MODEL:-anthropic/k3.2-flash}"
PI_PROVIDER="${PI_PROVIDER:-anthropic}"
ANTHROPIC_BASE_URL="${ANTHROPIC_BASE_URL:-https://agent-gw.kimi.com/coding}"
SANDBOX_IMAGE_TAG="${SANDBOX_IMAGE_TAG:-f4bbce3-ags}"

# ── 0. swap：兜底 next build ──
if ! swapon --show | grep -q /swapfile; then
  fallocate -l 2G /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=2048
  chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  grep -q /swapfile /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

# ── 1. Node 22 + pnpm + git + Caddy ──
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y git curl ca-certificates jq
if ! command -v node >/dev/null || ! node -e 'process.exit(process.versions.node.split(".")[0] >= 22 ? 0 : 1)'; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
corepack enable 2>/dev/null || true
npm i -g pnpm
if ! command -v caddy >/dev/null; then
  apt-get install -y debian-keyring debian-archive-keyring apt-transport-https
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
    | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
    | tee /etc/apt/sources.list.d/caddy-stable.list
  apt-get update && apt-get install -y caddy
fi

# ── 2. 拉代码（固定 ref，默认 main）──
if [ ! -d /home/ubuntu/cassia/.git ]; then
  sudo -u ubuntu git clone https://github.com/cypggs/cassia.git /home/ubuntu/cassia
fi
cd /home/ubuntu/cassia
sudo -u ubuntu git fetch origin
sudo -u ubuntu git checkout "$DEPLOY_REF"
sudo -u ubuntu git pull --ff-only origin "$DEPLOY_REF" || true
sudo -u ubuntu pnpm install --frozen-lockfile

# ── 3. .env.production（密钥占位；真实 key 由 .env.secrets 合并，600）──
install -m 600 /dev/null /home/ubuntu/cassia/.env.production
cat > /home/ubuntu/cassia/.env.production <<EOF
# 由 deploy/bootstrap-cassiatest.sh 生成（$(date -u +%FT%TZ)）
E2B_DOMAIN=${E2B_DOMAIN}
E2B_TEMPLATE=${E2B_TEMPLATE}
PI_MODEL=${PI_MODEL}
PI_PROVIDER=${PI_PROVIDER}
ANTHROPIC_BASE_URL=${ANTHROPIC_BASE_URL}
SOCKET_PORT=4000
NEXT_PUBLIC_SOCKET_URL=https://${DOMAIN}
CORS_ORIGIN=https://${DOMAIN}
NEXT_PUBLIC_SUPPORT_EMAIL=support@example.com
SANDBOX_IMAGE_TAG=${SANDBOX_IMAGE_TAG}
SHARED_SANDBOX=1
MAIN_SIDE_CHAT=1
SPACES_ENABLED=1
SCHEDULER_ENABLED=1
PROMPT_PIPELINE=1
SANDBOX_UPGRADE=1
LOG_SHIPPING=1
BROWSER_GUARD=1
VAULT_ENABLED=1
EOF
# 密钥文件（E2B_API_KEY / ANTHROPIC_API_KEY），由机对机传输写入；存在即合并
if [ -f /home/ubuntu/cassia/.env.secrets ]; then
  grep -E '^(E2B_API_KEY|ANTHROPIC_API_KEY)=' /home/ubuntu/cassia/.env.secrets >> /home/ubuntu/cassia/.env.production
fi
chmod 600 /home/ubuntu/cassia/.env.production
chown ubuntu:ubuntu /home/ubuntu/cassia/.env.production

# ── 4. 构建前端（NEXT_PUBLIC_* 在此 baked 进产物）──
set -a; source /home/ubuntu/cassia/.env.production; set +a
sudo -u ubuntu -E bash -c 'cd /home/ubuntu/cassia && pnpm build'

# ── 5. systemd ──
cp /home/ubuntu/cassia/deploy/cassia-socket.service /home/ubuntu/cassia/deploy/cassia-web.service \
   /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now cassia-socket cassia-web

# ── 6. Caddy：域名自动 HTTPS（复用仓库模板，替换 YOUR_DOMAIN）──
sed "s/YOUR_DOMAIN/${DOMAIN}/" /home/ubuntu/cassia/deploy/Caddyfile > /etc/caddy/Caddyfile
systemctl reload caddy || systemctl restart caddy

# ── 7. 自检（三条全过才算成功，见 docs/20 排障）──
sleep 5
echo "── self check ──"
curl -sS -o /dev/null -w "home: %{http_code} ttfb=%{time_starttransfer}s\n" "https://${DOMAIN}/"
curl -sS "https://${DOMAIN}/socket.io/?EIO=4&transport=polling" | head -c 60; echo
systemctl is-active cassia-web cassia-socket caddy

echo "BOOTSTRAP_DONE $(date -u +%FT%TZ) ref=$(sudo -u ubuntu git -C /home/ubuntu/cassia rev-parse --short HEAD)"
