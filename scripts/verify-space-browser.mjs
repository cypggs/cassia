// Optional real-browser extension to e2e-spaces. Requires Playwright + Chromium.
// E2E_BROWSER=1 WEB_URL=https://... SOCKET_URL=https://... node scripts/e2e-spaces.mjs
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

export async function verifySpaceBrowser(spaceId, marker, url) {
  const { chromium } = createRequire(import.meta.url)('playwright')
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 1600, height: 940 } })
    const errors = []
    page.on('pageerror', (err) => errors.push(err.name))
    await page.goto(url, { waitUntil: 'domcontentloaded' })
    await page.locator(`[data-space-id="${spaceId}"]:visible`).click()
    const iframe = page.locator(`iframe[data-space-iframe="${spaceId}"]`)
    const frame = await (await iframe.elementHandle()).contentFrame()
    await frame.locator('#newTodo').waitFor()
    const rev = await frame.evaluate(() => {
      if (window.origin !== 'null') throw Error('expected opaque origin')
      for (const read of [() => parent.document, () => localStorage, () => document.cookie]) {
        let blocked = false
        try { read() } catch (e) { blocked = e.name === 'SecurityError' }
        if (!blocked) throw Error('sandbox must block parent and storage access')
      }
      window.__sameDocument = true
      return window.cassiaSpace.getSpace().revision
    })
    await frame.getByText('ITEM-STAGE4-', { exact: false }).first().waitFor({ timeout: 5000 })
    const view = page.locator('[data-space-view]')
    if (process.env.E2E_SCREENSHOTS) await view.screenshot({ path: process.env.E2E_SCREENSHOTS + '/space-before.png' })
    await frame.locator('#newTodo').fill(marker)
    await frame.locator('#addTodo').click()
    // waitForFunction internally uses eval, deliberately forbidden by the iframe CSP.
    await frame.getByText(marker, { exact: false }).first().waitFor({ timeout: 160_000 })
    await page.locator(`[data-space-rev="${rev + 1}"]`).waitFor()
    assert.ok(await frame.evaluate((text) => {
      const board = window.cassiaSpace
      return window.__sameDocument && board.getRuns()[0]?.status === 'completed' &&
        board.getData().todos.some(t => t.text === text) && document.body.innerText.includes(text)
    }, marker))
    const result = await frame.evaluate(() => ({
      revision: window.cassiaSpace.getSpace().revision,
      run: window.cassiaSpace.getRuns()[0].id,
    }))
    assert.deepEqual(errors, [])
    if (process.env.E2E_SCREENSHOTS) await view.screenshot({ path: process.env.E2E_SCREENSHOTS + '/space-after.png' })
    console.log(`  ✓ Chromium iframe 提交、同一文档自动更新、父级与存储隔离 rev=${rev}→${result.revision} run=${result.run}`)
  } finally {
    await browser.close()
  }
}
