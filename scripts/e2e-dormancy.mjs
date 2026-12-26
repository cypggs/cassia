/**
 * 休眠/唤醒验证（CAS-277 共享沙箱版）—— 兼容原生 E2B 与腾讯云 AGS。
 *
 * 流程（全程自启一个独立 socket-server 实例，不干扰开发/生产端口）：
 *   1. 同一用户开两个会话 A、B；A 写入标记文件 ~/dormant-marker.txt
 *   2. B 接入同一个共享沙箱并确认同 sandboxId
 *   3. 全部会话静置 → 控制面把用户共享沙箱标记休眠（断全部 bridge、AGS 显式 pause / E2B onTimeout pause）
 *   4. 断言云端沙箱状态为 paused（或控制面已发出 paused 事件）
 *   5. 用另一个会话 B 发消息 → 控制面原地唤醒同一个 sandboxId
 *   6. 断言：唤醒的仍是同一个 sandboxId、A 写的标记文件还在、B 正常回话
 *
 *   node --env-file=.env scripts/e2e-dormancy.mjs
 */
import { io } from 'socket.io-client'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Sandbox } from 'e2b'

const PORT = 4101
const URL = `http://localhost:${PORT}`
const MARKER = `DORMANT-MARKER-${Date.now()}`
const IS_AGS = !!process.env.E2B_DOMAIN?.endsWith('.tencentags.com')

// 测试用短窗口：35s 无活动 → 控制面标记休眠（AGS 立刻调 pause，E2B 90s 到点自动 pause）
const IDLE_MS = 35_000
const E2B_TIMEOUT_MS = 90_000

const t0 = Date.now()
const el = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`.padStart(6)
const log = (...a) => console.log(el(), ...a)

const work = mkdtempSync(join(tmpdir(), 'cassia-dormancy-'))
const env = {
  ...process.env,
  SOCKET_PORT: String(PORT),
  SHARED_SANDBOX: '1',
  SANDBOX_IDLE_MS: String(IDLE_MS),
  SANDBOX_DISCONNECT_GRACE_MS: '0',
  E2B_TIMEOUT_MS: String(E2B_TIMEOUT_MS),
  E2B_TEMPLATE: process.env.E2B_TEMPLATE ?? (IS_AGS ? 'cassia' : 'cassia-lite'),
  DB_PATH: join(work, 'dormancy.db'),
}
delete env.AGENT_RUNTIME_URL
delete env.INSFORGE_URL
delete env.DATABASE_URL

const srv = spawn('./socket-server/node_modules/.bin/tsx', ['socket-server/src/index.ts'], {
  env,
  stdio: ['ignore', 'pipe', 'pipe'],
})
srv.stderr.on('data', (d) => process.stderr.write(`[srv] ${d}`))
srv.stdout.on('data', (d) => {
  const s = d.toString()
  if (s.includes('休眠') || s.includes('唤醒') || s.includes('共享')) process.stdout.write(`[srv] ${s}`)
})

for (let i = 0; i < 60; i++) {
  try {
    if ((await fetch(`${URL}/healthz`)).ok) break
  } catch { /* 还没起 */ }
  await new Promise((r) => setTimeout(r, 400))
}

async function runTask(s, sessionId, text, allowDeleteTokens = []) {
  const events = []
  let done
  const finished = new Promise((r) => (done = r))
  const handler = ({ sessionId: sid, event: e }) => {
    if (sid !== sessionId) return
    events.push(e)
    if (
      e.type === 'approvalUpdate' &&
      e.status === 'pending' &&
      e.spec?.category === 'delete_file' &&
      allowDeleteTokens.some((tok) => e.spec.target?.includes(tok))
    ) {
      s.emit('approval_decision', {
        sessionId,
        approvalId: e.approvalId,
        decision: 'approve',
        specHash: e.spec.specHash,
      })
    }
    if (e.type === 'statusUpdate' && e.agentStatus !== 'running') setTimeout(done, 500)
  }
  s.on('event', handler)
  s.emit('send_message', { sessionId, text })
  await Promise.race([finished, new Promise((r) => setTimeout(r, 180_000))])
  s.off('event', handler)
  return events
}

const sandboxState = async (id) => {
  const p = Sandbox.list()
  while (p.hasNext) {
    for (const x of await p.nextItems()) if (x.sandboxId === id) return x.state
  }
  return null
}

const results = {}
let s
try {
  s = io(URL, { transports: ['websocket'] })
  await new Promise((r) => s.on('connect', r))
  const sessA = await new Promise((r) => s.emit('create_session', {}, r))
  const sessB = await new Promise((r) => s.emit('create_session', {}, r))
  await new Promise((r) => s.emit('join_session', { sessionId: sessA.id }, r))
  await new Promise((r) => s.emit('join_session', { sessionId: sessB.id }, r))
  log(`会话 A=${sessA.id} B=${sessB.id}`)

  // ── 1. 会话 A 写标记文件
  const ev1 = await runTask(
    s,
    sessA.id,
    `用 bash 执行：echo ${MARKER} > ~/dormant-marker.txt && cat ~/dormant-marker.txt。看到输出后说完成。`,
  )
  const sb1 = [...ev1].reverse().find((e) => e.type === 'sandboxUpdate' && e.status === 'running')
  results.sandboxId = sb1?.sandboxId
  log(`沙箱 ${results.sandboxId}，标记已由会话 A 写入`)

  // ── 2. 静置到全部 session 空闲 → 共享沙箱暂停
  log('静置，等待全部会话空闲触发共享沙箱暂停…')
  let pausedSeen = false
  let cloudPaused = false
  s.on('event', ({ event: e }) => {
    if (e.type === 'sandboxUpdate' && e.status === 'paused' && e.sandboxId === results.sandboxId) {
      pausedSeen = true
    }
  })
  for (let i = 0; i < 32; i++) {
    await new Promise((r) => setTimeout(r, 5000))
    const st = await sandboxState(results.sandboxId).catch(() => null)
    if (st === 'paused') cloudPaused = true
    if (i % 3 === 0) log(`…云端状态: ${st ?? '未知'} 控制面 pausedSeen=${pausedSeen}`)
    if (pausedSeen && cloudPaused) break
    // 腾讯云 AGS 在 markUserDormant 中显式调 pause，若 list 延迟更新但已见 paused 事件再多等一轮
    if (IS_AGS && pausedSeen && i >= 10) {
      const st2 = await sandboxState(results.sandboxId).catch(() => null)
      if (st2 === 'paused') { cloudPaused = true; break }
    }
  }
  results.pausedSeen = pausedSeen
  results.cloudPaused = cloudPaused
  log(`控制面休眠事件=${pausedSeen}，云端已暂停=${cloudPaused}`)

  // ── 3. 用另一个会话 B 触发唤醒，读取 A 写的标记文件
  log('会话 B 发消息，触发唤醒同一个共享沙箱…')
  const ev2 = await runTask(
    s,
    sessB.id,
    '用 bash 执行：cat ~/dormant-marker.txt && rm -f ~/dormant-marker.txt。把看到的内容原样告诉我。',
    ['dormant-marker.txt'],
  )
  const sb2 = [...ev2].reverse().find((e) => e.type === 'sandboxUpdate' && e.status === 'running')
  results.sameId = !!results.sandboxId && sb2?.sandboxId === results.sandboxId
  const text2 = ev2.map((e) =>
    e.type === 'toolUsed' ? (e.detail?.terminal?.output ?? []).join('') :
    e.type === 'chat' ? e.content : '',
  ).join('\n')
  results.markerFound = text2.includes(MARKER)
  results.woke = ev2.some((e) => e.type === 'statusUpdate' && e.agentStatus === 'stopped')
  log(`同一沙箱=${results.sameId}（${sb2?.sandboxId}），标记还在=${results.markerFound}`)

  s.close()

  console.log('\n──────── 断言 ────────')
  const checks = [
    ['沙箱被暂停而不是销毁（云端状态 paused）', results.cloudPaused],
    ['控制面发出了 paused 事件（前端能显示「已休眠」）', results.pausedSeen],
    ['由另一会话 B 唤醒后仍是同一个沙箱', results.sameId],
    ['会话 A 写的标记文件跨休眠完整保留', results.markerFound],
    ['唤醒后 Agent 正常工作', results.woke],
  ]
  let ok = true
  for (const [name, pass] of checks) {
    if (!pass) ok = false
    console.log(`  ${pass ? '✓' : '✗'} ${name}`)
  }
  console.log(ok ? '\nPASS —— 共享沙箱休眠/唤醒，跨会话状态全保留' : '\nFAIL')
  process.exitCode = ok ? 0 : 1
} catch (e) {
  console.error('FAIL ——', e)
  process.exitCode = 1
} finally {
  s?.close()
  srv.kill('SIGTERM')
  if (results.sandboxId) await Sandbox.kill(results.sandboxId).catch(() => {})
  rmSync(work, { recursive: true, force: true })
}
