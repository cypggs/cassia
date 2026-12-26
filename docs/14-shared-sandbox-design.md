# 共享沙箱架构设计（一用户一沙箱，CAS-277）

> 编号顺延自 `docs/13-handoff-2026-10-19.md`。本文正式推翻 `docs/13 §2.2-2` 的「一 session 一沙箱」旧决策，确立 **一用户一共享沙箱（Muse 式）** 为 Cassia Stage 1 及后续 Stage 2–5 的底座架构，并给出旧决策三个反对理由的逐条工程解法、数据模型、生命周期状态机、并发防护与计费测算。

---

## 1. 背景与决策反转

`docs/13 §2.2-2` 曾因三个担忧放弃「一用户一沙箱」：**隔离坍塌**、**计费变贵**、**并发瓶颈**。但在真实个人 Agent 体验（参考 Muse 模式）中，「一 session 一沙箱」带来了更严重的体验割裂：

- 用户在会话 A 里登录的浏览器站点、安装的 CLI 工具、下载或生成的数据文件，开新会话 B 后全部清零；
- 每次开新任务都要重装环境、重新登录，用户感知到的是「一堆一次性临时容器」而不是「一台属于我的电脑」；
- 后续 Stage 2（主聊 + 旁聊）、Stage 3（`SOUL.md / USER.md / MEMORY.md` 文件记忆）、Stage 4（Spaces + 定时任务）都天然依赖同一用户的文件系统、工具链与浏览器状态互通。

因此，Stage 1 将沙箱归属从 **session 级** 提升为 **user 级**，由 feature flag `SHARED_SANDBOX`（默认 `1`，置 `0` 立即回退旧路径）控制平滑切换与零数据损失回滚。

---

## 2. 对旧决策「三大理由」的逐条解法

| 旧担忧 | 风险本质 | 新设计解法（代码落点） |
|---|---|---|
| **1. 隔离坍塌** | 对话上下文串台、环境变量/工作目录互扰、单个 pi 崩了拖死整机、删除会话误杀别人在用的机器 | **四层精确分离**：<br>① **进程与上下文硬隔离**：每个 session 独立 `pi --mode rpc` 子进程、独立 `Translator`、独立 `PersistentShell` PTY、独立 `--session-dir ~/.pi/agent/cassia-sessions/<sessionId>` 落盘目录；崩溃自愈只读本 session 目录，绝不串台（`agent-runtime/src/index.ts`、`pi-client.ts`）。<br>② **故障隔离**：`PiClient` 挂 `stdin.on('error')` 防 `EPIPE` 未捕获异常，WS 消息与 Console PTY 均加错误边界；单会话 `pi` 崩溃只触发本会话 `reviveAgent` 或单会话失败，不影响同沙箱内其他会话。<br>③ **Console 独立 PTY**：每 session 独立 `/bin/bash` PTY（默认 `cwd = ~`，可各自 `cd`），字节流按 session 隔离。<br>④ **跨用户强隔离不变**：不同 `user_id` 永远分配不同的云沙箱；`delete_session` 只发 `session_close` 停本会话 pi/PTY，不杀共享沙箱。 |
| **2. 计费变贵** | 怕单台长期在线空烧、或多 session 重复计费 | **单份复用 + 引用计数自动休眠**：<br>① **用户级单一账本**：`user_sandboxes.total_runtime_ms` 与 `usage_records(record_type='sandbox_runtime', session_id=NULL)` 按 user 计一份墙钟时长，5 个并发 session 只计 1× 沙箱费。<br>② **空闲自动 pause（不计计算费）**：全部 session 空闲达 `SANDBOX_IDLE_MS`（15min），或该用户全部浏览器断开达 `SANDBOX_DISCONNECT_GRACE_MS`（5min），立刻 pause 保留全内存快照；任意 session 来消息原地 resume 同一台机器。<br>③ **用户级寿命封顶**：`SANDBOX_HARD_TIMEOUT_MS`（24h）按 user 维度封顶，防止挂机无限烧钱。<br>④ 详细算账见 §7。 |
| **3. 并发瓶颈** | 两个 session 同时跑任务互相阻塞或写坏同一个文件 | **进程并行 + 同文件双层写保护**：<br>① 同一用户的 `ensureUserSandbox` 按 `userKey` 去重，建好后各 session 持独立 WS `RuntimeBridge` 与独立 `pi` 进程，**读写不同文件/跑不同命令完全并行、零互斥锁**。<br>② **同文件写冲突双层防护**：`agent-runtime/pi-extension/file-guard.ts` 对同一规范化路径加跨进程原子文件锁（`O_CREAT \| O_EXCL`，最多等 3s，自动清理死 PID 残留锁）并检测 60s 内跨会话盲覆盖（另一会话改过且本会话未 `read` 则拦截 `write` 提示先读后改）；`agent-runtime/src/file-guard.ts` 同步向受影响会话广播用户可见冲突提示。<br>③ 2C4G 单机足够支撑单用户常规 2–4 个并发对话（LLM 等待占 80%+ 墙钟时间），后续重计算任务可通过升级规格或任务队列平滑扩展。 |

---

## 3. 并发目录策略选型：共享 Home + 写保护 vs Session 子目录混合方案

需求给出二选一：
- **方案 A（采用）**：默认 `cwd = /home/user`（共享 home），叠加双层同文件写冲突防护（原子锁 + 跨会话盲覆盖拦截 + 运行时告警）。
- **方案 B（未采用）**：每个 session `cwd = ~/sessions/<sid>`，仅通过 `~` 共享 home。

**选方案 A 的理由**：
1. **心智一致**：用户对会话 A 说「创建 `report.md`」，再对会话 B 说「读取 `report.md`」时，两个会话相对路径完全一致，不需要每次手写 `~/report.md` 或记 session 目录名；也与需求「cwd 默认 home，可各自 cd」及 Stage 3 在 home 根目录落 `SOUL.md / USER.md / MEMORY.md` 无缝契合。
2. **文件面板与附件通道天然统一**：`POST /sessions/:sid/files` 写入 `/home/user/uploads/<name>`，`GET /sessions/:sid/files`（自动跳过 `.chromium/.pi/.cache/.supervisor` 等隐藏目录）在任意会话里都能直接看到并下载同一份工作区文件。
3. **冲突覆盖面足够**：绝大多数并行任务天然操作不同文件（零锁竞争）；少数碰巧改同一文件时，原子锁防撕裂 + 盲覆盖拦截防静默丢修改 + `edit` 自带精确 `oldText` 校验，已覆盖 99% 并发风险。
4. **本地开发模式安全兜底**：当走 `AGENT_RUNTIME_URL` 本机开发模式（未设 `CASSIA_SHARED_HOME`）时，自动隔离到 `WORKSPACE/shared/<userKey>`，既满足多用户本地测试隔离，又绝不触碰开发者宿主机真实 `$HOME`。

---

## 4. 数据模型与迁移方案（SQLite & PostgreSQL）

### 4.1 表结构

1. **新增 `user_sandboxes`**（一用户一行）：
   - `id TEXT PRIMARY KEY`：鉴权模式为 `user_id::text`；开放模式（无登录）为 `'default'`。
   - `user_id`（PG: `UUID UNIQUE REFERENCES auth.users(id) ON DELETE CASCADE`；SQLite: `TEXT UNIQUE`）：开放模式为 `NULL`，兼容 PG 外键与 RLS（`user_id = auth.uid()`）。
   - `sandbox_id TEXT`：带 provider/地域前缀（如 `ap-guangzhou.tencentags.com:<id>`），防跨云误接。
   - `status TEXT`：`starting | running | paused | stopped`。
   - `template TEXT`：模板名（如 `cassia` / `cassia-lite` / `local`）。
   - `created_at` / `last_active_at`（毫秒 epoch）。
   - `total_runtime_ms`（累计运行时长，毫秒）与 `active_since`（本轮连续运行起点，pause/stop 时原子结算并清零）。

2. **`sessions` 表改造**：
   - 新增 `user_sandbox_id TEXT REFERENCES user_sandboxes(id) ON DELETE SET NULL` 与索引 `idx_sessions_user_sandbox`。
   - 共享模式下 `sessions` 不再独占绑定 `sandbox_id`：`createSession` 与 `sandboxUpdate` 关联 `user_sandbox_id`，读会话时通过 `LEFT JOIN user_sandboxes` 取出当前用户的共享沙箱 ID 与状态。
   - 保留原 `sessions.sandbox_id` 列不删，确保 `SHARED_SANDBOX=0` 回滚时旧路径零破坏。

3. **`usage_records` 表改造**：
   - `session_id` 改为可空（PG 外键改为 `ON DELETE SET NULL`，删会话不丢账单）。
   - 新增 `record_type TEXT NOT NULL DEFAULT 'llm_turn'`（`llm_turn | sandbox_runtime`）。
   - 新增 `sandbox_id TEXT`、`sandbox_runtime_ms BIGINT/INTEGER NOT NULL DEFAULT 0`。
   - `sumSessionCredits(sessionId)` 仅汇总 `record_type = 'llm_turn'`，不影响单会话预算保险丝；用户级沙箱时长只写 `record_type = 'sandbox_runtime', session_id = NULL`，按 user 计一份。

### 4.2 迁移脚本

- PostgreSQL SQL 迁移：`migrations/20261226100000_shared-user-sandboxes.sql`（含建表、改表、RLS、授权、存量幂等回填）。
- SQLite 启动自迁移：`socket-server/src/store-sqlite.ts` 内置事务级结构升级与存量幂等回填。
- 独立运维迁移 CLI：`scripts/migrate-shared-sandbox.mjs`（支持 SQLite & PG 及 `--dry-run`）。
- 跨库迁移：`scripts/migrate-sqlite-to-pg.mjs` 同步支持 `user_sandboxes` 与 `sessions.user_sandbox_id`。

---

## 5. 用户级生命周期与引用计数状态机

```
               任意 session 发消息 / 上传 / 开 Console
  [stopped] ───────────────────────────────────────────► [starting]
      ▲                                                       │ provision 成功
      │ 快照过期回收                                           ▼
  [paused] ◄───── 全部 session 空闲 ≥ IDLE_MS ────────── [running]
      │           或 全部浏览器断开 ≥ DISCONNECT_GRACE_MS      │  ▲
      │           或 连续运行 ≥ HARD_TIMEOUT_MS                │  │ 任意 session
      │                                                        │  │ runningSessions > 0
      └─────────── 任意 session ensureRuntime ────────────────►┘  │ 或 consoleSessions > 0
                    (resume 同一 sandboxId)                        └─ 心跳每 60s touch + 结算时长
```

关键不变量：
- **并发创建去重**：`userProvisioning` 按 `userKey` 去重；会话 A 与 B 同毫秒发首条消息，只创建一台沙箱。
- **引用计数保活**：`u.runningSessions.size > 0` 时绝不空闲休眠；单会话 `STUCK_RUN_MS` 超时只 abort 僵死会话本身，不误杀同机正常会话。
- **精确客户端计数**：`u.clientSockets` 存 `socket.id` 集合（而非易漂移的整型计数器），同一浏览器切会话/多 tab 准确计数，全部断开后按用户级 `DISCONNECT_GRACE_MS` 提前 pause。
- **优雅停机不杀沙箱**：`SIGTERM` 仅结算未落账时长并断开全部 bridge；重启后 `ensureUserSandbox` 从 `user_sandboxes` 透明 `reconnect` 回同一台沙箱。

---

## 6. 画面直连与多会话共享 VNC

- **原生 E2B**：浏览器直连 `wss://5901-<sandboxId>.e2b.app/websockify`，不过控制面。
- **腾讯云 AGS**：为防止泄露拥有 `envd` 管理权限的 `X-Access-Token`，继续沿用 PR #1 的控制面转发（`socket-server/src/ags.ts`），但路径按用户作用域稳定生成 `/sessions/u-<hash>/screen/<runToken>`（每次 pause/resume 轮换 `runToken`）：
  - 同一用户的多个会话拿到**相同的 `vncUrl`**，前端切换 session 不必反复重建 VNC 连接；
  - `AgsScreen` 维护多客户端集合，`x11vnc` 启动带 `-shared`，前端 `noVNC` 传 `{ shared: true }`，多窗口/多会话同时看同一桌面互不踢线；
  - 删除单个会话不会关闭共享桌面通道。

---

## 7. 计费口径与成本测算

### 7.1 与积分系统的衔接

1. **计量分离、扣费不重**：
   - LLM 轮次：`usage_records(record_type='llm_turn', session_id, sandbox_id, cost_micros, credits_charged)`，继续走 `CREDIT_MARKUP=2` 扣钱包（1 积分 = `$0.01`）。
   - 沙箱时长：`user_sandboxes.total_runtime_ms` + `usage_records(record_type='sandbox_runtime', session_id=NULL, sandbox_id, sandbox_runtime_ms, cost_micros, credits_charged)`，每 60s 心跳检查点与 pause/stop 时原子结算，**按 user 严格计一份**。
   - 默认 `SANDBOX_CREDITS_PER_HOUR=0`：沙箱成本仍继续由 `CREDIT_MARKUP=2` 统一覆盖（用户账单简洁且不重复扣费），同时 `cost_micros`（默认按 `SANDBOX_USD_PER_HOUR=0.05` 估算）为 Stage 5 成本看板和毛利核算提供精确底数。
   - 若未来需要显式按小时扣沙箱积分，只需配 `SANDBOX_CREDITS_PER_HOUR > 0`，同一 `recordSandboxUsage` 事务即可按 user 扣减钱包并写 `credit_ledger(reason='usage')`。

### 7.2 为什么不会更贵？（典型场景算账）

假设单台 2C4G 桌面沙箱运行单价约 **$0.05/小时**（腾讯云 AGS 广州区按量级参考，E2B 约 `$0.10/小时`），暂停态（paused）计算费为 **$0**（仅极低快照存储费），空闲休眠阈值 `IDLE_MS = 15 min`，断连宽限 `DISCONNECT_GRACE_MS = 5 min`。

| 使用画像 | 旧模式（一 session 一沙箱）计费机时 | 新模式（一用户一沙箱 + 空闲 pause）计费机时 | 成本变化 |
|---|---|---|---|
| **场景 1：单用户 1 小时内开 3 个并行/交替会话**（每个会话活跃 10min，各带 15min 尾随空闲） | 3 台 × 25 min = **75 机分**（$0.0625） | 1 台 × (30 min 活跃 + 15 min 尾随) = **45 机分**（$0.0375） | **省 40%** |
| **场景 2：全天间歇使用（早中晚各用 20min，共开 6 个主题会话，用完即关网页）** | 6 台 × (10 min + 5 min 断连宽限) = **90 机分**（$0.075） | 1 台 × 3 次唤醒 × (20 min + 5 min 断连宽限) = **75 机分**（$0.0625），且免去 5 次冷启动与重复装依赖的 token/时长浪费 | **省 17% + 少烧重装 token** |
| **场景 3：单会话高频重度开发（连续 2 小时）** | 1 台 × 120 min = **120 机分**（$0.10） | 1 台 × 120 min = **120 机分**（$0.10） | **持平（0% 增幅）** |
| **场景 4：全天挂机忘关页（每小时偶尔问一句）** | 每开一个新会话多 1 台 24h 风险；受 24h 封顶 | 仍只有 1 台；每轮问完 15min 即 pause，12 次问答共 ~3h 计费而非 12h；极端连续活跃仍有用户级 24h 封顶 | **省 50%–75%** |

结论：在「空闲自动 pause + 断连 5min 休眠 + 24h 封顶」的共同约束下，共享沙箱把原本分散在多会话的**尾随空闲时间与重复冷启动成本合并消除**，实际基础设施成本**低于或持平**旧模式，且避免了跨会话重复装环境带来的模型 token 浪费。

---

## 8. 灰度、部署与回滚开关

- **开启**：`SHARED_SANDBOX=1`（默认开启）。
- **一键回滚**：在 `.env.production` 设置 `SHARED_SANDBOX=0` 并重启 `cassia-socket`（`systemctl restart cassia-socket`）。
  - 同一份 `agent-runtime` 镜像同时支持 `attach.sharedSandbox = true | false`，**回滚无需回滚沙箱镜像**；
  - 数据库保留 `sessions.sandbox_id`，回滚后立即恢复按 session 独占沙箱逻辑；
  - 再次切回 `SHARED_SANDBOX=1` 时，`user_sandboxes` 仍完整保留。
- **Runtime 变更纪律**：凡修改 `agent-runtime/` 或 `agent-runtime/pi-extension/`，上线前必须重新构建并推送腾讯云 AGS 桌面镜像（`./sandbox-ags/build.sh` → `./sandbox-ags/test.sh` → `docker push` → `tccli ags UpdateSandboxTool`），原生 E2B 则执行 `rebuild=1` 重建模板。
