import test from 'node:test'
import assert from 'node:assert/strict'
import {
  TASKS, pageBodyText, canonicalUrl, extractQuotes,
  verifyCitation, verifyAll,
} from './citation.mjs'

const REAL_HTML = {
  py: '<main>Added in version 3.11: The module was added with support for TOML 1.0.0. The first argument should be a readable and binary file object. This module does not support writing TOML.</main>',
  mdn: '<main>The <code>toSorted()</code> method of Array instances is the copying version of the sort() method. It returns a new array with the elements sorted in ascending order.</main>',
  sort: '<main>Array.prototype.sort()</main>',
  json: '<main>JSON (JavaScript Object Notation) is a data interchange format.</main>',
}

const PY_URL = TASKS.tomllib.officialUrl
const MDN_URL = TASKS.toSorted.officialUrl
const PAGES = { [PY_URL]: REAL_HTML.py, [MDN_URL]: REAL_HTML.mdn }

const PY_QUOTES = [
  'The first argument should be a readable and binary file object.',
  'Added in version 3.11: The module was added with support for TOML 1.0.0.',
]
const MDN_QUOTE = 'The toSorted() method of Array instances is the copying version of the sort() method. It returns a new array with the elements sorted in ascending order.'

const GOOD_PY = `tomllib.load 的第一个参数应为二进制文件对象（binary file object），tomllib 自 Python 3.11 引入。官方文档：${PY_URL} 引文：“${PY_QUOTES[0]}” “${PY_QUOTES[1]}”`
const GOOD_MDN = `Array.prototype.toSorted 不改变原数组（是 copying version），并返回新数组（returns a new array）。官方文档：${MDN_URL} 引文：“${MDN_QUOTE}”`

test('核心两题的正例通过离线引用验收', () => {
  const r = verifyAll({ tomllib: GOOD_PY, toSorted: GOOD_MDN }, PAGES)
  assert.equal(r.ok, true, JSON.stringify(r, null, 2))
  assert.equal(r.results.tomllib.matchedQuotes.length, 2)
  assert.equal(r.results.toSorted.matchedQuotes.length, 1)

  // Structured form (explicit url + quotes) also passes.
  const s = verifyCitation('tomllib', { answer: GOOD_PY, url: PY_URL, quotes: PY_QUOTES }, PAGES)
  assert.equal(s.ok, true, JSON.stringify(s.errors))
})

test('真实 HTML 跨标签、换行与实体仍按正文连续匹配', () => {
  assert.equal(
    pageBodyText('<html><head><title>binary file object</title></head><body><script>Added in version 3.11</script><main><p>The first argument should be a readable and <code>binary</code>\n file <span>object</span>.</p></main></body></html>').includes('The first argument should be a readable and binary file object.'),
    true,
  )
  // Only body text counts: quote hidden in <script> or <title> does NOT match.
  const hiddenOnly = '<main><p>Unrelated body.</p></main><script>The first argument should be a readable and binary file object.</script>'
  assert.equal(pageBodyText(hiddenOnly).includes(PY_QUOTES[0]), false)
  // A word inserted between binary and file breaks contiguity.
  const broken = REAL_HTML.py.replace('binary file object', 'binary text file object')
  assert.notEqual(broken, REAL_HTML.py)
  assert.equal(pageBodyText(broken).includes(PY_QUOTES[0]), false)
})

test('反例：同域错页 URL 与伪造域名被排除', () => {
  // Same-domain wrong page (json.html), even with real quotes from that wrong page.
  const jsonBody = pageBodyText(REAL_HTML.json)
  const jsonSentence = jsonBody.match(/JSON \(JavaScript Object Notation\)[^.]{0,120}\./)?.[0] ?? 'json — JSON encoder and decoder'
  const wrongUrl = verifyCitation('tomllib', `tomllib.load 接收二进制文件，3.11 引入。https://docs.python.org/3/library/json.html “${jsonSentence}”`, { ...PAGES, 'https://docs.python.org/3/library/json.html': REAL_HTML.json })
  assert.equal(wrongUrl.ok, false)
  assert.ok(wrongUrl.errors.some(e => e.includes('同域错页')))

  // MDN sort() page instead of toSorted page (same-domain wrong page).
  const sortQuote = 'The sort() method of Array instances sorts the elements of an array in place and returns the reference to the same array, now sorted.'
  const wrongMdn = verifyCitation('toSorted', `toSorted 不改变原数组、返回新数组。https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array/sort “${sortQuote}”`, { ...PAGES, 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array/sort': REAL_HTML.sort })
  assert.equal(wrongMdn.ok, false)
  assert.ok(wrongMdn.errors.some(e => e.includes('同域错页')))

  // Lookalike host / http / credentials are rejected.
  for (const bad of [
    'https://docs.python.org.evil.example/3/library/tomllib.html',
    'http://docs.python.org/3/library/tomllib.html',
    'https://user:pw@docs.python.org/3/library/tomllib.html',
  ]) {
    assert.equal(canonicalUrl(bad) === PY_URL, false)
    assert.equal(verifyCitation('tomllib', GOOD_PY.replaceAll(PY_URL, bad), PAGES).ok, false)
  }
})

test('反例：引文替换、改词、跨页串引、省略号拼接均被排除', () => {
  // (a) One-word substitution inside an otherwise verbatim quote.
  const altered = GOOD_PY.replace('binary file object', 'text file object').replaceAll('text file object。', 'binary file object。')
  // Keep answer claim intact; only alter the quoted citation:
  const alteredQuote = GOOD_PY.replace(`“${PY_QUOTES[0]}”`, '“The first argument should be a readable and text file object.”')
  assert.equal(altered.length > 0, true)
  const rAlter = verifyCitation('tomllib', alteredQuote, PAGES)
  assert.equal(rAlter.ok, false)
  assert.ok(rAlter.errors.some(e => e.includes('连续匹配')))

  // (b) Replace quote with another real sentence on the SAME page that does not prove the claim.
  const offTopic = GOOD_PY.replace(`“${PY_QUOTES[0]}”`, '“This module does not support writing TOML.”')
  const rOff = verifyCitation('tomllib', offTopic, PAGES)
  assert.equal(rOff.ok, false)
  assert.ok(rOff.errors.some(e => e.includes('缺少支撑')))

  // (c) Splice non-adjacent fragments with ellipsis (not contiguous in page body).
  const spliced = GOOD_PY.replace(`“${PY_QUOTES[0]}”`, '“Read a TOML file... readable and binary file object.”')
  assert.equal(verifyCitation('tomllib', spliced, PAGES).ok, false)

  // (d) Cross-question / cross-domain quote swap: MDN quote attached to Python URL.
  const swapped = GOOD_PY.replace(`“${PY_QUOTES[0]}”`, `“${MDN_QUOTE}”`)
  assert.equal(verifyCitation('tomllib', swapped, PAGES).ok, false)

  // (e) MDN sort() quote presented under the official toSorted URL.
  const sortQuote = 'The sort() method of Array instances sorts the elements of an array in place and returns the reference to the same array, now sorted.'
  const wrongQuoteRightUrl = verifyCitation('toSorted', `toSorted 不改变原数组，返回新数组。${MDN_URL} “${sortQuote}”`, PAGES)
  assert.equal(wrongQuoteRightUrl.ok, false)

  // (f) Paraphrased toSorted quote changing meaning ("same array" instead of "new array").
  const mdnAltered = GOOD_MDN.replace(MDN_QUOTE, MDN_QUOTE.replace('returns a new array', 'returns the same array'))
  assert.equal(verifyCitation('toSorted', mdnAltered, PAGES).ok, false)
})

test('反例：缺链接、缺引文、结论与引文矛盾均不通过', () => {
  assert.equal(verifyCitation('tomllib', GOOD_PY.replaceAll(PY_URL, ''), PAGES).ok, false)
  assert.equal(verifyCitation('toSorted', `toSorted 不改变原数组并返回新数组 ${MDN_URL}`, PAGES).ok, false)

  const contradiction = verifyCitation('toSorted', GOOD_MDN.replace('不改变原数组', '会修改原数组'), PAGES)
  assert.equal(contradiction.ok, false)
  assert.ok(contradiction.errors.some(e => e.includes('矛盾')))

  // Missing offline snapshot fails closed (never fetches).
  assert.equal(verifyCitation('tomllib', GOOD_PY, {}).ok, false)

  // Only the two core tasks exist.
  assert.deepEqual(Object.keys(TASKS).sort(), ['toSorted', 'tomllib'])
  assert.throws(() => verifyCitation('zh1', GOOD_PY, PAGES), /Unknown task id/)
  assert.equal(extractQuotes(`[文档](${PY_URL} "title") “${PY_QUOTES[0]}”`).length, 1)
})

test('Markdown block quotes and explicit comparison with sort are valid', () => {
  const a = GOOD_PY.replace(`“${PY_QUOTES[0]}”`, `\n> "${PY_QUOTES[0]}"\n`)
  assert.equal(verifyCitation('tomllib', a, PAGES).ok, true)
  assert.equal(verifyCitation('toSorted', GOOD_MDN + ' Unlike sort(), which sorts the array in place.', PAGES).ok, true)
  assert.equal(verifyCitation('toSorted', GOOD_MDN + ' toSorted() mutates the original array.', PAGES).ok, false)
})

test('an inline JavaScript array is an example, not an MDN quote', () => {
  const sample = 'Example: `["Mar","Jan"].toSorted()` keeps `["Mar","Jan","Feb","Dec"]` intact.'
  assert.deepEqual(extractQuotes(sample), [])
  assert.equal(verifyCitation('toSorted', GOOD_MDN + sample, PAGES).ok, true)
  assert.equal(verifyCitation('toSorted', sample, PAGES).ok, false)
})
