/**
 * Cassia Stage 4 E2E 套件 1：Spaces 交互空间最小闭环（CAS-280）。
 *
 * 验证项：
 *   1. server_features 启用 spaces=true；
 *   2. 在真实对话中让 Agent 使用 `space_create` 构建可交互的额度/待办看板 HTML 空间；
 *   3. 实时收到 `space_updated` 推送，空间出现在 `space_list` 且包含初始数据与自包含 HTML；
 *   4. 密钥脱敏保护：写入敏感字段（apiKey / sk-*）时控制面自动脱敏为 `***`，绝不落明文密钥；
 *   5. 模拟空间内提交动作（`space_action`）→ 共享沙箱后台 Agent 执行并调用 `space_save_result` 写回 →
 *      实时收到 `space_updated` / `space_run_updated`，revision 递增且空间数据包含最新结果；
 *   6. 测后清理临时空间与旁聊会话（设 E2E_KEEP_SESSIONS=1 可保留）。
 *
 *   SOCKET_URL=https://cassia.cypggs.com node scripts/e2e-spaces.mjs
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
    s.on('connect', () => setTimeout(() => resolve({ s, getFeatures: () => features }), 200))
    s.on('connect_error', reject)
    setTimeout(() => reject(new Error('connect timeout')), 15_000)
  })
}

const emit = (s, ev, payload = {}) =>
  new Promise((resolve) => s.emit(ev, payload, resolve))

async function runTurn(s, sessionId, text, timeoutMs = 150_000) {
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
const boardTitle = `额度待办看板-${stamp}`
const markerItem = `ITEM-STAGE4-${stamp}`

const conn = await connectClient()
const s = conn.s
let sideId = null
let createdSpaceId = null

const pushedSpaceUpdates = []
const pushedRunUpdates = []
s.on('space_updated', (p) => { if (p?.space?.id) pushedSpaceUpdates.push(p.space) })
s.on('space_run_updated', (p) => { if (p?.run?.id) pushedRunUpdates.push(p) })

try {
  const features = conn.getFeatures()
  log('connected, features=', JSON.stringify(features))
  check('控制面启用 spaces', features?.spaces === true, JSON.stringify(features))

  // ── 1. 在旁聊中让 Agent 创建真实交互式 HTML 空间 ──
  const side = await emit(s, 'create_session', { kind: 'side', title: `Stage4-Space-${stamp}` })
  sideId = side.id
  await emit(s, 'join_session', { sessionId: sideId })

  log('[1/4] 让 Agent 通过 space_create 创建真实交互式待办/额度看板空间…')
  const rCreate = await runTurn(
    s,
    sideId,
    `请立刻调用 \`space_create\` 工具创建一个名为「${boardTitle}」的交互式 HTML 空间（图标 📊）：
1. 初始 data 包含 {"quotaUsed": 12, "quotaLimit": 100, "todos": [{"text": "初始化看板", "done": true}]}；
2. HTML 使用自包含内联 CSS 与 JS，通过 \`window.cassiaSpace.getData()\` 同步获取 data 直接渲染列表和额度进度条（getData 不返回 Promise，初始化用 render(window.cassiaSpace.getData())），监听 \`window.cassiaSpace.onUpdate(s => render(s.data))\` 自动刷新，并提供输入框和按钮调用 \`window.cassiaSpace.submit('add_todo', { text }, '添加待办并更新统计')\`；
3. 请为待办输入框使用 id="newTodo"，提交按钮使用 id="addTodo"，待办文字按原文显示。
4. 创建完成后简短回复空间 ID。`,
  )

  const listAfterCreate = await emit(s, 'space_list', {})
  const found = (listAfterCreate?.spaces ?? []).find((x) => x.title.includes(String(stamp)))
  createdSpaceId = found?.id ?? pushedSpaceUpdates.find((x) => x.title.includes(String(stamp)))?.id ?? null

  check(
    'Agent 成功创建交互式空间并实时推送至侧栏列表',
    !rCreate.failed && !!createdSpaceId && pushedSpaceUpdates.some((x) => x.id === createdSpaceId),
    `spaceId=${createdSpaceId ?? 'none'} updates=${pushedSpaceUpdates.length}`,
  )

  if (!createdSpaceId) throw new Error('未能获取到新建空间 ID，中止后续验证')

  const detail1 = await emit(s, 'space_get', { spaceId: createdSpaceId })
  const html1 = detail1?.space?.html ?? ''
  check(
    '空间详情包含自包含 HTML、cassiaSpace SDK 调用与初始结构化数据',
    detail1?.ok === true &&
      html1.includes('cassiaSpace') &&
      detail1.space.revision >= 1 &&
      detail1.space.data &&
      typeof detail1.space.data === 'object',
    `rev=${detail1?.space?.revision} htmlLen=${html1.length} dataKeys=${Object.keys(detail1?.space?.data ?? {}).join(',')}`,
  )

  // ── 2. 校验密钥脱敏护栏 ──
  log('[2/4] 校验空间数据写入密钥脱敏护栏…')
  const patchRes = await emit(s, 'space_patch_data', {
    spaceId: createdSpaceId,
    patch: { apiKey: 'sk-shouldneverpersist123456', note: 'token=secretval987654' },
  })
  const redactedStr = JSON.stringify(patchRes?.space?.data ?? {})
  check(
    '空间数据自动脱敏敏感键与密钥模式（禁止明文密钥落盘）',
    patchRes?.ok === true &&
      patchRes.space.data.apiKey === '***' &&
      !redactedStr.includes('shouldneverpersist123456') &&
      !redactedStr.includes('secretval987654'),
    `apiKey=${patchRes?.space?.data?.apiKey}`,
  )

  const revBeforeAction = patchRes?.space?.revision ?? detail1.space.revision

  // ── 3. 提交空间动作 → 共享沙箱后台 Agent 执行并 saveResult 写回 → 实时推送刷新 ──
  log('[3/4] 提交空间 action（submit → 派后台 Agent → space_save_result 写回）…')
  const actRes = await emit(s, 'space_action', {
    spaceId: createdSpaceId,
    action: 'add_todo',
    payload: { text: markerItem, quotaDelta: 8 },
    prompt: `请把待办项 "${markerItem}" 加入当前空间的 todos 列表，并把 quotaUsed 增加 8（或设为 20），然后务必调用 space_save_result 将更新后的 data 和 summary 写回该空间。`,
  })
  check('space_action 提交成功并分配 runId', actRes?.ok === true && !!actRes?.run?.id, `runId=${actRes?.run?.id}`)

  const runId = actRes?.run?.id
  let finalRun = null
  let finalSpace = null
  const deadline = Date.now() + 140_000
  while (Date.now() < deadline) {
    const det = await emit(s, 'space_get', { spaceId: createdSpaceId })
    const run = (det?.runs ?? []).find((r) => r.id === runId)
    if (run && (run.status === 'completed' || run.status === 'failed')) {
      finalRun = run
      finalSpace = det.space
      break
    }
    await new Promise((r) => setTimeout(r, 2_000))
  }

  const finalDataStr = JSON.stringify(finalSpace?.data ?? {})
  const pushReceived = pushedSpaceUpdates.some(
    (sp) => sp.id === createdSpaceId && sp.revision > revBeforeAction && JSON.stringify(sp.data ?? {}).includes(markerItem),
  )
  check(
    '后台 Agent 执行动作并通过 space_save_result 写回，revision 递增且实时推送刷新',
    finalRun?.status === 'completed' &&
      (finalSpace?.revision ?? 0) > revBeforeAction &&
      finalDataStr.includes(markerItem) &&
      finalSpace.data?.todos?.some((todo) => todo.text === markerItem) &&
      Number(finalSpace.data?.quotaUsed) === 20 &&
      pushedRunUpdates.some(({run}) => run.id === runId && run.status === 'completed') &&
      pushReceived,
    `runStatus=${finalRun?.status} rev=${revBeforeAction}→${finalSpace?.revision} push=${pushReceived}`,
  )

  if (process.env.E2E_BROWSER === '1') {
    const { verifySpaceBrowser } = await import('./verify-space-browser.mjs')
    await verifySpaceBrowser(createdSpaceId, 'Review weekly quota ' + stamp, process.env.WEB_URL ?? URL)
  }

  // ── 4. 不存在 / 越权 ID 拒绝访问 ──
  log('[4/4] 校验未知/越权空间 ID 拒绝读写与派发…')
  const badGet = await emit(s, 'space_get', { spaceId: `nonexistent-${stamp}` })
  const badAct = await emit(s, 'space_action', { spaceId: `nonexistent-${stamp}`, action: 'x', payload: {} })
  check(
    '访问不存在/越权空间 ID 被严格拒绝',
    badGet?.ok === false && badAct?.ok === false,
    `get=${badGet?.code} act=${badAct?.code}`,
  )
} finally {
  if (CLEANUP && createdSpaceId) {
    await emit(s, 'space_delete', { spaceId: createdSpaceId }).catch(() => {})
  }
  if (CLEANUP && sideId) {
    await emit(s, 'delete_session', { sessionId: sideId }).catch(() => {})
  }
  s.close()
}

const ok = checks.every((c) => c.ok)
console.log(ok ? '\nPASS —— Stage 4 Spaces 交互空间闭环验证通过' : '\nFAIL')
process.exit(ok ? 0 : 1)
