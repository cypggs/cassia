import test from 'node:test'
import assert from 'node:assert/strict'
import {
  TASKS, pageBodyText, canonicalUrl, extractQuotes,
  verifyCitation, verifyAll,
} from './citation.mjs'

const REAL_HTML = {
  "py": "<main>\n<section id=\"module-tomllib\">\n<span id=\"tomllib-parse-toml-files\"></span><h1><code class=\"xref py py-mod docutils literal notranslate\"><span class=\"pre\">tomllib</span></code> — Parse TOML files<a class=\"headerlink\" href=\"#module-tomllib\" title=\"Link to this heading\">¶</a></h1>\n<p><strong>Source code:</strong> <a class=\"extlink-source reference external\" href=\"https://github.com/python/cpython/tree/3.15/Lib/tomllib\">Lib/tomllib</a></p>\n<hr class=\"docutils\" />\n<p>This module provides an interface for parsing TOML 1.1.0 (Tom’s Obvious Minimal\nLanguage, <a class=\"reference external\" href=\"https://toml.io/en/\">https://toml.io</a>). This module does not\nsupport writing TOML.</p>\n<div class=\"versionadded\">\n<p><span class=\"versionmodified added\">Added in version 3.11: </span>The module was added with support for TOML 1.0.0.</p>\n</div>\n<div class=\"versionchanged\">\n<p><span class=\"versionmodified changed\">Changed in version 3.15: </span>Added TOML 1.1.0 support.\nSee the <a class=\"reference internal\" href=\"../whatsnew/3.15.html#whatsnew315-tomllib-1-1-0\"><span class=\"std std-ref\">What’s New</span></a> for details.</p>\n</div>\n<div class=\"admonition warning\">\n<p class=\"admonition-title\">Warning</p>\n<p>Be cautious when parsing data from untrusted sources.\nA malicious TOML string may cause the decoder to consume considerable\nCPU and memory resources.\nLimiting the size of data to be parsed is recommended.</p>\n</div>\n<div class=\"admonition seealso\">\n<p class=\"admonition-title\">See also</p>\n<p>The <a class=\"extlink-pypi reference external\" href=\"https://pypi.org/project/tomli-w/\">Tomli-W package</a>\nis a TOML writer that can be used in conjunction with this module,\nproviding a write API familiar to users of the standard library\n<a class=\"reference internal\" href=\"marshal.html#module-marshal\" title=\"marshal: Convert Python objects to streams of bytes and back (with different constraints).\"><code class=\"xref py py-mod docutils literal notranslate\"><span class=\"pre\">marshal</span></code></a> and <a class=\"reference internal\" href=\"pickle.html#module-pickle\" title=\"pickle: Convert Python objects to streams of bytes and back.\"><code class=\"xref py py-mod docutils literal notranslate\"><span class=\"pre\">pickle</span></code></a> modules.</p>\n</div>\n<div class=\"admonition seealso\">\n<p class=\"admonition-title\">See also</p>\n<p>The <a class=\"extlink-pypi reference external\" href=\"https://pypi.org/project/tomlkit/\">TOML Kit package</a>\nis a style-preserving TOML library with both read and write capability.\nIt is a recommended replacement for this module for editing already\nexisting TOML files.</p>\n</div>\n<p>This module defines the following functions:</p>\n<dl class=\"py function\">\n<dt class=\"sig sig-object py\" id=\"tomllib.load\">\n<span class=\"sig-prename descclassname\"><span class=\"pre\">tomllib.</span></span><span class=\"sig-name descname\"><span class=\"pre\">load</span></span><span class=\"sig-paren\">(</span><em class=\"sig-param\"><span class=\"n\"><span class=\"pre\">fp</span></span></em>, <em class=\"sig-param\"><span class=\"positional-only-separator o\"><abbr title=\"Positional-only parameter separator (PEP 570)\"><span class=\"pre\">/</span></abbr></span></em>, <em class=\"sig-param\"><span class=\"keyword-only-separator o\"><abbr title=\"Keyword-only parameters separator (PEP 3102)\"><span class=\"pre\">*</span></abbr></span></em>, <em class=\"sig-param\"><span class=\"n\"><span class=\"pre\">parse_float</span></span><span class=\"o\"><span class=\"pre\">=</span></span><span class=\"default_value\"><span class=\"pre\">float</span></span></em><span class=\"sig-paren\">)</span><a class=\"headerlink\" href=\"#tomllib.load\" title=\"Link to this definition\">¶</a></dt>\n<dd><p>Read a TOML file. The first argument should be a readable and binary file object.\nReturn a <a class=\"reference internal\" href=\"../builtins/stdtypes.html#dict\" title=\"dict\"><code class=\"xref py py-class docutils literal notranslate\"><span class=\"pre\">dict</span></code></a>. Convert TOML types to Python using this\n<a class=\"reference internal\" href=\"#toml-to-py-table\"><span class=\"std std-ref\">conversion table</span></a>.</p>\n<p><em>parse_float</em> will be called with the string of every TOML\nfloat to be decoded.  By default, \n</main>",
  "mdn": "<main id=\"content\" tabindex=\"-1\" class=\"layout__content\">\n<p>The <strong><code>toSorted()</code></strong> method of <a href=\"/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array\"><code>Array</code></a> instances is the <a href=\"/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array#copying_methods_and_mutating_methods\">copying</a> version of the <a href=\"/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array/sort\"><code>sort()</code></a> method. It returns a new array with the elements sorted in ascending order.</p>\n  </section>\n          </div>\n          <aside class=\"layout__right-sidebar reference-layout__toc\">\n            <nav class=\"reference-toc\">\n      <h2>In this article</h2>\n      <ul>\n        <li>\n              <a href=\"#syntax\" data-glean-id=\"toc_click: #syntax\"\n                >Syntax</a\n              >\n            </li><li>\n              <a href=\"#description\" data-glean-id=\"toc_click: #description\"\n                >Description</a\n              >\n            </li><li>\n              <a href=\"#examples\" data-glean-id=\"toc_click: #examples\"\n                >Examples</a\n              >\n            </li><li>\n              <a href=\"#specifications\" data-glean-id=\"toc_click: #specifications\"\n                >Specifications</a\n              >\n            </li><li>\n              <a href=\"#browser_compatibility\" data-glean-id=\"toc_click: #browser_compatibility\"\n                >Browser compatibility</a\n              >\n            </li><li>\n              <a href=\"#see_also\" data-glean-id=\"toc_click: #see_also\"\n                >See also</a\n              >\n            </li>\n      </ul>\n    </nav>\n            <mdn-placement-sidebar></mdn-placement-sidebar>\n          </aside>\n          <div class=\"layout__body reference-layout__body\">\n            <section\n    class=\"content-section\"\n    aria-labelledby=\"syntax\"\n  >\n    <!--lit-part X3RKttXoaxo=--><!--lit-node 0--><h2 id=\"syntax\" class=\"heading\"><!--lit-node 1--><a class=\"heading-anchor\" href=\"#syntax\">Syntax</a></h2><!--/lit-part-->\n    <div class=\"code-example\"><div class=\"example-header\"><span class=\"language-name\">js</span></div><pre class=\"brush: js notranslate\"><code>toSorted()\ntoSorted(compareFn)\n</code></pre></div>\n  </section><section\n    class=\"content-section\"\n    aria-labelledby=\"parameters\"\n  >\n    <!--lit-part q+C3FhLECJw=--><!--lit-node 0--><h3 id=\"parameters\" class=\"heading\"><!--lit-node 1--><a class=\"heading-anchor\" href=\"#parameters\">Parameters</a></h3><!--/lit-part-->\n    <dl>\n<dt id=\"comparefn\"><a href=\"#comparefn\"><code>compareFn</code> <span class=\"badge inline optional\">Optional</span></a></dt>\n<dd>\n<p>A function that determines the order of the elements. If omitted, the array elements are converted to strings, then sorted according to each character's Unicode code point value. See <a href=\"/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array/sort\"><code>sort()</code></a> for more information.</p>\n</dd>\n</dl>\n  </section><section\n    class=\"content-section\"\n    aria-labelledby=\"return_value\"\n  >\n    <!--lit-part ot97hcBGzM0=--><!--lit-node 0--><h3 id=\"return_value\" class=\"heading\"><!--lit-node 1--><a class=\"heading-anchor\" href=\"#return_value\">Return value</a></h3><!--/lit-part-->\n    <p>A new array with the elements sorted in ascending order.</p>\n  </section>\n</main>",
  "sort": "<main>\n<p>The <strong><code>sort()</code></strong> method of <a href=\"/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array\"><code>Array</code></a> instances sorts the elements of an array <em><a href=\"https://en.wikipedia.org/wiki/In-place_algorithm\" class=\"external\" target=\"_blank\" title=\"External link (opens in new tab)\">in place</a></em> and returns the reference to the same array, now sorted. The default sort order is ascending, built upon converting the elements into strings, then comparing their sequences of UTF-16 code unit values.</p>\n</main>",
  "json": "<main>\n<section id=\"module-json\">\n<span id=\"json-json-encoder-and-decoder\"></span><h1><code class=\"xref py py-mod docutils literal notranslate\"><span class=\"pre\">json</span></code> — JSON encoder and decoder<a class=\"headerlink\" href=\"#module-json\" title=\"Link to this heading\">¶</a></h1>\n<p><strong>Source code:</strong> <a class=\"extlink-source reference external\" href=\"https://github.com/python/cpython/tree/3.15/Lib/json/__init__.py\">Lib/json/__init__.py</a></p>\n<hr class=\"docutils\" />\n<p><a class=\"reference external\" href=\"https://json.org\">JSON (JavaScript Object Notation)</a>, specified by\n<span class=\"target\" id=\"index-0\"></span><a class=\"rfc reference external\" href=\"https://datatracker.ietf.org/doc/html/rfc7159.html\"><strong>RFC 7159</strong></a> (which obsoletes <span class=\"target\" id=\"index-1\"></span><a class=\"rfc reference external\" href=\"https://datatracker.ietf.org/doc/html/rfc4627.html\"><strong>RFC 4627</strong></a>) and by\n<a class=\"reference external\" href=\"https://ecma-international.org/publications-and-standards/standards/ecma-404/\">ECMA-404</a>,\nis a lightweight data interchange format inspired by\n<a class=\"reference external\" href=\"https://en.wikipedia.org/wiki/JavaScript\">JavaScript</a> object literal syntax\n(although it is not a strict subset of JavaScript <a class=\"footnote-reference brackets\" href=\"#rfc-errata\" id=\"id1\" role=\"doc-noteref\"><span class=\"fn-bracket\">[</span>1<span class=\"fn-bracket\">]</span></a> ).</p>\n<div class=\"admonition note\">\n<p class=\"admonition-title\">Note</p>\n</main>"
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
