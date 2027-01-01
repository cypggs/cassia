import type { InsightTrace, Step } from '../../shared/src/insights.js'

// The trace gets counters and enum values only. Never serialize these ephemeral excerpts.
export type Reading = { step: Step; url: string; body: string }
const normalize = (s: string) => s.replace(/\s+/g, ' ').trim()
export function observeSearch(step: Step, output: unknown): Reading | undefined {
  if (typeof output !== 'string' || output.length > 96000) return
  try {
    if (step.name === 'web_fetch' && step.state === 'ok') {
      const { url, text, truncated } = JSON.parse(output)
      if (
        typeof url !== 'string' ||
        !url.startsWith('https://') ||
        typeof text !== 'string' ||
        text.length > 12000
      )
        return
      step.page = { chars: text.length, truncated: truncated === true }
      return { step, url, body: normalize(text) }
    }
    if (step.name !== 'web_search') return
    const data = JSON.parse(output.replace(/^Search unavailable\. Try the browser\. /, ''))
    const attempts = step.state === 'error' ? data : data?.attempts
    if (!Array.isArray(attempts) || !attempts.length || attempts.length > 2) return
    if (attempts.some((a) => !['keenable', 'exa'].includes(a?.provider))) return
    const count = Array.isArray(data?.hits) ? data.hits.length : 0
    if (count > 5 || (step.state === 'ok' && !Array.isArray(data.hits))) return
    step.search = {
      count,
      provider: attempts.at(-1).provider,
      fallback: attempts.length > 1,
      quota: attempts.some((a) => a.reason === 'quota'),
      timeout: attempts.some((a) => a.reason === 'timeout'),
    }
  } catch {
    /* older or incomplete event */
  }
}

export function checkExcerpts(pages: Reading[], answer: string) {
  const prose = answer.slice(0, 16000).replace(/`{3}[\s\S]*?`{3}|`[^`\n]+`/g, ' ')
  const quotes = [...prose.matchAll(/["“]([^"”\n]{12,300})["”]/g)].map((m) => normalize(m[1]))
  const urls = new Set((answer.match(/https:\/\/[^\s"<>）)\]]+/g) ?? []).map((x) => x.replace(/[.,。，；]+$/, '')))
  const cited = pages.filter((p) => urls.has(p.url))
  // Attribute a quote only when its source is unambiguous.
  if (cited.length !== 1 || urls.size !== 1 || !quotes.length) return
  const { step, body } = cited[0]
  if (step.page)
    step.page.quotes = { checked: quotes.length, matched: quotes.filter((q) => body.includes(q)).length }
}

export function searchEvidence(traces: InsightTrace[]) {
  const m = {
    searches: 0,
    observed: 0,
    empty: 0,
    failed: 0,
    fallback: 0,
    recovered: 0,
    quota: 0,
    timeout: 0,
    repeated: 0,
    reads: 0,
    readFailures: 0,
    checked: 0,
    matched: 0,
    ms: 0,
  }
  for (const t of traces) {
    if (t.policy || t.dropped || !['ended', 'failed'].includes(t.state)) continue
    for (const s of t.steps) {
      if (s.state !== 'ok' && s.state !== 'error') continue
      if (s.name === 'web_search') {
        m.searches++
        if (s.repeatOf != null) m.repeated++
        if (s.state === 'error') m.failed++
        if (!s.search) continue
        m.observed++
        m.ms += s.runtimeMs ?? Math.max(0, (s.end ?? s.at) - s.at)
        if (s.search.fallback) m.fallback++
        if (s.search.fallback && s.search.count && s.state === 'ok') m.recovered++
        if (s.search.quota) m.quota++
        if (s.search.timeout) m.timeout++
        if (!s.search.count && s.state === 'ok') m.empty++
      } else if (s.name === 'web_fetch') {
        m.reads++
        if (s.state === 'error') m.readFailures++
        m.checked += s.page?.quotes?.checked ?? 0
        m.matched += s.page?.quotes?.matched ?? 0
      }
    }
  }
  return m
}
