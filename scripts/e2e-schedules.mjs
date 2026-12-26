/**
 * Cassia Stage 4 E2E 套件 2：定时任务（Cron）+ 条件型 Hook + 主动汇报与今昔对比（CAS-280）。
 *
 * 验证项：
 *   1. server_features 启用 scheduler=true；
 *   2. 建一个每分钟定时任务（`* * * * *`），等待控制面准时自动触发、在共享沙箱读取标志文件并汇报回 main；
 *   3. 暂停该定时任务后，跨过下一个分钟边界不再执行（wakeCount 保持不变）；
 *   4. 建一个条件型 Hook（`every 15s` 轻量脚本轮询共享沙箱文件）：
 *      - 首次采集基线（wakeCount=0，零 token）；
 *      - 文件未变化时继续轮询但不唤醒 Agent（checkCount 递增、wakeCount 保持 0）；
 *      - 修改沙箱文件后下一次轮询检测到变化，唤醒 Agent 并主动汇报回 main（origin.kind='proactive'）；
 *      - 再次保持不变时不再唤醒 Agent；
 *   5. 发出前「今昔对比（Now-vs-Then）」检查：验证条件已消失（verifyScript 返回非零）时静默取消打扰，
 *      run 记为 `suppressed / obsolete_suppressed`，main 不收到多余通知；
 *   6. 测后删除所有测试任务与沙箱临时文件。
 *
 *   SOCKET_URL=https://cassia.cypggs.com node scripts/e2e-schedules.mjs
 */
import { randomInt } from 'node:crypto'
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
    s.on('connect', () => setTimeout(() => resolve({ s, getFeatures: () => features }), 200))
    s.on('connect_error', reject)
    setTimeout(() => reject(new Error('connect timeout')), 15_000)
  })
}

const emit = (s, ev, payload = {}) =>
  new Promise((resolve) => s.emit(ev, payload, resolve))

async function runShellInSandbox(s, sessionId, cmd) {
  const start = await emit(s, 'console_start', { sessionId, cols: 120, rows: 30 })
  if (!start?.ok) throw new Error('测试终端启动失败')
  await new Promise((r) => setTimeout(r, 800))
  const doneToken = `DONE_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
  let buf = ''
  const done = new Promise((resolve, reject) => {
    const onData = ({ sessionId: sid, data }) => {
      if (sid !== sessionId) return
      buf += data
      if (buf.includes(doneToken)) {
        s.off('console_data', onData)
        resolve(buf)
      }
    }
    s.on('console_data', onData)
    setTimeout(() => {
      s.off('console_data', onData)
      reject(new Error('终端未确认命令已执行'))
    }, 20_000)
  })
  s.emit('console_input', { sessionId, data: `${cmd} && echo ${doneToken.slice(0, 5)}''${doneToken.slice(5)}\n` })
  await done
}

const stamp = Date.now()
// Independent public fixture value, impossible to infer from the task title.
const cronReading = `blue-orchid-${randomInt(100000, 1000000)}`
const cronFile = `stage4-cron-${stamp}.txt`
const hookFile = `stage4-hook-${stamp}.txt`
const hookBaseVal = `BASE-${stamp}`
const hookChangedVal = `ALERT-${stamp}`

const conn = await connectClient()
const s = conn.s
let sideId = null
const createdTaskIds = []
const mainIncomingEvents = []

try {
  const features = conn.getFeatures()
  log('connected, features=', JSON.stringify(features))
  check('控制面启用 scheduler', features?.scheduler === true, JSON.stringify(features))

  const main = await emit(s, 'get_main_session', {})
  await emit(s, 'join_session', { sessionId: main.id })
  s.on('event', ({ sessionId: sid, event: e }) => {
    if (sid === main.id) mainIncomingEvents.push(e)
  })

  // 用独立旁聊的 Console PTY 在共享沙箱写入测试标志文件（不污染 main 对话）
  const side = await emit(s, 'create_session', { kind: 'side', title: `Stage4-SchedHelper-${stamp}` })
  sideId = side.id
  await emit(s, 'join_session', { sessionId: sideId })
  await runShellInSandbox(
    s,
    sideId,
    `printf '%s\n' '${cronReading}' > ~/${cronFile} && printf '%s\n' '${hookBaseVal}' > ~/${hookFile}`,
  )

  // ── 1. 每分钟 Cron 定时任务：准时自动触发并汇报回 main ──
  log('[1/4] 创建每分钟定时任务 (* * * * *)，等待控制面准时自动执行并汇报到 main…')
  const cronCreate = await emit(s, 'schedule_create', {
    title: `每分钟巡检-${stamp}`,
    kind: 'cron',
    scheduleExpr: '* * * * *',
    prompt: `请用 read 或 bash 读取 ~/${cronFile} 的内容，这是公开的园艺看板测试数据，请向主聊天逐字汇报文件中的完整花卉品种编号，保留连字符。`,
  })
  check('创建每分钟定时任务成功', cronCreate?.ok === true && !!cronCreate?.task?.id, `nextRunAt=${cronCreate?.task?.nextRunAt}`)
  const cronId = cronCreate.task.id
  createdTaskIds.push(cronId)

  let cronReported = null
  const cronDeadline = Date.now() + 140_000
  while (Date.now() < cronDeadline) {
    const runsRes = await emit(s, 'schedule_runs', { taskId: cronId, limit: 10 })
    const rep = (runsRes?.runs ?? []).find((r) => r.status === 'reported')
    if (rep) {
      cronReported = rep
      break
    }
    await new Promise((r) => setTimeout(r, 3_000))
  }
  const mainReportEv = mainIncomingEvents.find(
    (e) =>
      e.type === 'chat' &&
      e.origin?.kind === 'scheduled' &&
      e.origin?.sourceTaskId === cronId &&
      e.content.includes(cronReading),
  )
  check(
    '每分钟定时任务准时触发、在共享沙箱执行并汇报到 main',
    !!cronReported && !!mainReportEv && cronReported.startedAt >= cronCreate.task.nextRunAt &&
      cronReported.startedAt - cronCreate.task.nextRunAt <= 15_000,
    `lagMs=${cronReported?.startedAt - cronCreate.task.nextRunAt} runStatus=${cronReported?.status} reportEventId=${cronReported?.reportEventId ?? 'none'}`,
  )

  // ── 2. 暂停定时任务后不再执行 ──
  log('[2/4] 暂停定时任务，验证跨过下一分钟窗口不再执行…')
  const pauseRes = await emit(s, 'schedule_update', { taskId: cronId, status: 'paused' })
  const wakeBeforePause = pauseRes?.task?.wakeCount ?? 1
  check('暂停定时任务状态切换为 paused', pauseRes?.ok === true && pauseRes?.task?.status === 'paused', `wakeCount=${wakeBeforePause}`)

  // 等待跨过至少下一个整分钟 + 12s 调度周期（最多 75s）
  const msToNextMin = 60_000 - (Date.now() % 60_000)
  const waitPauseMs = Math.min(75_000, msToNextMin + 13_000)
  const verifyPauseAt = Date.now() + waitPauseMs
  // Let the pause window elapse while exercising the independent Hook.

  // ── 3. 条件型 Hook：无变化不唤醒（0 token），变化时立刻唤醒并汇报回 main ──
  log('[3/4] 创建条件型 Hook (every 15s)，验证无变化零唤醒、变化才唤醒并汇报到 main…')
  const hookCreate = await emit(s, 'schedule_create', {
    title: `文件变化监控-${stamp}`,
    kind: 'hook',
    scheduleExpr: 'every 15s',
    checkScript: `cat ~/${hookFile}`,
    verifyScript: `test -s ~/${hookFile}`,
    prompt: `监控文件 ~/${hookFile} 的内容发生了变化，请用一句话把最新变化后的精确值汇报给主聊天。`,
  })
  check('创建条件型 Hook 成功', hookCreate?.ok === true && !!hookCreate?.task?.id)
  const hookId = hookCreate.task.id
  createdTaskIds.push(hookId)

  // 等至少 2 次自动轮询（基线 + 无变化），确认 checkCount >= 2 且 wakeCount === 0
  let hookTask = null
  const baseDeadline = Date.now() + 45_000
  while (Date.now() < baseDeadline) {
    const res = await emit(s, 'schedule_list', {})
    hookTask = (res?.tasks ?? []).find((t) => t.id === hookId)
    if (hookTask && hookTask.checkCount >= 2) break
    await new Promise((r) => setTimeout(r, 2_500))
  }
  check(
    '条件型 Hook 采集基线及无变化轮询期间零唤醒（不烧 token）',
    !!hookTask && hookTask.checkCount >= 2 && hookTask.wakeCount === 0,
    `checks=${hookTask?.checkCount} wakes=${hookTask?.wakeCount} lastStatus=${hookTask?.lastRunStatus}`,
  )

  // 修改共享沙箱内的被监控文件 → 等待 Hook 自动感知变化并唤醒 Agent 汇报到 main
  log(`修改共享沙箱文件 ~/${hookFile} 为 ${hookChangedVal}…`)
  await runShellInSandbox(s, sideId, `printf '%s\n' '${hookChangedVal}' > ~/${hookFile}`)

  let hookReported = null
  const hookChangeDeadline = Date.now() + 120_000
  while (Date.now() < hookChangeDeadline) {
    const runsRes = await emit(s, 'schedule_runs', { taskId: hookId, limit: 10 })
    const rep = (runsRes?.runs ?? []).find((r) => r.status === 'reported')
    if (rep) {
      hookReported = rep
      break
    }
    await new Promise((r) => setTimeout(r, 3_000))
  }
  const hookMainEv = mainIncomingEvents.find(
    (e) =>
      e.type === 'chat' &&
      e.origin?.kind === 'proactive' &&
      e.origin?.sourceTaskId === hookId &&
      e.content.includes(hookChangedVal),
  )
  const listAfterChange = await emit(s, 'schedule_list', {})
  const hookAfterChange = (listAfterChange?.tasks ?? []).find((t) => t.id === hookId)
  check(
    '监控条件变化时 Hook 自动唤醒 Agent 并将结果汇报到 main',
    !!hookReported && !!hookMainEv && hookAfterChange?.wakeCount === 1,
    `checks=${hookAfterChange?.checkCount} wakes=${hookAfterChange?.wakeCount} reportEventId=${hookReported?.reportEventId}`,
  )

  // 再等一轮无变化轮询，确认不再重复唤醒
  const checksBeforeStable = hookAfterChange?.checkCount ?? 0
  const stableDeadline = Date.now() + 30_000
  let hookStable = hookAfterChange
  while (Date.now() < stableDeadline) {
    const res = await emit(s, 'schedule_list', {})
    hookStable = (res?.tasks ?? []).find((t) => t.id === hookId)
    if (hookStable && hookStable.checkCount > checksBeforeStable) break
    await new Promise((r) => setTimeout(r, 2_500))
  }
  check(
    '变化稳定后后续轮询恢复零唤醒（wakeCount 保持 1）',
    !!hookStable && hookStable.checkCount > checksBeforeStable && hookStable.wakeCount === 1,
    `checks=${hookStable?.checkCount} wakes=${hookStable?.wakeCount}`,
  )

  await new Promise((r) => setTimeout(r, Math.max(0, verifyPauseAt - Date.now())))
  const listAfterPause = await emit(s, 'schedule_list', {})
  const cronAfterPause = (listAfterPause?.tasks ?? []).find((t) => t.id === cronId)
  check(
    '定时任务暂停后跨过调度窗口不再执行',
    cronAfterPause?.status === 'paused' && cronAfterPause?.wakeCount === wakeBeforePause,
    `wakeCount=${cronAfterPause?.wakeCount} (expected ${wakeBeforePause})`,
  )

  // ── 4. 今昔对比检查：理由已消失则静默取消，不打扰 main ──
  log('[4/4] 验证发出前「今昔对比」：verifyScript 条件已消失时不打扰 main…')
  const nowThenTask = await emit(s, 'schedule_create', {
    title: `今昔对比防打扰-${stamp}`,
    kind: 'cron',
    scheduleExpr: '0 * * * *',
    status: 'paused',
    verifyScript: `test -f ~/nonexistent-alert-${stamp}.flag`,
    prompt: '请写一句简短的告警汇报（不要输出 NO_REPORT）。',
  })
  const ntId = nowThenTask?.task?.id
  if (ntId) createdTaskIds.push(ntId)
  const mainCountBeforeNt = mainIncomingEvents.filter((e) => e.type === 'chat' && e.origin?.sourceTaskId === ntId).length
  const ntRun = await emit(s, 'schedule_run_now', { taskId: ntId, forceWake: true })
  const mainCountAfterNt = mainIncomingEvents.filter((e) => e.type === 'chat' && e.origin?.sourceTaskId === ntId).length
  check(
    '发出前今昔对比发现理由已消失时静默取消（suppressed，不打扰 main）',
    ntRun?.ok === true &&
      ntRun?.run?.status === 'suppressed' &&
      ntRun?.run?.nowThenVerdict === 'obsolete_suppressed' &&
      mainCountAfterNt === mainCountBeforeNt,
    `status=${ntRun?.run?.status} verdict=${ntRun?.run?.nowThenVerdict} mainDelta=${mainCountAfterNt - mainCountBeforeNt}`,
  )
} finally {
  if (CLEANUP) {
    for (const id of createdTaskIds) {
      await emit(s, 'schedule_delete', { taskId: id }).catch(() => {})
    }
    if (sideId) {
      await runShellInSandbox(s, sideId, `rm -f ~/${cronFile} ~/${hookFile}`).catch(() => {})
      await emit(s, 'delete_session', { sessionId: sideId }).catch(() => {})
    }
  }
  s.close()
}

const ok = checks.every((c) => c.ok)
console.log(ok ? '\nPASS —— Stage 4 定时任务/Hook/今昔对比全流程验证通过' : '\nFAIL')
process.exit(ok ? 0 : 1)
