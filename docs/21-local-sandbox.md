# 单机安装与沙箱切换

| 安装选择 | 控制面连接 | 使用范围 |
|---|---|---|
| `SANDBOX_PROVIDER=cloud` | [腾讯云 AGS](tencent-ags.md) 或 E2B | 继续使用现有模板、密钥和生命周期配置 |
| `SANDBOX_PROVIDER=local` | 本机 rootless Podman 的常驻桌面 | 单用户、`SHARED_SANDBOX=1`、无 `INSFORGE_URL` |

未设选择项时兼容原行为。仅开发时用 `AGENT_RUNTIME_URL` 连接独立 runtime。正式选择 local 或 cloud 前移除该变量。拼写错误、配置冲突和多用户共用单容器都会报错，本机服务故障不会触发云端购买或新建实例。

**访问边界**　开放模式下能访问站点的人共享同一个终端、文件和模型额度。仅供可信用户使用，建议在反代或 VPN 上限制访问，并关闭公网对 3000、4000 和沙箱端口的直接访问。单机容器与控制面共享内核。需要隔离不同用户时选 cloud。

## 一键安装（推荐）

[`deploy/install.sh`](../deploy/install.sh) 默认即 `SANDBOX_PROVIDER=local`，从一台干净的 Ubuntu 24.04+ / Debian 12+（x86_64）直接跑完系统依赖、镜像构建导入、沙箱与控制面 systemd 服务、Caddy 反代和部署自检：

```bash
# 交互式（按提示输入模型与 Key）
curl -fsSL https://raw.githubusercontent.com/cypggs/cassia/main/deploy/install.sh | sudo bash

# 或在克隆的仓库内重跑升级（已装镜像默认复用，加 REBUILD_IMAGE=1 强制重建）
sudo APP_USER="$USER" bash deploy/install.sh
```

脚本支持 `APP_USER`、`INSTALL_DIR`、`PUBLIC_URL`、`DOMAIN`、`HTTP_PORT`、`WEB_PORT`、`SOCKET_PORT`、`SKIP_CADDY`、`SBX_HOME` 等环境变量覆盖。其中 `SBX_HOME` 可指定沙箱账号 `cassia-sbx` 的 home 位置（例如 `/data/cassia-sbx`），适合系统盘较小、需要把镜像层与 `cassia-home` 卷放到数据盘的机器（如 instabox）。镜像导入的临时解包目录也在 `$SBX_HOME/.tmp`，不会挤占 `/var/tmp` 所在系统盘；但首次用 Docker 在本机构建镜像时构建缓存仍在 Docker 数据目录（通常在 `/`），系统盘建议预留 6 GB 以上空闲，或用 `docker save` 归档后通过 `SANDBOX_IMAGE_ARCHIVE` 导入。

## 手动分步安装

按 [部署指南](deploy.md) 安装宿主机 systemd 版 Cassia。下列命令在仓库根目录执行，假设服务名为 `cassia-socket`、运行用户为 `ubuntu`、端口为 4000。模型名及网关地址配在控制面的 `.env.production`。密钥由 systemd 单独交付给控制面。仅用本地时无需 E2B 密钥。

1. 选云端时配置 `E2B_API_KEY`、模板及域名，使用现有云端流程即可。
2. 选本地时准备支持 cgroup v2 和非特权用户命名空间的 Linux x86-64 主机。实测为 Ubuntu 26.04、Podman 5.7、4 核 8 GiB。安装依赖并导入镜像。若服务账号不同，在 sudo 后加 `APP_USER=实际账号`。

```bash
# 在可构建镜像的机器执行，使用仓库内的桌面、runtime 和 envd
bash sandbox-ags/build.sh localhost/cassia-ags:local
docker save localhost/cassia-ags:local -o cassia-desktop.tar

# 将可信归档传至目标机，在目标仓库根目录执行（系统盘紧张时可在前面加 SBX_HOME=/data/cassia-sbx）
sudo apt-get install -y podman uidmap slirp4netns nftables curl openssl
sudo bash deploy/local-sandbox/install.sh localhost/cassia-ags:local < cassia-desktop.tar
sudo bash deploy/local-sandbox/select.sh local
```

导入参数是 Podman 加载后的镜像名或镜像 ID。已导入并标记为 `localhost/cassia-local:installed` 时可省略参数和重定向重新安装。升级前备份 home 卷，重新导入目标镜像后执行相同命令。重启会中断运行中的任务。首次安装需要为 `cassia-sbx` 分配 subuid/subgid，脚本在新建普通账号时使用系统默认分配。

nginx 需要同时为 `/socket.io/` 和 `/sessions/` 转发 WebSocket 升级头，见 [站点配置](../deploy/nginx-cassiatest.conf) 与 [http 级 map](../deploy/nginx-00-websocket-map.conf)。检查 `nginx -t` 后再 reload。设置正确的 `NEXT_PUBLIC_SOCKET_URL`，浏览器只收到站点签发的画面 URL。

## 日常切换和验证

等所有任务结束再选一个命令。脚本写入 systemd 覆盖配置并重启控制面，页面会短暂重连。覆盖配置优先于 `.env.production`。云模式先检查云密钥配置，本地模式检查两个回环服务。若控制面健康检查未返回目标模式，脚本恢复先前的覆盖配置。网关可用性需另测。

```bash
sudo bash deploy/local-sandbox/select.sh cloud
# 或
sudo bash deploy/local-sandbox/select.sh local

curl -fsS http://127.0.0.1:4000/healthz
systemctl is-active cassia-socket cassia-sandbox
sudo journalctl -u cassia-sandbox -n 30
# 本地模式专用，使用主聊及一条临时旁聊，校验 PTY、VNC、无效票据
SOCKET_URL=https://cassiatest.cypggs.com node scripts/e2e-local-sandbox.mjs
```

- 数据库中 `default` 和 `local:default` 分别保存两边的接回记录。切回云端时会按平台状态接回旧实例。云端已回收的实例无法恢复。云端切本地前可先待其空闲暂停，或切换后在云端确认旧测试实例已暂停。切换命令不会删除云端资源。
- 聊天历史、Spaces 和定时任务仍用同一数据库。磁盘文件、附件、记忆文件、浏览器状态和进程不会跨环境复制。依赖旧文件的自动任务需要单独核对。切回云端会停止本地容器，保留 `cassia-home` 卷。只在本地运行期间，控制面休眠会断开会话，桌面保持运行。
- `cassia-sandbox.service` 使用独立账号、只读根文件系统和持久化 home，限制 2 核、3 GiB、512 个进程。宿主机代码目录、密钥目录和容器管理套接字均未挂入。home 卷没有独立硬盘限额，需监控可用空间。
- 只发布 `127.0.0.1` 的 18330（runtime）、49983（envd）、15901（VNC）。仅允许 root 和控制面账号连接。独立 nftables 表限制沙箱账号向宿主机、私网和链路本地地址发起连接。若重载防火墙清空规则，重启沙箱并核对 `sudo nft list table inet cassia_sandbox`。控制面负责模型出网。安装脚本生成 Ed25519 密钥对，私钥经 systemd 提供给控制面。容器只获得验签公钥。控制面签名绑定会话和一次性挑战。

## 模型密钥检查与轮换

- 同步升级控制面和运行时镜像，先备份数据库、桌面卷和服务配置。检查旧容器已退出。重新创建容器才能清除旧进程继承的变量。云端模板也需同步重建。直接在同一账号下运行开发版无法提供容器隔离。
- 安装脚本使用 root 专属目录 `/etc/cassia-model`（0700）及同名凭据文件（0600），例如 `ANTHROPIC_API_KEY`。仅为 `cassia-socket` 配置 `LoadCredential=ANTHROPIC_API_KEY:/etc/cassia-model/ANTHROPIC_API_KEY`。手动迁移时先配置凭据，再清除共享环境文件、旧服务配置及容器中的模型密钥和本地共享令牌。重载 systemd 并重启相关服务。
- Pi 的 `models.json` 仅配置回环中继和 `$CASSIA_RELAY_CAP`。每次拉起 Pi 时生成独立随机凭据，持久 Shell 不继承该变量。控制面只在任务窗口内代理指定模型和路径的流式请求。请求上限按轮计算。能在共享沙箱中执行代码的人依然可能消耗额度。独立的 MCP、Vault 和手工放入工作目录的凭据需另行管理。
- 从可信管理机运行下方只读检查。它核对服务环境、凭据权限和容器进程中已知变量的名称，只显示计数。要求 `flagged=0` 和 `skipped=0`。在工具运行期间检查 `pi` 和 `bash` 样本数，空闲时可能为零。此检查无法判断历史泄露，也无法检测其他文件或进程内存中的密钥。
- 如旧密钥可能暴露，在供应商后台为各环境分别创建限制权限和用量的新密钥。通过可信管理通道原子替换对应凭据文件，保持属主与权限，重启 `cassia-socket` 后验证正常流式回复及工具调用。立即撤销旧密钥并核对异常用量。已发现滥用时优先吊销。勿在聊天、脚本参数或日志中粘贴密钥。备份也按敏感数据保管，到期清理。回滚时保持旧密钥失效。

```sh
ssh ubuntu@你的服务器 bash -s < scripts/evolution/verify-model-isolation.sh
```
- **容器内硬化（P0 + P1）**：
  - `x11vnc` 仅监听 `127.0.0.1:5900`（`-localhost -listen 127.0.0.1 -no6`），仅由同容器 `websockify` 回环转发，不暴露在容器全网卡上。
  - Chromium 启动脚本去掉了 `--remote-allow-origins=*`，并自动探测 `unshare -Ur --pid --fork --net chroot / true`：配合 `cassia-sandbox.service` 的 `--cap-add=sys_chroot`（解锁 Podman OCI seccomp 的 `chroot`，桌面用户 `user` 本身仍保持 `CapEff=0`）启用 Chromium 原生 userns+chroot+seccomp renderer 沙箱；不支持的环境自动回退 `--no-sandbox --test-type`（或设 `CASSIA_CHROMIUM_NO_SANDBOX=1` 强制回退）。
  - 凭据保险箱注入文件改落容器内存盘 `/tmp/cassia-vault/<name>`（目录 700、文件 600，不进持久 `cassia-home` 卷），默认 15 分钟 TTL（`VAULT_INJECT_TTL_MS`）自动删除，并在用户删除凭据、沙箱休眠或容器重启时清空。
- **首启浏览器弹「profile in use by another computer」**（旧镜像残留 Chromium SingletonLock，等人工点 Unlock Profile and Relaunch）：已在 `sandbox-desktop/bin/chromium.sh` 启动前自动清除 SingletonLock/SingletonSocket/SingletonCookie，本地镜像 ≥ 2026-12-27 重建版与后续 AGS/E2B 镜像构建均包含。回归测试见 `sandbox-ags/test.sh` 末尾「stale-lock first boot」。

## 广州测试站实测 · 2026-12-27

控制面和观测点同在广州机，经测试站 HTTPS 入口，使用同一个 Kimi 网关和 `anthropic/k3.2-flash`。同一桌面镜像 `f4bbce3-ags`。每种模式两组、每组连续四个新会话，包含一次重启控制面后的首次接回。第一组云端为改造前基线，第二组云端为切回原实例后。两组本地均启用 WebSocket 打开即发送。未把首次试跑中仍有固定 500 ms 等待的旧实现混入。命令使用真实模型额度。

```bash
BASE_URL=https://cassiatest.cypggs.com node scripts/perf-probe.mjs --runs 4 --cleanup
```

| 毫秒，8 次中位数 | 广州 AGS | 同机 Podman |
|---|---:|---:|
| 建连起算至 sandboxUpdate | 110.75 | 60.75 |
| 建连起算至控制面确认发送终端启动请求 | 610.45 | 65.9 |
| 终端 printf 执行往返 | 11.2 | 5.65 |
| 发消息至首条非空助手文本 | 2387.8 | 2821.15 |

终端启动确认改善约 89%，包含本地模式取消固定轮询等待的收益。命令往返缩短约 50%。首字反而慢约 18%。从 agent 进入 running 到首条助手文本的中位数为云端 1691 ms、本地 1894 ms，仍需拆分 pi 和模型网关耗时。小样本有波动，不能推断单次对话一定更快或更慢。

| 指标（ms） | 第一组 | 第二组 |
|---|---|---|
| AGS 就绪 | 146.3 / 109.1 / 66.6 / 86.7 | 542.6 / 124.8 / 112.4 / 71.9 |
| 本地就绪 | 343.1 / 63.5 / 55.8 / 53.6 | 109.3 / 58 / 70 / 47.5 |
| AGS 终端确认 | 649 / 606.3 / 568.3 / 591.1 | 1100.5 / 625.1 / 614.6 / 571.8 |
| 本地终端确认 | 412.2 / 70.2 / 59.3 / 60.6 | 112.8 / 61.6 / 72.5 / 50.8 |
| AGS 往返 | 11 / 13 / 11 / 11.6 | 13.2 / 11.4 / 10.1 / 10.4 |
| 本地往返 | 14.2 / 4.6 / 5.4 / 13.1 | 5.8 / 5.5 / 7.4 / 4.7 |
| AGS 首字 | 2433.7 / 2470 / 3795.9 / 2341.9 | 2443.5 / 2240 / 1918.3 / 2113.7 |
| 本地首字 | 3151.7 / 4913.5 / 2168.8 / 2960.9 | 2439.1 / 2367.4 / 3360.6 / 2681.4 |


## 本地桌面安全边界

- 本地镜像、控制面、服务单元和 `isolate.sh` 同批更新。需要支持 slirp4netns 端口处理器、nft、nsenter 和用户命名空间。启动时先在容器网络命名空间限制对 49983、8330、5901 的主动 TCP 连接，再启动桌面。安装失败时服务不能就绪。管理流量从宿主回环经端口转发进入，由宿主防火墙限制调用账号。envd 仍负责文件管理，仍以容器 root 运行。请勿向公网发布管理端口。
- 仅此本地配置要求 Chromium 原生沙箱，保留桌面用户的 CDP 控制能力。临时凭据目录用于重登，禁止持久 home 目录回退。重登仅限默认端口 HTTPS 同源页面和表单。工具命令、文件访问与常见网络发送规则走审批。解析过长或嵌套过深时拒绝执行。
- 本机桌面是单一信任域。相同 Unix 用户能访问同一用户的工作文件和进程，审批规则无法隔离任意可执行代码。请勿向不可信用户共享桌面。出网目的地隔离、凭据代理、跨用户分离应由独立安全边界实现。文件权限不会隔离同 UID 的会话。
