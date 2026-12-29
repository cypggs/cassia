import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ChatEvent } from '@cassia/shared'
import { SqliteStore } from '../src/store-sqlite.js'

const user: ChatEvent = {
  id: 'u', timestamp: 123, type: 'chat', sender: 'user', messageType: 'text', content: 'test',
}

test('latest known cursor returns no events, unknown and foreign cursors recover only this session', async t => {
  const store = new SqliteStore(':memory:')
  t.after(() => store.close())
  const { id } = await store.ensureMainSession('a')
  const other = await store.ensureMainSession('b')
  store.append(other.id, { ...user, id: 'other' })
  store.append(id, user)
  store.append(id, { id: 'output', type: 'toolUsed', timestamp: 123, tool: 'terminal', actionId: 'tool',
    status: 'success', message: { action: 'run' } })
  store.append(id, { id: 'end', type: 'statusUpdate', timestamp: 123, agentStatus: 'stopped' })
  const ids = async (cursor?: string) => (await store.eventsSince(id, cursor)).map(e => e.id)
  assert.deepEqual(await ids('end'), [])
  assert.deepEqual(await ids('output'), ['end'])
  assert.deepEqual(await ids('u'), ['output', 'end'])
  for (const cursor of [undefined, 'unknown', 'other']) {
    assert.deepEqual(await ids(cursor), ['u', 'output', 'end'])
  }
  assert.deepEqual(await store.eventsSince('absent', 'u'), [])
})

test('stream upsert during disconnect is refreshed even when stop arrives before reconnect', async t => {
  const store = new SqliteStore(':memory:')
  t.after(() => store.close())
  const { id } = await store.ensureMainSession()
  const reply = { ...user, sender: 'assistant', id: 'a' } as const
  store.append(id, user)
  store.append(id, reply)
  const final = { ...reply, timestamp: 125, content: 'final' }
  store.append(id, final)
  assert.deepEqual(await store.eventsSince(id, 'a'), [final])
  const stop = { id: 'end', type: 'statusUpdate', timestamp: 125, agentStatus: 'stopped' } as const
  store.append(id, stop)
  assert.deepEqual(await store.eventsSince(id, 'a'), [final, stop])
})
