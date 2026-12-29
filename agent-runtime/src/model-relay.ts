import { createServer, type ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'
import type WebSocket from 'ws'

const MAX_BYTES = 24 * 1024 * 1024
type Pending = { ws: WebSocket; res: ServerResponse; timer: NodeJS.Timeout }
const pending = new Map<string, Pending>()

function fail(res: ServerResponse, status: number) {
  if (res.headersSent) return res.destroy()
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'Model request failed' } }))
}

export function deliverModelFrame(ws: WebSocket, frame: { id?: string; status?: number; text?: string; end?: boolean }) {
  const id = frame.id
  if (!id) return
  const entry = pending.get(id)
  if (!entry || entry.ws !== ws) return
  const { res } = entry
  if (frame.status) {
    pending.delete(id)
    clearTimeout(entry.timer)
    fail(res, frame.status)
    return
  }
  if (!res.headersSent) res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
  if (frame.text) res.write(frame.text)
  if (res.writableLength > MAX_BYTES) res.destroy()
  if (frame.end) {
    pending.delete(id)
    clearTimeout(entry.timer)
    res.end()
  }
}

export function disconnectModel(ws: WebSocket) {
  for (const [id, entry] of pending) {
    if (entry.ws === ws) deliverModelFrame(ws, { id, status: 503 })
  }
}

/** Pi resolves its non-secret session id from models.json. This is a routing
 * label only. The controller decides whether an authorized turn is running. */
export function modelServer(lookup: (session: string) => WebSocket | undefined) {
  return createServer(async (req, res) => {
    if (req.method !== 'POST' || req.headers.origin || !/^application\/json\b/i.test(req.headers['content-type'] || '')) {
      fail(res, 403)
      return
    }
    const label = req.headers['x-api-key'] ?? req.headers.authorization?.replace(/^Bearer /, '')
    const ws = typeof label === 'string' && lookup(label)
    if (!ws || ws.readyState !== ws.OPEN) { fail(res, 403); return }
    const path = req.url?.split('?')[0]
    const id = randomUUID()
    try {
      const chunks: Buffer[] = []
      let bytes = 0
      for await (const chunk of req) {
        bytes += chunk.length
        if (bytes > MAX_BYTES) { fail(res, 413); return }
        chunks.push(chunk)
      }
      if (pending.size >= 32 || ws.readyState !== ws.OPEN) { fail(res, 503); return }
      const timer = setTimeout(() => res.destroy(), 610_000)
      pending.set(id, { ws, res, timer })
      res.once('close', () => {
        clearTimeout(timer)
        if (pending.delete(id) && ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'model_cancel', id }))
      })
      ws.send(JSON.stringify({ type: 'model_request', id, path, beta: req.headers['anthropic-beta'],
        body: Buffer.concat(chunks).toString('utf8') }))
    } catch { fail(res, 502) }
  })
}
