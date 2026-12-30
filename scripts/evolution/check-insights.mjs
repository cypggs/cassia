// Read-only smoke test, without fetching transcripts or printing session / trace IDs.
import { io } from 'socket.io-client'
import assert from 'node:assert/strict'

const url = new URL(process.argv[2])
assert.ok(url.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(url.hostname))
const s = io(url.origin, { transports: ['websocket'], reconnection: false, timeout: 6000 })
async function query(payload) {
  const r = await s.timeout(8000).emitWithAck('insights', payload)
  assert.equal(r?.ok, true)
  return r
}
try {
  const initial = await query({ op: 'list' })
  const sample = initial.rows.filter((r) => r.state !== 'live' && r.state !== 'interrupted').slice(0, 10)
  // Never silently pass a batch containing only failed sandbox attachments.
  const failedBeforeModel = sample.filter((r) => r.state === 'failed' && !r.calls).length
  assert.ok(sample.length, 'No settled sample in the last 30 days')
  let calls = 0,
    matched = 0,
    partial = 0
  for (const row of sample) {
    const { trace } = await query({ op: 'trace', id: row.id })
    assert.equal(trace.state, row.state)
    assert.equal(trace.ms, row.ms)
    assert.equal(
      Object.values(trace.times).reduce((a, b) => a + b, 0),
      trace.ms,
    )
    assert.ok(
      trace.steps.every(
        (s) => s.at >= 0 && s.at <= trace.ms && (s.end == null || (s.end >= s.at && s.end <= trace.ms)),
      ),
    )
    if (trace.dropped) {
      partial++
      continue
    }
    const models = trace.steps.filter((s) => s.lane === 'model')
    assert.equal(models.length, row.calls)
    assert.equal(trace.steps.filter((s) => s.lane === 'tool' || s.lane === 'agent').length, row.tools)
    if (row.policy) {
      assert.match(row.policy, /^[a-f0-9]{64}$/)
      assert.equal(models.length, 0)
      assert.equal(row.tools, 1)
      assert.deepEqual(row.usage, { input: 0, output: 0, read: 0, write: 0, usd: 0 })
      matched++
      continue
    }
    calls += models.length
    if (!row.usage || !models.length || !models.every((s) => s.usage)) {
      partial++
      continue
    }
    for (const k of ['input', 'output', 'read', 'write']) {
      assert.equal(
        models.reduce((n, s) => n + s.usage[k], 0),
        row.usage[k],
        k + ' token count differs',
      )
    }
    matched++
  }
  console.log({
    enabled: initial.enabled,
    failedBeforeModel,
    verifiedTimelines: sample.length,
    calls,
    reconciled: matched,
    partial,
  })
  assert.ok(matched, 'No model usage could be reconciled in the latest sample')
} finally {
  s.disconnect()
}
