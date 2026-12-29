# Cassia

开源的通用智能体平台 —— 给 Agent 一台真实的电脑，并把整个过程实时呈现出来。

Cassia 的底座是**一个沙箱运行时 + 一套控制面**，不绑定单一云厂商：

- **沙箱（二选一，可随时切换）**：
  - **本地沙箱（更快，单用户自托管推荐）**：同机 rootless Podman 常驻桌面容器，控制面通过 `127.0.0.1` 直连终端、文件与画面，没有云端冷启动和按小时沙箱费。
  - **远程沙箱（E2B API 格式兼容）**：同一套官方 `e2b` SDK 接口同时支持**原生 E2B**（e2b.dev）与**腾讯云 Agent Sandbox（AGS，E2B 兼容协议）**，支持多用户隔离与快照休眠。
- **Agent 循环**：[pi](https://github.com/earendil-works/pi)（RPC 模式驱动，模型网关可换）。
- **画面**：noVNC（桌面模板带 Chromium + Xvfb + VNC，Agent 操作浏览器时用户可实时观看并接管）。

```
┌────────────────────┬───────────────────────────────┬────────────────────────────────────┐
│ 主聊天 + 旁聊列表    │ 对话 · 工具 · 计划 · 插话/停止   │ 画面 │ 终端 │ Console │ 文件 │ 更多 ▾ │
│ 搜索 / 归档 / Spaces │ 审批卡 · 流式工具输出 · 日志      │ （右栏可整栏收起，左右栏状态独立记忆） │
└────────────────────┴───────────────────────────────┴────────────────────────────────────┘
```

## 功能一览（当前 main）

- **一用户一共享沙箱（默认开启 `SHARED_SANDBOX=1`）**：同一用户的所有会话共享 home 文件系统、浏览器登录态和已装工具链；每个会话独立的 pi 进程、对话上下文和 Console PTY。按用户引用计数保活，全部空闲后自动休眠（云端 pause 快照，不计运行费），来消息原地唤醒。
- **主聊天 + 旁聊（`MAIN_SIDE_CHAT=1`）**：每用户一个不可删除的长期主聊天，加上可新建/改名/归档/删除/搜索的专题旁聊；旁聊不污染主线上下文，结论可一键「发回主聊天」。支持跨聊全文搜索、自动标题。
- **插话式控制面 + 审批卡 + 保险箱**：任务执行中随时补充/改方向（steer）或停止；危险动作走确定性审批门（绑定动作规格、超时拒绝、全程审计）与熔断；凭据保险箱（AES-256-GCM 加密存控制面，agent 只拿引用注入文件，上下文里搜不到明文）；上传大小与磁盘配额服务端硬限制；pi stderr / runtime 日志回传面板；按用户成本看板；浏览器撞登录页自动提示接管。
- **三层宪法与 Prompt 组装流水线（`PROMPT_PIPELINE=1`）**：L0 平台宪法（`prompts/constitution.md`，版本化）→ L1 实例五文件（`SOUL.md` / `IDENTITY.md` / `USER.md` / `AGENTS.md` / `MEMORY.md`，UI 可编辑）→ 技能目录 → L2 会话上下文。稳定前缀利于 KV cache、哈希缓存、分层 token 预算；内置「生效 Prompt 查看器」（全文脱敏、各层哈希、编辑 diff、版本回滚、冲突标注）与 golden 回归评测。
- **Spaces + 定时任务 / Hook**：Agent 生成可交互 HTML 空间（看板、小工具），空间动作派 Agent 执行并写回数据；cron 定时任务与轻量条件轮询 Hook，结果主动汇报回主聊天（带「今昔对比」去噪）。
- **存量沙箱升级路径**：旧镜像沙箱在 Prompt 查看器中显示「可升级」，一键新建当前镜像沙箱并复制用户可见文件（含 L1 五文件），旧沙箱保留可回滚，聊天记录不动。
- **默认开放即用**：不配 InsForge 就是开放模式（无登录门）；不配 waffo 就是支付/积分关闭，其余功能全部可用。需要多用户登录/计费时再按 [docs/04-insforge-backend.md](docs/04-insforge-backend.md) 接入。

## 快速开始：极简一键部署（推荐）

在 **Ubuntu 24.04+ / Debian 12+（x86_64，systemd + cgroup v2）** 上一条命令装好全部服务并自检通过。
本地沙箱建议 **4C8G / 40GB+ 磁盘**（最低 2C4G，2GB 小内存机器脚本会自动加 swap 兜底前端构建）。

一键脚本 [`deploy/install.sh`](deploy/install.sh) 会自动完成：安装 Node 22.19+ / pnpm 10 / Podman / nftables / Caddy（可选跳过）→ 拉代码与依赖 → 写入权限 `600` 的 `.env.production` → 构建并导入本地桌面镜像到 `cassia-sbx` 独立账号的 rootless Podman（已安装过则秒级复用，`REBUILD_IMAGE=1` 可强制重建）→ 配置仅监听回环的沙箱 systemd 服务与 nftables 隔离规则 → 构建前端并注册 `cassia-socket` / `cassia-web` systemd 服务 → 配置 Caddy 反代 → 逐项健康检查（失败自动回滚沙箱模式配置）。

### 方式 A：本地沙箱模式（更快，推荐）

**1）交互式一键（最省心）** —— 直接粘贴到服务器终端，按提示回车/输入模型 Key（Key 输入不回显）：

```bash
curl -fsSL https://raw.githubusercontent.com/cypggs/cassia/main/deploy/install.sh | sudo bash
```

**2）非交互式一键** —— 把地址和 Key 换成你的，整条命令执行完即可打开浏览器使用：

以 Kimi Anthropic 兼容网关（`anthropic/k3.2-flash`）为例：

```bash
curl -fsSL https://raw.githubusercontent.com/cypggs/cassia/main/deploy/install.sh \
  | sudo env SANDBOX_PROVIDER=local PUBLIC_URL=http://YOUR_SERVER_IP \
      ANTHROPIC_BASE_URL=https://agent-gw.kimi.com/coding ANTHROPIC_API_KEY=sk-你的密钥 \
      PI_MODEL=anthropic/k3.2-flash bash
```

以 DeepSeek 为例（默认模型，无需 `ANTHROPIC_BASE_URL`）：

```bash
curl -fsSL https://raw.githubusercontent.com/cypggs/cassia/main/deploy/install.sh \
  | sudo env SANDBOX_PROVIDER=local PUBLIC_URL=http://YOUR_SERVER_IP \
      DEEPSEEK_API_KEY=sk-你的密钥 PI_MODEL=deepseek/deepseek-flash bash
```

**常见网络形态参数**（可叠加到上面任意一条）：

| 场景 | 追加的环境变量 | 说明 |
|---|---|---|
| 自有域名，Caddy 自动签 HTTPS | `DOMAIN=cassia.example.com` | 自动设 `CADDY_ADDRESS=cassia.example.com`、`PUBLIC_URL=https://cassia.example.com`（域名 A 记录先指向服务器） |
| 纯 IP 非 80 端口 / 前置已终结 TLS 的平台网关（如 instabox、隧道） | `PUBLIC_URL=https://对外完整地址 HTTP_PORT=8080` | Caddy 在 `:8080` 听纯 HTTP，浏览器与画面 WS 地址都用 `PUBLIC_URL` |
| 服务器已有反代，不想装 Caddy | `SKIP_CADDY=1 WEB_PORT=3100` | 只起 systemd 的 web/socket/sandbox；外部反代需按下方「路由约定」转发到 `WEB_PORT` 与 `SOCKET_PORT` |
| 沙箱镜像与容器 home 放到数据盘 | `SBX_HOME=/data/cassia-sbx` | `cassia-sbx` 用户 home、容器镜像与 `cassia-home` 卷都落在此目录 |

**反代路由约定**（自带 Caddy 已配好，手动接 nginx/Caddy 时照此转发）：
`/socket.io/*`、`/sessions/*`（含画面 WebSocket `/sessions/:id/screen/...`）、`/spaces` 与 `/spaces/*`、`/schedules` 与 `/schedules/*`、`/deploy`、`/switch-template` → `127.0.0.1:$SOCKET_PORT`（默认 4000，**必须支持 WebSocket Upgrade**）；其余 → `127.0.0.1:$WEB_PORT`（默认 3000）。`NEXT_PUBLIC_SOCKET_URL` 必须与对外 `PUBLIC_URL` 一致（前端构建期 bake，同时用于拼接画面代理地址；改了要重跑 `pnpm build` 或重跑一键脚本）。

**部署后自检**：

```bash
curl -fsS http://127.0.0.1:4000/healthz          # ① 返回 JSON 含 "sandboxProvider":"local"
curl -I http://127.0.0.1/                        # ② Caddy 入口 200（SKIP_CADDY=1 时查 WEB_PORT）
# 在仓库目录下，无需消耗模型额度，校验主聊/旁聊、PTY、VNC 代理与无效票据拒绝：
SOCKET_URL=http://127.0.0.1 node scripts/e2e-local-sandbox.mjs
# 可选：真实模型流式对话冒烟（消耗一次 LLM 调用）：
SOCKET_URL=http://127.0.0.1 node scripts/e2e.mjs
```

### 方式 B：云端沙箱模式（E2B API 兼容：腾讯云 AGS 或原生 E2B）

把 `SANDBOX_PROVIDER=cloud` 和云端沙箱三要素（`E2B_API_KEY`、`E2B_DOMAIN`、`E2B_TEMPLATE`）传给同一个一键脚本即可，模型配置同方式 A。**前提是对应云端模板/工具已经构建并注册好**（见下一节「沙箱模式与 E2B API 兼容」）：

```bash
# 腾讯云广州 Agent Sandbox（AGS，E2B 兼容协议）
curl -fsSL https://raw.githubusercontent.com/cypggs/cassia/main/deploy/install.sh \
  | sudo env SANDBOX_PROVIDER=cloud \
      E2B_DOMAIN=ap-guangzhou.tencentags.com E2B_API_KEY=e2b_你的AGS密钥 E2B_TEMPLATE=cassia \
      DOMAIN=cassia.example.com \
      ANTHROPIC_BASE_URL=https://agent-gw.kimi.com/coding ANTHROPIC_API_KEY=sk-你的密钥 \
      PI_MODEL=anthropic/k3.2-flash bash
```

原生 E2B 则去掉 `E2B_DOMAIN`（或设 `E2B_DOMAIN=e2b.app`）、`E2B_TEMPLATE=cassia`（桌面）或 `cassia-lite`（纯终端），`E2B_API_KEY` 用 `e2b.dev` 的 key。cloud 模式不要求 Podman，服务器 2C2G 即可跑控制面，算力在云端沙箱里。

**本地 ↔ 云端一键切换**（宿主机 systemd 安装模式通用）：

```bash
cd /path/to/cassia     # 默认 ~/cassia（或安装时的 INSTALL_DIR）
# 切到本地（需已完成本地沙箱安装；脚本先检查 127.0.0.1 两个健康端口再重启控制面）
sudo bash deploy/local-sandbox/select.sh local
# 切回云端（先在 .env.production 里配好 E2B_API_KEY / E2B_DOMAIN / E2B_TEMPLATE）
sudo bash deploy/local-sandbox/select.sh cloud
```

切换脚本会写入 systemd drop-in、重启 `cassia-socket` 并探测 `/healthz` 的 `sandboxProvider` 是否达到目标模式，失败自动恢复旧配置；页面只会短暂重连。数据库里云端默认用户键为 `default`、本地为 `local:default`，**聊天记录、Spaces、定时任务共用同一数据库保留**；但两边的**磁盘文件、附件、记忆文件、浏览器登录态互不复制**。切到云端时本地容器停止但 `cassia-home` 卷保留；切到本地不会自动删除或暂停你的云端沙箱（可在云端控制台确认旧实例已暂停以免继续计费）。日常更新代码：重跑一键脚本（`local` 模式默认复用已装镜像）或在安装目录 `git pull && pnpm install --frozen-lockfile && pnpm build` 后 `systemctl restart cassia-socket cassia-web`。

### 方式 C：Docker Compose（云端沙箱专用）

Compose 只面向云端沙箱（容器内 `127.0.0.1` 不是宿主机，跑 local 模式请用上面的一键脚本走宿主机 systemd）。唯一依赖 Docker Compose ≥ 2.23：

```bash
git clone https://github.com/cypggs/cassia.git && cd cassia
cp .env.example .env && chmod 600 .env
# 编辑 .env，最少填：E2B_API_KEY、PI_MODEL（必须 provider/model 前缀）、PI_PROVIDER、对应的 *_API_KEY、E2B_TEMPLATE
CADDY_ADDRESS=your-domain.com NEXT_PUBLIC_SOCKET_URL=https://your-domain.com \
  docker compose --env-file .env -f deploy/docker-compose.yml up -d --build
```

裸机手动安装、EC2 user-data 自举、从其他机器预构建发布见 **[docs/deploy.md](docs/deploy.md)**。本地沙箱的手动分步安装、隔离细节与实测原始数据见 **[docs/21-local-sandbox.md](docs/21-local-sandbox.md)**。

> **安全提醒**：本地模式（或未配 InsForge 的开放模式）下，任何能访问站点 URL 的人都共享同一个终端、文件和模型额度。公网开放时请用安全组/白名单、VPN 或反代 Basic Auth 限制可信访问，并确保公网只暴露 80/443（不要直接暴露 3000、4000 与沙箱回环端口）。

## 沙箱模式与 E2B API 兼容

### 三种运行位置（`sandboxProvider()` 判定规则）

| `SANDBOX_PROVIDER` | `AGENT_RUNTIME_URL` | 实际模式 | 说明 |
|---|---|---|---|
| `local` | 必须未设 | **本地沙箱**（同机 rootless Podman） | 要求 `SHARED_SANDBOX=1` 且不设 `INSFORGE_URL`（单用户共享容器，多用户共用会被拒绝启动） |
| `cloud` | 必须未设 | **云端沙箱**（E2B API 兼容） | 原生 E2B 或腾讯云 AGS；支持多用户（配 InsForge）、一 session 一沙箱回退、快照 pause/resume |
| 未设 | 已设 | `dev`（直连宿主/开发 runtime） | 仅开发用：无沙箱隔离、直接读写 `WORKSPACE`；local 沙箱不要用它冒充 |
| 未设 | 未设 | `cloud`（兼容旧配置） | 旧 `.env` 未写 `SANDBOX_PROVIDER` 且配了 E2B 时行为不变 |

配置拼写错误、local 模式混入 `AGENT_RUNTIME_URL` 或多用户变量时控制面**直接报错拒绝启动**，不会悄悄回退到云端去新建计费实例。本地沙箱故障也不会触发云端兜底购买。

### 本地沙箱（`SANDBOX_PROVIDER=local`，速度更快）

- **怎么连**：沙箱由独立账号 `cassia-sbx` 的 rootless Podman 运行（镜像 tag `localhost/cassia-local:installed`，常驻桌面容器 `cassia-desktop`），只向宿主机回环发布三个端口：
  - `127.0.0.1:18330` → agent-runtime（WebSocket `/ws` + `/healthz`）
  - `127.0.0.1:49983` → envd（E2B 文件/命令协议；控制面用官方 `e2b` SDK 的 `Sandbox.connect(..., { debug: true, sandboxUrl })` 直连，**不走 E2B 云 API、不需要 E2B key**）
  - `127.0.0.1:15901` → websockify/VNC
- **画面安全代理**：浏览器拿不到裸 `127.0.0.1` 端口。控制面把本地画面包装成带一次性随机 UUID 路径的同站地址 `/sessions/<scope>/screen/<uuid>`（`wss://你的域名/sessions/...`），由控制面做服务端 WS 中继；实例级鉴权只留在服务端。
- **加固与限额**：容器以非特权 `user` 跑桌面和 pi，`--read-only`、`--cap-drop=all`（仅留 `chown/setuid/setgid/dac_override` 给管理进程）、`no-new-privileges`，限额 2 核 / 3 GiB / 512 进程；不挂载宿主机代码目录、密钥目录或容器 socket。独立 nftables 表 `inet cassia_sandbox` 只允许 root 和控制面用户连三个回环端口，并阻断沙箱进程向宿主机、内网与云元数据网段（`169.254.0.0/16` 等）主动发起连接。控制面用 Ed25519 签名一次性挑战，容器只接收验签公钥。
- **数据持久化**：home 放在命名卷 `cassia-home` 里，容器重启、控制面重启、代码升级都不丢。切换 provider 或升级镜像前先备份该卷。

**为什么更快（广州同机实测，2026-12-27）**：控制面与沙箱同机走回环，省去了跨机房网络与云端 API 调度。同一广州观测点、同一 Kimi 网关 `anthropic/k3.2-flash`、同一桌面镜像，各测 8 次取中位数（完整样本与口径见 [docs/21-local-sandbox.md](docs/21-local-sandbox.md)）：

| 指标 | 腾讯云 AGS（广州） | 同机本地沙箱 | 变化 |
|---|---:|---:|---:|
| 建连至沙箱就绪 | 110.75 ms | 60.75 ms | **-45%** |
| 终端启动请求确认 | 610.45 ms | 65.9 ms | **-89%**（本地模式连接就绪即发送，省掉固定轮询等待） |
| 终端命令往返 | 11.2 ms | 5.65 ms | **-50%** |
| 发消息到首条助手文本 | 2.39 s | 2.82 s | 小样本内受模型网关波动主导（本地 61 ms 就绪，模型首 token 另受网关 RTT 影响） |

### 远程沙箱：兼容 E2B API 格式

控制面云端路径统一使用官方 **`e2b` JS SDK（`^2.36.0`）** 调 `Sandbox.create` / `Sandbox.connect`，envd 文件/命令、PTY、暂停恢复与实例管理都走 **E2B API 协议**。因此只要是 E2B API 兼容的沙箱服务，填对域名、Key 和模板名就能接入：

#### 1. 腾讯云 Agent Sandbox（AGS，`*.tencentags.com`，推荐国内/低延迟云沙箱）

腾讯云 AGS 原生提供 E2B 兼容端点，Cassia 已在其上完成生产与测试部署：

- **三个环境变量**：
  ```dotenv
  E2B_DOMAIN=ap-guangzhou.tencentags.com
  E2B_API_KEY=e2b_...        # 控制台「E2B 兼容」API Key
  E2B_TEMPLATE=cassia        # 你在 AGS 注册的自定义桌面工具名（必须与工具名一致）
  ```
  - **Key 前缀坑**：使用控制台给出的 **E2B 兼容格式** Key。若云 API 返回的是 `ark_` + 40 位十六进制串，当前 JS SDK 要求前缀为 `e2b_`（把前缀改为 `e2b_`、后面串不变即可）。`E2B_API_KEY` 只需给控制面，**不需要** CAM 密钥放在 Cassia 服务器上。
  - **不要设置** `E2B_API_URL` / `E2B_SANDBOX_URL` / `E2B_DEBUG`（见 [docs/tencent-ags.md](docs/tencent-ags.md)），也不要留 `AGENT_RUNTIME_URL`。
- **与原生 E2B 的关键差异（代码里已自动处理）**：
  - AGS 工具必须包含 Cassia 运行时 + 腾讯云版 `envd`（49983）+ `start-ags.sh` 自启入口。原生 E2B 的同名模板**不会**同步到腾讯云，必须用仓库的 `./sandbox-ags/build.sh` 单独构建镜像并用 `tccli ags CreateSandboxTool` 注册自定义工具（完整命令、RoleArn 权限、健康检查 30s 上限与验收 smoke 见 **[docs/tencent-ags.md](docs/tencent-ags.md)**）。
  - **实例鉴权与画面**：AGS 默认开启 TOKEN 保护。控制面用 `X-Access-Token` 访问实例（只留在服务端，不进事件、不进 URL）；浏览器画面统一走上面的控制面 `AgsScreen` 代理，反代必须为 `/sessions/*` 开启 WebSocket 升级。
  - **生命周期**：AGS 不走 E2B 的 `lifecycle.onTimeout` 参数，而是由控制面在空闲/寿命封顶时显式调用 `pause` 接口，唤醒时重连接回并刷新凭证。注意 AGS 账号的暂停配额与实例到期回收规则，重要文件另存。
  - 其他地域把 `E2B_DOMAIN` 换成对应地域域名，并保证该地域也注册同名工具。`SANDBOX_IMAGE_TAG` 用于标记当前镜像版本，配合 Stage 7 的「旧沙箱一键升级」给存量沙箱换绑新镜像而不丢文件。

#### 2. 原生 E2B（`https://e2b.dev`）

```dotenv
E2B_API_KEY=e2b_...          # https://e2b.dev 申请
E2B_TEMPLATE=cassia          # 桌面版（终端+画面）；纯终端省资源用 cassia-lite
# E2B_DOMAIN 留空或 e2b.app（默认）
```

先构建并发布你自己的 E2B 模板（在能跑 Docker 的机器上，仓库根目录）：

```bash
npm i -g @e2b/cli
export E2B_API_KEY=e2b_...
./sandbox-desktop/build.sh   # 生成模板 cassia：终端 + Chromium + VNC（冷启动 ~15s）
./sandbox-lite/build.sh      # 生成模板 cassia-lite：只有终端（冷启动 ~3s，2vCPU/2GB）
```

- 官方 `base` 模板**不能用**（Node 20.9 低于 pi 要求的 22.19）。
- 原生 E2B 画面**浏览器直连**沙箱（`wss://5901-<sandboxId>.e2b.app/websockify`），控制面只搬 KB 级事件；模板名在 `SCREEN_TEMPLATES`（`cassia` / `agentbox`）内才带画面，纯终端模板用 `cassia-lite`。
- 原生 E2B 超时动作为 `pause` 快照保留，快照有平台保留期，过期被清后下次自动新建空沙箱（会话历史仍在 SQLite）。

## Cassia Insights

侧栏点击 **Insights → 开启采集**，查看新任务的模型请求、工具耗时、上下文、用量及异常。按轮回放，定位原对话，标记结果与 A/B 分组。也可以让 Cassia 调用只读工具 `cassia_insights` 分析最近的任务。默认不采集。开放模式共享记录。详见[指标口径、隐私、部署及验收](docs/23-insights.md)。

## 模型配置（所有模式通用）

沙箱内 pi 启动时**只传 `--model` 不传 `--provider`**，因此 `PI_MODEL` 强烈建议写成 **`provider/model` 前缀格式**（裸模型 ID 在有 `PI_PROVIDER` 或 `ANTHROPIC_BASE_URL` 时控制面会自动补前缀，见 `socket-server/src/models.ts`，但显式写全最稳）：

| 模型来源 | 配置示例 |
|---|---|
| DeepSeek（默认） | `PI_MODEL=deepseek/deepseek-flash`、`PI_PROVIDER=deepseek`、`DEEPSEEK_API_KEY=sk-...` |
| Kimi 等 Anthropic 兼容网关 | `ANTHROPIC_BASE_URL=https://agent-gw.kimi.com/coding`、`ANTHROPIC_API_KEY=sk-...`、`PI_MODEL=anthropic/k3.2-flash`、`PI_PROVIDER=anthropic`（仅设 `ANTHROPIC_BASE_URL` 未设 `PI_MODEL` 时默认即 `anthropic/k3.2-flash`；控制面会写入不含密钥的 `~/.pi/agent/models.json`） |
| Anthropic 官方 | `PI_MODEL=anthropic/claude-sonnet-4-5`、`PI_PROVIDER=anthropic`、`ANTHROPIC_API_KEY=sk-ant-...` |
| OpenAI / OpenRouter / Moonshot / Kimi Coding / Z.AI | 对应设 `OPENAI_API_KEY` / `OPENROUTER_API_KEY` / `MOONSHOT_API_KEY` / `KIMI_API_KEY` / `ZAI_API_KEY`，`PI_MODEL` 带对应 provider 前缀 |

模型密钥由宿主机控制面持有。systemd 安装使用 `LoadCredential`，Pi 只获得回环地址和会话标识，控制面验证当前任务、模型和目标后再添加上游凭据。升级需同步更新控制面与沙箱镜像。参见[检查与轮换](docs/21-local-sandbox.md#模型密钥检查与轮换)。`MCP_SERVERS`（JSON）可选，provision 时写入沙箱 `~/.pi/agent/mcp.json`，设计见 [docs/12-mcp-design.md](docs/12-mcp-design.md)。

## 本地开发（开发者）

本地开发直接跑宿主机 `agent-runtime`（`dev` 模式，无需任何 E2B key，改代码即生效；注意这是**非隔离**开发模式，与上面生产用的「本地沙箱 Podman 容器」不是一回事）：

```bash
pnpm install
cp .env.example .env
# .env 默认带 AGENT_RUNTIME_URL=http://localhost:8330 和 NEXT_PUBLIC_SOCKET_URL=http://localhost:4000
# 填好模型 key 与 PI_MODEL

# pnpm 不会自动加载 .env，source 后再起进程：
set -a && source .env && set +a

# 三个进程，三个终端（都要 source 过 .env）
pnpm dev:runtime   # agent-runtime :8330  ← 本机驱动 pi
pnpm dev:socket    # socket-server :4000  ← 事件流 + 会话/沙箱状态
pnpm dev:web       # Next.js       :3000
```

本机开发时 pi 也会读 `~/.pi/agent/auth.json`（如 `kimi-coding` 登录态）。打开 http://localhost:3000 即可开聊。

检查与测试：

```bash
pnpm typecheck          # 三端 TS 类型检查
pnpm test:unit          # socket-server 单元测试
pnpm test:prompt-eval   # L0/L1/L2 Prompt 组装 golden 回归评测
# 开发 runtime 模式起好服务后可跑（针对 dev 模式的隔离/持久化等套件）：
node scripts/e2e.mjs
node scripts/e2e-main-side.mjs
node scripts/e2e-steer.mjs
pnpm test:e2e           # 核心套件一键 runner（部分套件需云端沙箱，见 scripts/e2e-runner.mjs）
```

## 架构与关键设计

```
浏览器
 │
 ├─ HTTPS / WSS ──► Caddy / nginx（单域名反代，自动 HTTPS）
 │                     ├─ 其余路径 ──────────────► Next.js :3000（前端，构建时 bake NEXT_PUBLIC_SOCKET_URL）
 │                     └─ /socket.io/* /sessions/* /spaces* /schedules* …
 │                                                ▼
 │                                        socket-server :4000
 │                                          ├─ SQLite（默认）/ Postgres（DATABASE_URL）
 │                                          ├─ 共享沙箱生命周期 · 主/旁聊 · 审批/插话 · Prompt 组装 · 调度器
 │                                          └─ agent-runtime 连接（每 session 一个 pi RPC 进程）
 │                                                ├─ local：ws://127.0.0.1:18330/ws
 │                                                └─ cloud：wss://8330-<sandboxId>.<E2B_DOMAIN>/ws（AGS 带服务端 token 头）
 │
 └─ 画面（noVNC WebSocket）：
       ├─ local / 腾讯云 AGS：wss://<你的站点>/sessions/<scope>/screen/<uuid> ──► 控制面 AgsScreen 中继 ──► 沙箱 websockify（鉴权头不暴露给浏览器）
       └─ 原生 E2B（桌面模板）：wss://5901-<sandboxId>.e2b.app/websockify（浏览器直连，不经控制面中转流量）
```

**画面访问按平台分流，凭证绝不下发。** 原生 E2B 没有实例 token 保护时直连最快；AGS 和本地沙箱有实例/回环鉴权边界，统一由控制面 `AgsScreen` 做带随机路径的 WS 中继，既保住「控制面不直接暴露桌面端口」，又保证实例 token 不出服务端。

**一个事件两种表示。** `toolUsed` 同时带 `message`（给对话气泡）和 `detail`（给右侧面板的原始终端/工具数据）。中间栏不需要知道终端输出长什么样。

**显示与持久化正交。** `noRender` 和 `noPersistent` 是两个独立布尔量，不是一个枚举。`liveStatus`（"思考中"）要渲染但不存盘，某些内部状态要存但不渲染 —— 合成一个枚举就会在某个组合上卡住。

## 已知限制与边界

- **本地沙箱的信任边界**：单用户共享一个 rootless 容器，容器与宿主机共享内核；虽做了 nftables 出站隔离、非特权运行与端口 ACL，**不要**把它当多租户隔离方案。多用户/不可信用户请开 `cloud` + InsForge 登录。
- **画面走 VNC 不走 neko（WebRTC）**：neko 延迟更低但要自定义 X 输入驱动 + GStreamer + Pulse 整套，VNC 已覆盖画面与触控操作（noVNC touch 映射已支持），WebRTC 暂缓。
- **工具层 bash 不跨调用保持 shell 状态**：pi 的 bash 工具每次是新 shell，`cd`/`export` 不跨工具调用存活；右侧 Console 面板是独立 PTY 会话，cwd 在 PTY 内持续。详见 `docs/03-pi-rpc.md`。
- **本地与云端文件互不相通**：`select.sh` 只切运行时提供方并保留数据库聊天历史，不会自动把 `cassia-home` 卷里的文件拷到云端沙箱（反之亦然）；重要产物请及时下载或同步。
- **Next 锁在 15.x**：16.2.x + Turbopack 在本项目出现过间歇 RSC manifest 500，暂不升级大版本。
- **控制面单实例内存态**：socket-server 的活会话 bridge / 计时器在进程内存里，事件与元数据落 SQLite；多实例水平扩容前需先解决活会话归属与粘性路由。

## 文档

**部署与沙箱**
- [deploy/install.sh](deploy/install.sh) — 极简一键安装脚本（local 默认，cloud 可选；含重跑升级与自检）。
- [docs/21-local-sandbox.md](docs/21-local-sandbox.md) — 本地 Podman 沙箱：手动分步安装、隔离/nftables 细节、切换语义、实测原始数据。
- [docs/tencent-ags.md](docs/tencent-ags.md) — 腾讯云 Agent Sandbox（E2B 兼容）镜像构建、工具注册、权限、Key 格式与验收。
- [docs/deploy.md](docs/deploy.md) — 完整部署指南（Compose / EC2 user-data / 手动 / AI agent 信息收集清单与排障树）。
- [docs/20-stage8-speed-test-env.md](docs/20-stage8-speed-test-env.md) — 广州测试站 runbook（nginx、dns-01 证书、未备案 80 端口拦截说明、重建与测速探针 `scripts/perf-probe.mjs`）。

**架构与设计**
- [docs/02-architecture.md](docs/02-architecture.md) — 组件选型、pi 事件映射、三栏 UI 对应与控制面韧性。
- [docs/03-pi-rpc.md](docs/03-pi-rpc.md) — pi RPC 协议实测与 `translate.ts` 设计依据。
- [docs/14-shared-sandbox-design.md](docs/14-shared-sandbox-design.md) — Stage 1：一用户一共享沙箱、引用计数休眠与计费口径。
- [docs/15-main-side-chat-design.md](docs/15-main-side-chat-design.md) — Stage 2：主聊天 + 旁聊与跨聊搜索。
- [docs/16-stage3-control-plane-design.md](docs/16-stage3-control-plane-design.md) — Stage 3：插话控制面、审批卡/熔断与记忆文件。
- [docs/17-stage4-spaces-schedules-design.md](docs/17-stage4-spaces-schedules-design.md) — Stage 4：Spaces 空间与定时任务/条件 Hook。
- [docs/18-handoff-2026-12-27.md](docs/18-handoff-2026-12-27.md) — 五阶段硬化交接（凭据保险箱、日志回传、CI 与 E2E、成本看板等）。
- [docs/19-stage6-prompt-constitution-design.md](docs/19-stage6-prompt-constitution-design.md) — Stage 6：L0/L1/L2 宪法分层、Prompt 组装流水线与运维口径。
- [docs/04-insforge-backend.md](docs/04-insforge-backend.md) — 可选 InsForge 登录、多用户、积分与支付。
- [docs/12-mcp-design.md](docs/12-mcp-design.md) — 沙箱内 MCP server 配置设计。

## License

MIT — 见 [LICENSE](LICENSE)。
