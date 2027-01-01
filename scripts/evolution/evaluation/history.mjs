// Read-only. Run via tsx with a local export OR the test site. Never load event bodies.
// Only aggregate counts and de-identified approval offsets leave the process.
import { readFileSync } from 'node:fs'
import { io } from 'socket.io-client'
import { evaluate, findings, stats } from '../../../shared/src/insights.ts'
import assert from 'node:assert/strict'

async function collect(url) {
  const socket = io(url, { transports: ['websocket'], reconnection: false })
  async function get(params) {
    const r = await socket.timeout(12000).emitWithAck('insights', params)
    assert.ok(r?.ok && r.enabled)
    return r
  }
  try {
    const rows = (await get({ op: 'list', days: 30 })).rows.filter((r) => r.state !== 'live')
    for (const r of rows) {
      if (r.times.approval) r.steps = (await get({ op: 'trace', id: r.id })).trace.steps
    }
    return rows
  } finally {
    socket.disconnect()
  }
}

const input = process.argv[2]
const rows =
  input === 'https://cassiatest.cypggs.com'
    ? await collect(input)
    : JSON.parse(readFileSync(input, 'utf8')).filter((r) => r.state !== 'live')
const bySource = evaluate(rows)
const { n, ended, failed, interrupted, judged, passed, priced, metered, knownUsd } = stats(rows)
const approval = []
let old = 0,
  next = 0,
  recorded = 0
for (const r of rows) {
  assert.equal(
    Object.values(r.times).reduce((a, b) => a + b, 0),
    r.ms,
  )
  const baseline = (r.firstAction ?? r.ms) >= 10000 && !r.times.approval
  const steps = r.steps ?? []
  const waits = steps.filter((s) => s.lane === 'approval')
  assert.ok(!r.times.approval || waits.length)
  const candidate = findings(r, steps).includes('slowStart')
  if (waits.length)
    approval.push({
      stop: r.firstAction ?? r.ms,
      waits: waits.map((s) => [s.at, s.end ?? r.ms]),
      baseline,
      candidate,
    })
  old += Number(baseline)
  next += Number(candidate)
  recorded += Number(r.issues.includes('slowStart'))
}
// Calibration compares proxies to explicit labels. Never use 'rejected' as an input feature.
const table = (predicate) =>
  ['pass', 'fail', 'unknown'].map((verdict) => {
    const scoped = rows.filter((r) => r.verdict === verdict)
    return { verdict, yes: scoped.filter(predicate).length, total: scoped.length }
  })
const report = {
  rubric: 1,
  n,
  ended,
  failed,
  interrupted,
  judged,
  passed,
  priced,
  metered,
  knownUsd: priced ? knownUsd : null,
  bySource,
  slowStart: { old, next, recorded, approval },
  calibration: { ended: table((r) => r.state === 'ended'), toolErrors: table((r) => r.errors > 0) },
}
console.log(JSON.stringify(report, (key, value) => (key === 'id' ? undefined : value), 2))
