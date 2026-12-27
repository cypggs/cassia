/**
 * CAS-286 Stage 7：旧沙箱 UI 提示分类实测（本地 stub runtime，零云成本）。
 *
 * stub runtime 应 attach 但不响应 prompt_get（= 旧镜像 runtime 行为）。
 * 断言：
 *   1. image_tag == 当前值 时：prompt_assembly_get 超时 → 普通超时错误（不误报旧）；
 *   2. DB 把 image_tag 改旧后：同一超时 → code=LEGACY_RUNTIME + upgradeAvailable=true
 *      （UI 据此显示「沙箱版本较旧，可升级」+ 一键升级入口，替代超时提示）；
 *   3. 本机 runtime 模式下 sandbox_upgrade 明确拒绝（升级只对真实沙箱）。
 *
 *   node scripts/e2e-legacy-hint.mjs
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { WebSocketServer } from 'ws'
import { io } from 'socket.io-client'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const PORT_CP = 4123
const PORT_RT = 8899
const URL = `http://127.0.0.1:${PORT_CP}`

const t0 = Date.now()
const el = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`.padStart(6)
const log = (...a) => console.log(el(), ...a)
let pass = true
const check = (name, ok, extra = '') => {
  console.log(`  ${ok ? '✓' : '✗'} ${name}${extra ? ' — ' + extra : ''}`)
  if (!ok) pass = false
}

const dir = mkdtempSync(join(tmpdir(), 'cassia-legacy-hint-'))
const DB_PATH = join(dir, 'cassia.db')
const WORKSPACE = join(dir, 'ws')

// ── stub runtime：响应 attach，忽略 prompt_get（旧 runtime） ──────────────
const wss = new WebSocketServer({ port: PORT_RT, path: '/ws' })
wss.on('connection', (ws) => {
  ws.on('message', (raw) => {
    let msg
    try { msg = JSON.parse(raw.toString()) } catch { return }
    if (msg.type === 'attach') {
      ws.send(JSON.stringify({ type: 'attach_ready', sessionId: msg.sessionId, ok: true, restarted: false }))
    }
    // prompt_get：旧 runtime 无此处理器 —— 故意不响应，模拟 10s 超时
  })
})

// ── 控制面（本机模式） ────────────────────────────────────────────────
const cp = spawn(join(ROOT, 'socket-server', 'node_modules', '.bin', 'tsx'), ['socket-server/src/index.ts'], {
  cwd: ROOT,
  detached: true, // 独立进程组：tsx 会再 fork node 子进程，退出时整组回收
  env: {
    ...process.env,
    AGENT_RUNTIME_URL: `http://127.0.0.1:${PORT_RT}`,
    WORKSPACE,
    DB_PATH,
    SHARED_SANDBOX: '1',
    MEMORY_FILES: '1',
    PROMPT_PIPELINE: '1',
    SANDBOX_IMAGE_TAG: 'current-v1',
    SOCKET_PORT: String(PORT_CP),
    PI_MODEL: 'stub/model',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
cp.stderr.on('data', (d) => process.stderr.write(`[cp] ${d}`))

const cleanup = () => {
  try { process.kill(-cp.pid, 'SIGKILL') } catch { cp.kill('SIGKILL') }
  wss.close()
  rmSync(dir, { recursive: true, force: true })
}
process.on('exit', cleanup)

await new Promise((r) => setTimeout(r, 2500))

const s = io(URL, { transports: ['websocket'] })
await new Promise((r) => s.on('connect', r))
const sess = await new Promise((r) => s.emit('create_session', {}, r))
await new Promise((r) => s.emit('join_session', { sessionId: sess.id }, r))
// join 只回放事件；attach 由 send_message 触发的 ensureRuntime 打开
s.emit('send_message', { sessionId: sess.id, text: 'ping' })
log(`会话 ${sess.id}，等待 attach 到 stub runtime…`)
await new Promise((r) => setTimeout(r, 2500))

const emit = (ev, payload = {}) => new Promise((r) => s.emit(ev, payload, r))

// ── 1. 非旧沙箱：超时就是普通超时 ──────────────────────────────────────
let res = await emit('prompt_assembly_get', { sessionId: sess.id })
check('image_tag=当前值 时超时返回普通错误（无误报）', res?.ok === false && !res?.code && /超时/.test(res?.error ?? ''), res?.error)

// ── 2. 模拟存量旧镜像：同一超时 → LEGACY_RUNTIME ──────────────────────
const db = new DatabaseSync(DB_PATH)
db.prepare('UPDATE user_sandboxes SET image_tag = ? WHERE id = ?').run('legacy-v0', 'default')
db.close()
res = await emit('prompt_assembly_get', { sessionId: sess.id })
check('image_tag=旧值 时超时返回 code=LEGACY_RUNTIME', res?.code === 'LEGACY_RUNTIME', JSON.stringify({ code: res?.code }))
check('附带 upgradeAvailable=true（UI 出升级入口）', res?.upgradeAvailable === true)
check('提示语为可升级而非超时', /版本较旧/.test(res?.error ?? '') && /升级/.test(res?.error ?? ''))

// ── 3. 本机模式升级入口明确拒绝 ───────────────────────────────────────
res = await emit('sandbox_upgrade', { sessionId: sess.id })
check('本机 runtime 模式拒绝升级（ok=false）', res?.ok === false && /本机/.test(res?.error ?? ''), res?.error)

s.close()
console.log(pass ? '\nPASS —— 旧沙箱提示分类实测通过' : '\nFAIL')
process.exit(pass ? 0 : 1)
