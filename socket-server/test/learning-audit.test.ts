import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import type { TraceRow } from '../../shared/src/insights.js'
import {
  check,
  discover,
  eligible,
  evidence,
  metrics,
  parse,
  project,
  type Plan,
} from '../src/learning-replay.js'

/**
 * CAS-305 · learning-replay 独立反例与配对证据质量回归。
 * 全部隔离合成数据，只驱动纯函数与注入的 source/store 假实现，不触达真实系统。
 * 覆盖：eligible+check 误匹配、project 真实作用域、discover 可复算性/重复样本/跨版本切分/金额缺失、
 * evidence 一对一配对/跨版本配对/金额缺失。
 */

// ---------- 合成夹具 ----------

let seq = 0
function makeRow(over: Partial<TraceRow> = {}): TraceRow {
  seq++
  return {
    id: `row-${seq}`,
    session: `sess-${seq}`,
    event: `evt-${seq}`,
    source: 'side',
    version: 'v1',
    model: 'model-x',
    sandbox: 'sandbox-y',
    start: 1000 + seq * 10,
    ms: 600,
    state: 'ended',
    verdict: 'pass',
    cohort: '',
    calls: 1,
    tools: 1,
    errors: 0,
    repeats: 0,
    retries: 0,
    steers: 0,
    handoffs: 0,
    gap: 0,
    issues: [],
    dropped: 0,
    times: { queue: 10, sandbox: 20, model: 300, tool: 100, agent: 100, approval: 0, other: 70 },
    ...over,
  }
}

const FIELDS3 = ['n', 'p50', 'p95'] as const
const OUTPUT = { n: 4, p50: 120, p95: 340 }
const ANSWER = '4 120 340'
const currentPrompt = (fields: readonly string[] = FIELDS3, extra = '') =>
  `请调用一次 cassia_insights op=summary current=true ${fields.join(' ')} 只返回整数，用空格分隔${extra}`
const schedulePrompt = (fields: readonly string[] = FIELDS3, days = 7) =>
  `请调用一次 cassia_insights op=summary source=schedule days=${days} ${fields.join(' ')} 只返回整数，用空格分隔`

/** 一条可通过 replay 的事件序列：用户指令 + 一次成功工具调用 + 一条助手回复。 */
function insightEvents(
  row: TraceRow,
  text: string,
  args: Record<string, unknown>,
  output: Record<string, number> = OUTPUT,
  answer: string = ANSWER,
) {
  return [
    { id: row.event, type: 'chat', sender: 'user', content: text },
    {
      id: `${row.id}-tool`,
      type: 'toolUsed',
      status: 'success',
      detail: {
        other: {
          action: 'cassia_insights',
          payload: { args: { op: 'summary', ...args }, output: JSON.stringify(output) },
        },
      },
    },
    { id: `${row.id}-reply`, type: 'chat', sender: 'assistant', content: answer },
  ]
}

type Ev = ReturnType<typeof insightEvents>[number]
const storeWith = (bySession: Record<string, Ev[]>) => ({
  eventsForInsight: async (session: string) => bySession[session] ?? [],
})
const okTrace = { ok: true, trace: { steps: [{ name: 'cassia_insights', state: 'ok' as const }] } }
const sourceWith = (rows: TraceRow[], traces: Record<string, unknown> = {}) => ({
  request: (_owner: string, q: { op: string; id?: string }) => {
    if (q.op === 'list') return { ok: true, enabled: true, rows }
    if (q.op === 'trace') {
      const response = traces[q.id!] as { trace?: unknown } | undefined
      if (!response?.trace) return { ok: false }
      return { ok: true, trace: { ...rows.find((r) => r.id === q.id), ...response.trace } }
    }
    return { ok: false }
  },
})

// ---------- project：真实作用域 ----------

test('project 只放行非负安全整数，字段顺序即输出顺序（可复算投影）', () => {
  assert.deepEqual(project({ a: 1, b: 22, c: 333 }, ['a', 'b', 'c']), {
    answer: '1 22 333',
    output: { a: 1, b: 22, c: 333 },
  })
  // 投影由 fields 决定，与数据键序无关；重排 fields 即重排答案
  assert.equal(project({ b: 22, a: 1 }, ['a', 'b'])!.answer, '1 22')
  assert.equal(project({ b: 22, a: 1 }, ['b', 'a'])!.answer, '22 1')
})

test('project 拒绝负值/小数/超大数/缺失/非数字/非对象（真实作用域不收噪声）', () => {
  assert.equal(project({ a: -1, b: 2 }, ['a', 'b']), undefined)
  assert.equal(project({ a: 1.5, b: 2 }, ['a', 'b']), undefined)
  assert.equal(project({ a: 2 ** 53, b: 2 }, ['a', 'b']), undefined) // 非安全整数
  assert.equal(project({ a: 1 }, ['a', 'b']), undefined) // 缺失键
  assert.equal(project({ a: '1', b: 2 }, ['a', 'b']), undefined)
  assert.equal(project(null, ['a']), undefined)
  assert.equal(project(42, ['a']), undefined)
})

// ---------- eligible + check：误匹配 ----------

test('eligible 接受规范指令（current/schedule/带否定从句），check 还原同一计划', () => {
  for (const text of [
    currentPrompt(),
    schedulePrompt(),
    currentPrompt(FIELDS3, '，不要运行 Bash'),
    `顺便${currentPrompt()}`,
  ]) {
    assert.equal(eligible(text), true, `应通过：${text}`)
  }
  const p1 = check(currentPrompt(), { current: true, fields: [...FIELDS3] })
  assert.deepEqual(p1, { current: true, fields: [...FIELDS3] })
  const p2 = check(schedulePrompt(), { source: 'schedule', days: 7, fields: [...FIELDS3] })
  assert.deepEqual(p2, { source: 'schedule', days: 7, fields: [...FIELDS3] })
  assert.deepEqual(
    parse(schedulePrompt(), JSON.stringify({ source: 'schedule', days: 7, fields: [...FIELDS3] })),
    p2,
  )
})

test('eligible 拒绝多步/多回复/缺限定词/超长等误匹配', () => {
  assert.equal(eligible(currentPrompt().replace('只返回', '')), false) // 缺“只返回”
  assert.equal(eligible(currentPrompt().replace('调用一次', '调用一次，再调用一次')), false) // 两次调用
  assert.equal(eligible(currentPrompt().replace('调用一次', '调用两次')), false) // 非“一次”
  assert.equal(eligible(`${currentPrompt()}只返回`), false) // “只返回”出现两次
  assert.equal(eligible(currentPrompt().replace('整数，用空格分隔', '')), false) // 缺格式承诺
  assert.equal(eligible(currentPrompt(FIELDS3, '，然后解释结果')), false) // 追加任务
  assert.equal(eligible(`x`.repeat(600)), false) // 超长
})

test('check 拒绝越界计划：多余键/重复字段/未知指标/天数越界/双源/无源/字段数', () => {
  const text = currentPrompt()
  const base = { current: true, fields: [...FIELDS3] }
  assert.equal(check(text, { ...base, extra: 1 }), null) // 未知键
  assert.equal(check(text, { current: true, fields: ['n', 'n', 'p50'] }), null) // 重复字段
  assert.equal(check(text, { current: true, fields: ['n', 'bogus'] }), null) // 未知指标
  assert.equal(check(schedulePrompt(), { source: 'schedule', days: 14, fields: [...FIELDS3] }), null) // 天数越界
  assert.equal(check(text, { current: true, source: 'schedule', fields: [...FIELDS3] }), null) // 双源
  assert.equal(check(text, { fields: [...FIELDS3] }), null) // 无源
  assert.equal(check(text, { current: false, fields: [...FIELDS3] }), null) // current 非 true
  assert.equal(check(text, { current: true, fields: ['n'] }), null) // 字段过少
  assert.equal(check(text, { current: true, fields: ['n', 'p50', 'p95', 'ended', 'failed', 'judged'] }), null) // 字段过多
  assert.equal(check(text, null), null)
  assert.equal(check(text, [base]), null)
  assert.equal(parse(text, '{broken json'), null)
  assert.equal(parse(text, null), null)
})

test('check 拒绝文本与计划不一致：乱序字段/夹杂外来词/多步措辞/缺一次', () => {
  const reordered = '请调用一次 cassia_insights op=summary current=true p50 n p95 只返回整数，用空格分隔'
  assert.equal(check(reordered, { current: true, fields: [...FIELDS3] }), null) // 文本字段序与计划不符
  const stray = '请调用一次 cassia_insights op=summary fields current=true n p50 p95 只返回整数，用空格分隔'
  assert.equal(check(stray, { current: true, fields: [...FIELDS3] }), null) // 外来拉丁词入 terms
  const twoStep = currentPrompt(FIELDS3, '，然后顺带查一次别的')
  assert.equal(check(twoStep, { current: true, fields: [...FIELDS3] }), null) // 多步措辞
  const noOnce = '请调用 cassia_insights op=summary current=true n p50 p95 只返回整数，用空格分隔'
  assert.equal(check(noOnce, { current: true, fields: [...FIELDS3] }), null) // 缺“一次”
})

// ---------- discover：可复算性 / 质量门 / 重复样本 / 跨版本切分 / 金额缺失 ----------

function discoverFixture() {
  seq = 0
  const good: TraceRow[] = []
  const bySession: Record<string, Ev[]> = {}
  const traces: Record<string, unknown> = {}
  const add = (
    row: TraceRow,
    text: string,
    args: Record<string, unknown>,
    output?: Record<string, number>,
    answer?: string,
  ) => {
    good.push(row)
    bySession[row.session] = insightEvents(row, text, args, output, answer)
    traces[row.id] = okTrace
  }
  // 三个可匹配样本：不同 session/版本/措辞，其中两个文本完全相同（重复样本）
  const a = makeRow({ version: 'v1' })
  const b = makeRow({ version: 'v2' })
  const c = makeRow({ version: 'v1' })
  const dupText = currentPrompt(['n', 'p50'])
  add(a, dupText, { current: true }, { n: 4, p50: 120 }, '4 120')
  add(b, dupText, { current: true }, { n: 7, p50: 99 }, '7 99') // 同文本不同快照：样本去重，各自可复算
  add(
    c,
    currentPrompt(['errors', 'tokens', 'ended']),
    { current: true },
    { errors: 0, tokens: 9, ended: 7 },
    '0 9 7',
  )
  // 干扰行：带错、带 steer、两次工具、审批驻留、无 ok 步骤、无事件 —— 均不得计入
  const bad = [
    makeRow({ errors: 1 }),
    makeRow({ steers: 1 }),
    makeRow({ tools: 2 }),
    makeRow({ times: { ...makeRow().times, approval: 5 } }),
  ]
  for (const r of bad) {
    bySession[r.session] = insightEvents(r, currentPrompt(), { current: true })
    traces[r.id] = okTrace
  }
  const noOk = makeRow()
  bySession[noOk.session] = insightEvents(noOk, currentPrompt(), { current: true })
  traces[noOk.id] = { ok: true, trace: { steps: [{ name: 'cassia_insights', state: 'error' }] } }
  const noEvent = makeRow()
  traces[noEvent.id] = okTrace
  return { rows: [...good, ...bad, noOk, noEvent], bySession, traces, good }
}

test('discover 质量门：只收 ended/side/单工具/无错无steer/带ok步骤/可replay的行', async () => {
  const f = discoverFixture()
  const out = await discover(
    sourceWith(f.rows, f.traces) as never,
    storeWith(f.bySession) as never,
    new AbortController().signal,
  )
  assert.equal(out.history.matched, 3)
  assert.equal(out.history.correct, 3)
  assert.equal(out.train.length + out.test.length, 2) // 重复文本只留一条样本
})

test('discover 可复算性：两次运行 key/history/切分完全一致，key=sha256(命中行id按序拼接)', async () => {
  const run = async () => {
    const f = discoverFixture()
    return discover(
      sourceWith(f.rows, f.traces) as never,
      storeWith(f.bySession) as never,
      new AbortController().signal,
    )
  }
  const r1 = await run()
  const r2 = await run()
  assert.equal(r1.key, r2.key)
  // 独立复算 key：命中的恰好是 3 个 good 行的 id，按列表顺序
  const f = discoverFixture()
  const expected = createHash('sha256')
    .update(f.good.map((r) => r.id).join(','))
    .digest('hex')
  assert.equal(r1.key, expected)
  assert.deepEqual(r1.history, r2.history)
  assert.deepEqual(r1.train.map((e) => e.text).sort(), r2.train.map((e) => e.text).sort())
})

test('discover 重复样本与跨版本切分：同一文本不跨 train/test；双作用域时整域让位', async () => {
  const f = discoverFixture()
  const out = await discover(
    sourceWith(f.rows, f.traces) as never,
    storeWith(f.bySession) as never,
    new AbortController().signal,
  )
  const trainTexts = new Set(out.train.map((e) => e.text))
  const testTexts = new Set(out.test.map((e) => e.text))
  for (const t of trainTexts) assert.equal(testTexts.has(t), false, `重复文本跨切分：${t}`)

  // 双作用域（current + schedule）：train 全为 current，test 全为 schedule，文本不相交
  const rows: TraceRow[] = []
  const bySession: Record<string, Ev[]> = {}
  const traces: Record<string, unknown> = {}
  for (const scope of ['current', 'schedule'] as const) {
    for (let i = 0; i < 4; i++) {
      const r = makeRow({ version: `v${i}` })
      const text =
        scope === 'current'
          ? currentPrompt(['n', `p${i ? 95 : 50}`])
          : schedulePrompt([`p${i ? 95 : 50}`, 'n'])
      rows.push(r)
      bySession[r.session] = insightEvents(
        r,
        text,
        scope === 'current' ? { current: true } : { source: 'schedule', days: 7 },
      )
      traces[r.id] = okTrace
    }
  }
  const mixed = await discover(
    sourceWith(rows, traces) as never,
    storeWith(bySession) as never,
    new AbortController().signal,
  )
  assert.equal(mixed.train.length, 2)
  assert.equal(mixed.test.length, 2)
  assert.ok(mixed.train.every((e) => e.expected?.current))
  assert.ok(mixed.test.every((e) => e.expected && !e.expected.current))
  for (const t of mixed.train.map((e) => e.text))
    assert.equal(
      mixed.test.some((e) => e.text === t),
      false,
    )
})

test('discover 金额缺失：全部有价则求和，任一缺失则不给总额（防半真实汇总）', async () => {
  const priced = (usd: number) => ({ usage: { input: 1, output: 1, read: 0, write: 0, usd } })
  const mk = (over: Partial<TraceRow>) => {
    const r = makeRow(over)
    return { r, ev: insightEvents(r, currentPrompt(), { current: true }) }
  }
  const a = mk(priced(0.25))
  const b = mk(priced(0.5))
  const c = mk({}) // 无 usage
  const run = async (set: (typeof a)[]) => {
    const rows = set.map((x) => x.r)
    const bySession = Object.fromEntries(set.map((x) => [x.r.session, x.ev]))
    const traces = Object.fromEntries(set.map((x) => [x.r.id, okTrace]))
    return discover(
      sourceWith(rows, traces) as never,
      storeWith(bySession) as never,
      new AbortController().signal,
    )
  }
  assert.equal((await run([a, b])).history.usd, 0.75)
  assert.equal((await run([a, c])).history.usd, undefined)
  assert.equal((await run([a, b, c])).history.usd, undefined)
})

// ---------- evidence：一对一配对 / 跨版本配对 / 金额缺失 ----------

type EvSummary = NonNullable<Awaited<ReturnType<typeof evidence>>>

function evidenceFixture() {
  const rows: TraceRow[] = []
  const bySession: Record<string, Ev[]> = {}
  const traces: Record<string, unknown> = {}
  const text = schedulePrompt()
  const mk = (over: Partial<TraceRow>) => {
    const r = makeRow(over)
    rows.push(r)
    bySession[r.session] = insightEvents(r, text, { source: 'schedule', days: 7 })
    traces[r.id] = okTrace
    return r
  }
  // 顺序即 list 顺序；reverse 后从尾部开始迭代，靠后的基线先被收录。
  // 三个 policy（v1 两个 + v9 一个跨版本）只有两个 v1 基线：第三个不得配对。
  mk({ policy: 'p-old' }) // policy-1
  mk({}) // baseline-1
  mk({ policy: 'p-old' }) // policy-2
  mk({}) // baseline-2
  mk({ policy: 'p-new', version: 'v9' }) // policy-3：跨版本 + 基线耗尽
  return { rows, bySession, traces }
}

test('evidence：一个早期基线至多解释一次命中；跨版本不得配对', async () => {
  const { rows, bySession, traces } = evidenceFixture()
  const out = await evidence(sourceWith(rows, traces) as never, storeWith(bySession) as never)
  assert.ok(out)
  assert.equal(out.checked, 3)
  assert.equal(out.pairs, 2) // 三个 policy 只有两个基线，第三个无配对
  assert.equal(out.previousCorrect, 2)
  assert.equal(out.correct, 3)
  assert.equal(out.pairedCorrect, 2)
  assert.equal(out.beforeCalls, 2)
  assert.equal(out.afterCalls, 2)
})

test('evidence：current 计划按同会话配对，schedule 计划跨会话配对', async () => {
  const rows: TraceRow[] = []
  const bySession: Record<string, Ev[]> = {}
  const traces: Record<string, unknown> = {}
  const text = currentPrompt(['n', 'p50'])
  const sched = schedulePrompt()
  const mk = (over: Partial<TraceRow>, t: string, args: Record<string, unknown>) => {
    const r = makeRow(over)
    rows.push(r)
    bySession[r.session] = insightEvents(r, t, args)
    traces[r.id] = okTrace
    return r
  }
  // current：基线在 sess-A，policy 在 sess-B（不同会话）→ 不得配对
  mk({ session: 'sess-A' }, text, { current: true })
  mk({ policy: 'p1', session: 'sess-B' }, text, { current: true })
  // schedule：基线与 policy 不同会话同版本同文本 → 可以配对
  mk({ session: 'sess-C' }, sched, { source: 'schedule', days: 7 })
  mk({ policy: 'p2', session: 'sess-D' }, sched, { source: 'schedule', days: 7 })
  const out = await evidence(sourceWith(rows.reverse(), traces) as never, storeWith(bySession) as never)
  assert.ok(out)
  assert.equal(out.checked, 2)
  assert.equal(out.pairs, 1) // 只有 schedule 跨会话配成
  assert.equal(out.pairedCorrect, 1)
})

test('evidence：用量缺失计 unmetered 且不计 token；双份 usage 才累加 token', async () => {
  const rows: TraceRow[] = []
  const bySession: Record<string, Ev[]> = {}
  const traces: Record<string, unknown> = {}
  const text = schedulePrompt()
  const usageA = { input: 100, output: 50, read: 10, write: 5 } // 165
  const usageB = { input: 40, output: 20, read: 2, write: 1 } // 63
  const mk = (over: Partial<TraceRow>) => {
    const r = makeRow(over)
    rows.push(r)
    bySession[r.session] = insightEvents(r, text, { source: 'schedule', days: 7 })
    traces[r.id] = okTrace
    return r
  }
  mk({ usage: usageA }) // 基线有量
  mk({ policy: 'p1' }) // policy 缺 usage → unmetered，token 不计
  mk({ usage: usageA }) // 基线
  mk({ policy: 'p2', usage: usageB }) // 双方有量 → 累加
  const out = await evidence(sourceWith(rows.reverse(), traces) as never, storeWith(bySession) as never)
  assert.ok(out)
  assert.equal(out.pairs, 2)
  assert.equal(out.unmetered, 1)
  assert.equal(out.beforeTokens, 165) // 只有第二对的基线 token 被计入
  assert.equal(out.afterTokens, 63)
})

test('evidence：最近样本中无 policy 行则不显示配对（不臆造对照）', async () => {
  const r = makeRow()
  const bySession = { [r.session]: insightEvents(r, currentPrompt(), { current: true }) }
  const out = await evidence(sourceWith([r], { [r.id]: okTrace }) as never, storeWith(bySession) as never)
  assert.equal(out?.pairs, 0)
  assert.equal(out?.checked, 0)
})

test('metrics 词表稳定：check 的合法字段恰好来自该词表', () => {
  assert.deepEqual(
    [...metrics].sort(),
    [
      'ended',
      'errors',
      'failed',
      'interrupted',
      'judged',
      'n',
      'passed',
      'p50',
      'p95',
      'tokens',
      'tools',
    ].sort(),
  )
  const p: Plan = { current: true, fields: ['n', 'p50'] }
  assert.equal(check(currentPrompt(['n', 'p50']), p) !== null, true)
})
