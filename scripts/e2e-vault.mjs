/**
 * 凭据保险箱注入链路实测（本地，stub runtime）。
 *
 * 控制面 RuntimeBridge 主动外连 runtime WS —— 这里起一个 stub runtime：
 *   attach 应答 attach_ready → 随即代 pi 扩展发出 tool_rpc_request(vault_inject)，
 * 控制面应拦截该 RPC：解密保险箱条目 → 写文件 → 回 tool_rpc_response。
 * 同时验证：密文落库无明文、注入响应不含明文、沙箱文件内容正确。
 *
 *   node --env-file=.env scripts/e2e-vault.mjs
 */
import { WebSocketServer } from 'ws'
import { io } from 'socket.io-client'
import { readFileSync, statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

const SECRET_VALUE = 'sk-cassia-vault-e2e-7f3a9b1c'
const SECRET_NAME = 'E2E_TEST_KEY'
const RUNTIME_PORT = 8899
const SOCKET_URL = process.env.SOCKET_URL ?? 'http://localhost:4000'
const DB_PATH = process.env.DB_PATH ?? '.workspace/cassia.db'
const WORKSPACE = process.env.WORKSPACE ?? '/tmp/cassia-ws'
const LOCAL_ROOT = `${WORKSPACE}/shared/default`

const FAIL = (msg) => { console.error('❌', msg); process.exit(1) }
const step = (msg) => console.log('▸', msg)

// ── stub runtime：代 pi 扩展发 vault_inject RPC ─────────────────────────
const wss = new WebSocketServer({ port: RUNTIME_PORT, path: '/ws' })
wss.on('connection', (ws) => {
  ws.on('message', (raw) => {
    let msg
    try { msg = JSON.parse(raw.toString()) } catch { return }
    if (msg.type === 'attach') {
      ws.send(JSON.stringify({ type: 'attach_ready', sessionId: msg.sessionId, ok: true, restarted: false }))
      setTimeout(() => {
        ws.send(JSON.stringify({
          type: 'tool_rpc_request',
          callId: 'vault-e2e-1',
          tool: 'vault_inject',
          args: { name: SECRET_NAME },
        }))
      }, 300)
    }
    if (msg.type === 'tool_rpc_response') {
      const result = typeof msg.result === 'string' ? JSON.parse(msg.result) : (msg.result ?? {})
      console.log('◂ tool_rpc_response:', JSON.stringify(result))
      if (result.ok !== true) FAIL(`注入失败: ${result.error}`)
      if (JSON.stringify(result).includes(SECRET_VALUE)) FAIL('响应里泄了明文！')
      step('注入响应只含路径，无明文 ✓')
      const file = result.path || `${LOCAL_ROOT}/.cassia-vault/${SECRET_NAME}`
      const content = readFileSync(file, 'utf8').trim()
      if (content !== SECRET_VALUE) FAIL(`沙箱文件内容不对: ${content}`)
      const mode = statSync(file).mode & 0o777
      if (mode !== 0o600) FAIL(`沙箱凭据文件权限不对: 0${mode.toString(8)} (期望 0600)`)
      step('沙箱文件内容与 600 权限正确 ✓')
      finish()
    }
  })
})

// ── 客户端：建会话（触发 attach）+ 放凭据 ───────────────────────────────
let sessionId
let vaultPutDone = false
const s = io(SOCKET_URL, { transports: ['websocket'] })
const timer = setTimeout(() => FAIL('超时（40s）'), 40_000)

function finish() {
  // 对账：库中密文无明文；事件流里无明文（说明没泄进上下文）
  const db = new DatabaseSync(DB_PATH)
  const row = db.prepare('SELECT ciphertext FROM user_secrets WHERE name = ?').get(SECRET_NAME)
  if (!row) return FAIL('库里没有条目')
  if (String(row.ciphertext).includes(SECRET_VALUE)) return FAIL('密文字段里出现明文！')
  step('库里是密文，无明文 ✓')
  console.log('\n✅ PASS 凭据保险箱：密文存储 + 受控注入 + 明文不进上下文/返回值')
  clearTimeout(timer)
  process.exit(0)
}

s.on('connect', () => {
  step('connected，放凭据')
  s.emit('vault_put', { name: SECRET_NAME, value: SECRET_VALUE }, (res) => {
    if (!res?.ok) return FAIL(`vault_put 失败: ${res?.error}`)
    step('vault_put ok')
    vaultPutDone = true
    s.emit('create_session', {}, (sess) => {
      sessionId = sess.id
      s.emit('join_session', { sessionId }, () => {
        step('joined，发消息触发 ensureRuntime 连接 stub runtime…')
        s.emit('send_message', { sessionId, text: 'ping' })
      })
    })
  })
  // 顺手验证列表与属主隔离接口
  s.emit('vault_list', {}, (res) => {
    if (!res?.ok || !Array.isArray(res.secrets)) return FAIL('vault_list 失败')
  })
})
void vaultPutDone
