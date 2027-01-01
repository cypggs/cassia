import { test } from 'node:test'
import assert from 'node:assert/strict'
import { observeSearch, checkExcerpts, searchEvidence } from '../src/search-eval.js'
import type { Step, InsightTrace } from '../../shared/src/insights.js'

test('distinguish quota recovery, empty, unknown and timeout without persisting arguments', () => {
  const step = (): Step => ({ lane: 'tool', at: 0, state: 'ok', name: 'web_search' })
  const a = step(),
    b = step(),
    c = step(),
    d = step()
  observeSearch(
    a,
    JSON.stringify({
      hits: [{ title: 'secret' }],
      attempts: [
        { provider: 'keenable', reason: 'quota' },
        { provider: 'exa', count: 1 },
      ],
    }),
  )
  observeSearch(b, JSON.stringify({ hits: [], attempts: [{ provider: 'exa', reason: 'empty' }] }))
  observeSearch(c, 'broken')
  d.state = 'error'
  observeSearch(
    d,
    'Search unavailable. Try the browser. [{"provider":"keenable","reason":"timeout"},{"provider":"exa","reason":"unavailable"}]',
  )
  const steps = [a, b, c, d]
  const m = searchEvidence([{ state: 'ended', steps } as InsightTrace])
  assert.deepEqual(
    [m.searches, m.observed, m.empty, m.failed, m.fallback, m.recovered, m.quota, m.timeout],
    [4, 3, 1, 1, 2, 1, 1, 1],
  )
  assert.doesNotMatch(JSON.stringify(steps), /secret/)
})

test('only attribute exact quotes to a single page actually read', () => {
  const step: Step = { lane: 'tool', at: 0, state: 'ok', name: 'web_fetch' }
  const page = observeSearch(
    step,
    JSON.stringify({ url: 'https://example.org/page', text: 'A private document with a specific statement.' }),
  )!
  checkExcerpts([page], '“a specific statement” https://example.org/other')
  assert.ok(!step.page?.quotes)
  checkExcerpts([page], '“a specific statement” "a made up sentence" https://example.org/page')
  assert.deepEqual(step.page?.quotes, { checked: 2, matched: 1 })
  assert.doesNotMatch(JSON.stringify(step), /example|private|statement/)
})

test('do not count quoted examples in code as attributed prose', () => {
  const step: Step = { lane:'tool', at:0, state:'ok', name:'web_fetch' }
  const page = observeSearch(step,JSON.stringify({url:'https://example.org/',text:'An example page.'}))!
  checkExcerpts([page], 'An array `["a long string in code"]`. https://example.org/')
  assert.equal(step.page?.quotes,undefined)
})
