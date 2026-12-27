// ── 商业化存储:钱包 / 流水 / 订单 ────────────────────────────────────
//
// 这是 CommercialStore —— Store 的商业化一半(会话/事件那半在
// ../store.ts 的 CoreStore)。拆开的理由:主链路不该知道积分表的存在,
// 换掉整个商业化方案时这个文件跟着 commercial/ 一起走。
//
// 物理上两个实现(SQLite/PG)仍是一个类、一个库 —— 共享连接池,
// 拆成两个类各连一次库是为解耦付的真成本,不值。边界画在类型上:
// commercial/ 只看得见 CommercialStore,index.ts 只看得见 CoreStore。

export interface WalletInfo {
  balance: number
  grantedTrial: boolean
}

export type UsageRecordType = 'llm_turn' | 'sandbox_runtime'

export interface UsageCharge {
  sessionId: string
  userId: string
  sandboxId?: string
  model?: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  /** 美元(pi 价目表),落库时换算成 micros */
  costUsd: number
  /** 已按倍率换算好的积分(换算规则在 credits.ts,store 只管记账) */
  credits: number
}

/**
 * 用户级沙箱运行时长计量（按 user 计一份，不按 session 重复计）。
 * session_id 为空；credits=0 表示成本由模型倍率统一覆盖，credits>0 时同事务扣钱包。
 */
export interface SandboxUsageCharge {
  userId?: string | null
  sandboxId: string
  runtimeMs: number
  costUsd: number
  credits: number
}

export interface UserSandboxUsageSummary {
  totalRuntimeMs: number
  totalCostMicros: number
  totalCredits: number
}

/** 用户级 LLM 用量汇总（成本看板，与 usage_records record_type='llm_turn' 对账） */
export interface UserLlmUsageSummary {
  turns: number
  totalInputTokens: number
  totalOutputTokens: number
  totalCostMicros: number
  totalCredits: number
}

/** 一条用量记录（成本看板最近流水视图） */
export interface UsageRecordEntry {
  id: string
  recordType: UsageRecordType
  sessionId: string | null
  sandboxId?: string
  sandboxRuntimeMs: number
  model?: string
  inputTokens: number
  outputTokens: number
  costMicros: number
  creditsCharged: number
  createdAt: number
}

export interface LedgerEntry {
  id: string
  delta: number
  reason: 'trial' | 'purchase' | 'usage' | 'adjust'
  ref: string | null
  balanceAfter: number
  createdAt: number
}

export interface CreditOrder {
  id: string
  userId: string
  waffoOrderId?: string
  productId: string
  pack: string
  amount: string
  credits: number
  status: 'pending' | 'completed' | 'failed'
  createdAt: number
}

/**
 * 积分写入的幂等约定(两个实现都必须遵守):
 * - 入账类(trial / purchase / adjust)以 (user_id, reason, ref) 唯一,
 *   同一个 ref 重放不二次入账
 * - 每次余额变动必须同事务写 credit_ledger + 更新 wallets,
 *   ledger 是事实来源,balance 是物化缓存
 * - 扣费允许透支到负数(turn 结束才知道成本),拦截在发消息前做
 */
export interface CommercialStore {
  /** 建档(幂等);首次会发 trialCredits 试用积分(也只发这一次)。返回当前余额 */
  ensureWallet(userId: string, trialCredits: number): Promise<number>
  getBalance(userId: string): Promise<number>
  /** 扣一轮用量(usage_records + ledger + wallet 原子落账)。返回扣后余额 */
  chargeUsage(rec: UsageCharge): Promise<number>
  /**
   * 只记一轮 LLM 用量不写钱包（开放模式对账用，credits 记 0）。
   * 与 chargeUsage 同一张 usage_records 表，看板口径一致。
   */
  recordLlmUsage(rec: Omit<UsageCharge, 'credits'> & { credits?: number }): Promise<void>
  /** 记录一条用户级沙箱运行时长用量；若 credits > 0 且存在真实 userId，原子扣费并返回扣后余额 */
  recordSandboxUsage(rec: SandboxUsageCharge): Promise<number | null>
  /** 汇总用户级沙箱计量（供成本看板与对账） */
  sumUserSandboxUsage(userId?: string | null): Promise<UserSandboxUsageSummary>
  /** 汇总用户级 LLM 计量（成本看板） */
  sumUserLlmUsage(userId: string): Promise<UserLlmUsageSummary>
  /** 最近用量记录（成本看板流水视图，两种类型混在一起按时间倒序） */
  listUserUsageRecords(userId: string, limit?: number): Promise<UsageRecordEntry[]>
  /** 某会话累计已扣积分(会话预算用，仅统计 llm_turn) */
  sumSessionCredits(sessionId: string): Promise<number>
  recentLedger(userId: string, limit?: number): Promise<LedgerEntry[]>
  createOrder(o: CreditOrder): Promise<void>
  /** webhook 入账。已处理过(非 pending)返回 false —— webhook 重放安全;
   *  成功返回属主与最新余额(推送 wallet_update 用) */
  completeOrder(orderId: string, waffoOrderId: string): Promise<{ userId: string; balance: number } | false>
  failOrder(orderId: string): Promise<void>
  /** 直接入账(运营调整 / e2e 后门)。ref 必须调用方给足唯一性 */
  grantCredits(userId: string, credits: number, ref: string): Promise<number>
}
