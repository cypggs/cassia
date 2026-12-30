import pg from 'pg'
import { isOnceScheduleExpr, MAX_SPACE_DATA_BYTES, nid, sanitizeSpaceData, sanitizeSpaceHtml } from '@cassia/shared'
import type {
  AgentEvent,
  ApprovalAuditRecord,
  ApprovalCategory,
  ApprovalDecisionResult,
  ApprovalOutcome,
  ApprovalRiskLevel,
  ApprovalStatus,
  NowThenVerdict,
  SandboxStatus,
  ScheduledRunStatus,
  ScheduledRunTrigger,
  ScheduledTaskKind,
  ScheduledTaskRecord,
  ScheduledTaskRunRecord,
  ScheduledTaskStatus,
  SearchHit,
  MemoryFileName,
  SessionKind,
  SessionSummary,
  SpaceRecord,
  SpaceRunRecord,
  SpaceRunStatus,
  SpaceSummary,
} from '@cassia/shared'
import {
  buildSearchSnippet,
  currentSandboxId,
  DEFAULT_MAIN_TITLE,
  DEFAULT_SIDE_TITLE,
  escapeLike,
  isActivityEvent,
  resumeEvents,
  isMainSideChat,
  isSharedSandbox,
  parseSearchTerms,
  storedSandboxId,
  sandboxRowKey,
  userSandboxKey,
  type CreateScheduledTaskInput,
  type CreateSpaceInput,
  type ListApprovalsOptions,
  type ListSessionsOptions,
  type MemoryFileVersionRecord,
  type ResolveApprovalInput,
  type SearchMessagesOptions,
  type Store,
  type UpdateScheduledTaskInput,
  type UpdateScheduledTaskRunInput,
  type UpdateScheduledTaskRuntimeInput,
  type UpdateSpaceInput,
  type UpdateSpaceRunInput,
  type UpsertUserSandboxInput,
  type UserSandboxRecord,
  type UserSecretRecord,
} from './store.js'
import type {
  CreditOrder,
  LedgerEntry,
  SandboxUsageCharge,
  UsageCharge,
  UsageRecordEntry,
  UsageRecordType,
  UserLlmUsageSummary,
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
    const key = sandboxRowKey(userId)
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

  private async getMainSessionRow(userId?: string): Promise<SessionRow | undefined> {
    const base = `SELECT s.*, us.sandbox_id AS user_sbx_id, us.status AS user_sbx_status
                  FROM sessions s
                  LEFT JOIN user_sandboxes us ON us.id = s.user_sandbox_id`
    const { rows } = userId
      ? await this.pool.query(`${base} WHERE s.user_id = $1 AND s.kind = 'main' LIMIT 1`, [userId])
      : await this.pool.query(`${base} WHERE s.user_id IS NULL AND s.kind = 'main' LIMIT 1`)
    return rows[0] as SessionRow | undefined
  }

  async getMainSession(userId?: string): Promise<SessionSummary | undefined> {
    const row = await this.getMainSessionRow(userId)
    return row ? toSummary(row) : undefined
  }

  async ensureMainSession(userId?: string): Promise<SessionSummary> {
    const existing = await this.getMainSessionRow(userId)
    if (existing) return toSummary(existing)

    const now = Date.now()
    const shared = isSharedSandbox()
    const userSandboxId = shared ? await this.ensureUserSandboxRow(userId, now) : null
    const id = nid()
    if (userId) {
      await this.pool.query(
        `INSERT INTO sessions
           (id, title, created_at, updated_at, last_activity_at, agent_status, user_id, user_sandbox_id, kind, archived_at)
         VALUES ($1, $2, $3, $4, $5, 'stopped', $6, $7, 'main', NULL)
         ON CONFLICT (user_id) WHERE kind = 'main' AND user_id IS NOT NULL DO NOTHING`,
        [id, DEFAULT_MAIN_TITLE, now, now, now, userId, userSandboxId],
      )
    } else {
      await this.pool.query(
        `INSERT INTO sessions
           (id, title, created_at, updated_at, last_activity_at, agent_status, user_id, user_sandbox_id, kind, archived_at)
         VALUES ($1, $2, $3, $4, $5, 'stopped', NULL, $6, 'main', NULL)
         ON CONFLICT (kind) WHERE kind = 'main' AND user_id IS NULL DO NOTHING`,
        [id, DEFAULT_MAIN_TITLE, now, now, now, userSandboxId],
      )
    }
    const created = await this.getMainSessionRow(userId)
    if (!created) throw new Error('ensureMainSession 插入后读取失败')
    return toSummary(created)
  }

  async createSession(
    title = DEFAULT_SIDE_TITLE,
    userId?: string,
    kind: SessionKind = 'side',
  ): Promise<SessionSummary> {
    if (kind === 'main' && isMainSideChat()) {
      return this.ensureMainSession(userId)
    }
    const now = Date.now()
    const shared = isSharedSandbox()
    const userSandboxId = shared ? await this.ensureUserSandboxRow(userId, now) : null
    const existingSbx = shared && userSandboxId ? await this.getUserSandbox(userId) : undefined
    const effectiveKind: SessionKind = kind === 'main' ? 'main' : 'side'
    const summary: SessionSummary = {
      id: nid(),
      ...(isMainSideChat() ? { kind: effectiveKind } : {}),
      title,
      createdAt: now,
      updatedAt: now,
      lastActivity: now,
      agentStatus: 'stopped',
      pinned: false,
      archived: false,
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
      `INSERT INTO sessions
         (id, title, created_at, updated_at, last_activity_at, agent_status, user_id, user_sandbox_id, kind, archived_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NULL)`,
      [summary.id, title, now, now, now, 'stopped', userId ?? null, userSandboxId, effectiveKind],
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
   *  排序：置顶优先 → main → 最近实质活跃。 */
  async listSessions(userId?: string, opts?: ListSessionsOptions): Promise<SessionSummary[]> {
    const includeArchived = opts?.includeArchived === true
    const base = `SELECT s.*, us.sandbox_id AS user_sbx_id, us.status AS user_sbx_status
                  FROM sessions s
                  LEFT JOIN user_sandboxes us ON us.id = s.user_sandbox_id`
    const where: string[] = []
    const params: unknown[] = []
    if (userId) {
      where.push(`s.user_id = $${params.length + 1}`)
      params.push(userId)
    }
    if (!includeArchived) {
      where.push('s.archived_at IS NULL')
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
    const order =
      "ORDER BY (s.pinned_at IS NULL), (s.kind != 'main'), COALESCE(NULLIF(s.last_activity_at, 0), s.updated_at) DESC"
    const { rows } = await this.pool.query(`${base} ${whereSql} ${order}`, params)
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

    if (isActivityEvent(event)) {
      updates.push(`last_activity_at = GREATEST(COALESCE(last_activity_at, 0), $${++n})`)
      params.push(event.timestamp)
    }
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
    // 首条用户消息当旁聊临时标题（不改 main 标题）；发消息给归档旁聊自动恢复
    if (event.type === 'chat' && event.sender === 'user') {
      updates.push(`title = CASE WHEN kind != 'main' AND title = '新任务' THEN $${++n} ELSE title END`)
      params.push(event.content.slice(0, 40))
      updates.push('archived_at = NULL')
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

  // Bound both event count and payload. Never replay a session for one click.
  async eventsForInsight(sessionId: string, ids: string[], from?: number, to?: number): Promise<AgentEvent[]> {
    const byId = ids.length > 0
    if (ids.length > 64 || (!byId && (from == null || to == null))) return []
    const filter = byId ? 'id = ANY($2::text[])' : 'ts BETWEEN $2 AND $3'
    const { rows } = await this.pool.query(
      `WITH page AS (SELECT payload, ts, seq FROM events WHERE session_id=$1 AND ${filter} ORDER BY ts,seq LIMIT 65)
       SELECT payload FROM (SELECT *, sum(octet_length(payload::text)) OVER (ORDER BY ts,seq) bytes FROM page) limited
       WHERE bytes <= 524288 AND octet_length(payload::text) <= 131072 ORDER BY ts,seq`,
      byId ? [sessionId, ids] : [sessionId, from, to])
    return rows.map(r => r.payload as AgentEvent)
  }

  /** 含游标查询，避免最新游标被当成未知而全量重放 */
  async eventsSince(sessionId: string, lastMessageId?: string): Promise<AgentEvent[]> {
    if (!lastMessageId) {
      const { rows } = await this.pool.query(
        'SELECT payload FROM events WHERE session_id = $1 ORDER BY ts, seq',
        [sessionId],
      )
      return rows.map((r) => r.payload as AgentEvent)
    }
    const { rows } = await this.pool.query(
      `SELECT payload FROM events WHERE session_id = $1 AND (ts, seq) >= (
         SELECT ts, seq FROM events WHERE id = $2 AND session_id = $1
       ) ORDER BY ts, seq`,
      [sessionId, lastMessageId],
    )
    if (!rows.length) return this.eventsSince(sessionId)
    return resumeEvents(rows.map(r => r.payload as AgentEvent))
  }

  // ── 凭据保险箱（CAS-281 Stage 5） ──────────────────────────────────
  async listSecrets(userId: string | null): Promise<UserSecretRecord[]> {
    const { rows } = await this.pool.query(
      'SELECT * FROM user_secrets WHERE user_key = $1 ORDER BY updated_at DESC',
      [userSandboxKey(userId)],
    )
    return rows.map((r) => ({
      id: r.id,
      userId: r.user_key,
      name: r.name,
      ciphertext: r.ciphertext,
      createdAt: num(r.created_at),
      updatedAt: num(r.updated_at),
    }))
  }

  async putSecret(rec: { id: string; userId: string; name: string; ciphertext: string; now?: number }): Promise<UserSecretRecord> {
    const now = rec.now ?? Date.now()
    await this.pool.query(
      `INSERT INTO user_secrets (id, user_key, user_id, name, ciphertext, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $6)
       ON CONFLICT (user_key, name)
       DO UPDATE SET ciphertext = EXCLUDED.ciphertext, updated_at = EXCLUDED.updated_at`,
      [rec.id, userSandboxKey(rec.userId), rec.userId?.trim() || null, rec.name, rec.ciphertext, now],
    )
    return {
      id: rec.id,
      userId: userSandboxKey(rec.userId),
      name: rec.name,
      ciphertext: rec.ciphertext,
      createdAt: now,
      updatedAt: now,
    }
  }

  async getSecret(userId: string | null, name: string): Promise<UserSecretRecord | undefined> {
    const { rows } = await this.pool.query(
      'SELECT * FROM user_secrets WHERE user_key = $1 AND name = $2',
      [userSandboxKey(userId), name],
    )
    if (!rows.length) return undefined
    const r = rows[0]
    return {
      id: r.id,
      userId: r.user_key,
      name: r.name,
      ciphertext: r.ciphertext,
      createdAt: num(r.created_at),
      updatedAt: num(r.updated_at),
    }
  }

  async deleteSecret(userId: string | null, name: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      'DELETE FROM user_secrets WHERE user_key = $1 AND name = $2',
      [userSandboxKey(userId), name],
    )
    return (rowCount ?? 0) > 0
  }

  // ── L1 文件版本历史（CAS-282 Stage 6） ──────────────────────────────
  async listMemoryFileVersions(userId: string | null, name: MemoryFileName, limit = 20): Promise<MemoryFileVersionRecord[]> {
    const { rows } = await this.pool.query(
      'SELECT * FROM memory_file_versions WHERE user_key = $1 AND name = $2 ORDER BY created_at DESC LIMIT $3',
      [userSandboxKey(userId), name, Math.max(1, Math.min(100, limit))],
    )
    return rows.map((r) => ({
      id: r.id,
      userId: r.user_key,
      name: r.name,
      content: r.content,
      size: num(r.size),
      source: r.source,
      createdAt: num(r.created_at),
    }))
  }

  async createMemoryFileVersion(rec: {
    id: string
    userId: string | null
    name: MemoryFileName
    content: string
    source: 'user' | 'agent' | 'rollback'
    now?: number
  }): Promise<MemoryFileVersionRecord> {
    const now = rec.now ?? Date.now()
    await this.pool.query(
      `INSERT INTO memory_file_versions (id, user_key, user_id, name, content, size, source, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [rec.id, userSandboxKey(rec.userId), rec.userId?.trim() || null, rec.name, rec.content, Buffer.byteLength(rec.content, 'utf8'), rec.source, now],
    )
    await this.pool.query(
      `DELETE FROM memory_file_versions WHERE user_key = $1 AND name = $2 AND id NOT IN (
         SELECT id FROM memory_file_versions WHERE user_key = $1 AND name = $2 ORDER BY created_at DESC LIMIT 20
       )`,
      [userSandboxKey(rec.userId), rec.name],
    )
    return {
      id: rec.id,
      userId: userSandboxKey(rec.userId),
      name: rec.name,
      content: rec.content,
      size: Buffer.byteLength(rec.content, 'utf8'),
      source: rec.source,
      createdAt: now,
    }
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

  async setArchived(id: string, archived: boolean): Promise<boolean> {
    const cur = await this.pool.query('SELECT kind FROM sessions WHERE id = $1', [id])
    if (!cur.rows.length) return false
    if (archived && cur.rows[0].kind === 'main') return false
    const res = await this.pool.query('UPDATE sessions SET archived_at = $2 WHERE id = $1', [
      id,
      archived ? Date.now() : null,
    ])
    return (res.rowCount ?? 0) > 0
  }

  /** events 外键是 ON DELETE CASCADE，删会话一行就够；按持久化 kind='main' 无条件拒绝删除 */
  async deleteSession(id: string): Promise<boolean> {
    const cur = await this.pool.query('SELECT kind FROM sessions WHERE id = $1', [id])
    if (!cur.rows.length) return false
    if (cur.rows[0].kind === 'main') return false
    const res = await this.pool.query('DELETE FROM sessions WHERE id = $1', [id])
    return (res.rowCount ?? 0) > 0
  }

  async searchMessages(opts: SearchMessagesOptions): Promise<SearchHit[]> {
    const terms = parseSearchTerms(opts.query)
    if (!terms.length) return []
    const limit = Math.max(1, Math.min(50, opts.limit ?? 30))
    const includeArchived = opts.includeArchived !== false

    const where: string[] = ["e.payload->>'type' = 'chat'"]
    const params: unknown[] = []
    if (opts.userId) {
      where.push(`s.user_id = $${params.length + 1}`)
      params.push(opts.userId)
    }
    if (!includeArchived) {
      where.push('s.archived_at IS NULL')
    }
    for (const term of terms) {
      where.push(`COALESCE(e.payload->>'content', '') ILIKE $${params.length + 1} ESCAPE '\\'`)
      params.push(`%${escapeLike(term)}%`)
    }
    params.push(limit)

    const { rows: msgRows } = await this.pool.query(
      `SELECT e.id AS event_id, e.session_id, e.ts,
              s.title AS session_title, s.kind AS session_kind, s.archived_at,
              e.payload->>'sender' AS sender,
              e.payload->>'content' AS content
       FROM events e
       JOIN sessions s ON s.id = e.session_id
       WHERE ${where.join(' AND ')}
       ORDER BY e.ts DESC
       LIMIT $${params.length}`,
      params,
    )

    const hits: SearchHit[] = msgRows.map((r) => ({
      sessionId: r.session_id,
      sessionTitle: r.session_title,
      sessionKind: r.session_kind === 'main' ? 'main' : 'side',
      archived: r.archived_at != null,
      eventId: r.event_id,
      sender: r.sender,
      snippet: buildSearchSnippet(String(r.content ?? ''), terms),
      timestamp: num(r.ts),
    }))

    if (hits.length < limit) {
      const seenSessions = new Set(hits.map((h) => h.sessionId))
      const tWhere: string[] = []
      const tParams: unknown[] = []
      if (opts.userId) {
        tWhere.push(`s.user_id = $${tParams.length + 1}`)
        tParams.push(opts.userId)
      }
      if (!includeArchived) {
        tWhere.push('s.archived_at IS NULL')
      }
      for (const term of terms) {
        tWhere.push(`s.title ILIKE $${tParams.length + 1} ESCAPE '\\'`)
        tParams.push(`%${escapeLike(term)}%`)
      }
      tParams.push(limit)
      const { rows: titleRows } = await this.pool.query(
        `SELECT s.id, s.title, s.kind, s.archived_at,
                COALESCE(NULLIF(s.last_activity_at, 0), s.updated_at) AS ts
         FROM sessions s
         WHERE ${tWhere.join(' AND ')}
         ORDER BY ts DESC
         LIMIT $${tParams.length}`,
        tParams,
      )
      for (const r of titleRows) {
        if (seenSessions.has(r.id) || hits.length >= limit) continue
        seenSessions.add(r.id)
        hits.push({
          sessionId: r.id,
          sessionTitle: r.title,
          sessionKind: r.kind === 'main' ? 'main' : 'side',
          archived: r.archived_at != null,
          snippet: r.title,
          timestamp: num(r.ts),
        })
      }
    }

    return hits
  }

  async migrateMainSideSessions(): Promise<{ createdMains: number; backfilledSessions: number }> {
    const upd = await this.pool.query(
      'UPDATE sessions SET last_activity_at = updated_at WHERE last_activity_at IS NULL OR last_activity_at = 0',
    )
    const { rows } = await this.pool.query('SELECT DISTINCT user_id FROM sessions')
    let createdMains = 0
    for (const r of rows) {
      const uid = (r.user_id as string | null) ?? undefined
      const existed = await this.getMainSessionRow(uid)
      if (!existed) {
        await this.ensureMainSession(uid)
        createdMains++
      }
    }
    return { createdMains, backfilledSessions: upd.rowCount ?? 0 }
  }

  // ── 一用户一沙箱（user_sandboxes） ──

  async getUserSandbox(userId?: string | null): Promise<UserSandboxRecord | undefined> {
    const key = sandboxRowKey(userId)
    const { rows } = await this.pool.query('SELECT * FROM user_sandboxes WHERE id = $1', [key])
    return rows.length ? toUserSandbox(rows[0]) : undefined
  }

  async upsertUserSandbox(input: UpsertUserSandboxInput): Promise<UserSandboxRecord> {
    const now = input.now ?? Date.now()
    const key = sandboxRowKey(input.userId)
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
      const nextImageTag =
        input.imageTag === undefined ? (existing?.image_tag ?? null) : input.imageTag
      const nextLegacyId =
        input.legacySandboxId === undefined
          ? (existing?.legacy_sandbox_id ?? null)
          : input.legacySandboxId === null
            ? null
            : storedSandboxId(input.legacySandboxId)
      const nextUpgradedAt =
        input.upgradedAt ?? (existing?.upgraded_at == null ? null : num(existing.upgraded_at))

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
             (id, user_id, sandbox_id, status, template, created_at, last_active_at, total_runtime_ms, active_since, image_tag, legacy_sandbox_id, upgraded_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
           RETURNING *`,
          [key, realUserId, nextSandboxId, input.status, nextTemplate, now, now, totalRuntimeMs, activeSince, nextImageTag, nextLegacyId, nextUpgradedAt],
        )
        return toUserSandbox(ins.rows[0])
      }
      const upd = await q(
        `UPDATE user_sandboxes
         SET sandbox_id = $2, status = $3, template = $4, last_active_at = $5, total_runtime_ms = $6, active_since = $7, image_tag = $8, legacy_sandbox_id = $9, upgraded_at = $10
         WHERE id = $1
         RETURNING *`,
        [key, nextSandboxId, input.status, nextTemplate, now, totalRuntimeMs, activeSince, nextImageTag, nextLegacyId, nextUpgradedAt],
      )
      return toUserSandbox(upd.rows[0])
    })
  }

  async touchUserSandbox(userId?: string | null, now = Date.now()): Promise<void> {
    const key = sandboxRowKey(userId)
    await this.pool.query('UPDATE user_sandboxes SET last_active_at = $2 WHERE id = $1', [key, now])
  }

  async flushUserSandboxRuntime(
    userId?: string | null,
    nextStatus?: SandboxStatus,
    now = Date.now(),
  ): Promise<{ prevTotalMs: number; deltaMs: number; record?: UserSandboxRecord }> {
    const key = sandboxRowKey(userId)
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

  async recordLlmUsage(rec: UsageCharge): Promise<void> {
    await this.pool.query(
      `INSERT INTO usage_records (id, user_id, session_id, record_type, sandbox_id, sandbox_runtime_ms,
         model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
         cost_micros, credits_charged, created_at)
       VALUES ($1, $2, $3, 'llm_turn', $4, 0, $5, $6, $7, $8, $9, $10, 0, $11)`,
      [nid(), rec.userId, rec.sessionId, rec.sandboxId ?? null, rec.model ?? null,
       rec.input, rec.output, rec.cacheRead, rec.cacheWrite,
       Math.round(rec.costUsd * 1e6), Date.now()],
    )
  }

  async sumUserLlmUsage(userId: string): Promise<UserLlmUsageSummary> {
    const { rows } = await this.pool.query(
      `SELECT
         COUNT(*) AS turns,
         COALESCE(SUM(input_tokens), 0) AS total_input_tokens,
         COALESCE(SUM(output_tokens), 0) AS total_output_tokens,
         COALESCE(SUM(cost_micros), 0) AS total_cost_micros,
         COALESCE(SUM(credits_charged), 0) AS total_credits
       FROM usage_records
       WHERE user_id = $1 AND record_type = 'llm_turn'`,
      [userId],
    )
    return {
      turns: num(rows[0].turns),
      totalInputTokens: num(rows[0].total_input_tokens),
      totalOutputTokens: num(rows[0].total_output_tokens),
      totalCostMicros: num(rows[0].total_cost_micros),
      totalCredits: num(rows[0].total_credits),
    }
  }

  async listUserUsageRecords(userId: string, limit = 30): Promise<UsageRecordEntry[]> {
    const { rows } = await this.pool.query(
      `SELECT id, record_type, session_id, sandbox_id, sandbox_runtime_ms, model,
              input_tokens, output_tokens, cost_micros, credits_charged, created_at
       FROM usage_records WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2`,
      [userId, Math.max(1, Math.min(100, limit))],
    )
    return rows.map((r) => ({
      id: r.id,
      recordType: r.record_type as UsageRecordType,
      sessionId: r.session_id,
      sandboxId: r.sandbox_id ?? undefined,
      sandboxRuntimeMs: num(r.sandbox_runtime_ms),
      model: r.model ?? undefined,
      inputTokens: num(r.input_tokens),
      outputTokens: num(r.output_tokens),
      costMicros: num(r.cost_micros),
      creditsCharged: num(r.credits_charged),
      createdAt: num(r.created_at),
    }))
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

  // ── 危险动作审批与熔断审计（approval_audits，CAS-279） ──

  async createApprovalAudit(rec: ApprovalAuditRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO approval_audits (
         id, user_id, session_id, job_id, tool_call_id,
         category, risk_level, tool_name, action, title, target, params_summary, spec_hash,
         status, decided_by, decision_reason, outcome, outcome_summary,
         created_at, expires_at, decided_at, executed_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)`,
      [
        rec.id,
        rec.userId ?? null,
        rec.sessionId,
        rec.jobId ?? null,
        rec.toolCallId,
        rec.category,
        rec.riskLevel,
        rec.toolName,
        rec.action,
        rec.title,
        rec.target,
        rec.paramsSummary,
        rec.specHash,
        rec.status,
        rec.decidedBy ?? null,
        rec.decisionReason ?? null,
        rec.outcome ?? null,
        rec.outcomeSummary ?? null,
        rec.createdAt,
        rec.expiresAt,
        rec.decidedAt ?? null,
        rec.executedAt ?? null,
      ],
    )
  }

  async resolveApprovalAudit(id: string, update: ResolveApprovalInput): Promise<ApprovalDecisionResult> {
    const now = update.decidedAt ?? Date.now()
    return this.tx(async (q) => {
      const cur = await q('SELECT * FROM approval_audits WHERE id = $1 FOR UPDATE', [id])
      if (!cur.rows.length) return { ok: false, code: 'not_found', error: '审批单不存在' }
      const row = cur.rows[0] as ApprovalAuditRow
      if (update.expectedUserId && row.user_id !== update.expectedUserId) {
        return { ok: false, code: 'unauthorized', error: '无权操作该审批单' }
      }
      if (update.expectedSessionId && row.session_id !== update.expectedSessionId) {
        return { ok: false, code: 'not_found', error: '审批单不属于当前会话' }
      }
      if (row.status !== 'pending') {
        return {
          ok: false,
          code: 'already_resolved',
          error: `审批单已处理（${row.status}），不可重复使用`,
          record: toApprovalAudit(row),
        }
      }
      if (update.status === 'approved' && now > num(row.expires_at)) {
        const exp = await q(
          `UPDATE approval_audits
           SET status = 'timed_out', decided_by = 'system:timeout',
               decision_reason = '审批超时默认拒绝', outcome = 'blocked', decided_at = $2
           WHERE id = $1 RETURNING *`,
          [id, now],
        )
        return {
          ok: false,
          code: 'expired',
          error: '审批单已超时自动拒绝',
          record: toApprovalAudit(exp.rows[0] as ApprovalAuditRow),
        }
      }
      if (update.expectedSpecHash && row.spec_hash !== update.expectedSpecHash) {
        return {
          ok: false,
          code: 'spec_mismatch',
          error: '审批规格不匹配（参数已变化），原批准不可复用',
          record: toApprovalAudit(row),
        }
      }

      const nextOutcome = update.status === 'approved' ? null : 'blocked'
      const upd = await q(
        `UPDATE approval_audits
         SET status = $2, decided_by = $3, decision_reason = $4, outcome = $5, decided_at = $6
         WHERE id = $1 RETURNING *`,
        [id, update.status, update.decidedBy, update.reason ?? null, nextOutcome, now],
      )
      return { ok: true, record: toApprovalAudit(upd.rows[0] as ApprovalAuditRow) }
    })
  }

  async recordApprovalOutcome(
    id: string,
    outcome: ApprovalOutcome,
    summary?: string,
    executedAt = Date.now(),
  ): Promise<ApprovalAuditRecord | undefined> {
    const { rows } = await this.pool.query(
      `UPDATE approval_audits
       SET outcome = $2, outcome_summary = $3, executed_at = $4
       WHERE id = $1 RETURNING *`,
      [id, outcome, summary ?? null, executedAt],
    )
    return rows.length ? toApprovalAudit(rows[0] as ApprovalAuditRow) : undefined
  }

  async getApprovalAudit(id: string): Promise<ApprovalAuditRecord | undefined> {
    const { rows } = await this.pool.query('SELECT * FROM approval_audits WHERE id = $1', [id])
    return rows.length ? toApprovalAudit(rows[0] as ApprovalAuditRow) : undefined
  }

  async listApprovalAudits(opts: ListApprovalsOptions = {}): Promise<ApprovalAuditRecord[]> {
    const limit = Math.max(1, Math.min(200, opts.limit ?? 50))
    const where: string[] = []
    const params: unknown[] = []
    if (opts.userId) {
      where.push(`user_id = $${params.length + 1}`)
      params.push(opts.userId)
    }
    if (opts.sessionId) {
      where.push(`session_id = $${params.length + 1}`)
      params.push(opts.sessionId)
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
    params.push(limit)
    const { rows } = await this.pool.query(
      `SELECT * FROM approval_audits ${whereSql} ORDER BY created_at DESC LIMIT $${params.length}`,
      params,
    )
    return rows.map((r) => toApprovalAudit(r as ApprovalAuditRow))
  }

  async expirePendingApprovals(now = Date.now()): Promise<ApprovalAuditRecord[]> {
    const { rows } = await this.pool.query(
      `UPDATE approval_audits
       SET status = 'timed_out', decided_by = 'system:timeout',
           decision_reason = '审批超时默认拒绝', outcome = 'blocked', decided_at = $1
       WHERE status = 'pending' AND expires_at <= $1
       RETURNING *`,
      [now],
    )
    return rows.map((r) => toApprovalAudit(r as ApprovalAuditRow))
  }

  // ── Spaces 交互空间（CAS-280 Stage 4） ──

  async spaceOwner(id: string): Promise<string | null | undefined> {
    const { rows } = await this.pool.query('SELECT user_id FROM spaces WHERE id = $1', [id])
    if (!rows.length) return undefined
    return rows[0].user_id
  }

  async createSpace(input: CreateSpaceInput): Promise<SpaceRecord> {
    const now = input.now ?? Date.now()
    const id = input.id ?? nid()
    const html = sanitizeSpaceHtml(input.html)
    const data = sanitizeSpaceData(input.data ?? {})
    const { rows } = await this.pool.query(
      `INSERT INTO spaces
         (id, user_id, title, description, icon, html, data_json, revision, source_session_id, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,1,$8,$9,$10)
       RETURNING *`,
      [
        id,
        input.userId,
        input.title,
        input.description ?? null,
        input.icon ?? null,
        html,
        JSON.stringify(data),
        input.sourceSessionId ?? null,
        now,
        now,
      ],
    )
    return toSpacePg(rows[0] as PgSpaceRow)
  }

  async getSpace(id: string, expectedUserId: string | null): Promise<SpaceRecord | undefined> {
    const { rows } = expectedUserId !== null
      ? await this.pool.query('SELECT * FROM spaces WHERE id = $1 AND user_id = $2', [id, expectedUserId])
      : await this.pool.query('SELECT * FROM spaces WHERE id = $1 AND user_id IS NULL', [id])
    return rows.length ? toSpacePg(rows[0] as PgSpaceRow) : undefined
  }

  async listSpaces(userId: string | null): Promise<SpaceSummary[]> {
    const { rows } = userId !== null
      ? await this.pool.query('SELECT * FROM spaces WHERE user_id = $1 ORDER BY updated_at DESC', [userId])
      : await this.pool.query('SELECT * FROM spaces WHERE user_id IS NULL ORDER BY updated_at DESC')
    const out: SpaceSummary[] = []
    for (const r of rows as PgSpaceRow[]) {
      const activeRes = await this.pool.query(
        "SELECT COUNT(*)::int AS n FROM space_runs WHERE space_id = $1 AND status IN ('queued', 'running')",
        [r.id],
      )
      const lastRes = await this.pool.query(
        'SELECT * FROM space_runs WHERE space_id = $1 ORDER BY created_at DESC LIMIT 1',
        [r.id],
      )
      out.push({
        id: r.id,
        title: r.title,
        description: r.description ?? undefined,
        icon: r.icon ?? undefined,
        revision: Number(r.revision),
        sourceSessionId: r.source_session_id ?? undefined,
        createdAt: num(r.created_at),
        updatedAt: num(r.updated_at),
        activeRunCount: Number(activeRes.rows[0]?.n ?? 0),
        lastRun: lastRes.rows.length ? toSpaceRunPg(lastRes.rows[0] as PgSpaceRunRow) : undefined,
      })
    }
    return out
  }

  async updateSpace(
    id: string,
    expectedUserId: string | null,
    patch: UpdateSpaceInput,
  ): Promise<SpaceRecord | undefined> {
    const now = patch.now ?? Date.now()
    return this.tx(async (q) => {
      const cur = expectedUserId !== null
        ? await q('SELECT * FROM spaces WHERE id = $1 AND user_id = $2 FOR UPDATE', [id, expectedUserId])
        : await q('SELECT * FROM spaces WHERE id = $1 AND user_id IS NULL FOR UPDATE', [id])
      if (!cur.rows.length) return undefined
      const row = cur.rows[0] as PgSpaceRow
      const curData = safeJsonObjPg(row.data_json)
      const nextData =
        patch.data === undefined
          ? curData
          : patch.mergeData
            ? sanitizeSpaceData({ ...curData, ...patch.data })
            : sanitizeSpaceData(patch.data)
      if (Buffer.byteLength(JSON.stringify(nextData)) > MAX_SPACE_DATA_BYTES) {
        throw new Error('空间合并数据超出大小上限')
      }
      const nextTitle = patch.title !== undefined ? patch.title : row.title
      const nextDesc = patch.description !== undefined ? patch.description : row.description
      const nextIcon = patch.icon !== undefined ? patch.icon : row.icon
      const nextHtml = patch.html !== undefined ? sanitizeSpaceHtml(patch.html) : row.html
      const nextRev = Number(row.revision) + 1
      const upd = await q(
        `UPDATE spaces
         SET title = $2, description = $3, icon = $4, html = $5, data_json = $6, revision = $7, updated_at = $8
         WHERE id = $1 RETURNING *`,
        [id, nextTitle, nextDesc, nextIcon, nextHtml, JSON.stringify(nextData), nextRev, now],
      )
      return toSpacePg(upd.rows[0] as PgSpaceRow)
    })
  }

  async deleteSpace(id: string, expectedUserId: string | null): Promise<boolean> {
    const res = expectedUserId !== null
      ? await this.pool.query('DELETE FROM spaces WHERE id = $1 AND user_id = $2', [id, expectedUserId])
      : await this.pool.query('DELETE FROM spaces WHERE id = $1 AND user_id IS NULL', [id])
    return (res.rowCount ?? 0) > 0
  }

  async createSpaceRun(run: SpaceRunRecord): Promise<SpaceRunRecord> {
    const payload = sanitizeSpaceData(run.payload ?? {})
    const { rows } = await this.pool.query(
      `INSERT INTO space_runs
         (id, space_id, user_id, action, payload_json, prompt, status, result_json, summary, error, created_at, started_at, finished_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       RETURNING *`,
      [
        run.id,
        run.spaceId,
        run.userId ?? null,
        run.action,
        JSON.stringify(payload),
        run.prompt,
        run.status,
        run.result ? JSON.stringify(sanitizeSpaceData(run.result)) : null,
        run.summary ?? null,
        run.error ?? null,
        run.createdAt,
        run.startedAt ?? null,
        run.finishedAt ?? null,
      ],
    )
    return toSpaceRunPg(rows[0] as PgSpaceRunRow)
  }

  async updateSpaceRun(runId: string, patch: UpdateSpaceRunInput): Promise<SpaceRunRecord | undefined> {
    return this.tx(async (q) => {
      const cur = await q('SELECT * FROM space_runs WHERE id = $1 FOR UPDATE', [runId])
      if (!cur.rows.length) return undefined
      const row = cur.rows[0] as PgSpaceRunRow
      const upd = await q(
        `UPDATE space_runs
         SET status = $2, result_json = $3, summary = $4, error = $5, started_at = $6, finished_at = $7
         WHERE id = $1 RETURNING *`,
        [
          runId,
          patch.status ?? row.status,
          patch.result !== undefined ? JSON.stringify(sanitizeSpaceData(patch.result)) : row.result_json,
          patch.summary !== undefined ? patch.summary : row.summary,
          patch.error !== undefined ? patch.error : row.error,
          patch.startedAt !== undefined ? patch.startedAt : row.started_at,
          patch.finishedAt !== undefined ? patch.finishedAt : row.finished_at,
        ],
      )
      return toSpaceRunPg(upd.rows[0] as PgSpaceRunRow)
    })
  }

  async getSpaceRun(runId: string): Promise<SpaceRunRecord | undefined> {
    const { rows } = await this.pool.query('SELECT * FROM space_runs WHERE id = $1', [runId])
    return rows.length ? toSpaceRunPg(rows[0] as PgSpaceRunRow) : undefined
  }

  async listSpaceRuns(spaceId: string, expectedUserId: string | null, limit = 25): Promise<SpaceRunRecord[]> {
    const space = await this.getSpace(spaceId, expectedUserId)
    if (!space) return []
    const cap = Math.max(1, Math.min(100, limit))
    const { rows } = await this.pool.query(
      'SELECT * FROM space_runs WHERE space_id = $1 ORDER BY created_at DESC LIMIT $2',
      [spaceId, cap],
    )
    return rows.map((r) => toSpaceRunPg(r as PgSpaceRunRow))
  }

  // ── 定时任务 + 条件型 Hook（CAS-280 Stage 4） ──

  async scheduleOwner(id: string): Promise<string | null | undefined> {
    const { rows } = await this.pool.query('SELECT user_id FROM scheduled_tasks WHERE id = $1', [id])
    if (!rows.length) return undefined
    return rows[0].user_id
  }

  async createScheduledTask(input: CreateScheduledTaskInput): Promise<ScheduledTaskRecord> {
    const now = input.now ?? Date.now()
    const id = input.id ?? nid()
    const status = input.status ?? 'active'
    const { rows } = await this.pool.query(
      `INSERT INTO scheduled_tasks (
         id, user_id, title, kind, schedule_expr, timezone, prompt,
         check_script, verify_script, status,
         check_count, wake_count, next_run_at, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,0,0,$11,$12,$13)
       RETURNING *`,
      [
        id,
        input.userId,
        input.title,
        input.kind,
        input.scheduleExpr,
        input.timezone,
        input.prompt,
        input.checkScript ?? null,
        input.verifyScript ?? null,
        status,
        input.nextRunAt ?? null,
        now,
        now,
      ],
    )
    return toScheduledTaskPg(rows[0] as PgScheduledTaskRow)
  }

  async getScheduledTask(id: string, expectedUserId: string | null): Promise<ScheduledTaskRecord | undefined> {
    const { rows } = expectedUserId !== null
      ? await this.pool.query('SELECT * FROM scheduled_tasks WHERE id = $1 AND user_id = $2', [id, expectedUserId])
      : await this.pool.query('SELECT * FROM scheduled_tasks WHERE id = $1 AND user_id IS NULL', [id])
    return rows.length ? toScheduledTaskPg(rows[0] as PgScheduledTaskRow) : undefined
  }

  async listScheduledTasks(userId: string | null): Promise<ScheduledTaskRecord[]> {
    const { rows } = userId !== null
      ? await this.pool.query('SELECT * FROM scheduled_tasks WHERE user_id = $1 ORDER BY updated_at DESC', [userId])
      : await this.pool.query('SELECT * FROM scheduled_tasks WHERE user_id IS NULL ORDER BY updated_at DESC')
    return rows.map((r) => toScheduledTaskPg(r as PgScheduledTaskRow))
  }

  async listDueScheduledTasks(now = Date.now()): Promise<ScheduledTaskRecord[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM scheduled_tasks
       WHERE status = 'active' AND (next_run_at IS NULL OR next_run_at <= $1)
       ORDER BY COALESCE(next_run_at, 0) ASC`,
      [now],
    )
    return rows.map((r) => toScheduledTaskPg(r as PgScheduledTaskRow))
  }

  async updateScheduledTask(
    id: string,
    expectedUserId: string | null,
    patch: UpdateScheduledTaskInput,
  ): Promise<ScheduledTaskRecord | undefined> {
    const now = patch.now ?? Date.now()
    return this.tx(async (q) => {
      const cur = expectedUserId !== null
        ? await q('SELECT * FROM scheduled_tasks WHERE id = $1 AND user_id = $2 FOR UPDATE', [id, expectedUserId])
        : await q('SELECT * FROM scheduled_tasks WHERE id = $1 AND user_id IS NULL FOR UPDATE', [id])
      if (!cur.rows.length) return undefined
      const row = cur.rows[0] as PgScheduledTaskRow
      const upd = await q(
        `UPDATE scheduled_tasks
         SET title = $2, schedule_expr = $3, timezone = $4, prompt = $5,
             check_script = $6, verify_script = $7, status = $8, next_run_at = $9,
             last_check_hash = $10, last_check_output = $11, updated_at = $12
         WHERE id = $1 RETURNING *`,
        [
          id,
          patch.title !== undefined ? patch.title : row.title,
          patch.scheduleExpr !== undefined ? patch.scheduleExpr : row.schedule_expr,
          patch.timezone !== undefined ? patch.timezone : row.timezone,
          patch.prompt !== undefined ? patch.prompt : row.prompt,
          patch.checkScript !== undefined ? patch.checkScript : row.check_script,
          patch.verifyScript !== undefined ? patch.verifyScript : row.verify_script,
          patch.status !== undefined ? patch.status : row.status,
          patch.nextRunAt !== undefined ? patch.nextRunAt : row.next_run_at,
          patch.resetBaseline ? null : row.last_check_hash,
          patch.resetBaseline ? null : row.last_check_output,
          now,
        ],
      )
      return toScheduledTaskPg(upd.rows[0] as PgScheduledTaskRow)
    })
  }

  async updateScheduledTaskRuntimeState(
    id: string,
    patch: UpdateScheduledTaskRuntimeInput,
  ): Promise<ScheduledTaskRecord | undefined> {
    const now = patch.now ?? Date.now()
    return this.tx(async (q) => {
      const cur = await q('SELECT * FROM scheduled_tasks WHERE id = $1 FOR UPDATE', [id])
      if (!cur.rows.length) return undefined
      const row = cur.rows[0] as PgScheduledTaskRow
      const claiming = patch.expectedDueAt !== undefined
      if (claiming) {
        const rowDueAt = row.next_run_at == null ? null : Number(row.next_run_at)
        if (row.status !== 'active' || rowDueAt !== patch.expectedDueAt) {
          return undefined
        }
        if (patch.expectedScheduleExpr !== undefined && row.schedule_expr !== patch.expectedScheduleExpr) {
          return undefined
        }
      }
      const oneShotClaim = claiming && isOnceScheduleExpr(row.schedule_expr)
      if (oneShotClaim && row.kind === 'hook') {
        return undefined
      }
      const nextStatus = oneShotClaim ? 'paused' : row.status
      const nextNextRunAt = oneShotClaim
        ? null
        : patch.nextRunAt !== undefined
          ? patch.nextRunAt
          : row.next_run_at
      const upd = await q(
        `UPDATE scheduled_tasks
         SET status = $2, last_check_hash = $3, last_check_output = $4, last_check_at = $5,
             check_count = $6, wake_count = $7, last_run_at = $8, next_run_at = $9,
             last_run_status = $10, last_run_summary = $11, updated_at = $12
         WHERE id = $1 RETURNING *`,
        [
          id,
          nextStatus,
          patch.lastCheckHash !== undefined ? patch.lastCheckHash : row.last_check_hash,
          patch.lastCheckOutput !== undefined ? patch.lastCheckOutput : row.last_check_output,
          patch.lastCheckAt !== undefined ? patch.lastCheckAt : row.last_check_at,
          Number(row.check_count) + (patch.checkCountDelta ?? 0),
          Number(row.wake_count) + (patch.wakeCountDelta ?? 0),
          patch.lastRunAt !== undefined ? patch.lastRunAt : row.last_run_at,
          nextNextRunAt,
          patch.lastRunStatus !== undefined ? patch.lastRunStatus : row.last_run_status,
          patch.lastRunSummary !== undefined ? patch.lastRunSummary : row.last_run_summary,
          now,
        ],
      )
      return toScheduledTaskPg(upd.rows[0] as PgScheduledTaskRow)
    })
  }

  async deleteScheduledTask(id: string, expectedUserId: string | null): Promise<boolean> {
    const res = expectedUserId !== null
      ? await this.pool.query('DELETE FROM scheduled_tasks WHERE id = $1 AND user_id = $2', [id, expectedUserId])
      : await this.pool.query('DELETE FROM scheduled_tasks WHERE id = $1 AND user_id IS NULL', [id])
    return (res.rowCount ?? 0) > 0
  }

  async createScheduledTaskRun(run: ScheduledTaskRunRecord): Promise<ScheduledTaskRunRecord> {
    const { rows } = await this.pool.query(
      `INSERT INTO scheduled_task_runs (
         id, task_id, user_id, trigger_type, status, agent_awakened,
         check_output_before, check_output_after, now_then_verdict, now_then_reason,
         report_event_id, summary, error, started_at, finished_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       RETURNING *`,
      [
        run.id,
        run.taskId,
        run.userId ?? null,
        run.triggerType,
        run.status,
        run.agentAwakened,
        run.checkOutputBefore ?? null,
        run.checkOutputAfter ?? null,
        run.nowThenVerdict ?? null,
        run.nowThenReason ?? null,
        run.reportEventId ?? null,
        run.summary ?? null,
        run.error ?? null,
        run.startedAt,
        run.finishedAt ?? null,
      ],
    )
    return toScheduledTaskRunPg(rows[0] as PgScheduledTaskRunRow)
  }

  async updateScheduledTaskRun(
    runId: string,
    patch: UpdateScheduledTaskRunInput,
  ): Promise<ScheduledTaskRunRecord | undefined> {
    return this.tx(async (q) => {
      const cur = await q('SELECT * FROM scheduled_task_runs WHERE id = $1 FOR UPDATE', [runId])
      if (!cur.rows.length) return undefined
      const row = cur.rows[0] as PgScheduledTaskRunRow
      const upd = await q(
        `UPDATE scheduled_task_runs
         SET status = $2, agent_awakened = $3, check_output_before = $4, check_output_after = $5,
             now_then_verdict = $6, now_then_reason = $7, report_event_id = $8, summary = $9, error = $10, finished_at = $11
         WHERE id = $1 RETURNING *`,
        [
          runId,
          patch.status ?? row.status,
          patch.agentAwakened !== undefined ? patch.agentAwakened : row.agent_awakened,
          patch.checkOutputBefore !== undefined ? patch.checkOutputBefore : row.check_output_before,
          patch.checkOutputAfter !== undefined ? patch.checkOutputAfter : row.check_output_after,
          patch.nowThenVerdict !== undefined ? patch.nowThenVerdict : row.now_then_verdict,
          patch.nowThenReason !== undefined ? patch.nowThenReason : row.now_then_reason,
          patch.reportEventId !== undefined ? patch.reportEventId : row.report_event_id,
          patch.summary !== undefined ? patch.summary : row.summary,
          patch.error !== undefined ? patch.error : row.error,
          patch.finishedAt !== undefined ? patch.finishedAt : row.finished_at,
        ],
      )
      return toScheduledTaskRunPg(upd.rows[0] as PgScheduledTaskRunRow)
    })
  }

  async listScheduledTaskRuns(
    taskId: string,
    expectedUserId: string | null,
    limit = 20,
  ): Promise<ScheduledTaskRunRecord[]> {
    const task = await this.getScheduledTask(taskId, expectedUserId)
    if (!task) return []
    const cap = Math.max(1, Math.min(100, limit))
    const { rows } = await this.pool.query(
      'SELECT * FROM scheduled_task_runs WHERE task_id = $1 ORDER BY started_at DESC LIMIT $2',
      [taskId, cap],
    )
    return rows.map((r) => toScheduledTaskRunPg(r as PgScheduledTaskRunRow))
  }

  async listRecentScheduledRunsByUser(
    userId: string | null,
    limit = 40,
  ): Promise<ScheduledTaskRunRecord[]> {
    const cap = Math.max(1, Math.min(100, limit))
    const { rows } = userId !== null
      ? await this.pool.query(
          'SELECT * FROM scheduled_task_runs WHERE user_id = $1 ORDER BY started_at DESC LIMIT $2',
          [userId, cap],
        )
      : await this.pool.query(
          'SELECT * FROM scheduled_task_runs WHERE user_id IS NULL ORDER BY started_at DESC LIMIT $1',
          [cap],
        )
    return rows.map((r) => toScheduledTaskRunPg(r as PgScheduledTaskRunRow))
  }
}

function safeJsonObjPg(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

interface PgSpaceRow {
  id: string
  user_id: string | null
  title: string
  description: string | null
  icon: string | null
  html: string
  data_json: string
  revision: string | number
  source_session_id: string | null
  created_at: string | number
  updated_at: string | number
}

interface PgSpaceRunRow {
  id: string
  space_id: string
  user_id: string | null
  action: string
  payload_json: string
  prompt: string
  status: SpaceRunStatus
  result_json: string | null
  summary: string | null
  error: string | null
  created_at: string | number
  started_at: string | number | null
  finished_at: string | number | null
}

interface PgScheduledTaskRow {
  id: string
  user_id: string | null
  title: string
  kind: ScheduledTaskKind
  schedule_expr: string
  timezone: string
  prompt: string
  check_script: string | null
  verify_script: string | null
  status: ScheduledTaskStatus
  last_check_hash: string | null
  last_check_output: string | null
  last_check_at: string | number | null
  check_count: string | number
  wake_count: string | number
  last_run_at: string | number | null
  next_run_at: string | number | null
  last_run_status: ScheduledRunStatus | null
  last_run_summary: string | null
  created_at: string | number
  updated_at: string | number
}

interface PgScheduledTaskRunRow {
  id: string
  task_id: string
  user_id: string | null
  trigger_type: ScheduledRunTrigger
  status: ScheduledRunStatus
  agent_awakened: boolean
  check_output_before: string | null
  check_output_after: string | null
  now_then_verdict: NowThenVerdict | null
  now_then_reason: string | null
  report_event_id: string | null
  summary: string | null
  error: string | null
  started_at: string | number
  finished_at: string | number | null
}

function toSpacePg(r: PgSpaceRow): SpaceRecord {
  return {
    id: r.id,
    userId: r.user_id ?? undefined,
    title: r.title,
    description: r.description ?? undefined,
    icon: r.icon ?? undefined,
    html: r.html,
    data: safeJsonObjPg(r.data_json),
    revision: Number(r.revision),
    sourceSessionId: r.source_session_id ?? undefined,
    createdAt: num(r.created_at),
    updatedAt: num(r.updated_at),
  }
}

function toSpaceRunPg(r: PgSpaceRunRow): SpaceRunRecord {
  return {
    id: r.id,
    spaceId: r.space_id,
    userId: r.user_id ?? undefined,
    action: r.action,
    payload: safeJsonObjPg(r.payload_json),
    prompt: r.prompt,
    status: r.status,
    result: r.result_json ? safeJsonObjPg(r.result_json) : undefined,
    summary: r.summary ?? undefined,
    error: r.error ?? undefined,
    createdAt: num(r.created_at),
    startedAt: r.started_at == null ? undefined : num(r.started_at),
    finishedAt: r.finished_at == null ? undefined : num(r.finished_at),
  }
}

function toScheduledTaskPg(r: PgScheduledTaskRow): ScheduledTaskRecord {
  return {
    id: r.id,
    userId: r.user_id ?? undefined,
    title: r.title,
    kind: r.kind,
    scheduleExpr: r.schedule_expr,
    timezone: r.timezone,
    prompt: r.prompt,
    checkScript: r.check_script ?? undefined,
    verifyScript: r.verify_script ?? undefined,
    status: r.status,
    lastCheckHash: r.last_check_hash ?? undefined,
    lastCheckOutput: r.last_check_output ?? undefined,
    lastCheckAt: r.last_check_at == null ? undefined : num(r.last_check_at),
    checkCount: Number(r.check_count),
    wakeCount: Number(r.wake_count),
    lastRunAt: r.last_run_at == null ? undefined : num(r.last_run_at),
    nextRunAt: r.next_run_at == null ? undefined : num(r.next_run_at),
    lastRunStatus: r.last_run_status ?? undefined,
    lastRunSummary: r.last_run_summary ?? undefined,
    createdAt: num(r.created_at),
    updatedAt: num(r.updated_at),
  }
}

function toScheduledTaskRunPg(r: PgScheduledTaskRunRow): ScheduledTaskRunRecord {
  return {
    id: r.id,
    taskId: r.task_id,
    userId: r.user_id ?? undefined,
    triggerType: r.trigger_type,
    status: r.status,
    agentAwakened: Boolean(r.agent_awakened),
    checkOutputBefore: r.check_output_before ?? undefined,
    checkOutputAfter: r.check_output_after ?? undefined,
    nowThenVerdict: r.now_then_verdict ?? undefined,
    nowThenReason: r.now_then_reason ?? undefined,
    reportEventId: r.report_event_id ?? undefined,
    summary: r.summary ?? undefined,
    error: r.error ?? undefined,
    startedAt: num(r.started_at),
    finishedAt: r.finished_at == null ? undefined : num(r.finished_at),
  }
}

interface ApprovalAuditRow {
  id: string
  user_id: string | null
  session_id: string
  job_id: string | null
  tool_call_id: string
  category: ApprovalCategory
  risk_level: ApprovalRiskLevel
  tool_name: string
  action: string
  title: string
  target: string
  params_summary: string
  spec_hash: string
  status: ApprovalStatus
  decided_by: string | null
  decision_reason: string | null
  outcome: ApprovalOutcome | null
  outcome_summary: string | null
  created_at: string | number
  expires_at: string | number
  decided_at: string | number | null
  executed_at: string | number | null
}

function toApprovalAudit(r: ApprovalAuditRow): ApprovalAuditRecord {
  return {
    id: r.id,
    userId: r.user_id ?? undefined,
    sessionId: r.session_id,
    jobId: r.job_id ?? undefined,
    toolCallId: r.tool_call_id,
    category: r.category,
    riskLevel: r.risk_level,
    toolName: r.tool_name,
    action: r.action,
    title: r.title,
    target: r.target,
    paramsSummary: r.params_summary,
    specHash: r.spec_hash,
    status: r.status,
    decidedBy: r.decided_by ?? undefined,
    decisionReason: r.decision_reason ?? undefined,
    outcome: r.outcome ?? undefined,
    outcomeSummary: r.outcome_summary ?? undefined,
    createdAt: num(r.created_at),
    expiresAt: num(r.expires_at),
    decidedAt: r.decided_at == null ? undefined : num(r.decided_at),
    executedAt: r.executed_at == null ? undefined : num(r.executed_at),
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
  last_activity_at?: string | number | null
  agent_status: SessionSummary['agentStatus']
  sandbox_id: string | null
  pinned_at: string | number | null
  archived_at?: string | number | null
  kind?: SessionKind | null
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
  image_tag?: string | null
  legacy_sandbox_id?: string | null
  upgraded_at?: string | number | null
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
    imageTag: r.image_tag ?? undefined,
    legacySandboxId: r.legacy_sandbox_id ? currentSandboxId(r.legacy_sandbox_id) : undefined,
    upgradedAt: r.upgraded_at == null ? undefined : num(r.upgraded_at),
  }
}

function toSummary(r: SessionRow): SessionSummary {
  const shared = isSharedSandbox()
  const mainSide = isMainSideChat()
  const sandboxRaw = shared
    ? (r.user_sandbox_id ? r.user_sbx_id : r.sandbox_id)
    : r.sandbox_id
  const updatedAt = num(r.updated_at)
  const rawActivity = r.last_activity_at == null ? 0 : num(r.last_activity_at)
  const lastActivity = rawActivity > 0 ? rawActivity : updatedAt
  const kind: SessionKind = r.kind === 'main' ? 'main' : 'side'
  return {
    id: r.id,
    ...(mainSide ? { kind } : {}),
    title: r.title,
    createdAt: num(r.created_at),
    updatedAt,
    lastActivity,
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
    pinned: r.pinned_at != null,
    archivedAt: r.archived_at == null ? undefined : num(r.archived_at),
    archived: r.archived_at != null,
    ...(kind === 'main' ? { protected: true } : {}),
  }
}
