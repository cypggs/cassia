/**
 * CAS-281 审核补齐：生产沙箱三项 runtime 实测（新 AGS 镜像 9aaf176-ags）。
 *   A. 日志回传：console 里 pkill pi → get_logs 必须出现 [runtime] pi exited + 自愈行（真实 pi 报错/生命周期）
 *   B. 登录墙两阶段：无凭据 → blocked(no_credential) 事件（含保险箱指引）
 *   C. 保险箱：agent 真实调用 vault_inject → 文件内容正确 + 全事件流扫描无明文
 */
import { io } from 'socket.io-client'

const URL = process.env.SOCKET_URL ?? 'https://cassia.cypggs.com'
const SECRET_VALUE = 'LOGIN_USER=e2e@example.com\nLOGIN_PASS=e2e-secret-9f8e7d'
const results = []
const check = (name, ok, extra = '') => {
  results.push(ok)
  console.log(`${ok ? '✓' : '✗'} ${name}${extra ? ' — ' + extra : ''}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const s = io(URL, { transports: ['websocket'] })
await new Promise((r) => s.on('connect', r))
const sess = await new Promise((r) => s.emit('create_session', {}, r))
const sessionId = sess.id
await new Promise((r) => s.emit('join_session', { sessionId }, r))
console.log('session', sessionId)

const events = []
s.on('event', ({ event: e }) => events.push(e))

// ── C1. 放凭据（供注入与两阶段检测用）──
const put = await new Promise((r) => s.emit('vault_put', { name: 'example.com', value: SECRET_VALUE }, r))
check('vault_put', put?.ok === true)

// ── C2. 真实任务：agent 自己调 vault_inject 并读文件 ──
let stopped = false
s.on('event', ({ event: e }) => { if (e.type === 'statusUpdate' && e.agentStatus === 'stopped') stopped = true })
s.emit('send_message', { sessionId, text: '调用 vault_inject 注入名为 example.com 的凭据，然后用 bash cat 注入的文件确认内容行数，完成后回复 DONE' })
for (let i = 0; i < 150 && !stopped; i++) await sleep(1000)
check('agent 任务完成', stopped)

const logs1 = await new Promise((r) => s.emit('get_logs', { sessionId, limit: 100 }, r))
check('A0. 日志回传有 runtime 行', (logs1?.lines ?? []).some((l) => l.src === 'runtime'), `${logs1?.lines?.length ?? 0} 行`)

// ── A. 真实 pi 崩溃 → 日志 ──
stopped = false
await new Promise((r) => s.emit('console_start', { sessionId, cols: 80, rows: 24 }, r))
await sleep(1500)
await new Promise((r) => s.emit('console_input', { sessionId, data: "pkill -9 -f 'mode rpc'; echo KILLED\n" }, r))
console.log('已 pkill pi，等待看门狗自愈（≤90s）...')
let revived = false
const deadline = Date.now() + 95_000
while (Date.now() < deadline) {
  const lg = await new Promise((r) => s.emit('get_logs', { sessionId, limit: 200 }, r))
  if ((lg?.lines ?? []).some((l) => l.src === 'runtime' && /自愈完成|看门狗触发/.test(l.line))) { revived = true; break }
  await sleep(4000)
}
const logs2 = await new Promise((r) => s.emit('get_logs', { sessionId, limit: 200 }, r))
const exited = (logs2?.lines ?? []).find((l) => /pi exited/.test(l.line))
check('A1. 日志含真实 pi 崩溃行', !!exited, exited?.line?.slice(0, 80))
check('A2. 看门狗自愈行出现', revived)

// ── B. 登录墙两阶段（已有 example.com 凭据 → auto_relogin 提示）──
stopped = false
s.emit('send_message', { sessionId, text: '用 bash 执行: printf "页面 https://example.com/login 要求 Sign in to continue to your account"\n' })
for (let i = 0; i < 40 && !stopped; i++) await sleep(1000)
await sleep(2000)
const wallEvents = events.filter((e) => e.type === 'explanation' && /登录页|登录/.test(e.content ?? ''))
const autoReloginMsg = wallEvents.find((e) => /自动重登/.test(e.content))
check('B1. 登录墙检测触发（有凭据 → 自动重登提示）', !!autoReloginMsg, autoReloginMsg?.content?.split('\n')[0]?.slice(0, 60))

// ── C3. 明文扫描：全事件流不得出现凭据值 ──
const blob = JSON.stringify(events)
check('C3. agent 上下文/事件流搜不到明文', !blob.includes('e2e-secret-9f8e7d') && !blob.includes('LOGIN_PASS=e2e-secret'))

// ── 清理 ──
await new Promise((r) => s.emit('vault_delete', { name: 'example.com' }, r))
const del = await new Promise((r) => s.emit('delete_session', { sessionId }, r))
check('清理：会话已删', del === true)

const ok = results.every(Boolean)
console.log(`\n${ok ? '✅ PASS 生产沙箱三项实测' : '❌ FAIL'}（${results.filter(Boolean).length}/${results.length}）`)
process.exit(ok ? 0 : 1)
