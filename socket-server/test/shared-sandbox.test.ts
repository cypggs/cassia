import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type pg from 'pg'
import { FileConflictTracker } from '../../agent-runtime/src/file-guard.js'
import { priceSandboxRuntime } from '../src/commercial/credits.js'
import { PgStore } from '../src/store-pg.js'
import { SqliteStore } from '../src/store-sqlite.js'
import { DEFAULT_USER_SANDBOX_ID, isSharedSandbox } from '../src/store.js'

test('isSharedSandbox defaults to true and cleanly disables on 0/false/off', () => {
  assert.equal(isSharedSandbox({}), true)
  assert.equal(isSharedSandbox({ SHARED_SANDBOX: '1' }), true)
  assert.equal(isSharedSandbox({ SHARED_SANDBOX: 'true' }), true)
  assert.equal(isSharedSandbox({ SHARED_SANDBOX: '0' }), false)
  assert.equal(isSharedSandbox({ SHARED_SANDBOX: 'false' }), false)
  assert.equal(isSharedSandbox({ SHARED_SANDBOX: 'off' }), false)
})

test('SqliteStore shares user_sandboxes across sessions, accumulates runtime once, and rolls back on SHARED_SANDBOX=0', async (t) => {
  const original = process.env
  process.env = { ...original, SHARED_SANDBOX: '1' }
  delete process.env.E2B_DOMAIN
  delete process.env.AGENT_RUNTIME_URL
  t.after(() => { process.env = original })

  const store = new SqliteStore(':memory:')
  t.after(() => store.close())

  // 同一用户的两个会话应共享同一个 user_sandboxes 行
  const sA = await store.createSession('任务 A', 'user-1')
  const sB = await store.createSession('任务 B', 'user-1')
  assert.equal(sA.sandboxShared, true)
  assert.equal(sB.sandboxShared, true)
  assert.equal(sA.userSandboxId, 'user-1')
  assert.equal(sB.userSandboxId, 'user-1')

  // 启动共享沙箱并推进运行时间
  const t0 = 1_700_000_000_000
  const running = await store.upsertUserSandbox({
    userId: 'user-1',
    sandboxId: 'sbx-shared-1',
    status: 'running',
    template: 'cassia',
    now: t0,
  })
  assert.equal(running.sandboxId, 'sbx-shared-1')
  assert.equal(running.status, 'running')
  assert.equal(running.activeSince, t0)

  // 两个会话都能读到同一个共享 sandboxId，无需各自独占绑定
  assert.equal((await store.getSession(sA.id))?.sandboxId, 'sbx-shared-1')
  assert.equal((await store.getSession(sB.id))?.sandboxId, 'sbx-shared-1')

  // 30s 检查点 + 90s 暂停，累计应精确等于 120s（不随 2 个 session 翻倍）
  const f1 = await store.flushUserSandboxRuntime('user-1', 'running', t0 + 30_000)
  assert.equal(f1.deltaMs, 30_000)
  assert.equal(f1.record?.totalRuntimeMs, 30_000)
  assert.equal(f1.record?.activeSince, t0 + 30_000)

  const f2 = await store.flushUserSandboxRuntime('user-1', 'paused', t0 + 120_000)
  assert.equal(f2.deltaMs, 90_000)
  assert.equal(f2.record?.totalRuntimeMs, 120_000)
  assert.equal(f2.record?.status, 'paused')
  assert.equal(f2.record?.activeSince, undefined)

  // 暂停状态下重复 flush 不重复记账
  const f3 = await store.flushUserSandboxRuntime('user-1', 'paused', t0 + 200_000)
  assert.equal(f3.deltaMs, 0)
  assert.equal(f3.record?.totalRuntimeMs, 120_000)

  // usage_records 写入用户级沙箱时长（session_id = NULL），不影响 session LLM 积分汇总
  await store.ensureWallet('user-1', 100)
  const { costUsd } = priceSandboxRuntime(120_000)
  await store.recordSandboxUsage({
    userId: 'user-1',
    sandboxId: 'sbx-shared-1',
    runtimeMs: 120_000,
    costUsd,
    credits: 0,
  })
  const summary = await store.sumUserSandboxUsage('user-1')
  assert.equal(summary.totalRuntimeMs, 120_000)
  assert.equal(summary.totalCredits, 0)
  assert.equal(await store.getBalance('user-1'), 100)

  // 显式扣积分的沙箱时长计费与钱包/流水原子一致
  const balAfter = await store.recordSandboxUsage({
    userId: 'user-1',
    sandboxId: 'sbx-shared-1',
    runtimeMs: 60_000,
    costUsd: 0.01,
    credits: 3,
  })
  assert.equal(balAfter, 97)
  assert.equal(await store.sumSessionCredits(sA.id), 0)

  // 切回 SHARED_SANDBOX=0 时回退旧版独占 sessions.sandbox_id 语义
  process.env.SHARED_SANDBOX = '0'
  const legacySess = await store.createSession('旧版任务', 'user-1')
  assert.equal(legacySess.sandboxShared, false)
  store.append(legacySess.id, {
    id: 'ev-legacy-1',
    type: 'sandboxUpdate',
    sandboxId: 'sbx-legacy-only',
    status: 'running',
    shared: false,
    timestamp: t0 + 300_000,
  })
  assert.equal((await store.getSession(legacySess.id))?.sandboxId, 'sbx-legacy-only')
  // 不覆盖共享表的 sandboxId
  assert.equal((await store.getUserSandbox('user-1'))?.sandboxId, 'sbx-shared-1')
})

test('SqliteStore migrates legacy database (sessions.sandbox_id & NOT NULL usage_records.session_id)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cassia-migrate-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'legacy.db')

  // 构造旧版 schema（无 user_sandboxes、无 user_sandbox_id、usage_records.session_id NOT NULL）
  const { DatabaseSync } = await import('node:sqlite')
  const raw = new DatabaseSync(dbPath)
  raw.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      agent_status TEXT NOT NULL,
      sandbox_id TEXT,
      user_id TEXT
    );
    CREATE TABLE events (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      ts INTEGER NOT NULL,
      payload TEXT NOT NULL
    );
    CREATE TABLE wallets (
      user_id TEXT PRIMARY KEY,
      balance INTEGER NOT NULL DEFAULT 0,
      granted_trial INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE credit_ledger (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      delta INTEGER NOT NULL,
      reason TEXT NOT NULL,
      ref TEXT,
      balance_after INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE (user_id, reason, ref)
    );
    CREATE TABLE usage_records (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      model TEXT,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      cost_micros INTEGER NOT NULL,
      credits_charged INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE orders (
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
    INSERT INTO sessions VALUES ('s1', '旧任务1', 1000, 1000, 'stopped', 'old-sbx-1', NULL);
    INSERT INTO sessions VALUES ('s2', '旧任务2', 2000, 2000, 'stopped', 'old-sbx-2', NULL);
    INSERT INTO usage_records VALUES ('u1', 'user-a', 's1', 'deepseek-flash', 10, 20, 0, 0, 100, 1, 1500);
  `)
  raw.close()

  const original = process.env
  process.env = { ...original, SHARED_SANDBOX: '1' }
  delete process.env.E2B_DOMAIN
  delete process.env.AGENT_RUNTIME_URL
  t.after(() => { process.env = original })

  const store = new SqliteStore(dbPath)
  t.after(() => store.close())

  // 存量开放模式会话应合并到 default 的最新沙箱 old-sbx-2，且两条会话均已关联
  const def = await store.getUserSandbox(undefined)
  assert.equal(def?.id, DEFAULT_USER_SANDBOX_ID)
  assert.equal(def?.sandboxId, 'old-sbx-2')
  assert.equal(def?.status, 'paused')
  assert.equal((await store.getSession('s1'))?.sandboxId, 'old-sbx-2')
  assert.equal((await store.getSession('s2'))?.sandboxId, 'old-sbx-2')

  // 原有 llm_turn 用量保留，且新的 session_id=NULL 沙箱时长行可正常插入
  assert.equal(await store.sumSessionCredits('s1'), 1)
  await store.recordSandboxUsage({ userId: undefined, sandboxId: 'old-sbx-2', runtimeMs: 5000, costUsd: 0.001, credits: 0 })
  assert.equal((await store.sumUserSandboxUsage(undefined)).totalRuntimeMs, 5000)

  // 回滚到 SHARED_SANDBOX=0 时，原 sessions.sandbox_id 依然完好
  process.env.SHARED_SANDBOX = '0'
  assert.equal((await store.getSession('s1'))?.sandboxId, 'old-sbx-1')
  assert.equal((await store.getSession('s2'))?.sandboxId, 'old-sbx-2')
})

test('PgStore issues consistent user_sandboxes and sandbox_runtime SQL queries', async () => {
  const queries: Array<{ sql: string; params?: unknown[] }> = []
  const fakeClient = {
    async query(sql: string, params?: unknown[]) {
      queries.push({ sql, params })
      if (sql.includes('SELECT * FROM user_sandboxes WHERE id = $1 FOR UPDATE')) {
        return {
          rows: [{
            id: 'uid-1',
            user_id: 'uid-1',
            sandbox_id: 'sbx-pg-1',
            status: 'running',
            template: 'cassia',
            created_at: '1000',
            last_active_at: '1000',
            total_runtime_ms: '5000',
            active_since: '2000',
          }],
        }
      }
      if (sql.includes('UPDATE user_sandboxes')) {
        return {
          rows: [{
            id: 'uid-1',
            user_id: 'uid-1',
            sandbox_id: 'sbx-pg-1',
            status: 'paused',
            template: 'cassia',
            created_at: '1000',
            last_active_at: '7000',
            total_runtime_ms: '10000',
            active_since: null,
          }],
        }
      }
      return { rows: [], rowCount: 1 }
    },
    release() {},
  }
  const fakePool = {
    connect: async () => fakeClient,
    query: fakeClient.query,
    end: async () => {},
  } as unknown as pg.Pool

  const pgStore = new PgStore('postgres://mock', fakePool)
  const flushed = await pgStore.flushUserSandboxRuntime('uid-1', 'paused', 7000)
  assert.equal(flushed.deltaMs, 5000)
  assert.equal(flushed.record?.totalRuntimeMs, 10000)
  assert.equal(flushed.record?.status, 'paused')

  await pgStore.recordSandboxUsage({
    userId: 'uid-1',
    sandboxId: 'sbx-pg-1',
    runtimeMs: 5000,
    costUsd: 0.0001,
    credits: 0,
  })
  assert.ok(queries.some((q) => q.sql.includes("'sandbox_runtime'") && q.params?.includes('sbx-pg-1')))
  await pgStore.close()
})

test('FileConflictTracker detects concurrent writes and cross-session stale overwrites without blocking reads', () => {
  const tracker = new FileConflictTracker(60_000)
  const cwd = '/home/user'

  // 不同文件完全无冲突
  assert.equal(tracker.onWriteStart('sess-A', cwd, 'a.txt', 1000), null)
  assert.equal(tracker.onWriteStart('sess-B', cwd, 'b.txt', 1005), null)
  tracker.onWriteEnd('sess-A', cwd, 'a.txt', true, 1010)
  tracker.onWriteEnd('sess-B', cwd, 'b.txt', true, 1015)

  // 同文件并发写：必须命中 concurrent_write
  assert.equal(tracker.onWriteStart('sess-A', cwd, 'shared.md', 2000), null)
  const concurrent = tracker.onWriteStart('sess-B', cwd, './shared.md', 2005)
  assert.equal(concurrent?.kind, 'concurrent_write')
  assert.deepEqual(concurrent?.otherSessions, ['sess-A'])
  tracker.onWriteEnd('sess-A', cwd, 'shared.md', true, 2010)
  tracker.onWriteEnd('sess-B', cwd, 'shared.md', false, 2015)

  // A 写完后 B 未读直接写：命中 recent_other_session_write
  const stale = tracker.onWriteStart('sess-B', cwd, 'shared.md', 2500)
  assert.equal(stale?.kind, 'recent_other_session_write')
  tracker.onWriteEnd('sess-B', cwd, 'shared.md', false, 2505)

  // B 先读再写：冲突消除
  tracker.onRead('sess-B', cwd, 'shared.md', 2600)
  assert.equal(tracker.onWriteStart('sess-B', cwd, 'shared.md', 2700), null)
  tracker.onWriteEnd('sess-B', cwd, 'shared.md', true, 2710)

  // A 崩溃/关闭释放全部在途写锁，不拖死 B
  assert.equal(tracker.onWriteStart('sess-A', cwd, 'crash.md', 3000), null)
  tracker.onSessionClose('sess-A')
  assert.equal(tracker.onWriteStart('sess-B', cwd, 'crash.md', 3010), null)
})

test('pi-extension/file-guard blocks blind cross-session overwrite and cleans up locks', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cassia-fg-ext-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const lockDir = join(dir, 'locks')
  const target = join(dir, 'shared.txt')
  writeFileSync(target, 'from-session-a\n')

  const origEnv = process.env
  process.env = { ...origEnv, CASSIA_FILE_LOCK_DIR: lockDir, CASSIA_SESSION_ID: 'sess-B' }
  t.after(() => { process.env = origEnv })

  // 动态加载扩展，模拟 pi ExtensionAPI 回调
  const handlers = new Map<string, (ev: unknown) => Promise<unknown> | unknown>()
  const fakePi = {
    on(event: string, fn: (ev: unknown) => Promise<unknown> | unknown) {
      handlers.set(event, fn)
    },
  }
  const mod = await import('../../agent-runtime/pi-extension/file-guard.ts')
  mod.default(fakePi as never)

  // 模拟另一会话 sess-A 刚写过 target
  const { createHash } = await import('node:crypto')
  const { mkdirSync, statSync } = await import('node:fs')
  mkdirSync(lockDir, { recursive: true })
  const hash = createHash('sha256').update(target).digest('hex').slice(0, 32)
  writeFileSync(
    join(lockDir, `${hash}.meta.json`),
    JSON.stringify({ sessionId: 'sess-A', mtimeMs: statSync(target).mtimeMs, updatedAt: Date.now() }),
  )

  const onCall = handlers.get('tool_call')!
  const onResult = handlers.get('tool_result')!

  // 1. sess-B 未读直接 write → 拦截
  const blocked = (await onCall({
    type: 'tool_call',
    toolCallId: 'call-1',
    toolName: 'write',
    input: { path: target, content: 'overwrite' },
  })) as { block?: boolean; reason?: string } | undefined
  assert.equal(blocked?.block, true)
  assert.match(blocked?.reason ?? '', /冲突防护/)

  // 2. sess-B 先 read → 再 write 放行并释放锁
  await onCall({ type: 'tool_call', toolCallId: 'call-2', toolName: 'read', input: { path: target } })
  await onResult({ type: 'tool_result', toolCallId: 'call-2', toolName: 'read', input: { path: target }, content: [], isError: false })

  const allowed = await onCall({
    type: 'tool_call',
    toolCallId: 'call-3',
    toolName: 'write',
    input: { path: target, content: 'merged' },
  })
  assert.equal(allowed, undefined)
  await onResult({ type: 'tool_result', toolCallId: 'call-3', toolName: 'write', input: { path: target }, content: [], isError: false })
})

test('priceSandboxRuntime cumulative delta prevents 60s flush ceil amplification', () => {
  // 费率 6 积分/小时（每 10 分钟 1 积分），按 60s 粒度 flush 60 次应精确扣 6 积分而非 60 积分
  let totalMs = 0
  let totalCredits = 0
  for (let i = 0; i < 60; i++) {
    const { credits } = priceSandboxRuntime(60_000, totalMs, 6)
    totalCredits += credits
    totalMs += 60_000
  }
  assert.equal(totalCredits, 6)
})

test('upsertUserSandbox resetActiveSince avoids billing control-plane downtime across restart', async (t) => {
  const store = new SqliteStore(':memory:')
  t.after(() => store.close())

  const t0 = 1_700_000_000_000
  await store.upsertUserSandbox({
    userId: 'u-down',
    sandboxId: 'sbx-1',
    status: 'running',
    template: 'cassia',
    now: t0,
  })
  // 模拟控制面意外离线 10 分钟后重启 reconnect，resetActiveSince=true 重置起算点
  const reconnectAt = t0 + 600_000
  await store.upsertUserSandbox({
    userId: 'u-down',
    sandboxId: 'sbx-1',
    status: 'running',
    template: 'cassia',
    now: reconnectAt,
    resetActiveSince: true,
  })
  // 重连后实际运行 30s 暂停，应只计 30s 而非 630s
  const flushed = await store.flushUserSandboxRuntime('u-down', 'paused', reconnectAt + 30_000)
  assert.equal(flushed.prevTotalMs, 0)
  assert.equal(flushed.deltaMs, 30_000)
  assert.equal(flushed.record?.totalRuntimeMs, 30_000)
})

test('scripts/migrate-shared-sandbox.mjs runs directly with plain node on legacy SQLite DB', async (t) => {
  const { execFileSync } = await import('node:child_process')
  const { fileURLToPath } = await import('node:url')
  const { DatabaseSync } = await import('node:sqlite')
  const dir = mkdtempSync(join(tmpdir(), 'cassia-cli-mig-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'old.db')
  const raw = new DatabaseSync(dbPath)
  raw.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL, agent_status TEXT NOT NULL, sandbox_id TEXT, user_id TEXT
    );
    CREATE TABLE usage_records (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, session_id TEXT NOT NULL, model TEXT,
      input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      cost_micros INTEGER NOT NULL, credits_charged INTEGER NOT NULL, created_at INTEGER NOT NULL
    );
    INSERT INTO sessions VALUES ('s1', 't1', 100, 100, 'stopped', 'sbx-old', NULL);
    INSERT INTO usage_records VALUES ('u1', 'user1', 's1', 'm', 1, 2, 0, 0, 50, 1, 100);
  `)
  raw.close()

  const script = fileURLToPath(new URL('../../scripts/migrate-shared-sandbox.mjs', import.meta.url))
  const dry = execFileSync(process.execPath, [script, '--db', dbPath, '--dry-run'], { encoding: 'utf8' })
  assert.match(dry, /dry-run SQLite/)
  const out1 = execFileSync(process.execPath, [script, '--db', dbPath], { encoding: 'utf8' })
  assert.match(out1, /新增 user_sandboxes=1/)
  // 幂等重跑
  const out2 = execFileSync(process.execPath, [script, '--db', dbPath], { encoding: 'utf8' })
  assert.match(out2, /新增 user_sandboxes=0/)
})
