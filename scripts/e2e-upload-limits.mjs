/**
 * 上传硬限制 e2e（CAS-281 Stage 5）—— 大小与磁盘配额服务端强制，不只前端提示。
 *
 * 自包含：自带 socket-server 实例（临时 DB + 临时 WORKSPACE 本地模式），
 * 不依赖外部 runtime —— 上传通道只走 RuntimeHandle.writeFile（本地文件落盘）。
 *
 *   node scripts/e2e-upload-limits.mjs
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { io } from 'socket.io-client'

const PORT = 4101
const URL = `http://localhost:${PORT}`
const MAX_UPLOAD_MB = 2
const UPLOAD_QUOTA_MB = 3

const work = mkdtempSync(join(tmpdir(), 'cassia-uplim-'))
const dbPath = join(work, 't.db')
const workspace = join(work, 'ws')

const t0 = Date.now()
const el = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`.padStart(6)
const log = (...a) => console.log(el(), ...a)
let pass = true
const check = (name, ok) => { console.log(`  ${ok ? '✓' : '✗'} ${name}`); if (!ok) pass = false }

const srv = spawn('./socket-server/node_modules/.bin/tsx', ['socket-server/src/index.ts'], {
  cwd: join(import.meta.dirname, '..'),
  env: {
    ...process.env,
    SOCKET_PORT: String(PORT),
    DB_PATH: dbPath,
    WORKSPACE: workspace,
    AGENT_RUNTIME_URL: 'http://127.0.0.1:1', // 上传不碰 bridge，只用于本地文件模式
    MAX_UPLOAD_MB: String(MAX_UPLOAD_MB),
    UPLOAD_QUOTA_MB: String(UPLOAD_QUOTA_MB),
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let srvLog = ''
srv.stdout.on('data', (d) => { srvLog += d })
srv.stderr.on('data', (d) => { srvLog += d })
const cleanup = (code) => {
  srv.kill('SIGKILL')
  rmSync(work, { recursive: true, force: true })
  if (!pass) console.log('── server log ──\n' + srvLog.split('\n').slice(-20).join('\n'))
  process.exit(code)
}
process.on('SIGINT', () => cleanup(1))

await new Promise((r) => setTimeout(r, 2500))
try {
  const s = io(URL, { transports: ['websocket'] })
  await new Promise((r) => s.on('connect', r))
  const sess = await new Promise((r) => s.emit('create_session', {}, r))
  await new Promise((r) => s.emit('join_session', { sessionId: sess.id }, r))
  log(`会话 ${sess.id}（MAX_UPLOAD=${MAX_UPLOAD_MB}MB, QUOTA=${UPLOAD_QUOTA_MB}MB）`)

  const upload = (name, body) =>
    fetch(`${URL}/sessions/${sess.id}/files?name=${encodeURIComponent(name)}`, { method: 'POST', body })

  // ── 1. 正常上传 ──
  const ok1 = await upload('a.txt', 'A'.repeat(1024))
  check('1MB 上传成功', ok1.status === 200)

  // ── 2. Content-Length 超限直接 413 ──
  const big = await upload('big.bin', 'B'.repeat(MAX_UPLOAD_MB * 1024 * 1024 + 1))
  check(`单文件 >${MAX_UPLOAD_MB}MB 被 413 拒绝`, big.status === 413)
  check('超限文件未落盘', (() => { try { statSync(join(workspace, 'shared', 'default', 'uploads', 'big.bin')); return false } catch { return true } })())

  // ── 3. 配额：再来 2.5MB（累计 ~3.5MB > 3MB 配额）→ 413 ──
  const over = await upload('over.bin', 'C'.repeat(2.5 * 1024 * 1024))
  check(`累计超配额被拒（413）`, over.status === 413)
  check('超配额文件未落盘', (() => { try { statSync(join(workspace, 'shared', 'default', 'uploads', 'over.bin')); return false } catch { return true } })())

  // ── 4. 配额内仍可传（1MB 内）──
  const ok2 = await upload('b.txt', 'D'.repeat(1024))
  check('配额内上传仍成功', ok2.status === 200)

  console.log(pass ? '\n✅ PASS 上传硬限制：大小 + 磁盘配额服务端强制生效' : '\n❌ FAIL')
  s.close()
  cleanup(pass ? 0 : 1)
} catch (e) {
  console.error('e2e 异常:', e)
  cleanup(1)
}
