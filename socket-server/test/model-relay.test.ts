import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ModelRelay, type ModelRequest } from '../src/model-relay.js'
import { callAuxLlm } from '../src/chat-assist.js'

const env = { ANTHROPIC_API_KEY: 'fictional-test-secret', ANTHROPIC_BASE_URL: 'https://test.invalid/proxy' }
const request: ModelRequest = { type: 'model_request', id: 'one', path: '/v1/messages',
  body: JSON.stringify({ model: 'fixture', stream: true }) }
function setup(transport: typeof fetch, base = env.ANTHROPIC_BASE_URL) {
  const frames: { text?: string; status?: number; end?: boolean }[] = []
  const relay = new ModelRelay('anthropic/fixture', frame => frames.push(frame), { ...env, ANTHROPIC_BASE_URL: base }, transport)
  return { frames, relay }
}

test('bound model route, prompt lifetime and controller-selected credentials', async () => {
  let calls = 0
  const { relay, frames } = setup(async (url, init) => {
    calls++
    assert.equal(String(url), 'https://test.invalid/proxy/v1/messages')
    assert.equal(init?.redirect, 'error')
    assert.equal(new Headers(init?.headers).get('x-api-key'), env.ANTHROPIC_API_KEY)
    return new Response('data: ok\n\n', { headers: { 'content-type': 'text/event-stream', 'x-debug': env.ANTHROPIC_API_KEY } })
  })
  await relay.receive(request)
  relay.begin()
  await relay.receive({ ...request, path: 'https://other.invalid/v1/messages' })
  await relay.receive({ ...request, body: '{"model":"other","stream":true}' })
  await relay.receive(request)
  relay.stop()
  await relay.receive(request)
  assert.equal(calls, 1)
  assert.equal(frames.map(f => f.text).join(''), 'data: ok\n\n')
  assert.deepEqual(frames.filter(f => f.status).map(f => f.status), [403,403,400,403])
  assert.ok(!JSON.stringify(frames).includes(env.ANTHROPIC_API_KEY))
})

test('never forward redirects, error bodies or a reflected secret split across chunks', async () => {
  for (const response of [
    Response.redirect('https://other.invalid/'),
    new Response(env.ANTHROPIC_API_KEY, {status: 401}),
    new Response(new ReadableStream({start(c) {
      c.enqueue(Buffer.from('data: fictional-test-')); c.enqueue(Buffer.from('secret\n\n')); c.close()
    }}), {headers:{'content-type':'text/event-stream'}}),
  ]) {
    const {relay,frames} = setup(async () => response)
    relay.begin()
    await relay.receive(request)
    assert.equal(frames.length, 1)
    assert.ok(frames[0].status && frames[0].status >= 400)
    assert.equal(frames[0].text, undefined)
  }
})

test('reject untrusted endpoint format for main and auxiliary, no upstream calls', async () => {
  for (const base of ['http://test.invalid', 'https://name:pass@test.invalid', 'https://test.invalid?target=']) {
    let calls = 0
    const transport = async () => { calls++; return new Response('') }
    const {relay,frames} = setup(transport, base)
    relay.begin()
    await relay.receive(request)
    assert.equal(frames[0].status, 502)
    assert.equal(await callAuxLlm('test','test',{env:{...env, ANTHROPIC_BASE_URL:base},fetchFn:transport}), null)
    assert.equal(calls, 0)
  }
})

test('cancel, concurrency guard and distinct sessions', async () => {
  const { relay,frames } = setup(async (_,init) => new Promise((_,reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('cancelled')))
  }))
  relay.begin()
  const first = relay.receive(request)
  await relay.receive({...request, id:'other'})
  assert.equal(frames[0].status,429)
  await relay.receive({type:'model_cancel',id:'one'})
  await first
  assert.equal(frames.at(-1)?.status,502)
})
