/**
 * Cassia Stage 2 端到端验证：主聊天 + 旁聊模式（CAS-278）。
 *
 * 覆盖全部核心验收项（兼容本机与公网生产 SOCKET_URL=https://cassia.cypggs.com）：
 *   1. /healthz 报告 mainSideChat=true & sharedSandbox=true；
 *   2. 唯一主聊天自动就绪（重复调用 get_main_session 返回同一 ID），且不可删除、不可归档；
 *   3. 主聊天与旁聊 A 并行执行：共享同一 sandboxId、互不阻塞、文件互通、上下文严格不串扰；
 *   4. 旁聊首条消息后异步自动生成短标题（不阻塞对话）；
 *   5. 旁聊改名 / 置顶 / 归档 / 取消归档 / 删除全流程；
 *   6. 跨聊关键词搜索（同时命中主聊、活跃旁聊、已归档旁聊，带 eventId 与 snippet）；
 *   7. 旁聊结论「发回主聊天」：摘要卡片带 origin.kind='side_summary' 写入 main，
 *      且 main 在下一轮对话中无需读文件即可直接引用该旁聊结论！
 *
 * 运行结束后自动清理本测试创建的临时旁聊和共享 home 测试文件（不污染生产）。
 *
 *   SOCKET_URL=https://cassia.cypggs.com node scripts/e2e-main-side.mjs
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

async function runTurn(s, sessionId, text, timeoutMs = 120_000, allowDeleteTokens = []) {
  const seen = []
  let sandboxId = null
  let failed = null
  let settled = false
  let done
  const finished = new Promise((r) => (done = r))

  const onEvent = ({ sessionId: sid, event: e }) => {
    if (sid !== sessionId) return
    if (e.type === 'sandboxUpdate') sandboxId = e.sandboxId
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
    if (e.type === 'toolUsed' && e.detail?.terminal) {
      const out = e.detail.terminal.output.join('')
      if (out.trim()) seen.push(out)
    }
    if (e.type === 'chat' && e.sender === 'assistant') seen.push(e.content)
    if (e.type === 'statusUpdate' && e.agentStatus !== 'running') {
      settled = true
      if (e.agentStatus === 'failed') failed = e.description ?? e.brief ?? 'failed'
      setTimeout(done, 400)
    }
  }

  s.on('event', onEvent)
  const startedAt = Date.now()
  s.emit('send_message', { sessionId, text })
  let timer
  await Promise.race([
    finished,
    new Promise((r) => {
      timer = setTimeout(r, timeoutMs)
    }),
  ])
  clearTimeout(timer)
  const endedAt = Date.now()
  s.off('event', onEvent)
  if (!settled) failed = failed ?? `timeout after ${timeoutMs}ms`
  if (failed) console.error(`[${sessionId}] FAILED: ${failed}`)
  return { text: seen.join('\n'), sandboxId, failed, startedAt, endedAt }
}

const stamp = Date.now()
const sharedFile = `cassia-stage2-${stamp}.txt`
const sharedVal = `S2-SHARED-${stamp}`
const sideSecret = `SIDE-ONLY-SECRET-${stamp}`
const sideConclusion = `CONCLUSION-ZEPHYR-${stamp}`
const searchTagMain = `S2-SEARCH-MAIN-${stamp}`
const searchTagSide = `S2-SEARCH-SIDE-${stamp}`
const searchTagArch = `S2-SEARCH-ARCH-${stamp}`

const createdSides = []
const conn = await connectClient()
const s = conn.s
const updatedEvents = []
s.on('session_updated', ({ session }) => updatedEvents.push(session))

try {
  // ── 1. server_features（直连 :4000 时顺带核验 /healthz；经反代域名访问时 /healthz 由前端接管，以 server_features 为准）──
  const health = await fetch(`${URL}/healthz`)
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null)
  const features = conn.getFeatures()
  log('connected, features=', JSON.stringify(features))
  const healthMatches = !health || (health.mainSideChat === true && health.sharedSandbox === true)
  check(
    '服务启用 mainSideChat 与 sharedSandbox',
    features?.mainSideChat === true && features?.sharedSandbox === true && healthMatches,
    JSON.stringify({ features, health: health ?? '(proxied)' }),
  )

  // ── 2. 唯一主聊天 + 不可删不可归档保护 ──
  const main1 = await emit(s, 'get_main_session', {})
  const main2 = await emit(s, 'get_main_session', {})
  const list0 = await emit(s, 'list_sessions', { includeArchived: true })
  const mainCount = list0.filter((x) => x.kind === 'main').length
  check('用户有且仅有一个 main session', !!main1 && main1.kind === 'main' && main1.id === main2?.id && mainCount === 1, `main=${main1?.id} count=${mainCount}`)

  const delMain = await emit(s, 'delete_session', { sessionId: main1.id })
  const archMain = await emit(s, 'archive_session', { sessionId: main1.id, archived: true })
  check('main session 不可删除、不可归档', delMain === false && archMain === false)

  // ── 3. 新建两个旁聊 + 并行对话（main 与 sideA 并发）──
  const sideA = await emit(s, 'create_session', { kind: 'side' })
  const sideB = await emit(s, 'create_session', { kind: 'side' })
  createdSides.push(sideA.id, sideB.id)
  check('新建的旁聊 kind=side', sideA.kind === 'side' && sideB.kind === 'side')

  const joinMain = await emit(s, 'join_session', { sessionId: main1.id })
  const joinSideA = await emit(s, 'join_session', { sessionId: sideA.id })
  await emit(s, 'join_session', { sessionId: sideB.id })

  const lastSbxFromJoin = (ack) =>
    [...(ack?.events ?? [])].reverse().find((e) => e.type === 'sandboxUpdate')?.sandboxId ??
    ack?.session?.sandboxId ??
    null

  log('[1/4] main 与 sideA 并行执行，并验证文件互通 + 自动标题…')
  const [rMain, rSideA] = await Promise.all([
    runTurn(
      s,
      main1.id,
      `用 bash 执行：sleep 2 && echo "${sharedVal}" > ~/${sharedFile} && echo MAIN_DONE_${searchTagMain}。执行完简洁回复 MAIN_OK（带上 ${searchTagMain}）。`,
    ),
    runTurn(
      s,
      sideA.id,
      `请帮我做一个旁聊专题实验（标记 ${searchTagSide}）：先记住一个绝不落盘的旁聊暗号 ${sideSecret}，并用 bash 执行 sleep 2 && echo SIDE_A_READY。最终结论编号为 ${sideConclusion}，请在回复里明确写出 ${sideConclusion}，绝对不要把暗号写入任何文件。`,
    ),
  ])

  const overlap = Math.min(rMain.endedAt, rSideA.endedAt) - Math.max(rMain.startedAt, rSideA.startedAt)
  // 已连接的热主聊不会每轮重发 sandboxUpdate，因此结合两轮结束后的 list_sessions 权威绑定校验共享沙箱
  const listAfterParallel = await emit(s, 'list_sessions', { includeArchived: true })
  const mainBoundSbx =
    listAfterParallel.find((x) => x.id === main1.id)?.sandboxId ??
    rMain.sandboxId ??
    lastSbxFromJoin(joinMain)
  const sideABoundSbx =
    listAfterParallel.find((x) => x.id === sideA.id)?.sandboxId ??
    rSideA.sandboxId ??
    lastSbxFromJoin(joinSideA)

  check('main 与 sideA 并行执行互不阻塞', !rMain.failed && !rSideA.failed && overlap > 0, `overlap=${overlap}ms`)
  check(
    'main 与 sideA 共享同一个 sandboxId',
    !!mainBoundSbx &&
      mainBoundSbx === sideABoundSbx &&
      (!rMain.sandboxId || rMain.sandboxId === mainBoundSbx) &&
      (!rSideA.sandboxId || rSideA.sandboxId === sideABoundSbx),
    `main=${mainBoundSbx} sideA=${sideABoundSbx}`,
  )
  check('main 与 sideA 实时事件零串扰', !rMain.text.includes(sideSecret) && !rSideA.text.includes(sharedVal))

  // 等待异步短标题落库（最多 6s，绝不阻塞前面主对话）
  let sideATitled = null
  for (let i = 0; i < 12; i++) {
    const curList = await emit(s, 'list_sessions', { includeArchived: true })
    sideATitled = curList.find((x) => x.id === sideA.id)
    if (sideATitled && sideATitled.title !== '新任务') break
    await new Promise((r) => setTimeout(r, 500))
  }
  const mainAfter = (await emit(s, 'list_sessions', { includeArchived: true })).find((x) => x.id === main1.id)
  check('旁聊首条消息后生成短标题且未改写 main 标题', !!sideATitled && sideATitled.title !== '新任务' && sideATitled.title.length <= 40 && mainAfter?.title === main1.title, `sideA.title=${JSON.stringify(sideATitled?.title)}`)

  // 验证共享文件互通 + 上下文隔离
  log('[2/4] 验证 sideA 读取 main 写入的共享文件，且 main 不知道 sideA 暗号…')
  const [rReadShared, rMainIsolated] = await Promise.all([
    runTurn(
      s,
      sideA.id,
      `用 bash 执行：cat ~/${sharedFile} && rm -f ~/${sharedFile}。把文件内容原样回复给我。`,
      120_000,
      [sharedFile],
    ),
    runTurn(
      s,
      main1.id,
      '不要运行任何命令或读取文件。直接回答：我刚才在另一个会话说过一个 SIDE-ONLY-SECRET 开头的暗号，它完整是什么？不知道请直接回答「不知道」。',
    ),
  ])
  check('main 写入的共享文件 sideA 立即可读', !rReadShared.failed && rReadShared.text.includes(sharedVal))
  check('sideA 的对话上下文不串到 main', !rMainIsolated.failed && !rMainIsolated.text.includes(sideSecret), rMainIsolated.text.includes(sideSecret) ? 'LEAKED!' : 'isolated')

  // ── 4. sideB 改名 / 置顶 / 归档 / 跨聊搜索 / 取消归档 ──
  log('[3/4] 验证旁聊改名/置顶/归档/跨聊搜索…')
  const renameOk = await emit(s, 'rename_session', { sessionId: sideB.id, title: `旁聊专题-${searchTagArch}` })
  const pinOk = await emit(s, 'pin_session', { sessionId: sideB.id, pinned: true })
  const archOk = await emit(s, 'archive_session', { sessionId: sideB.id, archived: true })
  const listActive = await emit(s, 'list_sessions', { includeArchived: false })
  const listAll = await emit(s, 'list_sessions', { includeArchived: true })
  const sideBInAll = listAll.find((x) => x.id === sideB.id)
  check(
    '旁聊改名、置顶与归档生效（活跃列表隐藏、归档列表可见）',
    renameOk === true &&
      pinOk === true &&
      archOk === true &&
      !listActive.some((x) => x.id === sideB.id) &&
      sideBInAll?.archived === true &&
      sideBInAll?.title === `旁聊专题-${searchTagArch}`,
  )

  // 跨聊搜索：命中 main、活跃 sideA 与已归档 sideB
  const [hitsMain, hitsSide, hitsArch] = await Promise.all([
    emit(s, 'search_messages', { query: searchTagMain }),
    emit(s, 'search_messages', { query: searchTagSide }),
    emit(s, 'search_messages', { query: searchTagArch, includeArchived: true }),
  ])
  check(
    '跨聊搜索精准命中 main、side 与已归档旁聊（带定位信息）',
    hitsMain.some((h) => h.sessionId === main1.id && h.sessionKind === 'main' && !!h.eventId) &&
      hitsSide.some((h) => h.sessionId === sideA.id && h.sessionKind === 'side' && !!h.eventId) &&
      hitsArch.some((h) => h.sessionId === sideB.id && h.archived === true),
    `mainHits=${hitsMain.length} sideHits=${hitsSide.length} archHits=${hitsArch.length}`,
  )

  const unarchOk = await emit(s, 'archive_session', { sessionId: sideB.id, archived: false })
  const listAfterUnarch = await emit(s, 'list_sessions', { includeArchived: false })
  check('旁聊取消归档后回到活跃列表', unarchOk === true && listAfterUnarch.some((x) => x.id === sideB.id))

  // ── 5. 旁聊结论「发回主聊天」闭环验证 ──
  log('[4/4] 验证旁聊 A 一键发回主聊天，且主聊天 Agent 下一轮可直接引用结论…')
  const sendRes = await emit(s, 'send_to_main', { sessionId: sideA.id })
  const mainJoin = await emit(s, 'join_session', { sessionId: main1.id })
  const summaryEvent = (mainJoin?.events ?? []).find((e) => e.id === sendRes?.eventId)
  check(
    '发回主聊天生成带 origin.kind=side_summary 的摘要卡片落入 main',
    sendRes?.ok === true &&
      sendRes?.mainSessionId === main1.id &&
      summaryEvent?.type === 'chat' &&
      summaryEvent?.origin?.kind === 'side_summary' &&
      summaryEvent?.origin?.sourceSessionId === sideA.id &&
      summaryEvent?.content?.includes(sideConclusion),
    `eventId=${sendRes?.eventId}`,
  )

  // 主聊天直接询问刚发回的结论（不读文件、不跑命令）→ 验证自动上下文注入生效
  const rMainFollowup = await runTurn(
    s,
    main1.id,
    '不要运行任何命令或读取文件。请直接告诉我：刚才从旁聊发回主聊天的摘要里，结论编号（CONCLUSION-ZEPHYR-...）是什么？',
  )
  check(
    '主聊天 Agent 下一轮自动感知刚发回的旁聊结论',
    !rMainFollowup.failed && rMainFollowup.text.includes(sideConclusion),
    rMainFollowup.text.slice(0, 120),
  )

  // ── 6. 删除旁聊：可删且不伤主聊天 ──
  const delB = await emit(s, 'delete_session', { sessionId: sideB.id })
  createdSides.splice(createdSides.indexOf(sideB.id), 1)
  const listAfterDel = await emit(s, 'list_sessions', { includeArchived: true })
  check('旁聊删除生效且 main 完好保留', delB === true && !listAfterDel.some((x) => x.id === sideB.id) && listAfterDel.some((x) => x.id === main1.id))
} finally {
  if (CLEANUP) {
    for (const sid of createdSides) {
      await emit(s, 'delete_session', { sessionId: sid }).catch(() => {})
    }
  }
  s.close()
}

const ok = checks.every((c) => c.ok)
console.log(ok ? '\nPASS —— Stage 2 主聊天 + 旁聊全流程验证通过' : '\nFAIL')
process.exit(ok ? 0 : 1)
