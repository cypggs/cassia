import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { Insights } from '../src/insights.js'
import {
  compare,
  evaluate,
  findings,
  partition,
  stats,
  type TraceRow,
  type Step,
} from '../../shared/src/insights.js'

test('Insights charges overlapping tool and approval spans only once', () => {
  const { times, gap } = partition(
    [
      { lane: 'tool', at: 1, end: 8 },
      { lane: 'tool', at: 4, end: 10 },
      { lane: 'approval', at: 5, end: 8 },
    ],
    14,
  )
  assert.equal(times.tool, 6)
  assert.equal(times.approval, 3)
  assert.equal(times.other, 5)
  assert.equal(gap, 4)
})

test('Insights preserves scope, detects error retries, redacts data and separates evaluation from completion', () => {
  let now = 0
  const x = new Insights(':memory:', 'mock', 'build', 'dev', false, () => now)
  const rows = () => {
    const r = x.request('a', { op: 'list' })
    assert.ok(r.ok && r.rows)
    return r.rows
  }
  x.begin('a', 's', 'side')
  assert.equal(rows().length, 0)
  x.request('a', { op: 'enable', enabled: true })
  x.begin('a', 's', 'side')
  x.ready('s')
  now = 15100
  for (const actionId of ['one', 'two']) {
    for (const status of ['running', 'running', 'error'] as const) {
      x.observe('s', {
        id: 'e',
        timestamp: now++,
        actionId,
        type: 'toolUsed',
        tool: 'terminal',
        status,
        message: { action: 'bash', param: 'PRIVATE' },
        detail: {
          terminal: {
            action: 'execute',
            shellId: 'main',
            command: 'PRIVATE',
            outputType: 'append',
            output: ['PRIVATE'],
            finished: false,
          },
        },
      })
    }
  }
  for (let n = 0; n < 2; n++)
    x.observe('s', {
      id: 'u',
      timestamp: now,
      type: 'usageReport',
      input: 10,
      output: 5,
      cacheRead: 6,
      cacheWrite: 0,
      costUsd: 0,
    })
  x.finish('s', 'ended')
  const [r] = rows()
  assert.equal(r.tools, 2)
  assert.equal(r.retries, 1)
  assert.equal(r.usage?.usd, undefined)
  assert.equal(stats([r]).tokens, 21)
  assert.equal(stats([r]).judged, 0)
  for (const issue of ['empty', 'stalled', 'retry'] as const) assert.ok(r.issues.includes(issue))
  assert.doesNotMatch(JSON.stringify(x.request('a', { op: 'trace', id: r.id })), /PRIVATE/)
  assert.equal(x.request('b', { op: 'trace', id: r.id }).ok, false)
  assert.equal(x.request('b', { op: 'grade', id: r.id, verdict: 'pass' }).ok, false)
  assert.equal(x.query('a', 's', { op: 'clear' })?.ok, false)
  x.request('a', { op: 'grade', id: r.id, verdict: 'fail' })
  x.request('a', { op: 'grade', id: r.id, cohort: 'B' })
  assert.equal(compare(rows()).B.judged, 1)
  assert.equal(compare(rows()).B.passed, 0)
  x.forget('a', 's')
  assert.equal(rows().length, 0)
  x.dispose()
})
test('only completed turns enter aggregates, disabling interrupts collection, clearing is owner-scoped', () => {
  let now = 10
  const x = new Insights(':memory:', 'mock', 'r1', 'dev', true, () => now)
  x.begin('a', 'side1', 'side')
  x.begin('b', 'bg-sched-1', 'schedule')
  const active = x.request('a', { op: 'list' })
  assert.ok(active.ok && active.rows)
  assert.equal(stats(active.rows).live, 1)
  assert.equal(stats(active.rows).n, 0)
  assert.equal(x.request('a', { op: 'grade', id: active.rows[0].id, verdict: 'pass' }).ok, false)
  now += 12000
  x.request('a', { op: 'enable', enabled: false })
  assert.equal(x.measuring('side1'), false)
  assert.equal(x.measuring('bg-sched-1'), true)
  x.finish('side1', 'ended')
  const stopped = x.request('a', { op: 'trace', id: active.rows[0].id })
  assert.ok(stopped.ok && stopped.trace)
  assert.equal(stopped.trace.state, 'interrupted')
  assert.equal(x.query('a', 'side1', { op: 'summary' })?.ok, false)
  x.request('a', { op: 'clear' })
  const mine = x.request('a', { op: 'list' })
  assert.ok(mine.ok && mine.rows?.length === 0)
  x.finish('bg-sched-1', 'ended')
  const peer = x.request('b', { op: 'list' })
  assert.ok(peer.ok && peer.rows?.length === 1)
  assert.ok(!peer.rows[0].issues.includes('empty'))
  x.dispose()
})

test('disk storage distinguishes crashes, expiration, version cohorts and active opt-in', async () => {
  const { mkdtempSync, rmSync, statSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const dir = mkdtempSync(tmpdir() + '/cassia-insights-')
  const path = dir + '/run.db'
  let now = 1000
  const start = (version: string) => new Insights(path, 'mock', version, 'dev', false, () => now)
  try {
    const first = start('r1')
    first.request('a', { op: 'enable', enabled: true })
    first.begin('a', 's', 'main')
    first.dispose()
    assert.equal(statSync(path).mode & 0o777, 0o600)
    const second = start('r2')
    now += 3000
    second.begin('a', 's', 'main')
    second.ready('s')
    now += 500
    second.finish('s', 'ended')
    const all = second.request('a', { op: 'list' })
    assert.ok(all.ok && all.enabled && all.rows)
    assert.deepEqual(
      all.rows.map((r) => r.state),
      ['ended', 'interrupted'],
    )
    const summary = stats(all.rows)
    assert.equal(summary.interrupted, 1)
    assert.equal(summary.failed, 0)
    assert.deepEqual(all.rows[1].issues, ['interrupted'])
    assert.equal(compare(all.rows).releases.length, 2)
    now += 31 * 86400000
    const old = second.request('a', { op: 'list' })
    assert.ok(old.ok && old.rows?.length === 0)
    assert.equal(second.request('a', { op: 'trace', id: all.rows[0].id }).ok, false)
    second.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a long-running tool remains visible while the request is still in flight', () => {
  let now = 10
  const x = new Insights(':memory:', 'mock', 'build', 'dev', true, () => now)
  x.begin('a', 's', 'side')
  x.ready('s')
  x.observe('s', {
    type: 'toolUsed',
    id: 'e',
    actionId: 't',
    timestamp: now,
    status: 'running',
    tool: 'terminal',
    message: { action: 'run' },
  })
  now += 30000
  const live = x.request('a', { op: 'list' })
  assert.ok(live.ok && live.rows?.[0].issues.includes('slowTool'))
  x.dispose()
})
test('idle refresh is lightweight but never hides a new, live, regraded or expired trace', () => {
  let now = 0
  const x = new Insights(':memory:', 'mock', 'build', 'dev', true, () => now)
  const list = (known?: string, days = 1, owner = 'a') => {
    const res = x.request(owner, { op: 'list', known, days })
    assert.ok(res.ok)
    return res
  }
  const key = list().revision
  assert.ok(key)
  assert.equal(list(key).rows, undefined)
  assert.deepEqual(list(key, 1, 'b').rows, [])
  assert.deepEqual(list(key, 7).rows, [])
  x.begin('a', 's', 'main')
  const live = list(key)
  assert.equal(live.revision, undefined)
  assert.equal(live.rows?.[0].state, 'live')
  x.finish('s', 'ended')
  const sealed = list()
  assert.equal(list(sealed.revision).rows, undefined)
  x.request('a', { op: 'grade', id: sealed.rows?.[0].id, verdict: 'pass' })
  const graded = list(sealed.revision)
  assert.equal(graded.rows?.[0].verdict, 'pass')
  now += 86400001
  assert.deepEqual(list(graded.revision).rows, [])
  x.dispose()
})

// --- Independent synthetic regression tests for first-text latency stats ---

const DAY = 86400000
let rowSeq = 0
function makeRow(overrides: Partial<TraceRow> = {}): TraceRow {
  return {
    id: 'syn' + String(++rowSeq).padStart(19, '0'),
    session: 'syn-session',
    source: 'main',
    version: 'v1',
    model: 'mock',
    sandbox: 'dev',
    start: 1000,
    ms: 2000,
    state: 'ended',
    verdict: 'unknown',
    cohort: '',
    calls: 0,
    tools: 0,
    errors: 0,
    repeats: 0,
    retries: 0,
    steers: 0,
    handoffs: 0,
    times: { queue: 0, sandbox: 0, model: 0, tool: 0, approval: 0, agent: 0, other: 0 },
    gap: 0,
    issues: [],
    dropped: 0,
    ...overrides,
  }
}
const pickText = (s: unknown) => {
  const r = s as Record<string, unknown>
  return { textN: r.textN, textP50: r.textP50, textP95: r.textP95 }
}
const summarySlice = (res: unknown) => {
  const r = res as Record<string, unknown>
  return { textN: r.textN, textP50: r.textP50, textP95: r.textP95, n: r.n, live: r.live, ended: r.ended }
}
const recentIds = (res: unknown) => ((res as { recent?: { id: string }[] }).recent ?? []).map((r) => r.id)

test('text stats include only ended non-negative finite firstText (incl. 0) and keep firstAction/duration scope', () => {
  assert.deepEqual(pickText(stats([])), { textN: 0, textP50: null, textP95: null })

  const noneValid = stats([
    makeRow({ state: 'ended', firstAction: 40 }),
    makeRow({ state: 'ended', firstText: -1, firstAction: 50 }),
    makeRow({ state: 'ended', firstText: NaN }),
    makeRow({ state: 'ended', firstText: Infinity }),
    makeRow({ state: 'failed', firstText: 200 }),
    makeRow({ state: 'live', firstText: 300 }),
  ])
  assert.deepEqual(pickText(noneValid), { textN: 0, textP50: null, textP95: null })
  assert.equal(noneValid.n, 5)
  assert.equal(noneValid.firstN, 2)

  // Unsorted mix: visible text later than first action, absent, invalid or non-ended.
  const mixed = [
    makeRow({ state: 'ended', firstText: 900, firstAction: 40, ms: 3000 }),
    makeRow({ state: 'live', firstText: 80, firstAction: 45, ms: 100 }),
    makeRow({ state: 'failed', firstText: 50, firstAction: 25, ms: 7000 }),
    makeRow({ state: 'ended', firstText: 0, firstAction: 0, ms: 1000 }),
    makeRow({ state: 'ended', firstText: Infinity, ms: 6000 }),
    makeRow({ state: 'ended', firstText: 120, firstAction: 10, ms: 2000 }),
    makeRow({ state: 'interrupted', firstText: 70, firstAction: 35, ms: 9000 }),
    makeRow({ state: 'ended', firstText: -5, ms: 5000 }),
    makeRow({ state: 'aborted', firstText: 60, ms: 8000 }),
    makeRow({ state: 'ended', firstAction: 30, ms: 4000 }),
    makeRow({ state: 'ended', firstText: -Infinity, ms: 6500 }),
    makeRow({ state: 'ended', firstText: NaN, ms: 5500 }),
  ]
  const s = stats(mixed)
  // Text samples [0, 120, 900]: P50 idx ceil(1.5)-1=1 -> 120, P95 idx ceil(2.85)-1=2 -> 900.
  assert.deepEqual(pickText(s), { textN: 3, textP50: 120, textP95: 900 })
  // Existing fields unchanged: starts from all non-live firstAction [0,10,25,30,35,40].
  assert.deepEqual(
    {
      n: s.n,
      live: s.live,
      ended: s.ended,
      durationN: s.durationN,
      firstN: s.firstN,
      firstP50: s.firstP50,
    },
    { n: 11, live: 1, ended: 8, durationN: 10, firstN: 6, firstP50: 25 },
  )
})

test('text percentiles use nearest-rank at P50/P95 sample boundaries on unsorted input', () => {
  assert.deepEqual(pickText(stats([makeRow({ firstText: 0 })])), {
    textN: 1,
    textP50: 0,
    textP95: 0,
  })
  // n=2: P50 index ceil(1)-1=0 -> 0 (not mean 50); P95 index ceil(1.9)-1=1 -> 100.
  assert.deepEqual(pickText(stats([makeRow({ firstText: 100 }), makeRow({ firstText: 0 })])), {
    textN: 2,
    textP50: 0,
    textP95: 100,
  })
  const vals = (n: number) => Array.from({ length: n }, (_, i) => (i + 1) * 100)
  // Interleave even/odd positions so input order is neither ascending nor descending.
  const shuffled = (a: number[]) => [...a.filter((_, i) => i % 2 === 0), ...a.filter((_, i) => i % 2 === 1)]
  const toRows = (a: number[]) => a.map((v) => makeRow({ firstText: v }))
  // n=19: sorted 100..1900; P50 idx 9 -> 1000, P95 ceil(18.05)-1=18 -> 1900 (max).
  assert.deepEqual(pickText(stats(toRows(shuffled(vals(19))))), {
    textN: 19,
    textP50: 1000,
    textP95: 1900,
  })
  // n=20: exact 0.95*20=19 -> rank 19 (1900), NOT rank 20 max 2000 or interpolation.
  assert.deepEqual(pickText(stats(toRows(shuffled(vals(20)).reverse()))), {
    textN: 20,
    textP50: 1000,
    textP95: 1900,
  })
  // n=21: ceil(10.5)-1=10 -> 1100, ceil(19.95)-1=19 -> 2000.
  assert.deepEqual(pickText(stats(toRows(shuffled(vals(21))))), {
    textN: 21,
    textP50: 1100,
    textP95: 2000,
  })
})

test('compare isolates cohorts A/B and versions while sharing text stats semantics', () => {
  const rows = [
    makeRow({ cohort: 'A', version: 'v1', state: 'ended', firstText: 100, firstAction: 10, verdict: 'pass' }),
    makeRow({ cohort: 'A', version: 'v1', state: 'ended', firstText: 300, firstAction: 20, verdict: 'fail' }),
    makeRow({ cohort: 'A', version: 'v1', state: 'failed', firstText: 50, firstAction: 15 }),
    makeRow({ cohort: 'B', version: 'v1', state: 'ended', firstText: 0, firstAction: 5, verdict: 'pass' }),
    makeRow({ cohort: 'B', version: 'v1', state: 'ended', firstText: 500, firstAction: 50, verdict: 'pass' }),
    makeRow({ cohort: 'A', version: 'v2', state: 'ended', firstText: 700, firstAction: 70 }),
    makeRow({ cohort: 'B', version: 'v2', state: 'ended', firstText: 900, firstAction: 90 }),
    makeRow({ cohort: '', version: 'v1', state: 'ended', firstText: 9999, firstAction: 999 }),
    makeRow({ cohort: '', version: 'v3', state: 'ended', firstText: 8888 }),
    makeRow({ cohort: 'A', version: 'v2', state: 'live', firstText: 1234, firstAction: 123 }),
  ]
  const c = compare(rows)
  // A ended text [100, 300, 700]; failed(50) and live(1234) excluded from text only.
  assert.deepEqual(pickText(c.A), { textN: 3, textP50: 300, textP95: 700 })
  assert.deepEqual({ n: c.A.n, live: c.A.live, firstN: c.A.firstN }, { n: 4, live: 1, firstN: 4 })
  // B includes zero firstText; ungrouped 9999 excluded from both A and B.
  assert.deepEqual(pickText(c.B), { textN: 3, textP50: 500, textP95: 900 })
  assert.deepEqual({ n: c.B.n, passed: c.B.passed }, { n: 3, passed: 2 })

  const rel = Object.fromEntries(c.releases.map((r) => [r.version, r]))
  assert.deepEqual(Object.keys(rel).sort(), ['v1', 'v2', 'v3'])
  // v1 release spans cohorts + ungrouped: [0, 100, 300, 500, 9999] (failed 50 excluded).
  assert.deepEqual(pickText(rel.v1), { textN: 5, textP50: 300, textP95: 9999 })
  assert.equal(rel.v1.n, 6)
  // v2 release excludes live(1234) from text and n, keeps live in live count.
  assert.deepEqual(pickText(rel.v2), { textN: 2, textP50: 700, textP95: 900 })
  assert.deepEqual({ n: rel.v2.n, live: rel.v2.live }, { n: 2, live: 1 })
  assert.deepEqual(pickText(rel.v3), { textN: 1, textP50: 8888, textP95: 8888 })

  const empty = compare([])
  assert.deepEqual(pickText(empty.A), { textN: 0, textP50: null, textP95: null })
  assert.deepEqual(pickText(empty.B), { textN: 0, textP50: null, textP95: null })
  assert.deepEqual(empty.releases, [])
})

function runTurn(
  x: Insights,
  clock: { now: number },
  owner: string,
  sid: string,
  opts: {
    source?: TraceRow['source']
    actionAt?: number
    textAt?: number
    state?: Exclude<TraceRow['state'], 'live'>
    endMs?: number
  },
) {
  const start = clock.now
  x.begin(owner, sid, opts.source ?? 'main')
  x.ready(sid)
  const events: [number, 'tool' | 'chat'][] = []
  if (opts.actionAt != null) events.push([opts.actionAt, 'tool'])
  if (opts.textAt != null) events.push([opts.textAt, 'chat'])
  events.sort((a, b) => a[0] - b[0])
  for (const [offset, kind] of events) {
    clock.now = start + offset
    if (kind === 'tool')
      x.observe(sid, {
        id: sid + '-tool-event',
        timestamp: clock.now,
        type: 'toolUsed',
        actionId: sid + '-action',
        tool: 'terminal',
        status: 'running',
        message: { action: 'run' },
      })
    else
      x.observe(sid, {
        id: sid + '-chat-event',
        timestamp: clock.now,
        type: 'chat',
        sender: 'assistant',
        messageType: 'text',
        content: 'ok',
      })
  }
  if (opts.state) {
    clock.now = start + (opts.endMs ?? 1000)
    x.finish(sid, opts.state)
  }
  return start
}

function seedScopeFixture() {
  const dir = mkdtempSync(tmpdir() + '/cassia-insights-text-')
  const path = dir + '/run.db'
  const clock = { now: 100 * DAY }
  const Q = 120 * DAY
  const x1 = new Insights(path, 'mock', 'v1', 'dev', true, () => clock.now)
  const oldStart = runTurn(x1, clock, 'a', 'old-s', {
    source: 'main',
    actionAt: 10,
    textAt: 100,
    state: 'ended',
    endMs: 2000,
  })
  clock.now = 117 * DAY
  const x2 = new Insights(path, 'mock', 'v2', 'dev', true, () => clock.now)
  const sideStart = runTurn(x2, clock, 'a', 'side-s', {
    source: 'side',
    actionAt: 20,
    textAt: 200,
    state: 'ended',
    endMs: 3000,
  })
  clock.now = Q - 7200000 // 2h before Q
  const mainStart = runTurn(x2, clock, 'a', 'cur-s', {
    source: 'main',
    actionAt: 5,
    textAt: 300,
    state: 'ended',
    endMs: 4000,
  })
  clock.now = Q - 3600000 // 1h before Q, zero firstText
  const zeroStart = runTurn(x2, clock, 'a', 'cur-s', {
    source: 'main',
    textAt: 0,
    state: 'ended',
    endMs: 1000,
  })
  clock.now = Q - 1800000 // 30m before Q, aborted with firstText 50
  const abortedStart = runTurn(x2, clock, 'a', 'cur-s', {
    source: 'main',
    textAt: 50,
    state: 'aborted',
    endMs: 500,
  })
  clock.now = Q - 180000 // live turn on cur-s
  runTurn(x2, clock, 'a', 'cur-s', { source: 'main', actionAt: 5, textAt: 80 })
  clock.now = Q - 120000 // newest non-live for owner a: schedule source, firstText 400
  const awayStart = runTurn(x2, clock, 'a', 'away-s', {
    source: 'schedule',
    textAt: 400,
    state: 'ended',
    endMs: 2000,
  })
  clock.now = Q - 60000 // different owner
  runTurn(x2, clock, 'b', 'b-sess', { source: 'main', textAt: 8888, state: 'ended', endMs: 9000 })
  clock.now = Q

  const rowAt = (owner: string, session: string, start: number) => {
    const res = x2.request(owner, { op: 'list', session })
    assert.ok(res.ok && res.rows)
    const found = res.rows.find((r) => r.start === start)
    assert.ok(found)
    return found
  }
  const ids = {
    main: rowAt('a', 'cur-s', mainStart).id,
    zero: rowAt('a', 'cur-s', zeroStart).id,
    aborted: rowAt('a', 'cur-s', abortedStart).id,
    away: rowAt('a', 'away-s', awayStart).id,
  }
  assert.equal(rowAt('a', 'cur-s', mainStart).firstText, 300)
  assert.equal(rowAt('a', 'cur-s', zeroStart).firstText, 0)
  assert.equal(oldStart, 100 * DAY)
  assert.equal(sideStart, 117 * DAY)
  assert.ok(x2.request('a', { op: 'grade', id: ids.main, verdict: 'fail' }).ok)
  assert.ok(x2.request('a', { op: 'grade', id: ids.main, cohort: 'A' }).ok)
  assert.ok(x2.request('a', { op: 'grade', id: ids.zero, cohort: 'B' }).ok)

  return {
    x2,
    ids,
    cleanup() {
      x1.dispose()
      x2.dispose()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('read-only summary reuses text stats within owner, window, session, version, source and issue scope', () => {
  const f = seedScopeFixture()
  try {
    const { x2, ids } = f
    const summary = (p: Record<string, unknown>, owner = 'a', sid = 'cur-s') =>
      x2.query(owner, sid, { op: 'summary', ...p })

    // days=1 across all sessions of owner a: excludes old(20d), side(3d) and live.
    const d1 = summary({ days: 1 })
    assert.deepEqual(summarySlice(d1), { textN: 3, textP50: 300, textP95: 400, n: 4, live: 0, ended: 3 })
    assert.deepEqual(recentIds(d1), [ids.away, ids.aborted, ids.zero, ids.main])

    // current=true limits to cur-s; cur-aborted(50) is non-live but not ended so not in text.
    const cur1 = summary({ days: 1, current: true })
    assert.deepEqual(summarySlice(cur1), { textN: 2, textP50: 0, textP95: 300, n: 3, live: 0, ended: 2 })
    assert.deepEqual(recentIds(cur1), [ids.aborted, ids.zero, ids.main])

    // issue only filters recent, never the aggregate stats.
    const issueOnly = summary({ days: 1, current: true, issue: 'rejected' })
    assert.deepEqual(summarySlice(issueOnly), {
      textN: 2,
      textP50: 0,
      textP95: 300,
      n: 3,
      live: 0,
      ended: 2,
    })
    assert.deepEqual(recentIds(issueOnly), [ids.main])

    // Window expansion: days=7 adds side(200); default days=30 adds old(100).
    assert.deepEqual(summarySlice(summary({ days: 7 })), {
      textN: 4,
      textP50: 200,
      textP95: 400,
      n: 5,
      live: 0,
      ended: 4,
    })
    assert.deepEqual(summarySlice(summary({})), {
      textN: 5,
      textP50: 200,
      textP95: 400,
      n: 6,
      live: 0,
      ended: 5,
    })

    // source / version filters (v1 rows come from the other Insights instance).
    assert.deepEqual(summarySlice(summary({ source: 'side' })), {
      textN: 1,
      textP50: 200,
      textP95: 200,
      n: 1,
      live: 0,
      ended: 1,
    })
    assert.deepEqual(summarySlice(summary({ version: 'v1' })), {
      textN: 1,
      textP50: 100,
      textP95: 100,
      n: 1,
      live: 0,
      ended: 1,
    })

    // Filtered to empty keeps null quantiles (not undefined or 0).
    const emptyScope = summary({ current: true, source: 'schedule' })
    assert.deepEqual(summarySlice(emptyScope), {
      textN: 0,
      textP50: null,
      textP95: null,
      n: 0,
      live: 0,
      ended: 0,
    })
    assert.deepEqual(recentIds(emptyScope), [])

    // Owner isolation in both directions.
    assert.deepEqual(summarySlice(summary({ days: 1 }, 'b', 'b-sess')), {
      textN: 1,
      textP50: 8888,
      textP95: 8888,
      n: 1,
      live: 0,
      ended: 1,
    })
    assert.deepEqual(summarySlice(summary({ days: 30, current: true }, 'a', 'b-sess')), {
      textN: 0,
      textP50: null,
      textP95: null,
      n: 0,
      live: 0,
      ended: 0,
    })

    // Read-only: summary/compare never mutate rows, prefs or active turns; writes rejected.
    const listSnapshot = () => {
      const r = x2.request('a', { op: 'list' })
      assert.ok(r.ok && r.rows)
      return JSON.stringify(r.rows)
    }
    const listBefore = listSnapshot()
    assert.equal(x2.query('a', 'cur-s', { op: 'clear' }).ok, false)
    assert.equal(x2.query('a', 'cur-s', { op: 'grade', id: ids.main, verdict: 'pass' }).ok, false)
    assert.equal(x2.query('a', 'cur-s', { op: 'enable', enabled: false }).ok, false)
    assert.equal(x2.request('a', { op: 'summary' }).ok, false)
    assert.ok(x2.request('b', { op: 'enable', enabled: false }).ok)
    assert.equal(x2.query('b', 'b-sess', { op: 'summary' }).ok, false)
    assert.equal(x2.measuring('cur-s'), true)
    assert.equal(listSnapshot(), listBefore)
  } finally {
    f.cleanup()
  }
})

test('read-only compare reuses text stats for A, B and releases within query filters', () => {
  const f = seedScopeFixture()
  try {
    const { x2 } = f
    const cmp = (p: Record<string, unknown>) =>
      x2.query('a', 'cur-s', { op: 'compare', ...p }) as Record<string, any>

    const all = cmp({ days: 30 })
    assert.ok(all.ok)
    assert.deepEqual(pickText(all.A), { textN: 1, textP50: 300, textP95: 300 })
    assert.deepEqual(pickText(all.B), { textN: 1, textP50: 0, textP95: 0 })
    const rel = Object.fromEntries(all.releases.map((r: { version: string }) => [r.version, r])) as Record<
      string,
      Record<string, unknown>
    >
    assert.deepEqual(Object.keys(rel).sort(), ['v1', 'v2'])
    assert.deepEqual(pickText(rel.v1), { textN: 1, textP50: 100, textP95: 100 })
    assert.deepEqual(pickText(rel.v2), { textN: 4, textP50: 200, textP95: 400 })
    assert.equal(rel.v2.n, 5)

    // Empty cohorts within a source filter yield null quantiles, release keeps source scope.
    const side = cmp({ source: 'side' })
    assert.deepEqual(pickText(side.A), { textN: 0, textP50: null, textP95: null })
    assert.deepEqual(pickText(side.B), { textN: 0, textP50: null, textP95: null })
    assert.equal(side.releases.length, 1)
    assert.equal(side.releases[0].version, 'v2')
    assert.deepEqual(pickText(side.releases[0]), { textN: 1, textP50: 200, textP95: 200 })

    // compare and summary compute identical stats over the same filtered sample set.
    const curSummary = x2.query('a', 'cur-s', { op: 'summary', days: 7, current: true })
    const curCompare = cmp({ days: 7, current: true })
    assert.deepEqual(pickText(curSummary), { textN: 2, textP50: 0, textP95: 300 })
    assert.equal(curCompare.releases.length, 1)
    assert.deepEqual(pickText(curCompare.releases[0]), pickText(curSummary))
    assert.deepEqual(pickText(curCompare.A), { textN: 1, textP50: 300, textP95: 300 })
    assert.deepEqual(pickText(curCompare.B), { textN: 1, textP50: 0, textP95: 0 })

    assert.equal(x2.request('a', { op: 'compare' }).ok, false)
  } finally {
    f.cleanup()
  }
})

test('later approvals cannot conceal a slow first action, overlapping waits count once', () => {
  const slow = (firstAction: number, waits: [number, number?][], dropped = 0) => {
    const steps: Step[] = waits.map(([at, end]) => ({ lane: 'approval', at, end }))
    const r = makeRow({ firstAction, ms: 1000000, dropped, ...partition(steps, 1000000) })
    return findings(r, steps).includes('slowStart')
  }
  assert.ok(
    slow(49044, [
      [95030, 101665],
      [136176, 193105],
    ]),
  )
  assert.ok(slow(321310, [[837850, 897852]]))
  assert.ok(slow(441522, [[574822, 634824]]))
  assert.ok(
    slow(18000, [
      [0, 6000],
      [5000, 8000],
    ]),
  )
  assert.ok(
    !slow(17999, [
      [0, 6000],
      [5000, 8000],
    ]),
  )
  assert.ok(!slow(30000, [[7000, 32000]]))
  assert.ok(!slow(30000, [[2000]]))
  assert.ok(!slow(30000, [], 1))
  assert.ok(!slow(9999, []))
})

test('evaluation separates channels, partial failures, completion, coverage and human checks', () => {
  const [main, schedule] = evaluate([
    makeRow({ state: 'live' }),
    makeRow({ state: 'interrupted' }),
    makeRow({ state: 'aborted', steers: 1 }),
    makeRow({ verdict: 'fail', checks: { instruction: 'pass', continuity: 'fail' }, handoffs: 2 }),
    makeRow({ source: 'schedule', state: 'failed' }),
    makeRow({ source: 'schedule', state: 'failed', dropped: 1 }),
    makeRow({ source: 'schedule', state: 'failed', calls: 1, issues: ['modelError'] }),
  ])
  assert.deepEqual(
    [main.n, main.durationN, main.interrupted, main.aborted, main.steered, main.handoffs],
    [3, 2, 1, 1, 1, 1],
  )
  assert.deepEqual(
    [main.ended, main.endedRejected.n, main.judged, main.passed, main.unknown],
    [1, 1, 1, 0, 2],
  )
  assert.deepEqual(
    main.checks.map((c) => [c.pass, c.fail.n, c.unknown]),
    [
      [0, 0, 3],
      [1, 0, 2],
      [0, 1, 2],
    ],
  )
  assert.deepEqual(
    [schedule.failed, schedule.partial, schedule.noCalls.n, schedule.modelErrors.n],
    [3, 1, 1, 1],
  )
  assert.equal(schedule.knownUsd, null)
  assert.equal(main.tokens, null)
})

test('criterion feedback is reversible, scoped, human-only and cannot overwrite the verdict', () => {
  const db = new Insights(':memory:', 'mock', 'build', 'dev', true)
  db.begin('a', 'private-session', 'side')
  const view = () => db.request('a', { op: 'list' })
  const current = view()
  assert.ok(current.ok && current.rows?.length)
  const id = current.rows[0].id
  const grade = (data: Record<string, unknown>, owner = 'a') =>
    db.request(owner, { op: 'grade', id, ...data })
  const check = { criterion: 'delivery', verdict: 'fail' }
  assert.ok(!grade(check).ok)
  db.finish('private-session', 'ended')
  assert.ok(!grade(check, 'b').ok)
  assert.ok(!grade({ ...check, criterion: '__proto__' }).ok)
  assert.ok(!grade({ ...check, verdict: 'maybe' }).ok)
  assert.ok(!grade({ ...check, cohort: 'B' }).ok)
  assert.ok(!db.query('a', 'private-session', { op: 'grade', id, ...check }).ok)
  assert.ok(grade({ verdict: 'pass' }).ok && grade({ cohort: 'B' }).ok)
  const result = grade(check)
  assert.ok(result.ok && result.trace)
  assert.equal(result.trace.verdict, 'pass')
  assert.equal(result.trace.cohort, 'B')
  const query = (sid: string) =>
    db.query('a', sid, { op: 'evaluate', current: true }) as { bySource: ReturnType<typeof evaluate> }
  const report = query('private-session')
  assert.ok(!JSON.stringify(report).includes('private-session'))
  assert.equal(report.bySource[0].checks[0].fail.id, id)
  assert.deepEqual(query('other').bySource, [])
  assert.ok(grade({ criterion: 'delivery', verdict: 'unknown' }).ok)
  assert.equal(query('private-session').bySource[0].checks[0].unknown, 1)
  db.request('a', { op: 'enable', enabled: false })
  assert.ok(!db.query('a', 'private-session', { op: 'evaluate' }).ok)
  db.dispose()
})

test('a second reply after a correction is reviewable, never an automatic rejection', () => {
  const db = new Insights(':memory:', 'mock', 'build', 'dev', true)
  db.begin('a', 's', 'side')
  const say = (id: string, steer = false) =>
    db.observe('s', {
      id,
      type: 'chat',
      messageType: 'text',
      timestamp: Date.now(),
      sender: steer ? 'user' : 'assistant',
      content: 'private',
      steer,
    })
  say('a')
  say('b', true)
  say('c')
  say('c')
  say('d', true)
  say('e')
  say('f')
  db.finish('s', 'ended')
  const result = db.request('a', { op: 'list' })
  assert.ok(result.ok && result.rows)
  const [row] = result.rows
  assert.equal(row.repliesAfterSteer, 2)
  assert.equal(row.verdict, 'unknown')
  const [group] = evaluate(result.rows)
  assert.deepEqual(group.multipleReplies, { n: 1, id: row.id })
  assert.ok(!JSON.stringify(result.rows).includes('private'))
  db.dispose()
})

test('record only an explicit guard refusal, never infer one from a duration or persist status text', () => {
  const db = new Insights(':memory:', 'mock', 'build', 'dev', true)
  for (const brief of ['审批扩展未就绪，已拒绝执行', 'another cause PRIVATE']) {
    db.begin('a', 's', 'side')
    db.observe('s', {
      type: 'statusUpdate',
      id: 'f',
      timestamp: Date.now(),
      brief,
      description: 'PRIVATE',
      agentStatus: 'failed',
    })
  }
  const result = db.request('a', { op: 'list' })
  assert.ok(result.ok && result.rows)
  const [report] = evaluate(result.rows)
  assert.equal(report.guardBlocked.n, 1)
  assert.equal(report.noCalls.n, 2)
  assert.ok(!JSON.stringify(result.rows).includes('PRIVATE'))
  db.dispose()
})
