// Model-free end-to-end contract check. Only the streaming model is replaced.
// Never point at an existing site. The isolated harness owns both listeners.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { io } from 'socket.io-client'

const slow = process.env.REPLAY_SLOW === '1'
let requests = 0
const model = createServer(async (req, res) => {
  assert.equal(req.method, 'POST')
  assert.equal(req.url.split('?')[0], '/v1/messages')
  let body = ''
  for await (const chunk of req) body += chunk
  const { messages, stream } = JSON.parse(body)
  assert.ok(stream)
  const turn = ++requests
  assert.match(JSON.stringify(messages.at(-1)), new RegExp('test-turn-' + turn))
  if (slow && turn === 2) await new Promise(resolve => setTimeout(resolve, 11500))
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  function send(type, data) {
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n')
  }
  send('message_start', { message: { id: 'msg_' + turn, type: 'message', role: 'assistant',
    content: [], model: 'local-replay', usage: { input_tokens: 30, output_tokens: 0 } } })
  send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
  for (const text of ['OK ', String(turn)]) {
    send('content_block_delta', { index: 0, delta: { type: 'text_delta', text } })
  }
  send('content_block_stop', { index: 0 })
  send('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } })
  send('message_stop', {})
  res.end()
})
model.listen(18433, '127.0.0.1')
await once(model, 'listening')
const s = io('http://127.0.0.1:18432', { transports: ['websocket'], reconnection: false })
const timer = setTimeout(() => { console.error('Replay timeout, requests', requests); process.exit(1) }, 35000)
try {
  const session = await s.timeout(5000).emitWithAck('get_main_session', {})
  const sessionId = session.id
  assert.ok(sessionId)
  await s.timeout(5000).emitWithAck('join_session', { sessionId })
  for (const n of [1, 2]) {
    let answer
    const notices = []
    const done = new Promise((resolve, reject) => {
      const onEvent = ({ event }) => {
        if (event.type === 'liveStatus' && (event.text.includes('无需重复发送') || event.text === '')) {
          assert.equal(event.noPersistent, true)
          notices.push(event.text)
        }
        if (event.type === 'chat' && event.sender === 'assistant') answer = event.content
        if (event.type === 'statusUpdate' && event.agentStatus !== 'running') {
          s.off('event', onEvent)
          if (event.agentStatus === 'failed') reject(new Error('replay failed: ' + event.brief))
          else resolve()
        }
      }
      s.on('event', onEvent)
    })
    s.emit('send_message', { sessionId, text: 'test-turn-' + n })
    await done
    assert.equal(answer, 'OK ' + n)
    if (slow && n === 2) {
      assert.match(notices[0], /任务已启动/)
      assert.equal(notices[1], '')
      assert.equal(notices.length, 2)
      const history = await s.timeout(5000).emitWithAck('join_session', { sessionId })
      assert.ok(!history.events.some(e => e.type === 'liveStatus'))
      console.log('PASS delayed response: notice shown then cleared, no persistent status')
    } else assert.deepEqual(notices, [])
  }
  const history = await s.timeout(5000).emitWithAck('join_session', { sessionId })
  const lastMessageId = history.events.filter(e => !e.noPersistent).at(-1).id
  const diff = await s.timeout(5000).emitWithAck('join_session', { sessionId, lastMessageId })
  const historyRows = diff.events.filter(e => !e.noPersistent)
  console.log('Resume at last event:', historyRows.length, 'persistent rows')
  assert.equal(historyRows.length, 0)
  assert.equal(requests, 2)
  console.log('PASS two main-chat turns through Pi and loopback model')
} finally {
  clearTimeout(timer)
  s.disconnect()
  model.close()
  model.closeAllConnections()
}
