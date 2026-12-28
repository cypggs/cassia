// Requires an enabled controller. The command is ephemeral and never starts a model.
import assert from 'node:assert/strict'
import { io } from 'socket.io-client'
const url = process.argv[2]
assert.ok(url, 'pass an explicit URL')
const s = io(url, { transports: ['websocket'], reconnection: false })
const timeout = setTimeout(() => { console.error('No evolution response'); process.exit(1) }, 12000)
try {
  const features = await new Promise(resolve => s.once('server_features', resolve))
  assert.equal(features.evolution, true, 'do not send commands to unversioned chat servers')
  const session = await s.timeout(6000).emitWithAck('get_main_session', {})
  assert.ok(session?.id)
  const response = new Promise(resolve => {
    s.on('event', ({ sessionId, event }) => {
      if (sessionId === session.id && event.type === 'chat' && event.sender === 'assistant' && event.noPersistent) {
        resolve(event.content)
      }
    })
  })
  s.emit('send_message', { sessionId: session.id, text: '/进化' })
  const text = await response
  assert.match(text, /下一轮优先方向/)
  console.log('PASS /进化 (ephemeral)')
} finally {
  clearTimeout(timeout)
  s.disconnect()
}
