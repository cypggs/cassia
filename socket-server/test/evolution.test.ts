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
