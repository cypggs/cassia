/**
 * 持久化验证：socket-server 重启之后，历史会话、事件和 user_sandboxes 绑定必须都在。
 *
 * 完全自持 —— 自己起第一个控制面、写一条消息并记录 user_sandboxes、杀掉、起第二个、验证。
 * 不需要外面先有东西在跑，也不污染外面的 .workspace 数据库（用临时 DB_PATH）。
 *
 *   node scripts/e2e-persistence.mjs
 */
import { io } from 'socket.io-client'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PORT = 4100 // 不和 4000 撞，免得误伤正在跑的开发实例
const URL = `http://localhost:${PORT}`
const TEXT = '持久化验证消息 —— 控制面重启后这条必须还能查到'

const t0 = Date.now()
const el = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`.padStart(6)
const log = (...a) => console.log(el(), ...a)

const work = mkdtempSync(join(tmpdir(), 'cassia-persist-'))
const dbPath = join(work, 'test.db')

function startServer(extra = {}) {
  const env = {
    ...process.env,
    SOCKET_PORT: String(PORT),
    DB_PATH: dbPath,
    SHARED_SANDBOX: '1',
    // 不连真沙箱 —— 这个测试只验存储层，不该为一个用户消息去烧云额度
    AGENT_RUNTIME_URL: 'http://127.0.0.1:1',
    ...extra,
  }
  delete env.DATABASE_URL
  delete env.INSFORGE_URL
  const child = spawn('./socket-server/node_modules/.bin/tsx', ['socket-server/src/index.ts'], {
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', (d) => (stderr += d))
  return { child, getStderr: () => stderr }
}

async function waitHealthy() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${URL}/healthz`)
      if (r.ok) return true
    } catch { /* 还没起 */ }
    await new Promise((r) => setTimeout(r, 400))
  }
  return false
}

async function connect() {
  const s = io(URL, { transports: ['websocket'] })
  await new Promise((r) => s.on('connect', r))
  return s
}

let sessionA
let sessionB
try {
  // ── 第一个实例：建两个会话并写入消息
  let srv = startServer()
  if (!(await waitHealthy())) throw new Error('实例 1 没起来\n' + srv.getStderr())
  let s = await connect()
  const sessA = await new Promise((r) => s.emit('create_session', {}, r))
  const sessB = await new Promise((r) => s.emit('create_session', {}, r))
  sessionA = sessA.id
  sessionB = sessB.id
  log(`实例 1：会话 A=${sessionA} B=${sessionB}，写入用户消息`)
  s.emit('send_message', { sessionId: sessionA, text: TEXT })
  await new Promise((r) => setTimeout(r, 1000))
  s.close()
  srv.child.kill('SIGTERM')
  await new Promise((r) => setTimeout(r, 800))
  log('实例 1 已停止')

  // ── 第二个实例：同一个 DB，读
  srv = startServer()
  if (!(await waitHealthy())) throw new Error('实例 2 没起来\n' + srv.getStderr())
  s = await connect()
  const list = await new Promise((r) => s.emit('list_sessions', {}, r))
  const mineA = list.find((x) => x.id === sessionA)
  const mineB = list.find((x) => x.id === sessionB)
  const ack = await new Promise((r) => s.emit('join_session', { sessionId: sessionA }, r))
  s.close()
  srv.child.kill('SIGTERM')
  log('实例 2 已读取')

  console.log('\n──────── 断言 ────────')
  const checks = [
    ['重启后会话 A/B 仍在列表里', !!mineA && !!mineB],
    ['标题（首条用户消息）保留', mineA?.title && mineA.title !== '新任务'],
    ['标题内容正确', mineA?.title === TEXT.slice(0, 40)],
    ['事件能取回', (ack?.events?.length ?? 0) > 0],
    [
      '两个会话引用同一个 user_sandboxes 行且标记 shared',
      mineA?.sandboxShared === true &&
        mineB?.sandboxShared === true &&
        !!mineA?.userSandboxId &&
        mineA.userSandboxId === mineB.userSandboxId,
    ],
  ]
  let ok = true
  for (const [name, pass] of checks) {
    if (!pass) ok = false
    console.log(`  ${pass ? '✓' : '✗'} ${name}`)
  }
  console.log(
    `  (取回 ${ack?.events?.length ?? 0} 条事件，标题: ${JSON.stringify(mineA?.title)}，userSandboxId=${mineA?.userSandboxId})`,
  )
  console.log(ok ? '\nPASS —— 控制面重启不丢历史与共享沙箱映射' : '\nFAIL')
  process.exitCode = ok ? 0 : 1
} catch (e) {
  console.error('FAIL ——', e.message)
  process.exitCode = 1
} finally {
  rmSync(work, { recursive: true, force: true })
}
