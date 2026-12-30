import { test } from 'node:test'
import assert from 'node:assert/strict'
import { holdout } from '../src/learning-holdout.js'
const ALLOWED = [
  'n',
  'ended',
  'failed',
  'interrupted',
  'judged',
  'passed',
  'tools',
  'errors',
  'tokens',
  'p50',
  'p95',
]

test('shape: 32 cases, 20 positive then 12 negative, all unique and short', () => {
  for (const seed of [1, 42, 2026]) {
    const cases = holdout(seed)
    assert.equal(cases.length, 32)
    assert.equal(cases.filter((c) => c.expected !== null).length, 20)
    assert.equal(cases.filter((c) => c.expected === null).length, 12)
    assert.equal(new Set(cases.map((c) => c.text)).size, 32)
    for (const c of cases) assert.ok(c.text.length <= 256)
  }
})
test('reproducible per seed, varies across seeds', () => {
  assert.deepEqual(holdout(7), holdout(7))
  assert.notDeepEqual(holdout(7), holdout(8))
})
test('positives carry the required contract literals in order', () => {
  for (const c of holdout(42).slice(0, 20)) {
    const e = c.expected!
    assert.match(c.text, /cassia_insights/)
    assert.match(c.text, /op=summary/)
    assert.match(c.text, /一次/)
    assert.match(c.text, /只回复|只返回/)
    assert.equal(c.text.includes('current=true'), e.current === true)
    assert.equal(c.text.includes('source=schedule'), e.source === 'schedule')
    assert.notEqual(c.text.includes('current=true'), c.text.includes('source=schedule'))
    if (e.days != null) {
      assert.ok([1, 7, 30].includes(e.days))
      assert.ok(c.text.includes(`days=${e.days}`))
      assert.doesNotMatch(c.text, /days\s+=|=\s+\d/)
    } else assert.doesNotMatch(c.text, /days=/)
    assert.ok(e.fields.length >= 2 && e.fields.length <= 5)
    assert.equal(new Set(e.fields).size, e.fields.length)
    for (const f of e.fields) assert.ok(ALLOWED.includes(f))
    const idx = e.fields.map((f) => c.text.indexOf(f))
    assert.deepEqual(
      idx,
      [...idx].sort((a, b) => a - b),
    )
    assert.doesNotMatch(c.text, /git_status|op=list|op=trace/)
  }
})
