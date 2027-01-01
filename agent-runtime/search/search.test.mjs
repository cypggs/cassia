// Run after sh build.sh . in a disposable copy of this directory.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { search } from './run.mjs'

test('public results only, deduplicated and bounded, no background fallback', async () => {
  let calls = 0
  const { hits, attempts } = await search('故宫', {
    primary: async (q, opts) => {
      assert.equal(q, '故宫')
      assert.ok(opts.signal)
      return { results: ['javascript:alert(0)', 'https://foo:bar@example.org', 'not-a-link',
        'https://example.org', 'https://example.org/'].map(url => ({ url, snippet: 'x'.repeat(800) })) }
    },
    secondary: async () => { calls++ },
  })
  assert.equal(hits.length, 1)
  assert.equal(hits[0].url, 'https://example.org/')
  assert.equal(hits[0].snippet.length, 360)
  assert.equal(calls, 0)
  assert.equal(attempts[0].count, 1)
})

test('quota fallback redacts upstream errors', async () => {
  const r = await search('query', {
    primary: async () => { throw new Error('429 secret') },
    secondary: async () => ({ results: [{ url: 'https://example.com' }] }),
  })
  assert.equal(r.attempts[0].reason, 'quota')
  assert.equal(r.hits.length, 1)
  assert.ok(!JSON.stringify(r).includes('secret'))
})

test('no invented results on timeout or empty response', async () => {
  const r = await search('query', {
    a: async () => ({ results: [] }),
    b: async () => { throw new Error('Timeout') },
  })
  assert.deepEqual(r.hits, [])
  assert.deepEqual(r.attempts.map(x => x.reason), ['empty', 'timeout'])
})

test('a non-Error rejection does not prevent fallback', async () => {
  const r = await search('query', {
    a: async () => { throw null },
    b: async () => ({ results: [{ url: 'https://example.org/' }] }),
  })
  assert.equal(r.attempts[0].reason, 'unavailable')
  assert.equal(r.hits.length, 1)
})

test('page body excludes navigation and scripts, preserves inline text', async () => {
  const { extract, read } = await import('./read.mjs')
  assert.equal(extract('<nav>skip</nav><main><p>read <b>this</b> &amp; that</p><script>evil()</script></main>'), 'read this & that')
  for (const url of ['http://example.com', 'https://user:pass@example.org', 'https://localhost/', 'https://127.0.0.1/', 'https://example.org:8443/'])
    await assert.rejects(read(url))
})

test('an exact fragment locates text beyond the opening excerpt', async () => {
  const { extract } = await import('./read.mjs')
  const html = '<main>' + 'preface '.repeat(2000) + '<article id="article.1">Actual section</article></main>'
  assert.equal(extract(html,'article.1'),'Actual section')
  assert.ok(extract(html,'absent').startsWith('preface'))
})
