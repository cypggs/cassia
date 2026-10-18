# Cassia 部署指南

给 AI agent 和人类共用的部署文档。三种方式任选其一，都已在真实环境验证。
总原则：**先向用户收集第 0 节的 4 项信息 → 再按选定方式执行**。

## 架构（30 秒版）

```
浏览器 ──► Caddy :80/:443 ──┬──► Next.js :3000（前端，构建时 baked NEXT_PUBLIC_*）
                           └──► socket-server :4000（事件流 + 会话生命周期）
                                       │
                                       ▼
                              E2B 沙箱（agent-runtime + pi，按会话按需启动，
                              空闲自动休眠暂停、不计费；算力不在你的服务器上）
```

- 一台 2vCPU / 2GB 的服务器就够（t3.small 验证过）。
- SQLite 单文件存储，零外部服务依赖；要 Postgres 再配 `DATABASE_URL`。
- 登录（InsForge）和支付（waffo）都是可选的，不配就是开放模式，全部功能可用。

## 0. 部署前必须向用户收集的信息

| # | 信息 | 必需 | 说明 |
|---|---|---|---|
| 1 | **E2B API key** | ✅ | agent 沙箱算力，https://e2b.dev 注册即得 |
| 2 | **模型 API key** | ✅ | `DEEPSEEK_API_KEY` 或 `ANTHROPIC_API_KEY`（二选一，或都给）；key 只存在服务器 `.env`，随请求发给你选的 provider |
| 3 | **访问地址** | ✅ | 域名（推荐，自动 HTTPS）或公网 IP（纯 HTTP）。决定 `NEXT_PUBLIC_SOCKET_URL` 和 Caddy 站点地址 |
| 4 | 服务器 | ✅ | 任意可跑 Docker 或 Node 22 的 Linux 主机（本指南方式 A/B 以 Ubuntu 24.04 为例） |

可选：客服邮箱（`NEXT_PUBLIC_SUPPORT_EMAIL`，默认 support@example.com）、
InsForge（登录/多用户，见 `docs/04-insforge-backend.md`）、waffo（支付）。

收集齐后，先让用户（或替用户）完成一次性的 **E2B 模板构建**（agent 的
运行环境，两种方式的共同前置）：

```bash
npm i -g @e2b/cli && e2b auth login
git clone https://github.com/cypggs/cassia.git && cd cassia
./sandbox-lite/build.sh        # 终端版，2vCPU/2GB，冷启动 ~3s（推荐先跑这个）
# 或 ./sandbox-desktop/build.sh  # 带浏览器画面，2vCPU/4GB，冷启动 ~15s
```

完成后模板名（`cassia-lite` 或 `cassia`）填进下面所有方式的 `E2B_TEMPLATE`。

---

## 方式 A：Docker Compose（推荐，一键）

唯一依赖：装好的 Docker（含 compose 插件 ≥ 2.23）。Web、socket-server、
Caddy 三个容器，单域名对外。

```bash
git clone https://github.com/cypggs/cassia.git && cd cassia
cp .env.example .env
```

编辑 `.env`，**最少填 5 项**：

```bash
E2B_API_KEY=...                 # 信息 1
DEEPSEEK_API_KEY=...            # 信息 2（或 ANTHROPIC_API_KEY）
PI_MODEL=deepseek-flash         # 裸模型 ID，不要带 provider 前缀
PI_PROVIDER=deepseek            # pi 0.87 不会从模型名反推 provider，必须显式
E2B_TEMPLATE=cassia-lite        # 上一步构建的模板名
NEXT_PUBLIC_SOCKET_URL=https://your-domain.com   # 信息 3，构建时 baked 进前端
# CORS_ORIGIN=https://your-domain.com            # 有域名时建议同域，取消注释
```

启动（`CADDY_ADDRESS` = 信息 3：裸域名自动签 HTTPS；`http://IP` 则纯 HTTP）：

```bash
CADDY_ADDRESS=your-domain.com \
  docker compose --env-file .env -f deploy/docker-compose.yml up -d --build
```

就这一步。验证：

```bash
curl -I https://your-domain.com                       # 期望 200
curl "https://your-domain.com/socket.io/?EIO=4&transport=polling"   # 期望返回 {"sid":...}
```

打开浏览器访问同一地址 → New task → 给它一个目标，右侧 Terminal 应出现 agent 活动。

运维速查：

```bash
docker compose --env-file .env -f deploy/docker-compose.yml logs -f   # 看日志
docker compose --env-file .env -f deploy/docker-compose.yml down      # 停
# 更新版本：git pull && 重跑 up -d --build（SQLite 在 docker volume 里，不丢）
```

## 方式 B：裸机 systemd + Caddy（EC2 自举）

适合想直接用云厂商 user-data 无人值守开机的场景。准备一台 Ubuntu 24.04
（安全组放行 80/443），创建时粘贴 user-data：

```bash
#!/bin/bash
export E2B_API_KEY='...'          # 信息 1
export DEEPSEEK_API_KEY='...'     # 信息 2
export PUBLIC_IP='1.2.3.4'        # 信息 3（Elastic IP 固定 IP）
export E2B_TEMPLATE='cassia-lite'
curl -fsSL https://raw.githubusercontent.com/cypggs/cassia/main/deploy/bootstrap-ec2.sh | bash
```

`deploy/bootstrap-ec2.sh` 会装好 Node 22/pnpm/Caddy、拉代码、写
`.env.production`（600 权限）、构建前端、注册 systemd 服务、配好 Caddy，
并在后台构建 E2B 模板（约 10-20 分钟，不阻塞上线，先用现成模板顶着）。
日志：`/var/log/cassia-bootstrap.log`。

有域名后：`deploy/Caddyfile` 的 `YOUR_DOMAIN` 换成你的域名 →
`sudo cp deploy/Caddyfile /etc/caddy/Caddyfile && sudo systemctl reload caddy`，
再把 `.env.production` 里的 `NEXT_PUBLIC_SOCKET_URL`/`CORS_ORIGIN` 改成
`https://域名`，重跑 `pnpm build` 并 `systemctl restart cassia-web` 即可。

日常更新（推送后触发服务器自动拉代码+重启）：

```bash
curl -X POST "http://<服务器>/deploy?token=<DEPLOY_TOKEN>"
# DEPLOY_TOKEN 在服务器 ~/cassia/.env.production；runtime 有改动时加 &rebuild=1
```

## 方式 C：已有服务器手动安装（方式 B 的半自动版）

已有跑别的东西的服务器，或想逐步理解每一步时按 `scripts/deploy.sh`
头部注释执行：装 Node 22 + pnpm + Caddy → `sudo cp deploy/cassia-*.service`
进 systemd → 配 Caddyfile → 写 `.env.production` →
`VM_USER=ubuntu VM_HOST=<IP> ./scripts/deploy.sh`（小内存机器自动改成本机
构建产物 rsync 上去）。

## 排障速查

| 现象 | 第一检查点 |
|---|---|
| 页面 502 | `docker compose logs web` / `systemctl status cassia-web`；服务器内存是否 <2GB（next build 需要 swap，方式 B 已自动加） |
| 前端报 socket 连不上 | `NEXT_PUBLIC_SOCKET_URL` 是否等于对外地址（改了要重新 build）；Caddy 是否反代了 `/socket.io/*` |
| 任务创建了 agent 没反应 | socket-server 日志里 `runtime:` 行——应为 `e2b (template=...)`；`.env` 里误设 `AGENT_RUNTIME_URL` 会走成本机模式 |
| agent 第一次 LLM 调用无声死掉 | 模型 key 没进 socket-server 进程环境（compose 的 env_file / systemd 的 EnvironmentFile） |
| 想完全停用省钱 | 直接停服务器/容器即可；E2B 沙箱空闲自动暂停不计费，下次活跃原地唤醒 |

## 明确不做

不提供 Helm/k8s 编排（单机 all-in-one 是设计目标）；不在镜像里烤任何
密钥；不默认开启登录门和支付（配了才启用）。
