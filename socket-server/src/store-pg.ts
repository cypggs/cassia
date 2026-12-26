import pg from 'pg'
import { nid } from '@cassia/shared'
import type { AgentEvent, SandboxStatus, SessionSummary } from '@cassia/shared'
import {
  currentSandboxId,
  isSharedSandbox,
  storedSandboxId,
  userSandboxKey,
  type Store,
  type UpsertUserSandboxInput,
  type UserSandboxRecord,
} from './store.js'
import type {
  CreditOrder,
  LedgerEntry,
  SandboxUsageCharge,
  UsageCharge,
  UserSandboxUsageSummary,
} from './commercial/store.js'

/**
 * 生产存储：InsForge PostgreSQL（表结构见 migrations/）。
 *
 * 与 SQLite 实现的语义对齐点：
 *   - **append 保持同步外观**。调用方（事件管线）不等它 —— 写入进内存队列
 *     串行执行，次序 = 到达次序（游标语义依赖这个）。失败只记日志：
 *     事件已经广播给在线客户端了，写库失败不该炸掉实时链路。
 *   - **eventsSince 游标**：SQLite 用 (ts, rowid)，这里用 (ts, seq)
 *     （seq 是 identity 列）。游标不存在同样退化成全量。
 *   - **user_sandboxes**：一用户一行，id = user_id::text（开放模式 'default'，user_id = NULL）。
 *   - user_id 是 uuid 列（references auth.users），开放模式写 NULL。
 *
 * 连接是 service 级（postgres 角色，RLS 不生效）—— 属主隔离的强制点
 * 仍在应用层（owns / guardHttp），RLS 只管 PostgREST 直连。
 */

export class PgStore implements Store {
  private pool: pg.Pool
  /** 写入串行队列：保序 + 背压内聚在一处 */
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(connectionString: string, poolOverride?: pg.Pool) {
    this.pool =
      poolOverride ??
      new pg.Pool({
        connectionString,
        max: 4,
        keepAlive: true,
        ssl: { rejectUnauthorized: false },
      })
  }

  async sessionOwner(id: string): Promise<string | null | undefined> {
    const { rows } = await this.pool.query('SELECT user_id FROM sessions WHERE id = $1', [id])
    if (!rows.length) return undefined
    return rows[0].user_id
  }

  private async ensureUserSandboxRow(userId?: string | null, now = Date.now()): Promise<string> {
    const key = userSandboxKey(userId)
    const realUserId = userId?.trim() || null
    await this.pool.query(
      `INSERT INTO user_sandboxes
         (id, user_id, sandbox_id, status, template, created_at, last_active_at, total_runtime_ms, active_since)
       VALUES ($1, $2, NULL, 'stopped', NULL, $3, $4, 0, NULL)
       ON CONFLICT (id) DO NOTHING`,
      [key, realUserId, now, now],
    )
    return key
  }

  async createSession(title = '新任务', userId?: string): Promise<SessionSummary> {
    const now = Date.now()
    const shared = isSharedSandbox()
    const userSandboxId = shared ? await this.ensureUserSandboxRow(userId, now) : null
    const existingSbx = shared && userSandboxId ? await this.getUserSandbox(userId) : undefined
    const summary: SessionSummary = {
      id: nid(),
      title,
      createdAt: now,
      updatedAt: now,
      agentStatus: 'stopped',
      ...(shared
        ? {
            sandboxId: existingSbx?.sandboxId,
            userSandboxId: userSandboxId ?? undefined,
            sandboxShared: true,
            sandboxStatus: existingSbx?.status,
          }
        : { sandboxShared: false }),
    }
    await this.pool.query(
      'INSERT INTO sessions (id, title, created_at, updated_at, agent_status, user_id, user_sandbox_id) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [summary.id, title, now, now, 'stopped', userId ?? null, userSandboxId],
    )
    return summary
  }

  async getSession(id: string): Promise<SessionSummary | undefined> {
    const { rows } = await this.pool.query(
      `SELECT s.*, us.sandbox_id AS user_sbx_id, us.status AS user_sbx_status
       FROM sessions s
       LEFT JOIN user_sandboxes us ON us.id = s.user_sandbox_id
       WHERE s.id = $1`,
      [id],
    )
    return rows.length ? toSummary(rows[0]) : undefined
  }

  /** userId 传了就只列自己的；undefined（开放模式）列全部，与 SQLite 版一致。
   *  排序：置顶优先，其余按最近活跃。 */
  async listSessions(userId?: string): Promise<SessionSummary[]> {
    const base = `SELECT s.*, us.sandbox_id AS user_sbx_id, us.status AS user_sbx_status
                  FROM sessions s
                  LEFT JOIN user_sandboxes us ON us.id = s.user_sandbox_id`
    const order = 'ORDER BY (s.pinned_at IS NULL), s.updated_at DESC'
    const { rows } = userId
      ? await this.pool.query(`${base} WHERE s.user_id = $1 ${order}`, [userId])
      : await this.pool.query(`${base} ${order}`)
    return rows.map(toSummary)
  }

  append(sessionId: string, event: AgentEvent): void {
    this.writeQueue = this.writeQueue
      .then(() => this.doAppend(sessionId, event))
      .catch((e) => console.error(`[store] append 失败（session=${sessionId} event=${event.id}）:`, e))
  }

  private async doAppend(sessionId: string, event: AgentEvent): Promise<void> {
    const updates: string[] = ['updated_at = $2']
    const params: unknown[] = [sessionId, event.timestamp]
    let n = 2

    if (event.type === 'statusUpdate') {
      updates.push(`agent_status = $${++n}`)
      params.push(event.agentStatus)
    }
    if (event.type === 'sandboxUpdate') {
      const shared = event.shared ?? isSharedSandbox()
      if (shared) {
        const ownerRes = await this.pool.query('SELECT user_id FROM sessions WHERE id = $1', [sessionId])
        if (ownerRes.rows.length) {
          const ownerId = ownerRes.rows[0].user_id as string | null
          const key = await this.ensureUserSandboxRow(ownerId, event.timestamp)
          await this.pool.query(
            `UPDATE user_sandboxes
             SET sandbox_id = $2, status = $3, last_active_at = $4
             WHERE id = $1`,
            [key, storedSandboxId(event.sandboxId), event.status, event.timestamp],
          )
          updates.push(`user_sandbox_id = $${++n}`)
          params.push(key)
        }
      } else {
        updates.push(`sandbox_id = $${++n}`)
        params.push(storedSandboxId(event.sandboxId))
      }
    }
    // 首条用户消息当标题
    if (event.type === 'chat' && event.sender === 'user') {
      updates.push(`title = CASE WHEN title = '新任务' THEN $${++n} ELSE title END`)
      params.push(event.content.slice(0, 40))
    }
    await this.pool.query(`UPDATE sessions SET ${updates.join(', ')} WHERE id = $1`, params)

    if (event.noPersistent) return

    // 同 id 就地更新（流式消息、工具进展）
    await this.pool.query(
      'INSERT INTO events (id, session_id, ts, payload) VALUES ($1, $2, $3, $4) ' +
        'ON CONFLICT(id) DO UPDATE SET ts = excluded.ts, payload = excluded.payload',
      [event.id, sessionId, event.timestamp, JSON.stringify(event)],
    )
  }

  /** 游标续传：返回 lastMessageId 之后的事件；游标未知则返回全部 */
  async eventsSince(sessionId: string, lastMessageId?: string): Promise<AgentEvent[]> {
    if (!lastMessageId) {
      const { rows } = await this.pool.query(
        'SELECT payload FROM events WHERE session_id = $1 ORDER BY ts, seq',
        [sessionId],
      )
      return rows.map((r) => r.payload as AgentEvent)
    }
    const { rows } = await this.pool.query(
      `SELECT payload FROM events WHERE session_id = $1 AND (ts, seq) > (
         SELECT ts, seq FROM events WHERE id = $2 AND session_id = $1
       ) ORDER BY ts, seq`,
      [sessionId, lastMessageId],
    )
    if (rows.length === 0) {
      const total = await this.pool.query(
        'SELECT COUNT(*)::int AS n FROM events WHERE session_id = $1',
        [sessionId],
      )
      if (total.rows[0].n > 0) return this.eventsSince(sessionId)
    }
    return rows.map((r) => r.payload as AgentEvent)
  }

  async close(): Promise<void> {
    await this.writeQueue.catch(() => {})
    await this.pool.end()
  }

  async renameSession(id: string, title: string): Promise<void> {
    await this.pool.query('UPDATE sessions SET title = $2 WHERE id = $1', [id, title])
  }

  async setPinned(id: string, pinned: boolean): Promise<void> {
    await this.pool.query('UPDATE sessions SET pinned_at = $2 WHERE id = $1', [
      id,
      pinned ? Date.now() : null,
    ])
  }

  /** events 外键是 ON DELETE CASCADE，删会话一行就够 */
  async deleteSession(id: string): Promise<void> {
    await this.pool.query('DELETE FROM sessions WHERE id = $1', [id])
  }

  // ── 一用户一沙箱（user_sandboxes） ──

  async getUserSandbox(userId?: string | null): Promise<UserSandboxRecord | undefined> {
    const key = userSandboxKey(userId)
    const { rows } = await this.pool.query('SELECT * FROM user_sandboxes WHERE id = $1', [key])
    return rows.length ? toUserSandbox(rows[0]) : undefined
  }

  async upsertUserSandbox(input: UpsertUserSandboxInput): Promise<UserSandboxRecord> {
    const now = input.now ?? Date.now()
    const key = userSandboxKey(input.userId)
    const realUserId = input.userId?.trim() || null

    return this.tx(async (q) => {
      const cur = await q('SELECT * FROM user_sandboxes WHERE id = $1 FOR UPDATE', [key])
      const existing = cur.rows[0] as UserSandboxRow | undefined

      const nextSandboxId =
        input.sandboxId === undefined
          ? (existing?.sandbox_id ?? null)
          : input.sandboxId === null
            ? null
            : storedSandboxId(input.sandboxId)
      const nextTemplate = input.template ?? existing?.template ?? null

      let totalRuntimeMs = existing ? num(existing.total_runtime_ms) : 0
      let activeSince = existing?.active_since == null ? null : num(existing.active_since)

      if (input.status === 'running') {
        if (input.resetActiveSince || activeSince == null) activeSince = now
      } else if (input.status === 'paused' || input.status === 'stopped') {
        if (activeSince != null) {
          totalRuntimeMs += Math.max(0, now - activeSince)
          activeSince = null
        }
      }

      if (!existing) {
        const ins = await q(
          `INSERT INTO user_sandboxes
             (id, user_id, sandbox_id, status, template, created_at, last_active_at, total_runtime_ms, active_since)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           RETURNING *`,
          [key, realUserId, nextSandboxId, input.status, nextTemplate, now, now, totalRuntimeMs, activeSince],
        )
        return toUserSandbox(ins.rows[0])
      }
      const upd = await q(
        `UPDATE user_sandboxes
         SET sandbox_id = $2, status = $3, template = $4, last_active_at = $5, total_runtime_ms = $6, active_since = $7
         WHERE id = $1
         RETURNING *`,
        [key, nextSandboxId, input.status, nextTemplate, now, totalRuntimeMs, activeSince],
      )
      return toUserSandbox(upd.rows[0])
    })
  }

  async touchUserSandbox(userId?: string | null, now = Date.now()): Promise<void> {
    const key = userSandboxKey(userId)
    await this.pool.query('UPDATE user_sandboxes SET last_active_at = $2 WHERE id = $1', [key, now])
  }

  async flushUserSandboxRuntime(
    userId?: string | null,
    nextStatus?: SandboxStatus,
    now = Date.now(),
  ): Promise<{ prevTotalMs: number; deltaMs: number; record?: UserSandboxRecord }> {
    const key = userSandboxKey(userId)
    return this.tx(async (q) => {
      const cur = await q('SELECT * FROM user_sandboxes WHERE id = $1 FOR UPDATE', [key])
      if (!cur.rows.length) return { prevTotalMs: 0, deltaMs: 0 }
      const row = cur.rows[0] as UserSandboxRow
      const prevTotalMs = num(row.total_runtime_ms)
      const activeSince = row.active_since == null ? null : num(row.active_since)
      const deltaMs = activeSince != null ? Math.max(0, now - activeSince) : 0
      const finalStatus = nextStatus ?? row.status
      const nextActiveSince = finalStatus === 'running' ? now : null
      const nextTotal = prevTotalMs + deltaMs
      const upd = await q(
        `UPDATE user_sandboxes
         SET status = $2, last_active_at = $3, total_runtime_ms = $4, active_since = $5
         WHERE id = $1
         RETURNING *`,
        [key, finalStatus, now, nextTotal, nextActiveSince],
      )
      return { prevTotalMs, deltaMs, record: toUserSandbox(upd.rows[0]) }
    })
  }

  async linkSessionSandbox(sessionId: string, userId?: string | null): Promise<void> {
    const key = await this.ensureUserSandboxRow(userId)
    await this.pool.query('UPDATE sessions SET user_sandbox_id = $2 WHERE id = $1', [sessionId, key])
  }

  async listUserSandboxes(): Promise<UserSandboxRecord[]> {
    const { rows } = await this.pool.query('SELECT * FROM user_sandboxes ORDER BY last_active_at DESC')
    return rows.map(toUserSandbox)
  }

  async migrateLegacySandboxes(): Promise<{ migratedUsers: number; linkedSessions: number }> {
    return this.tx(async (q) => {
      const ins = await q(`
        INSERT INTO user_sandboxes (id, user_id, sandbox_id, status, template, created_at, last_active_at, total_runtime_ms, active_since)
        SELECT DISTINCT ON (COALESCE(user_id::text, 'default'))
          COALESCE(user_id::text, 'default') AS id,
          user_id,
          sandbox_id,
          CASE WHEN sandbox_id IS NOT NULL THEN 'paused' ELSE 'stopped' END AS status,
          NULL AS template,
          created_at,
          updated_at AS last_active_at,
          0 AS total_runtime_ms,
          NULL AS active_since
        FROM sessions
        ORDER BY COALESCE(user_id::text, 'default'), (sandbox_id IS NULL), updated_at DESC
        ON CONFLICT (id) DO NOTHING
      `)
      const upd = await q(`
        UPDATE sessions s
        SET user_sandbox_id = COALESCE(s.user_id::text, 'default')
        WHERE s.user_sandbox_id IS NULL
          AND EXISTS (SELECT 1 FROM user_sandboxes u WHERE u.id = COALESCE(s.user_id::text, 'default'))
      `)
      return { migratedUsers: ins.rowCount ?? 0, linkedSessions: upd.rowCount ?? 0 }
    })
  }

  // ── 积分（幂等约定见 store.ts；多步写入全走事务） ──

  private async tx<T>(fn: (q: (sql: string, params?: unknown[]) => Promise<pg.QueryResult>) => Promise<T>): Promise<T> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const out = await fn((sql, params) => client.query(sql, params as never[]))
      await client.query('COMMIT')
      return out
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {})
      throw e
    } finally {
      client.release()
    }
  }

  async ensureWallet(userId: string, trialCredits: number): Promise<number> {
    const now = Date.now()
    return this.tx(async (q) => {
      await q(
        'INSERT INTO wallets (user_id, balance, granted_trial, updated_at) VALUES ($1, 0, false, $2) ON CONFLICT (user_id) DO NOTHING',
        [userId, now],
      )
      if (trialCredits > 0) {
        const r = await q(
          'UPDATE wallets SET granted_trial = true, balance = balance + $2, updated_at = $3 WHERE user_id = $1 AND granted_trial = false RETURNING balance',
          [userId, trialCredits, now],
        )
        if (r.rows.length) {
          await q(
            'INSERT INTO credit_ledger (id, user_id, delta, reason, ref, balance_after, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING',
            [nid(), userId, trialCredits, 'trial', 'signup', num(r.rows[0].balance), now],
          )
        }
      }
      const b = await q('SELECT balance FROM wallets WHERE user_id = $1', [userId])
      return num(b.rows[0].balance)
    })
  }

  async getBalance(userId: string): Promise<number> {
    const { rows } = await this.pool.query('SELECT balance FROM wallets WHERE user_id = $1', [userId])
    return rows.length ? num(rows[0].balance) : 0
  }

  async chargeUsage(rec: UsageCharge): Promise<number> {
    const now = Date.now()
    const id = nid()
    return this.tx(async (q) => {
      await q(
        'INSERT INTO wallets (user_id, balance, granted_trial, updated_at) VALUES ($1, 0, false, $2) ON CONFLICT (user_id) DO NOTHING',
        [rec.userId, now],
      )
      await q(
        `INSERT INTO usage_records (id, user_id, session_id, record_type, sandbox_id, sandbox_runtime_ms,
           model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
           cost_micros, credits_charged, created_at)
         VALUES ($1, $2, $3, 'llm_turn', $4, 0, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          id, rec.userId, rec.sessionId, rec.sandboxId ?? null, rec.model ?? null,
          rec.input, rec.output, rec.cacheRead, rec.cacheWrite,
          Math.round(rec.costUsd * 1e6), rec.credits, now,
        ],
      )
      const r = await q(
        'UPDATE wallets SET balance = balance - $2, updated_at = $3 WHERE user_id = $1 RETURNING balance',
        [rec.userId, rec.credits, now],
      )
      const balance = num(r.rows[0].balance)
      await q(
        'INSERT INTO credit_ledger (id, user_id, delta, reason, ref, balance_after, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        [nid(), rec.userId, -rec.credits, 'usage', id, balance, now],
      )
      return balance
    })
  }

  async recordSandboxUsage(rec: SandboxUsageCharge): Promise<number | null> {
    if (rec.runtimeMs <= 0) return null
    // PG 的 usage_records.user_id 外键指向 auth.users(id)，开放模式无真实 UUID 时
    // 时长已累计在 user_sandboxes.total_runtime_ms，不写 usage_records
    if (!rec.userId) return null
    const now = Date.now()
    const id = nid()
    return this.tx(async (q) => {
      await q(
        `INSERT INTO usage_records (id, user_id, session_id, record_type, sandbox_id, sandbox_runtime_ms,
           model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
           cost_micros, credits_charged, created_at)
         VALUES ($1, $2, NULL, 'sandbox_runtime', $3, $4, NULL, 0, 0, 0, 0, $5, $6, $7)`,
        [id, rec.userId, rec.sandboxId, rec.runtimeMs, Math.round(rec.costUsd * 1e6), rec.credits, now],
      )
      if (rec.credits <= 0) return null
      await q(
        'INSERT INTO wallets (user_id, balance, granted_trial, updated_at) VALUES ($1, 0, false, $2) ON CONFLICT (user_id) DO NOTHING',
        [rec.userId, now],
      )
      const r = await q(
        'UPDATE wallets SET balance = balance - $2, updated_at = $3 WHERE user_id = $1 RETURNING balance',
        [rec.userId, rec.credits, now],
      )
      const balance = num(r.rows[0].balance)
      await q(
        'INSERT INTO credit_ledger (id, user_id, delta, reason, ref, balance_after, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        [nid(), rec.userId, -rec.credits, 'usage', id, balance, now],
      )
      return balance
    })
  }

  async sumUserSandboxUsage(userId?: string | null): Promise<UserSandboxUsageSummary> {
    if (!userId) {
      const sbx = await this.getUserSandbox(undefined)
      return { totalRuntimeMs: sbx?.totalRuntimeMs ?? 0, totalCostMicros: 0, totalCredits: 0 }
    }
    const { rows } = await this.pool.query(
      `SELECT
         COALESCE(SUM(sandbox_runtime_ms), 0) AS total_runtime_ms,
         COALESCE(SUM(cost_micros), 0) AS total_cost_micros,
         COALESCE(SUM(credits_charged), 0) AS total_credits
       FROM usage_records
       WHERE user_id = $1 AND record_type = 'sandbox_runtime'`,
      [userId],
    )
    return {
      totalRuntimeMs: num(rows[0].total_runtime_ms),
      totalCostMicros: num(rows[0].total_cost_micros),
      totalCredits: num(rows[0].total_credits),
    }
  }

  async sumSessionCredits(sessionId: string): Promise<number> {
    const { rows } = await this.pool.query(
      "SELECT COALESCE(SUM(credits_charged), 0) AS total FROM usage_records WHERE session_id = $1 AND record_type = 'llm_turn'",
      [sessionId],
    )
    return num(rows[0].total)
  }

  async recentLedger(userId: string, limit = 20): Promise<LedgerEntry[]> {
    const { rows } = await this.pool.query(
      'SELECT * FROM credit_ledger WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2',
      [userId, limit],
    )
    return rows.map((r) => ({
      id: r.id,
      delta: num(r.delta),
      reason: r.reason,
      ref: r.ref,
      balanceAfter: num(r.balance_after),
      createdAt: num(r.created_at),
    }))
  }

  async createOrder(o: CreditOrder): Promise<void> {
    await this.pool.query(
      'INSERT INTO orders (id, user_id, product_id, pack, amount, credits, status, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      [o.id, o.userId, o.productId, o.pack, o.amount, o.credits, 'pending', o.createdAt],
    )
  }

  async completeOrder(orderId: string, waffoOrderId: string): Promise<{ userId: string; balance: number } | false> {
    const now = Date.now()
    return this.tx(async (q) => {
      const o = await q(
        "UPDATE orders SET status = 'completed', waffo_order_id = $2, completed_at = $3 WHERE id = $1 AND status = 'pending' RETURNING user_id, credits",
        [orderId, waffoOrderId, now],
      )
      if (!o.rows.length) return false
      const { user_id: userId, credits } = o.rows[0]
      await q(
        'INSERT INTO wallets (user_id, balance, granted_trial, updated_at) VALUES ($1, 0, false, $2) ON CONFLICT (user_id) DO NOTHING',
        [userId, now],
      )
      const w = await q(
        'UPDATE wallets SET balance = balance + $2, updated_at = $3 WHERE user_id = $1 RETURNING balance',
        [userId, num(credits), now],
      )
      await q(
        'INSERT INTO credit_ledger (id, user_id, delta, reason, ref, balance_after, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING',
        [nid(), userId, num(credits), 'purchase', orderId, num(w.rows[0].balance), now],
      )
      return { userId, balance: num(w.rows[0].balance) }
    })
  }

  async failOrder(orderId: string): Promise<void> {
    await this.pool.query("UPDATE orders SET status = 'failed' WHERE id = $1 AND status = 'pending'", [orderId])
  }

  async grantCredits(userId: string, credits: number, ref: string): Promise<number> {
    const now = Date.now()
    return this.tx(async (q) => {
      await q(
        'INSERT INTO wallets (user_id, balance, granted_trial, updated_at) VALUES ($1, 0, false, $2) ON CONFLICT (user_id) DO NOTHING',
        [userId, now],
      )
      const w = await q(
        'UPDATE wallets SET balance = balance + $2, updated_at = $3 WHERE user_id = $1 RETURNING balance',
        [userId, credits, now],
      )
      const balance = num(w.rows[0].balance)
      await q(
        'INSERT INTO credit_ledger (id, user_id, delta, reason, ref, balance_after, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING',
        [nid(), userId, credits, 'adjust', ref, balance, now],
      )
      return balance
    })
  }
}

/** pg 把 bigint 返回成字符串 —— 统一在这转 number */
function num(v: unknown): number {
  return Number(v)
}

interface SessionRow {
  id: string
  title: string
  created_at: string | number
  updated_at: string | number
  agent_status: SessionSummary['agentStatus']
  sandbox_id: string | null
  pinned_at: string | number | null
  user_sandbox_id: string | null
  user_sbx_id: string | null
  user_sbx_status: SandboxStatus | null
}

interface UserSandboxRow {
  id: string
  user_id: string | null
  sandbox_id: string | null
  status: SandboxStatus
  template: string | null
  created_at: string | number
  last_active_at: string | number
  total_runtime_ms: string | number
  active_since: string | number | null
}

function toUserSandbox(r: UserSandboxRow): UserSandboxRecord {
  return {
    id: r.id,
    userId: r.user_id ?? undefined,
    sandboxId: currentSandboxId(r.sandbox_id),
    status: r.status,
    template: r.template ?? undefined,
    createdAt: num(r.created_at),
    lastActiveAt: num(r.last_active_at),
    totalRuntimeMs: num(r.total_runtime_ms),
    activeSince: r.active_since == null ? undefined : num(r.active_since),
  }
}

function toSummary(r: SessionRow): SessionSummary {
  const shared = isSharedSandbox()
  const sandboxRaw = shared
    ? (r.user_sandbox_id ? r.user_sbx_id : r.sandbox_id)
    : r.sandbox_id
  return {
    id: r.id,
    title: r.title,
    createdAt: num(r.created_at),
    updatedAt: num(r.updated_at),
    agentStatus: r.agent_status,
    sandboxId: currentSandboxId(sandboxRaw),
    ...(shared
      ? {
          userSandboxId: r.user_sandbox_id ?? undefined,
          sandboxShared: true,
          sandboxStatus: r.user_sbx_status ?? undefined,
        }
      : { sandboxShared: false }),
    pinnedAt: r.pinned_at == null ? undefined : num(r.pinned_at),
  }
}
