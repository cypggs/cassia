# Cassia 部署指南

> **更省事的新入口（推荐）**：直接使用 [`deploy/install.sh`](../deploy/install.sh) 一键部署并自检：默认 `SANDBOX_PROVIDER=local`（同机 rootless Podman 本地沙箱，更快、无需 E2B key，单用户推荐），也可 `SANDBOX_PROVIDER=cloud` 接 E2B API 兼容的云端沙箱（腾讯云 AGS / 原生 E2B）。命令示例见 [README「快速开始：极简一键部署」](../README.md#快速开始极简一键部署推荐) 与 [docs/21-local-sandbox.md](21-local-sandbox.md)。下文为手动部署、Docker Compose（云端）与 EC2 自举指南。

使用腾讯云时请按[Agent Sandbox 迁移指南](tencent-ags.md)准备镜像、工具和环境变量。下面的模板构建、画面直连和超时策略说明适用于原生 E2B。

给 AI agent 和人类共用的部署文档。三种方式任选其一，都已在真实环境验证。
**给 AI agent 的总则：第 0 步永远先停下来向用户收集信息，收集齐之前不要动手。**
每步都有「成功标准」，达标再进下一步；失败按第 7 节排障决策树走，不要跳步。
密钥只进服务器 `.env`（chmod 600），不烤进镜像，不回显到日志。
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
- 画面直连沙箱（桌面模板）：浏览器走 `wss://<port>-<sandboxId>.e2b.app` 看 VNC/WebRTC，
  控制面只搬事件（KB 级）不搬画面（MB/s 级）。
## 0. 先停下来，向用户收集这些信息
> AI agent：把下面 4 个必需项逐个问用户，缺一项就停在这一步。
> 每个问题都附了「怎么获取」和「格式示例」，用户不知道时就按示例引导。
| # | 要问的问题 | 必需 | 获取途径 / 格式示例 | 缺了的后果 |
|---|---|---|---|---|
| 1 | **云端沙箱 Key**（E2B / 腾讯云 AGS 的 E2B 兼容 Key） | cloud 模式必需 | E2B: https://e2b.dev（`e2b_...`）；AGS: `E2B_DOMAIN=ap-guangzhou.tencentags.com` + E2B 兼容 Key | 云端模式无法起沙箱；选 `SANDBOX_PROVIDER=local` 本地沙箱则不需要此 key |
| 2 | **模型三件套：provider 名 + API key + 模型 ID** | ✅ | 见下方说明 | agent 第一次 LLM 调用就无声死掉（最难排查的坑，见 7.3） |
| 3 | **访问地址** | ✅ | 域名（推荐，自动 HTTPS）或公网 IP（纯 HTTP） | 决定 `NEXT_PUBLIC_SOCKET_URL`（构建时 baked 进前端）和 Caddy 站点地址，**必须在 build 之前定死** |
| 4 | **服务器** | ✅ | 任意能跑 Docker（含 compose ≥ 2.23）或 Node 22 的 Linux | 方式 A/B/C 的选择依据 |
**问模型时的引导话术**（复制给用户）：
> Cassia 的 agent 需要一个模型 provider。请提供三项：
> 1. **provider 名**：pi 内置的 provider id（`deepseek` / `anthropic` / `openai` / `openrouter` /
>    `moonshotai` / `ant-ling` / `kimi-coding` 等，完整列表见 socket-server/src/index.ts 的
>    `pickApiKeys()`）。不在列表里的 provider 要先在代码里加一行 key 转发（见 7.3 第 2 条）。
> 2. **API key**：该 provider 的密钥，只存服务器 `.env`。
> 3. **模型 ID**：想用的具体模型，如 `deepseek-flash`、`claude-sonnet-4-5`、`Ling-3.1-flash`。
>
> 不知道选什么就给 DeepSeek（平台 deepseek.com，模型 `deepseek-flash`，便宜够用）。
**⚠️ 模型配置的硬规则（部署文档历史上最大的坑）：**
```bash
PI_MODEL=deepseek/deepseek-flash        # ✅ 必须带 provider 前缀，provider/model 格式
PI_PROVIDER=deepseek                   # 也显式填上，双保险
# PI_MODEL=deepseek-flash              # ❌ 裸模型 ID —— agent 将无声死掉
```
原因：agent-runtime spawn pi 时**只传 `--model`、不传 `--provider`**，provider 只能从
模型名的 `provider/model` 前缀解析。裸 ID 时 pi 会在模型目录里猜 provider，猜不到就回退到
默认 provider（opencode），报「No API key found for opencode」——这个错误事件不会被
翻译成用户可见输出，**前端表现就是 agent 永远「正在工作」但零输出**。
**可选信息**（用户不给就用默认值，不阻塞部署）：
| 要问的问题 | 默认值 / 说明 |
|---|---|
| 沙箱模板 | `cassia` 桌面版（含 Chromium + VNC，2vCPU/4GB，冷启动 ~15s）——**默认推荐**，「画面」面板能实时看 agent 操作浏览器。纯终端、更省资源才用 `cassia-lite`（2vCPU/2GB，冷启动 ~3s，没有画面）。选定后构建（见第 1 节） |
| 客服邮箱 | `NEXT_PUBLIC_SUPPORT_EMAIL`，默认 support@example.com |
| 登录（InsForge） | 不配 = 开放模式。见 `docs/04-insforge-backend.md` |
| 支付（waffo） | 有登录才生效。见 `.env.example` 注释 |
收集齐后，向用户确认一次：**「模型用 X/Y，访问地址 Z，模板 T」**，然后进入第 2 节。
## 1. 一次性前置：构建 E2B 模板
agent 的算力环境，两种方式的共同前置（只需构建用户选定的模板）：
```bash
npm i -g @e2b/cli
export E2B_API_KEY='...'               # 信息 1，CLI 认这个环境变量，无需交互登录
git clone https://github.com/cypggs/cassia.git && cd cassia
./sandbox-desktop/build.sh     # 桌面版（浏览器画面）→ 模板名 cassia（默认推荐）
# 和/或
./sandbox-lite/build.sh        # 终端版 → 模板名 cassia-lite（纯终端更省资源时选这个）
```
- **成功标准**：构建日志末尾打印 `Sandbox.create('<模板名>')` 的使用示例。
- 官方 `base` 模板**不能用**——它的 node 是 20.9，低于 pi 要求的 22.19。
- 常见失败：docker 未安装/未启动（构建在本地跑 Dockerfile）；机器内存 <4GB（桌面版构建吃内存）。
构建出的模板名填进下面所有方式的 `E2B_TEMPLATE`。
## 2. 方式 A：Docker Compose（推荐，一键）
唯一依赖：装好的 Docker（含 compose 插件 ≥ 2.23）。Web、socket-server、Caddy 三个容器，单域名对外。
```bash
git clone https://github.com/cypggs/cassia.git && cd cassia
cp .env.example .env && chmod 600 .env
```
编辑 `.env`，**最少填 5 项**（值来自第 0 节的收集结果）：
```bash
E2B_API_KEY=...                       # 信息 1
PI_MODEL=deepseek/deepseek-flash      # 信息 2，⚠️ provider/model 前缀格式，见第 0 节硬规则
PI_PROVIDER=deepseek                  # 信息 2
DEEPSEEK_API_KEY=...                  # 信息 2 的 key（变量名要与 provider 对应，见 pickApiKeys 列表）
E2B_TEMPLATE=cassia                   # 第 1 节构建的模板名（默认桌面版；纯终端换 cassia-lite）
NEXT_PUBLIC_SOCKET_URL=https://your-domain.com   # 信息 3，构建时 baked 进前端
# CORS_ORIGIN=https://your-domain.com            # 有域名时建议同域，取消注释
```
启动（`CADDY_ADDRESS` = 信息 3：裸域名自动签 HTTPS；`http://IP` 则纯 HTTP）：
```bash
CADDY_ADDRESS=your-domain.com \
  docker compose --env-file .env -f deploy/docker-compose.yml up -d --build
```
**成功标准（三条全过才算部署成功）**：
```bash
curl -I https://your-domain.com                                     # ① 期望 200
curl "https://your-domain.com/socket.io/?EIO=4&transport=polling"   # ② 期望返回 {"sid":...}
SOCKET_URL=https://your-domain.com node scripts/e2e.mjs             # ③ 期望 PASS
```
③ 是无需浏览器的全链路验证：脚本以 Socket.IO 客户端身份创建真实会话 → 起沙箱 → pi 执行
bash → 断言终端输出分多次增量到达。它比「页面能打开」更能证明部署可用。
打开浏览器访问同一地址 → New task → 给它一个目标，右侧 Terminal 应出现 agent 活动。
桌面模板还能看到「画面」面板（sandboxUpdate 事件里带 `vnc`/`webRTCUrl`，直连沙箱不经过你的服务器）。
运维速查：
```bash
docker compose --env-file .env -f deploy/docker-compose.yml logs -f   # 看日志
docker compose --env-file .env -f deploy/docker-compose.yml down      # 停
# 更新版本：git pull && 重跑 up -d --build（SQLite 在 docker volume 里，不丢）
```
## 3. 方式 B：裸机 systemd + Caddy（EC2 自举）
适合想直接用云厂商 user-data 无人值守开机的场景。准备一台 Ubuntu 24.04
（安全组放行 80/443），创建时粘贴 user-data：
```bash
#!/bin/bash
export E2B_API_KEY='...'          # 信息 1
export DEEPSEEK_API_KEY='...'     # 信息 2（或对应 provider 的 key）
export PUBLIC_IP='1.2.3.4'        # 信息 3（Elastic IP 固定 IP）
export E2B_TEMPLATE='cassia'      # 桌面版（含浏览器画面）；纯终端换 'cassia-lite'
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
## 4. 方式 C：已有服务器手动安装（方式 B 的半自动版）
已有跑别的东西的服务器，或想逐步理解每一步时按 `scripts/deploy.sh`
头部注释执行：装 Node 22 + pnpm + Caddy → `sudo cp deploy/cassia-*.service`
进 systemd → 配 Caddyfile → 写 `.env.production` →
`VM_USER=ubuntu VM_HOST=<IP> ./scripts/deploy.sh`（小内存机器自动改成本机
构建产物 rsync 上去）。
## 5. 部署完成后，agent 应向用户汇报
部署成功的定义 = 第 2 节三条验证全过。然后给用户一份简报：
- **访问地址**（信息 3）和验证结果（①②③各一句话）
- 实际生效的配置：模型（provider/模型名）、模板、模式（开放 / 登录门）
- 运维要点：看日志命令、更新命令、完全停用方法
- 明确的限制：地址只在服务器运行时可达；沙箱首次冷启动的等待时间；空闲自动暂停不计费
## 6. 环境变体（通用，不绑定任何特定平台）
### 6.1 80/443 被占用或平台只放行高位端口
改 Caddy 的端口映射即可，例如宿主 8080 → 容器 80：写一个 compose override 文件
`deploy/docker-compose.ports.yml`：
```yaml
services:
  caddy:
    ports:
      - "8080:80"
```
启动时叠加：`-f deploy/docker-compose.yml -f deploy/docker-compose.ports.yml`。
`NEXT_PUBLIC_SOCKET_URL` 照常填对外地址（含端口号），不受影响。
### 6.2 前面已有 TLS 反代（平台/网关已终结 HTTPS）
把 `CADDY_ADDRESS` 设为 `:80`——Caddy 对任意 Host 都应答纯 HTTP，
TLS 由外层反代处理。`NEXT_PUBLIC_SOCKET_URL` 填 https 对外地址。
### 6.3 没有 E2B key（仅开发调试用）
设 `AGENT_RUNTIME_URL` 走本机 runtime：在仓库根目录 `pnpm install --filter
@cassia/agent-runtime... && pnpm --filter @cassia/agent-runtime start`（监听 :8330）。
两个常见坑：node-pty 是原生模块，pnpm 10 默认跳过构建脚本，需要
`pnpm rebuild node-pty`（或配置 onlyBuiltDependencies）并装好 python3/make/g++；
pnpm 过滤安装后若缺根目录 devDep（如跑 e2e 脚本的 socket.io-client），在根目录
补一次 `pnpm install`。
socket-server 侧设 `AGENT_RUNTIME_URL=http://localhost:8330` + `WORKSPACE=<会话目录>`；
runtime 和 socket-server 若在两侧（如一个在容器一个在本机），`WORKSPACE` 必须是
同一条路径（用同名 bind mount 对齐），否则文件附件读写会对不上。
pi 直接用宿主机的 `~/.pi/agent/auth.json` 认证，秒级反馈。
注意：stock compose 会强制清空 `AGENT_RUNTIME_URL`（设计为生产必须走 E2B），
本机模式请按方式 C 起 socket-server，或自行写 override。
**不推荐用于生产**：会话之间不隔离，agent 算力就是你服务器的算力。
## 7. 排障决策树（按症状走，逐级深入）
### 7.1 页面 502
1. `docker compose logs web` / `systemctl status cassia-web`
2. 服务器内存是否 <2GB（next build 需要 swap，方式 B 已自动加）
3. Caddy 容器/服务是否起来了：`curl -I http://127.0.0.1` 绕开外层反代直接打 Caddy
### 7.2 前端报 socket 连不上
1. `NEXT_PUBLIC_SOCKET_URL` 是否等于对外地址——**它构建时 baked 进前端，改了必须重建 web 镜像**
2. 反代是否放行了 `/socket.io/*` 的 WebSocket 升级（Caddy 自带；nginx 需要
   `deploy/nginx-00-websocket-map.conf` 那两段 map 配置）
3. `curl "https://地址/socket.io/?EIO=4&transport=polling"` 应返回 `{"sid":...}`
### 7.3 会话创建了、沙箱也起来了，但 agent 零输出（无声死掉）
**这是最容易踩也最难查的故障，按顺序排查：**
1. **看 socket-server 启动日志的前几行**，它一眼定模式、定 key：
   ```
   socket-server on :4000  model=<MODEL>
   runtime: e2b (template=cassia-lite)     ← 应是 e2b；显示 local 说明 AGENT_RUNTIME_URL 泄漏
   ⚠️ 没有任何 provider key ...             ← 出现这行 = key 没进 socket-server 进程环境
   ```
2. **确认你的 provider key 在转发白名单里**。key 由 socket-server 的
   `pickApiKeys()`（socket-server/src/index.ts）挑出来、随 WebSocket attach 下发给沙箱。
   内置：`DEEPSEEK_API_KEY` `ANTHROPIC_API_KEY` `OPENAI_API_KEY` `MOONSHOT_API_KEY`
   `OPENROUTER_API_KEY` `ZAI_API_KEY` `PI_API_KEY` `ANT_LING_API_KEY`。
   用别的 provider → 在该列表加一行 `'<YOUR>_API_KEY'`，重建 socket 镜像。
3. **确认 PI_MODEL 是 `provider/model` 前缀格式**（第 0 节硬规则）。裸 ID → pi 猜
   provider 失败 → 回退 opencode → 「No API key found for opencode」→ 零输出。
4. **进沙箱手动复现**（把 `<sandboxId>` 换成日志里的）：
   ```bash
   e2b sandbox exec <sandboxId> -- bash -lc \
     'ANT_LING_API_KEY=... pi -p "只回复OK" --model ant-ling/Ling-3.1-flash --no-extensions'
   ```
   - 手动能跑、走 runtime 不能跑 → 看上一节的 1/2/3。
   - 手动也报 key/provider 错 → key 或模型名本身有问题，回到第 0 节和用户核对。
5. **看沙箱内 runtime 日志**（start.sh tee 到沙箱内，控制面看不到）：
   ```bash
   e2b sandbox exec <sandboxId> -- tail -50 /home/user/agent-runtime.log
   ```
   `[pi <session>] rpc ready` 之后无任何事件 = LLM 调用没成功；有 stderr 行 = pi 的报错原文。
6. **沙箱镜像的模型目录可能不含最新模型**（pi-ai 的 providers/data 是按版本发布的）。
   前缀写法（`ant-ling/Ling-3.1-flash`）绕过目录查找，自定义模型 ID 直接透传，
   所以优先用前缀格式而不是裸 ID 赌它在目录里。
### 7.4 画面面板黑屏（桌面模板）
- sandboxUpdate 事件里有没有 `vnc`/`webRTCUrl`？没有 → 确认 `E2B_TEMPLATE=cassia`
  （桌面版），lite 模板没有画面通道。
- 画面永远**直连沙箱**（`wss://<port>-<sandboxId>.e2b.app`），与用户网络对 E2B 的连通性
  有关，与你的服务器无关。
### 7.5 其他速查
| 现象 | 第一检查点 |
|---|---|
| 任务创建了 agent 没反应 | socket-server 日志 `runtime:` 行——应为 `e2b (template=...)`；`.env` 里误设 `AGENT_RUNTIME_URL` 会走成本机模式（见 6.3） |
| 想完全停用省钱 | 直接停服务器/容器即可；E2B 沙箱空闲自动暂停不计费，下次活跃原地唤醒 |
## 8. 明确不做
不提供 Helm/k8s 编排（单机 all-in-one 是设计目标）；不在镜像里烤任何
密钥；不默认开启登录门和支付（配了才启用）；不支持让 agent 自己改
`NEXT_PUBLIC_SOCKET_URL` 后热生效（构建期常量，必须重建）。
