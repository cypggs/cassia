// Only runs against the isolated controller, Pi and loopback model owned by test-local.sh.
import { createServer } from 'node:http'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readdirSync, appendFileSync } from 'node:fs'
import { io } from 'socket.io-client'

const socket = io('http://127.0.0.1:18432', { transports: ['websocket'], reconnection: false })
const rpc = (key, payload) => socket.timeout(8000).emitWithAck(key, payload)
const seen = []
let gate, release, started
const model = createServer(async (req, res) => {
  assert.equal(req.headers['x-api-key'], 'local-replay-only')
  let raw = ''
  for await (const chunk of req) raw += chunk
  const messages = JSON.parse(raw).messages
  const input = JSON.stringify(messages.at(-1))
  seen.push(JSON.stringify(messages))
  if (input.includes('pause-here')) {
    started()
    await gate
  }
  const text = input.includes('second-fix')
    ? 'final-fix'
    : input.includes('replacement')
      ? 'updated'
      : input.includes('pause-here')
        ? 'outdated'
        : input.includes('seed-A')
          ? 'previous-A'
          : input.includes('seed-B')
            ? 'previous-B'
            : 'next'
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const send = (type, data) =>
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n')
  send('message_start', {
    message: {
      id: 'm' + seen.length,
      type: 'message',
      role: 'assistant',
      content: [],
      model: 'local-replay',
      usage: { input_tokens: 30, output_tokens: 0 },
    },
  })
  send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
  send('content_block_delta', { index: 0, delta: { type: 'text_delta', text } })
  send('content_block_stop', { index: 0 })
  send('message_delta', {
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: { output_tokens: 2 },
  })
  send('message_stop', {})
  res.end()
})
model.listen(18433, '127.0.0.1')
await once(model, 'listening')
const create = async () => {
  const { id } = await rpc('create_session', { kind: 'side', title: 'Isolated regression' })
  await rpc('join_session', { sessionId: id })
  return id
}
const trace = async (session) => (await rpc('insights', { op: 'list', session })).rows
async function turn(sessionId, text) {
  const count = (await trace(sessionId)).length
  socket.emit('send_message', { text, sessionId })
  for (let i = 0; i < 240; i++) {
    await delay(75)
    const rows = await trace(sessionId)
    if (rows.length <= count || rows[0].state === 'live') continue
    const row = rows[0]
    const { events } = await rpc('join_session', { sessionId })
    const index = events.findIndex((e) => e.id === row.event)
    assert.ok(index >= 0)
    const replies = events
      .slice(index + 1)
      .filter((e) => e.type === 'chat' && e.sender === 'assistant')
      .map((e) => e.content)
    return { state: row.state, calls: row.calls, replies, ms: row.ms }
  }
  throw Error('turn deadline')
}
const health = async () => (await fetch('http://127.0.0.1:18431/healthz')).json()
async function parked(min) {
  for (let i = 0; i < 90; i++) {
    const info = await health()
    if (info.parked >= min) return info.parked
    await delay(100)
  }
  throw Error('Expected idle Pi processes to be reclaimed')
}
const timer = setTimeout(() => process.exit(2), 52000)
try {
  assert.ok((await rpc('insights', { op: 'enable', enabled: true })).enabled)
  const a = await create(),
    b = await create()
  assert.deepEqual((await turn(a, 'seed-A')).replies, ['previous-A'])
  assert.deepEqual((await turn(b, 'seed-B')).replies, ['previous-B'])
  const n = await parked(2)
  console.log('PARKED', n)
  socket.disconnect()
  const online = once(socket, 'connect')
  socket.connect()
  await online
  await rpc('join_session', { sessionId: a })
  const next = await turn(a, 'recall')
  assert.equal(next.state, 'ended')
  assert.match(seen.at(-1), /seed-A/)
  assert.match(seen.at(-1), /previous-A/)
  assert.doesNotMatch(seen.at(-1), /seed-B|previous-B/)
  assert.equal((await trace(a)).length, 2)
  console.log('PASS Pi wake and independent per-session context after reconnect', next.ms)
  gate = new Promise((r) => {
    release = r
  })
  const beginning = new Promise((r) => {
    started = r
  })
  const pending = turn(b, 'pause-here')
  await beginning
  assert.match(seen.at(-1), /previous-B/)
  assert.doesNotMatch(seen.at(-1), /seed-A|previous-A/)
  await delay(2400)
  const steer = await rpc('steer', { sessionId: b, text: 'replacement' })
  assert.equal(steer.mode, 'steered')
  release()
  const corrected = await pending
  assert.equal(corrected.calls, 2)
  assert.equal(corrected.state, 'ended')
  assert.match(seen.at(-1), /replacement/)
  assert.deepEqual(corrected.replies, ['updated'])
  console.log('PASS running turn survived idle threshold, revised answer and both model calls accounted')
  await parked(2)
  assert.deepEqual((await turn(b, 'recall')).replies, ['next'])
  assert.match(seen.at(-1), /replacement/)
  assert.match(seen.at(-1), /updated/)
  console.log('PASS a second wake retains the latest revision')

  // Two user edits arrive before the same in-flight request has returned.
  gate = new Promise((r) => {
    release = r
  })
  const inFlight = new Promise((r) => {
    started = r
  })
  const revised = turn(b, 'pause-here-twice')
  await inFlight
  for (const text of ['first-fix', 'second-fix']) {
    assert.equal((await rpc('steer', { sessionId: b, text })).mode, 'steered')
  }
  release()
  const final = await revised
  assert.deepEqual(final.replies, ['final-fix'])
  assert.equal(final.calls, 2)
  assert.match(seen.at(-1), /first-fix.*second-fix/)
  console.log('PASS both rapid edits consumed in order with one final answer')

  gate = new Promise((r) => {
    release = r
  })
  const untilAbort = new Promise((r) => {
    started = r
  })
  const aborted = turn(b, 'pause-here-abort')
  await untilAbort
  assert.equal((await rpc('steer', { sessionId: b, text: 'cancelled-edit' })).mode, 'steered')
  assert.ok((await rpc('abort', { sessionId: b })).ok)
  const cancelled = await aborted
  release()
  assert.deepEqual(cancelled.replies, [])
  assert.ok(['aborted', 'stopped', 'cancelled'].includes(cancelled.state), cancelled.state)
  assert.deepEqual((await turn(b, 'clean-follow-up')).replies, ['next'])
  assert.doesNotMatch(seen.at(-1), /cancelled-edit/)
  console.log('PASS abort clears edits without replay on the following turn')

  // Independent sessions pass two distinct results to main. Do not trigger a real user's main chat.
  const { id: main } = await rpc('get_main_session', {})
  await rpc('join_session', { sessionId: main })
  for (const [sid, summary] of [
    [a, 'alpha-127'],
    [b, 'beta-308'],
  ]) {
    const result = await rpc('send_to_main', {
      sessionId: sid,
      customSummary: summary,
      triggerMainAgent: false,
    })
    assert.ok(result.ok && result.mainSessionId === main)
  }
  assert.equal((await turn(main, 'join-results')).state, 'ended')
  assert.match(seen.at(-1), /alpha-127/)
  assert.match(seen.at(-1), /beta-308/)
  assert.doesNotMatch(seen.at(-1), /seed-A|seed-B/)
  assert.equal((await trace(main))[0].handoffs, 2)
  assert.equal((await turn(main, 'follow-up')).state, 'ended')
  assert.equal((await trace(main))[0].handoffs, 0)
  assert.equal(seen.at(-1).split('alpha-127').length, 2)
  assert.equal(seen.at(-1).split('beta-308').length, 2)
  console.log('PASS both handoffs delivered once with no raw side history')
  await parked(3)
  const dir = join(process.argv[2], '.cassia-sessions', a)
  const files = readdirSync(dir).filter((f) => f.endsWith('.jsonl'))
  assert.equal(files.length, 1)
  appendFileSync(join(dir, files[0]), '\n')
  const before = seen.length
  assert.equal((await turn(a, 'refuse-changed-checkpoint')).state, 'failed')
  assert.equal(seen.length, before)
  console.log('PASS altered checkpoint rejected without a model request')
} finally {
  release?.()
  socket.disconnect()
  model.closeAllConnections()
  model.close()
  clearTimeout(timer)
}
