// Runs in a short-lived process without Pi credentials or user configuration.
import { keenable, exa } from './providers.mjs'

export async function search(query, providers = { keenable, exa }) {
  const attempts = []
  const deadline = Date.now() + 13000
  for (const [provider, run] of Object.entries(providers)) {
    const start = Date.now()
    let reason = 'empty'
    try {
      const signal = AbortSignal.timeout(attempts.length ? Math.max(1,deadline - Date.now()) : 6500)
      const { results } = await Promise.race([
        run(query, { numResults: 5, signal }),
        new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
      ])
      const seen = new Set()
      const hits = []
      for (const { title, url, snippet } of results) {
        if (typeof url !== 'string' || url.length > 1024 || !URL.canParse(url)) continue
        const link = new URL(url)
        if (!/^https?:$/.test(link.protocol) || link.username || link.password || seen.has(link.href)) continue
        seen.add(link.href)
        hits.push({ title: String(title || '').slice(0, 150), url: link.href, snippet: String(snippet || '').slice(0, 360) })
        if (hits.length === 5) break
      }
      if (hits.length) {
        attempts.push({ provider, ms: Date.now() - start, count: hits.length })
        return { hits, attempts }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : ''
      reason = /rate limit|429/i.test(message) ? 'quota' :
        /timeout|abort/i.test(message) ? 'timeout' : 'unavailable'
    }
    attempts.push({ provider, ms: Date.now() - start, reason })
  }
  return { hits: [], attempts }
}

if (process.argv[2] === '--stdin') {
  let query = ''
  for await (const chunk of process.stdin.setEncoding('utf8')) query += chunk
  process.stdout.write(JSON.stringify(await search(query)), () => process.exit(0))
}
