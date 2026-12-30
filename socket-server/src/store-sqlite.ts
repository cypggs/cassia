import { collectRecentHandoffs } from './chat-assist.js'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { isOnceScheduleExpr, MAX_SPACE_DATA_BYTES, nid, sanitizeSpaceData, sanitizeSpaceHtml } from '@cassia/shared'
import type {
  AgentEvent,
  ApprovalAuditRecord,
  ApprovalCategory,
  ApprovalDecisionResult,
  ApprovalOutcome,
  ApprovalRiskLevel,
  ApprovalStatus,
  MemoryFileName,
  NowThenVerdict,
  SandboxStatus,
  ScheduledRunStatus,
  ScheduledRunTrigger,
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
import type { MemoryFileVersionRecord } from './store.js'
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

// node 每次加载 node:sqlite 都会打一条 ExperimentalWarning。
// 它是我们刻意选的依赖（零外部包、随 node 走），不是意外 —— 压在源头，
// 比让每条 stderr 都多一行噪音强。
const _emit = process.emitWarning
process.emitWarning = function (this: unknown, warning: string | Error, ...rest: unknown[]) {
  const text = typeof warning === 'string' ? warning : warning?.message ?? ''
  if (text.includes('SQLite is an experimental feature')) return
  return (_emit as (...a: unknown[]) => void).call(this, warning, ...rest)
} as typeof process.emitWarning

// 动态 import 而不是顶部静态 import：警告是在模块**加载**时打的，
// 静态 import 在文件求值前就触发，上面那层拦截就来不及了。
import type { DatabaseSync as DatabaseSyncT } from 'node:sqlite'
const { DatabaseSync } = (await import('node:sqlite')) as {
  DatabaseSync: new (path: string) => DatabaseSyncT
}

/**
 * 本地开发用的存储：SQLite，一个文件，零外部服务。
 * 生产用 PostgreSQL（store-pg.ts），两个实现语义必须一致 ——
 * 接口和关键语义（游标、upsert、user_sandboxes）的说明见 store.ts。
 *
 * 方法签名是 async 的，但 SQLite 是同步驱动 —— 只是为了和 PG 实现同型。
 */

export class SqliteStore implements Store {
  private db: DatabaseSyncT

  constructor(dbPath = process.env.DB_PATH ?? '.workspace/cassia.db') {
    mkdirSync(dirname(dbPath), { recursive: true })
    this.db = new DatabaseSync(dbPath)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS user_sandboxes (
        id TEXT PRIMARY KEY,
        user_id TEXT UNIQUE,
        sandbox_id TEXT,
        status TEXT NOT NULL DEFAULT 'stopped',
        template TEXT,
        created_at INTEGER NOT NULL,
        last_active_at INTEGER NOT NULL,
        total_runtime_ms INTEGER NOT NULL DEFAULT 0,
        active_since INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_user_sandboxes_status
        ON user_sandboxes(status, last_active_at DESC);
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        agent_status TEXT NOT NULL,
        sandbox_id TEXT,
        user_id TEXT,
        pinned_at INTEGER,
        user_sandbox_id TEXT REFERENCES user_sandboxes(id) ON DELETE SET NULL,
        kind TEXT NOT NULL DEFAULT 'side' CHECK (kind IN ('main', 'side')),
        archived_at INTEGER,
        last_activity_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        ts INTEGER NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_session ON events(session_id, ts);
      -- 积分（成本治理）。列与 PG 版一一对应，幂等约定见 store.ts
      CREATE TABLE IF NOT EXISTS wallets (
        user_id TEXT PRIMARY KEY,
        balance INTEGER NOT NULL DEFAULT 0,
        granted_trial INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS credit_ledger (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        delta INTEGER NOT NULL,
        reason TEXT NOT NULL,
        ref TEXT,
        balance_after INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE (user_id, reason, ref)
      );
      CREATE INDEX IF NOT EXISTS idx_ledger_user ON credit_ledger(user_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS usage_records (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        session_id TEXT,
        record_type TEXT NOT NULL DEFAULT 'llm_turn',
        sandbox_id TEXT,
        sandbox_runtime_ms INTEGER NOT NULL DEFAULT 0,
        model TEXT,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        cost_micros INTEGER NOT NULL,
        credits_charged INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_usage_session ON usage_records(session_id);
      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        waffo_order_id TEXT,
        product_id TEXT NOT NULL,
        pack TEXT NOT NULL,
        amount TEXT NOT NULL,
        credits INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL,
        completed_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS approval_audits (
        id TEXT PRIMARY KEY,
        user_id TEXT,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        job_id TEXT,
        tool_call_id TEXT NOT NULL,
        category TEXT NOT NULL,
        risk_level TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        action TEXT NOT NULL,
        title TEXT NOT NULL,
        target TEXT NOT NULL,
        params_summary TEXT NOT NULL,
        spec_hash TEXT NOT NULL,
        status TEXT NOT NULL,
        decided_by TEXT,
        decision_reason TEXT,
        outcome TEXT,
        outcome_summary TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        decided_at INTEGER,
        executed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_approval_audits_session
        ON approval_audits(session_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_approval_audits_user
        ON approval_audits(user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_approval_audits_pending
        ON approval_audits(status, expires_at);
      CREATE TABLE IF NOT EXISTS spaces (
        id TEXT PRIMARY KEY,
        user_id TEXT,
        title TEXT NOT NULL,
        description TEXT,
        icon TEXT,
        html TEXT NOT NULL,
        data_json TEXT NOT NULL DEFAULT '{}',
        revision INTEGER NOT NULL DEFAULT 1,
        source_session_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_spaces_user
        ON spaces(user_id, updated_at DESC);
      CREATE TABLE IF NOT EXISTS space_runs (
        id TEXT PRIMARY KEY,
        space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
        user_id TEXT,
        action TEXT NOT NULL,
        payload_json TEXT NOT NULL DEFAULT '{}',
        prompt TEXT NOT NULL,
        status TEXT NOT NULL,
        result_json TEXT,
        summary TEXT,
        error TEXT,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_space_runs_space
        ON space_runs(space_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_space_runs_user
        ON space_runs(user_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS scheduled_tasks (
        id TEXT PRIMARY KEY,
        user_id TEXT,
        title TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('cron', 'hook')),
        schedule_expr TEXT NOT NULL,
        timezone TEXT NOT NULL DEFAULT 'UTC',
        prompt TEXT NOT NULL,
        check_script TEXT,
        verify_script TEXT,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused')),
        last_check_hash TEXT,
        last_check_output TEXT,
        last_check_at INTEGER,
        check_count INTEGER NOT NULL DEFAULT 0,
        wake_count INTEGER NOT NULL DEFAULT 0,
        last_run_at INTEGER,
        next_run_at INTEGER,
        last_run_status TEXT,
        last_run_summary TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_user
        ON scheduled_tasks(user_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_due
        ON scheduled_tasks(status, next_run_at);
      CREATE TABLE IF NOT EXISTS scheduled_task_runs (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
        user_id TEXT,
        trigger_type TEXT NOT NULL,
        status TEXT NOT NULL,
        agent_awakened INTEGER NOT NULL DEFAULT 0,
        check_output_before TEXT,
        check_output_after TEXT,
        now_then_verdict TEXT,
        now_then_reason TEXT,
        report_event_id TEXT,
        summary TEXT,
        error TEXT,
        started_at INTEGER NOT NULL,
        finished_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_scheduled_task_runs_task
        ON scheduled_task_runs(task_id, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_scheduled_task_runs_user
        ON scheduled_task_runs(user_id, started_at DESC);
      CREATE TABLE IF NOT EXISTS user_secrets (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        ciphertext TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (user_id, name)
      );
      CREATE INDEX IF NOT EXISTS idx_user_secrets_user
        ON user_secrets(user_id, updated_at DESC);

      -- CAS-282 Stage 6：L1 记忆/人格文件版本历史（回滚用；每文件留最近 20 版）
      CREATE TABLE IF NOT EXISTS memory_file_versions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        content TEXT NOT NULL,
        size INTEGER NOT NULL,
        source TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memver_user_name
        ON memory_file_versions(user_id, name, created_at DESC);
    `)
    this.migrateSchema()
    this.migrateLegacySandboxesSync()
    if (isMainSideChat()) this.migrateMainSideSessionsSync()
  }

  /** 老库平滑迁移：缺列补列，usage_records 放开 session_id NOT NULL 并补齐沙箱计费列与主/旁聊列 */
  private migrateSchema(): void {
    const sessionCols = this.db.prepare('PRAGMA table_info(sessions)').all() as unknown as TableInfoRow[]
    if (!sessionCols.some((c) => c.name === 'user_id')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN user_id TEXT')
    }
    if (!sessionCols.some((c) => c.name === 'pinned_at')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN pinned_at INTEGER')
    }
    if (!sessionCols.some((c) => c.name === 'user_sandbox_id')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN user_sandbox_id TEXT')
    }
    if (!sessionCols.some((c) => c.name === 'kind')) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN kind TEXT NOT NULL DEFAULT 'side'")
    }
    if (!sessionCols.some((c) => c.name === 'archived_at')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN archived_at INTEGER')
    }
    if (!sessionCols.some((c) => c.name === 'last_activity_at')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN last_activity_at INTEGER NOT NULL DEFAULT 0')
    }
    const sandboxCols = this.db.prepare('PRAGMA table_info(user_sandboxes)').all() as unknown as TableInfoRow[]
    if (!sandboxCols.some((c) => c.name === 'image_tag')) {
      this.db.exec('ALTER TABLE user_sandboxes ADD COLUMN image_tag TEXT')
    }
    if (!sandboxCols.some((c) => c.name === 'legacy_sandbox_id')) {
      this.db.exec('ALTER TABLE user_sandboxes ADD COLUMN legacy_sandbox_id TEXT')
    }
    if (!sandboxCols.some((c) => c.name === 'upgraded_at')) {
      this.db.exec('ALTER TABLE user_sandboxes ADD COLUMN upgraded_at INTEGER')
    }
    this.db.exec(`
      UPDATE sessions SET kind = 'side' WHERE kind IS NULL OR kind NOT IN ('main', 'side');
      UPDATE sessions SET last_activity_at = updated_at WHERE last_activity_at IS NULL OR last_activity_at = 0;
      CREATE INDEX IF NOT EXISTS idx_sessions_user_sandbox ON sessions(user_sandbox_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_one_main_per_user
        ON sessions(user_id) WHERE kind = 'main' AND user_id IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_one_main_open
        ON sessions(kind) WHERE kind = 'main' AND user_id IS NULL;
      CREATE INDEX IF NOT EXISTS idx_sessions_list
        ON sessions(user_id, archived_at, last_activity_at DESC);
    `)

    const usageCols = this.db.prepare('PRAGMA table_info(usage_records)').all() as unknown as TableInfoRow[]
    const sessionCol = usageCols.find((c) => c.name === 'session_id')
    const hasRecordType = usageCols.some((c) => c.name === 'record_type')
    const hasSandboxId = usageCols.some((c) => c.name === 'sandbox_id')
    const hasSandboxRuntime = usageCols.some((c) => c.name === 'sandbox_runtime_ms')

    if (sessionCol?.notnull === 1) {
      // 老库 session_id 是 NOT NULL：重建表放开约束并补齐新列，全量保留旧行
      this.db.exec('BEGIN IMMEDIATE')
      try {
        this.db.exec(`
          CREATE TABLE usage_records_v2 (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            session_id TEXT,
            record_type TEXT NOT NULL DEFAULT 'llm_turn',
            sandbox_id TEXT,
            sandbox_runtime_ms INTEGER NOT NULL DEFAULT 0,
            model TEXT,
            input_tokens INTEGER NOT NULL DEFAULT 0,
            output_tokens INTEGER NOT NULL DEFAULT 0,
            cache_read_tokens INTEGER NOT NULL DEFAULT 0,
            cache_write_tokens INTEGER NOT NULL DEFAULT 0,
            cost_micros INTEGER NOT NULL,
            credits_charged INTEGER NOT NULL,
            created_at INTEGER NOT NULL
          );
          INSERT INTO usage_records_v2 (
            id, user_id, session_id, record_type, sandbox_id, sandbox_runtime_ms,
            model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
            cost_micros, credits_charged, created_at
          )
          SELECT
            id, user_id, session_id,
            ${hasRecordType ? 'record_type' : "'llm_turn'"},
            ${hasSandboxId ? 'sandbox_id' : 'NULL'},
            ${hasSandboxRuntime ? 'sandbox_runtime_ms' : '0'},
            model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
            cost_micros, credits_charged, created_at
          FROM usage_records;
          DROP TABLE usage_records;
          ALTER TABLE usage_records_v2 RENAME TO usage_records;
          CREATE INDEX IF NOT EXISTS idx_usage_session ON usage_records(session_id);
          CREATE INDEX IF NOT EXISTS idx_usage_user_type ON usage_records(user_id, record_type, created_at DESC);
        `)
        this.db.exec('COMMIT')
      } catch (e) {
        this.db.exec('ROLLBACK')
        throw e
      }
    } else {
      if (!hasRecordType) {
        this.db.exec("ALTER TABLE usage_records ADD COLUMN record_type TEXT NOT NULL DEFAULT 'llm_turn'")
      }
      if (!hasSandboxId) {
        this.db.exec('ALTER TABLE usage_records ADD COLUMN sandbox_id TEXT')
      }
      if (!hasSandboxRuntime) {
        this.db.exec('ALTER TABLE usage_records ADD COLUMN sandbox_runtime_ms INTEGER NOT NULL DEFAULT 0')
      }
      this.db.exec('CREATE INDEX IF NOT EXISTS idx_usage_user_type ON usage_records(user_id, record_type, created_at DESC)')
    }
  }

  private migrateLegacySandboxesSync(): { migratedUsers: number; linkedSessions: number } {
    const groups = this.db
      .prepare('SELECT DISTINCT user_id FROM sessions')
      .all() as unknown as { user_id: string | null }[]

    let migratedUsers = 0
    let linkedSessions = 0
    const now = Date.now()

    for (const g of groups) {
      const key = sandboxRowKey(g.user_id)
      const existing = this.db
        .prepare('SELECT id FROM user_sandboxes WHERE id = ?')
        .get(key) as unknown as { id: string } | undefined

      if (!existing) {
        // 挑该用户最近活跃且有 sandbox_id 的会话种子化 user_sandboxes（优先匹配当前 provider）
        const candidates = (
          g.user_id
            ? this.db
                .prepare('SELECT sandbox_id, created_at, updated_at FROM sessions WHERE user_id = ? ORDER BY updated_at DESC')
                .all(g.user_id)
            : this.db
                .prepare('SELECT sandbox_id, created_at, updated_at FROM sessions WHERE user_id IS NULL ORDER BY updated_at DESC')
                .all()
        ) as unknown as { sandbox_id: string | null; created_at: number; updated_at: number }[]

        const matching = candidates.find((c) => currentSandboxId(c.sandbox_id) !== undefined)
        const anyWithSbx = matching ?? candidates.find((c) => c.sandbox_id)
        const latest = anyWithSbx ?? candidates[0]
        const rawSandboxId = anyWithSbx?.sandbox_id ?? null
        const status: SandboxStatus = rawSandboxId ? 'paused' : 'stopped'

        this.db
          .prepare(
            `INSERT INTO user_sandboxes
               (id, user_id, sandbox_id, status, template, created_at, last_active_at, total_runtime_ms, active_since)
             VALUES (?, ?, ?, ?, NULL, ?, ?, 0, NULL)
             ON CONFLICT (id) DO NOTHING`,
          )
          .run(key, g.user_id ?? null, rawSandboxId, status, latest?.created_at ?? now, latest?.updated_at ?? now)
        migratedUsers++
      }

      const res = g.user_id
        ? this.db
            .prepare('UPDATE sessions SET user_sandbox_id = ? WHERE user_id = ? AND user_sandbox_id IS NULL')
            .run(key, g.user_id)
        : this.db
            .prepare('UPDATE sessions SET user_sandbox_id = ? WHERE user_id IS NULL AND user_sandbox_id IS NULL')
            .run(key)
      linkedSessions += Number(res.changes ?? 0)
    }

    return { migratedUsers, linkedSessions }
  }

  async migrateLegacySandboxes(): Promise<{ migratedUsers: number; linkedSessions: number }> {
    return this.migrateLegacySandboxesSync()
  }

  /**
   * 存量老会话迁移（CAS-278）：
   * 策略 = 老 session 全部保持 kind='side'（零数据修改、不把历史临时任务错升为不可删 main），
   * 为每个已有用户分组幂等补建一条干净的唯一 main session，并回填 last_activity_at。
   */
  private migrateMainSideSessionsSync(): { createdMains: number; backfilledSessions: number } {
    const backfilled = this.db
      .prepare('UPDATE sessions SET last_activity_at = updated_at WHERE last_activity_at IS NULL OR last_activity_at = 0')
      .run()
    const groups = this.db
      .prepare('SELECT DISTINCT user_id FROM sessions')
      .all() as unknown as { user_id: string | null }[]

    let createdMains = 0
    for (const g of groups) {
      const uid = g.user_id ?? undefined
      const existed = this.getMainSessionRowSync(uid)
      if (!existed) {
        this.ensureMainSessionSync(uid)
        createdMains++
      }
    }
    return { createdMains, backfilledSessions: Number(backfilled.changes ?? 0) }
  }

  async migrateMainSideSessions(): Promise<{ createdMains: number; backfilledSessions: number }> {
    return this.migrateMainSideSessionsSync()
  }

  private getMainSessionRowSync(userId?: string): SessionRow | undefined {
    const base = `SELECT s.*, us.sandbox_id AS user_sbx_id, us.status AS user_sbx_status
                  FROM sessions s
                  LEFT JOIN user_sandboxes us ON us.id = s.user_sandbox_id`
    return (
      userId
        ? this.db.prepare(`${base} WHERE s.user_id = ? AND s.kind = 'main' LIMIT 1`).get(userId)
        : this.db.prepare(`${base} WHERE s.user_id IS NULL AND s.kind = 'main' LIMIT 1`).get()
    ) as unknown as SessionRow | undefined
  }

  private ensureMainSessionSync(userId?: string): SessionSummary {
    const existing = this.getMainSessionRowSync(userId)
    if (existing) return toSummary(existing)

    const now = Date.now()
    const shared = isSharedSandbox()
    const userSandboxId = shared ? this.ensureUserSandboxRowSync(userId, now) : null
    const id = nid()
    try {
      this.db
        .prepare(
          `INSERT INTO sessions
             (id, title, created_at, updated_at, last_activity_at, agent_status, user_id, user_sandbox_id, kind, archived_at)
           VALUES (?, ?, ?, ?, ?, 'stopped', ?, ?, 'main', NULL)`,
        )
        .run(id, DEFAULT_MAIN_TITLE, now, now, now, userId ?? null, userSandboxId)
    } catch (e) {
      // 并发插入命中唯一索引（idx_sessions_one_main_*）→ 读回赢家行
      const winner = this.getMainSessionRowSync(userId)
      if (winner) return toSummary(winner)
      throw e
    }
    const created = this.getMainSessionRowSync(userId)
    if (!created) throw new Error('ensureMainSession 插入后读取失败')
    return toSummary(created)
  }

  async ensureMainSession(userId?: string): Promise<SessionSummary> {
    return this.ensureMainSessionSync(userId)
  }

  async getMainSession(userId?: string): Promise<SessionSummary | undefined> {
    const row = this.getMainSessionRowSync(userId)
    return row ? toSummary(row) : undefined
  }

  /** 会话属主（NULL = 鉴权引入前的存量，封存不可见）；会话不存在返回 undefined */
  async sessionOwner(id: string): Promise<string | null | undefined> {
    const row = this.db.prepare('SELECT user_id FROM sessions WHERE id = ?').get(id) as unknown as
      | { user_id: string | null }
      | undefined
    return row?.user_id
  }

  private ensureUserSandboxRowSync(userId?: string | null, now = Date.now()): string {
    const key = sandboxRowKey(userId)
    const realUserId = userId?.trim() || null
    this.db
      .prepare(
        `INSERT INTO user_sandboxes
           (id, user_id, sandbox_id, status, template, created_at, last_active_at, total_runtime_ms, active_since)
         VALUES (?, ?, NULL, 'stopped', NULL, ?, ?, 0, NULL)
         ON CONFLICT (id) DO NOTHING`,
      )
      .run(key, realUserId, now, now)
    return key
  }

  async createSession(
    title = DEFAULT_SIDE_TITLE,
    userId?: string,
    kind: SessionKind = 'side',
  ): Promise<SessionSummary> {
    if (kind === 'main' && isMainSideChat()) {
      return this.ensureMainSessionSync(userId)
    }
    const now = Date.now()
    const shared = isSharedSandbox()
    const userSandboxId = shared ? this.ensureUserSandboxRowSync(userId, now) : null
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
    this.db
      .prepare(
        `INSERT INTO sessions
           (id, title, created_at, updated_at, last_activity_at, agent_status, user_id, user_sandbox_id, kind, archived_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(summary.id, title, now, now, now, 'stopped', userId ?? null, userSandboxId, effectiveKind)
    return summary
  }

  async getSession(id: string): Promise<SessionSummary | undefined> {
    const row = this.db
      .prepare(
        `SELECT s.*, us.sandbox_id AS user_sbx_id, us.status AS user_sbx_status
         FROM sessions s
         LEFT JOIN user_sandboxes us ON us.id = s.user_sandbox_id
         WHERE s.id = ?`,
      )
      .get(id) as unknown as SessionRow | undefined
    return row ? toSummary(row) : undefined
  }

  /**
   * 列会话。鉴权模式传 userId 只列自己的；开放模式（userId 恒 undefined）列全部，
   * 行为与鉴权引入前一致。封存的存量会话（user_id IS NULL）只在开放模式可见。
   * 排序：置顶优先（pinned_at 非 NULL）→ main → 最近实质活跃（last_activity_at DESC）。
   */
  async listSessions(userId?: string, opts?: ListSessionsOptions): Promise<SessionSummary[]> {
    const includeArchived = opts?.includeArchived === true
    const base = `SELECT s.*, us.sandbox_id AS user_sbx_id, us.status AS user_sbx_status
                  FROM sessions s
                  LEFT JOIN user_sandboxes us ON us.id = s.user_sandbox_id`
    const where: string[] = []
    const params: unknown[] = []
    if (userId) {
      where.push('s.user_id = ?')
      params.push(userId)
    }
    if (!includeArchived) {
      where.push('s.archived_at IS NULL')
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
    const order =
      "ORDER BY (s.pinned_at IS NULL), (s.kind != 'main'), COALESCE(NULLIF(s.last_activity_at, 0), s.updated_at) DESC"
    const rows = this.db.prepare(`${base} ${whereSql} ${order}`).all(...(params as never[])) as unknown as SessionRow[]
    return rows.map(toSummary)
  }

  /** 同步外观：SQLite 本就同步，直接写。语义（同 id upsert、游标）见 store.ts */
  append(sessionId: string, event: AgentEvent): void {
    const updates: string[] = ['updated_at = ?']
    const params: unknown[] = [event.timestamp]

    if (isActivityEvent(event)) {
      updates.push('last_activity_at = MAX(COALESCE(last_activity_at, 0), ?)')
      params.push(event.timestamp)
    }
    if (event.type === 'statusUpdate') {
      updates.push('agent_status = ?')
      params.push(event.agentStatus)
    }
    if (event.type === 'sandboxUpdate') {
      const shared = event.shared ?? isSharedSandbox()
      if (shared) {
        const ownerRow = this.db
          .prepare('SELECT user_id FROM sessions WHERE id = ?')
          .get(sessionId) as unknown as { user_id: string | null } | undefined
        if (ownerRow) {
          const key = this.ensureUserSandboxRowSync(ownerRow.user_id, event.timestamp)
          const stored = storedSandboxId(event.sandboxId)
          this.db
            .prepare(
              `UPDATE user_sandboxes
               SET sandbox_id = ?, status = ?, last_active_at = ?
               WHERE id = ?`,
            )
            .run(stored, event.status, event.timestamp, key)
          updates.push('user_sandbox_id = ?')
          params.push(key)
        }
      } else {
        updates.push('sandbox_id = ?')
        params.push(storedSandboxId(event.sandboxId))
      }
    }
    // 首条用户消息当旁聊临时标题（不改 main 标题；后续异步标题生成可进一步精炼）；
    // 若用户向已归档旁聊发新消息，自动取消归档
    if (event.type === 'chat' && event.sender === 'user') {
      updates.push("title = CASE WHEN kind != 'main' AND title = '新任务' THEN ? ELSE title END")
      params.push(event.content.slice(0, 40))
      updates.push('archived_at = NULL')
    }
    params.push(sessionId)
    this.db
      .prepare(`UPDATE sessions SET ${updates.join(', ')} WHERE id = ?`)
      .run(...(params as never[]))

    if (event.noPersistent) return

    // 同 id 就地更新（流式消息、工具进展）—— 主键冲突 REPLACE
    this.db
      .prepare(
        'INSERT INTO events (id, session_id, ts, payload) VALUES (?, ?, ?, ?) ' +
          'ON CONFLICT(id) DO UPDATE SET ts = excluded.ts, payload = excluded.payload',
      )
      .run(event.id, sessionId, event.timestamp, JSON.stringify(event))
  }

  async recentHandoffs(sessionId: string) {
    // 逆向使用 idx_events_session，保持与 eventsSince 相同的同毫秒排序。
    const rows = this.db
      .prepare('SELECT payload FROM events WHERE session_id = ? ORDER BY ts DESC, rowid DESC')
      .iterate(sessionId)
    function* newestFirst() {
      for (const row of rows) yield JSON.parse(row.payload as string) as AgentEvent
    }
    return collectRecentHandoffs(newestFirst())
  }

  // Bound both event count and payload. Never replay a session for one click.
  async eventsForInsight(sessionId: string, ids: string[], from?: number, to?: number): Promise<AgentEvent[]> {
    const byId = ids.length > 0
    if (ids.length > 64 || (!byId && (from == null || to == null))) return []
    const filter = byId ? 'id IN (' + ids.map(() => '?').join(',') + ')' : 'ts BETWEEN ? AND ?'
    const rows = this.db.prepare(
      'SELECT CASE WHEN length(CAST(payload AS BLOB)) <= 131072 THEN payload END AS payload FROM events WHERE session_id=? AND ' +
      filter + (byId ? '' : ' ORDER BY ts, rowid LIMIT 65')
    ).iterate(sessionId, ...(byId ? ids : [from!, to!]))
    const result: AgentEvent[] = []
    let bytes = 0
    for (const {payload} of rows) {
      if (typeof payload !== 'string' || (bytes += Buffer.byteLength(payload)) > 524288) break
      result.push(JSON.parse(payload))
    }
    return result
  }

  /** 含游标查询，避免最新游标被当成未知而全量重放 */
  async eventsSince(sessionId: string, lastMessageId?: string): Promise<AgentEvent[]> {
    let rows: EventRow[]
    if (!lastMessageId) {
      rows = this.db
        .prepare('SELECT payload FROM events WHERE session_id = ? ORDER BY ts, rowid')
        .all(sessionId) as unknown as EventRow[]
    } else {
      rows = this.db
        .prepare(
          `SELECT payload FROM events WHERE session_id = ? AND (ts, rowid) >= (
             SELECT ts, rowid FROM events WHERE id = ? AND session_id = ?
           ) ORDER BY ts, rowid`,
        )
        .all(sessionId, lastMessageId, sessionId) as unknown as EventRow[]
      if (!rows.length) return this.eventsSince(sessionId)
      return resumeEvents(rows.map(r => JSON.parse(r.payload) as AgentEvent))
    }
    return rows.map(r => JSON.parse(r.payload) as AgentEvent)
  }

  // ── 凭据保险箱（CAS-281 Stage 5） ──────────────────────────────────
  async listSecrets(userId: string | null): Promise<UserSecretRecord[]> {
    const rows = this.db
      .prepare('SELECT * FROM user_secrets WHERE user_id = ? ORDER BY updated_at DESC')
      .all(userSandboxKey(userId)) as unknown as {
      id: string; user_id: string; name: string; ciphertext: string
      created_at: number; updated_at: number
    }[]
    return rows.map((r) => ({
      id: r.id,
      userId: r.user_id,
      name: r.name,
      ciphertext: r.ciphertext,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }))
  }

  async putSecret(rec: { id: string; userId: string; name: string; ciphertext: string; now?: number }): Promise<UserSecretRecord> {
    const now = rec.now ?? Date.now()
    this.db
      .prepare(
        `INSERT INTO user_secrets (id, user_id, name, ciphertext, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id, name)
         DO UPDATE SET ciphertext = excluded.ciphertext, updated_at = excluded.updated_at`,
      )
      .run(rec.id, userSandboxKey(rec.userId), rec.name, rec.ciphertext, now, now)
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
    const r = this.db
      .prepare('SELECT * FROM user_secrets WHERE user_id = ? AND name = ?')
      .get(userSandboxKey(userId), name) as unknown as
      | { id: string; user_id: string; name: string; ciphertext: string; created_at: number; updated_at: number }
      | undefined
    if (!r) return undefined
    return {
      id: r.id,
      userId: r.user_id,
      name: r.name,
      ciphertext: r.ciphertext,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }
  }

  async deleteSecret(userId: string | null, name: string): Promise<boolean> {
    const r = this.db
      .prepare('DELETE FROM user_secrets WHERE user_id = ? AND name = ?')
      .run(userSandboxKey(userId), name)
    return r.changes > 0
  }

  // ── L1 文件版本历史（CAS-282 Stage 6） ───────────────────────────────
  async listMemoryFileVersions(userId: string | null, name: MemoryFileName, limit = 20): Promise<MemoryFileVersionRecord[]> {
    const rows = this.db
      .prepare(
        'SELECT * FROM memory_file_versions WHERE user_id = ? AND name = ? ORDER BY created_at DESC LIMIT ?',
      )
      .all(userSandboxKey(userId), name, Math.max(1, Math.min(100, limit))) as unknown as Array<{
      id: string; user_id: string; name: string; content: string; size: number; source: string; created_at: number
    }>
    return rows.map((r) => ({
      id: r.id,
      userId: r.user_id,
      name: r.name as MemoryFileVersionRecord['name'],
      content: r.content,
      size: r.size,
      source: r.source as MemoryFileVersionRecord['source'],
      createdAt: r.created_at,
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
    const key = userSandboxKey(rec.userId)
    const size = Buffer.byteLength(rec.content, 'utf8')
    this.db
      .prepare(
        `INSERT INTO memory_file_versions (id, user_id, name, content, size, source, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(rec.id, key, rec.name, rec.content, size, rec.source, now)
    // 每文件最多留 20 版，超出裁剪最旧
    this.db
      .prepare(
        `DELETE FROM memory_file_versions WHERE user_id = ? AND name = ? AND id NOT IN (
           SELECT id FROM memory_file_versions WHERE user_id = ? AND name = ? ORDER BY created_at DESC LIMIT 20
         )`,
      )
      .run(key, rec.name, key, rec.name)
    return { id: rec.id, userId: key, name: rec.name, content: rec.content, size, source: rec.source, createdAt: now }
  }

  async close(): Promise<void> {
    this.db.close()
  }

  async renameSession(id: string, title: string): Promise<void> {
    this.db.prepare('UPDATE sessions SET title = ? WHERE id = ?').run(title, id)
  }

  async setPinned(id: string, pinned: boolean): Promise<void> {
    this.db.prepare('UPDATE sessions SET pinned_at = ? WHERE id = ?').run(pinned ? Date.now() : null, id)
  }

  async setArchived(id: string, archived: boolean): Promise<boolean> {
    const row = this.db.prepare('SELECT kind FROM sessions WHERE id = ?').get(id) as unknown as
      | { kind: SessionKind }
      | undefined
    if (!row) return false
    if (archived && row.kind === 'main') return false
    const res = this.db
      .prepare('UPDATE sessions SET archived_at = ? WHERE id = ?')
      .run(archived ? Date.now() : null, id)
    return Number(res.changes ?? 0) > 0
  }

  async deleteSession(id: string): Promise<boolean> {
    const row = this.db.prepare('SELECT kind FROM sessions WHERE id = ?').get(id) as unknown as
      | { kind: SessionKind }
      | undefined
    if (!row) return false
    // 按持久化 kind 无条件保护 main session，避免关闭 MAIN_SIDE_CHAT=0 期间误删主聊导致数据丢失
    if (row.kind === 'main') return false
    this.db.prepare('DELETE FROM events WHERE session_id = ?').run(id)
    const res = this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id)
    return Number(res.changes ?? 0) > 0
  }

  async searchMessages(opts: SearchMessagesOptions): Promise<SearchHit[]> {
    const terms = parseSearchTerms(opts.query)
    if (!terms.length) return []
    const limit = Math.max(1, Math.min(50, opts.limit ?? 30))
    const includeArchived = opts.includeArchived !== false

    const where: string[] = ["json_extract(e.payload, '$.type') = 'chat'"]
    const params: unknown[] = []
    if (opts.userId) {
      where.push('s.user_id = ?')
      params.push(opts.userId)
    }
    if (!includeArchived) {
      where.push('s.archived_at IS NULL')
    }
    for (const term of terms) {
      where.push("lower(COALESCE(json_extract(e.payload, '$.content'), '')) LIKE ? ESCAPE '\\'")
      params.push(`%${escapeLike(term.toLowerCase())}%`)
    }
    params.push(limit)

    const msgRows = this.db
      .prepare(
        `SELECT e.id AS event_id, e.session_id, e.ts,
                s.title AS session_title, s.kind AS session_kind, s.archived_at,
                json_extract(e.payload, '$.sender') AS sender,
                json_extract(e.payload, '$.content') AS content
         FROM events e
         JOIN sessions s ON s.id = e.session_id
         WHERE ${where.join(' AND ')}
         ORDER BY e.ts DESC
         LIMIT ?`,
      )
      .all(...(params as never[])) as unknown as Array<{
        event_id: string
        session_id: string
        ts: number
        session_title: string
        session_kind: SessionKind
        archived_at: number | null
        sender: 'user' | 'assistant'
        content: string
      }>

    const hits: SearchHit[] = msgRows.map((r) => ({
      sessionId: r.session_id,
      sessionTitle: r.session_title,
      sessionKind: r.session_kind === 'main' ? 'main' : 'side',
      archived: r.archived_at != null,
      eventId: r.event_id,
      sender: r.sender,
      snippet: buildSearchSnippet(String(r.content ?? ''), terms),
      timestamp: r.ts,
    }))

    if (hits.length < limit) {
      const seenSessions = new Set(hits.map((h) => h.sessionId))
      const tWhere: string[] = []
      const tParams: unknown[] = []
      if (opts.userId) {
        tWhere.push('s.user_id = ?')
        tParams.push(opts.userId)
      }
      if (!includeArchived) {
        tWhere.push('s.archived_at IS NULL')
      }
      for (const term of terms) {
        tWhere.push("lower(s.title) LIKE ? ESCAPE '\\'")
        tParams.push(`%${escapeLike(term.toLowerCase())}%`)
      }
      tParams.push(limit)
      const titleRows = this.db
        .prepare(
          `SELECT s.id, s.title, s.kind, s.archived_at,
                  COALESCE(NULLIF(s.last_activity_at, 0), s.updated_at) AS ts
           FROM sessions s
           WHERE ${tWhere.join(' AND ')}
           ORDER BY ts DESC
           LIMIT ?`,
        )
        .all(...(tParams as never[])) as unknown as Array<{
          id: string
          title: string
          kind: SessionKind
          archived_at: number | null
          ts: number
        }>
      for (const r of titleRows) {
        if (seenSessions.has(r.id) || hits.length >= limit) continue
        seenSessions.add(r.id)
        hits.push({
          sessionId: r.id,
          sessionTitle: r.title,
          sessionKind: r.kind === 'main' ? 'main' : 'side',
          archived: r.archived_at != null,
          snippet: r.title,
          timestamp: r.ts,
        })
      }
    }

    return hits
  }

  // ── 一用户一沙箱（user_sandboxes） ──

  async getUserSandbox(userId?: string | null): Promise<UserSandboxRecord | undefined> {
    const key = sandboxRowKey(userId)
    const row = this.db
      .prepare('SELECT * FROM user_sandboxes WHERE id = ?')
      .get(key) as unknown as UserSandboxRow | undefined
    return row ? toUserSandbox(row) : undefined
  }

  async upsertUserSandbox(input: UpsertUserSandboxInput): Promise<UserSandboxRecord> {
    const now = input.now ?? Date.now()
    const key = sandboxRowKey(input.userId)
    const realUserId = input.userId?.trim() || null

    this.db.exec('BEGIN IMMEDIATE')
    try {
      const existing = this.db
        .prepare('SELECT * FROM user_sandboxes WHERE id = ?')
        .get(key) as unknown as UserSandboxRow | undefined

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
      const nextUpgradedAt = input.upgradedAt ?? existing?.upgraded_at ?? null

      let totalRuntimeMs = existing?.total_runtime_ms ?? 0
      let activeSince = existing?.active_since ?? null

      if (input.status === 'running') {
        if (input.resetActiveSince || activeSince == null) activeSince = now
      } else if (input.status === 'paused' || input.status === 'stopped') {
        if (activeSince != null) {
          totalRuntimeMs += Math.max(0, now - activeSince)
          activeSince = null
        }
      }

      if (!existing) {
        this.db
          .prepare(
            `INSERT INTO user_sandboxes
               (id, user_id, sandbox_id, status, template, created_at, last_active_at, total_runtime_ms, active_since, image_tag, legacy_sandbox_id, upgraded_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(key, realUserId, nextSandboxId, input.status, nextTemplate, now, now, totalRuntimeMs, activeSince, nextImageTag, nextLegacyId, nextUpgradedAt)
      } else {
        this.db
          .prepare(
            `UPDATE user_sandboxes
             SET sandbox_id = ?, status = ?, template = ?, last_active_at = ?, total_runtime_ms = ?, active_since = ?, image_tag = ?, legacy_sandbox_id = ?, upgraded_at = ?
             WHERE id = ?`,
          )
          .run(nextSandboxId, input.status, nextTemplate, now, totalRuntimeMs, activeSince, nextImageTag, nextLegacyId, nextUpgradedAt, key)
      }

      const updated = this.db
        .prepare('SELECT * FROM user_sandboxes WHERE id = ?')
        .get(key) as unknown as UserSandboxRow
      this.db.exec('COMMIT')
      return toUserSandbox(updated)
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  async touchUserSandbox(userId?: string | null, now = Date.now()): Promise<void> {
    const key = sandboxRowKey(userId)
    this.db.prepare('UPDATE user_sandboxes SET last_active_at = ? WHERE id = ?').run(now, key)
  }

  async flushUserSandboxRuntime(
    userId?: string | null,
    nextStatus?: SandboxStatus,
    now = Date.now(),
  ): Promise<{ prevTotalMs: number; deltaMs: number; record?: UserSandboxRecord }> {
    const key = sandboxRowKey(userId)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const row = this.db
        .prepare('SELECT * FROM user_sandboxes WHERE id = ?')
        .get(key) as unknown as UserSandboxRow | undefined
      if (!row) {
        this.db.exec('COMMIT')
        return { prevTotalMs: 0, deltaMs: 0 }
      }
      const prevTotalMs = row.total_runtime_ms
      const deltaMs = row.active_since != null ? Math.max(0, now - row.active_since) : 0
      const finalStatus = nextStatus ?? row.status
      const nextActiveSince = finalStatus === 'running' ? now : null
      const nextTotal = prevTotalMs + deltaMs
      this.db
        .prepare(
          `UPDATE user_sandboxes
           SET status = ?, last_active_at = ?, total_runtime_ms = ?, active_since = ?
           WHERE id = ?`,
        )
        .run(finalStatus, now, nextTotal, nextActiveSince, key)
      const updated = this.db
        .prepare('SELECT * FROM user_sandboxes WHERE id = ?')
        .get(key) as unknown as UserSandboxRow
      this.db.exec('COMMIT')
      return { prevTotalMs, deltaMs, record: toUserSandbox(updated) }
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  async linkSessionSandbox(sessionId: string, userId?: string | null): Promise<void> {
    const key = this.ensureUserSandboxRowSync(userId)
    this.db.prepare('UPDATE sessions SET user_sandbox_id = ? WHERE id = ?').run(key, sessionId)
  }

  async listUserSandboxes(): Promise<UserSandboxRecord[]> {
    const rows = this.db
      .prepare('SELECT * FROM user_sandboxes ORDER BY last_active_at DESC')
      .all() as unknown as UserSandboxRow[]
    return rows.map(toUserSandbox)
  }

  // ── 积分（幂等约定见 store.ts；SQLite 单进程同步，BEGIN 即原子） ──

  private ensureWalletRow(userId: string, now: number): void {
    this.db
      .prepare('INSERT INTO wallets (user_id, balance, granted_trial, updated_at) VALUES (?, 0, 0, ?) ON CONFLICT (user_id) DO NOTHING')
      .run(userId, now)
  }

  async ensureWallet(userId: string, trialCredits: number): Promise<number> {
    const now = Date.now()
    this.ensureWalletRow(userId, now)
    if (trialCredits > 0) {
      const r = this.db
        .prepare('UPDATE wallets SET granted_trial = 1, balance = balance + ?, updated_at = ? WHERE user_id = ? AND granted_trial = 0 RETURNING balance')
        .get(trialCredits, now, userId) as unknown as { balance: number } | undefined
      if (r) {
        this.db
          .prepare('INSERT INTO credit_ledger (id, user_id, delta, reason, ref, balance_after, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING')
          .run(nid(), userId, trialCredits, 'trial', 'signup', r.balance, now)
      }
    }
    return this.getBalance(userId)
  }

  async getBalance(userId: string): Promise<number> {
    const r = this.db.prepare('SELECT balance FROM wallets WHERE user_id = ?').get(userId) as unknown as
      | { balance: number }
      | undefined
    return r?.balance ?? 0
  }

  async chargeUsage(rec: UsageCharge): Promise<number> {
    const now = Date.now()
    const id = nid()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.ensureWalletRow(rec.userId, now)
      this.db
        .prepare(
          `INSERT INTO usage_records (id, user_id, session_id, record_type, sandbox_id, sandbox_runtime_ms,
             model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
             cost_micros, credits_charged, created_at)
           VALUES (?, ?, ?, 'llm_turn', ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id, rec.userId, rec.sessionId, rec.sandboxId ?? null, rec.model ?? null,
          rec.input, rec.output, rec.cacheRead, rec.cacheWrite,
          Math.round(rec.costUsd * 1e6), rec.credits, now,
        )
      const r = this.db
        .prepare('UPDATE wallets SET balance = balance - ?, updated_at = ? WHERE user_id = ? RETURNING balance')
        .get(rec.credits, now, rec.userId) as unknown as { balance: number }
      this.db
        .prepare('INSERT INTO credit_ledger (id, user_id, delta, reason, ref, balance_after, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(nid(), rec.userId, -rec.credits, 'usage', id, r.balance, now)
      this.db.exec('COMMIT')
      return r.balance
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  async recordSandboxUsage(rec: SandboxUsageCharge): Promise<number | null> {
    if (rec.runtimeMs <= 0) return null
    const now = Date.now()
    const id = nid()
    const userKey = userSandboxKey(rec.userId)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db
        .prepare(
          `INSERT INTO usage_records (id, user_id, session_id, record_type, sandbox_id, sandbox_runtime_ms,
             model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
             cost_micros, credits_charged, created_at)
           VALUES (?, ?, NULL, 'sandbox_runtime', ?, ?, NULL, 0, 0, 0, 0, ?, ?, ?)`,
        )
        .run(id, userKey, rec.sandboxId, rec.runtimeMs, Math.round(rec.costUsd * 1e6), rec.credits, now)

      let balance: number | null = null
      if (rec.userId && rec.credits > 0) {
        this.ensureWalletRow(rec.userId, now)
        const r = this.db
          .prepare('UPDATE wallets SET balance = balance - ?, updated_at = ? WHERE user_id = ? RETURNING balance')
          .get(rec.credits, now, rec.userId) as unknown as { balance: number }
        balance = r.balance
        this.db
          .prepare('INSERT INTO credit_ledger (id, user_id, delta, reason, ref, balance_after, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(nid(), rec.userId, -rec.credits, 'usage', id, balance, now)
      }
      this.db.exec('COMMIT')
      return balance
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  async sumUserSandboxUsage(userId?: string | null): Promise<UserSandboxUsageSummary> {
    const key = userSandboxKey(userId)
    const r = this.db
      .prepare(
        `SELECT
           COALESCE(SUM(sandbox_runtime_ms), 0) AS totalRuntimeMs,
           COALESCE(SUM(cost_micros), 0) AS totalCostMicros,
           COALESCE(SUM(credits_charged), 0) AS totalCredits
         FROM usage_records
         WHERE user_id = ? AND record_type = 'sandbox_runtime'`,
      )
      .get(key) as unknown as UserSandboxUsageSummary
    return {
      totalRuntimeMs: r.totalRuntimeMs ?? 0,
      totalCostMicros: r.totalCostMicros ?? 0,
      totalCredits: r.totalCredits ?? 0,
    }
  }

  async recordLlmUsage(rec: UsageCharge): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO usage_records (id, user_id, session_id, record_type, sandbox_id, sandbox_runtime_ms,
           model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
           cost_micros, credits_charged, created_at)
         VALUES (?, ?, ?, 'llm_turn', ?, 0, ?, ?, ?, ?, ?, ?, 0, ?)`,
      )
      .run(
        nid(), rec.userId, rec.sessionId, rec.sandboxId ?? null, rec.model ?? null,
        rec.input, rec.output, rec.cacheRead, rec.cacheWrite,
        Math.round(rec.costUsd * 1e6), Date.now(),
      )
  }

  async sumUserLlmUsage(userId: string): Promise<UserLlmUsageSummary> {
    const r = this.db
      .prepare(
        `SELECT
           COUNT(*) AS turns,
           COALESCE(SUM(input_tokens), 0) AS totalInputTokens,
           COALESCE(SUM(output_tokens), 0) AS totalOutputTokens,
           COALESCE(SUM(cost_micros), 0) AS totalCostMicros,
           COALESCE(SUM(credits_charged), 0) AS totalCredits
         FROM usage_records
         WHERE user_id = ? AND record_type = 'llm_turn'`,
      )
      .get(userId) as unknown as UserLlmUsageSummary
    return {
      turns: r.turns ?? 0,
      totalInputTokens: r.totalInputTokens ?? 0,
      totalOutputTokens: r.totalOutputTokens ?? 0,
      totalCostMicros: r.totalCostMicros ?? 0,
      totalCredits: r.totalCredits ?? 0,
    }
  }

  async listUserUsageRecords(userId: string, limit = 30): Promise<UsageRecordEntry[]> {
    const rows = this.db
      .prepare(
        `SELECT id, record_type, session_id, sandbox_id, sandbox_runtime_ms, model,
                input_tokens, output_tokens, cost_micros, credits_charged, created_at
         FROM usage_records WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`,
      )
      .all(userId, Math.max(1, Math.min(100, limit))) as unknown as {
      id: string; record_type: UsageRecordType; session_id: string | null; sandbox_id: string | null
      sandbox_runtime_ms: number; model: string | null; input_tokens: number; output_tokens: number
      cost_micros: number; credits_charged: number; created_at: number
    }[]
    return rows.map((r) => ({
      id: r.id,
      recordType: r.record_type,
      sessionId: r.session_id,
      sandboxId: r.sandbox_id ?? undefined,
      sandboxRuntimeMs: r.sandbox_runtime_ms,
      model: r.model ?? undefined,
      inputTokens: r.input_tokens,
      outputTokens: r.output_tokens,
      costMicros: r.cost_micros,
      creditsCharged: r.credits_charged,
      createdAt: r.created_at,
    }))
  }

  async sumSessionCredits(sessionId: string): Promise<number> {
    const r = this.db
      .prepare("SELECT COALESCE(SUM(credits_charged), 0) AS total FROM usage_records WHERE session_id = ? AND record_type = 'llm_turn'")
      .get(sessionId) as unknown as { total: number }
    return r.total
  }

  async recentLedger(userId: string, limit = 20): Promise<LedgerEntry[]> {
    const rows = this.db
      .prepare('SELECT * FROM credit_ledger WHERE user_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(userId, limit) as unknown as {
      id: string; delta: number; reason: LedgerEntry['reason']; ref: string | null
      balance_after: number; created_at: number
    }[]
    return rows.map((r) => ({
      id: r.id,
      delta: r.delta,
      reason: r.reason,
      ref: r.ref,
      balanceAfter: r.balance_after,
      createdAt: r.created_at,
    }))
  }

  async createOrder(o: CreditOrder): Promise<void> {
    this.db
      .prepare('INSERT INTO orders (id, user_id, product_id, pack, amount, credits, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(o.id, o.userId, o.productId, o.pack, o.amount, o.credits, 'pending', o.createdAt)
  }

  async completeOrder(orderId: string, waffoOrderId: string): Promise<{ userId: string; balance: number } | false> {
    const now = Date.now()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const o = this.db
        .prepare("UPDATE orders SET status = 'completed', waffo_order_id = ?, completed_at = ? WHERE id = ? AND status = 'pending' RETURNING user_id, credits")
        .get(waffoOrderId, now, orderId) as unknown as { user_id: string; credits: number } | undefined
      if (!o) {
        this.db.exec('ROLLBACK')
        return false
      }
      this.ensureWalletRow(o.user_id, now)
      const w = this.db
        .prepare('UPDATE wallets SET balance = balance + ?, updated_at = ? WHERE user_id = ? RETURNING balance')
        .get(o.credits, now, o.user_id) as unknown as { balance: number }
      this.db
        .prepare('INSERT INTO credit_ledger (id, user_id, delta, reason, ref, balance_after, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING')
        .run(nid(), o.user_id, o.credits, 'purchase', orderId, w.balance, now)
      this.db.exec('COMMIT')
      return { userId: o.user_id, balance: w.balance }
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  async failOrder(orderId: string): Promise<void> {
    this.db.prepare("UPDATE orders SET status = 'failed' WHERE id = ? AND status = 'pending'").run(orderId)
  }

  async grantCredits(userId: string, credits: number, ref: string): Promise<number> {
    const now = Date.now()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.ensureWalletRow(userId, now)
      const w = this.db
        .prepare('UPDATE wallets SET balance = balance + ?, updated_at = ? WHERE user_id = ? RETURNING balance')
        .get(credits, now, userId) as unknown as { balance: number }
      this.db
        .prepare('INSERT INTO credit_ledger (id, user_id, delta, reason, ref, balance_after, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING')
        .run(nid(), userId, credits, 'adjust', ref, w.balance, now)
      this.db.exec('COMMIT')
      return w.balance
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  // ── 危险动作审批与熔断审计（approval_audits，CAS-279） ──

  async createApprovalAudit(rec: ApprovalAuditRecord): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO approval_audits (
           id, user_id, session_id, job_id, tool_call_id,
           category, risk_level, tool_name, action, title, target, params_summary, spec_hash,
           status, decided_by, decision_reason, outcome, outcome_summary,
           created_at, expires_at, decided_at, executed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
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
      )
  }

  async resolveApprovalAudit(id: string, update: ResolveApprovalInput): Promise<ApprovalDecisionResult> {
    const now = update.decidedAt ?? Date.now()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const row = this.db
        .prepare('SELECT * FROM approval_audits WHERE id = ?')
        .get(id) as unknown as ApprovalAuditRow | undefined
      if (!row) {
        this.db.exec('COMMIT')
        return { ok: false, code: 'not_found', error: '审批单不存在' }
      }
      if (update.expectedUserId && row.user_id !== update.expectedUserId) {
        this.db.exec('COMMIT')
        return { ok: false, code: 'unauthorized', error: '无权操作该审批单' }
      }
      if (update.expectedSessionId && row.session_id !== update.expectedSessionId) {
        this.db.exec('COMMIT')
        return { ok: false, code: 'not_found', error: '审批单不属于当前会话' }
      }
      if (row.status !== 'pending') {
        this.db.exec('COMMIT')
        return {
          ok: false,
          code: 'already_resolved',
          error: `审批单已处理（${row.status}），不可重复使用`,
          record: toApprovalAudit(row),
        }
      }
      if (update.status === 'approved' && now > row.expires_at) {
        this.db
          .prepare(
            `UPDATE approval_audits
             SET status = 'timed_out', decided_by = 'system:timeout',
                 decision_reason = '审批超时默认拒绝', outcome = 'blocked', decided_at = ?
             WHERE id = ?`,
          )
          .run(now, id)
        const expired = this.db
          .prepare('SELECT * FROM approval_audits WHERE id = ?')
          .get(id) as unknown as ApprovalAuditRow
        this.db.exec('COMMIT')
        return {
          ok: false,
          code: 'expired',
          error: '审批单已超时自动拒绝',
          record: toApprovalAudit(expired),
        }
      }
      if (update.expectedSpecHash && row.spec_hash !== update.expectedSpecHash) {
        this.db.exec('COMMIT')
        return {
          ok: false,
          code: 'spec_mismatch',
          error: '审批规格不匹配（参数已变化），原批准不可复用',
          record: toApprovalAudit(row),
        }
      }

      const nextOutcome = update.status === 'approved' ? null : 'blocked'
      this.db
        .prepare(
          `UPDATE approval_audits
           SET status = ?, decided_by = ?, decision_reason = ?, outcome = ?, decided_at = ?
           WHERE id = ?`,
        )
        .run(update.status, update.decidedBy, update.reason ?? null, nextOutcome, now, id)
      const updated = this.db
        .prepare('SELECT * FROM approval_audits WHERE id = ?')
        .get(id) as unknown as ApprovalAuditRow
      this.db.exec('COMMIT')
      return { ok: true, record: toApprovalAudit(updated) }
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  async recordApprovalOutcome(
    id: string,
    outcome: ApprovalOutcome,
    summary?: string,
    executedAt = Date.now(),
  ): Promise<ApprovalAuditRecord | undefined> {
    this.db
      .prepare(
        `UPDATE approval_audits
         SET outcome = ?, outcome_summary = ?, executed_at = ?
         WHERE id = ?`,
      )
      .run(outcome, summary ?? null, executedAt, id)
    return this.getApprovalAudit(id)
  }

  async getApprovalAudit(id: string): Promise<ApprovalAuditRecord | undefined> {
    const row = this.db
      .prepare('SELECT * FROM approval_audits WHERE id = ?')
      .get(id) as unknown as ApprovalAuditRow | undefined
    return row ? toApprovalAudit(row) : undefined
  }

  async listApprovalAudits(opts: ListApprovalsOptions = {}): Promise<ApprovalAuditRecord[]> {
    const limit = Math.max(1, Math.min(200, opts.limit ?? 50))
    const where: string[] = []
    const params: unknown[] = []
    if (opts.userId) {
      where.push('user_id = ?')
      params.push(opts.userId)
    }
    if (opts.sessionId) {
      where.push('session_id = ?')
      params.push(opts.sessionId)
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
    params.push(limit)
    const rows = this.db
      .prepare(`SELECT * FROM approval_audits ${whereSql} ORDER BY created_at DESC LIMIT ?`)
      .all(...(params as never[])) as unknown as ApprovalAuditRow[]
    return rows.map(toApprovalAudit)
  }

  async expirePendingApprovals(now = Date.now()): Promise<ApprovalAuditRecord[]> {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const stale = this.db
        .prepare("SELECT * FROM approval_audits WHERE status = 'pending' AND expires_at <= ?")
        .all(now) as unknown as ApprovalAuditRow[]
      if (stale.length) {
        this.db
          .prepare(
            `UPDATE approval_audits
             SET status = 'timed_out', decided_by = 'system:timeout',
                 decision_reason = '审批超时默认拒绝', outcome = 'blocked', decided_at = ?
             WHERE status = 'pending' AND expires_at <= ?`,
          )
          .run(now, now)
      }
      this.db.exec('COMMIT')
      return stale.map((r) => ({
        ...toApprovalAudit(r),
        status: 'timed_out' as const,
        decidedBy: 'system:timeout',
        decisionReason: '审批超时默认拒绝',
        outcome: 'blocked' as const,
        decidedAt: now,
      }))
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  // ── Spaces 交互空间（CAS-280 Stage 4） ──

  async spaceOwner(id: string): Promise<string | null | undefined> {
    const row = this.db.prepare('SELECT user_id FROM spaces WHERE id = ?').get(id) as unknown as
      | { user_id: string | null }
      | undefined
    return row ? row.user_id : undefined
  }

  async createSpace(input: CreateSpaceInput): Promise<SpaceRecord> {
    const now = input.now ?? Date.now()
    const id = input.id ?? nid()
    const html = sanitizeSpaceHtml(input.html)
    const data = sanitizeSpaceData(input.data ?? {})
    this.db
      .prepare(
        `INSERT INTO spaces
           (id, user_id, title, description, icon, html, data_json, revision, source_session_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      )
      .run(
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
      )
    return {
      id,
      userId: input.userId ?? undefined,
      title: input.title,
      description: input.description,
      icon: input.icon,
      html,
      data,
      revision: 1,
      sourceSessionId: input.sourceSessionId,
      createdAt: now,
      updatedAt: now,
    }
  }

  async getSpace(id: string, expectedUserId: string | null): Promise<SpaceRecord | undefined> {
    const row = (
      expectedUserId !== null
        ? this.db.prepare('SELECT * FROM spaces WHERE id = ? AND user_id = ?').get(id, expectedUserId)
        : this.db.prepare('SELECT * FROM spaces WHERE id = ? AND user_id IS NULL').get(id)
    ) as unknown as SpaceRow | undefined
    return row ? toSpace(row) : undefined
  }

  async listSpaces(userId: string | null): Promise<SpaceSummary[]> {
    const rows = (
      userId !== null
        ? this.db.prepare('SELECT * FROM spaces WHERE user_id = ? ORDER BY updated_at DESC').all(userId)
        : this.db.prepare('SELECT * FROM spaces WHERE user_id IS NULL ORDER BY updated_at DESC').all()
    ) as unknown as SpaceRow[]
    return rows.map((row) => {
      const active = this.db
        .prepare("SELECT COUNT(*) AS n FROM space_runs WHERE space_id = ? AND status IN ('queued', 'running')")
        .get(row.id) as unknown as { n: number }
      const last = this.db
        .prepare('SELECT * FROM space_runs WHERE space_id = ? ORDER BY created_at DESC LIMIT 1')
        .get(row.id) as unknown as SpaceRunRow | undefined
      return {
        id: row.id,
        title: row.title,
        description: row.description ?? undefined,
        icon: row.icon ?? undefined,
        revision: row.revision,
        sourceSessionId: row.source_session_id ?? undefined,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        activeRunCount: Number(active?.n ?? 0),
        lastRun: last ? toSpaceRun(last) : undefined,
      }
    })
  }

  async updateSpace(
    id: string,
    expectedUserId: string | null,
    patch: UpdateSpaceInput,
  ): Promise<SpaceRecord | undefined> {
    const now = patch.now ?? Date.now()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const row = (
        expectedUserId !== null
          ? this.db.prepare('SELECT * FROM spaces WHERE id = ? AND user_id = ?').get(id, expectedUserId)
          : this.db.prepare('SELECT * FROM spaces WHERE id = ? AND user_id IS NULL').get(id)
      ) as unknown as SpaceRow | undefined
      if (!row) {
        this.db.exec('COMMIT')
        return undefined
      }
      const curData = safeJsonObj(row.data_json)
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
      const nextRev = row.revision + 1
      this.db
        .prepare(
          `UPDATE spaces
           SET title = ?, description = ?, icon = ?, html = ?, data_json = ?, revision = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(nextTitle, nextDesc, nextIcon, nextHtml, JSON.stringify(nextData), nextRev, now, id)
      const updated = this.db.prepare('SELECT * FROM spaces WHERE id = ?').get(id) as unknown as SpaceRow
      this.db.exec('COMMIT')
      return toSpace(updated)
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  async deleteSpace(id: string, expectedUserId: string | null): Promise<boolean> {
    const owned = await this.getSpace(id, expectedUserId)
    if (!owned) return false
    this.db.prepare('DELETE FROM space_runs WHERE space_id = ?').run(id)
    const res = this.db.prepare('DELETE FROM spaces WHERE id = ?').run(id)
    return Number(res.changes ?? 0) > 0
  }

  async createSpaceRun(run: SpaceRunRecord): Promise<SpaceRunRecord> {
    const payload = sanitizeSpaceData(run.payload ?? {})
    this.db
      .prepare(
        `INSERT INTO space_runs
           (id, space_id, user_id, action, payload_json, prompt, status, result_json, summary, error, created_at, started_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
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
      )
    return { ...run, payload }
  }

  async updateSpaceRun(runId: string, patch: UpdateSpaceRunInput): Promise<SpaceRunRecord | undefined> {
    const row = this.db.prepare('SELECT * FROM space_runs WHERE id = ?').get(runId) as unknown as
      | SpaceRunRow
      | undefined
    if (!row) return undefined
    const status = patch.status ?? row.status
    const resultJson =
      patch.result !== undefined ? JSON.stringify(sanitizeSpaceData(patch.result)) : row.result_json
    const summary = patch.summary !== undefined ? patch.summary : row.summary
    const error = patch.error !== undefined ? patch.error : row.error
    const startedAt = patch.startedAt !== undefined ? patch.startedAt : row.started_at
    const finishedAt = patch.finishedAt !== undefined ? patch.finishedAt : row.finished_at
    this.db
      .prepare(
        `UPDATE space_runs
         SET status = ?, result_json = ?, summary = ?, error = ?, started_at = ?, finished_at = ?
         WHERE id = ?`,
      )
      .run(status, resultJson, summary, error, startedAt, finishedAt, runId)
    const updated = this.db.prepare('SELECT * FROM space_runs WHERE id = ?').get(runId) as unknown as SpaceRunRow
    return toSpaceRun(updated)
  }

  async getSpaceRun(runId: string): Promise<SpaceRunRecord | undefined> {
    const row = this.db.prepare('SELECT * FROM space_runs WHERE id = ?').get(runId) as unknown as
      | SpaceRunRow
      | undefined
    return row ? toSpaceRun(row) : undefined
  }

  async listSpaceRuns(spaceId: string, expectedUserId: string | null, limit = 25): Promise<SpaceRunRecord[]> {
    const space = await this.getSpace(spaceId, expectedUserId)
    if (!space) return []
    const cap = Math.max(1, Math.min(100, limit))
    const rows = this.db
      .prepare('SELECT * FROM space_runs WHERE space_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(spaceId, cap) as unknown as SpaceRunRow[]
    return rows.map(toSpaceRun)
  }

  // ── 定时任务 + 条件型 Hook（CAS-280 Stage 4） ──

  async scheduleOwner(id: string): Promise<string | null | undefined> {
    const row = this.db.prepare('SELECT user_id FROM scheduled_tasks WHERE id = ?').get(id) as unknown as
      | { user_id: string | null }
      | undefined
    return row ? row.user_id : undefined
  }

  async createScheduledTask(input: CreateScheduledTaskInput): Promise<ScheduledTaskRecord> {
    const now = input.now ?? Date.now()
    const id = input.id ?? nid()
    const status = input.status ?? 'active'
    this.db
      .prepare(
        `INSERT INTO scheduled_tasks (
           id, user_id, title, kind, schedule_expr, timezone, prompt,
           check_script, verify_script, status,
           check_count, wake_count, next_run_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?)`,
      )
      .run(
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
      )
    const row = this.db.prepare('SELECT * FROM scheduled_tasks WHERE id = ?').get(id) as unknown as ScheduledTaskRow
    return toScheduledTask(row)
  }

  async getScheduledTask(id: string, expectedUserId: string | null): Promise<ScheduledTaskRecord | undefined> {
    const row = (
      expectedUserId !== null
        ? this.db.prepare('SELECT * FROM scheduled_tasks WHERE id = ? AND user_id = ?').get(id, expectedUserId)
        : this.db.prepare('SELECT * FROM scheduled_tasks WHERE id = ? AND user_id IS NULL').get(id)
    ) as unknown as ScheduledTaskRow | undefined
    return row ? toScheduledTask(row) : undefined
  }

  async listScheduledTasks(userId: string | null): Promise<ScheduledTaskRecord[]> {
    const rows = (
      userId !== null
        ? this.db.prepare('SELECT * FROM scheduled_tasks WHERE user_id = ? ORDER BY updated_at DESC').all(userId)
        : this.db.prepare('SELECT * FROM scheduled_tasks WHERE user_id IS NULL ORDER BY updated_at DESC').all()
    ) as unknown as ScheduledTaskRow[]
    return rows.map(toScheduledTask)
  }

  async listDueScheduledTasks(now = Date.now()): Promise<ScheduledTaskRecord[]> {
    const rows = this.db
      .prepare(
        `SELECT * FROM scheduled_tasks
         WHERE status = 'active' AND (next_run_at IS NULL OR next_run_at <= ?)
         ORDER BY COALESCE(next_run_at, 0) ASC`,
      )
      .all(now) as unknown as ScheduledTaskRow[]
    return rows.map(toScheduledTask)
  }

  async updateScheduledTask(
    id: string,
    expectedUserId: string | null,
    patch: UpdateScheduledTaskInput,
  ): Promise<ScheduledTaskRecord | undefined> {
    const now = patch.now ?? Date.now()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const row = (
        expectedUserId !== null
          ? this.db.prepare('SELECT * FROM scheduled_tasks WHERE id = ? AND user_id = ?').get(id, expectedUserId)
          : this.db.prepare('SELECT * FROM scheduled_tasks WHERE id = ? AND user_id IS NULL').get(id)
      ) as unknown as ScheduledTaskRow | undefined
      if (!row) {
        this.db.exec('COMMIT')
        return undefined
      }
      const nextTitle = patch.title !== undefined ? patch.title : row.title
      const nextExpr = patch.scheduleExpr !== undefined ? patch.scheduleExpr : row.schedule_expr
      const nextTz = patch.timezone !== undefined ? patch.timezone : row.timezone
      const nextPrompt = patch.prompt !== undefined ? patch.prompt : row.prompt
      const nextCheck = patch.checkScript !== undefined ? patch.checkScript : row.check_script
      const nextVerify = patch.verifyScript !== undefined ? patch.verifyScript : row.verify_script
      const nextStatus = patch.status !== undefined ? patch.status : row.status
      const nextRunAt = patch.nextRunAt !== undefined ? patch.nextRunAt : row.next_run_at
      const nextHash = patch.resetBaseline ? null : row.last_check_hash
      const nextOut = patch.resetBaseline ? null : row.last_check_output

      this.db
        .prepare(
          `UPDATE scheduled_tasks
           SET title = ?, schedule_expr = ?, timezone = ?, prompt = ?,
               check_script = ?, verify_script = ?, status = ?, next_run_at = ?,
               last_check_hash = ?, last_check_output = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          nextTitle,
          nextExpr,
          nextTz,
          nextPrompt,
          nextCheck,
          nextVerify,
          nextStatus,
          nextRunAt,
          nextHash,
          nextOut,
          now,
          id,
        )
      const updated = this.db
        .prepare('SELECT * FROM scheduled_tasks WHERE id = ?')
        .get(id) as unknown as ScheduledTaskRow
      this.db.exec('COMMIT')
      return toScheduledTask(updated)
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  async updateScheduledTaskRuntimeState(
    id: string,
    patch: UpdateScheduledTaskRuntimeInput,
  ): Promise<ScheduledTaskRecord | undefined> {
    const now = patch.now ?? Date.now()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const row = this.db
        .prepare('SELECT * FROM scheduled_tasks WHERE id = ?')
        .get(id) as unknown as ScheduledTaskRow | undefined
      if (!row) {
        this.db.exec('COMMIT')
        return undefined
      }
      const claiming = patch.expectedDueAt !== undefined
      if (claiming) {
        const rowDueAt = row.next_run_at == null ? null : Number(row.next_run_at)
        if (row.status !== 'active' || rowDueAt !== patch.expectedDueAt) {
          this.db.exec('COMMIT')
          return undefined
        }
        if (patch.expectedScheduleExpr !== undefined && row.schedule_expr !== patch.expectedScheduleExpr) {
          this.db.exec('COMMIT')
          return undefined
        }
      }
      const oneShotClaim = claiming && isOnceScheduleExpr(row.schedule_expr)
      if (oneShotClaim && row.kind === 'hook') {
        this.db.exec('COMMIT')
        return undefined
      }
      const nextStatus = oneShotClaim ? 'paused' : row.status
      const nextHash = patch.lastCheckHash !== undefined ? patch.lastCheckHash : row.last_check_hash
      const nextOut = patch.lastCheckOutput !== undefined ? patch.lastCheckOutput : row.last_check_output
      const nextCheckAt = patch.lastCheckAt !== undefined ? patch.lastCheckAt : row.last_check_at
      const nextCheckCount = row.check_count + (patch.checkCountDelta ?? 0)
      const nextWakeCount = row.wake_count + (patch.wakeCountDelta ?? 0)
      const nextLastRunAt = patch.lastRunAt !== undefined ? patch.lastRunAt : row.last_run_at
      const nextNextRunAt = oneShotClaim
        ? null
        : patch.nextRunAt !== undefined
          ? patch.nextRunAt
          : row.next_run_at
      const nextLastStatus = patch.lastRunStatus !== undefined ? patch.lastRunStatus : row.last_run_status
      const nextLastSummary = patch.lastRunSummary !== undefined ? patch.lastRunSummary : row.last_run_summary
      this.db
        .prepare(
          `UPDATE scheduled_tasks
           SET status = ?, last_check_hash = ?, last_check_output = ?, last_check_at = ?,
               check_count = ?, wake_count = ?, last_run_at = ?, next_run_at = ?,
               last_run_status = ?, last_run_summary = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          nextStatus,
          nextHash,
          nextOut,
          nextCheckAt,
          nextCheckCount,
          nextWakeCount,
          nextLastRunAt,
          nextNextRunAt,
          nextLastStatus,
          nextLastSummary,
          now,
          id,
        )
      const updated = this.db
        .prepare('SELECT * FROM scheduled_tasks WHERE id = ?')
        .get(id) as unknown as ScheduledTaskRow
      this.db.exec('COMMIT')
      return toScheduledTask(updated)
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  async deleteScheduledTask(id: string, expectedUserId: string | null): Promise<boolean> {
    const owned = await this.getScheduledTask(id, expectedUserId)
    if (!owned) return false
    this.db.prepare('DELETE FROM scheduled_task_runs WHERE task_id = ?').run(id)
    const res = this.db.prepare('DELETE FROM scheduled_tasks WHERE id = ?').run(id)
    return Number(res.changes ?? 0) > 0
  }

  async createScheduledTaskRun(run: ScheduledTaskRunRecord): Promise<ScheduledTaskRunRecord> {
    this.db
      .prepare(
        `INSERT INTO scheduled_task_runs (
           id, task_id, user_id, trigger_type, status, agent_awakened,
           check_output_before, check_output_after, now_then_verdict, now_then_reason,
           report_event_id, summary, error, started_at, finished_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        run.id,
        run.taskId,
        run.userId ?? null,
        run.triggerType,
        run.status,
        run.agentAwakened ? 1 : 0,
        run.checkOutputBefore ?? null,
        run.checkOutputAfter ?? null,
        run.nowThenVerdict ?? null,
        run.nowThenReason ?? null,
        run.reportEventId ?? null,
        run.summary ?? null,
        run.error ?? null,
        run.startedAt,
        run.finishedAt ?? null,
      )
    return run
  }

  async updateScheduledTaskRun(
    runId: string,
    patch: UpdateScheduledTaskRunInput,
  ): Promise<ScheduledTaskRunRecord | undefined> {
    const row = this.db
      .prepare('SELECT * FROM scheduled_task_runs WHERE id = ?')
      .get(runId) as unknown as ScheduledTaskRunRow | undefined
    if (!row) return undefined
    this.db
      .prepare(
        `UPDATE scheduled_task_runs
         SET status = ?, agent_awakened = ?, check_output_before = ?, check_output_after = ?,
             now_then_verdict = ?, now_then_reason = ?, report_event_id = ?, summary = ?, error = ?, finished_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.status ?? row.status,
        patch.agentAwakened !== undefined ? (patch.agentAwakened ? 1 : 0) : row.agent_awakened,
        patch.checkOutputBefore !== undefined ? patch.checkOutputBefore : row.check_output_before,
        patch.checkOutputAfter !== undefined ? patch.checkOutputAfter : row.check_output_after,
        patch.nowThenVerdict !== undefined ? patch.nowThenVerdict : row.now_then_verdict,
        patch.nowThenReason !== undefined ? patch.nowThenReason : row.now_then_reason,
        patch.reportEventId !== undefined ? patch.reportEventId : row.report_event_id,
        patch.summary !== undefined ? patch.summary : row.summary,
        patch.error !== undefined ? patch.error : row.error,
        patch.finishedAt !== undefined ? patch.finishedAt : row.finished_at,
        runId,
      )
    const updated = this.db
      .prepare('SELECT * FROM scheduled_task_runs WHERE id = ?')
      .get(runId) as unknown as ScheduledTaskRunRow
    return toScheduledTaskRun(updated)
  }

  async listScheduledTaskRuns(
    taskId: string,
    expectedUserId: string | null,
    limit = 20,
  ): Promise<ScheduledTaskRunRecord[]> {
    const task = await this.getScheduledTask(taskId, expectedUserId)
    if (!task) return []
    const cap = Math.max(1, Math.min(100, limit))
    const rows = this.db
      .prepare('SELECT * FROM scheduled_task_runs WHERE task_id = ? ORDER BY started_at DESC LIMIT ?')
      .all(taskId, cap) as unknown as ScheduledTaskRunRow[]
    return rows.map(toScheduledTaskRun)
  }

  async listRecentScheduledRunsByUser(
    userId: string | null,
    limit = 40,
  ): Promise<ScheduledTaskRunRecord[]> {
    const cap = Math.max(1, Math.min(100, limit))
    const rows = (
      userId !== null
        ? this.db
            .prepare('SELECT * FROM scheduled_task_runs WHERE user_id = ? ORDER BY started_at DESC LIMIT ?')
            .all(userId, cap)
        : this.db
            .prepare('SELECT * FROM scheduled_task_runs WHERE user_id IS NULL ORDER BY started_at DESC LIMIT ?')
            .all(cap)
    ) as unknown as ScheduledTaskRunRow[]
    return rows.map(toScheduledTaskRun)
  }
}

function safeJsonObj(raw: string | null | undefined): Record<string, unknown> {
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

interface SpaceRow {
  id: string
  user_id: string | null
  title: string
  description: string | null
  icon: string | null
  html: string
  data_json: string
  revision: number
  source_session_id: string | null
  created_at: number
  updated_at: number
}

interface SpaceRunRow {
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
  created_at: number
  started_at: number | null
  finished_at: number | null
}

interface ScheduledTaskRow {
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
  last_check_at: number | null
  check_count: number
  wake_count: number
  last_run_at: number | null
  next_run_at: number | null
  last_run_status: ScheduledRunStatus | null
  last_run_summary: string | null
  created_at: number
  updated_at: number
}

interface ScheduledTaskRunRow {
  id: string
  task_id: string
  user_id: string | null
  trigger_type: ScheduledRunTrigger
  status: ScheduledRunStatus
  agent_awakened: number
  check_output_before: string | null
  check_output_after: string | null
  now_then_verdict: NowThenVerdict | null
  now_then_reason: string | null
  report_event_id: string | null
  summary: string | null
  error: string | null
  started_at: number
  finished_at: number | null
}

function toSpace(r: SpaceRow): SpaceRecord {
  return {
    id: r.id,
    userId: r.user_id ?? undefined,
    title: r.title,
    description: r.description ?? undefined,
    icon: r.icon ?? undefined,
    html: r.html,
    data: safeJsonObj(r.data_json),
    revision: r.revision,
    sourceSessionId: r.source_session_id ?? undefined,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

function toSpaceRun(r: SpaceRunRow): SpaceRunRecord {
  return {
    id: r.id,
    spaceId: r.space_id,
    userId: r.user_id ?? undefined,
    action: r.action,
    payload: safeJsonObj(r.payload_json),
    prompt: r.prompt,
    status: r.status,
    result: r.result_json ? safeJsonObj(r.result_json) : undefined,
    summary: r.summary ?? undefined,
    error: r.error ?? undefined,
    createdAt: r.created_at,
    startedAt: r.started_at ?? undefined,
    finishedAt: r.finished_at ?? undefined,
  }
}

function toScheduledTask(r: ScheduledTaskRow): ScheduledTaskRecord {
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
    lastCheckAt: r.last_check_at ?? undefined,
    checkCount: r.check_count,
    wakeCount: r.wake_count,
    lastRunAt: r.last_run_at ?? undefined,
    nextRunAt: r.next_run_at ?? undefined,
    lastRunStatus: r.last_run_status ?? undefined,
    lastRunSummary: r.last_run_summary ?? undefined,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

function toScheduledTaskRun(r: ScheduledTaskRunRow): ScheduledTaskRunRecord {
  return {
    id: r.id,
    taskId: r.task_id,
    userId: r.user_id ?? undefined,
    triggerType: r.trigger_type,
    status: r.status,
    agentAwakened: r.agent_awakened === 1,
    checkOutputBefore: r.check_output_before ?? undefined,
    checkOutputAfter: r.check_output_after ?? undefined,
    nowThenVerdict: r.now_then_verdict ?? undefined,
    nowThenReason: r.now_then_reason ?? undefined,
    reportEventId: r.report_event_id ?? undefined,
    summary: r.summary ?? undefined,
    error: r.error ?? undefined,
    startedAt: r.started_at,
    finishedAt: r.finished_at ?? undefined,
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
  created_at: number
  expires_at: number
  decided_at: number | null
  executed_at: number | null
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
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    decidedAt: r.decided_at ?? undefined,
    executedAt: r.executed_at ?? undefined,
  }
}

interface TableInfoRow {
  name: string
  notnull: number
}

interface SessionRow {
  id: string
  title: string
  created_at: number
  updated_at: number
  last_activity_at: number | null
  agent_status: SessionSummary['agentStatus']
  sandbox_id: string | null
  user_id: string | null
  pinned_at: number | null
  archived_at: number | null
  kind: SessionKind | null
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
  created_at: number
  last_active_at: number
  total_runtime_ms: number
  active_since: number | null
  image_tag?: string | null
  legacy_sandbox_id?: string | null
  upgraded_at?: number | null
}

interface EventRow {
  payload: string
}

function toUserSandbox(r: UserSandboxRow): UserSandboxRecord {
  return {
    id: r.id,
    userId: r.user_id ?? undefined,
    sandboxId: currentSandboxId(r.sandbox_id),
    status: r.status,
    template: r.template ?? undefined,
    createdAt: r.created_at,
    lastActiveAt: r.last_active_at,
    totalRuntimeMs: r.total_runtime_ms,
    activeSince: r.active_since ?? undefined,
    imageTag: r.image_tag ?? undefined,
    legacySandboxId: r.legacy_sandbox_id ? currentSandboxId(r.legacy_sandbox_id) : undefined,
    upgradedAt: r.upgraded_at ?? undefined,
  }
}

function toSummary(r: SessionRow): SessionSummary {
  const shared = isSharedSandbox()
  const mainSide = isMainSideChat()
  const sandboxRaw = shared
    ? (r.user_sandbox_id ? r.user_sbx_id : r.sandbox_id)
    : r.sandbox_id
  const lastActivity = r.last_activity_at && r.last_activity_at > 0 ? r.last_activity_at : r.updated_at
  const kind: SessionKind = r.kind === 'main' ? 'main' : 'side'
  return {
    id: r.id,
    ...(mainSide ? { kind } : {}),
    title: r.title,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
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
    pinnedAt: r.pinned_at ?? undefined,
    pinned: r.pinned_at != null,
    archivedAt: r.archived_at ?? undefined,
    archived: r.archived_at != null,
    ...(kind === 'main' ? { protected: true } : {}),
  }
}
