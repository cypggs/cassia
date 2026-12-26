import assert from 'node:assert/strict'
import { test } from 'node:test'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocketServer } from 'ws'
import { RuntimeBridge } from '../src/bridge.js'
import { provision, reconnect } from '../src/sandbox.js'

test('AGS uses instance credentials across pause, resume and reconnect, native E2B keeps direct access', async (t) => {
  const domain = 'ap-guangzhou.tencentags.com'
  const calls: string[] = []
  const create: Record<string, unknown>[] = []
  let token: string | undefined = 'first'
  const api = createServer(async (req, res) => {
    calls.push(req.method + ' ' + req.url)
    if (req.url === '/sandboxes') {
      let body = ''
      for await (const chunk of req) body += chunk
      create.push(JSON.parse(body))
    }
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ sandboxID: 'test', envdVersion: '0.5.14', envdAccessToken: token }))
  })
  api.listen(0, '127.0.0.1')
  await once(api, 'listening')
  const address = '127.0.0.1:' + (api.address() as AddressInfo).port
  const original = process.env
  process.env = {
    E2B_API_URL: 'http://' + address, E2B_API_KEY: 'test-key', E2B_TEMPLATE: 'cassia',
    E2B_DOMAIN: domain, E2B_VALIDATE_API_KEY: 'false',
  }
  t.after(() => { api.close(); process.env = original })
  const health: (string | null)[] = []
  const fetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (typeof input === 'string' && input.endsWith('/healthz')) {
      health.push(new Headers(init?.headers).get('X-Access-Token'))
      return new Response('ok')
    }
    return fetch(input, init)
  })

  const opts = { sessionId: 'testsession', model: 'deepseek/deepseek-flash' }
  const handle = await provision(opts)
  assert.equal(handle.wsUrl, 'wss://8330-test.' + domain + '/ws')
  assert.equal(create[0].secure, true)
  assert.equal(create[0].autoPause, false)
  assert.equal(create[0].templateID, 'cassia')
  assert.deepEqual(create[0].envVars, { PI_MODEL: opts.model })
  assert.equal(handle.headers?.['X-Access-Token'], 'first')
  const wss = new WebSocketServer({ server: api })
  const bridge = new RuntimeBridge('ws://' + address, opts.sessionId, { headers: handle.headers })
  t.after(() => { bridge.close(); wss.close() })
  bridge.connect()
  const [client, req] = await once(wss, 'connection')
  assert.equal(req.headers['x-access-token'], 'first')
  const [attach] = await once(client, 'message')
  assert(!attach.toString().includes('first'))
  bridge.close()

  token = 'second'
  await Promise.all([handle.pause!(), handle.resume()])
  assert.equal(handle.headers?.['X-Access-Token'], 'second')
  assert.deepEqual(calls.slice(-2), ['POST /sandboxes/test/pause', 'POST /sandboxes/test/connect'])
  token = 'third'
  const restored = await reconnect(handle.sandboxId, opts.sessionId)
  assert.equal(restored.headers?.['X-Access-Token'], 'third')
  assert.equal(restored.vncUrl, 'wss://5901-test.' + domain + '/websockify')
  assert.deepEqual(health, ['first', 'second', 'third'])
  token = undefined
  await assert.rejects(provision(opts), /令牌/)
  assert.equal(calls.at(-1), 'DELETE /sandboxes/test')

  delete process.env.E2B_DOMAIN
  const native = await provision(opts)
  assert.equal(native.vncUrl, 'wss://5901-test.e2b.app/websockify')
  assert.equal(native.headers, undefined)
  assert.equal(native.pause, undefined)
  assert.equal(create.at(-1)?.autoPause, true)
  assert.equal(health.at(-1), null)
})

test('switching providers keeps history but skips foreign sandbox IDs', async (t) => {
  const { createStore } = await import('../src/store.js')
  const original = process.env
  process.env = { DB_PATH: ':memory:' }
  t.after(() => { process.env = original })
  const db = await createStore()
  t.after(() => db.close())
  const { id } = await db.createSession()
  const update = (sandboxId: string) => db.append(id, {
    id: sandboxId, type: 'sandboxUpdate', sandboxId, status: 'running', timestamp: Date.now(),
  })
  const remembered = async () => (await db.getSession(id))?.sandboxId
  update('old')
  assert.equal(await remembered(), 'old')
  process.env.E2B_DOMAIN = 'ap-guangzhou.tencentags.com'
  assert.equal(await remembered(), undefined)
  update('new')
  assert.equal(await remembered(), 'new')
  process.env.E2B_DOMAIN = 'ap-shanghai.tencentags.com'
  assert.equal(await remembered(), undefined)
  delete process.env.E2B_DOMAIN
  assert.equal(await remembered(), undefined)
  assert.deepEqual((await db.eventsSince(id)).map((e) => e.id), ['old', 'new'])
})
