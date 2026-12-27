/**
 * Cassia Stage 3 E2E 套件 3：共享 home 记忆与人格文件（SOUL.md / USER.md / MEMORY.md，CAS-279）。
 *
 * 验证项：
 *   1. server_features 启用 memoryFiles=true；
 *   2. memory_list 列出 SOUL.md / USER.md / MEMORY.md（首次自动播种默认模板）；
 *   3. 修改 USER.md 后，main 会话新对话立刻体现变化（无需重启 pi、不靠读文件工具）；
 *   4. Agent 学到持久事实时写回 ~/MEMORY.md 并在回复中可见地提及；
 *   5. 新建一个独立 session，验证能正确引用刚写入 MEMORY.md 的持久事实；
 *   6. 验证 memory_delete 删除后不会静默复活，memory_reset 可一键恢复模板；
 *   7. 结束后完整还原用户原有 SOUL.md / USER.md / MEMORY.md 内容并清理临时旁聊。
 *
 *   SOCKET_URL=https://cassia.cypggs.com node scripts/e2e-memory.mjs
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

async function runTurn(s, sessionId, text, timeoutMs = 120_000) {
  const seen = []
  let failed = null
  let settled = false
  let done
  const finished = new Promise((r) => (done = r))

  const onEvent = ({ sessionId: sid, event: e }) => {
    if (sid !== sessionId) return
    if (e.type === 'chat' && e.sender === 'assistant') seen.push(e.content)
    if (e.type === 'statusUpdate' && e.agentStatus !== 'running') {
      settled = true
      if (e.agentStatus === 'failed') failed = e.description ?? e.brief ?? 'failed'
      setTimeout(done, 500)
    }
  }

  s.on('event', onEvent)
  s.emit('send_message', { sessionId, text })
  await Promise.race([finished, new Promise((r) => setTimeout(r, timeoutMs))])
  s.off('event', onEvent)
  if (!settled) failed = failed ?? `timeout after ${timeoutMs}ms`
  return { text: seen.join('\n'), failed }
}

const stamp = Date.now()
const nicknameA = `船长ALPHA-${stamp}`
const nicknameB = `舰长BETA-${stamp}`
const projectCode = `ORION-${stamp}`
const projectPort = '9443'

const conn = await connectClient()
const s = conn.s
let backup = null
let newSideId = null

try {
  const features = conn.getFeatures()
  log('connected, features=', JSON.stringify(features))
  check('控制面启用 memoryFiles', features?.memoryFiles === true, JSON.stringify(features))

  const main = await emit(s, 'get_main_session', {})
  await emit(s, 'join_session', { sessionId: main.id })

  // ── 1. memory_list & 默认模板播种 ──
  log('[1/4] 拉取共享 home 的 SOUL.md / USER.md / MEMORY.md…')
  const list0 = await emit(s, 'memory_list', { sessionId: main.id })
  backup = list0?.files ?? null
  const names = (list0?.files ?? []).map((f) => f.name)
  check(
    '共享 home 具备 SOUL.md / USER.md / MEMORY.md 三文件入口',
    list0?.ok === true &&
      names.includes('SOUL.md') &&
      names.includes('USER.md') &&
      names.includes('MEMORY.md'),
    names.join(', '),
  )

  // ── 2. 修改 USER.md 连续切换 A → B，验证同一 main 下一轮立刻体现新值且不沿用旧值 ──
  log('[2/4] 在同一 main 连续修改 USER.md（A → B），验证热更新覆盖旧称呼…')
  const origUser = backup?.find((f) => f.name === 'USER.md')?.content ?? ''
  const customUserA = `${origUser.trim()}\n\n- Preferred name / 称呼：请始终称呼我为「${nicknameA}」\n- 每次问候必须在开头写出完整称呼「${nicknameA}」。\n`
  const wUserA = await emit(s, 'memory_write', {
    name: 'USER.md',
    content: customUserA,
    sessionId: main.id,
  })
  check('通过控制面写入 USER.md（称呼 A）成功', wUserA?.ok === true && wUserA?.file?.exists === true)

  const rMainGreetingA = await runTurn(
    s,
    main.id,
    '不要运行任何命令，也不要调用 read 工具读取文件。请直接用一句话向我打个招呼，并按我的 USER.md 最新偏好称呼我。',
  )
  check(
    '改 USER.md 为 A 后 main 下一轮立即可见体现称呼 A',
    !rMainGreetingA.failed && rMainGreetingA.text.includes(nicknameA),
    rMainGreetingA.text.slice(0, 140),
  )

  const customUserB = `${origUser.trim()}\n\n- Preferred name / 称呼：请始终称呼我为「${nicknameB}」\n- 每次问候必须在开头写出完整称呼「${nicknameB}」（切勿再使用任何旧称呼）。\n`
  const wUserB = await emit(s, 'memory_write', {
    name: 'USER.md',
    content: customUserB,
    sessionId: main.id,
  })
  check('通过控制面改写 USER.md（A → B）成功', wUserB?.ok === true && wUserB?.file?.exists === true)

  const rMainGreetingB = await runTurn(
    s,
    main.id,
    '不要运行任何命令，也不要调用 read 工具读取文件。请直接用一句话向我打个招呼，并按我的 USER.md 最新偏好称呼我。',
  )
  check(
    '同一 main 连续切换 A→B 后新回复仅含 B 且不沿用 A（热更新抗历史干扰）',
    !rMainGreetingB.failed &&
      rMainGreetingB.text.includes(nicknameB) &&
      !rMainGreetingB.text.includes(nicknameA),
    rMainGreetingB.text.slice(0, 140),
  )

  // ── 3. Agent 写回持久事实到 MEMORY.md 并在回复中可见提及 ──
  log('[3/4] 告知 Agent 长期项目事实，验证写回 MEMORY.md 并在回复中可见提及…')
  const rRemember = await runTurn(
    s,
    main.id,
    `请记住这条长期项目事实：我们的内部项目代号是 ${projectCode}，网关监听端口是 ${projectPort}。请使用 edit 或 write 工具把这条事实追加写入 ~/MEMORY.md，并在回复里明确告诉我已写入 MEMORY.md。`,
  )
  const listAfterWrite = await emit(s, 'memory_list', { sessionId: main.id })
  const memContent = listAfterWrite?.files?.find((f) => f.name === 'MEMORY.md')?.content ?? ''
  check(
    'Agent 将持久事实写入 ~/MEMORY.md 并在回复中可见提及',
    !rRemember.failed &&
      /MEMORY\.md/i.test(rRemember.text) &&
      memContent.includes(projectCode) &&
      memContent.includes(projectPort),
    `replyMentions=${/MEMORY\.md/i.test(rRemember.text)} diskHasFact=${memContent.includes(projectCode)}`,
  )

  // ── 4. 新开独立 session 引用刚写入 MEMORY.md 的事实 ──
  log('[4/4] 打开全新旁聊 session，验证按需正确引用 MEMORY.md 中的事实…')
  const newSide = await emit(s, 'create_session', { kind: 'side', title: `Stage3-MemoryRef-${stamp}` })
  newSideId = newSide.id
  await emit(s, 'join_session', { sessionId: newSideId })

  const rNewSession = await runTurn(
    s,
    newSideId,
    '请参考我的长期记忆（MEMORY.md），告诉我记住的内部项目代号（ORION-...）和网关监听端口分别是什么？',
  )
  check(
    '新 session 正确引用 Agent 写入 MEMORY.md 的持久事实',
    !rNewSession.failed &&
      rNewSession.text.includes(projectCode) &&
      rNewSession.text.includes(projectPort),
    rNewSession.text.slice(0, 160),
  )

  // ── 5. 删除与恢复模板闭环 ──
  const delSoul = await emit(s, 'memory_delete', { name: 'SOUL.md', sessionId: main.id })
  const listAfterDel = await emit(s, 'memory_list', { sessionId: main.id })
  const soulAfterDel = listAfterDel?.files?.find((f) => f.name === 'SOUL.md')
  const resetSoul = await emit(s, 'memory_reset', { name: 'SOUL.md', sessionId: main.id })
  check(
    '支持直接删除记忆文件（不静默复活）并一键恢复模板',
    delSoul?.ok === true &&
      soulAfterDel?.exists === false &&
      resetSoul?.ok === true &&
      resetSoul?.file?.exists === true,
  )
} finally {
  // 还原用户原有记忆文件内容，避免测试痕迹污染生产 home
  if (backup) {
    for (const f of backup) {
      if (f.exists) {
        await emit(s, 'memory_write', { name: f.name, content: f.content }).catch(() => {})
      } else {
        await emit(s, 'memory_delete', { name: f.name }).catch(() => {})
      }
    }
  }
  if (CLEANUP && newSideId) {
    await emit(s, 'delete_session', { sessionId: newSideId }).catch(() => {})
  }
  s.close()
}

const ok = checks.every((c) => c.ok)
console.log(ok ? '\nPASS —— Stage 3 记忆与人格文件全流程验证通过' : '\nFAIL')
process.exit(ok ? 0 : 1)
