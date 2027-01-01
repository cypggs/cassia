import { createHash } from 'node:crypto'
import { searchEvidence } from './search-eval.js'
import { patterns } from './learning-patterns.js'
import { tokens, type InsightTrace, type TraceRow } from '../../shared/src/insights.js'
import type { LearningState } from '../../shared/src/learning.js'
import type { Insights } from './insights.js'
import type { Store } from './store.js'

export type Plan = { current?: true; source?: 'schedule'; days?: number; fields: string[] }
export type Example = { text: string; expected: Plan | null }
export const metrics = [
  'n',
  'ended',
  'failed',
  'interrupted',
  'judged',
  'passed',
  'tools',
  'errors',
  'tokens',
  'p50',
  'p95',
]
export const owner = 'default'
export const emptyHistory = (): LearningState['history'] => ({
  matched: 0,
  correct: 0,
  ms: 0,
  tokens: 0,
  calls: 0,
})
export function project(data: unknown, fields: string[]) {
  if (!data || typeof data !== 'object') return
  const values = fields.map((key) => (data as Record<string, unknown>)[key])
  if (values.every((v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0))
    return { answer: values.join(' '), output: Object.fromEntries(fields.map((key, i) => [key, values[i]])) }
}

// A capability boundary, also applied to every replay. No arbitrary tool name, free text,
// extra argument, ambiguous scope, reordered output or silent change of time window.
export function check(text: string, proposal: unknown): Plan | null {
  if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) return null
  const p = proposal as Plan
  if (Object.keys(p).some((k) => !['current', 'source', 'days', 'fields'].includes(k))) return null
  if (
    !Array.isArray(p.fields) ||
    p.fields.length < 2 ||
    p.fields.length > 5 ||
    !p.fields.every((key) => metrics.includes(key)) ||
    new Set(p.fields).size !== p.fields.length
  )
    return null
  if (!((p.current === true && !('source' in p)) || (p.source === 'schedule' && !('current' in p))))
    return null
  if ('days' in p && ![1, 7, 30].includes(p.days!)) return null
  const terms: string[] =
    text.replace(/不要运行 Bash/g, '').match(/[a-zA-Z0-9_]+(?:=[a-zA-Z0-9_]+)?|=/g) ?? []
  const required = [
    'cassia_insights',
    'op=summary',
    p.current ? 'current=true' : 'source=schedule',
    ...(p.days ? ['days=' + p.days] : []),
  ]
  if (terms.length !== required.length + p.fields.length || !required.every((t) => terms.includes(t)))
    return null
  if (terms.filter((x) => !required.includes(x)).join(',') !== p.fields.join(',')) return null
  if (
    !text.includes('一次') ||
    !/只(返回|回复)/.test(text) ||
    /(?:两次|第二次|然后|同时|另外|并且|解释|再[查做读发写用]|不要调用|禁止调用)/.test(text)
  )
    return null
  return p
}

// Admit only a single explicit command with a short vocabulary of known clauses.
export function eligible(text: string) {
  if (
    text.length > 512 ||
    !text.includes('cassia_insights') ||
    !text.includes('op=summary') ||
    !/(?:调用|调|使用|用|查)一次/.test(text) ||
    !/只(?:返回|回复)/.test(text) ||
    !/整数|数字|空格分隔/.test(text)
  )
    return false
  if ((text.match(/一次/g) ?? []).length !== 1 || (text.match(/只(?:回复|返回)/g) ?? []).length !== 1)
    return false
  const rest = text
    .replace(
      /(?:不要|不)(?:运行 Bash|从(?:历史对话|上下文)猜测|使用其他工具|调用其他工具|用其他工具|猜测|创建或(?:更改|修改)(?:任何)?(?:定时)?任务)/g,
      '',
    )
    .replace(/^(?:顺便|接着)/, '')
    .replace(
      /现在请|请|麻烦|帮我|立刻|马上|我想|我要|抽空|顺带|记得|务必|最好|只需|优先|照旧|照常|范围|别的不要|看|给出|对|查一次/g,
      '',
    )
    .replace(/(?:只|仅)?(?:调用|使用|用|调)一次|用(?=\s*cassia_insights)/g, '')
    .replace(
      /工具|参数|传|检查|当前|本|会话|中|已经|已|结束|的|订单|任务|直接|读取|返回的|总|调用|通过|定时|执行|数据|统计|按顺序|只回复|只返回|这|[二两三四五]个|指标|整数|数字|数|用空格分隔|空格分隔|和/g,
      '',
    )
    .replace(/[a-zA-Z0-9_=,，、。.（）：\t ]/g, '')
  return !rest
}

export function parse(text: string, raw: string | null) {
  try {
    return raw ? check(text, JSON.parse(raw)) : null
  } catch {
    return null
  }
}

type Source = Pick<Insights, 'request'>
type Events = Pick<Store, 'eventsForInsight'>
async function replay(row: TraceRow, store: Events) {
  const events = await store.eventsForInsight(row.session, [], row.start, row.start + row.ms)
  if (events.length >= 65) return
  const user = events.find((e) => e.id === row.event)
  if (user?.type !== 'chat' || user.sender !== 'user' || user.attachments?.length || !eligible(user.content))
    return
  const calls = events.filter((e) => e.type === 'toolUsed' && e.status === 'success')
  const replies = events.filter((e) => e.type === 'chat' && e.sender === 'assistant' && !e.origin)
  const tool = calls[0],
    reply = replies[0]
  if (
    calls.length !== 1 ||
    tool?.type !== 'toolUsed' ||
    !tool.detail ||
    !('other' in tool.detail) ||
    tool.detail.other.action !== 'cassia_insights' ||
    replies.length !== 1 ||
    reply.type !== 'chat'
  )
    return
  const payload = tool.detail.other.payload as
    | { args?: Record<string, unknown>; output?: unknown }
    | undefined
  if (payload?.args?.op !== 'summary' || typeof payload.output !== 'string') return
  const { op, ...args } = payload.args
  const fields = (user.content.match(/[a-zA-Z0-9_]+/g) ?? []).filter((word) => metrics.includes(word))
  const expected = check(user.content, { ...args, fields })
  if (!expected) return
  // The reference answer comes from the captured tool snapshot, never a model verdict.
  const reference = project(JSON.parse(payload.output), fields)
  if (!reference) return
  return { example: { text: user.content, expected }, correct: reference.answer === reply.content.trim() }
}

export async function discover(source: Source, store: Events, signal: AbortSignal) {
  const view = source.request(owner, { op: 'list', days: 30 })
  if (!view.ok || !view.enabled) throw Error('disabled')
  const history = emptyHistory()
  const examples = new Map<string, Example>()
  const ids: string[] = []
  let priced = 0,
    usd = 0
  const rows = (view.rows ?? []).filter(
    (r) =>
      r.source === 'side' &&
      r.event &&
      r.state === 'ended' &&
      !r.policy &&
      r.calls >= 1 &&
      r.tools === 1 &&
      !r.errors &&
      !r.steers &&
      !r.handoffs &&
      !r.dropped &&
      !r.times.approval,
  )
  for (const r of rows.slice(0, 96)) {
    signal.throwIfAborted()
    const t = source.request(owner, { op: 'trace', id: r.id })
    if (!t.ok || !t.trace?.steps.some((s) => s.name === 'cassia_insights' && s.state === 'ok')) continue
    await new Promise<void>((resolve) => setImmediate(resolve))
    const result = await replay(r, store).catch(() => undefined)
    if (!result) continue
    ids.push(r.id)
    history.matched++
    history.correct += Number(result.correct)
    history.calls += r.calls
    history.ms += r.ms
    history.tokens += tokens(r) ?? 0
    if (r.usage?.usd != null) {
      priced++
      usd += r.usage.usd
    }
    examples.set(result.example.text, result.example)
    if (examples.size >= 36) break
  }
  if (priced && priced === history.matched) history.usd = usd
  const real = Array.from(examples.values())
  // Withhold an entire scope when both occur. A repeated identical prompt never crosses the split.
  let train = real.filter((e) => e.expected?.current)
  if (!train.length || train.length === real.length) train = real.slice(Math.ceil(real.length / 2))
  return {
    history,
    train,
    test: real.filter((e) => !train.includes(e)),
    key: createHash('sha256').update(ids.join(',')).digest('hex'),
  }
}

// Descriptive, paired observations. One earlier baseline can explain at most one hit.
// No prompt, per-user fingerprint, session or trace ID survives the request.
export async function evidence(source: Source, store: Events) {
  const view = source.request(owner, { op: 'list', days: 30 })
  if (!view.ok || !view.enabled) return
  const pool: InsightTrace[] = []
  for (const row of (view.rows ?? [])
    .filter((r) => (r.source === 'main' || r.source === 'side') && r.state !== 'live' && r.tools > 0)
    .slice(0, 96)) {
    if (pool.length % 8 === 0) await new Promise<void>((resolve) => setImmediate(resolve))
    const t = source.request(owner, { op: 'trace', id: row.id })
    if (t.ok && t.trace) pool.push(t.trace)
  }
  const recent = pool.filter(
    (r) =>
      r.source === 'side' &&
      r.state === 'ended' &&
      r.event &&
      r.tools === 1 &&
      !r.errors &&
      !r.steers &&
      !r.handoffs &&
      !r.dropped &&
      !r.times.approval &&
      r.steps.some((s) => s.name === 'cassia_insights' && s.state === 'ok'),
  )
  const before = new Map<string, { row: TraceRow; correct: boolean }[]>()
  const summary = {
    patterns: patterns(pool),
    search: searchEvidence(pool),
    pairs: 0,
    beforeMs: 0,
    afterMs: 0,
    beforeCalls: 0,
    afterCalls: 0,
    beforeTokens: 0,
    afterTokens: 0,
    unmetered: 0,
    checked: 0,
    correct: 0,
    previousCorrect: 0,
    pairedCorrect: 0,
  }
  if (!recent.some((r) => r.policy)) return summary
  for (const row of recent.reverse()) {
    await new Promise<void>((resolve) => setImmediate(resolve))
    const result = await replay(row, store).catch(() => undefined)
    if (!result) continue
    const k = JSON.stringify([
      row.version,
      result.example.expected.current ? row.session : '',
      result.example.text,
    ])
    const control = before.get(k) ?? []
    if (!row.policy) {
      if (row.calls > 0) before.set(k, [...control, { row, correct: result.correct }])
      continue
    }
    summary.checked++
    summary.correct += Number(result.correct)
    const baseline = control.pop()
    if (!baseline) continue
    const a = baseline.row
    summary.previousCorrect += Number(baseline.correct)
    summary.pairs++
    summary.pairedCorrect += Number(result.correct)
    summary.beforeMs += a.ms
    summary.afterMs += row.ms
    summary.beforeCalls += a.calls
    summary.afterCalls += row.calls
    if (a.usage && row.usage) {
      summary.beforeTokens += tokens(a)!
      summary.afterTokens += tokens(row)!
    } else summary.unmetered++
  }
  return summary
}
