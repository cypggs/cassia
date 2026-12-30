import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ToolUsedEvent } from '@cassia/shared'
import { SqliteStore } from '../src/store-sqlite.js'
import { Insights } from '../src/insights.js'
import { projectStep } from '../src/insight-detail.js'

function delta(id: string, actionId: string, output: string, done = false): ToolUsedEvent {
  return {
    id,
    actionId,
    type: 'toolUsed',
    timestamp: 100,
    tool: 'terminal',
    status: done ? 'success' : 'running',
    message: { action: 'run' },
    detail: {
      terminal: {
        action: 'execute',
        shellId: 'main',
        command: 'echo ' + actionId,
        output: [output],
        outputType: 'append',
        finished: done,
      },
    },
  }
}
test('step inspector projects parallel deltas without adding content or references to metric APIs', async () => {
  const store = new SqliteStore(':memory:')
  const sid = (await store.createSession()).id
  const other = (await store.createSession()).id
  const x = new Insights(':memory:', 'mock', 'build', 'dev', true, () => 100)
  try {
    x.begin('owner', sid, 'side', 'user-event')
    x.ready(sid)
    x.inference(sid, { phase: 'start', id: 'one', messages: 1 })
    for (const e of [
      delta('id1', 'a', 'first'),
      delta('id2', 'b', 'unrelated'),
      delta('id3', 'a', ' second\nAuthorization: Bearer supersecret'),
      delta('id4', 'a', '', true),
      delta('id5', 'b', '', true),
    ]) {
      await store.append(sid, e)
      x.observe(sid, e)
    }
    x.inference(sid, { phase: 'start', id: 'two', messages: 3 })
    x.finish(sid, 'ended')
    const list = x.request('owner', { op: 'list' })
    assert.ok(list.ok && list.rows)
    const id = list.rows[0].id
    for (const p of [x.request('owner', { op: 'trace', id }), x.query('owner', sid, { op: 'trace', id })])
      assert.doesNotMatch(JSON.stringify(p), /id1|refs|supersecret|first second/)
    assert.equal(x.step('other', id, 2), undefined)
    assert.equal(x.step('owner', id, '2'), undefined)
    assert.equal(x.step('owner', id, 9999), undefined)
    assert.equal(x.query('owner', sid, { op: 'detail', id, index: 2 }).ok, false)
    const step = x.step('owner', id, 2)!
    const answer = await projectStep(store, step)
    assert.equal(answer.input, 'echo a')
    assert.match(answer.output!, /^first second/)
    assert.doesNotMatch(answer.output!, /supersecret|unrelated/)
    assert.deepEqual(await store.eventsForInsight(other, ['id1']), [])
    const prev = await projectStep(store, x.step('owner', id, 1)!)
    assert.equal(prev.output, 'bash\necho a\n\nbash\necho b')
    const next = await projectStep(store, x.step('owner', id, 4)!)
    assert.match(next.input!, /first second/)
    assert.doesNotMatch(next.input!, /supersecret/)
    // Overlapping legacy calls with the same clock and name must remain unattributed.
    assert.deepEqual(await projectStep(store, { ...step, refs: step.refs.map(() => []) }), {})
    x.request('owner', { op: 'clear' })
    assert.equal(x.step('owner', id, 2), undefined)
  } finally {
    x.dispose()
    await store.close()
  }
})
test('bounded inspector redacts secrets and stops at oversized events', async () => {
  const store = new SqliteStore(':memory:')
  const sid = (await store.createSession()).id
  const x = new Insights(':memory:', 'mock', 'build', 'dev', true, () => 100)
  try {
    x.begin('owner', sid, 'side')
    const e = delta('id1', 'a', 'password=fixture\n' + 'A'.repeat(50000))
    const large = delta('id2', 'a', 'b'.repeat(200000), true)
    for (const row of [e, large]) {
      await store.append(sid, row)
      x.observe(sid, row)
    }
    const list = x.request('owner', { op: 'list' })
    assert.ok(list.ok && list.rows)
    const step = x.step('owner', list.rows[0].id, 1)!
    const v = await projectStep(store, step)
    assert.equal(v.truncated, true)
    assert.equal(v.output?.length, 24000)
    assert.doesNotMatch(v.output!, /fixture/)
    assert.deepEqual(await store.eventsForInsight(sid, ['id2']), [])
    const sensitive = delta('id1', 'a', 'do-not-repeat', true)
    if (sensitive.detail && 'terminal' in sensitive.detail)
      sensitive.detail.terminal.command = 'cat /tmp/cassia-vault/a'
    await store.append(sid, sensitive)
    assert.doesNotMatch(JSON.stringify(await projectStep(store, step)), /do-not-repeat/)
  } finally {
    x.dispose()
    await store.close()
  }
})

test('vault content stays out of step and model projections including legacy matches', async () => {
  const store = new SqliteStore(':memory:')
  const sid = (await store.createSession()).id
  let time = 100
  const x = new Insights(':memory:', 'mock', 'build', 'dev', true, () => time)
  try {
    x.begin('owner', sid, 'side')
    x.inference(sid, { phase: 'start', id: 'first', messages: 1 })
    for (const done of [false, true]) {
      const e = delta(done ? 'finish' : 'start', 'vault', '', done)
      e.tool = 'other'
      e.detail = {
        other: {
          action: 'vault_inject',
          payload: { args: { name: 'private-fixture' }, output: 'private-fixture' },
        },
      }
      e.timestamp = ++time
      await store.append(sid, e)
      x.observe(sid, e)
    }
    x.inference(sid, { phase: 'start', id: 'next', messages: 2 })
    x.finish(sid, 'ended')
    const list = x.request('owner', { op: 'list' })
    assert.ok(list.ok && list.rows)
    for (const i of [1, 2, 3]) {
      const step = x.step('owner', list.rows[0].id, i)!
      for (const refs of [step.refs, step.refs.map(() => [])]) {
        const v = await projectStep(store, { ...step, refs })
        assert.doesNotMatch(JSON.stringify(v), /private-fixture/)
        if (i === 2) {
          assert.equal(v.output, 'success')
          assert.match(v.note!, /^private/)
        }
      }
    }
  } finally {
    x.dispose()
    await store.close()
  }
})
