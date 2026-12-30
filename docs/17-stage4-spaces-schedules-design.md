# Stage 4 架构设计：Spaces 交互空间 + 定时任务/条件型 Hook 与主动汇报（CAS-280）

> 编号顺延自 `docs/16-stage3-control-plane-design.md`。在 Stage 1（一用户一共享沙箱）、Stage 2（主聊天 + 旁聊模式）与 Stage 3（插话控制面 + 审批卡 + 记忆文件）之上，本阶段交付 Muse 体验包 B：**Spaces 交互式 HTML 空间最小闭环**与**定时任务 / 条件型 Hook / 今昔对比主动汇报**。两项能力分别由独立 Feature Flag 控制，重启控制面即可按功能关闭，保留已有数据。

---

## 一、Spaces（交互空间）最小闭环：任务生产者 + 结果邮箱

### 1.1 核心心智模型

空间不是静态 HTML 预览，而是**任务生产者（Submit Action）+ 结果邮箱（Save Result & Push Refresh）**（参考 Muse 一问多答 / 额度表模式）：

```
用户在对话让 Agent 建空间 ──► pi 调 space_create (经 RuntimeBridge Tool RPC)
                                  └─► socket-server 落库 spaces 表 (绑定 ownerUserId)
                                      └─► 实时推送 space_updated ──► 侧栏立刻出现新空间

用户在侧栏打开空间 ──► <iframe sandbox="allow-scripts allow-forms" srcDoc=...>
    │
    ├─ 点击空间内按钮调用 window.cassiaSpace.submit(action, payload, prompt)
    │     └─► postMessage (校验 source + 随机 channelToken)
    │           └─► 宿主经已鉴权 Socket.IO (space_action) / HTTP (POST /spaces/:id/actions) 发控制面
    │                 └─► 控制面校验 userId 归属 + 积分 → 落 space_runs(queued/running)
    │                       └─► 在用户共享沙箱起临时后台 pi worker (bg-space-<runId>)
    │                             └─► Agent 完成计算并调 space_save_result(spaceId, runId, patch/data, summary)
    │                                   └─► 更新 spaces.data_json + revision++，再结算 space_runs(completed)
    │                                         └─► 推送 space_updated / space_run_updated（+ 前端 4s 轮询兜底）
    │                                               └─► 宿主 postMessage 原地热推给 iframe → 空间无刷新自动更新
    └─ 若后台 Agent 未调 space_save_result 而直接输出文本，控制面自动兜底写入 lastActionResult 并完结 run
```

`window.cassiaSpace.getData()` 同步返回数据对象，`getSpace()` 和 `getRuns()` 也同步返回。初始化时调用 `render(window.cassiaSpace.getData())`，再用 `onUpdate(s => render(s.data))` 订阅更新。异步的 `submit` 返回派发回执，最终状态以 `runs` 和更新事件为准。同一控制面进程按空间串行派发，运行中的 worker 只能通过工具读取本空间或写回本次任务。队列保存在内存中，进程重启不会自动重放在途动作。空间数据与运行状态分步保存，异常中断时需核对最新版本再决定是否重试。

### 1.2 数据模型（SQLite + PostgreSQL 同步，`migrations/20261226180000_stage4-spaces-schedules.sql`）

- **`spaces`**：`id`、`user_id`（归属用户，开放模式 `NULL`）、`title`、`description`、`icon`、`html`（上限 512KB）、`data_json`（上限 512KB）、`revision`（单调递增版本）、`source_session_id`、`created_at`、`updated_at`。
- **`space_runs`**：`id`、`space_id`（外键级联删除）、`user_id`、`action`、`payload_json`、`prompt`、`status`（`queued | running | completed | failed`）、`result_json`、`summary`、`error`、`created_at`、`started_at`、`finished_at`。

### 1.3 空间安全边界（硬约束，不靠提示词自觉）

| 风险面 | 确定性防护机制 |
|---|---|
| 空间脚本窃取宿主 DOM / JWT / Cookie | `<iframe sandbox="allow-scripts allow-forms" referrerPolicy="no-referrer">`，**严格省略 `allow-same-origin`、`allow-top-navigation`、`allow-popups`**，空间运行在独立不透明源（`window.origin === 'null'`），访问 `parent.document` / `localStorage` / `document.cookie` 由浏览器同源策略物理阻断。 |
| 空间静默外发数据 / 拉取恶意远端脚本 | `buildSandboxedSpaceSrcDoc()` 剥离作者 HTML 中的 `<meta http-equiv="Content-Security-Policy">` 与 `<base>` 标签，并在 `<head>` 首部强注 CSP：`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none';`。 |
| postMessage 跨窗口伪造 | 每次渲染生成随机 `channelToken`，宿主监听 `message` 时同时校验 `ev.source === iframeRef.current?.contentWindow` 与 `ev.data.__cassiaSpace === channelToken`。 |
| 空间直接接触密钥或把密钥写进结果 | 1. 宿主绝不向 iframe 传入任何鉴权令牌或环境变量；<br>2. `space_*` Tool RPC 走控制面已有 `RuntimeBridge` 连接，沙箱内零控制面密钥；<br>3. 所有落盘的 `html`、`data_json`、`payload_json`、`result_json`、`summary` 均经 `redactSecretsDeep` / `sanitizeSpaceHtml` 确定性脱敏（含敏感字段名如 `apiKey`/`token`/`secret`/`password` 与 `sk-*`/`e2b_*`/`ark_*`/`Bearer *` 模式）。 |
| 越权访问他人空间 | 控制面永不信任客户端传入的 `userId`，统一取自服务端鉴权 `socket.data.userId` / `verifyRequest(req)`；SQLite 与 PG 所有读写删均带 `WHERE id = ? AND user_id = ?`（开放模式 `user_id IS NULL`），PG 同步开启 RLS 策略 `auth.uid() = user_id`。 |

---

## 二、定时任务 + 条件型 Hook + 主动汇报（今昔对比）

### 2.1 调度与执行分层

- **调度在控制面（`socket-server/src/stage4.ts`）**：每 10s（可配 `SCHEDULER_TICK_MS`）扫描 `scheduled_tasks` 中 `status = 'active'` 且 `next_run_at <= now` 的任务；在数据库事务中核对激活状态与本次到期时间后再推进 `next_run_at`，同一进程按 `runningTaskIds` 防重入。暂停会阻止后续自动派发并拦下在途汇报，已经执行的动作不会撤销。手动运行仍可用。
- **执行进共享沙箱**：
  - **一次性提醒**使用 `kind="cron"` 和 `scheduleExpr="remind 1m"`，到期直接发送提醒文字，不调用模型或工具。需要到时执行查询或操作时使用 `once 1m`。例如在聊天里说「一分钟后提醒我喝水」，或在定时任务面板选择「1 分钟后提醒」。计时从启用时开始，到期后由下一次扫描领取。控制面在领取时暂停任务并清空下次执行时间，保留记录。即使执行失败或领取后服务重启，也不会自动重试。若需要再次安排，可手动重新定时。此前的周期任务保留原有语义，升级时不会根据标题猜测用途。
  - **定时任务（`kind='cron'`）**：支持标准 5 段 Cron（`* * * * *`、`0 * * * *`、`*/5 * * * *`、`0 9 * * 1-5`）、别名（`@every_minute` / `@hourly` / `@daily`）及直观间隔（`every 1m` / `every 1h` / `every 30s`）；到点唤醒用户共享沙箱并起临时后台 `pi` worker（加入 `UserSandboxLive.backgroundWorkers` 引用计数，防空闲回收中断，结束后 `closeSession` 清理进程）。
  - **条件型 Hook（`kind='hook'`）**：通过 `RuntimeHandle.execCommand()` 在共享沙箱内以非特权 `user` 跑轻量 `checkScript`（应选用只读命令）（不注入模型 API Key，不启动 `pi`），计算输出规范化指纹 `SHA-256(退出码 + 规范化输出前 4000 字符，优先取 stdout，失败且 stdout 为空时取 stderr)`：
    1. 首次轮询记录初始基线（`status='baseline'`，`agentAwakened=false`，**0 token**）；
    2. 后续轮询指纹无变化仅递增 `checkCount`（`status='unchanged'`，**0 token**）；
    3. 仅当输出指纹发生变化时才递增 `wakeCount` 并唤醒后台 Agent 执行分析与汇报。
  - **脚本安全门**：保存和运行脚本前都调用 `classifyToolApproval`，拒绝需要审批的命令及可识别的明文凭据。无人值守 worker 对危险审批自动拒绝，不能通过工具再注册新任务。命令分类无法保证任意脚本只读。设置 `AGENT_RUNTIME_URL` 的本机模式不会在控制面宿主执行检查或复核脚本。沙箱轮询仍会消耗沙箱运行时间。

### 2.2 汇报回 Main 与「今昔对比（Now-vs-Then）」防打扰闸门

所有定时任务与条件 Hook 的有效结果经 `postReportToMain()` 写入用户唯一的 `main` 会话（携带 `origin: { kind: 'scheduled' | 'proactive', sourceTitle, sourceTaskId }`，并被 `collectUnseenMainHandoffs` 自动纳入用户下一轮主聊上下文）。发出前必须通过四道「今昔对比」检查，任一不成立即静默取消（记为 `status='suppressed'`，`nowThenVerdict='obsolete_suppressed'`）：

1. **任务状态复核**：非手动运行且任务在执行期间已被用户暂停或删除 → 取消汇报；
2. **Agent 显式免打扰标记**：模型核实后在回复开头输出 `[NO_REPORT]` 或空输出 → 取消汇报；
3. **确定性沙箱现状重验（今 vs 昔）**：分别执行显式复核和 Hook 采样：
   - 显式 `verifyScript` 退出码非零 → 条件已不成立，取消汇报。复核输出绝不替换监控基线；
   - 条件型 Hook 的当前输出指纹已回退至触发前基线（`nowHash === beforeHash`）→ 理由已消失，取消汇报并同步刷新基线。若已变成第三个值，跳过旧汇报并保留触发时的指纹，让下轮轮询处理新值；
4. **主聊天近况复核**：若后台任务执行期间用户在 `main` 发了新消息，轻量辅助模型复核用户是否已处理该事项；若已解决则静默取消。

---

## 三、数据表与接口总览

- **PostgreSQL 迁移**：`migrations/20261226180000_stage4-spaces-schedules.sql`（含 `spaces`、`space_runs`、`scheduled_tasks`、`scheduled_task_runs` 及其索引与 RLS 策略）；SQLite 在 `store-sqlite.ts` 启动时自动幂等建表。
- **Socket.IO 事件**：
  - Spaces：`space_list` / `space_get` / `space_create` / `space_update` / `space_patch_data` / `space_delete` / `space_action` / `space_runs`；实时推送 `space_updated` / `space_deleted` / `space_run_updated`。
  - Schedules：`schedule_list` / `schedule_create` / `schedule_update` / `schedule_delete` / `schedule_run_now` / `schedule_runs`；实时推送 `schedule_updated` / `schedule_deleted` / `schedule_run_updated`。
- **鉴权 HTTP API**（同步接入 `deploy/Caddyfile`）：`/spaces`、`/spaces/:id`、`/spaces/:id/actions`、`/spaces/:id/runs`、`/schedules`、`/schedules/:id`、`/schedules/:id/run`、`/schedules/:id/runs`。
- **Agent 工具（`pi` 扩展）**：`agent-runtime/pi-extension/space-tools.ts`（`space_create / space_update / space_save_result / space_get / space_list`）与 `schedule-tools.ts`（`schedule_create / schedule_list / schedule_update / schedule_delete`），经 `RuntimeBridge` `tool_rpc_request/response` 走控制面权威鉴权执行。

---

## 四、独立 Feature Flags 与一键回滚策略

| 环境变量 | 默认值 | 关闭效果（置 `0` 并重启 `cassia-socket`） |
|---|---|---|
| `SPACES_ENABLED` | `1` | 隐藏侧栏 Spaces 入口、关闭 `space_*` Socket/HTTP API，存量 `pi` 会话重连时按 `runtimeConfigKey` 自动安全重建并卸载 `space-tools.ts`（库表数据无损保留） |
| `SCHEDULER_ENABLED` | `1` | 停止控制面定时/Hook 扫描循环、隐藏侧栏定时任务入口、关闭 `schedule_*` API，并卸载 `schedule-tools.ts`（库表数据无损保留） |
| `SCHEDULER_TICK_MS` | `10000` | 控制面调度扫描周期（ms，最低 1000ms） |

开关状态随 `server_features` 与 `/healthz` 下发，前端自动适配，**回滚无需重建前端镜像、无需回滚数据库**。

---

## 五、验证与部署边界

- 开放模式只有一个逻辑用户。未配置 InsForge 时，所有可访问站点的人共享此身份。多用户部署应开启登录，不能将开放模式用于隔离不同访客。PG 直连用户只可读自己的记录，写入经控制面。模式切换时调度器跳过另一模式的任务。
- `node scripts/e2e-stage4-isolation.mjs` 使用独立 SQLite 和模拟内省服务验证两个身份、匿名访问及开关回滚。
- 设置 `SOCKET_URL` 后运行 `node scripts/e2e-spaces.mjs` 和 `node scripts/e2e-schedules.mjs`。这两项使用真实模型与沙箱，调度测试会将结果投递到主聊天。请使用可测试的实例。
- 如本地可解析 Playwright 且已安装 Chromium，可为前者另设 `E2E_BROWSER=1`，前端异域部署时设 `WEB_URL`。脚本通过侧栏打开 Agent 生成的看板，检查父窗口及存储隔离，使用输入框实际提交，并断言同一文档内渲染了结果。可将 `E2E_SCREENSHOTS` 指向已有目录保存前后对照图。

## 六、范围边界

按 CAS-280 纪律，本阶段聚焦最小闭环：**不做**空间市场、不做跨用户空间分享/协作、不做外部 Webhook 入站推送或邮件/Slack 通知渠道；这些留待后续阶段。
