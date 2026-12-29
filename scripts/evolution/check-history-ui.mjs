// Read-only test-site check. No prompts, session names, message text or ids in results.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE || 'playwright-core')
const browser = await chromium.launch({ channel: 'chrome' })
try {
  for (const width of [1360, 375]) {
    const page = await browser.newPage({ viewport: { width, height: 820 } })
    const samples = []
    const errors = []
    page.on('pageerror', error => errors.push(error.name))
    page.setDefaultTimeout(12000)
    await page.addInitScript(() => {
      const times = window.historyMeasurement = { bytes: 0, frame: 0 }
      const Original = window.WebSocket
      window.WebSocket = new Proxy(Original, {
        construct(target, args) {
          const socket = new target(...args)
          if (!socket.url.includes('/socket.io/')) return socket
          socket.addEventListener('message', ({ data }) => {
            if (typeof data !== 'string' || times.bytes || !data.startsWith('43') || !data.includes('"events":[')) return
            const started = performance.now()
            times.bytes = new Blob([data]).size
            requestAnimationFrame(() => requestAnimationFrame(() => {
              times.frame = Math.round(performance.now() - started)
            }))
          })
          return socket
        }
      })
    })
    for (let i = 0; i < 3; i++) {
      await page.goto('https://cassiatest.cypggs.com/', { waitUntil: 'domcontentloaded' })
      await page.locator('.reply-head').last().waitFor()
      await page.waitForFunction(() => window.historyMeasurement.frame > 0)
      samples.push(await page.evaluate(() => ({
        ...window.historyMeasurement,
        nodes: document.querySelectorAll('.timeline *').length,
        rows: document.querySelectorAll('.timeline .row').length,
      })))
    }
    const earlier = await page.locator('.timeline-earlier').count()
    await page.keyboard.press('Control+f')
    if (earlier) await page.locator('.timeline-earlier').waitFor({ state: 'detached' })
    const rows = await page.locator('.timeline .row').count()
    const groups = await page.locator('.tool-group').count()
    const unsafe = await page.locator('.tool-group .error,.tool-group .running,.tool-group .approval').count()
    assert.equal(unsafe, 0)
    if (earlier) assert.ok(rows > samples.at(-1).rows)
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({ width, samples, rows, groups, medianFrameMs: samples.map(v => v.frame).sort((a,b) => a-b)[1] }))
    await page.close()
  }
} finally {
  await browser.close()
}
