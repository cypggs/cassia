/**
 * Cassia Stage 3 E2E 套件 1：插话式控制面（steer + 作业注册表 + 即时停止，CAS-279）。
 *
 * 验证项：
 *   1. server_features 启用 steerControlPlane=true；
 *   2. 长任务执行中观察到 jobUpdate（jobId、interruptible=true、running/during_tool）；
 *   3. 执行中途发 steer 改方向：
 *      - 保留第一步已产出的共享文件（不丢已做工作）；
 *      - 按新方向产出第二步文件（不走旧方向）；
 *      - 时间线记录带 steer=true 的用户消息，jobUpdate 显示 steerCount >= 1；
 *   4. 长阻塞命令（sleep 45）执行中点停止（abort）：
 *      - 6 秒内即时收敛为 stopped，且被中断命令的尾部标记绝不出现。
 *
 *   SOCKET_URL=https://cassia.cypggs.com node scripts/e2e-steer.mjs
 */
import { io } from 'socket.io-client'

const URL = process.env.SOCKET_URL ?? 'http://localhost:4000'
const CLEANUP = process.env.E2E_KEEP_SESSIONS !== '1'

const t0 = Date.now()
const el = () => ((Date.now() - t0) / 1000).toFixed(1).padStart(5)
const log = (...a) => console.log(`${el()}s`, ...a)

const checks = []
const check = (name, ok, extra = '') => {
  checks.push({ name, ok, extra })
  console.log(`  ${ok ? '✓' : '✗'} ${name}${extra ? ' — ' + extra : ''}`)
}

function connectClient() {
  return new Promise((resolve, reject) => {
    const s = io(URL, { transports: ['websocket'] })
    let features = null
    s.on('server_features', (f) => { features = f })
    s.on('connect', () => setTimeout(() => resolve({ s, getFeatures: () => features }), 150))
    s.on('connect_error', reject)
    setTimeout(() => reject(new Error('connect timeout')), 15_000)
  })
}

const emit = (s, ev, payload = {}) =>
  new Promise((resolve) => s.emit(ev, payload, resolve))

async function runConsoleCmd(s, sessionId, cmd, waitMs = 2500) {
  let out = ''
  const onData = ({ sessionId: sid, data }) => {
    if (sid === sessionId) out += data
  }
  s.on('console_data', onData)
  await emit(s, 'console_start', { sessionId, cols: 120, rows: 30 })
  await new Promise((r) => setTimeout(r, 600))
  const marker = `__CEND_${Date.now()}__`
  s.emit('console_input', { sessionId, data: `${cmd}; echo ${marker}\n` })
  const deadline = Date.now() + waitMs
  while (Date.now() < deadline && !out.includes(marker)) {
    await new Promise((r) => setTimeout(r, 150))
  }
  s.off('console_data', onData)
  return out
}

const stamp = Date.now()
const step1File = `cassia-steer-s1-${stamp}.txt`
const step2File = `cassia-steer-s2-${stamp}.txt`
const step1Val = `STEP1-KEPT-${stamp}`
const steerVal = `STEERED-NEW-DIR-${stamp}`
const oldPlanVal = `OLD-DIRECTION-${stamp}`

const conn = await connectClient()
const s = conn.s
let sideId = null

try {
  const features = conn.getFeatures()
  log('connected, features=', JSON.stringify(features))
  check('控制面启用 steerControlPlane', features?.steerControlPlane === true, JSON.stringify(features))

  const side = await emit(s, 'create_session', { kind: 'side', title: `Stage3-Steer-${stamp}` })
  sideId = side.id
  await emit(s, 'join_session', { sessionId: sideId })

  // ── 测试 A：长任务执行中途插话改方向，保留已完成工作 ──
  log('[1/2] 启动两阶段长任务并在第一步执行中发送 steer 改方向…')
  const jobSnapshots = []
  const steerChats = []
  const assistantTexts = []
  let steeredSent = false
  let steerAck = null
  let settled = false
  let doneA
  const finishedA = new Promise((r) => (doneA = r))

  const onEventA = ({ sessionId: sid, event: e }) => {
    if (sid !== sideId) return
    if (e.type === 'jobUpdate') jobSnapshots.push(e.job)
    if (e.type === 'chat' && e.sender === 'user' && e.steer) steerChats.push(e)
    if (e.type === 'chat' && e.sender === 'assistant') assistantTexts.push(e.content)
    // 在第一步 bash 工具开始执行后立刻发高优先级插话（不中断第一步已写文件，改写第二步方向）
    if (!steeredSent && e.type === 'toolUsed' && e.status === 'running') {
      steeredSent = true
      log('  检测到工具运行中，发送 steer 改方向…')
      void emit(s, 'steer', {
        sessionId: sideId,
        text: `中途插话改方向：请完整保留刚才第一步写好的 ~/${step1File} 不要删除；第二步不要再写 ${oldPlanVal}，改为把 ${steerVal} 写入 ~/${step2File}，并在最终回复里明确写出 STEER_CONFIRMED_${stamp}。`,
      }).then((ack) => {
        steerAck = ack
        log('  steer ack =', JSON.stringify(ack))
      })
    }
    if (e.type === 'statusUpdate' && e.agentStatus !== 'running') {
      settled = true
      setTimeout(doneA, 600)
    }
  }

  s.on('event', onEventA)
  s.emit('send_message', {
    sessionId: sideId,
    text: `请分两步严格顺序执行（每步单独调用一次 bash 工具）：
第 1 步：用 bash 执行 \`echo "${step1Val}" > ~/${step1File} && sleep 6 && echo STEP1_READY\`。
第 2 步：等第 1 步完全结束后，再发起第二次 bash 工具调用，把 "${oldPlanVal}" 写入 ~/${step2File} 并回复 DONE。`,
  })

  await Promise.race([finishedA, new Promise((r) => setTimeout(r, 120_000))])
  s.off('event', onEventA)

  const seenRunningJob = jobSnapshots.some((j) => !!j.jobId && j.interruptible === true)
  const seenSteeredJob = jobSnapshots.some((j) => j.steerCount >= 1 || j.status === 'steering')
  check('作业注册表实时推送 jobId 与可中断点', seenRunningJob, `snapshots=${jobSnapshots.length}`)
  check(
    '运行中插话成功注入且记录 steer 标记',
    steeredSent && steerAck?.ok === true && steerChats.length >= 1 && seenSteeredJob,
    `ack=${JSON.stringify(steerAck)} steerChats=${steerChats.length}`,
  )

  const diskCheck = await runConsoleCmd(
    s,
    sideId,
    `echo "S1=$(cat ~/${step1File} 2>/dev/null || echo MISSING)" && echo "S2=$(cat ~/${step2File} 2>/dev/null || echo MISSING)"`,
    4000,
  )
  check('插话改方向后保留第一步已做工作', settled && diskCheck.includes(`S1=${step1Val}`), `s1=${step1File}`)
  check(
    '插话改方向后按新方向完成且未落旧方向',
    diskCheck.includes(`S2=${steerVal}`) && !diskCheck.includes(oldPlanVal),
    diskCheck.replace(/\r?\n/g, ' ').slice(0, 180),
  )

  // ── 测试 B：长任务运行中点击停止（abort）即时生效 ──
  log('[2/2] 启动 45s 阻塞任务并测试停止按钮（abort）即时生效…')
  let abortTriggeredAt = 0
  let abortSettledAt = 0
  let sawShouldNotReach = false
  let doneB
  const finishedB = new Promise((r) => (doneB = r))

  const onEventB = ({ sessionId: sid, event: e }) => {
    if (sid !== sideId) return
    if (e.type === 'toolUsed' && e.detail?.terminal) {
      if (e.detail.terminal.output.join('').includes('ABORT_LEAKED_END')) sawShouldNotReach = true
    }
    if (e.type === 'chat' && e.sender === 'assistant' && e.content.includes('ABORT_LEAKED_END')) {
      sawShouldNotReach = true
    }
    if (!abortTriggeredAt && e.type === 'toolUsed' && e.status === 'running') {
      abortTriggeredAt = Date.now()
      log('  阻塞命令已运行，立即发送 abort…')
      s.emit('abort', { sessionId: sideId })
    }
    if (abortTriggeredAt && e.type === 'statusUpdate' && e.agentStatus !== 'running') {
      abortSettledAt = Date.now()
      doneB()
    }
  }

  s.on('event', onEventB)
  s.emit('send_message', {
    sessionId: sideId,
    text: '请立即用 bash 执行命令：`echo ABORT_START && sleep 45 && echo ABORT_LEAKED_END`。',
  })

  await Promise.race([finishedB, new Promise((r) => setTimeout(r, 40_000))])
  s.off('event', onEventB)

  const abortElapsed = abortTriggeredAt && abortSettledAt ? abortSettledAt - abortTriggeredAt : -1
  check(
    '停止按钮（abort）在长阻塞命令中即时生效（<6s）且未继续执行',
    abortElapsed >= 0 && abortElapsed < 6_000 && !sawShouldNotReach,
    `elapsed=${abortElapsed}ms leaked=${sawShouldNotReach}`,
  )

  // 清理测试临时文件
  await runConsoleCmd(s, sideId, `rm -f ~/${step1File} ~/${step2File}`, 3000)
} finally {
  if (CLEANUP && sideId) {
    await emit(s, 'delete_session', { sessionId: sideId }).catch(() => {})
  }
  s.close()
}

const ok = checks.every((c) => c.ok)
console.log(ok ? '\nPASS —— Stage 3 插话控制面与即时停止全流程验证通过' : '\nFAIL')
process.exit(ok ? 0 : 1)
