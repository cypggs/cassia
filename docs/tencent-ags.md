# Cassia 桌面沙箱迁移到腾讯云 Agent Sandbox

Web、Socket.IO、数据库和模型账号保持原部署。每个会话用腾讯云广州区的一台沙箱，内含 pi、PTY、Chromium 和 VNC。其他地域需同步更换工具和域名。原生 E2B 与本地开发仍按[原部署指南](deploy.md)运行。

## 1. 发布桌面镜像

[快速入门](https://cloud.tencent.com/document/product/1814/123816)要求工具名与 SDK 的模板名匹配。原生 E2B 的同名模板不会复制到腾讯云。通用代码解释器缺少 Cassia 的运行时。

在已登录目标镜像仓库的构建机上，使用 Node 22.19+、pnpm 10 和 Docker BuildKit。在仓库根目录执行以下命令，替换仓库命名空间。镜像无需任何业务密钥。

```bash
pnpm install --frozen-lockfile
IMAGE="ccr.ccs.tencentyun.com/YOUR_NAMESPACE/cassia:$(git rev-parse --short HEAD)"
./sandbox-ags/build.sh "$IMAGE"
./sandbox-ags/test.sh "$IMAGE"
docker push "$IMAGE"
```

测试只在回环地址临时开放端口，验证 envd 文件读写、Chromium 调试端口、PTY 及 VNC 握手。镜像复用桌面 Dockerfile 和[腾讯云版 envd](https://cloud.tencent.com/document/product/1814/137275)。envd 以 root 运行，桌面和上传文件使用 user。后续 runtime 升级时发布新标签并更新工具镜像，旧部署 webhook 的 rebuild 参数不负责构建 AGS 镜像。

## 2. 注册自定义工具

在[控制台创建工具](https://cloud.tencent.com/document/product/1814/123820)，或使用已有 CAM 授权的 [agr CLI](https://cloud.tencent.com/document/product/1814/132205)。镜像推送需要仓库写权限，工具执行角色需要镜像拉取权限。运行时的 E2B 兼容 API Key 用于启动实例。无需把 CAM 密钥放到 Cassia 服务器。

以 `sandbox-ags/tool.example.json` 为准。个人版仓库替换 Image 和 RoleArn，企业版同时按控制台要求修改仓库类型等参数。将改好的配置保存在工作树外，执行以下命令并确认状态为 ACTIVE。

```bash
tccli ags CreateSandboxTool --region ap-guangzhou --cli-input-json file://../tool.json
tccli ags DescribeSandboxToolList --region ap-guangzhou
```

广州区实测健康检查 ReadyTimeoutMs 上限为 30000。个人版私有镜像注册时必须提供 RoleArn。专用角色由 `ags.cloud.tencent.com` 扮演，注册时需要 `tcr:DescribeImagePersonal` 和 `tcr:DescribeApplicationTokenPersonal`。后者为操作级权限，工具就绪后可收回，再用精简权限验证新建、暂停和恢复。下次更新镜像时重新核对权限。

- 采用 linux/amd64，建议先用 2 核、4 GiB 内存、10 GiB 磁盘。
- 启动命令为 `/opt/cassia-desktop/start-ags.sh`。TCP 49983 供 envd 使用，HTTP 探针为该端口的 `/health`。TCP 8330 和 5901 分别用于 runtime 和画面。无需对外开放 Chromium 的 9222 或原始 VNC 的 5900。
- PUBLIC 网络用于出站调用模型。入站使用 TOKEN 鉴权。保持默认的[实例令牌保护](https://cloud.tencent.com/document/product/1814/132406)，禁止匿名访问业务端口。控制面用 X-Access-Token 访问实例。浏览器只拿到本次运行的临时画面地址，重启、休眠或删除后失效。AGS 模式会增加服务器带宽和延迟，反代需支持 `/sessions/*` 的 WebSocket 升级，避免记录完整画面路径。
- 控制面空闲时显式调用[暂停接口](https://cloud.tencent.com/document/product/1814/132323)，恢复后刷新令牌。请核对暂停配额。暂停失败或控制面长期离线时，实例到期会被回收，重要文件应另存。

## 3. 先验收再切换

在独立的、权限为 600 的 `.env.ags` 中设置下面三项。密钥通过受控渠道写入。不要设置 `AGENT_RUNTIME_URL`、`E2B_DEBUG`、`E2B_API_URL` 或 `E2B_SANDBOX_URL`。在没有其他 E2B 环境变量的 shell 里执行测试。使用控制台的 E2B 兼容格式。若云 API 返回 `ark_` 加 40 位十六进制串，当前 JS SDK 需要将前缀改为 `e2b_`，后面的值不变。

```dotenv
E2B_DOMAIN=ap-guangzhou.tencentags.com
E2B_TEMPLATE=cassia
E2B_API_KEY=<腾讯云 Agent Sandbox API Key>
```

```bash
pnpm -F @cassia/socket-server exec tsx --test test/ags.test.ts
pnpm -F @cassia/socket-server exec tsx --env-file=../.env.ags test/ags-smoke.ts
```

第二条命令会创建计费实例，验证文件、终端、画面和暂停恢复，并在退出时尝试销毁。无需模型密钥。若遇到 `ResourceNotFound.SandboxTool`，核对账号、地域、工具名及状态。401/403 时检查实例鉴权和 API Key。任何一项失败都应保留原生产配置。

通过后，在发布前备份配置与数据库，记录当前代码版本。**历史聊天仍在原库，旧 E2B 沙箱内的文件、进程和快照不会跨云迁移**。需要的文件应在旧服务可用时另行导出。切换后的首次使用会创建新环境。

1. 发布本版本。systemd 部署将三项值一起更新到 `.env.production` 并保持权限 600，Compose 更新 `.env`。保留模型密钥和其他业务设置，核对模型配置（例如 DeepSeek `PI_MODEL=deepseek/deepseek-flash`、`PI_PROVIDER=deepseek`，或 Anthropic 兼容网关 `ANTHROPIC_BASE_URL`、`ANTHROPIC_API_KEY`、`PI_MODEL=anthropic/k3.2-flash`、`PI_PROVIDER=anthropic`）及外部 HTTPS 地址 `NEXT_PUBLIC_SOCKET_URL`。清空本地 runtime 覆盖。
2. 重启 `cassia-socket` 或重建 socket 容器。按[部署指南](deploy.md)检查首页、Socket.IO、真实对话的终端增量输出，并手工检查桌面及附件。
3. 回滚时恢复原代码、域名配置、模板和匹配的 API Key，重启控制面。旧 E2B 账户须有可用额度。对已经切换过的会话，如需原实例映射可查备份，避免用旧数据库覆盖新增对话。核对两端遗留实例和费用。
