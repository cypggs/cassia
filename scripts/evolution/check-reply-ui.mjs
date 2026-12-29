// Run against an isolated local build with NEXT_PUBLIC_SOCKET_URL=http://127.0.0.1:18442.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { createServer } from 'node:http'
import { once } from 'node:events'
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE || 'playwright-core')
const { Server } = createRequire(new URL('../../socket-server/package.json', import.meta.url))('socket.io')
const http = createServer()
const io = new Server(http)
const session = { id: 'fixture', kind: 'main', title: '主聊天', agentStatus: 'stopped', createdAt: 1, updatedAt: 1 }
const text = '你好！我可以帮你写代码、整理文件、操作浏览器，也能在任务完成后核对结果。'
const chat = { id: 'a', type: 'chat', sender: 'assistant', messageType: 'text', timestamp: 3000, content: text,
  stream: { model: 'anthropic/k3.2-flash', firstAt: 2000, firstTokens: 14, tokens: 73 } }
const usage = { id: 'r', type: 'usageReport', timestamp: 4000, model: 'k3.2-flash', input: 1234, output: 81,
  cacheRead: 300, cacheWrite: 0, costUsd: 0, noRender: true }
const history = [{ ...chat, id: 'u', sender: 'user', timestamp: 100, content: '你好，你能帮我做什么？', stream: undefined },
  { id: 'running', type: 'statusUpdate', agentStatus: 'running', timestamp: 500 }, chat, usage,
  { id: 'done', type: 'statusUpdate', agentStatus: 'stopped', timestamp: 4050 }]
io.on('connection', socket => {
  socket.on('list_sessions', (_, ack) => ack([session]))
  socket.on('join_session', (_, ack) => ack({ sessionId: session.id, session, events: history }))
})
http.listen(18442, '127.0.0.1')
await once(http, 'listening')
const browser = await chromium.launch({ channel: 'chrome' })
try {
  for (const [width, scheme] of [[1360, 'light'], [375, 'dark']]) {
    const page = await browser.newPage({ viewport: { width, height: 800 }, colorScheme: scheme, permissions: ['clipboard-read','clipboard-write'] })
    page.setDefaultTimeout(5000)
    const errors = []
    page.on('pageerror', err => errors.push(err.message))
    await page.addInitScript(() => localStorage.setItem('cassia-lang', 'zh'))
    await page.goto('http://127.0.0.1:18441/')
    await page.locator('.reply-speed').waitFor()
    assert.match(await page.locator('.reply-speed').innerText(), /59\.0 t\/s/)
    assert.match(await page.locator('.reply-output').innerText(), /81/)
    const row = page.locator('.row.assistant').first()
    if (process.env.ARTIFACT_DIR) await row.screenshot({ path: process.env.ARTIFACT_DIR + '/reply-' + width + '.png' })
    await page.locator('.reply-stats summary').click()
    assert.match(await page.locator('.reply-details').innerText(), /1,234/)
    await page.locator('.reply-copy').click()
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), text)
    await page.locator('.reply-stats summary').click()
    io.emit('event', { sessionId: session.id, event: { ...chat, id: 'b', timestamp: 5000, content: 'x'.repeat(100001), stream: undefined } })
    await page.locator('.reply-plain summary').waitFor()
    assert.ok(await page.locator('.reply-head').evaluateAll(nodes => nodes.every(n => n.scrollWidth <= n.clientWidth + 1)))
    assert.deepEqual(errors, [])
    await page.close()
    console.log('PASS', width, scheme, 'rate, tokens, details, clipboard, long content, no overflow')
  }
} finally {
  await browser.close()
  io.close()
}
