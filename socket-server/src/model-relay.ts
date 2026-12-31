import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createPrivateKey, sign } from 'node:crypto'
import { parseAnthropicBaseUrl } from './models.js'

/** Host only. systemd supplies credential files outside the desktop mount. */
export function hostCredential(name: string, env: NodeJS.ProcessEnv = process.env) {
  if (!/^[A-Z0-9_]+$/.test(name)) throw new Error('Invalid credential name')
  if (env.CREDENTIALS_DIRECTORY) {
    const file = join(env.CREDENTIALS_DIRECTORY, name)
    if (existsSync(file)) return readFileSync(file, 'utf8').trim()
  }
  return env[name]?.trim()
}

export function signChallenge(challenge: string, sessionId: string) {
  if (!/^[a-f0-9]{64}$/.test(challenge)) throw new Error('Invalid challenge')
  const pem = hostCredential('CASSIA_SIGNING_KEY')
  if (!pem) throw new Error('Missing controller signing key')
  const key = createPrivateKey(pem)
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Invalid controller key')
  return sign(null, Buffer.from(JSON.stringify(['cassia-attach-v1', challenge, sessionId])), key).toString('base64')
}

const routes = new Map([
  ['anthropic', ['ANTHROPIC_API_KEY', 'https://api.anthropic.com', '/v1/messages']],
  ['deepseek', ['DEEPSEEK_API_KEY', 'https://api.deepseek.com', '/v1/chat/completions']],
  ['openai', ['OPENAI_API_KEY', 'https://api.openai.com', '/v1/responses']],
  ['moonshotai', ['MOONSHOT_API_KEY', 'https://api.moonshot.ai', '/v1/chat/completions']],
  ['kimi-coding', ['KIMI_API_KEY', 'https://api.kimi.com/coding', '/v1/messages']],
  ['openrouter', ['OPENROUTER_API_KEY', 'https://openrouter.ai/api', '/v1/chat/completions']],
  ['zai', ['ZAI_API_KEY', 'https://api.z.ai/api/coding/paas', '/v4/chat/completions']],
])

export function hasModelCredential(model: string) {
  const route = routes.get(model.split('/')[0])
  return !!route && !!hostCredential(route[0])
}

export function messagesEndpoint(base: string, path: string) {
  const url = new URL(base + path)
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1'))) {
    throw new Error('Model endpoint requires HTTPS without embedded credentials')
  }
  return url
}

type Frame = { type: 'model_response'; id: string; status?: number; text?: string; end?: boolean }
export type ModelRequest = { type: 'model_request' | 'model_cancel'; id: string; body?: string; path?: string; beta?: string }
const MAX_BYTES = 24 * 1024 * 1024

/** Each instance belongs to a single host-initiated bridge, never a browser socket.
 * A prompt opens a bounded turn. No caller-supplied outbound URL, key, or arbitrary headers. */
export class ModelRelay {
  private until = 0
  private remaining = 0
  private htmlDelivery = false
  private active?: { id: string; abort: AbortController }
  constructor(private model: string, private send: (f: Frame) => void,
    private env: NodeJS.ProcessEnv = process.env, private transport = fetch,
    private observe?: (event: import('./insights.js').Inference) => void) {}

  begin(htmlDelivery = false) {
    this.htmlDelivery = htmlDelivery
    this.until = Date.now() + 3 * 3600_000
    this.remaining = 256
  }

  stop() {
    this.htmlDelivery = false
    this.until = 0
    this.active?.abort.abort()
    this.active = undefined
  }

  async receive(request: ModelRequest) {
    const { id, body, path, beta } = request
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) return
    if (request.type === 'model_cancel') {
      if (this.active?.id === id) this.active.abort.abort()
      return
    }
    const fail = (status: number) => this.send({ type: 'model_response', id, status, end: true })
    if (Date.now() >= this.until || this.remaining <= 0) return fail(403)
    if (this.active) return fail(429)
    if (typeof body !== 'string' || Buffer.byteLength(body) > MAX_BYTES) return fail(413)
    const provider = this.model.split('/')[0]
    const route = routes.get(provider)
    if (!route || path !== route[2]) return fail(403)
    const abort = new AbortController()
    this.active = { id, abort }
    const timer = setTimeout(() => abort.abort(), 10 * 60_000)
    try {
      const input = JSON.parse(body)
      if (input?.model !== this.model.slice(provider.length + 1) || input.stream !== true) return fail(400)
      const key = hostCredential(route[0], this.env)
      if (!key) return fail(503)
      const base = (provider === 'anthropic' && parseAnthropicBaseUrl(this.env)) || route[1]
      const url = messagesEndpoint(base, path)
      // Same gateway setting as chat-assist. Never replace a caller's explicit reasoning policy.
      if (this.htmlDelivery && this.model === 'anthropic/k3.2-flash' && url.hostname === 'agent-gw.kimi.com'
        && input.thinking === undefined && input.output_config?.effort === undefined) {
        if (this.remaining === 256) console.info('[html-delivery] k3.2-flash adaptive low')
        input.thinking = { type: 'adaptive' }
        input.output_config = { ...input.output_config, effort: 'low' }
      }
      const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'text/event-stream' }
      if (path === '/v1/messages') {
        headers['x-api-key'] = key
        headers['anthropic-version'] = '2023-06-01'
        if (typeof beta === 'string' && /^[a-z0-9., -]{1,1024}$/i.test(beta)) headers['anthropic-beta'] = beta
      } else headers.authorization = 'Bearer ' + key
      this.observe?.({id, phase:'start', messages:Array.isArray(input.messages) ? input.messages.length :
        Array.isArray(input.input) ? input.input.length : undefined})
      this.remaining--
      const response = await this.transport(url, {
        method: 'POST', headers, body: JSON.stringify(input), redirect: 'error', signal: abort.signal,
      })
      if (!response.ok || !response.body || !/^text\/event-stream\b/i.test(response.headers.get('content-type') ?? '')) {
        await response.body?.cancel()
        return fail(response.status >= 400 && response.status <= 599 ? response.status : 502)
      }
      // Never forward upstream headers, error bodies, or a reflected credential
      // split across transport chunks. SSE records consist of complete lines.
      const decoder = new TextDecoder()
      let first = true
      let tail = ''
      for await (const chunk of response.body) {
        if (abort.signal.aborted) throw new Error()
        tail += decoder.decode(chunk, { stream: true })
        if (tail.length > MAX_BYTES) throw new Error()
        const end = tail.lastIndexOf('\n') + 1
        if (!end) continue
        const text = tail.slice(0, end)
        if (text.includes(key)) throw new Error()
        if (first) { this.observe?.({id, phase:'data'}); first = false }
        this.send({ type: 'model_response', id, text })
        tail = tail.slice(end)
      }
      if (tail.trim()) throw new Error()
      this.send({ type: 'model_response', id, end: true })
    } catch {
      fail(502)
    } finally {
      clearTimeout(timer)
      if (this.active?.abort === abort) this.active = undefined
    }
  }
}
