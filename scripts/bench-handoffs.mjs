// Synthetic workload, no network, no real session payloads. Run via socket-server's tsx.
import assert from 'node:assert/strict'
import { SqliteStore } from '../socket-server/src/store-sqlite.ts'
import { collectUnseenMainHandoffs } from '../socket-server/src/chat-assist.ts'
const db = new SqliteStore(':memory:')
try {
  const { id } = await db.ensureMainSession()
  for (let i = 0; i < 718; i++) {
    db.append(id, {
      id: String(i), type: 'chat', messageType: 'text', timestamp: i,
      sender: i % 10 === 0 ? 'user' : 'assistant', content: 'x'.repeat(1960),
      ...(i === 717 ? { origin: { kind: 'scheduled' } } : {}),
    })
  }
  const full = async () => collectUnseenMainHandoffs(await db.eventsSince(id))
  const fast = () => db.recentHandoffs(id)
  assert.deepEqual(await fast(), await full())
  const samples = [[], []]
  for (let i = 0; i < 110; i++) {
    for (const k of [i % 2, 1 - i % 2]) {
      const start = performance.now()
      const result = await (k ? fast : full)()
      if (i >= 10) samples[k].push(performance.now() - start)
      assert.equal(result[0]?.id, '717')
    }
  }
  for (const [i, a] of samples.entries()) {
    a.sort((x, y) => x - y)
    console.log(i ? 'reverse' : 'full', { n: a.length, p50_ms: a[49], p95_ms: a[94] })
  }
} finally {
  db.close()
}
