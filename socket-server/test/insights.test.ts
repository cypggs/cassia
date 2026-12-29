import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Insights } from '../src/insights.js'
import { compare, partition, stats } from '../../shared/src/insights.js'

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
