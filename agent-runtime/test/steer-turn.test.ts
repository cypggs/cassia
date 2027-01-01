import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { AgentEvent, ChatEvent } from '@cassia/shared'
import { Revision } from '../src/steer-turn.js'

const reply = (id: string, content = id): ChatEvent => ({
  id,
  type: 'chat',
  timestamp: 0,
  sender: 'assistant',
  messageType: 'text',
  content,
})
const stop: AgentEvent = {
  type: 'statusUpdate',
  id: 's',
  timestamp: 0,
  agentStatus: 'stopped',
  brief: 'done',
}
const tool = { type: 'toolUsed', id: 't', timestamp: 0 } as AgentEvent
const user = (text: string) => ({ role: 'user', content: [{ text }] })
test('ordinary streaming and an already visible bubble are never held', () => {
  const r = new Revision()
  assert.deepEqual(r.project(reply('a')), [reply('a')])
  r.requested({ text: 'new' })
  assert.deepEqual(r.project(reply('a', 'ab')), [reply('a', 'ab')])
  assert.deepEqual(r.project({ ...reply('p'), noPersistent: true }), [{ ...reply('p'), noPersistent: true }])
  assert.deepEqual(r.project(tool), [tool])
})
test('a consumed correction cannot resurrect a stale draft on tools, plans or settlement', () => {
  const r = new Revision()
  r.requested({ text: 'fix' })
  assert.deepEqual(r.project(reply('a', 'x'.repeat(33000))), [])
  r.consumed(user('fix'))
  assert.deepEqual(r.project(tool), [tool])
  assert.deepEqual(r.project(stop), [stop])
})
test('two corrections are distinct, including identical ones and unrelated user messages', () => {
  for (const second of ['y', 'x']) {
    const r = new Revision()
    r.requested({ text: 'x' })
    r.requested({ text: second })
    r.consumed(user('other'))
    assert.deepEqual(r.project(reply('a')), [])
    r.consumed(user('x'))
    assert.deepEqual(r.project(reply('b')), [])
    r.consumed(user(second))
    assert.deepEqual(r.project(reply('c')), [reply('c')])
  }
})
test('a rejected steer releases the latest snapshot only once, abort discards it', () => {
  const r = new Revision(),
    ticket = { text: 'x' }
  r.requested(ticket)
  r.project(reply('a'))
  r.project(reply('a', 'ab'))
  assert.deepEqual(r.rejected(ticket), reply('a', 'ab'))
  assert.equal(r.rejected(ticket), undefined)
  r.requested(ticket)
  r.project(reply('b'))
  r.reset()
  assert.deepEqual(r.project(stop), [stop])
})
test('keep a sole answer if no correction entered context, preserve a tool preamble in order', () => {
  for (const event of [stop, tool]) {
    const r = new Revision()
    r.requested({ text: 'fix' })
    assert.deepEqual(r.project(reply('a')), [])
    assert.deepEqual(r.project(event), [reply('a'), event])
    assert.deepEqual(r.project(reply('a', 'abc')), [reply('a', 'abc')])
  }
})
