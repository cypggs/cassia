// Run against a single-user installation. No model call or access to the container engine.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { io } from 'socket.io-client'
import WebSocket from 'ws'

const base = new URL(process.env.SOCKET_URL ?? 'http://127.0.0.1:4000')
const s = io(base.origin, { transports: ['websocket'], reconnection: false })
const emit = (event, data) => s.timeout(15000).emitWithAck(event, data)
const sessions = []
let screen, vnc
const signal = AbortSignal.timeout(30000)
try {
  await once(s, 'connect', { signal })
  for (let i = 0; i < 2; i++) {
    const { id, kind } = i === 0
      ? await emit('get_main_session', {})
      : await emit('create_session', { kind: 'side' })
    assert.equal(kind, i === 0 ? 'main' : 'side')
    if (kind === 'side') sessions.push(id)
    screen = undefined
    const joined = await emit('join_session', { sessionId: id })
    const update = (event) => {
      if (event?.type === 'sandboxUpdate' && event.vncUrl) screen = event
    }
    joined.events.forEach(update)
    s.on('event', ({ sessionId, event }) => { if (sessionId === id) update(event) })
    assert.equal((await emit('console_start', { sessionId: id, cols: 100, rows: 30 })).ok, true)
    assert.equal(screen?.sandboxId, 'local-desktop')
    assert.equal(screen.shared, true)
    const result = new Promise((resolve, reject) => {
      let buf = ''
      const timer = setTimeout(() => reject(new Error('no PTY result')), 10000)
      s.on('console_data', ({ sessionId, data }) => {
        if (sessionId !== id) return
        buf += data
        if (buf.includes('cassia-user-/home/user')) {
          clearTimeout(timer)
          resolve()
        }
      })
    })
    s.emit('console_input', { sessionId: id, data: "printf 'cassia-%s-%s\\n' $(id -un) $PWD\r" })
    await result
    s.emit('console_close', { sessionId: id })
  }
  console.log('PASS main + side share local desktop, both PTYs run as user in /home/user')
  const url = new URL(screen.vncUrl)
  assert.equal(url.host, base.host)
  assert.equal(url.protocol, base.protocol === 'https:' ? 'wss:' : 'ws:')
  assert.match(url.pathname, /^\/sessions\/[^/]+\/screen\/[^/]+$/)
  assert.equal(url.search, '')
  const invalid = new WebSocket(url.href + 'bad')
  await assert.rejects(once(invalid, 'open', { signal }), (err) => err.name !== 'AbortError')
  vnc = new WebSocket(url, 'binary')
  const [banner] = await once(vnc, 'message', { signal })
  assert.match(banner.toString(), /^RFB 003/)
  console.log('PASS VNC over reverse proxy, incorrect ticket denied')
  const upgrade = await emit('sandbox_upgrade', { sessionId: sessions[0] })
  assert.equal(upgrade.ok, false)
  console.log('PASS no cloud upgrade for local desktop')
} finally {
  vnc?.terminate()
  for (const sessionId of sessions) await emit('delete_session', { sessionId }).catch(() => {})
  s.close()
}
