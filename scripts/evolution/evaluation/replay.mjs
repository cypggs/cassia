// One JSONL file per attempt, including failed attempts. No network or model needed.
// Recheck observed numeric order independently. Never collapse user and process checks.
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'

const paths = process.argv.slice(2)
assert.ok(paths.length, 'supply at least one probe JSONL')
const runs = paths.map((path) => {
  const rows = readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  const { qty, variant, version, rubric } = rows[0]
  assert.ok(rows.length <= 3 && rubric === 3 && ['control', 'treatment'].includes(variant))
  const steer = variant === 'treatment'
  const final = qty * 9 - (steer ? 6 : 4)
  let tokens = 0,
    ms = 0,
    metered = 0,
    priced = 0,
    usd = 0,
    replayed = 0
  for (const [i, r] of rows.entries()) {
    assert.deepEqual([r.turn, r.qty, r.variant, r.version, r.rubric], [i + 1, qty, variant, version, rubric])
    assert.equal(
      Object.values(r.times).reduce((a, b) => a + b, 0),
      r.ms,
    )
    assert.ok(r.checks.noTool !== 'pass' || r.tools === 0)
    ms += r.ms
    if (r.usage) {
      const { input, output, read, write } = r.usage
      tokens += input + output + read + write
      metered++
      if (r.usage.usd != null) {
        usd += r.usage.usd
        priced++
      }
    }
    if (!Array.isArray(r.order)) continue
    const sequence = r.order
    const replies = sequence.filter(Number.isSafeInteger)
    const expected = [qty * 7 - 4, final, final - 8][i]
    assert.equal(r.checks.value, replies.length ? (replies.at(-1) === expected ? 'pass' : 'fail') : 'unknown')
    assert.equal(r.checks.singleReply, replies.length === 1 ? 'pass' : replies.length ? 'fail' : 'unknown')
    if (i === 1 && steer && r.steerAccepted) {
      assert.equal(sequence.filter((x) => x === 'steer').length, 1)
      const after = sequence.slice(sequence.indexOf('steer') + 1)
      assert.equal(
        r.checks.noStaleNumber,
        after.length ? (after.includes(final + 2) ? 'fail' : 'pass') : 'unknown',
      )
      if (r.repliesAfterSteer != null) assert.equal(r.repliesAfterSteer, after.length)
    }
    replayed++
  }
  const complete = rows.length === 3 && rows.every((r) => r.state === 'ended')
  const all = (k) =>
    rows.some((r) => r.checks[k] === 'fail')
      ? 'fail'
      : complete && rows.every((r) => r.checks[k] === 'pass')
        ? 'pass'
        : 'unknown'
  return {
    qty,
    variant,
    version: version.slice(0, 10),
    turns: rows.length,
    complete,
    replayed,
    ms,
    calls: rows.reduce((n, r) => n + r.calls, 0),
    tokens: metered ? tokens : null,
    metered,
    knownUsd: priced ? usd : null,
    priced,
    numeric: all('value'),
    format: all('format'),
    noTool: all('noTool'),
    single: all('singleReply'),
    steer: all('steer'),
    restored: rows[2]?.checks.restoredChat ?? 'unknown',
    noStale: steer ? (rows[1]?.checks.noStaleNumber ?? 'unknown') : undefined,
  }
})
console.log(JSON.stringify(runs, null, 2))
