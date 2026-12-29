import { test } from 'node:test'
import assert from 'node:assert/strict'
import { estimateTokens, type ChatEvent, type UsageReportEvent } from '@cassia/shared'
import { replyStats, ReplySamples } from '../../shared/src/reply-stats.js'

const text = (content: string, timestamp: number, id = 'a'): ChatEvent =>
  ({ id, timestamp, type: 'chat', sender: 'assistant', content, messageType: 'text' })
const running = { id: 'running', timestamp: 500, type: 'statusUpdate', agentStatus: 'running' } as const
const usage: UsageReportEvent = {
  id: 'usage', type: 'usageReport', timestamp: 4500, model: 'actual', output: 80,
  input: 100, cacheRead: 10, cacheWrite: 1, costUsd: 0, noRender: true,
}

test('stream estimate handles incremental Latin, CJK, emoji, replacement and mid-stream joins', () => {
  const meter = new ReplySamples()
  for (const [i, part] of ['first chunk', ' a', 'b', 'c', 'd', '中', '文','🕊️'].entries()) {
    const content = ['first chunk', ' a', 'b', 'c', 'd', '中', '文','🕊️'].slice(0, i + 1).join('')
    const e = text(content, 1000 + i * 60)
    meter.observe(e, 'demo')
    assert.equal(e.stream?.tokens, estimateTokens(content), part)
    assert.equal(replyStats([running, e]).get('a')?.rate, undefined)
  }
  const changed = text('全新回复', 4000)
  meter.observe(changed)
  assert.equal(changed.stream?.firstAt, 4000)
})

test('exclude first chunk and initial wait, retain stream speed when exact turn count arrives', () => {
  const meter = new ReplySamples()
  meter.observe(text('你好', 1500))
  meter.observe(text('other', 1600, 'b'))
  const reply = text('你好' + '字'.repeat(59), 2500)
  meter.observe(reply, 'demo')
  const stats = replyStats([running, reply, usage]).get('a')!
  assert.equal(stats.model, 'actual')
  assert.equal(stats.tokens, 80)
  assert.equal(stats.firstMs, 1000)
  assert.equal(stats.elapsedMs, 4000)
  assert.equal(stats.rateType, 'stream')
  assert.equal(stats.rate, 59)
})

test('old history labels wall time averages, without double-counting multi-message turns or proactive replies', () => {
  const msg = text('answer', 3000, 'b')
  const notice = { ...text('update', 3500, 'c'), origin: { kind: 'scheduled' } } as const
  const map = replyStats([running, text('step', 1000), msg, notice, usage])
  assert.deepEqual([...map.keys()], ['b'])
  assert.equal(map.get('b')?.rateType, 'turn')
  assert.equal(map.get('b')?.rate, 20)
  assert.equal(replyStats([msg, usage]).get('b')?.rate, undefined)
  assert.equal(replyStats([running, msg, { ...running, agentStatus: 'stopped' }, usage]).size, 0)
})
