import { sandboxProvider } from './sandbox-provider.js'
import { SandboxNotFoundError, type Sandbox } from 'e2b'
import type { Server } from 'node:http'
import WebSocket, { WebSocketServer, createWebSocketStream } from 'ws'

export function isAgs(): boolean {
  return sandboxProvider() === 'cloud' && !!process.env.E2B_DOMAIN?.endsWith('.tencentags.com')
}

// 鉴权、网络和暂停冲突都不能证明旧实例消失，不能据此删除用户文件。
export function preserveAgsSandbox(error: unknown): boolean {
  return isAgs() && !(error instanceof SandboxNotFoundError)
}

/** AGS 的 TOKEN 模式对所有端口鉴权。实例凭证只留在服务端，不能写进事件或 URL。 */
export function agsHeaders(sbx: Sandbox): Record<string, string> | undefined {
  if (!isAgs()) return
  // e2b 2.36 只把 AGS 使用的 envdAccessToken 暴露为 protected。
  const token = sbx['envdAccessToken']
  if (!token) throw new Error('腾讯云沙箱未返回实例访问令牌，请检查 TOKEN 鉴权配置')
  return { 'X-Access-Token': token }
}

/** 浏览器只能访问当前画面。不可把可操作 envd 的实例令牌拼进 noVNC URL。 */
export class AgsScreen {
  readonly url: string
  private clients = new Set<WebSocket>()

  constructor(sessionId: string, readonly upstream: string, readonly headers: Record<string, string>) {
    const base = process.env.NEXT_PUBLIC_SOCKET_URL || 'http://localhost:4000'
    const url = new URL(`/sessions/${sessionId}/screen/${crypto.randomUUID()}`, base)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    this.url = url.href
  }

  attach(client: WebSocket) {
    this.clients.add(client)
    const remote = new WebSocket(this.upstream, { headers: this.headers, handshakeTimeout: 10000 })
    const close = () => {
      this.clients.delete(client)
      if (client.readyState < WebSocket.CLOSING) client.terminate()
      if (remote.readyState < WebSocket.CLOSING) remote.terminate()
    }
    client.on('close', close).on('error', close)
    remote.on('close', close).on('error', close)
    const browser = createWebSocketStream(client).on('error', close)
    const sandbox = createWebSocketStream(remote).on('error', close)
    browser.pipe(sandbox).pipe(browser)
  }

  close() {
    for (const client of this.clients) client.terminate()
  }
}

export function serveAgsScreens(http: Server, lookup: (scopeId: string) => AgsScreen | undefined) {
  const wss = new WebSocketServer({ noServer: true, clientTracking: false, maxPayload: 1024 * 1024 })
  http.on('upgrade', (req, socket, head) => {
    const match = req.url?.match(/^\/sessions\/([a-zA-Z0-9_-]+)\/screen\//)
    if (!match) return
    const screen = lookup(match[1])
    if (!screen || req.url !== new URL(screen.url).pathname) return socket.destroy()
    wss.handleUpgrade(req, socket, head, (client) => screen.attach(client))
  })
}
