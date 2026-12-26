import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Sandbox } from 'e2b'
import WebSocket from 'ws'
import { AgsScreen, isAgs, serveAgsScreens } from '../src/ags.js'
import { provision } from '../src/sandbox.js'

const local = process.argv.includes('--local')
const sessionId = crypto.randomUUID().replaceAll('-', '')
const model = 'deepseek/deepseek-flash'
const root = '/home/user/workspace/' + sessionId

async function localHandle() {
  const sbx = await Sandbox.create({ debug: true, sandboxUrl: process.env.ENVD_URL })
  return {
    wsUrl: process.env.RUNTIME_URL + '/ws',
    vncUrl: process.env.VNC_URL + '/websockify',
    headers: undefined,
    async writeFile(name: string, data: Buffer) {
      await sbx.files.write(root + '/' + name, Uint8Array.from(data).buffer, { user: 'user' })
    },
    async readFile(name: string) {
      return sbx.files.read(root + '/' + name, { user: 'user', format: 'stream' })
    },
    async listFiles() { return sbx.files.list(root, { user: 'user' }) },
    async kill() {},
  }
}

if (!local) {
  assert(isAgs() && process.env.E2B_TEMPLATE && process.env.E2B_API_KEY)
  assert(!process.env.AGENT_RUNTIME_URL && !process.env.E2B_API_URL && !process.env.E2B_DEBUG)
  assert(!process.env.E2B_SANDBOX_URL)
  // 不传生产 MCP 配置。用空列表检测新沙箱能否写入用户目录。
  process.env.MCP_SERVERS = '{"mcpServers":{}}'
}
const handle = local ? await localHandle() : await provision({ sessionId, model })
const http = createServer()
let runtime: WebSocket | undefined
let browser: WebSocket | undefined
try {
  const data = Buffer.from('cassia-ags-ok')
  await handle.writeFile('probe.txt', data)
  assert.equal(await new Response(await handle.readFile('probe.txt')).text(), data.toString())
  assert.equal((await handle.listFiles()).length, 1)
  console.log('PASS envd files')

  const deadline = AbortSignal.timeout(30000)
  runtime = new WebSocket(handle.wsUrl, { headers: handle.headers })
  await once(runtime, 'open', { signal: deadline })
  runtime.send(JSON.stringify({ type: 'attach', sessionId, model }))
  runtime.send(JSON.stringify({ type: 'console_start', cols: 80, rows: 24 }))
  const checkMcp = local ? '' : 'test -s "$HOME/.pi/agent/mcp.json" && '
  runtime.send(JSON.stringify({ type: 'console_input', data: checkMcp + 'cat probe.txt; echo; id -un\r' }))
  let output = ''
  while (!output.includes('cassia-ags-ok\r\nuser')) {
    const [frame] = await once(runtime, 'message', { signal: deadline })
    const message = JSON.parse(frame.toString())
    if (message.type === 'console') output += message.data
  }
  console.log('PASS runtime + PTY')

  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  process.env.NEXT_PUBLIC_SOCKET_URL = 'http://127.0.0.1:' + (http.address() as AddressInfo).port
  assert(handle.vncUrl)
  const screen = new AgsScreen(sessionId, handle.vncUrl, handle.headers ?? {})
  serveAgsScreens(http, (id) => id === sessionId ? screen : undefined)
  const bad = new WebSocket(screen.url + 'x')
  await assert.rejects(once(bad, 'open', { signal: deadline }), { code: 'ECONNRESET' })
  browser = new WebSocket(screen.url, 'binary')
  const [banner] = await once(browser, 'message', { signal: deadline })
  assert.match(banner.toString(), /^RFB 003/)
  browser.send(banner)
  const [security] = await once(browser, 'message', { signal: deadline })
  assert(security.length > 0)
  console.log('PASS VNC handshake + invalid ticket rejected')
  if ('pause' in handle && handle.pause) {
    browser.terminate()
    runtime.terminate()
    await handle.pause()
    await handle.resume()
    assert.equal(await new Response(await handle.readFile('probe.txt')).text(), data.toString())
    console.log('PASS pause + resume')
  }
} finally {
  browser?.terminate()
  runtime?.terminate()
  http.close()
  await handle.kill()
}
