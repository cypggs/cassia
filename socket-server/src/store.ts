import { sandboxProvider } from './sandbox-provider.js'
import type {
  AgentEvent,
  ChatEvent,
  ApprovalAuditRecord,
  ApprovalDecisionResult,
  ApprovalOutcome,
  ApprovalStatus,
  MemoryFileName,
  NowThenVerdict,
  SandboxStatus,
  ScheduledRunStatus,
  ScheduledTaskKind,
  ScheduledTaskRecord,
  ScheduledTaskRunRecord,
  ScheduledTaskStatus,
  SearchHit,
  SessionKind,
  SessionSummary,
  SpaceRecord,
  SpaceRunRecord,
  SpaceRunStatus,
  SpaceSummary,
} from '@cassia/shared'
import type { CommercialStore } from './commercial/store.js'

/**
 * Resume queries include the cursor itself so an empty result means "unknown".
 * Only assistant text can be updated in place during disconnect. Refresh its
 * snapshot by ID, but never replay an already consumed terminal delta.
 */
export function resumeEvents(inclusive: AgentEvent[]): AgentEvent[] {
  const cursor = inclusive[0]
  if (cursor?.type === 'chat' && cursor.sender === 'assistant' && !cursor.origin) return inclusive
  return inclusive.slice(1)
}

/**
 * 开放模式（无登录用户）下，所有会话共享这一个逻辑 user_sandboxes.id。
 * 鉴权模式下 id = InsForge userId（UUID）。
 */
export const DEFAULT_USER_SANDBOX_ID = 'default'
export const DEFAULT_MAIN_TITLE = '主聊天'
export const DEFAULT_SIDE_TITLE = '新任务'

/**
 * 共享沙箱开关（一用户一沙箱）。
 * 默认开启；设 SHARED_SANDBOX=0 / false / off 立即回退「一 session 一沙箱」。
 */
export function isSharedSandbox(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.SHARED_SANDBOX?.trim().toLowerCase()
  if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'no') return false
  return true
}

/**
 * 主聊天 + 旁聊模式开关（CAS-278）。
 * 默认开启；设 MAIN_SIDE_CHAT=0 / false / off 立即回退平铺会话列表，不强制唯一 main。
 */
export function isMainSideChat(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.MAIN_SIDE_CHAT?.trim().toLowerCase()
  if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'no') return false
  return true
}

/**
 * Stage 3 插话式控制面开关（统一事件队列 + 作业注册表 + 运行状态条）。
 * 默认开启；设 STEER_CONTROL_PLANE=0 / false / off 立即回退基础 steer/abort。
 */
export function isSteerControlPlane(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.STEER_CONTROL_PLANE?.trim().toLowerCase()
  if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'no') return false
  return true
}

/**
 * Stage 3 审批卡与熔断开关（危险动作确定性拦截 + specHash 校验 + 审计落库）。
 * 默认开启；设 APPROVAL_GATE=0 / false / off 立即关闭审批拦截。
 */
export function isApprovalGate(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.APPROVAL_GATE?.trim().toLowerCase()
  if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'no') return false
  return true
}

/**
 * Stage 3 共享 home 记忆与人格文件开关（SOUL.md / USER.md / MEMORY.md 模板 + 动态注入 + UI 编辑）。
 * 默认开启；设 MEMORY_FILES=0 / false / off 立即关闭记忆编辑与动态刷新。
 */
export function isMemoryFiles(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.MEMORY_FILES?.trim().toLowerCase()
  if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'no') return false
  return true
}

/**
 * Stage 4 Spaces（交互式 HTML 空间）开关。
 * 默认开启；设 SPACES_ENABLED=0 / false / off 立即关闭空间入口与动作派发（数据表无损保留）。
 */
export function isSpacesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.SPACES_ENABLED?.trim().toLowerCase()
  if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'no') return false
  return true
}

/**
 * Stage 4 定时任务 + 条件型 Hook + 主动汇报调度器开关。
 * 默认开启；设 SCHEDULER_ENABLED=0 / false / off 立即停掉控制面调度与管理入口（任务表无损保留）。
 */
export function isSchedulerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.SCHEDULER_ENABLED?.trim().toLowerCase()
  if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'no') return false
  return true
}

/**
 * Stage 5 浏览器会话守卫开关（CAS-281）。
 * 默认开启；设 BROWSER_GUARD=0 / false / off 立即关闭登录墙检测。
 *
 * 亲和本身由共享沙箱架构保证（一用户一沙箱，浏览器 profile 落在共享 home）；
 * 本开关只管「遇到登录页向用户报具体卡点」的检测与上报。
 */
export function isBrowserGuard(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.BROWSER_GUARD?.trim().toLowerCase()
  if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'no') return false
  return true
}

/**
 * Stage 6 宪法分层 + Prompt 组装流水线开关（CAS-282）。
 * 默认开启；设 PROMPT_PIPELINE=0 / false / off 立即回退 Stage 3-5 的旧组装路径。
 */
export function isPromptPipeline(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.PROMPT_PIPELINE?.trim().toLowerCase()
  if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'no') return false
  return true
}

/** 哪些事件算实质对话活跃（决定侧栏按最近活跃排序，沙箱休眠广播不扰乱排序） */
export function isActivityEvent(event: AgentEvent): boolean {
  return (
    event.type === 'chat' ||
    event.type === 'toolUsed' ||
    event.type === 'explanation' ||
    event.type === 'approvalUpdate' ||
    (event.type === 'statusUpdate' && event.agentStatus === 'running')
  )
}

export interface ResolveApprovalInput {
  expectedSpecHash?: string
  expectedUserId?: string
  expectedSessionId?: string
  status: Exclude<ApprovalStatus, 'pending'>
  decidedBy: string
  reason?: string
  decidedAt?: number
}

export interface ListApprovalsOptions {
  userId?: string
  sessionId?: string
  limit?: number
}

export interface CreateSpaceInput {
  id?: string
  userId: string | null
  title: string
  description?: string
  icon?: string
  html: string
  data?: Record<string, unknown>
  sourceSessionId?: string
  now?: number
}

export interface UpdateSpaceInput {
  title?: string
  description?: string
  icon?: string
  html?: string
  data?: Record<string, unknown>
  mergeData?: boolean
  now?: number
}

export interface UpdateSpaceRunInput {
  status?: SpaceRunStatus
  result?: Record<string, unknown>
  summary?: string
  error?: string
  startedAt?: number
  finishedAt?: number
}

export interface CreateScheduledTaskInput {
  id?: string
  userId: string | null
  title: string
  kind: ScheduledTaskKind
  scheduleExpr: string
  timezone: string
  prompt: string
  checkScript?: string
  verifyScript?: string
  status?: ScheduledTaskStatus
  nextRunAt?: number
  now?: number
}

export interface UpdateScheduledTaskInput {
  title?: string
  scheduleExpr?: string
  timezone?: string
  prompt?: string
  checkScript?: string | null
  verifyScript?: string | null
  status?: ScheduledTaskStatus
  nextRunAt?: number | null
  resetBaseline?: boolean
  now?: number
}

export interface UpdateScheduledTaskRuntimeInput {
  /** Only claim the same active firing observed by the due-task scan. */
  expectedDueAt?: number | null
  /** Optional guard during claim: require the schedule expression observed at scan time. */
  expectedScheduleExpr?: string
  lastCheckHash?: string | null
  lastCheckOutput?: string | null
  lastCheckAt?: number
  checkCountDelta?: number
  wakeCountDelta?: number
  lastRunAt?: number
  nextRunAt?: number | null
  lastRunStatus?: ScheduledRunStatus
  lastRunSummary?: string | null
  now?: number
}

export interface UpdateScheduledTaskRunInput {
  status?: ScheduledRunStatus
  agentAwakened?: boolean
  checkOutputBefore?: string
  checkOutputAfter?: string
  nowThenVerdict?: NowThenVerdict
  nowThenReason?: string
  reportEventId?: string
  summary?: string
  error?: string
  finishedAt?: number
}

export interface ListSessionsOptions {
  /** 是否包含已归档的旁聊（默认 false，仅列活跃会话） */
  includeArchived?: boolean
}

export interface SearchMessagesOptions {
  userId?: string
  query: string
  /** 默认 true：跨聊搜索包含归档旁聊（命中标明已归档） */
  includeArchived?: boolean
  limit?: number
}

/** 拆出最多 5 个非空检索词 */
export function parseSearchTerms(query: string): string[] {
  return query
    .trim()
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 5)
}

/** LIKE 模式转义（配合 ESCAPE '\'），防止用户输入 % / _ 被当成通配符 */
export function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, '\\$&')
}

/** 从命中的正文中截取包含关键词的上下文摘录 */
export function buildSearchSnippet(content: string, terms: string[], radius = 48): string {
  const clean = content.replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  const lower = clean.toLowerCase()
  let firstIdx = -1
  for (const term of terms) {
    const idx = lower.indexOf(term.toLowerCase())
    if (idx !== -1 && (firstIdx === -1 || idx < firstIdx)) firstIdx = idx
  }
  if (firstIdx === -1) {
    return clean.length > radius * 2 ? clean.slice(0, radius * 2) + '…' : clean
  }
  const start = Math.max(0, firstIdx - radius)
  const end = Math.min(clean.length, firstIdx + radius * 2)
  return (start > 0 ? '…' : '') + clean.slice(start, end) + (end < clean.length ? '…' : '')
}

/** 归一化的 user_sandboxes.id：鉴权模式是 userId，开放模式是 'default' */
export function userSandboxKey(userId?: string | null): string {
  return userId?.trim() || DEFAULT_USER_SANDBOX_ID
}

// Keep the cloud instance and its upgrade/rollback history while the local desktop is active.
// Do not namespace userSandboxKey itself: memories, sessions and vault belong to the same user.
export function sandboxRowKey(userId?: string | null): string {
  if (sandboxProvider() !== 'local') return userSandboxKey(userId)
  if (userId) throw new Error('本地容器仅支持单用户开放模式')
  return 'local:default'
}

export interface UserSandboxRecord {
  /** 主键：鉴权模式为 userId，开放模式为 'default' */
  id: string
  /** 真实登录用户 ID（开放模式为 undefined） */
  userId?: string
  /** 当前 provider/地域解码后的真实 sandboxId */
  sandboxId?: string
  status: SandboxStatus
  template?: string
  createdAt: number
  lastActiveAt: number
  /** 累计运行时长（毫秒），按用户计一份，不随并发 session 翻倍 */
  totalRuntimeMs: number
  /** 本轮连续运行的起始时间（仅 status='running' 时有值，用于精确累加时长） */
  activeSince?: number
  /**
   * 创建时生效的沙箱镜像标识（CAS-286 Stage 7，env SANDBOX_IMAGE_TAG 下发）。
   * 存量行无此值（NULL）= 旧 runtime 沙箱，Prompt 查看器等新能力不可用，可一键升级。
   */
  imageTag?: string
  /** 升级前的旧沙箱 sandboxId：升级后保留（暂停不删），回滚目标；NULL = 未升级过 */
  legacySandboxId?: string
  /** 最近一次升级完成时间（毫秒 epoch）；NULL = 未升级过 */
  upgradedAt?: number
}

/** 凭据保险箱条目（CAS-281 Stage 5）。ciphertext 是 AES-256-GCM 密文，明文永不落库 */
export interface UserSecretRecord {
  id: string
  userId: string
  name: string
  ciphertext: string
  createdAt: number
  updatedAt: number
}

/**
 * L1 记忆/人格文件版本快照（CAS-282 Stage 6）。
 * 每次写入（用户编辑 / agent 写回 / 回滚）生成一条版本，可按版本回滚；
 * 每文件保留最近 20 版（超出自动裁剪）。内容即沙箱文件内容，不含密钥。
 */
export interface MemoryFileVersionRecord {
  id: string
  userId: string
  name: MemoryFileName
  content: string
  size: number
  /** user = 用户经 UI 编辑；agent = agent 工具写回；rollback = 版本回滚 */
  source: 'user' | 'agent' | 'rollback'
  createdAt: number
}

export interface UpsertUserSandboxInput {
  userId?: string | null
  /** undefined = 保持现有 sandbox_id；null = 清空；string = 写入（带 provider 前缀） */
  sandboxId?: string | null
  status: SandboxStatus
  template?: string
  now?: number
  /** 重启接回时置 true：从 now 重新起算 active_since，避免把控制面离线窗口计入沙箱时长 */
  resetActiveSince?: boolean
  /** 仅在新建沙箱时写入 / 回滚时清空（null）：当前镜像标识（env SANDBOX_IMAGE_TAG）；不写保持原值 */
  imageTag?: string | null
  /** 升级/回滚换绑沙箱时记录旧沙箱 sandboxId（回滚目标）；不写保持原值，null 清除 */
  legacySandboxId?: string | null
  /** 升级/回滚完成时间（毫秒 epoch）；不写保持原值 */
  upgradedAt?: number
}

/**
 * 事件与会话存储(CoreStore)。两个实现,env 驱动:
 *   - 设了 DATABASE_URL → PostgreSQL(生产,InsForge;store-pg.ts)
 *   - 否则 → SQLite 单文件(本地开发,零外部服务;store-sqlite.ts)
 *
 * 关键语义(两个实现必须一致):
 *
 * **客户端持游标,服务端无状态**。重连时客户端报出自己见过的最后一个
 * 事件 id,服务端只补差集。服务端不需要记住谁看到了哪。这样刷新页面
 * 不掉历史,服务端也不用为每个客户端记账。
 *
 * **upsert 收敛**。同 id 的事件就地替换(主键冲突 ON CONFLICT)——
 * assistant 流式消息和同一 actionId 的工具进展就靠这个收敛。
 *
 * **append 是同步外观**。事件管线不等写库;PG 实现内部用串行队列
 * 保序,SQLite 实现本来就同步。
 */
export interface CoreStore {
  /** 会话属主(null = 封存存量);会话不存在返回 undefined */
  sessionOwner(id: string): Promise<string | null | undefined>
  createSession(title?: string, userId?: string, kind?: SessionKind): Promise<SessionSummary>
  /** 确保用户有且仅有一个 main session（首次登录/启动幂等自动创建，并发安全） */
  ensureMainSession(userId?: string): Promise<SessionSummary>
  getMainSession(userId?: string): Promise<SessionSummary | undefined>
  getSession(id: string): Promise<SessionSummary | undefined>
  /** userId 传了只列自己的;undefined(开放模式)列全部；默认不含已归档 */
  listSessions(userId?: string, opts?: ListSessionsOptions): Promise<SessionSummary[]>
  append(sessionId: string, event: AgentEvent): void
  /** 支持按索引逆向流式读取的存储可避免主聊每次发言加载全部历史。 */
  recentHandoffs?(sessionId: string): Promise<ChatEvent[]>
  /** 游标续传，助手流式文本会带回游标本身，未知游标返回全部 */
  eventsForInsight(sessionId: string, ids: string[], from?: number, to?: number): Promise<AgentEvent[]>
  eventsSince(sessionId: string, lastMessageId?: string): Promise<AgentEvent[]>
  renameSession(id: string, title: string): Promise<void>
  /** 置顶/取消置顶。置顶用时间戳而不是布尔 —— 同一批置顶的也要有先后 */
  setPinned(id: string, pinned: boolean): Promise<void>
  /** 归档/取消归档旁聊。main session 不可归档（返回 false） */
  setArchived(id: string, archived: boolean): Promise<boolean>
  /** 删会话;事件随外键级联删除。按持久化 kind='main' 无条件拒绝删除（即使 MAIN_SIDE_CHAT=0） */
  deleteSession(id: string): Promise<boolean>
  /** 跨聊关键词搜索全部会话消息（及会话标题），按 userId 严格隔离 */
  searchMessages(opts: SearchMessagesOptions): Promise<SearchHit[]>
  /** 将历史 sessions 幂等迁移至主聊/旁聊结构（老会话保持 side，为各用户补建唯一 main） */
  migrateMainSideSessions(): Promise<{ createdMains: number; backfilledSessions: number }>

  // ── 一用户一沙箱（user_sandboxes） ──
  getUserSandbox(userId?: string | null): Promise<UserSandboxRecord | undefined>
  upsertUserSandbox(input: UpsertUserSandboxInput): Promise<UserSandboxRecord>
  touchUserSandbox(userId?: string | null, now?: number): Promise<void>
  /**
   * 原子结算自 active_since 以来经过的运行时长并累加到 total_runtime_ms。
   * - nextStatus 为 'paused' | 'stopped' 时清零 active_since 并更新状态
   * - nextStatus 为 'running' 或省略时滚动 active_since = now（定期检查点）
   */
  flushUserSandboxRuntime(
    userId?: string | null,
    nextStatus?: SandboxStatus,
    now?: number,
  ): Promise<{ prevTotalMs: number; deltaMs: number; record?: UserSandboxRecord }>
  /** 把会话关联到其所属用户的 user_sandboxes 行（幂等） */
  linkSessionSandbox(sessionId: string, userId?: string | null): Promise<void>
  /** 列全部用户沙箱（供存储对账脚本与运维检查） */
  listUserSandboxes(): Promise<UserSandboxRecord[]>
  /** 将历史 sessions.sandbox_id 幂等迁移至 user_sandboxes + sessions.user_sandbox_id */
  migrateLegacySandboxes(): Promise<{ migratedUsers: number; linkedSessions: number }>

  // ── 危险动作审批与熔断审计（approval_audits，CAS-279） ──
  createApprovalAudit(rec: ApprovalAuditRecord): Promise<void>
  resolveApprovalAudit(id: string, update: ResolveApprovalInput): Promise<ApprovalDecisionResult>
  recordApprovalOutcome(
    id: string,
    outcome: ApprovalOutcome,
    summary?: string,
    executedAt?: number,
  ): Promise<ApprovalAuditRecord | undefined>
  getApprovalAudit(id: string): Promise<ApprovalAuditRecord | undefined>
  listApprovalAudits(opts?: ListApprovalsOptions): Promise<ApprovalAuditRecord[]>
  expirePendingApprovals(now?: number): Promise<ApprovalAuditRecord[]>

  // ── Spaces 交互空间（CAS-280 Stage 4，按 userId 严格隔离） ──
  spaceOwner(id: string): Promise<string | null | undefined>
  createSpace(input: CreateSpaceInput): Promise<SpaceRecord>
  getSpace(id: string, expectedUserId: string | null): Promise<SpaceRecord | undefined>
  listSpaces(userId: string | null): Promise<SpaceSummary[]>
  updateSpace(id: string, expectedUserId: string | null, patch: UpdateSpaceInput): Promise<SpaceRecord | undefined>
  deleteSpace(id: string, expectedUserId: string | null): Promise<boolean>
  createSpaceRun(run: SpaceRunRecord): Promise<SpaceRunRecord>
  updateSpaceRun(runId: string, patch: UpdateSpaceRunInput): Promise<SpaceRunRecord | undefined>
  getSpaceRun(runId: string): Promise<SpaceRunRecord | undefined>
  listSpaceRuns(spaceId: string, expectedUserId: string | null, limit?: number): Promise<SpaceRunRecord[]>

  // ── 定时任务 + 条件型 Hook（CAS-280 Stage 4，按 userId 严格隔离） ──
  scheduleOwner(id: string): Promise<string | null | undefined>
  createScheduledTask(input: CreateScheduledTaskInput): Promise<ScheduledTaskRecord>
  getScheduledTask(id: string, expectedUserId: string | null): Promise<ScheduledTaskRecord | undefined>
  listScheduledTasks(userId: string | null): Promise<ScheduledTaskRecord[]>
  listDueScheduledTasks(now?: number): Promise<ScheduledTaskRecord[]>
  updateScheduledTask(
    id: string,
    expectedUserId: string | null,
    patch: UpdateScheduledTaskInput,
  ): Promise<ScheduledTaskRecord | undefined>
  updateScheduledTaskRuntimeState(
    id: string,
    patch: UpdateScheduledTaskRuntimeInput,
  ): Promise<ScheduledTaskRecord | undefined>
  deleteScheduledTask(id: string, expectedUserId: string | null): Promise<boolean>
  createScheduledTaskRun(run: ScheduledTaskRunRecord): Promise<ScheduledTaskRunRecord>
  updateScheduledTaskRun(runId: string, patch: UpdateScheduledTaskRunInput): Promise<ScheduledTaskRunRecord | undefined>
  listScheduledTaskRuns(taskId: string, expectedUserId: string | null, limit?: number): Promise<ScheduledTaskRunRecord[]>
  listRecentScheduledRunsByUser(userId: string | null, limit?: number): Promise<ScheduledTaskRunRecord[]>

  // ── 凭据保险箱（CAS-281 Stage 5，按 userId 严格隔离；存 AES-256-GCM 密文） ──
  listSecrets(userId: string | null): Promise<UserSecretRecord[]>
  putSecret(rec: { id: string; userId: string; name: string; ciphertext: string; now?: number }): Promise<UserSecretRecord>
  getSecret(userId: string | null, name: string): Promise<UserSecretRecord | undefined>
  deleteSecret(userId: string | null, name: string): Promise<boolean>

  // ── L1 文件版本历史（CAS-282 Stage 6；回滚 = 写回某版本内容并生成新版本） ──
  listMemoryFileVersions(userId: string | null, name: MemoryFileName, limit?: number): Promise<MemoryFileVersionRecord[]>
  createMemoryFileVersion(rec: {
    id: string
    userId: string | null
    name: MemoryFileName
    content: string
    source: 'user' | 'agent' | 'rollback'
    now?: number
  }): Promise<MemoryFileVersionRecord>

  close(): Promise<void>
}

/**
 * 完整存储 = 核心 + 商业化(积分/订单,见 commercial/store.ts)。
 * 实现类一次实现两半(共享一个 DB 连接);消费方各拿各的窄视图:
 * index.ts 只用 CoreStore,commercial/ 只用 CommercialStore。
 */
export interface Store extends CoreStore, CommercialStore {}

export async function createStore(): Promise<Store> {
  if (process.env.DATABASE_URL) {
    const { PgStore } = await import('./store-pg.js')
    console.log('store: PostgreSQL(DATABASE_URL 已配)')
    return new PgStore(process.env.DATABASE_URL)
  }
  const { SqliteStore } = await import('./store-sqlite.js')
  console.log('store: SQLite(未配 DATABASE_URL,本地开发模式)')
  return new SqliteStore()
}

// 仅给 sandbox_id 持久化列标记 AGS 地域，事件仍使用原始 ID。
// 历史无前缀记录属于原生 E2B。迁移和回滚都不向另一家供应商发送旧 ID。
function sandboxPrefix(): string {
  if (sandboxProvider() === 'local') return 'local:'
  const domain = process.env.E2B_DOMAIN
  return !process.env.AGENT_RUNTIME_URL && domain?.endsWith('.tencentags.com') ? domain + ':' : ''
}

export function storedSandboxId(id: string): string {
  return sandboxPrefix() + id
}

export function currentSandboxId(stored: string | null | undefined): string | undefined {
  const prefix = sandboxPrefix()
  if (!stored || !stored.startsWith(prefix) || (!prefix && stored.includes(':'))) return
  return stored.slice(prefix.length)
}
