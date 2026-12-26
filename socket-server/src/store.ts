import type { AgentEvent, SandboxStatus, SessionSummary } from '@cassia/shared'
import type { CommercialStore } from './commercial/store.js'

/**
 * 开放模式（无登录用户）下，所有会话共享这一个逻辑 user_sandboxes.id。
 * 鉴权模式下 id = InsForge userId（UUID）。
 */
export const DEFAULT_USER_SANDBOX_ID = 'default'

/**
 * 共享沙箱开关（一用户一沙箱）。
 * 默认开启；设 SHARED_SANDBOX=0 / false / off 立即回退「一 session 一沙箱」。
 */
export function isSharedSandbox(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.SHARED_SANDBOX?.trim().toLowerCase()
  if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'no') return false
  return true
}

/** 归一化的 user_sandboxes.id：鉴权模式是 userId，开放模式是 'default' */
export function userSandboxKey(userId?: string | null): string {
  return userId?.trim() || DEFAULT_USER_SANDBOX_ID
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
  createSession(title?: string, userId?: string): Promise<SessionSummary>
  getSession(id: string): Promise<SessionSummary | undefined>
  /** userId 传了只列自己的;undefined(开放模式)列全部 */
  listSessions(userId?: string): Promise<SessionSummary[]>
  append(sessionId: string, event: AgentEvent): void
  /** 游标续传:返回 lastMessageId 之后的事件;游标未知则返回全部 */
  eventsSince(sessionId: string, lastMessageId?: string): Promise<AgentEvent[]>
  renameSession(id: string, title: string): Promise<void>
  /** 置顶/取消置顶。置顶用时间戳而不是布尔 —— 同一批置顶的也要有先后 */
  setPinned(id: string, pinned: boolean): Promise<void>
  /** 删会话;事件随外键级联删除 */
  deleteSession(id: string): Promise<void>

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
