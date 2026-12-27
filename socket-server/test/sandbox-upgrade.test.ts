import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import type pg from 'pg'
import { PgStore } from '../src/store-pg.js'
import { SqliteStore } from '../src/store-sqlite.js'

/**
 * CAS-286 Stage 7：存量沙箱升级路径的存储层语义。
 *   - user_sandboxes 新增 image_tag / legacy_sandbox_id / upgraded_at 三列；
 *   - 存量库（旧 schema）打开时自动 ALTER 迁移，不丢数据；
 *   - 新建打 imageTag；升级换绑写 legacySandboxId+upgradedAt；回滚不写 imageTag（保持 NULL=旧）。
 */

test('SqliteStore 新库自带三列，upsert 落库 imageTag 并可读出', async (t) => {
  const store = new SqliteStore(':memory:')
  t.after(() => store.close())

  const cols = store['db'].prepare('PRAGMA table_info(user_sandboxes)').all() as { name: string }[]
  const names = cols.map((c) => c.name)
  assert.ok(names.includes('image_tag'), 'image_tag 列存在')
  assert.ok(names.includes('legacy_sandbox_id'), 'legacy_sandbox_id 列存在')
  assert.ok(names.includes('upgraded_at'), 'upgraded_at 列存在')

  const rec = await store.upsertUserSandbox({
    userId: 'u-img',
    sandboxId: 'sbx-new-1',
    status: 'running',
    template: 'cassia',
    imageTag: 'f4bbce3-ags',
    now: 1000,
  })
  assert.equal(rec.imageTag, 'f4bbce3-ags')
  assert.equal(rec.legacySandboxId, undefined)
  assert.equal(rec.upgradedAt, undefined)
  const reread = await store.getUserSandbox('u-img')
  assert.equal(reread?.imageTag, 'f4bbce3-ags')
})

test('SqliteStore 打开旧 schema 库自动迁移且存量数据保留（image_tag=NULL = 旧沙箱）', async (t) => {
  const original = process.env
  // 与生产一致：AGS 域决定 sandbox_id 的 provider 前缀解析
  process.env = { ...original, E2B_DOMAIN: 'ap-guangzhou.tencentags.com' }
  t.after(() => { process.env = original })

  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'cassia-stage7-'))
  const dbFile = join(dir, 'cassia.db')
  const raw = new DatabaseSync(dbFile)
  raw.exec(`
    CREATE TABLE user_sandboxes (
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
    INSERT INTO user_sandboxes
      (id, user_id, sandbox_id, status, template, created_at, last_active_at, total_runtime_ms)
    VALUES ('default', NULL, 'ap-guangzhou.tencentags.com:sbx-legacy', 'running', 'cassia', 1791975141803, 1791975141803, 21230148);
  `)
  raw.close()
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const store = new SqliteStore(dbFile)
  t.after(() => store.close())
  const legacy = await store.getUserSandbox(undefined)
  assert.equal(legacy?.sandboxId, 'sbx-legacy', '存量 sandboxId 保留（provider 前缀剥掉）')
  assert.equal(legacy?.status, 'running')
  assert.equal(legacy?.totalRuntimeMs, 21230148)
  assert.equal(legacy?.imageTag, undefined, '存量行 image_tag=NULL = 旧 runtime 可升级')
  assert.equal(legacy?.legacySandboxId, undefined)
})

test('升级换绑：写 legacySandboxId+upgradedAt+imageTag；回滚：不写 imageTag 保持旧语义', async (t) => {
  const store = new SqliteStore(':memory:')
  t.after(() => store.close())

  const t0 = 1_700_000_000_000
  await store.upsertUserSandbox({
    userId: 'u-swap',
    sandboxId: 'sbx-old',
    status: 'running',
    template: 'cassia',
    now: t0,
  })

  // 升级：新沙箱 + 当前镜像 + 记录旧沙箱
  const up = await store.upsertUserSandbox({
    userId: 'u-swap',
    sandboxId: 'sbx-new',
    status: 'running',
    template: 'cassia',
    imageTag: 'f4bbce3-ags',
    legacySandboxId: 'sbx-old',
    upgradedAt: t0 + 60_000,
    resetActiveSince: true,
    now: t0 + 60_000,
  })
  assert.equal(up.sandboxId, 'sbx-new')
  assert.equal(up.imageTag, 'f4bbce3-ags')
  assert.equal(up.legacySandboxId, 'sbx-old')
  assert.equal(up.upgradedAt, t0 + 60_000)

  // 回滚：sandboxId 换回旧沙箱，legacy 指向被换下的新沙箱；imageTag 显式清 NULL（旧镜像语义）
  const rb = await store.upsertUserSandbox({
    userId: 'u-swap',
    sandboxId: 'sbx-old',
    status: 'running',
    template: 'cassia',
    imageTag: null,
    legacySandboxId: 'sbx-new',
    upgradedAt: t0 + 120_000,
    resetActiveSince: true,
    now: t0 + 120_000,
  })
  assert.equal(rb.sandboxId, 'sbx-old')
  assert.equal(rb.imageTag, undefined, '回滚后无镜像标识 = 旧 runtime（与升级前一致）')
  assert.equal(rb.legacySandboxId, 'sbx-new', 'legacy 始终指向「另一个被保留的沙箱」')
  assert.equal(rb.upgradedAt, t0 + 120_000)
})

test('PgStore upsertUserSandbox 同步写三列（mock pool）', async () => {
  const statements: string[] = []
  const fullRow = {
    id: 'u-pg',
    user_id: 'u-pg',
    sandbox_id: 'sbx-new',
    status: 'running',
    template: 'cassia',
    created_at: '1',
    last_active_at: '42',
    total_runtime_ms: '0',
    active_since: '42',
    image_tag: 'f4bbce3-ags',
    legacy_sandbox_id: 'sbx-old',
    upgraded_at: '42',
  }
  const fakePool = {
    connect: async () => {
      const client = {
        query: async (sql: string, params: unknown[]) => {
          statements.push(String(sql))
          if (String(sql).startsWith('UPDATE')) {
            return { rows: [fullRow] } as never
          }
          if (String(sql).includes('FOR UPDATE')) {
            return { rows: [{ ...fullRow, sandbox_id: 'sbx-old', image_tag: null, legacy_sandbox_id: null, upgraded_at: null }] } as never
          }
          return { rows: [] } as never
        },
        release: () => {},
      }
      return client
    },
    query: async () => ({ rows: [] }) as never,
    end: async () => {},
  }
  const store = new PgStore('postgres://mock', fakePool as unknown as pg.Pool)
  await store.upsertUserSandbox({
    userId: 'u-pg',
    sandboxId: 'sbx-new',
    status: 'running',
    template: 'cassia',
    imageTag: 'f4bbce3-ags',
    legacySandboxId: 'sbx-old',
    upgradedAt: 42,
    now: 42,
  })
  const upd = statements.find((s) => s.startsWith('UPDATE user_sandboxes'))
  assert.ok(upd, 'UPDATE 被执行')
  assert.match(upd ?? '', /image_tag = \$8/)
  assert.match(upd ?? '', /legacy_sandbox_id = \$9/)
  assert.match(upd ?? '', /upgraded_at = \$10/)
})
