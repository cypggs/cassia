#!/usr/bin/env node
/**
 * 存量数据迁移脚本（CAS-277）：将「一 session 一沙箱」的历史数据幂等迁移到
 * user_sandboxes + sessions.user_sandbox_id + usage_records 新口径。
 *
 * 特点：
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
    // 复用 SqliteStore 内置幂等迁移，保证与运行时完全一致
    process.env.DB_PATH = sqlitePath
    const { SqliteStore } = await import('../socket-server/src/store-sqlite.js')
    const store = new SqliteStore(sqlitePath)
    try {
      const sandboxes = await store.listUserSandboxes()
      const sessions = await store.listSessions()
      const linked = sessions.filter((s) => s.userSandboxId).length
      console.log(`[SQLite ${sqlitePath}] 迁移完成：user_sandboxes=${sandboxes.length}，已关联 sessions=${linked}/${sessions.length}`)
    } finally {
      await store.close()
    }
  }
}
