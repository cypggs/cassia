// Isolated fixture only. Uses a generated keypair and a loopback test runtime.
import { createRequire } from 'node:module'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { sign } from 'node:crypto'
const WebSocket = createRequire(new URL('../../socket-server/package.json', import.meta.url))('ws')
const key = readFileSync(process.argv[2])
const timer = setTimeout(() => process.exit(1), 8000)
try {
  const connect = async () => {
    const ws = new WebSocket('ws://127.0.0.1:18431/ws')
    const [data] = await once(ws, 'message')
    const { type, challenge } = JSON.parse(data)
    assert.equal(type, 'challenge')
    return { ws, challenge }
  }
  const previous = await connect()
  previous.ws.close()
  const id = 'auth-test'
  const proof = (challenge, session) =>
    sign(null, Buffer.from(JSON.stringify(['cassia-attach-v1',challenge,session])), key).toString('base64')
  for (const attempt of ['missing', 'wrong-session', 'stale']) {
    const { ws, challenge } = await connect()
    const closed = once(ws, 'close')
    ws.send(JSON.stringify({ type:'attach', sessionId:id, token:'obsolete',
      proof: attempt === 'missing' ? undefined : attempt === 'stale'
        ? proof(previous.challenge,id) : proof(challenge,'other') }))
    assert.equal((await closed)[0], 4401)
  }
  console.log('PASS runtime requires fresh per-session controller proof')
} finally { clearTimeout(timer) }
