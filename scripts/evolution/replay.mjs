// Model-free end-to-end contract check. Only the streaming model is replaced.
// Never point at an existing site. The isolated harness owns both listeners.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { io } from 'socket.io-client'

const htmlRequest = '请制作一个独立 HTML 网站 test-turn-2'
const slow = process.env.REPLAY_SLOW === '1'
let requests = 0
let firstDeltaSeen = false
const model = createServer(async (req, res) => {
  assert.equal(req.method, 'POST')
  assert.equal(req.headers['x-api-key'], 'local-replay-only')
  assert.equal(req.headers.authorization, undefined)
  assert.equal(req.url.split('?')[0], '/v1/messages')
  let body = ''
  for await (const chunk of req) body += chunk
  const { messages, stream } = JSON.parse(body)
  assert.ok(stream)
  const turn = ++requests
  assert.match(JSON.stringify(messages.at(-1)), new RegExp('test-turn-' + turn))
  assert.equal(JSON.stringify(messages.at(-1)).includes('[本轮 HTML 交付建议]'),
    process.env.CASSIA_HTML_DELIVERY === '1' && turn === 2)
  if (turn === 3) {
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'private-fixture-should-not-appear' } }))
    return
  }
  if (slow && turn === 2) await new Promise(resolve => setTimeout(resolve, 11500))
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  function send(type, data) {
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n')
  }
  send('message_start', { message: { id: 'msg_' + turn, type: 'message', role: 'assistant',
    content: [], model: 'local-replay', usage: { input_tokens: 30, output_tokens: 0 } } })
  send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
  for (const text of ['OK ', '第' + turn + '轮']) {
    if (turn === 1 && text !== 'OK ') {
      await new Promise(resolve => setTimeout(resolve, 700))
      assert.ok(firstDeltaSeen, 'first visible text must arrive before the last model chunk')
    }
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
  const query = p => s.timeout(4000).emitWithAck('insights',p)
  assert.equal((await query({op:'enable',enabled:true})).enabled,true)
  await s.timeout(5000).emitWithAck('join_session', { sessionId })
  for (const n of [1, 2, 3, 4]) {
    let answer
    const notices = []
    const done = new Promise((resolve, reject) => {
      const onEvent = ({ event }) => {
        if (event.type === 'liveStatus' && (event.text.includes('无需重复发送') || event.text === '')) {
          assert.equal(event.noPersistent, true)
          notices.push(event.text)
        }
        if (event.type === 'chat' && event.sender === 'assistant') {
          answer = event.content
          if (n === 1 && answer === 'OK ') firstDeltaSeen = true
        }
        if (event.type === 'statusUpdate' && event.agentStatus !== 'running') {
          s.off('event', onEvent)
          if (n === 3) {
            assert.equal(event.agentStatus, 'failed')
            assert.doesNotMatch(JSON.stringify(event), /private-fixture/)
            resolve()
            return
          }
          if (event.agentStatus === 'failed') reject(new Error('replay failed: ' + event.brief))
          else resolve()
        }
      }
      s.on('event', onEvent)
    })
    s.emit('send_message', { sessionId, text: n === 2 ? htmlRequest : 'test-turn-' + n })
    await done
    if (n === 3) {
      assert.equal(answer, undefined)
      console.log('PASS model 400 reported as failure without leaking error text')
      continue
    }
    assert.equal(answer, 'OK 第' + n + '轮')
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
  assert.ok(history.events.some(e => e.type === 'chat' && e.sender === 'user' && e.content === htmlRequest))
  assert.ok(!history.events.some(e => e.type === 'chat' && e.content?.includes('[本轮 HTML 交付建议]')))
  const first = history.events.find(e => e.type === 'chat' && e.sender === 'assistant')
  assert.ok(first.stream && first.stream.tokens > first.stream.firstTokens)
  assert.ok(first.timestamp - first.stream.firstAt >= 500)
  assert.ok(first.stream.model)
  console.log('PASS real Pi stream retained first chunk, model and token counts on rejoin')
  const lastMessageId = history.events.filter(e => !e.noPersistent).at(-1).id
  const diff = await s.timeout(5000).emitWithAck('join_session', { sessionId, lastMessageId })
  const historyRows = diff.events.filter(e => !e.noPersistent)
  console.log('Resume at last event:', historyRows.length, 'persistent rows')
  assert.equal(historyRows.length, 0)
  const {rows} = await query({op:'list'})
  assert.equal(rows.length,4)
  assert.deepEqual(rows.map(x=>x.state),['ended','failed','ended','ended'])
  assert.equal(rows.reduce((n,r)=>n+r.calls,0),4)
  assert.equal(rows.reduce((n,r)=>n+(r.usage?.output ?? 0),0),
    history.events.filter(e=>e.type==='usageReport').reduce((n,e)=>n+e.output,0))
  const {trace} = await query({op:'trace',id:rows[1].id})
  assert.ok(trace.issues.includes('modelError'))
  const success = (await query({op:'trace',id:rows[0].id})).trace
  const step = success.steps.find(s=>s.lane==='model')
  const projection = await query({op:'detail',id:success.id,index:success.steps.indexOf(step)})
  assert.equal(projection.detail.input, 'test-turn-4')
  assert.equal(projection.detail.output, 'OK 第4轮')
  assert.equal((await query({op:'detail',id:success.id,index:-1})).ok,false)
  assert.doesNotMatch(JSON.stringify(success),/refs|test-turn-|OK 第/)
  assert.ok(step.firstByte >= step.at && step.firstByte <= step.end)
  assert.equal(step.usage?.input,30)
  assert.equal(step.usage?.output,2)
  assert.equal(success.steps.filter(s=>s.lane==='context').length,1)
  assert.deepEqual(step.usage,success.usage)
  assert.equal(Object.values(success.times).reduce((a,b)=>a+b),success.ms)
  assert.equal((await query({op:'enable',enabled:false})).enabled,false)
  assert.equal((await query({op:'list'})).rows.length,4)
  assert.equal((await query({op:'enable',enabled:true})).enabled,true)
  assert.doesNotMatch(JSON.stringify({rows,trace}),/private-fixture|test-turn-/)
  console.log('PASS Insights inferred 4 model requests and reconciled Pi output')
  assert.equal(requests, 4)
  console.log('PASS four main-chat turns including error recovery through Pi and loopback model')
} finally {
  clearTimeout(timer)
  s.disconnect()
  model.close()
  model.closeAllConnections()
}
