/** Cassia Insights wire format. All offsets are controller milliseconds since admission.
 * No free-form prompts, tool arguments, messages, URLs, errors or reasoning content. */
export type Lane = 'queue' | 'sandbox' | 'model' | 'tool' | 'agent' | 'approval'
export type Step = {
  lane: Lane | 'steer' | 'reply' | 'context'
  at: number
  end?: number
  state?: 'ok' | 'error' | 'cut'
  name?: string
  firstByte?: number
  messages?: number
  code?: number
  repeatOf?: number
  runtimeMs?: number
  search?: { count:number; provider:'keenable'|'exa'; fallback:boolean; quota:boolean; timeout:boolean }
  page?: { chars:number; truncated:boolean; quotes?:{checked:number; matched:number} }
  usage?: TraceRow['usage']
  reasoningMs?: number
}
export type Issue =
  | 'interrupted'
  | 'failed'
  | 'empty'
  | 'repeat'
  | 'retry'
  | 'stalled'
  | 'slowTool'
  | 'slowStart'
  | 'toolError'
  | 'rejected'
  | 'contextLimit'
  | 'modelError'
export type Verdict = 'pass' | 'fail' | 'unknown'
export const criteria = ['delivery', 'instruction', 'continuity'] as const
export type Criterion = (typeof criteria)[number]
export type Cohort = 'A' | 'B' | ''
export type TraceRow = {
  id: string
  session: string
  event?: string
  source: 'main' | 'side' | 'schedule' | 'space'
  version: string
  policy?: string
  model: string
  sandbox: string
  start: number
  ms: number
  state: 'live' | 'ended' | 'failed' | 'aborted' | 'interrupted'
  checks?: Partial<Record<Criterion, Exclude<Verdict, 'unknown'>>>
  verdict: Verdict
  cohort: Cohort
  firstText?: number
  firstAction?: number
  calls: number
  tools: number
  errors: number
  repeats: number
  retries: number
  steers: number
  repliesAfterSteer?: number
  guardBlocked?: true
  handoffs: number
  usage?: { input: number; output: number; read: number; write: number; usd?: number }
  context?: { tokens: number; layers: number; truncated: number; cached: boolean; ms: number }
  times: Record<Lane | 'other', number>
  gap: number
  issues: Issue[]
  dropped: number
}
export type InsightTrace = TraceRow & { steps: Step[] }
// Browser-only projection of authorized, already visible events. Never part of trace/list or Pi RPC.
export type StepDetail = { input?: string; output?: string; note?: string; truncated?: boolean }
export type InsightQuery =
  | { op: 'detail'; id: string; index: number }
  | { op: 'list'; days?: number; session?: string; known?: string }
  | { op: 'trace'; id: string }
  | { op: 'enable'; enabled: boolean }
  | { op: 'clear' }
  | { op: 'grade'; id: string; criterion?: Criterion; verdict?: Verdict; cohort?: Cohort }
export type InsightResponse =
  | { ok: false }
  | {
      ok: true
      enabled: boolean
      revision?: string
      rows?: TraceRow[]
      trace?: InsightTrace
      detail?: StepDetail
    }

export const lanes: Lane[] = ['approval', 'agent', 'tool', 'model', 'sandbox', 'queue']
export const lanesWithOther: (Lane | 'other')[] = [...lanes, 'other']

// Sweep overlapping spans once. Approval time is charged to waiting even when
// the tool remains open. Unknown intervals are never attributed to inference.
export function partition(steps: Step[], ms: number) {
  const times = { queue: 0, sandbox: 0, model: 0, tool: 0, approval: 0, agent: 0, other: 0 }
  const edges: [number, Lane, number][] = []
  for (const s of steps) {
    const k = s.lane as Lane
    if (!lanes.includes(k)) continue
    edges.push([s.at, k, 1], [s.end ?? ms, k, -1])
  }
  edges.sort((a, b) => a[0] - b[0])
  const open = new Map<Lane, number>()
  let prev = 0,
    gap = 0
  function tick(at: number) {
    const active = lanes.find((k) => (open.get(k) ?? 0) > 0)
    times[active ?? 'other'] += at - prev
    if (!active) gap = Math.max(gap, at - prev)
    prev = at
  }
  for (const [at, lane, n] of edges) {
    tick(at)
    open.set(lane, (open.get(lane) ?? 0) + n)
  }
  tick(ms)
  return { times, gap }
}

export function findings(r: TraceRow, steps: Step[]) {
  const issues: Issue[] = []
  if (r.state === 'failed' || r.state === 'interrupted') issues.push(r.state)
  if (r.verdict === 'fail') issues.push('rejected')
  if (r.state === 'ended' && r.firstText == null && (r.source === 'side' || r.source === 'main'))
    issues.push('empty')
  if (r.retries) issues.push('retry')
  if (r.repeats > r.retries) issues.push('repeat')
  if (r.errors) issues.push('toolError')
  if (steps.some((s) => s.lane === 'model' && s.state === 'error')) issues.push('modelError')
  if (steps.some((s) => s.lane === 'tool' && (s.end ?? r.ms) - s.at >= 30000) && r.times.tool >= 30000)
    issues.push('slowTool')
  if (!r.dropped && r.gap >= 15000) issues.push('stalled')
  const stop = r.firstAction ?? r.ms
  if (!r.dropped && stop >= 10000) {
    // Only the union of user waits *before* the first action can explain a slow start.
    const waits = r.times.approval
      ? steps
          .filter((s) => s.lane === 'approval' && s.at < stop)
          .map((s) => ({ ...s, end: Math.min(stop, s.end ?? stop) }))
      : []
    if (stop - (waits.length ? partition(waits, stop).times.approval : 0) >= 10000) issues.push('slowStart')
  }
  if (r.context?.truncated) issues.push('contextLimit')
  return issues
}

export function tokens(r: TraceRow) {
  const u = r.usage
  return u ? u.input + u.output + u.read + u.write : undefined
}

export function stats(rows: TraceRow[]) {
  const done = rows.filter((r) => r.state !== 'live')
  const durations = done
    .filter((r) => r.state !== 'interrupted')
    .map((r) => r.ms)
    .sort((a, b) => a - b)
  const starts = done.flatMap((r) => r.firstAction ?? []).sort((a, b) => a - b)
  const texts = done
    .flatMap((r) =>
      r.state === 'ended' &&
      typeof r.firstText === 'number' &&
      Number.isFinite(r.firstText) &&
      r.firstText >= 0
        ? [r.firstText === 0 ? 0 : r.firstText]
        : [],
    )
    .sort((a, b) => a - b)
  const quantile = (a: number[], q: number) => a[Math.ceil(a.length * q) - 1] ?? null
  const judged = done.filter((r) => r.verdict !== 'unknown')
  const totals = Object.fromEntries(
    lanesWithOther.map((k) => [k, done.reduce((n, r) => n + r.times[k], 0)]),
  ) as TraceRow['times']
  const findings: Partial<Record<Issue, number>> = {}
  for (const r of rows) for (const i of r.issues) findings[i] = (findings[i] ?? 0) + 1
  return {
    n: done.length,
    live: rows.length - done.length,
    ended: done.filter((r) => r.state === 'ended').length,
    failed: done.filter((r) => r.state === 'failed').length,
    interrupted: done.filter((r) => r.state === 'interrupted').length,
    judged: judged.length,
    passed: judged.filter((r) => r.verdict === 'pass').length,
    durationN: durations.length,
    p50: quantile(durations, 0.5),
    p95: quantile(durations, 0.95),
    firstP50: quantile(starts, 0.5),
    firstN: starts.length,
    textP50: quantile(texts, 0.5),
    textP95: quantile(texts, 0.95),
    textN: texts.length,
    tokens: done.reduce((n, r) => n + (tokens(r) ?? 0), 0),
    metered: done.filter((r) => r.usage).length,
    knownUsd: done.reduce((n, r) => n + (r.usage?.usd ?? 0), 0),
    priced: done.filter((r) => r.usage?.usd != null).length,
    tools: done.reduce((n, r) => n + r.tools, 0),
    errors: done.reduce((n, r) => n + r.errors, 0),
    totals,
    findings,
  }
}

// Group explicitly graded control/treatment samples separately from observational releases.
export function compare(rows: TraceRow[]) {
  return {
    A: stats(rows.filter((r) => r.cohort === 'A')),
    B: stats(rows.filter((r) => r.cohort === 'B')),
    releases: Array.from(new Set(rows.map((r) => r.version)))
      .slice(0, 12)
      .map((version) => ({ version, ...stats(rows.filter((r) => r.version === version)) })),
  }
}

// Descriptive counts per turn. Keep partial human checks independent of the overall verdict.
// Expose bounded replay pointers, never chat/session content or a model-generated score.
export function evaluate(rows: TraceRow[]) {
  return (['main', 'side', 'space', 'schedule'] as const).flatMap((source) => {
    const group = rows.filter((r) => r.source === source && r.state !== 'live')
    if (!group.length) return []
    const s = stats(group)
    const sample = (matches: TraceRow[]) => ({ n: matches.length, id: matches[0]?.id })
    const failed = group.filter((r) => r.state === 'failed')
    const checks = criteria.map((criterion) => {
      const pass = group.filter((r) => r.checks?.[criterion] === 'pass').length
      const fail = sample(group.filter((r) => r.checks?.[criterion] === 'fail'))
      return { criterion, pass, fail, unknown: s.n - pass - fail.n }
    })
    return [
      {
        source,
        n: s.n,
        ended: s.ended,
        failed: s.failed,
        interrupted: s.interrupted,
        aborted: group.filter((r) => r.state === 'aborted').length,
        judged: s.judged,
        passed: s.passed,
        unknown: s.n - s.judged,
        checks,
        endedRejected: sample(group.filter((r) => r.state === 'ended' && r.verdict === 'fail')),
        guardBlocked: sample(failed.filter((r) => r.guardBlocked)),
        noCalls: sample(failed.filter((r) => !r.dropped && !r.calls && !r.tools && !r.policy)),
        modelErrors: sample(failed.filter((r) => r.issues.includes('modelError'))),
        steered: group.filter((r) => r.steers > 0).length,
        steerMeasured: group.filter((r) => r.repliesAfterSteer != null).length,
        multipleReplies: sample(group.filter((r) => (r.repliesAfterSteer ?? 0) > 1)),
        handoffs: group.filter((r) => r.handoffs > 0).length,
        partial: group.filter((r) => r.dropped > 0).length,
        p50: s.p50,
        p95: s.p95,
        durationN: s.durationN,
        totals: s.totals,
        tokens: s.metered ? s.tokens : null,
        metered: s.metered,
        knownUsd: s.priced ? s.knownUsd : null,
        priced: s.priced,
      },
    ]
  })
}
