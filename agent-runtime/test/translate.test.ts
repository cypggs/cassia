import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Translator } from '../src/translate.js'

const assistant = (stopReason: string) => ({
  role: 'assistant', stopReason, errorMessage: 'private-fixture',
})
function settle(t: Translator, aborted = false) {
  const [end] = t.translate({ type: 'agent_settled', aborted })
  assert.equal(end.type, 'statusUpdate')
  assert.doesNotMatch(JSON.stringify(end), /private-fixture/)
  return end
}

test('wait for settlement and use final assistant result across retries', () => {
  const t = new Translator()
  t.translate({ type: 'agent_start' })
  assert.deepEqual(t.translate({ type: 'agent_end', messages: [assistant('error')], willRetry: true }), [])
  t.translate({ type: 'agent_end', messages: [assistant('error'), assistant('stop')] })
  assert.equal(settle(t).agentStatus, 'stopped')
})

test('preserve usage and partial answers if the model exhausts its output', () => {
  const t = new Translator()
  const [reply] = t.translate({ type: 'message_end', message: {
    ...assistant('length'), content: [{ type: 'text', text: 'partial' }],
  } })
  assert.equal(reply.type, 'chat')
  assert.equal(reply.content, 'partial')
  const [usage] = t.translate({ type: 'agent_end', messages: [
    { ...assistant('length'), usage: { input: 1, output: 30 } },
  ] })
  assert.equal(usage.type, 'usageReport')
  assert.equal(usage.output, 30)
  const end = settle(t)
  assert.equal(end.agentStatus, 'failed')
  assert.match(end.brief!, /输出上限/)
})

test('a failed final attempt without usage fails once and does not poison future turns', () => {
  const t = new Translator()
  t.translate({ type: 'agent_end', messages: [assistant('stop'), assistant('error'), { role: 'toolResult' }] })
  assert.equal(settle(t).agentStatus, 'failed')
  t.translate({ type: 'agent_start' })
  assert.equal(settle(t).agentStatus, 'stopped')
})

test('user abort wins over an interrupted request', () => {
  for (const method of ['local', 'pi', 'message']) {
    const t = new Translator()
    t.translate({ type: 'agent_start' })
    if (method === 'local') t.markAbortRequested()
    t.translate({ type: 'agent_end', messages: [assistant(method === 'message' ? 'aborted' : 'error')] })
    const end = settle(t, method === 'pi')
    assert.equal(end.agentStatus, 'stopped')
    assert.equal(end.brief, '任务已停止')
  }
})

test('compact RPC streams only visible text, with final correction and no duplicate bubble', () => {
  const t = new Translator()
  const frame = (type: string, contentIndex: number, value: string) =>
    t.translate({ type: 'message_update', assistantMessageEvent: {
      type, contentIndex, delta: value, content: value,
    } })
  assert.deepEqual(frame('text_delta', 0, 'outside'), [])
  t.translate({ type: 'message_start', message: { role: 'assistant' } })
  for (const type of ['thinking_delta', 'toolcall_delta', 'thinking_end', 'toolcall_end']) {
    assert.deepEqual(frame(type, 0, 'private-fixture'), [])
  }
  const [first] = frame('text_delta', 1, '你好')
  assert.equal(first.type, 'chat')
  assert.equal(first.content, '你好')
  frame('text_delta', 1, '…')
  const [corrected] = frame('text_end', 1, '你好。')
  assert.equal(corrected.type, 'chat')
  assert.equal(corrected.id, first.id)
  assert.equal(corrected.content, '你好。')
  const [second] = frame('text_end', 3, '继续')
  assert.equal(second.type, 'chat')
  assert.equal(second.id, first.id)
  assert.equal(second.content, '你好。继续')
  const message = { role: 'assistant', content: [{ type: 'text', text: '你好。继续' }] }
  assert.deepEqual(t.translate({ type: 'message_end', message }), [])
  t.translate({ type: 'message_start', message: { role: 'assistant' } })
  const [next] = frame('text_delta', 0, '新消息')
  assert.equal(next.type, 'chat')
  assert.notEqual(next.id, first.id)
  assert.equal(next.content, '新消息')
})

test('legacy cumulative frames and end-only responses remain compatible', () => {
  const t = new Translator()
  const msg = (text: string) => ({ role: 'assistant', content: [{ type: 'text', text }] })
  const [a] = t.translate({ type: 'message_update', message: msg('A') })
  const [ab] = t.translate({ type: 'message_end', message: msg('AB') })
  assert.equal(ab.type, 'chat')
  assert.equal(ab.id, a.id)
  assert.equal(ab.content, 'AB')
  const [last] = t.translate({ type: 'message_end', message: msg('B') })
  assert.equal(last.type, 'chat')
  assert.equal(last.content, 'B')
  assert.notEqual(last.id, ab.id)
})
