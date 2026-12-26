/**
 * 免 LLM 冒烟套件（CAS-281 Stage 5 进 CI 用）——全链路除模型外全部真实：
 *
 *   本脚本 → socket-server → agent-runtime → pi（真实子进程）
 *
 * 用故意配错的模型启动（socket-server 侧 PI_MODEL 指向不存在的 provider），
 * pi 子进程向 stderr 打真实报错并退出 —— 断言三件事：
 *   1. sandboxUpdate 事件正常流转（running 状态到达）
 *   2. 日志回传管道可用：get_logs 能拿到 pi 的真实报错行（Stage 5 验收点）
 *   3. 控制面对 pi 进程死亡做看门狗自愈（15s 内出现 revive 日志行）
 *
 * CI 无 API key 时它就是「红了不许合」的门；有 key 时跑全量套件。
 *   node scripts/e2e-smoke.mjs
 */
import { io } from 'socket.io-client'

const URL = process.env.SOCKET_URL ?? 'http://localhost:4000'
const FAIL = (msg) => { console.error('❌', msg); process.exit(1) }

const s = io(URL, { transports: ['websocket'] })
const t0 = Date.now()
const el = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`.padStart(6)

let sessionId
let sawRunning = false
let sawLogPush = false

const timer = setTimeout(() => FAIL('冒烟超时（120s）'), 120_000)

s.on('connect', () => {
  console.log(el(), 'connected')
  s.emit('create_session', {}, (sess) => {
    if (!sess?.id) return FAIL('create_session 无返回')
    sessionId = sess.id
    console.log(el(), 'session', sessionId)
    s.emit('join_session', { sessionId }, (ack) => {
      if (!ack) return FAIL('join_session 被拒')
      // attach 触发 runtime 起真实 pi 子进程（模型是错的 → stderr 报错）
      s.emit('send_message', { sessionId, text: 'ping' })
      console.log(el(), 'message sent')
    })
  })
})

s.on('event', ({ event: e }) => {
  if (e.type === 'sandboxUpdate' && e.status === 'running') {
    sawRunning = true
    console.log(el(), 'sandboxUpdate running, sandbox =', e.sandboxId)
  }
})

s.on('logs_update', ({ lines }) => {
  if (Array.isArray(lines) && lines.length) {
    sawLogPush = true
    console.log(el(), `logs_update +${lines.length}`)
  }
})

setTimeout(async () => {
  if (!sawRunning) return FAIL('没看到 sandboxUpdate running —— 事件链路不通')
  const fetchLogs = () =>
    new Promise((resolve) => {
      s.emit('get_logs', { sessionId, limit: 200 }, (res) => resolve(res?.ok ? res.lines ?? [] : null))
    })
  let logs = await fetchLogs()
  if (!sawLogPush) return FAIL('没收到 logs_update 推送 —— 日志回传管道不通')
  if (!Array.isArray(logs)) return FAIL('get_logs 失败')
  const piErr = logs.filter((l) => l.src === 'pi' && /error|not found|invalid/i.test(l.line))
  if (!piErr.length) {
    console.log('当前日志：', logs.map((l) => `[${l.src}] ${l.line}`).join('\n'))
    return FAIL('日志里没有 pi 报错行 —— 排障窗口不可用')
  }
  console.log(el(), 'pi 报错行：', piErr[0].line.slice(0, 120))
  // 看门狗默认 60s 一轮探活，轮询等到自愈行出现（上限 100s）
  let revive = logs.filter((l) => l.src === 'runtime' && /自愈|revive/i.test(l.line))
  const deadline = Date.now() + 100_000
  while (!revive.length && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 3_000))
    logs = await fetchLogs()
    revive = logs.filter((l) => l.src === 'runtime' && /自愈|revive/i.test(l.line))
  }
  if (!revive.length) return FAIL('100s 内没有看门狗自愈日志 —— pi 进程死亡未被捕获')
  console.log(el(), '自愈行：', revive[0].line.slice(0, 120))
  console.log(`\n✅ PASS 冒烟：事件链路 + 日志回传（真实 pi 报错）+ 看门狗自愈 全部正常（${el().trim()}）`)
  clearTimeout(timer)
  process.exit(0)
}, 30_000)
