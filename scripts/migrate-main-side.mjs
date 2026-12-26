#!/usr/bin/env node
/**
 * 存量数据迁移脚本（CAS-278）：为主聊天 + 旁聊模式幂等迁移 sessions 表。
 *
 * 迁移策略（已定案）：
 *   - 老 session 全部保持 kind='side'（零数据丢失、不把历史临时任务错升为不可删 main）；
 *   - 补齐 kind / archived_at / last_activity_at 列与每用户唯一 main 部分唯一索引；
 *   - 为每个已有用户分组幂等补建唯一 main session（标题「主聊天」）。
 *
 * 特点：
 *   - 零编译依赖：直接用 Node 内置 node:sqlite 或 pg 运行；
 *   - 幂等：重复执行安全；
 *   - 可回滚：切 MAIN_SIDE_CHAT=0 即恢复平铺会话列表，原数据完整保留。
 *
 * 用法：
 *   node scripts/migrate-main-side.mjs [--db <sqlite路径>] [--dry-run]
 *   DATABASE_URL=postgres://... node scripts/migrate-main-side.mjs [--dry-run]
 */
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const DRY_RUN = process.argv.includes('--dry-run')
const dbArgIdx = process.argv.indexOf('--db')
const sqlitePath =
  dbArgIdx > 0 ? process.argv[dbArgIdx + 1] : (process.env.DB_PATH ?? '.workspace/cassia.db')

const require = createRequire(new URL('../socket-server/package.json', import.meta.url))

function genId() {
  const alpha = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_'
  const buf = randomBytes(22)
  let out = ''
  for (const b of buf) out += alpha[b & 63]
  return out
}

function migrateSqlite(db) {
  const cols = db.prepare('PRAGMA table_info(sessions)').all()
  if (!cols.some((c) => c.name === 'kind')) {
    db.exec("ALTER TABLE sessions ADD COLUMN kind TEXT NOT NULL DEFAULT 'side'")
  }
  if (!cols.some((c) => c.name === 'archived_at')) {
    db.exec('ALTER TABLE sessions ADD COLUMN archived_at INTEGER')
  }
  if (!cols.some((c) => c.name === 'last_activity_at')) {
    db.exec('ALTER TABLE sessions ADD COLUMN last_activity_at INTEGER NOT NULL DEFAULT 0')
  }

  db.exec(`
    UPDATE sessions SET kind = 'side' WHERE kind IS NULL OR kind NOT IN ('main', 'side');
    CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_one_main_per_user
      ON sessions(user_id) WHERE kind = 'main' AND user_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_one_main_open
      ON sessions(kind) WHERE kind = 'main' AND user_id IS NULL;
    CREATE INDEX IF NOT EXISTS idx_sessions_list
      ON sessions(user_id, archived_at, last_activity_at DESC);
  `)

  const backfilled = db
    .prepare('UPDATE sessions SET last_activity_at = updated_at WHERE last_activity_at IS NULL OR last_activity_at = 0')
    .run()

  const hasUserSandboxes = !!db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'user_sandboxes'")
    .get()
  const hasUserSbxCol = db.prepare('PRAGMA table_info(sessions)').all().some((c) => c.name === 'user_sandbox_id')

  const groups = db.prepare('SELECT DISTINCT user_id FROM sessions').all()
  const now = Date.now()
  let createdMains = 0

  for (const g of groups) {
    const existed = g.user_id
      ? db.prepare("SELECT id FROM sessions WHERE user_id = ? AND kind = 'main' LIMIT 1").get(g.user_id)
      : db.prepare("SELECT id FROM sessions WHERE user_id IS NULL AND kind = 'main' LIMIT 1").get()
    if (existed) continue

    const userKey = g.user_id?.trim() || 'default'
    let userSandboxId = null
    if (hasUserSandboxes && hasUserSbxCol) {
      const us = db.prepare('SELECT id FROM user_sandboxes WHERE id = ?').get(userKey)
      userSandboxId = us?.id ?? null
    }

    if (hasUserSbxCol) {
      db.prepare(
        `INSERT INTO sessions
           (id, title, created_at, updated_at, last_activity_at, agent_status, user_id, user_sandbox_id, kind, archived_at)
         VALUES (?, '主聊天', ?, ?, ?, 'stopped', ?, ?, 'main', NULL)`,
      ).run(genId(), now, now, now, g.user_id ?? null, userSandboxId)
    } else {
      db.prepare(
        `INSERT INTO sessions
           (id, title, created_at, updated_at, last_activity_at, agent_status, user_id, kind, archived_at)
         VALUES (?, '主聊天', ?, ?, ?, 'stopped', ?, 'main', NULL)`,
      ).run(genId(), now, now, now, g.user_id ?? null)
    }
    createdMains++
  }

  return { createdMains, backfilledSessions: Number(backfilled.changes ?? 0) }
}

if (process.env.DATABASE_URL) {
  const pg = require('pg')
  const sqlPath = fileURLToPath(
    new URL('../migrations/20261226120000_main-side-chat.sql', import.meta.url),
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
               COUNT(*)::int AS sessions
        FROM public.sessions
        GROUP BY 1
      `)
      console.log(`[dry-run PG] 发现 ${rows.length} 个用户分组（老会话保持 side，将为缺 main 的分组补建唯一 main）：`)
      for (const r of rows) console.log(`  user=${r.user_key} sessions=${r.sessions}`)
    } else {
      await client.query(sql)
      const { rows: m } = await client.query("SELECT COUNT(*)::int AS n FROM public.sessions WHERE kind = 'main'")
      const { rows: s } = await client.query("SELECT COUNT(*)::int AS n FROM public.sessions WHERE kind = 'side'")
      console.log(`[PG] 迁移完成：main=${m[0].n}，side=${s[0].n}`)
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
               COUNT(*) AS sessions
        FROM sessions
        GROUP BY 1
      `).all()
      console.log(`[dry-run SQLite ${sqlitePath}] 发现 ${rows.length} 个用户分组（老会话保持 side，将为缺 main 的分组补建唯一 main）：`)
      for (const r of rows) console.log(`  user=${r.user_key} sessions=${r.sessions}`)
    } finally {
      db.close()
    }
  } else {
    const db = new DatabaseSync(sqlitePath)
    try {
      const { createdMains, backfilledSessions } = migrateSqlite(db)
      const mainCount = db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE kind = 'main'").get().n
      const sideCount = db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE kind = 'side'").get().n
      console.log(
        `[SQLite ${sqlitePath}] 迁移完成：新增 main=${createdMains}（总计 main=${mainCount} / side=${sideCount}），` +
          `回填 last_activity_at=${backfilledSessions}`,
      )
    } finally {
      db.close()
    }
  }
}
