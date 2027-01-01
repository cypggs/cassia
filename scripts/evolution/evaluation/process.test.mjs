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
  for (const data of [{}, { event: 'other' }, { session: 'other' }, { start: 3 }, { dropped: 1 }])
    assert.equal(
      recovery({ verdict: 'pass', ...data, ...(!Object.keys(data).length ? { verdict: 'unknown' } : {}) }),
      'unknown',
    )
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
