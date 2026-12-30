import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  buildSandboxedSpaceSrcDoc,
  computeNextRunAt,
  detectNoReportMarker,
  nid,
  normalizeCheckOutput,
  parseScheduleExpr,
  redactSecretsDeep,
  SPACE_IFRAME_CSP,
  type ChatEvent,
  type ChatOrigin,
  type SpaceRecord,
} from '@cassia/shared'
import type { Commercial } from '../src/commercial/index.js'
import type { RuntimeHandle } from '../src/sandbox.js'
import { Stage4Manager } from '../src/stage4.js'
import { isSchedulerEnabled, isSpacesEnabled } from '../src/store.js'
import { PgStore } from '../src/store-pg.js'
import { SqliteStore } from '../src/store-sqlite.js'

test('Stage 4 feature flags default to true and disable cleanly on 0/false/off', () => {
  assert.equal(isSpacesEnabled({}), true)
  assert.equal(isSchedulerEnabled({}), true)
  assert.equal(isSpacesEnabled({ SPACES_ENABLED: '0' }), false)
  assert.equal(isSpacesEnabled({ SPACES_ENABLED: 'false' }), false)
  assert.equal(isSchedulerEnabled({ SCHEDULER_ENABLED: 'off' }), false)
  assert.equal(isSchedulerEnabled({ SCHEDULER_ENABLED: 'no' }), false)
})

test('Space HTML sandbox builder injects strict CSP, strips author CSP/base, escapes JSON, and redacts secrets', () => {
  const space: SpaceRecord = {
    id: 'sp-sec-1',
    title: 'Quota Board',
    html: `<!doctype html><html><head>
      <meta http-equiv="Content-Security-Policy" content="default-src *">
      <base href="https://evil.example/">
    </head><body><div id="app">secret sk-live1234567890abcdef</div></body></html>`,
    data: {
      note: 'Bearer supersecrettoken12345 token=secretval987654',
      apiKey: 'sk-should-not-leak-999999',
      nested: { items: ['ok', 'e2b_syntheticFixtureOnly'] },
      xss: '</script><script>alert(1)</script>',
    },
    revision: 1,
    createdAt: 1000,
    updatedAt: 1000,
  }

  assert.equal(redactSecretsDeep({ token: 'fixture-value' }).token, '***')
  let deep: unknown = { token: 'fixture-value' }
  for (let i = 0; i < 16; i++) deep = { deep }
  assert.ok(!JSON.stringify(redactSecretsDeep(deep)).includes('fixture-value'))
  const early = buildSandboxedSpaceSrcDoc({
    space: { ...space, html: '<script>window.early=1</script><head></head>' },
    runs: [], channelToken: 'fixture',
  })
  assert.ok(early.indexOf(SPACE_IFRAME_CSP) < early.indexOf('window.early'))

  const cleanData = redactSecretsDeep(space.data)
  assert.equal((cleanData as Record<string, unknown>).apiKey, '***')
  assert.ok(!JSON.stringify(cleanData).includes('supersecrettoken12345'))
  assert.ok(!JSON.stringify(cleanData).includes('secretval987654'))
  assert.ok(!JSON.stringify(cleanData).includes('syntheticFixtureOnly'))

  const srcDoc = buildSandboxedSpaceSrcDoc({
    space: { ...space, data: cleanData },
    runs: [],
    channelToken: 'tok-abc-123',
  })
  assert.ok(srcDoc.includes(SPACE_IFRAME_CSP), 'strict CSP must be injected')
  assert.ok(!srcDoc.includes('default-src *'), 'author weakening CSP must be stripped')
  assert.ok(!srcDoc.includes('<base '), 'base tag must be stripped')
  assert.ok(!srcDoc.includes('1234567890abcdef'), 'API key in HTML must be redacted')
  assert.ok(!srcDoc.includes('</script><script>alert(1)</script>'), 'embedded JSON must escape </script>')
  assert.ok(srcDoc.includes('window.cassiaSpace = Object.freeze'))
  assert.ok(srcDoc.includes('tok-abc-123'))
})

test('schedule expression parser, next-run computation, check output fingerprinting, and NO_REPORT marker', () => {
  assert.deepEqual(parseScheduleExpr('* * * * *'), {
    type: 'cron',
    fields: ['*', '*', '*', '*', '*'],
    normalized: '* * * * *',
  })
  assert.equal(parseScheduleExpr('@hourly')?.normalized, '0 * * * *')
  assert.equal(parseScheduleExpr('@daily')?.normalized, '0 0 * * *')
  assert.equal(parseScheduleExpr('@every_minute')?.normalized, '* * * * *')
  assert.deepEqual(parseScheduleExpr('every 1m'), { type: 'interval', intervalMs: 60_000, normalized: 'every 1m' })
  assert.deepEqual(parseScheduleExpr('every 2h'), { type: 'interval', intervalMs: 7_200_000, normalized: 'every 2h' })
  assert.deepEqual(parseScheduleExpr('every 15s'), { type: 'interval', intervalMs: 15_000, normalized: 'every 15s' })

  // Invalid expressions rejected
  assert.equal(parseScheduleExpr('60 * * * *'), null)
  assert.equal(parseScheduleExpr('* 25 * * *'), null)
  assert.equal(parseScheduleExpr('every 3s'), null)
  assert.equal(parseScheduleExpr('every 0m'), null)
  assert.equal(parseScheduleExpr('bad expr'), null)

  // Next minute calculation for * * * * *
  const base = Date.UTC(2026, 11, 26, 10, 15, 22)
  const nextMin = computeNextRunAt('* * * * *', base, 'UTC')
  assert.equal(nextMin, Date.UTC(2026, 11, 26, 10, 16, 0))

  // Next hourly calculation
  const nextHour = computeNextRunAt('0 * * * *', base, 'UTC')
  assert.equal(nextHour, Date.UTC(2026, 11, 26, 11, 0, 0))

  assert.equal(computeNextRunAt('5/10 * * * *', base, 'UTC'), Date.UTC(2026, 11, 26, 10, 25))
  assert.equal(computeNextRunAt('0 9 1 * 1', base, 'Asia/Shanghai'), Date.UTC(2026, 11, 28, 1))

  // Fingerprinting stability & change detection
  const f1 = normalizeCheckOutput('ok\r\n', '', 0)
  const f2 = normalizeCheckOutput('ok\n', '', 0)
  const f3 = normalizeCheckOutput('changed\n', '', 0)
  const f4 = normalizeCheckOutput('ok\n', '', 1)
  assert.equal(f1.hash, f2.hash)
  assert.notEqual(f1.hash, f3.hash)
  assert.notEqual(f1.hash, f4.hash)

  // NO_REPORT detection
  assert.equal(detectNoReportMarker('[NO_REPORT] 磁盘告警已恢复').suppress, true)
  assert.equal(detectNoReportMarker('NO_REPORT: already resolved').suppress, true)
  assert.equal(detectNoReportMarker('   ').suppress, true)
  assert.equal(detectNoReportMarker('当前磁盘使用率 42%，一切正常。').suppress, false)
})

test('SqliteStore strictly isolates Spaces and Scheduled Tasks by userId (auth users & open mode)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cassia-s4-sqlite-'))
  try {
    const store = new SqliteStore(join(dir, 'test.db'))

    // User A creates Space & Schedule
    const spaceA = await store.createSpace({
      userId: 'user-a',
      title: 'A Todo Board',
      html: '<div>A</div>',
      data: { items: ['a1'], apiKey: 'sk-leak-test-999999' },
    })
    assert.equal(spaceA.data.apiKey, '***')
    assert.equal(spaceA.revision, 1)

    const taskA = await store.createScheduledTask({
      userId: 'user-a',
      title: 'A Hourly Check',
      kind: 'cron',
      scheduleExpr: '0 * * * *',
      timezone: 'UTC',
      prompt: 'Check status',
      nextRunAt: Date.now() + 60_000,
    })

    // Open-mode space (user_id IS NULL)
    const spaceOpen = await store.createSpace({
      userId: null,
      title: 'Open Space',
      html: '<div>Open</div>',
      data: {},
    })

    // User B cannot see/read/update/delete User A's or Open's Space/Schedule
    assert.equal((await store.listSpaces('user-b')).length, 0)
    assert.equal(await store.getSpace(spaceA.id, 'user-b'), undefined)
    assert.equal(await store.getSpace(spaceOpen.id, 'user-b'), undefined)
    assert.equal(await store.updateSpace(spaceA.id, 'user-b', { title: 'Hacked' }), undefined)
    assert.equal(await store.deleteSpace(spaceA.id, 'user-b'), false)

    assert.equal((await store.listScheduledTasks('user-b')).length, 0)
    assert.equal(await store.getScheduledTask(taskA.id, 'user-b'), undefined)
    assert.equal(await store.updateScheduledTask(taskA.id, 'user-b', { status: 'paused' }), undefined)
    assert.equal(await store.deleteScheduledTask(taskA.id, 'user-b'), false)

    // Open-mode anonymous (null) ALSO cannot touch authenticated User A's Space/Schedule
    assert.equal(await store.getSpace(spaceA.id, null), undefined)
    assert.equal(await store.deleteSpace(spaceA.id, null), false)
    assert.equal(await store.getScheduledTask(taskA.id, null), undefined)
    assert.equal(await store.deleteScheduledTask(taskA.id, null), false)
    assert.equal((await store.listSpaces(null)).length, 1)
    assert.equal((await store.listSpaces(null))[0].id, spaceOpen.id)

    // User A updates Space with mergeData=true -> revision increments & preserves existing keys
    const merged = await store.updateSpace(spaceA.id, 'user-a', {
      data: { count: 2 },
      mergeData: true,
    })
    assert.equal(merged?.revision, 2)
    assert.deepEqual(merged?.data.items, ['a1'])
    assert.equal(merged?.data.count, 2)

    await store.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PgStore issues user-scoped SQL with FOR UPDATE for Spaces and Scheduled Tasks', async () => {
  const queries: string[] = []
  const now = Date.now()
  const spaceRow = {
    id: 'sp-pg-1',
    user_id: 'u1',
    title: 'PG Board',
    description: null,
    icon: '📊',
    html: '<div>pg</div>',
    data_json: '{"a":1}',
    revision: 1,
    source_session_id: null,
    created_at: String(now),
    updated_at: String(now),
  }
  const taskRow = {
    id: 'tk-pg-1',
    user_id: 'u1',
    title: 'PG Cron',
    kind: 'cron',
    schedule_expr: '0 * * * *',
    timezone: 'UTC',
    prompt: 'hi',
    check_script: null,
    verify_script: null,
    status: 'active',
    last_check_hash: null,
    last_check_output: null,
    last_check_at: null,
    check_count: 0,
    wake_count: 0,
    last_run_at: null,
    next_run_at: String(now + 60_000),
    last_run_status: null,
    last_run_summary: null,
    created_at: String(now),
    updated_at: String(now),
  }
  const fakeQuery = async (sql: string, params?: unknown[]) => {
    queries.push(sql)
    if (sql.includes('INSERT INTO spaces')) return { rows: [spaceRow], rowCount: 1 }
    if (sql.includes('FROM spaces WHERE id = $1 AND user_id = $2 FOR UPDATE')) {
      return params?.[1] === 'u1' ? { rows: [spaceRow], rowCount: 1 } : { rows: [], rowCount: 0 }
    }
    if (sql.includes('UPDATE spaces')) return { rows: [{ ...spaceRow, revision: 2, data_json: '{"a":1,"b":2}' }], rowCount: 1 }
    if (sql.includes('INSERT INTO scheduled_tasks')) return { rows: [taskRow], rowCount: 1 }
    if (sql.includes('FROM scheduled_tasks WHERE id = $1 AND user_id = $2 FOR UPDATE')) {
      return params?.[1] === 'u1' ? { rows: [taskRow], rowCount: 1 } : { rows: [], rowCount: 0 }
    }
    if (sql.includes('UPDATE scheduled_tasks')) return { rows: [{ ...taskRow, status: 'paused' }], rowCount: 1 }
    return { rows: [], rowCount: 0 }
  }
  const fakePool = {
    query: fakeQuery,
    connect: async () => ({ query: fakeQuery, release() {} }),
    end: async () => {},
  }
  const pg = new PgStore('postgres://mock', fakePool as never)

  const sp = await pg.createSpace({ userId: 'u1', title: 'PG Board', html: '<div>pg</div>', data: { a: 1 } })
  assert.equal(sp.id, 'sp-pg-1')
  assert.equal(await pg.updateSpace('sp-pg-1', 'u2', { title: 'x' }), undefined)
  const spUpd = await pg.updateSpace('sp-pg-1', 'u1', { data: { b: 2 }, mergeData: true })
  assert.equal(spUpd?.revision, 2)

  const tk = await pg.createScheduledTask({
    userId: 'u1',
    title: 'PG Cron',
    kind: 'cron',
    scheduleExpr: '0 * * * *',
    timezone: 'UTC',
    prompt: 'hi',
  })
  assert.equal(tk.id, 'tk-pg-1')
  assert.equal(await pg.updateScheduledTask('tk-pg-1', 'u2', { status: 'paused' }), undefined)
  const tkUpd = await pg.updateScheduledTask('tk-pg-1', 'u1', { status: 'paused' })
  assert.equal(tkUpd?.status, 'paused')
  assert.ok(queries.some((q) => q.includes('FROM spaces WHERE id = $1 AND user_id = $2 FOR UPDATE')))
  assert.ok(queries.some((q) => q.includes('FROM scheduled_tasks WHERE id = $1 AND user_id = $2 FOR UPDATE')))
})

function makeFakeCommercial(): Commercial {
  return {
    enabled: true,
    logStartup() {},
    authMiddleware(_s, next) { next() },
    async owns() { return true },
    async guardHttp() { return null },
    async guardUserHttp() { return null },
    async hasCredits() { return true },
    onUsageReport() {},
    onSandboxRuntime() {},
    registerSocketHandlers() {},
    handleHttp() { return false },
  }
}

function makeFakeHandle(execFn: (cmd: string) => Promise<{ stdout: string; stderr: string; exitCode: number }>): RuntimeHandle {
  return {
    sandboxId: 'fake-sbx',
    template: 'local',
    wsUrl: 'ws://127.0.0.1:0/ws',
    touch() {},
    async resume() {},
    async kill() {},
    async writeFile() {},
    async readFile() { return new ReadableStream() },
    async readTextFile() { return null },
    async deleteFile() { return true },
    async fileExists() { return false },
    async listFiles() { return [] },
    execCommand: execFn,
  }
}

test('Stage4Manager Spaces loop: submit action -> background agent calls space_save_result -> live push + user isolation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cassia-s4-mgr-space-'))
  try {
    const store = new SqliteStore(join(dir, 'test.db'))
    const emitted: Array<{ owner: string | null; event: string; payload: unknown }> = []

    const mgr = new Stage4Manager({
      store,
      commercial: makeFakeCommercial(),
      spacesEnabled: true,
      schedulerEnabled: true,
      model: 'test/model',
      sharedSandbox: true,
      approvalGate: true,
      memoryFiles: true,
      approvalTimeoutMs: 60_000,
      runtimeAuthToken: 'tok',
      ensureSandboxHandle: async () => makeFakeHandle(async () => ({ stdout: '', stderr: '', exitCode: 0 })),
      trackBackgroundRun: async (_owner, _w, fn) => fn(),
      postReportToMain: async (uid, r) => {
        const main = await store.ensureMainSession(uid)
        const ev: ChatEvent = { id: nid(), type: 'chat', timestamp: Date.now(), sender: 'assistant', messageType: 'text', content: r.content, origin: r.origin }
        store.append(main.id, ev)
        return { main, event: ev }
      },
      emitToUser(owner, event, payload) {
        emitted.push({ owner, event, payload })
      },
      runBackgroundAgentOverride: async ({ prompt, onToolRpc }) => {
        const blocked = await onToolRpc({ callId: 'forbidden', tool: 'schedule_create', args: {} })
        assert.deepEqual((blocked as {ok: boolean}).ok, false)
        const sidMatch = prompt.match(/spaceId=([A-Za-z0-9_-]+)/)
        const ridMatch = prompt.match(/runId:\s*([A-Za-z0-9_-]+)/)
        const res = await onToolRpc({
          callId: 'c1',
          tool: 'space_save_result',
          args: {
            spaceId: sidMatch?.[1],
            runId: ridMatch?.[1],
            patch: { todos: ['Buy milk', 'Ship Stage 4'], lastDone: 'ok' },
            summary: '已添加待办并更新看板统计',
          },
        })
        assert.equal((res as { ok: boolean }).ok, true)
        return { ok: true, text: 'done' }
      },
    })

    const broken = await mgr.handleToolRpc('user-a', 'side-a', {
      callId: 'invalid', tool: 'space_create',
      args: { title: 'Broken', html: '<script>window.cassiaSpace.getData().then(render)</script>' },
    }) as { ok: boolean; error?: string }
    assert.equal(broken.ok, false)
    assert.match(broken.error!, /同步读取/)
    assert.equal((await mgr.listSpaces('user-a')).length, 0)

    // User A creates Space via Tool RPC
    const created = (await mgr.handleToolRpc('user-a', undefined, {
      callId: 'c0',
      tool: 'space_create',
      args: { title: '待办看板', html: '<div id="board"></div>', data: { todos: ['Buy milk'] } },
    })) as { ok: boolean; space: SpaceRecord }
    assert.equal(created.ok, true)
    const spaceId = created.space.id

    // User B tries to submit action to User A's Space -> denied!
    const denied = await mgr.submitSpaceAction('user-b', spaceId, { action: 'add', payload: { text: 'hijack' } })
    assert.equal(denied.ok, false)
    assert.equal(denied.code, 'not_found')

    // User A submits action -> background agent executes -> calls space_save_result
    const submitted = await mgr.submitSpaceAction('user-a', spaceId, {
      action: 'add_todo',
      payload: { item: 'Ship Stage 4' },
      prompt: '添加待办 Ship Stage 4',
    })
    assert.equal(submitted.ok, true)
    assert.ok(submitted.run?.id)

    // Wait for async background run to complete
    for (let i = 0; i < 40; i++) {
      const r = await store.getSpaceRun(submitted.run!.id)
      if (r?.status === 'completed') break
      await new Promise((res) => setTimeout(res, 20))
    }

    const detail = await mgr.getSpaceDetail('user-a', spaceId)
    const replay = await mgr.saveSpaceResult('user-a', {
      runId: submitted.run!.id, spaceId, patch: { todos: [] }, summary: 'stale result',
    })
    assert.equal(replay.ok, false)
    assert.equal((await mgr.getSpaceDetail('user-a', spaceId))?.space.revision, 2)
    assert.equal(detail?.space.revision, 2)
    assert.deepEqual(detail?.space.data.todos, ['Buy milk', 'Ship Stage 4'])
    assert.equal(detail?.runs[0]?.status, 'completed')
    assert.equal(detail?.runs[0]?.summary, '已添加待办并更新看板统计')
    assert.ok(emitted.some((e) => e.owner === 'user-a' && e.event === 'space_updated'))
    assert.ok(emitted.some((e) => e.owner === 'user-a' && e.event === 'space_run_updated'))

    await store.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Stage4Manager Scheduler: cron executes & stops after pause; hook wakes ONLY on change (0 tokens unchanged); Now-vs-Then suppresses obsolete alerts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cassia-s4-mgr-sched-'))
  try {
    const store = new SqliteStore(join(dir, 'test.db'))
    const reports: Array<{ userId?: string; origin: ChatOrigin; content: string }> = []
    let agentWakeCalls = 0
    let sandboxState = 'STATE_V1'
    let mutateDuringAgentTo: string | null = null
    let nextAgentReply = '检测到状态已变为新值，建议关注。'

    const mgr = new Stage4Manager({
      store,
      commercial: makeFakeCommercial(),
      spacesEnabled: true,
      schedulerEnabled: true,
      model: 'test/model',
      sharedSandbox: true,
      approvalGate: true,
      memoryFiles: true,
      approvalTimeoutMs: 60_000,
      runtimeAuthToken: 'tok',
      ensureSandboxHandle: async () =>
        makeFakeHandle(async (cmd) => ({ stdout: cmd === 'test -f ~/ok' ? '' : sandboxState + '\n', stderr: '', exitCode: 0 })),
      trackBackgroundRun: async (_owner, _w, fn) => fn(),
      postReportToMain: async (uid, r) => {
        reports.push({ userId: uid, origin: r.origin, content: r.content })
        const main = await store.ensureMainSession(uid)
        const ev: ChatEvent = { id: nid(), type: 'chat', timestamp: Date.now(), sender: 'assistant', messageType: 'text', content: r.content, origin: r.origin }
        store.append(main.id, ev)
        return { main, event: ev }
      },
      emitToUser() {},
      runBackgroundAgentOverride: async () => {
        agentWakeCalls++
        if (mutateDuringAgentTo !== null) {
          sandboxState = mutateDuringAgentTo
          mutateDuringAgentTo = null
        }
        return { ok: true, text: nextAgentReply }
      },
    })

    // 1. Destructive checkScript rejected (hard-deny)
    const badScript = await mgr.createScheduledTask('user-a', {
      title: 'Bad',
      kind: 'hook',
      scheduleExpr: 'every 1m',
      prompt: 'hi',
      checkScript: 'rm -rf /',
    })
    assert.equal(badScript.ok, false)
    assert.equal((await mgr.createScheduledTask('user-a', {
      title: 'Needs approval', kind: 'cron', prompt: 'test', scheduleExpr: '@hourly',
      verifyScript: 'rm ~/important.txt',
    })).ok, false)

    // 2. Cron task fires on due tick and reports to Main; after pause, NEVER fires again
    const cronRes = await mgr.createScheduledTask('user-a', {
      title: '每分钟心跳',
      kind: 'cron',
      scheduleExpr: '* * * * *',
      prompt: '汇报最新状态',
    })
    assert.equal(cronRes.ok, true)
    const cronId = cronRes.task!.id

    // Advance time past nextRunAt and tick
    const cronDueAt = (cronRes.task!.nextRunAt ?? Date.now()) + 1_000
    assert.equal(await mgr.tickScheduler(cronDueAt), 1)
    for (let i = 0; i < 40; i++) {
      if (reports.length >= 1) break
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.equal(reports.length, 1)
    assert.equal(reports[0].origin.kind, 'scheduled')
    assert.equal(agentWakeCalls, 1)

    // Cross-user pause rejected
    assert.equal((await mgr.updateScheduledTask('user-b', cronId, { status: 'paused' })).ok, false)

    // Owner pauses cron -> future due ticks trigger 0 times
    assert.equal((await mgr.updateScheduledTask('user-a', cronId, { status: 'paused' })).ok, true)
    assert.equal(await store.updateScheduledTaskRuntimeState(cronId, {
      expectedDueAt: null, nextRunAt: cronDueAt + 1000,
    }), undefined)
    assert.equal(await mgr.tickScheduler(cronDueAt + 300_000), 0)
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(agentWakeCalls, 1)
    assert.equal(reports.length, 1)

    // 3. Condition Hook: baseline (0 wakes) -> unchanged (0 wakes) -> changed (1 wake + reported) -> unchanged (0 wakes)
    const hookRes = await mgr.createScheduledTask('user-a', {
      title: '监控指标变化',
      kind: 'hook',
      scheduleExpr: 'every 30s',
      prompt: '分析变化并汇报',
      checkScript: 'cat ~/metric.txt',
      verifyScript: 'test -f ~/ok',
    })
    assert.equal(hookRes.ok, true)
    const hookId = hookRes.task!.id

    // Poll 1: baseline captured, 0 agent wake!
    const p1 = await mgr.runScheduledTaskNow('user-a', hookId, { forceWake: false })
    assert.equal(p1.ok, true)
    assert.equal(p1.run?.status, 'baseline')
    assert.equal(p1.run?.agentAwakened, false)
    assert.equal(agentWakeCalls, 1)

    // Poll 2: unchanged STATE_V1 -> 0 agent wake!
    const p2 = await mgr.runScheduledTaskNow('user-a', hookId, { forceWake: false })
    assert.equal(p2.ok, true)
    assert.equal(p2.task?.checkCount, 2)
    assert.equal(p2.task?.wakeCount, 0)
    assert.equal(p2.task?.lastRunStatus, 'unchanged')
    assert.equal(agentWakeCalls, 1)

    // Poll 3: state changes to STATE_V2 -> wakes agent + Now-vs-Then confirms still STATE_V2 -> reports to Main!
    sandboxState = 'STATE_V2'
    const p3 = await mgr.runScheduledTaskNow('user-a', hookId, { forceWake: false })
    assert.equal(p3.ok, true)
    assert.equal(p3.run?.status, 'reported')
    assert.equal(p3.run?.nowThenVerdict, 'still_valid')
    assert.equal(p3.task?.checkCount, 3)
    assert.equal(p3.task?.wakeCount, 1)
    assert.equal(agentWakeCalls, 2)
    assert.equal(reports.length, 2)
    assert.equal(reports[1].origin.kind, 'proactive')

    // Poll 4: unchanged STATE_V2 -> 0 new wake!
    const p4 = await mgr.runScheduledTaskNow('user-a', hookId, { forceWake: false })
    assert.equal(p4.task?.checkCount, 4)
    assert.equal(p4.task?.wakeCount, 1)
    assert.equal(agentWakeCalls, 2)

    // 4. Now-vs-Then suppression (理由已消失不打扰):
    // State spikes to TRANSIENT_SPIKE, but while Agent is working it reverts back to STATE_V2!
    sandboxState = 'TRANSIENT_SPIKE'
    mutateDuringAgentTo = 'STATE_V2'
    const p5 = await mgr.runScheduledTaskNow('user-a', hookId, { forceWake: false })
    assert.equal(p5.ok, true)
    assert.equal(p5.run?.status, 'suppressed')
    assert.equal(p5.run?.nowThenVerdict, 'obsolete_suppressed')
    assert.equal(agentWakeCalls, 3)
    assert.equal(reports.length, 2, 'obsolete alert MUST NOT be delivered to Main Chat')

    // 5. Agent explicit [NO_REPORT] also suppresses delivery cleanly
    sandboxState = 'STATE_V3'
    nextAgentReply = '[NO_REPORT] 核查后确认属于预期维护窗口，无需打扰。'
    const p6 = await mgr.runScheduledTaskNow('user-a', hookId, { forceWake: false })
    assert.equal(p6.ok, true)
    assert.equal(p6.run?.status, 'suppressed')
    assert.equal(p6.run?.nowThenVerdict, 'obsolete_suppressed')
    nextAgentReply = 'new report'
    sandboxState = 'STATE_V4'
    mutateDuringAgentTo = 'STATE_V5'
    assert.equal((await mgr.runScheduledTaskNow('user-a', hookId)).run?.status, 'suppressed')
    assert.equal(reports.length, 2)
    assert.equal((await mgr.runScheduledTaskNow('user-a', hookId)).run?.status, 'reported')
    assert.equal((await mgr.runScheduledTaskNow('user-a', hookId)).task?.lastRunStatus, 'unchanged')
    assert.equal(reports.length, 3)

    await store.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Stage4Manager Scheduler: once tasks fire once, pause atomically at claim, never auto-repeat across restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cassia-s4-once-')), dbPath = join(dir, 'test.db')
  const opened: SqliteStore[] = []
  let store!: SqliteStore
  const openStore = () => { store = new SqliteStore(dbPath); opened.push(store); return store }; openStore()
  const wakes = new Map<string, number>()
  const makeMgr = (st: SqliteStore) => new Stage4Manager({
    store: st, commercial: makeFakeCommercial(), spacesEnabled: true, schedulerEnabled: true, model: 'test/model',
    sharedSandbox: true, approvalGate: true, memoryFiles: true, approvalTimeoutMs: 60_000, runtimeAuthToken: 'tok',
    ensureSandboxHandle: async () => makeFakeHandle(async () => ({ stdout: '', stderr: '', exitCode: 0 })),
    trackBackgroundRun: async (_o, _w, fn) => fn(),
    postReportToMain: async (uid, r) => {
      const main = await st.ensureMainSession(uid)
      const ev: ChatEvent = { id: nid(), type: 'chat', timestamp: Date.now(), sender: 'assistant', messageType: 'text', content: r.content, origin: r.origin }
      st.append(main.id, ev); return { main, event: ev }
    },
    emitToUser() {},
    runBackgroundAgentOverride: async ({ prompt }) => {
      const id = prompt.match(/taskId=([A-Za-z0-9_-]+)/)?.[1] ?? ''
      wakes.set(id, (wakes.get(id) ?? 0) + 1)
      return prompt.includes('FAIL once') ? { ok: false, text: '', error: 'boom' } : { ok: true, text: '提醒已送达' }
    },
  })
  let mgr = makeMgr(store)
  const runsOf = (id: string) => store.listScheduledTaskRuns(id, 'user-a'), taskOf = (id: string) => store.getScheduledTask(id, 'user-a')
  const settle = async (check: () => Promise<boolean>) => {
    for (let i = 0; i < 100; i++) {
      if (await check()) { await new Promise((r) => setTimeout(r, 25)); return }
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.fail('scheduled tasks did not settle')
  }
  const waitIdle = async (id: string, n: number) => {
    await settle(async () => {
      const runs = await runsOf(id), t = await taskOf(id)
      return runs.length >= n && runs.every((r) => r.status !== 'running') && !!t?.lastRunStatus && t.lastRunStatus !== 'running'
    })
    return runsOf(id)
  }
  const waitAllSettled = () => settle(async () => {
    const runs = await store.listRecentScheduledRunsByUser('user-a', 100), tasks = await store.listScheduledTasks('user-a')
    return runs.every((r) => r.status !== 'running') && tasks.every((t) => t.lastRunStatus !== 'running')
  })
  const addOnce = (prompt: string, expr = 'once 1m') => mgr.createScheduledTask('user-a', { title: prompt, kind: 'cron', scheduleExpr: expr, prompt })
  const assertPausedCleared = async (id: string) => {
    const t = await taskOf(id); assert.equal(t?.status, 'paused'); assert.equal(t?.nextRunAt ?? null, null)
  }

  try {
    // 1. Expression contract: positive integer s/m/h with `every` bounds; hook rejects once (create & update)
    const base = 1_800_000_000_000
    assert.equal(parseScheduleExpr('once 1m')?.normalized, 'once 1m'); assert.ok(parseScheduleExpr('once 30s') && parseScheduleExpr('once 2h'))
    assert.equal(computeNextRunAt('once 1m', base), base + 60_000)
    for (const bad of ['once 0m', 'once -1m', 'once 3s', 'once 1.5m', 'once 1d', 'once']) assert.equal(parseScheduleExpr(bad), null, bad)
    for (const bad of ['once 0m', 'once 3s']) assert.equal((await addOnce('bad', bad)).ok, false, bad)
    assert.equal((await mgr.createScheduledTask('user-a', {
      title: 'hook-once', kind: 'hook', scheduleExpr: 'once 1m', prompt: 'x', checkScript: 'cat ~/m' })).ok, false)
    const hk = await mgr.createScheduledTask('user-a', {
      title: 'hook-every', kind: 'hook', scheduleExpr: 'every 1m', prompt: 'x', checkScript: 'cat ~/m', status: 'paused' })
    assert.equal((await mgr.updateScheduledTask('user-a', hk.task!.id, { scheduleExpr: 'once 1m' })).ok, false)
    assert.equal((await taskOf(hk.task!.id))?.scheduleExpr, 'every 1m')

    // 2. Creation + before due: active with ~60s nextRunAt, never fires early
    const ok = await addOnce('ok once')
    const per = await mgr.createScheduledTask('user-a', { title: 'periodic', kind: 'cron', scheduleExpr: 'every 1m', prompt: 'tick' })
    const okId = ok.task!.id, perId = per.task!.id, okDue = ok.task!.nextRunAt!
    assert.deepEqual([ok.ok, ok.task!.kind, ok.task!.status, ok.task!.scheduleExpr], [true, 'cron', 'active', 'once 1m'])
    assert.ok(okDue > Date.now() + 30_000 && okDue <= Date.now() + 60_000)
    assert.equal(await mgr.tickScheduler(Math.min(okDue, per.task!.nextRunAt!) - 1_000), 0)
    assert.equal((await runsOf(okId)).length, 0)

    // 3. Due: atomic claim pauses + clears nextRunAt; fires once under concurrent ticks; periodic unaffected
    const dueTick = Math.max(okDue, per.task!.nextRunAt!) + 1_000
    await Promise.all([mgr.tickScheduler(dueTick), makeMgr(store).tickScheduler(dueTick)])
    await assertPausedCleared(okId)
    const okRuns = await waitIdle(okId, 1)
    assert.deepEqual([okRuns.length, okRuns[0].status, wakes.get(okId)], [1, 'reported', 1])
    await waitIdle(perId, 1)
    const per1 = await taskOf(perId)
    assert.equal(per1?.status, 'active'); assert.ok(per1?.nextRunAt! > dueTick)
    await mgr.tickScheduler(per1!.nextRunAt! + 1_000); await waitIdle(perId, 2)
    assert.equal((await taskOf(perId))?.status, 'active')
    assert.equal(wakes.get(okId), 1); assert.equal((await runsOf(okId)).length, 1)

    // 4. Failure: also pauses at claim and never auto-retries on later ticks
    const fail = await addOnce('FAIL once'), failId = fail.task!.id
    await mgr.tickScheduler(fail.task!.nextRunAt! + 1_000); await assertPausedCleared(failId)
    const failRuns = await waitIdle(failId, 1)
    assert.deepEqual([failRuns.length, failRuns[0].status, wakes.get(failId)], [1, 'failed', 1])
    const laterTick = fail.task!.nextRunAt! + 600_000
    await mgr.tickScheduler(laterTick); await waitAllSettled()
    assert.equal(wakes.get(failId), 1); assert.equal((await runsOf(failId)).length, 1)

    // 5. Restart on same SQLite file: fired once tasks (success & failure) never re-fire; pending once & periodic still work
    const pending = await addOnce('pending once'), pendingId = pending.task!.id, perWakesBefore = wakes.get(perId) ?? 0
    await waitAllSettled(); await store.close(); mgr = makeMgr(openStore())
    const restartTick = laterTick + 120_000
    assert.ok(restartTick > pending.task!.nextRunAt!)
    await mgr.tickScheduler(restartTick); await waitIdle(pendingId, 1); await waitAllSettled()
    await assertPausedCleared(pendingId)
    assert.deepEqual([wakes.get(pendingId), wakes.get(okId), wakes.get(failId)], [1, 1, 1])
    assert.equal((await runsOf(okId)).length, 1); assert.equal((await runsOf(failId)).length, 1)
    assert.ok(!(await store.listDueScheduledTasks(restartTick + 86_400_000)).some((t) => t.id === okId || t.id === failId))
    const perAfterRestart = await taskOf(perId)
    assert.equal(perAfterRestart?.status, 'active'); assert.ok(perAfterRestart?.nextRunAt! > restartTick)
    assert.ok((wakes.get(perId) ?? 0) > perWakesBefore)

    // 6. Only explicit manual re-enable reschedules; fires once more and pauses again; history retained
    const re = await mgr.updateScheduledTask('user-a', okId, { status: 'active' })
    assert.deepEqual([re.ok, re.task?.status], [true, 'active']); assert.ok(re.task!.nextRunAt! > Date.now() + 30_000)
    await mgr.tickScheduler(re.task!.nextRunAt! - 1_000); assert.equal(wakes.get(okId), 1)
    await mgr.tickScheduler(re.task!.nextRunAt! + 1_000); await assertPausedCleared(okId)
    const reRuns = await waitIdle(okId, 2)
    assert.deepEqual([reRuns.length, reRuns.every((r) => r.status === 'reported'), wakes.get(okId)], [2, true, 2])
  } finally {
    for (const s of opened) { try { await s.close() } catch {} }
    rmSync(dir, { recursive: true, force: true })
  }
})
