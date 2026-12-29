import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { TurnObserver, evolutionReply } from '../src/evolution.js'

test('进化建议按日去重，不接受任意指令，不修改宿主报告', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'evolution-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'public.md'), '昨日进展')
  assert.match(await evolutionReply(dir, '/进化'), /昨日进展/)
  assert.match(await evolutionReply(dir, '/evolve ../../public.md'), /优先方向/)
  await Promise.all(Array.from({ length: 5 }, () => evolutionReply(dir, '/进化 速度')))
  assert.deepEqual((await readdir(dir)).map(f => f.replace(/^\d{4}-\d\d-\d\d-/, '')).sort(), ['public.md', 'speed'])
})

test('首条非空回复只统计一次，排除插话、汇报、其他会话和已结束任务', () => {
  const obs = new TurnObserver()
  const user = { type: 'chat', messageType: 'text', sender: 'user', content: 'hi', id: '1', timestamp: 1 } as const
  const reply = { ...user, sender: 'assistant' } as const
  obs.observe('a', user, 0)
  obs.observe('a', { ...user, steer: true }, 1)
  assert.equal(obs.observe('a', { ...reply, origin: { kind: 'scheduled' } }, 2), undefined)
  assert.equal(obs.observe('b', reply, 3), undefined)
  assert.equal(obs.observe('a', { ...reply, content: '  ' }, 4), undefined)
  assert.equal(obs.observe('a', reply, 5), 5)
  assert.equal(obs.observe('a', reply, 6), undefined)
  obs.observe('b', user, 10)
  obs.observe('b', { id: '2', timestamp: 2, type: 'statusUpdate', agentStatus: 'failed' }, 12)
  assert.equal(obs.observe('b', reply, 15), undefined)
})

test('等待提示按阶段出现，工具先行清除提示，首文本仍独立计时', () => {
  const notices: string[] = []
  const metrics: string[] = []
  const obs = new TurnObserver((id, text) => notices.push(id + text), (key, ms) => metrics.push(key + ms))
  const msg = { type: 'chat', messageType: 'text', sender: 'user', content: 'hi', id: '1', timestamp: 1 } as const
  const running = { id: '2', timestamp: 2, type: 'statusUpdate', agentStatus: 'running' } as const
  obs.observe('a', msg, 0)
  obs.tick(9999)
  assert.deepEqual(notices, [])
  obs.tick(10000)
  obs.tick(10500)
  assert.match(notices[0], /等待任务启动/)
  obs.observe('a', running, 12000)
  obs.observe('a', running, 13000)
  obs.tick(30000)
  assert.match(notices[1], /任务已启动/)
  obs.observe('a', { type: 'toolUsed', tool: 'other', status: 'running', actionId: 'x', id: '3',
    timestamp: 3, brief: 'tool', message: { action: 'use' } }, 31000)
  obs.tick(180000)
  assert.equal(obs.observe('a', { ...msg, sender: 'assistant' }, 181000), 181000)
  assert.equal(notices.length, 3)
  assert.equal(notices[2], 'a')
  assert.deepEqual(metrics, ['start_ms12000', 'first_activity_ms31000', 'tool_first_activity_ms31000'])
})

test('停止、换轮和失败及时撤掉提示，不多发或串到其他会话', () => {
  const notices: string[] = []
  const obs = new TurnObserver((id, text) => notices.push(id + text))
  const msg = { type: 'chat', messageType: 'text', sender: 'user', content: 'hi', id: '1', timestamp: 1 } as const
  obs.observe('a', msg, 0)
  obs.observe('b', msg, 0)
  obs.cancel('b')
  obs.tick(91000)
  obs.tick(92000)
  obs.observe('a', msg, 93000)
  obs.observe('a', { id: 'fail', timestamp: 3, type: 'statusUpdate', agentStatus: 'failed' }, 94000)
  obs.tick(120000)
  assert.equal(notices.length, 2)
  assert.match(notices[0], /91 秒/)
  assert.equal(notices[1], 'a')
})
