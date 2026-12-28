import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type pg from 'pg'
import type { AgentEvent, ChatEvent } from '@cassia/shared'
import {
  buildSystemPrompt,
  loadMainMemoryFiles,
  MAIN_SESSION_PROMPT,
  SIDE_SESSION_PROMPT,
} from '../../agent-runtime/src/session-prompt.js'
import {
  buildRuleSummary,
  collectUnseenMainHandoffs,
  extractRuleTitle,
  generateSideTitle,
  summarizeSideChatForMain,
  withMainHandoffContext,
} from '../src/chat-assist.js'
import { PgStore } from '../src/store-pg.js'
import { SqliteStore } from '../src/store-sqlite.js'
import { DEFAULT_MAIN_TITLE, isMainSideChat } from '../src/store.js'

test('isMainSideChat defaults to true and cleanly disables on 0/false/off', () => {
  assert.equal(isMainSideChat({}), true)
  assert.equal(isMainSideChat({ MAIN_SIDE_CHAT: '1' }), true)
  assert.equal(isMainSideChat({ MAIN_SIDE_CHAT: 'true' }), true)
  assert.equal(isMainSideChat({ MAIN_SIDE_CHAT: '0' }), false)
  assert.equal(isMainSideChat({ MAIN_SIDE_CHAT: 'false' }), false)
  assert.equal(isMainSideChat({ MAIN_SIDE_CHAT: 'off' }), false)
})

test('SqliteStore enforces unique main per user, protects main from delete/archive, and supports side lifecycle', async (t) => {
  const orig = process.env
  process.env = { ...orig, SHARED_SANDBOX: '1', MAIN_SIDE_CHAT: '1' }
  t.after(() => { process.env = orig })

  const store = new SqliteStore(':memory:')
  t.after(() => store.close())

  // 每用户唯一 main session，重复 ensure 返回同一条
  const m1 = await store.ensureMainSession('user-a')
  const m1Again = await store.ensureMainSession('user-a')
  const m1ViaCreate = await store.createSession('不会覆盖', 'user-a', 'main')
  assert.equal(m1.kind, 'main')
  assert.equal(m1.title, DEFAULT_MAIN_TITLE)
  assert.equal(m1Again.id, m1.id)
  assert.equal(m1ViaCreate.id, m1.id)

  // 不同用户各自独立 main
  const m2 = await store.ensureMainSession('user-b')
  assert.notEqual(m2.id, m1.id)

  // main 不可删除、不可归档，且首条用户消息不覆盖 main 标题
  assert.equal(await store.deleteSession(m1.id), false)
  assert.equal(await store.setArchived(m1.id, true), false)
  assert.ok(await store.getSession(m1.id))

  store.append(m1.id, {
    id: 'ev-m1-u1',
    type: 'chat',
    sender: 'user',
    messageType: 'text',
    content: '这是发给主聊天的第一条消息，不应改写主聊天标题',
    timestamp: 10_000,
  })
  assert.equal((await store.getSession(m1.id))?.title, DEFAULT_MAIN_TITLE)

  // side 可新建/改名/置顶/归档/恢复/删除
  const s1 = await store.createSession('新任务', 'user-a', 'side')
  const s2 = await store.createSession('专题二', 'user-a', 'side')
  assert.equal(s1.kind, 'side')
  assert.equal(s1.archived, false)

  // 实质对话活动更新 lastActivity；sandboxUpdate 不扰乱排序
  store.append(s1.id, {
    id: 'ev-s1-u1',
    type: 'chat',
    sender: 'user',
    messageType: 'text',
    content: '旁聊一的消息',
    timestamp: 20_000,
  })
  store.append(s2.id, {
    id: 'ev-s2-sbx',
    type: 'sandboxUpdate',
    sandboxId: 'sbx-1',
    status: 'paused',
    shared: true,
    timestamp: 99_000,
  })
  const s1After = await store.getSession(s1.id)
  const s2After = await store.getSession(s2.id)
  assert.ok((s1After?.lastActivity ?? 0) >= 20_000)
  assert.ok((s2After?.lastActivity ?? 0) < 99_000 || s2After!.lastActivity === s2.createdAt)

  // 改名 & 归档 & 默认列表隐藏归档
  await store.renameSession(s1.id, '专题一-重命名')
  assert.equal((await store.getSession(s1.id))?.title, '专题一-重命名')

  assert.equal(await store.setArchived(s1.id, true), true)
  const activeOnly = await store.listSessions('user-a')
  assert.equal(activeOnly.some((x) => x.id === s1.id), false)
  const withArchived = await store.listSessions('user-a', { includeArchived: true })
  assert.equal(withArchived.find((x) => x.id === s1.id)?.archived, true)

  // 向已归档旁聊发用户消息自动取消归档
  store.append(s1.id, {
    id: 'ev-s1-u2',
    type: 'chat',
    sender: 'user',
    messageType: 'text',
    content: '唤醒归档旁聊',
    timestamp: 30_000,
  })
  assert.equal((await store.getSession(s1.id))?.archived, false)

  // 删除旁聊成功，且主聊不受影响
  assert.equal(await store.deleteSession(s1.id), true)
  assert.equal(await store.getSession(s1.id), undefined)
  assert.ok(await store.getSession(m1.id))

  // 回滚开关 MAIN_SIDE_CHAT=0：隐藏 kind 字段，但持久化 kind='main' 的保护位与不可删/不可归档约束依然生效；
  // 再次打开 MAIN_SIDE_CHAT=1 时原 main ID 与全部历史事件完整保留
  process.env.MAIN_SIDE_CHAT = '0'
  const rolledBackSide = await store.getSession(s2.id)
  const rolledBackMain = await store.getSession(m1.id)
  assert.equal(rolledBackSide?.kind, undefined)
  assert.equal(rolledBackSide?.protected, undefined)
  assert.equal(rolledBackMain?.kind, undefined)
  assert.equal(rolledBackMain?.protected, true)
  assert.equal(await store.deleteSession(m1.id), false)
  assert.equal(await store.setArchived(m1.id, true), false)
  assert.equal(await store.deleteSession(s2.id), true)

  process.env.MAIN_SIDE_CHAT = '1'
  const restoredMain = await store.ensureMainSession('user-a')
  assert.equal(restoredMain.id, m1.id)
  assert.equal(restoredMain.kind, 'main')
  const restoredEvents = await store.eventsSince(m1.id)
  assert.equal(restoredEvents.length, 1)
  assert.equal(restoredEvents[0].id, 'ev-m1-u1')
})

test('SqliteStore migrates pre-Stage-2 legacy DB without losing sessions and keeps old sessions as side', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cassia-s2-mig-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'stage1.db')

  const { DatabaseSync } = await import('node:sqlite')
  const raw = new DatabaseSync(dbPath)
  raw.exec(`
    CREATE TABLE user_sandboxes (
      id TEXT PRIMARY KEY, user_id TEXT UNIQUE, sandbox_id TEXT, status TEXT NOT NULL DEFAULT 'stopped',
      template TEXT, created_at INTEGER NOT NULL, last_active_at INTEGER NOT NULL,
      total_runtime_ms INTEGER NOT NULL DEFAULT 0, active_since INTEGER
    );
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL, agent_status TEXT NOT NULL, sandbox_id TEXT,
      user_id TEXT, pinned_at INTEGER, user_sandbox_id TEXT
    );
    CREATE TABLE events (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, ts INTEGER NOT NULL, payload TEXT NOT NULL
    );
    INSERT INTO user_sandboxes VALUES ('default', NULL, 'sbx-legacy', 'paused', 'cassia', 100, 200, 0, NULL);
    INSERT INTO sessions VALUES ('old-1', '历史任务一', 100, 150, 'stopped', NULL, NULL, NULL, 'default');
    INSERT INTO sessions VALUES ('old-2', '历史任务二', 110, 250, 'stopped', NULL, NULL, NULL, 'default');
    INSERT INTO sessions VALUES ('old-u1', '用户A老任务', 120, 300, 'stopped', NULL, 'uid-a', NULL, 'uid-a');
    INSERT INTO events VALUES ('e1', 'old-1', 150, '{"id":"e1","type":"chat","sender":"user","messageType":"text","content":"保留老消息","timestamp":150}');
  `)
  raw.close()

  const orig = process.env
  process.env = { ...orig, SHARED_SANDBOX: '1', MAIN_SIDE_CHAT: '1' }
  t.after(() => { process.env = orig })

  const store = new SqliteStore(dbPath)
  t.after(() => store.close())

  // 全部老会话保留为 side，lastActivity 已回填，事件不丢
  const old1 = await store.getSession('old-1')
  const old2 = await store.getSession('old-2')
  const oldU1 = await store.getSession('old-u1')
  assert.equal(old1?.kind, 'side')
  assert.equal(old1?.lastActivity, 150)
  assert.equal(old2?.kind, 'side')
  assert.equal(old2?.lastActivity, 250)
  assert.equal(oldU1?.kind, 'side')
  assert.equal((await store.eventsSince('old-1')).length, 1)

  // 开放模式与 uid-a 各自动拥有唯一 main session
  const openMain = await store.getMainSession(undefined)
  const userAMain = await store.getMainSession('uid-a')
  assert.equal(openMain?.kind, 'main')
  assert.equal(userAMain?.kind, 'main')
  assert.notEqual(openMain?.id, userAMain?.id)
})

test('scripts/migrate-main-side.mjs runs directly with plain node and is idempotent', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cassia-s2-cli-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'pre.db')
  const { DatabaseSync } = await import('node:sqlite')
  const raw = new DatabaseSync(dbPath)
  raw.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL, agent_status TEXT NOT NULL, sandbox_id TEXT,
      user_id TEXT, pinned_at INTEGER, user_sandbox_id TEXT
    );
    INSERT INTO sessions VALUES ('s1', '老任务', 100, 200, 'stopped', NULL, NULL, NULL, NULL);
  `)
  raw.close()

  const script = fileURLToPath(new URL('../../scripts/migrate-main-side.mjs', import.meta.url))
  const dry = execFileSync(process.execPath, [script, '--db', dbPath, '--dry-run'], { encoding: 'utf8' })
  assert.match(dry, /dry-run SQLite/)
  const out1 = execFileSync(process.execPath, [script, '--db', dbPath], { encoding: 'utf8' })
  assert.match(out1, /新增 main=1/)
  const out2 = execFileSync(process.execPath, [script, '--db', dbPath], { encoding: 'utf8' })
  assert.match(out2, /新增 main=0/)
})

test('SqliteStore cross-chat search supports CJK/multi-term/wildcards/archived and strict user isolation', async (t) => {
  const store = new SqliteStore(':memory:')
  t.after(() => store.close())

  const mainA = await store.ensureMainSession('user-a')
  const sideA = await store.createSession('部署优化 100%_test', 'user-a', 'side')
  const archA = await store.createSession('归档笔记', 'user-a', 'side')
  const sideB = await store.createSession('用户B机密', 'user-b', 'side')

  store.append(mainA.id, {
    id: 'mA-1',
    type: 'chat',
    sender: 'user',
    messageType: 'text',
    content: '主聊天记录了 Cassia 阶段二 的上线清单',
    timestamp: 1000,
  })
  store.append(sideA.id, {
    id: 'sA-1',
    type: 'chat',
    sender: 'assistant',
    messageType: 'text',
    content: '旁聊实测延迟下降 50%_exact，可以准备发布阶段二',
    timestamp: 2000,
  })
  store.append(archA.id, {
    id: 'aA-1',
    type: 'chat',
    sender: 'user',
    messageType: 'text',
    content: '归档里的关键暗号 NEBULA-ARCHIVE-99',
    timestamp: 1500,
  })
  await store.setArchived(archA.id, true)
  store.append(sideB.id, {
    id: 'sB-1',
    type: 'chat',
    sender: 'user',
    messageType: 'text',
    content: '阶段二 用户B私密内容 NEBULA-ARCHIVE-99',
    timestamp: 3000,
  })

  // 跨 main + side 搜中文，按时间倒序且不泄露 user-b
  const h1 = await store.searchMessages({ userId: 'user-a', query: '阶段二' })
  assert.equal(h1.length, 2)
  assert.equal(h1[0].sessionId, sideA.id)
  assert.equal(h1[0].eventId, 'sA-1')
  assert.equal(h1[0].sessionKind, 'side')
  assert.equal(h1[1].sessionId, mainA.id)
  assert.equal(h1[1].sessionKind, 'main')

  // 多词 AND 搜索
  const hMulti = await store.searchMessages({ userId: 'user-a', query: 'Cassia 上线' })
  assert.equal(hMulti.length, 1)
  assert.equal(hMulti[0].eventId, 'mA-1')

  // LIKE 特殊字符（% 和 _）按字面匹配，不被当成通配符
  const hWild = await store.searchMessages({ userId: 'user-a', query: '50%_exact' })
  assert.equal(hWild.length, 1)
  assert.equal(hWild[0].eventId, 'sA-1')
  const hWildMiss = await store.searchMessages({ userId: 'user-a', query: '50%Xexact' })
  assert.equal(hWildMiss.length, 0)

  // 归档过滤控制
  const hArchIncluded = await store.searchMessages({ userId: 'user-a', query: 'NEBULA-ARCHIVE-99', includeArchived: true })
  assert.equal(hArchIncluded.length, 1)
  assert.equal(hArchIncluded[0].archived, true)
  const hArchExcluded = await store.searchMessages({ userId: 'user-a', query: 'NEBULA-ARCHIVE-99', includeArchived: false })
  assert.equal(hArchExcluded.length, 0)

  // 标题命中兜底
  const hTitle = await store.searchMessages({ userId: 'user-a', query: '100%_test' })
  assert.equal(hTitle.length, 1)
  assert.equal(hTitle[0].sessionId, sideA.id)
  assert.equal(hTitle[0].eventId, undefined)
})

test('PgStore issues consistent main/side, archive, delete-guard, and search SQL queries', async () => {
  const queries: Array<{ sql: string; params?: unknown[] }> = []
  let mainInserted = false
  const fakePool = {
    async query(sql: string, params?: unknown[]) {
      queries.push({ sql, params })
      if (sql.includes("WHERE s.user_id = $1 AND s.kind = 'main'")) {
        if (!mainInserted) return { rows: [] }
        return {
          rows: [{
            id: 'pg-main-1',
            title: DEFAULT_MAIN_TITLE,
            created_at: '1000',
            updated_at: '1000',
            last_activity_at: '1000',
            agent_status: 'stopped',
            sandbox_id: null,
            pinned_at: null,
            archived_at: null,
            kind: 'main',
            user_sandbox_id: 'uid-pg',
            user_sbx_id: null,
            user_sbx_status: 'stopped',
          }],
        }
      }
      if (sql.includes("INSERT INTO sessions") && sql.includes("'main'")) {
        mainInserted = true
        return { rows: [], rowCount: 1 }
      }
      if (sql.includes('SELECT kind FROM sessions WHERE id = $1')) {
        return { rows: [{ kind: params?.[0] === 'pg-main-1' ? 'main' : 'side' }] }
      }
      if (sql.includes("e.payload->>'type' = 'chat'")) {
        return {
          rows: [{
            event_id: 'pg-ev-1',
            session_id: 'pg-main-1',
            ts: '2500',
            session_title: DEFAULT_MAIN_TITLE,
            session_kind: 'main',
            archived_at: null,
            sender: 'user',
            content: 'PG 跨聊搜索验证关键词',
          }],
        }
      }
      return { rows: [], rowCount: 1 }
    },
    connect: async () => ({ query: fakePool.query, release() {} }),
    end: async () => {},
  } as unknown as pg.Pool

  const pgStore = new PgStore('postgres://mock', fakePool)
  const main = await pgStore.ensureMainSession('uid-pg')
  assert.equal(main.id, 'pg-main-1')
  assert.equal(main.kind, 'main')
  assert.ok(queries.some((q) => q.sql.includes("ON CONFLICT (user_id) WHERE kind = 'main' AND user_id IS NOT NULL DO NOTHING")))

  // main 不可归档/不可删除（即使关闭 MAIN_SIDE_CHAT=0 依然按持久化 kind 拦截）
  assert.equal(await pgStore.setArchived('pg-main-1', true), false)
  assert.equal(await pgStore.deleteSession('pg-main-1'), false)
  const prevFlag = process.env.MAIN_SIDE_CHAT
  process.env.MAIN_SIDE_CHAT = '0'
  try {
    assert.equal(await pgStore.deleteSession('pg-main-1'), false)
  } finally {
    if (prevFlag === undefined) delete process.env.MAIN_SIDE_CHAT
    else process.env.MAIN_SIDE_CHAT = prevFlag
  }
  assert.equal(await pgStore.setArchived('pg-side-1', true), true)
  assert.equal(await pgStore.deleteSession('pg-side-1'), true)

  // PG 搜索带 user_id 隔离与 ILIKE ESCAPE
  const hits = await pgStore.searchMessages({ userId: 'uid-pg', query: '跨聊搜索', limit: 10 })
  assert.equal(hits.length, 1)
  assert.equal(hits[0].eventId, 'pg-ev-1')
  assert.ok(queries.some((q) => q.sql.includes('ILIKE') && q.params?.includes('uid-pg')))

  await pgStore.close()
})

test('agent-runtime buildSystemPrompt differentiates main vs side and injects SOUL/USER/MEMORY only on main', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cassia-mem-hook-'))
  const outsideDir = mkdtempSync(join(tmpdir(), 'cassia-outside-'))
  t.after(() => {
    rmSync(dir, { recursive: true, force: true })
    rmSync(outsideDir, { recursive: true, force: true })
  })

  writeFileSync(join(dir, 'SOUL.md'), '保持简洁务实的工程师风格。')
  writeFileSync(join(dir, 'MEMORY.md'), '用户偏好中文汇报，生产域名为 cassia.cypggs.com。')
  // 越出 home 的符号链接必须被拒绝
  const secretOutside = join(outsideDir, 'secret.md')
  writeFileSync(secretOutside, 'SHOULD_NOT_BE_READ')
  symlinkSync(secretOutside, join(dir, 'USER.md'))

  const mainPrompt = buildSystemPrompt({ sharedSandbox: true, sessionKind: 'main', cwd: dir, hasDisplay: false })
  const sidePrompt = buildSystemPrompt({ sharedSandbox: true, sessionKind: 'side', cwd: dir, hasDisplay: false })

  assert.ok(mainPrompt.includes(MAIN_SESSION_PROMPT))
  assert.ok(mainPrompt.includes('### SOUL.md'))
  assert.ok(mainPrompt.includes('保持简洁务实的工程师风格'))
  assert.ok(mainPrompt.includes('### MEMORY.md'))
  assert.ok(!mainPrompt.includes('SHOULD_NOT_BE_READ'))

  assert.ok(sidePrompt.includes(SIDE_SESSION_PROMPT))
  assert.ok(!sidePrompt.includes('### SOUL.md'))
  assert.ok(!sidePrompt.includes('### MEMORY.md'))
  assert.equal(loadMainMemoryFiles(join(dir, 'nonexistent')), '')
})

test('chat-assist handles auto-title, summary fallback, and unseen main handoff collection', async () => {
  // 1. 规则标题清理
  assert.equal(
    extractRuleTitle('请帮我排查一下 https://example.com/a/b 线上延迟升高的问题。谢谢！'),
    '排查一下 线上延迟升高的问题',
  )

  // 2. 小模型标题生成成功（含 reasoning 模型先返回 thinking 块再返回 text 块的场景）
  const llmTitle = await generateSideTitle('帮我分析一下腾讯云广州区沙箱冷启动耗时', {
    env: { ANTHROPIC_API_KEY: 'test-key', PI_MODEL: 'anthropic/k3.2-flash' },
    fetchFn: (async () =>
      new Response(
        JSON.stringify({
          content: [
            { type: 'thinking', thinking: 'Extract concise title...' },
            { type: 'text', text: '「广州区沙箱冷启动分析」' },
          ],
        }),
        { status: 200 },
      )) as typeof fetch,
  })
  assert.equal(llmTitle, '广州区沙箱冷启动分析')

  // 3. 小模型失败时不阻塞，自动降级规则截断
  const fallbackTitle = await generateSideTitle('Please help me benchmark SQLite FTS vs LIKE query speed on 100k rows.', {
    env: { ANTHROPIC_API_KEY: 'test-key' },
    fetchFn: (async () => { throw new Error('network down') }) as typeof fetch,
  })
  assert.ok(fallbackTitle && fallbackTitle.length <= 28)
  assert.match(fallbackTitle!, /benchmark SQLite/)

  // 4. 旁聊发回主聊天摘要（规则降级保留结论与共享文件）
  const sideEvents: AgentEvent[] = [
    { id: '1', type: 'chat', sender: 'user', messageType: 'text', content: '对比方案 A 与方案 B', timestamp: 100 },
    {
      id: '2',
      type: 'toolUsed',
      actionId: 'a1',
      tool: 'textEditor',
      status: 'success',
      message: { action: '新建文件', param: 'report.md' },
      detail: { textEditor: { action: 'create', path: 'report.md', content: '# ok' } },
      timestamp: 150,
    },
    { id: '3', type: 'chat', sender: 'assistant', messageType: 'text', content: '建议采用方案 A，延迟降低 42%。', timestamp: 200 },
  ]
  const ruleSum = buildRuleSummary('架构对比', sideEvents)
  assert.ok(ruleSum.includes('架构对比'))
  assert.ok(ruleSum.includes('延迟降低 42%'))
  assert.ok(ruleSum.includes('`report.md`'))

  const sumWithDisabledLlm = await summarizeSideChatForMain('架构对比', sideEvents, {
    env: { AUX_LLM_DISABLED: '1' },
  })
  assert.equal(sumWithDisabledLlm, ruleSum)

  // 4b. 多轮旁聊规则兜底保留较早轮次的关键结论，不因最后一轮短回复丢结论
  const multiTurnSide: AgentEvent[] = [
    { id: 'm1', type: 'chat', sender: 'user', messageType: 'text', content: '分析主结论', timestamp: 100 },
    { id: 'm2', type: 'chat', sender: 'assistant', messageType: 'text', content: '最终结论编号为 CODE-MULTI-99。', timestamp: 200 },
    { id: 'm3', type: 'chat', sender: 'user', messageType: 'text', content: '再帮我删掉临时文件', timestamp: 300 },
    { id: 'm4', type: 'chat', sender: 'assistant', messageType: 'text', content: '已删除。', timestamp: 400 },
  ]
  const multiSum = buildRuleSummary('多轮旁聊', multiTurnSide)
  assert.ok(multiSum.includes('CODE-MULTI-99'))
  assert.ok(multiSum.includes('已删除'))

  // 5. 未读旁聊摘要收集：只拿上次普通用户发言之后的 origin 消息
  const mainEvents: ChatEvent[] = [
    { id: 'old-sum', type: 'chat', sender: 'assistant', messageType: 'text', content: '旧摘要', origin: { kind: 'side_summary', sourceTitle: '旧旁聊' }, timestamp: 100 },
    { id: 'u1', type: 'chat', sender: 'user', messageType: 'text', content: '上一轮问题', timestamp: 200 },
    { id: 'a1', type: 'chat', sender: 'assistant', messageType: 'text', content: '上一轮回答', timestamp: 300 },
    { id: 'new-sum', type: 'chat', sender: 'assistant', messageType: 'text', content: '新结论 CODE-777', origin: { kind: 'side_summary', sourceTitle: '新旁聊' }, timestamp: 400 },
  ]
  const unseen = collectUnseenMainHandoffs(mainEvents)
  assert.equal(unseen.length, 1)
  assert.equal(unseen[0].id, 'new-sum')
  const wrapped = withMainHandoffContext('帮我跟进刚才的结论', unseen)
  assert.ok(wrapped.includes('新结论 CODE-777'))
  assert.ok(wrapped.includes('帮我跟进刚才的结论'))
})

test('主聊逆序按需读取与全量回放一致，正确处理同毫秒顺序、隔离和用户边界', async t => {
  const db = new SqliteStore(':memory:')
  t.after(() => db.close())
  const main = await db.ensureMainSession('a')
  const other = await db.ensureMainSession('b')
  let id = 0
  const add = (kind: 'user' | 'assistant' | 'scheduled', ts = 10, sid = main.id) => {
    db.append(sid, {
      type: 'chat', id: String(++id), timestamp: ts, messageType: 'text', content: String(id),
      sender: kind === 'scheduled' ? 'assistant' : kind,
      ...(kind === 'scheduled' ? { origin: { kind: 'scheduled' } as const } : {}),
    })
  }
  const verify = async (expected: string[]) => {
    const actual = await db.recentHandoffs(main.id)
    assert.deepEqual(actual.map(e => e.id), expected)
    assert.deepEqual(actual, collectUnseenMainHandoffs(await db.eventsSince(main.id)))
  }
  await verify([])
  for (let i = 0; i < 8; i++) add('scheduled')
  add('user', 9)
  add('user', 11, other.id)
  await verify(['4', '5', '6', '7', '8'])
  add('user')
  await verify([])
  add('scheduled')
  add('assistant')
  db.append(main.id, { type: 'statusUpdate', id: 'done', timestamp: 11, agentStatus: 'stopped' })
  await verify(['12'])
})
