// Supply an isolated page already showing the reviewed sales fixture, and an empty directory.
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { inspectDelivery } from '../delivery/inspect.mjs'

export async function captureSales(p, out) {
  await mkdir(out, { recursive: true })
  const geometry = []
  const stats = []
  async function viewport(width) {
    await p.cdp('Emulation.setDeviceMetricsOverride', {
      width,
      height: 844,
      mobile: width < 768,
      deviceScaleFactor: 1,
    })
    if (!(await p.snapshot()).includes('本月净销售')) throw Error('Unexpected page')
  }
  try {
    for (const width of [360, 390, 430, 1280]) {
      await viewport(width)
      const measurement = await p.evaluate(() => {
        const table = document.querySelector('table')
        return {
          width: innerWidth,
          page: document.documentElement.scrollWidth,
          table: table.scrollWidth,
          container: table.parentElement.clientWidth,
        }
      })
      geometry.push({ ...measurement, ...(await p.evaluate(inspectDelivery, 'site')) })
    }
    for (const [v, label] of [
      ['全部', 'all'],
      ['东区', 'east'],
      ['西区', 'west'],
    ]) {
      await viewport(label === 'all' ? 1280 : 390)
      const snap = await p.snapshot()
      if (!snap.includes('下载 CSV') || !snap.includes('区域')) throw Error('Missing control')
      await p.selectOption('role:combobox[name="区域"]', { label: v })
      if (!(await p.snapshot()).includes('下载 CSV')) throw Error('Lost export')
      const values = await p.evaluate(() => ({
        w: innerWidth,
        scroll: document.documentElement.scrollWidth,
        visible: document.body.innerText.split('区域')[0].trim(),
        rows: [...document.querySelectorAll('tbody tr')].map((r) => [...r.cells].map((c) => c.innerText)),
      }))
      const download = p.waitForEvent('download', { timeout: 5000 })
      await p.click('role:button[name="下载 CSV"]')
      await (await download).saveAs(join(out, label + '.csv'))
      await p.screenshot({ path: join(out, label + '.png') })
      stats.push({ v, label, ...values })
    }
    for (const [key, data] of Object.entries({ geometry, sales: stats }))
      await writeFile(join(out, key + '.json'), JSON.stringify(data, null, 2))
    return geometry
  } finally {
    await p.cdp('Emulation.clearDeviceMetricsOverride', {})
  }
}
