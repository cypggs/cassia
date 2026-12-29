import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sandboxProvider } from '../src/sandbox-provider.js'
import { provision, reconnect } from '../src/sandbox.js'
import { isAgs } from '../src/ags.js'
import { SqliteStore } from '../src/store-sqlite.js'
import { currentSandboxId, storedSandboxId } from '../src/store.js'

test('explicit providers reject ambiguous or unsupported deployments', async (t) => {
  assert.equal(sandboxProvider({}), 'cloud')
  assert.equal(sandboxProvider({ AGENT_RUNTIME_URL: 'ws://localhost' }), 'dev')
  assert.throws(() => sandboxProvider({ SANDBOX_PROVIDER: 'locla' }))
  assert.throws(() => sandboxProvider({ SANDBOX_PROVIDER: 'local', INSFORGE_URL: 'https://example.org' }))
  assert.throws(() => sandboxProvider({ SANDBOX_PROVIDER: 'cloud', AGENT_RUNTIME_URL: 'ws://localhost' }))
  const original = process.env
  t.after(() => { process.env = original })
  process.env = { SANDBOX_PROVIDER: 'local' }
  const opts = { sessionId: 'side1', model: 'demo' }
  await assert.rejects(provision(opts), /SHARED_SANDBOX/)
  await assert.rejects(provision({ ...opts, sharedSandbox: true }), /CASSIA_SIGNING_KEY/)
  await assert.rejects(provision({ ...opts, sharedSandbox: true, userId: 'other' }), /跨用户/)
  await assert.rejects(reconnect('foreign', 's1', 'demo', { sharedSandbox: true }), /云沙箱/)
})

test('local uses loopback even with AGS configured, no cloud fallback or lifecycle', async (t) => {
  const original = process.env
  t.after(() => { process.env = original })
  process.env = { SANDBOX_PROVIDER: 'local', E2B_DOMAIN: 'ap-guangzhou.tencentags.com', CASSIA_SIGNING_KEY: 'test' }
  const urls: string[] = []
  let healthy = true
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    urls.push(url)
    return new Response('', { status: healthy ? 200 : 503 })
  })
  assert.equal(isAgs(), false)
  const handle = await provision({ model: 'demo', sessionId: 'side1', sharedSandbox: true })
  assert.equal(handle.sandboxId, 'local-desktop')
  assert.equal(handle.wsUrl, 'ws://127.0.0.1:18330/ws')
  assert.equal(handle.vncUrl, 'ws://127.0.0.1:15901/websockify')
  assert.deepEqual(handle.headers, {})
  assert.equal(handle.webRTCUrl, undefined)
  assert.equal(handle.pause, undefined)
  handle.touch()
  await handle.kill()
  assert.deepEqual(urls, ['http://127.0.0.1:18330/healthz', 'http://127.0.0.1:49983/health'])
  const restored = await reconnect(handle.sandboxId, 'side2', 'demo', { sharedSandbox: true })
  assert.equal(restored.wsUrl, handle.wsUrl)
  healthy = false
  await assert.rejects(restored.resume(), /503/)
  assert.ok(urls.every((url) => url.startsWith('http://127.0.0.1:')))
})

test('cloud → local → cloud keeps instance, rollback ID, chat history and local home binding', async (t) => {
  const original = process.env
  process.env = { SANDBOX_PROVIDER: 'cloud', E2B_DOMAIN: 'ap-guangzhou.tencentags.com' }
  t.after(() => { process.env = original })
  const db = new SqliteStore(':memory:')
  t.after(() => db.close())
  const { id } = await db.createSession()
  await db.upsertUserSandbox({ sandboxId: 'cloud-instance', legacySandboxId: 'previous', status: 'paused' })
  const cloudId = storedSandboxId('cloud-instance')
  process.env.SANDBOX_PROVIDER = 'local'
  assert.equal(currentSandboxId(cloudId), undefined)
  assert.equal(await db.getUserSandbox(), undefined)
  await db.linkSessionSandbox(id)
  db.append(id, { id: 'run', type: 'sandboxUpdate', sandboxId: 'local-desktop', status: 'running', shared: true, timestamp: 123 })
  assert.equal((await db.getSession(id))?.sandboxId, 'local-desktop')
  const localId = storedSandboxId('local-desktop')
  process.env.SANDBOX_PROVIDER = 'cloud'
  assert.equal(currentSandboxId(localId), undefined)
  assert.equal((await db.getUserSandbox())?.legacySandboxId, 'previous')
  await db.linkSessionSandbox(id)
  assert.equal((await db.getSession(id))?.sandboxId, 'cloud-instance')
  assert.equal((await db.eventsSince(id)).length, 1)
  process.env.SANDBOX_PROVIDER = 'local'
  assert.equal((await db.getUserSandbox())?.sandboxId, 'local-desktop')
})
