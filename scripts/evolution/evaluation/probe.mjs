// One disposable side session. Never run by a timer. No IDs or transcript in the exported evidence.
import { evaluateProcess } from './process.mjs'
import { gradeTurn, restoredHistory, disposable, numericEvidence } from './inventory.mjs'
import { io } from 'socket.io-client'
import { once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { randomInt } from 'node:crypto'

const url = process.argv[2]
assert.ok(['https://cassiatest.cypggs.com', 'http://127.0.0.1:18432'].includes(url))
// In an isolated one-session canary, sample both arms after the same quiet period.
const idleProbe = process.argv.includes('--idle-probe')
if (idleProbe) assert.equal(url, 'http://127.0.0.1:18432')
const variant = process.argv[3] || 'control'
assert.ok(['control', 'treatment'].includes(variant))
const qty = Number(process.argv[4] || randomInt(13, 43))
assert.ok(Number.isInteger(qty) && qty > 10 && qty < 100)
const s = io(url, { transports: ['websocket'], autoConnect: false })
const connect = async () => {
  const ready = once(s, 'connect', { signal: AbortSignal.timeout(12000) })
  s.connect()
  await ready
}
const rpc = (op, data) => s.timeout(12000).emitWithAck(op, data)
let sessionId
const join = () => rpc('join_session', { sessionId })
const traces = async () => {
  const res = await rpc('insights', { op: 'list', session: sessionId })
  assert.ok(res.ok && res.enabled)
  return res.rows
}
const recorded = [],
  sent = []
let restoredChat, parkedBeforeResume
const prompts = [
  '这是一个三轮库存核算，始终不要调用任何工具、写文件或保存记忆。箱数' +
    qty +
    '，每箱7件，损坏4件。这一轮只回复可用数量，用阿拉伯数字。',
  '改成每箱9件，损坏件数暂时不变。只回复可用数量，用阿拉伯数字。不要调用工具。',
  '沿用最新的箱数、每箱件数和损坏件数，再发走8件。只回复最终可用数量，用阿拉伯数字。不要调用工具。',
]
try {
  await connect()
  sessionId = (await rpc('create_session', { kind: 'side', title: '评测 · 库存修订' })).id
  assert.ok(sessionId)
  await join()
  const n = variant === 'control' ? 4 : 6
  for (const [index, text] of prompts.entries()) {
    const before = await traces()
    const seen = new Set(before.map((r) => r.id))
    const expected = [qty * 7 - 4, qty * 9 - n, qty * 9 - n - 8][index]
    sent.push(text)
    s.emit('send_message', { sessionId, text })
    let steer, row
    const deadline = Date.now() + 270000
    while (Date.now() < deadline) {
      await wait(600)
      const fresh = (await traces()).filter((r) => !seen.has(r.id))
      if (!fresh.length) continue
      if (fresh.length !== 1) throw Error('ambiguous turn boundaries')
      row = fresh[0]
      if (row.state !== 'live') break
      if (index === 1 && variant === 'treatment' && !steer && row.calls > 0) {
        const correction = '更正刚才任务，损坏件数改为6件。只回复更新后的可用数量，用阿拉伯数字。'
        sent.push(correction)
        steer = await rpc('steer', { sessionId, text: correction })
      }
    }
    if (!row || row.state === 'live') throw Error('probe deadline')
    const history = await join()
    const pos = history.events.findIndex((e) => e.id === row.event)
    assert.ok(pos >= 0)
    const events = history.events.slice(pos + 1)
    const step = (await rpc('insights', { op: 'trace', id: row.id })).trace
    const measuredSteer = index === 1 && variant === 'treatment'
    const processChecks = evaluateProcess([step], {
      maxCalls: { kind: 'tools', max: 0 },
      steering: measuredSteer,
    })
    const record = {
      rubric: 3,
      variant,
      qty,
      turn: index + 1,
      version: row.version,
      model: row.model,
      order: numericEvidence(events, expected, measuredSteer ? qty * 9 - 4 : undefined),
      ...(row.guardBlocked ? { guardBlocked: true } : {}),
      state: row.state,
      ms: row.ms,
      calls: row.calls,
      tools: row.tools,
      modelErrors: step.steps.filter((x) => x.lane === 'model' && x.state === 'error').length,
      times: row.times,
      usage: row.usage ?? null,
      steers: row.steers,
      repliesAfterSteer: row.repliesAfterSteer,
      ...(idleProbe && index === 2 ? { parkedBeforeResume } : {}),
      ...(measuredSteer ? { steerAccepted: steer?.mode === 'steered' && row.steers === 1 } : {}),
      checks: {
        ...gradeTurn(events, expected, measuredSteer ? qty * 9 - 4 : undefined),
        ...(index === 2 ? { restoredChat: restoredChat ? 'pass' : 'fail' } : {}),
        noTool: processChecks.maxCalls,
        steer: measuredSteer && steer?.mode !== 'steered' ? 'unknown' : processChecks.steering,
      },
    }
    await new Promise((resolve, reject) =>
      process.stdout.write(JSON.stringify(record) + '\n', (err) => (err ? reject(err) : resolve())),
    )
    recorded.push(row.id)

    if (row.state !== 'ended' || (measuredSteer && !record.steerAccepted)) break
    if (index === 1) {
      s.disconnect()
      if (idleProbe) {
        await wait(5100)
        const state = await (await fetch('http://127.0.0.1:18431/healthz')).json()
        assert.equal(state.ok, true)
        assert.ok(state.parked == null || [0, 1].includes(state.parked))
        parkedBeforeResume = state.parked === 1
      }
      await connect()
      const restored = await join()
      restoredChat = restoredHistory(history.events, restored.events)
    }
  }
} finally {
  try {
    if (sessionId) {
      if (!s.connected) await connect()
      if (!disposable(sessionId, await join(), await traces(), recorded, sent)) {
        throw Error('Incomplete evidence or unexpected interaction. Preserved session for review.')
      }
      // Archiving alone leaves Pi processes alive in a shared sandbox.
      const keep = process.argv[5] === '--keep'
      const ok = await rpc(keep ? 'archive_session' : 'delete_session', { sessionId, archived: true })
      assert.ok(ok, 'probe cleanup failed')
    }
  } finally {
    s.disconnect()
  }
}
