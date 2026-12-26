# 主聊天 + 旁聊模式架构设计（CAS-278，Stage 2）

> 编号顺延自 `docs/14-shared-sandbox-design.md`。在 Stage 1 一用户一共享沙箱底座之上，本阶段实现 Muse 式 **主聊天（Main Chat）+ 旁聊（Side Chat）** 体验，明确区分两类会话的上下文与系统语义，补齐旁聊归档/改名/删除/异步标题生成、跨聊关键词搜索定位以及「结论发回主聊天」闭环，并通过 `MAIN_SIDE_CHAT` 开关保持零成本可回滚。

---

## 1. 数据模型与老数据迁移策略

### 1.1 `sessions` 表扩展（SQLite & PostgreSQL 同步）

在 Stage 1 基础上新增三列与三组索引（PG 迁移脚本见 `migrations/20261226120000_main-side-chat.sql`，SQLite 内置启动自迁移 + 独立脚本 `scripts/migrate-main-side.mjs`）：

| 字段 | 类型（SQLite / PG） | 语义 |
|---|---|---|
| `kind` | `TEXT NOT NULL DEFAULT 'side'` (`CHECK (kind IN ('main','side'))`) | 会话类型：`main`（唯一主聊天）或 `side`（旁聊专题线程） |
| `archived_at` | `INTEGER` / `BIGINT`（可空） | 归档时间戳（ms epoch）；`NULL` 为活跃；`main` 不可归档 |
| `last_activity_at` | `INTEGER` / `BIGINT NOT NULL DEFAULT 0` | 最近实质活跃时间（`chat` / `toolUsed` / `explanation` / `statusUpdate(running)`），用于侧栏排序；沙箱后台休眠广播、改名、置顶、归档不扰乱排序 |

既有列保留复用：`title`、`pinned_at`、`updated_at`、`user_sandbox_id`。前端 `SessionSummary` 暴露 `kind`、`title`、`archived` / `archivedAt`、`pinned` / `pinnedAt`、`lastActivity`。

**数据库级唯一主聊天约束（并发安全）**：
- 鉴权用户：`CREATE UNIQUE INDEX idx_sessions_one_main_per_user ON sessions(user_id) WHERE kind = 'main' AND user_id IS NOT NULL`
- 开放模式：`CREATE UNIQUE INDEX idx_sessions_one_main_open ON sessions(kind) WHERE kind = 'main' AND user_id IS NULL`

`ensureMainSession(userId)` 在首次连接、拉取列表与主聊汇报投递时幂等执行，即使多标签页同毫秒并发登录也严格只产生一条 `main`。

### 1.2 老会话迁移策略选型（二选一明确决定）

需求给出两个方案：
- **采用方案 A**：全部历史老 session 保持 `kind = 'side'`，回填 `last_activity_at = updated_at`，并为每个已有用户分组自动补建一条干净的唯一 `main` session（标题「主聊天」）。
- **未采用方案 B**：按活跃度挑最近一条老 session 升格为 `main`。

**选择方案 A 的理由**：
1. **零误升与零污染**：历史老会话大多是单次临时任务或测试对话；把其中某一条随机升成「不可删除、不可归档」的长期主聊天，会永久污染主线且剥夺用户清理该历史任务的权利。
2. **零数据丢失与零意外变更**：全部存量会话完好保留在旁聊列表中，历史消息、标题、置顶、搜索与共享沙箱映射全部不受影响；用户打开首页立刻拥有干净的主聊天入口。
3. **回滚对称**：切 `MAIN_SIDE_CHAT=0` 时直接恢复平铺列表，不丢任何历史记录。

---

## 2. 主聊天与旁聊的语义差异（代码落点）

这不是 UI 上加一个标签，而是贯穿 **agent-runtime 提示词层 + 控制面路由层 + 上下文交接层** 的实质差异：

| 维度 | `main`（主聊天） | `side`（旁聊） |
|---|---|---|
| 数量与保护 | 每用户唯一、首次登录自动创建；**不可删除、不可归档**（Store 与 Socket 双层拦截）；首条消息不覆盖标题 | 任意数量；可新建、改名、置顶、归档/恢复、删除（删旁聊只停本会话 `pi` 与 PTY，不伤共享沙箱） |
| System Prompt 与记忆注入（`agent-runtime/src/session-prompt.ts`） | 注入 `MAIN_SESSION_PROMPT`，并在 `pi` 启动时自动读取共享 home 下的 **`SOUL.md` / `USER.md` / `MEMORY.md`**（单文件 4000 字上限、防符号链接越出 home，直接承接 Stage 3/6） | 注入轻量 `SIDE_SESSION_PROMPT`，**不默认注入记忆/人格文件**，聚焦当前专题、不污染主聊天 |
| 共享沙箱与上下文隔离 | 共享同一用户沙箱（home 文件、已装工具、常驻 Chromium），独立 `pi` 进程与 `--session-dir` | 共享同一用户沙箱，独立 `pi` 进程与 `--session-dir`，与 `main` 及其他旁聊对话历史互不可见 |
| 跨会话汇报与结论回流 | `postReportToMain()` 统一投递入口：承接旁聊「发回主聊天」摘要，以及 Stage 4 主动任务/定时任务的默认汇报 | 一键「发回主聊天」（`send_to_main`）：提炼摘要卡片落入 `main`；**当用户下次在 `main` 发言时，控制面自动收集未读摘要注入 `main` 的 `pi` 上下文**（不污染用户气泡），确保主聊天 Agent 真正知晓旁聊结论 |

---

## 3. 旁聊异步短标题与「发回主聊天」摘要（`socket-server/src/chat-assist.ts`）

- **异步标题生成**：旁聊首条用户消息落盘时，先同步写入前 40 字兜底标题（保证即时可见且兼容 `e2e-persistence.mjs`）；随后在 `bridge.prompt` 发出后异步触发 `triggerAsyncSideTitle`（不阻塞主对话轮次）：
  - 优先调用已配置网关（Anthropic/Kimi 兼容网关、DeepSeek 或 OpenAI，5s 超时，不传不兼容的 `thinking` 参数）生成 4–16 字短标题；
  - 失败/超时/未配密钥时静默降级到规则短标题提取（去代码块/URL/客套前缀，取首句 ≤28 字）；
  - 写库前二次核对当前标题未被用户手动改名，随后广播 `session_updated` 实时刷新侧栏。
- **发回主聊天摘要**：`send_to_main` 读取旁聊近期消息与 `textEditor` 涉及的共享文件路径，优先小模型 6s 提炼 2–5 条结论要点（保留关键数字/标识符/文件路径），失败自动降级结构化规则摘要，携带 `ChatOrigin { kind: 'side_summary', sourceSessionId, sourceTitle }` 写入 `main`。

---

## 4. 跨聊搜索（SQLite & PostgreSQL）

- **选型**：多词 `AND` + `LIKE` / `ILIKE`（带 `ESCAPE '\'` 转义 `%`、`_`、`\`），同时检索 `events` 中 `type='chat'` 的消息正文与 `sessions.title`。
- **为何先用 LIKE 而非 FTS5**：默认 SQLite FTS5 `unicode61` 分词器不支持中文任意子串（如搜「旁聊」命中「这是一个旁聊测试」），`trigram` 又不支持 1–2 字查询；个人级会话规模下，按 `user_id` 过滤后的 `LIKE` 查询毫秒级响应且对中英文、符号、代码标识符 100% 精确，免去额外索引维护负担。
- **安全与体验**：鉴权模式严格按 `s.user_id = ?` 隔离；默认同时覆盖归档旁聊（命中卡片标出「已归档」徽章）；服务端生成带关键词上下文的 `snippet`，前端高亮 `<mark>`，点击直接打开目标会话并平滑滚动高亮到具体 `eventId`。

---

## 5. UI 布局与常驻挂载纪律

- **桌面端 & 移动端抽屉同源 DOM**：
  - 侧栏顶部固定搜索框 + 独立于滚动区之外的「✦ 主聊天」卡片；
  - 下方滚动区展示「旁聊」列表（置顶优先 + `lastActivity DESC`）与底部折叠「已归档」区；
  - 移动端（`≤820px`）抽屉内为完全一致结构，且在触屏设备上直接显示紧凑操作按钮（无需 hover）；
  - 顶栏与分区头的「+ 新旁聊」一键创建旁聊、自动收起移动端抽屉并 `focus()` 输入框。
- **切会话不重建 xterm / VNC 视图**：
  - 复查 Stage 1 遗留隐患：旧 `openSession` 切换会话时先 `setEvents([])`，导致 `lastSandboxUpdate(events)` 短暂变 `undefined`，使 `ScreenView` 卸载 `.screen-host` 并断开重连 VNC；
  - Stage 2 在 `useCassia.ts` 维护 `stickySharedSandbox` 状态，并在 `ComputerPanel.tsx` 常驻挂载 `.screen-host`（仅用 `.off` 显隐）及 `TerminalView` / `ConsoleView`，切换 `main ↔ side` 时共享电脑的 VNC WebSocket 与 xterm 实例零重建。

---

## 6. 灰度与一键回滚

- **开关**：`MAIN_SIDE_CHAT=1`（默认开启）。
- **回滚**：在 `.env.production` 设 `MAIN_SIDE_CHAT=0` 并重启 `cassia-socket`（`systemctl restart cassia-socket`）。控制面通过 `server_features` 通知前端自动回退平铺会话列表，**无需重建前端、无需回滚数据库或沙箱镜像**。
- **无损保护**：即使在 `MAIN_SIDE_CHAT=0` 回滚期间，控制面与存储层（SQLite / PG）仍按持久化 `kind='main'` 无条件拦截删除/归档（`SessionSummary.protected = true`，平铺 UI 同步隐藏主聊删除按钮），再次切回 `MAIN_SIDE_CHAT=1` 时原 `main` ID 与全部历史事件完整保留。
