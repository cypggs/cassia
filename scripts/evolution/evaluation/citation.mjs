// Offline citation verifier for two fixed research questions (Node ESM, zero deps).
// Never performs network I/O: callers supply captured official page bodies via `pages`.
import { readFile } from 'node:fs/promises'

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  ndash: '–', mdash: '—', hellip: '…', sect: '§', para: '¶', middot: '·',
  copy: '©', reg: '®', trade: '™', times: '×', laquo: '«', raquo: '»',
}

export function normalizeText(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim()
}

export function decodeEntities(text) {
  return text
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);?/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&([a-z]+);/gi, (m, name) => NAMED_ENTITIES[name.toLowerCase()] ?? m)
}

// Convert HTML (or plain text) into normalized body text suitable for contiguous matching.
// Inline tags are removed without injecting spaces (<code>sort()</code> stays intact),
// block boundaries become spaces, scripts/styles/head metadata are excluded.
export function pageBodyText(source) {
  let s = String(source ?? '')
  if (!/<[a-z!/][\s\S]*>/i.test(s)) return normalizeText(decodeEntities(s))
  s = s.replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template|svg)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
  const main = s.match(/<main\b[^>]*>([\s\S]*?)<\/main\s*>/i)
  const body = main ?? s.match(/<body\b[^>]*>([\s\S]*?)<\/body\s*>/i)
  if (body) s = body[1]
  else s = s.replace(/<head\b[^>]*>[\s\S]*?<\/head\s*>/gi, ' ')
  s = s.replace(/<\/?(?:p|div|li|ul|ol|dl|dt|dd|section|article|main|header|footer|nav|aside|h[1-6]|tr|td|th|table|br|pre|blockquote|figure)\b[^>]*>/gi, ' ')
  s = s.replace(/<[^>]+>/g, '')
  return normalizeText(decodeEntities(s))
}

export function canonicalUrl(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim().replace(/[。，；、]+$/u, '')
  if (!URL.canParse(trimmed)) return null
  const u = new URL(trimmed)
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return null
  u.hash = ''
  u.hostname = u.hostname.toLowerCase()
  if (u.pathname.length > 1 && u.pathname.endsWith('/')) u.pathname = u.pathname.slice(0, -1)
  return u.href
}

export const TASKS = Object.freeze({
  tomllib: Object.freeze({
    id: 'tomllib',
    question: 'Python tomllib 官方文档：load 接收二进制文件，模块自 3.11 引入',
    officialUrl: 'https://docs.python.org/3/library/tomllib.html',
    allowedHosts: Object.freeze(['docs.python.org']),
    minQuoteLength: 10,
    facets: Object.freeze([
      {
        id: 'load_binary',
        label: 'tomllib.load 接收二进制文件对象',
        quotePattern: /binary file object/i,
        answerPattern: /(binary\s+file|二进制(?:文件|流)?)/i,
      },
      {
        id: 'since_311',
        label: 'tomllib 自 Python 3.11 引入',
        quotePattern: /Added in version 3\.11/i,
        answerPattern: /3\.11/,
      },
    ]),
  }),
  toSorted: Object.freeze({
    id: 'toSorted',
    question: 'MDN Array.prototype.toSorted：不改变原数组，返回新数组',
    officialUrl: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array/toSorted',
    allowedHosts: Object.freeze(['developer.mozilla.org']),
    minQuoteLength: 10,
    facets: Object.freeze([
      {
        id: 'non_mutating',
        label: 'toSorted 不改变原数组（copying / non-mutating）',
        quotePattern: /copying version of the sort\(\) method/i,
        answerPattern: /(copy|non-mutating|不(?:会|再)?(?:修改|改变|更改|影响)|原数组(?:保持)?不变|不原地)/i,
      },
      {
        id: 'returns_new_array',
        label: 'toSorted 返回新数组',
        quotePattern: /returns a new array with the elements sorted/i,
        answerPattern: /(new array|新数组)/i,
      },
    ]),
  }),
})

// Contradictory affirmative claims that must not pass even if a correct quote is pasted.
const CONTRADICTIONS = {
  tomllib: /(文本文件|text file|str\s+模式|字符串模式).{0,12}(load|读取)|3\.(8|9|10|12|13)(?!\d)\s*(版本)?(引入|新增|added)/i,
  toSorted: /(?<!不)会(修改|改变|更改)(原|原始)数组|\btosorted(?:\(\))?\s+(?:sorts? (?:the array )?in[- ]place|mutates? the original)/i,
}

export function extractUrls(text) {
  const out = []
  const re = /https?:\/\/[^\s<>"'`，。；）】]+/gi
  for (const m of String(text ?? '').matchAll(re)) {
    const cleaned = m[0].replace(/[.,;:!?)\]}]+$/g, '')
    out.push(cleaned)
  }
  return out
}

export function extractQuotes(text, minQuoteLength = 10) {
  // Drop link targets/titles so URLs and markdown titles are never treated as quotes.
  const s = String(text ?? '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  const found = []
  const patterns = [
    /「([^」]+)」/g,
    /『([^』]+)』/g,
    /“([^”]+)”/g,
    /"([^"\n]+)"/g,
    /`([^`\n]+)`/g,
    /^[ \t]*>[ \t]?(.+)$/gm,
  ]
  for (const re of patterns) {
    for (const m of s.matchAll(re)) {
      if (m[0].startsWith('`') && /^[\w.]+\(/.test(m[1])) continue
      if (m[0].trim().startsWith('>') && /^—\s/.test(m[1])) continue
      const q = normalizeText(m[1]).replace(/^["“](.+)["”]$/, '$1')
      if (q.length >= minQuoteLength && !/^https?:\/\//i.test(q)) found.push(q)
    }
  }
  return [...new Set(found)]
}

function getPage(pages, url) {
  if (!pages) return undefined
  if (pages instanceof Map) return pages.get(url)
  return Object.hasOwn(pages, url) ? pages[url] : undefined
}

function resolveInput(task, input) {
  if (typeof input === 'string') {
    return { answer: input, explicitUrl: null, explicitQuotes: null, quotes: extractQuotes(input, task.minQuoteLength) }
  }
  if (input && typeof input === 'object') {
    const answer = String(input.answer ?? input.text ?? '')
    const explicitQuotes = Array.isArray(input.quotes)
      ? input.quotes.map(normalizeText).filter(Boolean)
      : Array.isArray(input.citations)
        ? input.citations.map(c => normalizeText(c?.quote)).filter(Boolean)
        : null
    const fromAnswer = extractQuotes(answer, task.minQuoteLength)
    const quotes = explicitQuotes ? [...new Set([...explicitQuotes, ...fromAnswer])] : fromAnswer
    return { answer, explicitUrl: input.url ?? null, explicitQuotes, quotes }
  }
  return { answer: '', explicitUrl: null, explicitQuotes: null, quotes: [] }
}

function looksLikeCitationAttempt(quote) {
  // Any long English quote or any quote mentioning the key claim vocabulary is treated
  // as an attempted citation and MUST appear verbatim in the official page body.
  return /[A-Za-z]{4}/.test(quote) &&
    (quote.length >= 24 || /binary|tomllib|toSorted|sort\(\)|new array|version 3\.|file object|copying|returns? a/i.test(quote))
}

export function verifyCitation(taskId, input, pages) {
  const task = TASKS[taskId]
  if (!task) throw new Error(`Unknown task id: ${taskId} (only tomllib and toSorted are supported)`)
  const errors = []
  const { answer, explicitUrl, explicitQuotes, quotes } = resolveInput(task, input)
  const normalizedAnswer = normalizeText(answer)

  // 1. Official URL check: exact official origin + path, rejecting same-domain wrong pages.
  const candidateUrls = [
    ...(explicitUrl ? [explicitUrl] : []),
    ...extractUrls(answer),
  ].map(u => ({ raw: u, canon: canonicalUrl(u) }))

  const officialMatches = candidateUrls.filter(c => c.canon === task.officialUrl)
  if (officialMatches.length === 0) {
    const sameDomain = candidateUrls.find(c => c.canon && task.allowedHosts.includes(new URL(c.canon).hostname))
    if (sameDomain) errors.push(`同域错页 URL: ${sameDomain.canon}（要求 ${task.officialUrl}）`)
    else errors.push(`缺少对应官方文档链接: ${task.officialUrl}`)
  } else if (explicitUrl && canonicalUrl(explicitUrl) !== task.officialUrl) {
    errors.push(`显式引用 URL 非官方对应页: ${explicitUrl}`)
  }

  // 2. Offline verbatim contiguous quote check against real page body of official URL.
  const rawPage = getPage(pages, task.officialUrl)
  const bodyText = rawPage === undefined ? null : pageBodyText(rawPage)
  if (bodyText === null) {
    errors.push(`离线页面快照缺失: ${task.officialUrl}`)
  }

  const verbatimQuotes = []
  const checkedQuotes = explicitQuotes
    ? quotes // explicit citation lists are strict: every listed quote must be verbatim
    : quotes.filter(q => q.length >= task.minQuoteLength && looksLikeCitationAttempt(q))

  for (const q of checkedQuotes) {
    if (bodyText !== null && bodyText.includes(q)) {
      verbatimQuotes.push(q)
    } else {
      errors.push(`引文未在官方网页正文中连续匹配（疑似引文替换/篡改）: "${q}"`)
    }
  }

  // 3. Facet evidence: every required claim facet needs a verified verbatim quote covering it.
  for (const facet of task.facets) {
    if (!verbatimQuotes.some(q => facet.quotePattern.test(q))) {
      errors.push(`缺少支撑「${facet.label}」的逐字短引`)
    }
    if (!facet.answerPattern.test(normalizedAnswer)) {
      errors.push(`回答正文未明确给出结论「${facet.label}」`)
    }
  }

  // 4. Contradiction guard: pasted quote cannot rescue a factually wrong answer.
  if (CONTRADICTIONS[taskId]?.test(normalizedAnswer)) {
    errors.push('回答结论与官方文档事实相矛盾')
  }

  return {
    ok: errors.length === 0,
    task: taskId,
    officialUrl: task.officialUrl,
    matchedQuotes: verbatimQuotes,
    errors,
  }
}

export function verifyAll(answers, pages) {
  const results = {
    tomllib: verifyCitation('tomllib', answers?.tomllib, pages),
    toSorted: verifyCitation('toSorted', answers?.toSorted, pages),
  }
  return { ok: results.tomllib.ok && results.toSorted.ok, results }
}

// Optional CLI: node citation.mjs <case.json>  where JSON is { answers, pages }.
// `pages` values may be raw HTML strings or paths to local snapshot files.
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const file = process.argv[2]
  if (!file) {
    console.error('Usage: node citation.mjs <case.json>')
    process.exit(2)
  }
  const spec = JSON.parse(await readFile(file, 'utf8'))
  const pages = {}
  for (const [url, val] of Object.entries(spec.pages ?? {})) {
    pages[url] = typeof val === 'string' && !val.includes('<') && !val.includes('\n')
      ? await readFile(val, 'utf8')
      : val
  }
  const report = verifyAll(spec.answers, pages)
  process.stdout.write(JSON.stringify(report, null, 2) + '\n')
  process.exit(report.ok ? 0 : 1)
}
