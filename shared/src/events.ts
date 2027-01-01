/**
 * 平台事件模型。
 *
 * 三条不变量，前端所有渲染逻辑都建立在它们之上：
 *
 * 1. **双表示**：`toolUsed` 同时带 `message`（给中间栏的对话气泡，人话）
 *    和 `detail`（给右侧面板的结构化原始数据）。前端永远不用从原始输出反推摘要。
 * 2. **显示与持久化正交**：`noRender` 和 `noPersistent` 是两个独立布尔量。
 *    `liveStatus`（"思考中"）是 noPersistent 但要渲染；某些内部 statusUpdate
 *    是要存但不渲染。混成一个枚举就会在某个组合上卡住。
 * 3. **planUpdate 是全量快照**，不是增量。前端直接替换整个列表，
 *    不需要维护 reducer，也就不会因为丢一条事件而永久错位。
 */

export type AgentStatus = 'running' | 'stopped' | 'failed'
export type ToolStatus = 'running' | 'success' | 'error'
export type PlanTaskStatus = 'todo' | 'doing' | 'done' | 'failed'
export type SandboxStatus = 'starting' | 'running' | 'paused' | 'stopped'
export type SessionKind = 'main' | 'side'

// ── Stage 3：作业注册表 / 审批卡 / 记忆文件类型 ──────────────────────

export type JobStatus =
  | 'queued'
  | 'running'
  | 'steering'
  | 'awaiting_approval'
  | 'stopping'
  | 'completed'
  | 'aborted'
  | 'failed'

export type JobInterruptPoint =
  | 'queued'
  | 'preparing'
  | 'between_turns'
  | 'during_tool'
  | 'awaiting_approval'
  | 'none'

export interface JobSnapshot {
  jobId: string
  sessionId: string
  status: JobStatus
  /** 当前所处阶段的可读摘要（如「执行命令」「思考中」「等待审批」） */
  phase: string
  /** 当前正在执行的工具摘要 */
  currentTool?: string
  /** 当前是否可插话/可中止 */
  interruptible: boolean
  /** 当前可中断点类型 */
  interruptPoint: JobInterruptPoint
  /** 本作业已注入的插话条数 */
  steerCount: number
  /** 等待注入/排队的插话条数 */
  pendingSteers: number
  /** 若处于 awaiting_approval，关联的审批单 ID */
  pendingApprovalId?: string
  /** 任务目标简述（脱敏截断） */
  goalPreview: string
  startedAt: number
  updatedAt: number
  endedAt?: number
}

export type ApprovalCategory =
  | 'delete_file'
  | 'external_send'
  | 'spend_money'
  | 'prod_config'
  | 'circuit_breaker'

export type ApprovalRiskLevel = 'high' | 'critical'

export type ApprovalStatus =
  | 'pending'
  | 'approved'
  | 'denied'
  | 'timed_out'
  | 'aborted'
  | 'circuit_broken'

export type ApprovalOutcome = 'executed_ok' | 'executed_error' | 'blocked'

/** 审批绑定的具体动作规格（换了任何关键参数 specHash 必然变化，旧批准自动失效） */
export interface ApprovalSpec {
  category: ApprovalCategory
  riskLevel: ApprovalRiskLevel
  toolName: string
  action: string
  title: string
  target: string
  paramsSummary: string
  matchedRule: string
  specHash: string
  hardDeny?: boolean
  hardDenyReason?: string
}

/** 持久化可审计审批记录（谁、何时、批了什么、结果） */
export interface ApprovalAuditRecord {
  id: string
  userId?: string
  sessionId: string
  jobId?: string
  toolCallId: string
  category: ApprovalCategory
  riskLevel: ApprovalRiskLevel
  toolName: string
  action: string
  title: string
  target: string
  paramsSummary: string
  specHash: string
  status: ApprovalStatus
  decidedBy?: string
  decisionReason?: string
  outcome?: ApprovalOutcome
  outcomeSummary?: string
  createdAt: number
  expiresAt: number
  decidedAt?: number
  executedAt?: number
}

export interface ApprovalDecisionResult {
  ok: boolean
  code?: 'not_found' | 'already_resolved' | 'expired' | 'spec_mismatch' | 'unauthorized' | 'disabled'
  error?: string
  record?: ApprovalAuditRecord
}

export type MemoryFileName = 'SOUL.md' | 'IDENTITY.md' | 'USER.md' | 'AGENTS.md' | 'MEMORY.md'

export interface MemoryFileEntry {
  name: MemoryFileName
  exists: boolean
  content: string
  size: number
  updatedAt?: number
  template: string
}

/** L1 文件版本元数据（CAS-282；正文经 memory_versions_read 按需取） */
export interface MemoryFileVersionMeta {
  id: string
  name: MemoryFileName
  size: number
  source: 'user' | 'agent' | 'rollback'
  createdAt: number
}

export interface EventBase {
  /** 22 位 nanoid，同时充当客户端续传游标 */
  id: string
  timestamp: number
  /** 存但不显示 */
  noRender?: boolean
  /** 显示但不存盘（如 liveStatus） */
  noPersistent?: boolean
  /** 回指所属计划步骤，中间栏据此天然分组 */
  planStepId?: string
}

// ── 对话 ────────────────────────────────────────────────────────────

/** 跨会话投递来源（旁聊结论发回主聊 / Stage 4 定时或主动任务汇报） */
export interface ChatOrigin {
  kind: 'side_summary' | 'proactive' | 'scheduled'
  sourceSessionId?: string
  sourceTitle?: string
  sourceTaskId?: string
}

export interface ChatEvent extends EventBase {
  /** Controller-generated offer only. Upload always requires an explicit user click. */
  publishFile?: string
  type: 'chat'
  sender: 'user' | 'assistant'
  messageType: 'text'
  content: string
  /** 用户随消息上传的附件。path 是会话工作目录内的相对路径（uploads/...） */
  attachments?: { name: string; path: string; size: number }[]
  /** 跨会话来源标记（如从旁聊一键发回主聊天的摘要卡片） */
  origin?: ChatOrigin
  /** First visible text sample and running token estimate for this reply. */
  stream?: { model?: string; firstAt: number; firstTokens: number; tokens: number }
  /** true = 任务运行中的高优先级插话（steer）消息 */
  steer?: boolean
  /** 关联的运行中作业 ID */
  jobId?: string
}

/** Agent 对当前进展的自述，在计划步骤之间承上启下 */
export interface ExplanationEvent extends EventBase {
  type: 'explanation'
  content: string
  status: 'start' | 'end'
}

// ── 工具 ────────────────────────────────────────────────────────────

export type ToolName = 'terminal' | 'textEditor' | 'browser' | 'search' | 'other'

export interface TerminalDetail {
  action: 'execute'
  /** 终端 tab 的键。持久 shell 落地后恒为 'main'，字段留给未来多 shell 并行 */
  shellId: string
  command: string
  /** append = output 是要追加的增量；replace = 全量覆盖 */
  outputType: 'append' | 'replace'
  /** 保留 ANSI 转义序列，前端直接 write 进 xterm.js */
  output: string[]
  finished: boolean
  exitCode?: number
}

export interface TextEditorDetail {
  action: 'view' | 'create' | 'edit'
  path: string
  content?: string
  oldContent?: string
}

export interface BrowserDetail {
  action: 'navigate' | 'click' | 'input' | 'screenshot'
  url?: string
  title?: string
}

export interface GenericDetail {
  action: string
  payload?: unknown
}

export type ToolDetail =
  | { terminal: TerminalDetail }
  | { textEditor: TextEditorDetail }
  | { browser: BrowserDetail }
  | { other: GenericDetail }

export interface ToolUsedEvent extends EventBase {
  type: 'toolUsed'
  /** 同一次工具调用的所有事件共享它 —— 前端据此就地更新而非追加 */
  actionId: string
  tool: ToolName
  status: ToolStatus
  /** 一句话意图，用户语言。见 agent-runtime/src/translate.ts 的生成策略 */
  brief?: string
  description?: string
  /** 给中间栏 */
  message: { action: string; param?: string }
  /** 给右侧面板 */
  detail?: ToolDetail
  /** 执行耗时毫秒(pi 1.1+ 的 tool_execution_end 带来),只在终态事件上有 */
  durationMs?: number
}

// ── 计划 ────────────────────────────────────────────────────────────

export interface PlanTask {
  title: string
  status: PlanTaskStatus
  startedAt?: number
  endAt?: number
}

/** 全量快照，前端直接替换 */
export interface PlanUpdateEvent extends EventBase {
  type: 'planUpdate'
  tasks: PlanTask[]
}

export interface NewPlanStepEvent extends EventBase {
  type: 'newPlanStep'
  stepId: string
  title: string
}

// ── 状态 ────────────────────────────────────────────────────────────

export interface StatusUpdateEvent extends EventBase {
  type: 'statusUpdate'
  agentStatus: AgentStatus
  brief?: string
  description?: string
  /** 机器可读的分类码（积分拦截等）—— 前端凭它分支，不匹配文案 */
  code?: string
}

/** 高频、易失。noPersistent 恒为 true —— 不污染历史 */
export interface LiveStatusEvent extends EventBase {
  type: 'liveStatus'
  text: string
}

/** 作业注册表状态推送（全量快照，noPersistent=true，供运行状态条实时渲染） */
export interface JobUpdateEvent extends EventBase {
  type: 'jobUpdate'
  job: JobSnapshot
}

/**
 * 审批卡生命周期事件（按 approvalId 原地更新）：
 * pending → approved/denied/timed_out/aborted/circuit_broken → outcome（executed_ok/executed_error/blocked）。
 * 持久化到事件流，刷新页面后仍可查看待处理审批卡及历史审批结论。
 */
export interface ApprovalUpdateEvent extends EventBase {
  type: 'approvalUpdate'
  approvalId: string
  jobId?: string
  toolCallId: string
  spec: ApprovalSpec
  status: ApprovalStatus
  expiresAt: number
  decidedBy?: string
  decisionReason?: string
  decidedAt?: number
  outcome?: ApprovalOutcome
  outcomeSummary?: string
  executedAt?: number
}

export interface SandboxUpdateEvent extends EventBase {
  type: 'sandboxUpdate'
  sandboxId: string
  /** paused = 休眠（快照保留，不计费），下次活跃时恢复，文件和进程状态都在 */
  status: SandboxStatus
  /** 浏览器直连沙箱，控制面不中转视频流 */
  vncUrl?: string
  webRTCUrl?: string
  /** true = 一用户一共享沙箱（同一用户所有会话共用这台电脑） */
  shared?: boolean
}

/**
 * 一次 agent 运行（pi agent_end）的用量汇总 —— 成本计量的唯一数据源。
 * noRender：不在消息流占位置；但要持久化，扣费对账靠它。
 * 数值是本轮新增（pi 的 messages 是 turn 级的，不是累积），可直接求和。
 */
export interface UsageReportEvent extends EventBase {
  type: 'usageReport'
  model?: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  /** 美元。pi 按模型价目表算的真实成本（usage.cost.total 之和） */
  costUsd: number
  /**
   * 这一轮实际扣的积分 —— socket-server 广播前按当时倍率换算填入，
   * 随事件持久化。前端展示一律用这个快照，不自己换算（倍率可调，
   * 历史事件必须反映扣费那一刻的真实数字）
   */
  credits?: number
}

export type AgentEvent =
  | ChatEvent
  | ExplanationEvent
  | ToolUsedEvent
  | PlanUpdateEvent
  | NewPlanStepEvent
  | StatusUpdateEvent
  | LiveStatusEvent
  | JobUpdateEvent
  | ApprovalUpdateEvent
  | SandboxUpdateEvent
  | UsageReportEvent

export type AgentEventType = AgentEvent['type']

// ── 沙箱日志（CAS-281 Stage 5 日志回传） ─────────────────────────────

/**
 * 一行沙箱日志。src='pi' 来自 pi 子进程 stderr；src='runtime' 来自
 * agent-runtime 生命周期事件（spawn/exit/自愈/扩展报错）。
 * 经 runtime WS 的 log_batch / logs_snapshot 帧与控制面 logs_update 广播流转，
 * 不进 AgentEvent 事件流、不持久化 —— 排障「最近窗口」，不是审计事实来源。
 */
export interface LogLine {
  ts: number
  src: 'pi' | 'runtime'
  line: string
}

// ── 会话 ────────────────────────────────────────────────────────────

export interface SessionSummary {
  id: string
  /** 会话类型：main（每用户唯一主聊天）| side（旁聊专题线程）；MAIN_SIDE_CHAT=0 时省略 */
  kind?: SessionKind
  title: string
  createdAt: number
  updatedAt: number
  /** 最近实质活跃时间（对话/工具/发回摘要），侧栏排序依据；缺省回退 updatedAt */
  lastActivity: number
  agentStatus: AgentStatus
  sandboxId?: string
  /** 共享沙箱模式下的用户沙箱行 ID（引用 user_sandboxes.id） */
  userSandboxId?: string
  /** 是否处于共享沙箱模式（UI 据此提示「同一台电脑」与删除确认文案） */
  sandboxShared?: boolean
  /** 共享沙箱当前状态（用于跨会话实时感知） */
  sandboxStatus?: SandboxStatus
  /** 置顶时间（ms epoch）；未置顶没有此字段。列表按 置顶优先 + lastActivity 排序 */
  pinnedAt?: number
  /** 置顶布尔便捷位（与 pinnedAt 同步） */
  pinned?: boolean
  /** 归档时间（ms epoch）；未归档没有此字段；main 不可归档 */
  archivedAt?: number
  /** 归档布尔便捷位（与 archivedAt 同步） */
  archived?: boolean
  /** 持久化主聊天保护位（即使 MAIN_SIDE_CHAT=0 仍不可删除/归档，防回滚期误删主聊） */
  protected?: boolean
}

/** 跨聊关键词搜索命中项（点击直接跳转会话并定位消息） */
export interface SearchHit {
  sessionId: string
  sessionTitle: string
  sessionKind: SessionKind
  archived: boolean
  /** 命中的消息事件 ID（仅命中会话标题时省略） */
  eventId?: string
  sender?: 'user' | 'assistant'
  /** 包含关键词上下文的摘录 */
  snippet: string
  timestamp: number
}

/** 旁聊结论发回主聊天的返回结果 */
export interface SendToMainResult {
  ok: boolean
  mainSessionId?: string
  eventId?: string
  summary?: string
  error?: string
}

/** 控制面运行时特性开关（前端据此无重建适配回滚） */
export interface ServerFeatures {
  insights?: boolean
  learning?: boolean
  /** Test-site evolution summaries and topic suggestions. */
  evolution?: boolean
  sharedSandbox: boolean
  mainSideChat: boolean
  /** Stage 3：统一事件队列 + 作业注册表 + 插话状态条 */
  steerControlPlane?: boolean
  /** Stage 3：危险动作确定性审批卡 + 熔断 + 审计 */
  approvalGate?: boolean
  /** Stage 3：共享 home 记忆与人格文件（SOUL/USER/MEMORY） */
  memoryFiles?: boolean
  /** Stage 4：Spaces 交互式 HTML 空间（任务生产者 + 结果邮箱） */
  spaces?: boolean
  /** Stage 4：定时任务 + 条件型 Hook + 主动汇报（今昔对比） */
  scheduler?: boolean
  /** Stage 6：宪法分层 + Prompt 组装流水线（L0→L1→技能目录→L2，哈希缓存 + 预算截断 + 冲突隔离） */
  promptPipeline?: boolean
}

// ── 传输封装 ────────────────────────────────────────────────────────

/** 事件在 Socket.IO 上的信封 */
export interface EventEnvelope {
  sessionId: string
  event: AgentEvent
}

/** 客户端 join_session 的入参 —— lastMessageId 是续传游标 */
export interface JoinSessionPayload {
  sessionId: string
  lastMessageId?: string
}

export interface JoinSessionAck {
  sessionId: string
  events: AgentEvent[]
  session: SessionSummary
  /** 若当前会话存在运行中作业，随 join 立即下发状态快照 */
  activeJob?: JobSnapshot | null
  /** 拒绝原因（不存在/无权访问）。有 error 时 events 为空 */
  error?: string
}

export function isPersistent(e: AgentEvent): boolean {
  return e.noPersistent !== true
}
