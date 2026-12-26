#!/usr/bin/env node
/**
 * 存量数据迁移脚本（CAS-277）：将「一 session 一沙箱」的历史数据幂等迁移到
 * user_sandboxes + sessions.user_sandbox_id + usage_records 新口径。
 *
 * 特点：
 *   - 零编译依赖：直接用 Node 内置 node:sqlite 或 pg 运行，不依赖 tsx。
 *   - 幂等：重复执行安全，不覆盖已有 user_sandboxes 行。
 *   - 可回滚：保留原 sessions.sandbox_id 列，切 SHARED_SANDBOX=0 立即可回退。
 *   - 双存储：配了 DATABASE_URL 迁移 PostgreSQL（执行 migrations/20261226100000_shared-user-sandboxes.sql）；
 *             否则迁移 SQLite（--db <path> 或 DB_PATH 或 .workspace/cassia.db）。
 *
 * 用法：
 *   node scripts/migrate-shared-sandbox.mjs [--db <sqlite路径>] [--dry-run]
 *   DATABASE_URL=postgres://... node scripts/migrate-shared-sandbox.mjs [--dry-run]
 */
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const DRY_RUN = process.argv.includes('--dry-run')
const dbArgIdx = process.argv.indexOf('--db')
const sqlitePath =
  dbArgIdx > 0 ? process.argv[dbArgIdx + 1] : (process.env.DB_PATH ?? '.workspace/cassia.db')

const require = createRequire(new URL('../socket-server/package.json', import.meta.url))

function sandboxPrefix() {
  const domain = process.env.E2B_DOMAIN
  return !process.env.AGENT_RUNTIME_URL && domain?.endsWith('.tencentags.com') ? domain + ':' : ''
}

function matchesCurrentProvider(stored) {
  const prefix = sandboxPrefix()
  if (!stored || !stored.startsWith(prefix) || (!prefix && stored.includes(':'))) return false
  return true
}

function migrateSqlite(db) {
  db.exec(`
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
  `)

  const sessionCols = db.prepare('PRAGMA table_info(sessions)').all()
  if (!sessionCols.some((c) => c.name === 'user_id')) {
    db.exec('ALTER TABLE sessions ADD COLUMN user_id TEXT')
  }
  if (!sessionCols.some((c) => c.name === 'pinned_at')) {
    db.exec('ALTER TABLE sessions ADD COLUMN pinned_at INTEGER')
  }
  if (!sessionCols.some((c) => c.name === 'user_sandbox_id')) {
    db.exec('ALTER TABLE sessions ADD COLUMN user_sandbox_id TEXT')
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_user_sandbox ON sessions(user_sandbox_id)')

  const hasUsage = !!db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'usage_records'")
    .get()
  if (hasUsage) {
    const usageCols = db.prepare('PRAGMA table_info(usage_records)').all()
    const sessionCol = usageCols.find((c) => c.name === 'session_id')
    const hasRecordType = usageCols.some((c) => c.name === 'record_type')
    const hasSandboxId = usageCols.some((c) => c.name === 'sandbox_id')
    const hasSandboxRuntime = usageCols.some((c) => c.name === 'sandbox_runtime_ms')

    if (sessionCol?.notnull === 1) {
      db.exec('BEGIN IMMEDIATE')
      try {
        db.exec(`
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
        db.exec('COMMIT')
      } catch (e) {
        db.exec('ROLLBACK')
        throw e
      }
    } else {
      if (!hasRecordType) {
        db.exec("ALTER TABLE usage_records ADD COLUMN record_type TEXT NOT NULL DEFAULT 'llm_turn'")
      }
      if (!hasSandboxId) {
        db.exec('ALTER TABLE usage_records ADD COLUMN sandbox_id TEXT')
      }
      if (!hasSandboxRuntime) {
        db.exec('ALTER TABLE usage_records ADD COLUMN sandbox_runtime_ms INTEGER NOT NULL DEFAULT 0')
      }
      db.exec('CREATE INDEX IF NOT EXISTS idx_usage_user_type ON usage_records(user_id, record_type, created_at DESC)')
    }
  }

  const groups = db.prepare('SELECT DISTINCT user_id FROM sessions').all()
  const now = Date.now()
  let migratedUsers = 0
  let linkedSessions = 0

  for (const g of groups) {
    const key = g.user_id?.trim() || 'default'
    const existing = db.prepare('SELECT id FROM user_sandboxes WHERE id = ?').get(key)
    if (!existing) {
      const candidates = g.user_id
        ? db.prepare('SELECT sandbox_id, created_at, updated_at FROM sessions WHERE user_id = ? ORDER BY updated_at DESC').all(g.user_id)
        : db.prepare('SELECT sandbox_id, created_at, updated_at FROM sessions WHERE user_id IS NULL ORDER BY updated_at DESC').all()
      const matching = candidates.find((c) => matchesCurrentProvider(c.sandbox_id))
      const anyWithSbx = matching ?? candidates.find((c) => c.sandbox_id)
      const latest = anyWithSbx ?? candidates[0]
      const rawSandboxId = anyWithSbx?.sandbox_id ?? null
      const status = rawSandboxId ? 'paused' : 'stopped'
      db.prepare(
        `INSERT INTO user_sandboxes
           (id, user_id, sandbox_id, status, template, created_at, last_active_at, total_runtime_ms, active_since)
         VALUES (?, ?, ?, ?, NULL, ?, ?, 0, NULL)
         ON CONFLICT (id) DO NOTHING`,
      ).run(key, g.user_id ?? null, rawSandboxId, status, latest?.created_at ?? now, latest?.updated_at ?? now)
      migratedUsers++
    }
    const res = g.user_id
      ? db.prepare('UPDATE sessions SET user_sandbox_id = ? WHERE user_id = ? AND user_sandbox_id IS NULL').run(key, g.user_id)
      : db.prepare('UPDATE sessions SET user_sandbox_id = ? WHERE user_id IS NULL AND user_sandbox_id IS NULL').run(key)
    linkedSessions += Number(res.changes ?? 0)
  }

  return { migratedUsers, linkedSessions }
}

if (process.env.DATABASE_URL) {
  const pg = require('pg')
  const sqlPath = fileURLToPath(
    new URL('../migrations/20261226100000_shared-user-sandboxes.sql', import.meta.url),
  )
  const sql = readFileSync(sqlPath, 'utf8')
  const client = new pg.Client({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  })
  await client.connect()
  try {
    if (DRY_RUN) {
      const { rows } = await client.query(`
        SELECT COALESCE(user_id::text, 'default') AS user_key,
               COUNT(*)::int AS sessions,
               COUNT(sandbox_id)::int AS with_sandbox
        FROM public.sessions
        GROUP BY 1
      `)
      console.log(`[dry-run PG] 发现 ${rows.length} 个用户分组：`)
      for (const r of rows) console.log(`  user=${r.user_key} sessions=${r.sessions} with_sandbox=${r.with_sandbox}`)
    } else {
      await client.query(sql)
      const { rows: u } = await client.query('SELECT COUNT(*)::int AS n FROM public.user_sandboxes')
      const { rows: s } = await client.query('SELECT COUNT(*)::int AS n FROM public.sessions WHERE user_sandbox_id IS NOT NULL')
      console.log(`[PG] 迁移完成：user_sandboxes=${u[0].n}，已关联 sessions=${s[0].n}`)
    }
  } finally {
    await client.end()
  }
} else {
  if (!existsSync(sqlitePath)) {
    console.error(`SQLite 数据库不存在: ${sqlitePath}`)
    process.exit(1)
  }
  const { DatabaseSync } = await import('node:sqlite')
  if (DRY_RUN) {
    const db = new DatabaseSync(sqlitePath, { readOnly: true })
    try {
      const rows = db.prepare(`
        SELECT COALESCE(user_id, 'default') AS user_key,
               COUNT(*) AS sessions,
               COUNT(sandbox_id) AS with_sandbox
        FROM sessions
        GROUP BY 1
      `).all()
      console.log(`[dry-run SQLite ${sqlitePath}] 发现 ${rows.length} 个用户分组：`)
      for (const r of rows) console.log(`  user=${r.user_key} sessions=${r.sessions} with_sandbox=${r.with_sandbox}`)
    } finally {
      db.close()
    }
  } else {
    const db = new DatabaseSync(sqlitePath)
    try {
      const { migratedUsers, linkedSessions } = migrateSqlite(db)
      const totalUsers = db.prepare('SELECT COUNT(*) AS n FROM user_sandboxes').get().n
      const totalLinked = db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_sandbox_id IS NOT NULL').get().n
      const totalSessions = db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n
      console.log(
        `[SQLite ${sqlitePath}] 迁移完成：新增 user_sandboxes=${migratedUsers}（总计 ${totalUsers}），` +
          `新关联 sessions=${linkedSessions}（已关联 ${totalLinked}/${totalSessions}）`,
      )
    } finally {
      db.close()
    }
  }
}
