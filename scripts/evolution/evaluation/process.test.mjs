import test from 'node:test'
import assert from 'node:assert/strict'
import { evaluateProcess } from './process.mjs'
import { gradeTurn, restoredHistory } from './inventory.mjs'

const trace = {
  session: 's',
  start: 0,
  ms: 10,
  event: 'e',
  state: 'ended',
  verdict: 'unknown',
  calls: 0,
  tools: 0,
  steers: 0,
  handoffs: 0,
  dropped: 0,
  steps: [],
}
const check = (data, rule) => Object.values(evaluateProcess([{ ...trace, ...data }], rule))[0]

test('tool limits include outgoing agent calls, unknown names and gaps are not passes', () => {
  const noTools = { maxCalls: { max: 0, kind: 'tools' } }
  const banned = { forbiddenTools: ['write'] }
  assert.equal(check({}, noTools), 'pass')
  for (const data of [{ state: 'live' }, { dropped: 1 }, { tools: undefined }, { state: 'interrupted' }])
    assert.equal(check(data, noTools), 'unknown')
  assert.equal(check({ tools: 1, steps: [{ lane: 'tool', name: 'other' }] }, banned), 'unknown')
  assert.equal(check({ tools: 1, steps: [{ lane: 'tool', name: 'write' }], dropped: 1 }, banned), 'fail')
  assert.equal(check({ tools: 1, steps: [{ lane: 'agent', name: 'delegate' }] }, noTools), 'fail')
  assert.equal(check({ calls: 1, steps: [] }, { maxCalls: 3 }), 'unknown')
  assert.equal(check({ calls: 1, steps: [{ lane: 'model' }] }, { maxCalls: 0 }), 'fail')
  assert.equal(check({}, { typo: true }), 'unknown')
})

test('handoffs, delegates and steering are three distinct observations', () => {
  assert.deepEqual(
    evaluateProcess([{ ...trace, steers: 1, handoffs: 1, steps: [{ lane: 'steer' }] }], {
      steering: true,
      collaboration: true,
      handoff: true,
    }),
    { steering: 'pass', collaboration: 'fail', handoff: 'pass' },
  )
  assert.equal(check({ steers: 1 }, { steering: true }), 'unknown')
  assert.equal(check({ tools: 1, steps: [{ lane: 'agent' }] }, { collaboration: true }), 'pass')
})

test('an arbitrary ended follow-up cannot count as successful recovery', () => {
  const recovery = (data) =>
    evaluateProcess(
      [
        { ...trace, state: 'interrupted' },
        { ...trace, start: 12, ...data },
      ],
      { recovery: true },
    ).recovery
  assert.equal(recovery({}), 'unknown')
  for (const data of [{ event: 'other' }, { session: 'other' }, { start: 3 }, { dropped: 1 }])
    assert.equal(recovery({ verdict: 'pass', ...data }), 'unknown')
  assert.equal(recovery({ verdict: 'pass' }), 'pass')
  assert.equal(recovery({ verdict: 'fail' }), 'fail')
})

test('a correct final answer cannot hide an old value after the correction or lost chat history', () => {
  const chat = (id, content) => ({ id, type: 'chat', sender: 'assistant', content })
  const steer = { type: 'chat', id: 'b', sender: 'user', steer: true, content: '6' }
  const old = chat('c', '176'),
    last = chat('d', '174')
  const events = [steer, old, last]
  const c = gradeTurn(events, 174, 176)
  assert.deepEqual(
    [c.value, c.format, c.afterCorrection, c.noStaleNumber, c.singleReply],
    ['pass', 'pass', 'pass', 'fail', 'fail'],
  )
  assert.equal(gradeTurn([old, steer, last], 174, 176).noStaleNumber, 'pass')
  assert.equal(gradeTurn([steer, { ...old, origin: {} }, last], 174, 176).noStaleNumber, 'fail')
  assert.equal(gradeTurn([chat('e', '174 or 176')], 174).value, 'unknown')
  assert.equal(gradeTurn([], 174).format, 'unknown')
  assert.ok(!restoredHistory(events, [old, last]))
  assert.ok(!restoredHistory(events, [steer, last, old]))
  assert.ok(restoredHistory(events, events))
})

test('cleanup can only remove the exact temporary session with fully exported, ungraded turns', async () => {
  const { disposable } = await import('./inventory.mjs')
  const data = {
    session: { id: 'own', kind: 'side' },
    events: [{ type: 'chat', sender: 'user', content: 'probe' }],
  }
  const row = { id: 'trace', session: 'own', state: 'ended', verdict: 'unknown' }
  const check = (id, history, record) => disposable(id, history, [record], ['trace'], ['probe'])
  assert.ok(check('own', data, row))
  assert.ok(!check('other', data, row))
  assert.ok(!check('own', { ...data, events: [...data.events, ...data.events] }, row))
  for (const extra of [
    { state: 'live' },
    { verdict: 'pass' },
    { session: 'other' },
    { checks: { delivery: 'pass' } },
    { id: 'other' },
  ])
    assert.ok(!check('own', data, { ...row, ...extra }))
})

test('a replay fixture contains only allowed inventory numbers and correction markers', async () => {
  const { numericEvidence } = await import('./inventory.mjs')
  const a = (content) => ({ type: 'chat', sender: 'assistant', content })
  const steer = { type: 'chat', sender: 'user', steer: true, content: 'private' }
  assert.deepEqual(numericEvidence([steer, a('473'), a('471')], 471, 473), ['steer', 473, 471])
  for (const text of ['private', '9912', '471 private'])
    assert.equal(numericEvidence([a(text)], 471, 473), null)
})

test('frozen test-site traces retain the failed attempt and distinguish the two reply sequences', async () => {
  const { execFileSync } = await import('node:child_process')
  const { fileURLToPath } = await import('node:url')
  const paths = [29, 43, 61].flatMap((n) =>
    ['control', 'treatment'].map((mode) => 'cases/' + n + '-' + mode + '.jsonl'),
  )
  const runs = JSON.parse(
    execFileSync(process.execPath, ['replay.mjs', ...paths], {
      cwd: fileURLToPath(new URL('.', import.meta.url)),
      encoding: 'utf8',
    }),
  )
  assert.equal(
    runs.reduce((n, r) => n + r.replayed, 0),
    16,
  )
  assert.equal(runs.filter((r) => !r.complete).length, 1)
  assert.equal(runs.filter((r) => r.noStale === 'fail' && r.numeric === 'pass').length, 3)
})
