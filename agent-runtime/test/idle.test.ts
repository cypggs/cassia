import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdtempSync,
  writeFileSync,
  symlinkSync,
  linkSync,
  rmSync,
  renameSync,
  appendFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { canPark, checkpoint, matches } from '../src/idle.js'

const idle = {
  ready: true,
  running: false,
  disposed: false,
  reviving: false,
  lastUse: 111,
  pendingMsgs: [],
  pendingApprovals: { size: 0 },
  pendingToolRpcs: { size: 0 },
  activeFileTools: { size: 0 },
  unconsumedSteers: [],
  approvalGuardBroken: false,
}
test('an attached, settled Pi is eligible only after an unbroken idle interval', () => {
  assert.ok(canPark(idle, false, 111))
  assert.ok(!canPark(idle, false, 110))
  assert.ok(!canPark(idle, true, 112))
  for (const busy of [
    { ready: false },
    { running: true },
    { disposed: true },
    { reviving: true },
    { pinned: true },
    { approvalGuardBroken: true },
    { pendingMsgs: [1] },
    { unconsumedSteers: [1] },
    { pendingApprovals: { size: 1 } },
    { pendingToolRpcs: { size: 1 } },
    { activeFileTools: { size: 1 } },
    { lastUse: 115 }, // activity while the watchdog RPC was in flight
  ])
    assert.equal(canPark({ ...idle, ...busy }, false, 112), false, JSON.stringify(busy))
})

test('only restore the exact file, Pi identity, settled state and message count', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'idle-'))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  const id = 'fde0a388-35f8-4565-bb7c-a88e50ae22bf'
  const file = join(dir, '2026-12-29T05-05-04-274Z_' + id + '.jsonl')
  const state = {
    sessionFile: file,
    sessionId: id,
    isStreaming: false,
    isCompacting: false,
    messageCount: 4,
    pendingMessageCount: 0,
  }
  assert.equal(checkpoint(dir, file, state), undefined)
  writeFileSync(file, '')
  assert.equal(checkpoint(dir, file, state), undefined)
  writeFileSync(file, '{}\n')
  assert.equal(checkpoint(dir, file, state), undefined)
  const header = JSON.stringify({ type: 'session', id })
  writeFileSync(file, header + '\n')
  assert.equal(checkpoint(dir, file, state), undefined)
  writeFileSync(file, header.replace(id, 'wrong') + '\n{}\n')
  assert.equal(checkpoint(dir, file, state), undefined)
  writeFileSync(file, header + '\n{}\n')
  const saved = checkpoint(dir, file, state)
  assert.ok(saved && matches(saved, state))
  for (const bad of [
    { sessionId: 'other' },
    { sessionFile: file + '2' },
    { messageCount: 3 },
    { messageCount: 0 },
  ])
    assert.ok(!matches(saved, { ...state, ...bad }))
  for (const bad of [
    { isStreaming: true },
    { isCompacting: true },
    { pendingMessageCount: 1 },
    { messageCount: undefined },
    { pendingMessageCount: undefined },
    { sessionId: 'other' },
    { sessionFile: 'other' },
  ])
    assert.equal(checkpoint(dir, file, { ...state, ...bad }), undefined)
  assert.equal(checkpoint(join(dir, 'other'), file, state), undefined)
  appendFileSync(file, '\n')
  assert.notEqual(saved.stamp, checkpoint(dir, file, state)?.stamp)
  const another = join(dir, 'replaced')
  renameSync(file, another)
  symlinkSync(another, file)
  assert.equal(checkpoint(dir, file, state), undefined)
  rmSync(file)
  linkSync(another, file)
  assert.equal(checkpoint(dir, file, state), undefined)
})
