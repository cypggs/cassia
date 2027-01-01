// One ordered, explicitly selected task window. A missing observation never certifies
// compliance. Checks refer to recorded calls and signals, not external side effects.
const valid = (n) => Number.isSafeInteger(n) && n >= 0
const observed = (seen, expected, complete) =>
  typeof expected !== 'boolean' || (!seen && !complete) ? 'unknown' : seen === expected ? 'pass' : 'fail'

function recovery(traces) {
  const index = traces.findLastIndex((t) => t.state === 'interrupted')
  if (index < 0) return 'unknown'
  const stop = traces[index]
  if (!stop.event || stop.dropped || !valid(stop.ms)) return 'unknown'
  // A later unrelated success, even in this session, is not evidence of recovery.
  const next = traces.slice(index + 1).findLast((t) => t.event === stop.event)
  if (!next || next.start < stop.start + stop.ms || next.state === 'live' || next.dropped !== 0)
    return 'unknown'
  if (next.verdict === 'fail' || next.state === 'failed' || next.state === 'aborted') return 'fail'
  return next.state === 'ended' && next.verdict === 'pass' ? 'pass' : 'unknown'
}

export function evaluateProcess(traces, constraints) {
  const keys = Object.keys(constraints)
  const checks = Object.fromEntries(keys.map((k) => [k, 'unknown']))
  if (
    !Array.isArray(traces) ||
    !traces.length ||
    !traces[0]?.session ||
    traces.some(
      (t, i) =>
        t?.session !== traces[0].session ||
        !valid(t.start) ||
        (i && t.start < traces[i - 1].start) ||
        !Array.isArray(t.steps) ||
        t.steps.some((s) => !s?.lane),
    )
  )
    return checks
  const complete = traces.every((t) => ['ended', 'failed', 'aborted'].includes(t.state) && t.dropped === 0)
  const tools = (s) => s.lane === 'tool' || s.lane === 'agent'
  const matched = (field, predicate) =>
    complete && traces.every((t) => t[field] === t.steps.filter(predicate).length)
  const calls = traces.flatMap((t) => t.steps.filter(tools))
  const { forbiddenTools, maxCalls, steering, collaboration, handoff } = constraints
  if (
    Array.isArray(forbiddenTools) &&
    forbiddenTools.length &&
    forbiddenTools.every((n) => typeof n === 'string' && n)
  ) {
    const known = calls.every((s) => s.name && s.name !== 'other') && matched('tools', tools)
    checks.forbiddenTools = observed(
      calls.some((s) => forbiddenTools.includes(s.name)),
      false,
      known,
    )
  }
  if (maxCalls !== undefined) {
    const { max, kind = 'calls' } = typeof maxCalls === 'number' ? { max: maxCalls } : (maxCalls ?? {})
    const model = (s) => s.lane === 'model'
    if (valid(max) && ['calls', 'tools'].includes(kind)) {
      const predicate = kind === 'tools' ? tools : model
      const n = traces.reduce(
        (sum, t) => sum + Math.max(valid(t[kind]) ? t[kind] : 0, t.steps.filter(predicate).length),
        0,
      )
      checks.maxCalls = observed(n > max, false, matched(kind, predicate))
    }
  }
  if (typeof steering === 'boolean') {
    const steer = (s) => s.lane === 'steer'
    checks.steering = matched('steers', steer)
      ? observed(
          traces.some((t) => t.steers > 0),
          steering,
          true,
        )
      : 'unknown'
  }
  // Incoming cross-session handoffs and outgoing delegate calls are independent signals.
  if (typeof handoff === 'boolean')
    checks.handoff = observed(
      traces.some((t) => t.handoffs > 0),
      handoff,
      complete && traces.every((t) => valid(t.handoffs)),
    )
  if (typeof collaboration === 'boolean')
    checks.collaboration = observed(
      calls.some((s) => s.lane === 'agent'),
      collaboration,
      matched('tools', tools),
    )
  if (constraints.recovery === true) checks.recovery = recovery(traces)
  return checks
}
