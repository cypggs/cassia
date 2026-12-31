import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ModelRelay } from '../src/model-relay.js'

const MODEL = 'anthropic/k3.2-flash', BASE = 'https://agent-gw.kimi.com', KEY = 'mock-anthropic-key'
type Sent = { url: string; headers: Headers; body: Record<string, unknown> }
function setup(model = MODEL, base?: string | undefined) {
  const sent: Sent[] = [], frames: { status?: number }[] = []
  const env: NodeJS.ProcessEnv = { ANTHROPIC_API_KEY: KEY, ...(base ? { ANTHROPIC_BASE_URL: base } : {}) }
  const relay = new ModelRelay(model, f => frames.push(f), env, async (url, init) => {
    sent.push({ url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) })
    return new Response('data: ok\n\n', { headers: { 'content-type': 'text/event-stream' } })
  })
  const post = async (extra: Record<string, unknown> = {}, id = 'r1') => {
    const n = sent.length
    await relay.receive({ type: 'model_request', id, path: '/v1/messages',
      body: JSON.stringify({ model: model.slice(model.indexOf('/') + 1), stream: true, ...extra }) })
    assert.equal(sent.length, n + 1)
    return sent[n]!
  }
  return { relay, frames, post }
}

test('injects low adaptive effort on htmlDelivery turn and resets on next begin', async () => {
  const { relay, frames, post } = setup(MODEL, BASE)
  relay.begin()
  const def = await post({}, 'r0')
  assert.deepEqual([def.body.thinking, def.body.output_config], [undefined, undefined])
  relay.begin(true)
  const html = await post({ messages: [{ role: 'user', content: 'hi' }] }, 'r1')
  assert.deepEqual([html.url, html.headers.get('x-api-key'), html.headers.get('authorization')], [`${BASE}/v1/messages`, KEY, null])
  assert.deepEqual([html.body.thinking, html.body.output_config, html.body.messages],
    [{ type: 'adaptive' }, { effort: 'low' }, [{ role: 'user', content: 'hi' }]])
  relay.begin()
  const reset = await post({}, 'r2')
  assert.deepEqual([reset.body.thinking, reset.body.output_config, frames.filter(f => f.status)], [undefined, undefined, []])
})

test('honors explicit effort/thinking and preserves unrelated output_config fields', async () => {
  const { relay, post } = setup(MODEL, BASE)
  relay.begin(true)
  const eff = await post({ output_config: { effort: 'high', format: { type: 'json_schema' } } }, 'r1')
  assert.deepEqual([eff.body.thinking, eff.body.output_config], [undefined, { effort: 'high', format: { type: 'json_schema' } }])
  const thk = await post({ thinking: { type: 'disabled' } }, 'r2')
  assert.deepEqual([thk.body.thinking, thk.body.output_config], [{ type: 'disabled' }, undefined])
  const keep = await post({ output_config: { format: { type: 'json_schema' } } }, 'r3')
  assert.deepEqual([keep.body.thinking, keep.body.output_config], [{ type: 'adaptive' }, { format: { type: 'json_schema' }, effort: 'low' }])
})

test('leaves non-target models and hosts unaffected', async () => {
  for (const [model, base] of [['anthropic/other', BASE], [MODEL, undefined],
    [MODEL, 'https://api.anthropic.com'], [MODEL, 'https://agent-gw.kimi.com.invalid'], [MODEL, 'https://sub.agent-gw.kimi.com']] as const) {
    const { relay, post } = setup(model, base)
    relay.begin(true)
    const call = await post()
    assert.deepEqual([call.body.thinking, call.body.output_config], [undefined, undefined])
  }
})
