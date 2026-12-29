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
let lists = 0
let finishJoin
io.on('connection', socket => {
  socket.on('search_messages', (_, ack) => ack([{ sessionId: session.id, sessionKind: 'main',
    sessionTitle: '主聊天', eventId: 'past-0', timestamp: 1, snippet: '旧记录' }]))
  socket.on('list_sessions', (_, ack) => { lists++; ack([session]) })
  socket.on('join_session', ({ sessionId }, ack) => {
    if (sessionId === 'late') {
      finishJoin = () => ack({ sessionId, session: { ...session, id: sessionId, kind: 'side' },
        events: [{ ...chat, id: 'stale' }] })
    } else ack({ sessionId: session.id, session, events: history })
  })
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
    await page.waitForTimeout(200)
    const baseline = lists
    const emit = event => io.emit('event', { sessionId: session.id, event })
    const gap = () => page.locator('.timeline').evaluate(n => {
      const scroller = n.parentElement
      return Math.round(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop)
    })
    const chunk = i => ({ ...chat, id: 'stream', timestamp: 6000 + 20 * i,
      content: '逐段生成一条比较长的回答。\n\n'.repeat(i), stream: undefined })
    for (let i = 1; i <= 80; i++) emit(chunk(i))
    const current = page.locator('[data-event-id="stream"]')
    await current.locator('.reply-speed').waitFor()
    await page.waitForTimeout(700)
    const requests = lists - baseline
    const lag = await gap()
    await page.locator('.timeline').evaluate(n => { n.parentElement.scrollTop = 200 })
    await page.waitForTimeout(100)
    emit({ ...chat, id: 'next', timestamp: 8000, content: '下一条消息', stream: undefined })
    await page.waitForTimeout(800)
    const position = await page.locator('.timeline').evaluate(n => n.parentElement.scrollTop)
    console.log({ width, frames: 80, requests, lag, position })
    if (!process.env.MEASURE_BASELINE) {
      assert.equal(requests, 0)
      assert.ok(Math.abs(lag) < 3)
      assert.ok(Math.abs(position - 200) < 3)
      await page.locator('.timeline-latest').click()
      await page.waitForTimeout(500)
      assert.ok(Math.abs(await gap()) < 3)
    }
    io.emit('event', { sessionId: session.id, event: { ...chat, id: 'b', timestamp: 9000, content: 'x'.repeat(100001), stream: undefined } })
    await page.locator('.reply-plain summary').waitFor()
    assert.ok(await page.locator('.reply-head').evaluateAll(nodes => nodes.every(n => n.scrollWidth <= n.clientWidth + 1)))
    if (!process.env.MEASURE_BASELINE) {
      for (const [i, status] of ['success','success','success','error','success','success','running'].entries()) {
        emit({ id: 'tool-' + i, type: 'toolUsed', timestamp: 9500 + i, actionId: 'task-' + i,
          tool: 'terminal', status, message: { action: '执行命令', param: 'fixture-tool-' + i } })
      }
      await page.locator('.row.tool.running').waitFor()
      const group = page.locator('.tool-group')
      assert.equal(await group.count(), 1)
      assert.equal(await group.locator('.row.tool:visible').count(), 0)
      assert.equal(await page.locator('.row.tool.success:visible').count(), 2)
      assert.ok(await page.locator('.row.tool.error').isVisible())
      await group.locator('summary').click()
      assert.equal(await group.locator('.row.tool:visible').count(), 3)
      assert.equal(await group.evaluate(n => n.scrollWidth <= n.clientWidth + 1), true)
      console.log('PASS success-only tool group, running and error rows retained')
      emit({ ...chat, id: 'notice', timestamp: 10000, origin: { kind: 'side_summary', sourceSessionId: 'late' } })
      await page.locator('.bubble-origin.clickable').click()
      await page.locator('[data-event-id="notice"]').waitFor({ state: 'detached' })
      for (let i = 0; !finishJoin && i < 20; i++) await page.waitForTimeout(50)
      assert.ok(finishJoin)
      io.emit('session_deleted', { sessionId: 'late' })
      await page.locator('[data-event-id="a"]').waitFor()
      finishJoin()
      finishJoin = undefined
      await page.waitForTimeout(180)
      assert.equal(await page.locator('[data-event-id="stale"]').count(), 0)
    }
    if (!process.env.MEASURE_BASELINE) {
      const older = Array.from({length: 200}, (_, i) => ({ ...history[0], id: 'past-' + i,
        timestamp: i - 200, content: '旧记录 ' + i }))
      history.unshift(...older)
      await page.reload()
      await page.locator('.timeline-earlier').waitFor()
      await page.waitForTimeout(200)
      assert.equal(await page.locator('.timeline [data-event-id]').count(), 61)
      assert.ok(Math.abs(await gap()) < 3)
      const firstVisible = await page.locator('.timeline [data-event-id]').first().getAttribute('data-event-id')
      const node = page.locator('[data-event-id="' + firstVisible + '"]')
      const before = await node.evaluate(n => {
        n.closest('.timeline').parentElement.scrollTop = 50
        return n.getBoundingClientRect().top
      })
      await page.locator('[data-event-id="past-90"]').waitFor()
      const after = await node.evaluate(n => n.getBoundingClientRect().top)
      assert.ok(Math.abs(after - before) < 3, JSON.stringify({ before, after }))
      await page.keyboard.press('Control+f')
      await page.locator('[data-event-id="past-0"]').waitFor()
      assert.equal(await page.locator('.timeline [data-event-id]').count(), 202)
      if (width === 1360) {
        await page.reload()
        await page.locator('.timeline-earlier').waitFor()
        await page.locator('.side-search-input').fill('旧记录')
        await page.locator('.search-hit').click()
        await page.locator('[data-event-id="past-0"].hit-highlight').waitFor()
      }
      history.splice(0, older.length)
      console.log('PASS large history window, preserved reading anchor and full search', {before, after})
    }
    assert.deepEqual(errors, [])
    await page.close()
    console.log('PASS', width, scheme, 'rate, tokens, details, clipboard, long content, no overflow')
  }
} finally {
  await browser.close()
  io.close()
}
