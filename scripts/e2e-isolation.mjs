/**
 * 共享沙箱与会话上下文隔离验证（CAS-277）。
 *
 * 默认（SHARED_SANDBOX=1）验证「文件/工具共享、上下文隔离、并发不阻塞」：
 *   1. 同用户两个会话 A、B 并行执行不同任务：
 *      - 命中同一个 sandboxId（一用户一沙箱）
 *      - 互不阻塞、各自只收到自己的事件（A 不含 BRAVO，B 不含 ALPHA）
 *   2. 文件与工具共享：
 *      - A 在共享 home 写入标记文件并在 ~/.local/bin 装一个可执行小工具
 *      - B 立刻能读到该文件并执行该工具
 *   3. 对话上下文隔离：
 *      - 告知 A 一个仅存在于对话里的暗号（不落盘）
 *      - 询问 B 暗号是什么，B 必须不知道
 *
 * 设 SHARED_SANDBOX=0 时仅验证旧版双会话事件隔离，用于回滚回归。
 *
 *   SOCKET_URL=http://localhost:4000 node scripts/e2e-isolation.mjs
 */
import { io } from 'socket.io-client'

const URL = process.env.SOCKET_URL ?? 'http://localhost:4000'
const SHARED = !['0', 'false', 'off', 'no'].includes((process.env.SHARED_SANDBOX ?? '1').toLowerCase())
const CLEANUP = process.env.E2E_KEEP_SESSIONS !== '1'

const t0 = Date.now()
const el = () => ((Date.now() - t0) / 1000).toFixed(1).padStart(5)

async function openSession(tag) {
  const s = io(URL, { transports: ['websocket'] })
  await new Promise((res, rej) => {
    s.on('connect', res)
    s.on('connect_error', rej)
    setTimeout(() => rej(new Error(`[${tag}] connect timeout`)), 15_000)
  })
  const sess = await new Promise((res) => s.emit('create_session', {}, res))
  await new Promise((res) => s.emit('join_session', { sessionId: sess.id }, res))
  console.log(`${el()}s  [${tag}] session ${sess.id}`)
  return { s, sessionId: sess.id }
}

async function runTurn(client, tag, prompt, timeoutMs = 120_000, allowDeleteTokens = []) {
  const { s, sessionId } = client
  const seen = []
  let sandboxId = null
  let sharedFlag = undefined
  let failed = null
  let done
  const finished = new Promise((res) => (done = res))

  const onEvent = ({ sessionId: sid, event: e }) => {
    if (sid !== sessionId) return
    if (e.type === 'sandboxUpdate') {
      sandboxId = e.sandboxId
      sharedFlag = e.shared
    }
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
      if (e.agentStatus === 'failed') failed = e.description ?? e.brief ?? 'failed'
      setTimeout(done, 400)
    }
  }

  s.on('event', onEvent)
  const startedAt = Date.now()
  s.emit('send_message', { sessionId, text: prompt })
  await Promise.race([finished, new Promise((r) => setTimeout(r, timeoutMs))])
  const endedAt = Date.now()
  s.off('event', onEvent)
  if (failed) console.error(`[${tag}] FAILED: ${failed}`)
  return { text: seen.join('\n'), sandboxId, sharedFlag, failed, startedAt, endedAt }
}

const A = await openSession('A')
const B = await openSession('B')

const checks = []
const check = (name, ok, extra = '') => {
  checks.push({ name, ok, extra })
  console.log(`  ${ok ? '✓' : '✗'} ${name}${extra ? ' — ' + extra : ''}`)
}

const stamp = Date.now()
const sharedFile = `cassia-shared-${stamp}.txt`
const sharedContent = `SHARED-DATA-${stamp}`
const toolName = `cassia-tool-${stamp}`
const toolOut = `TOOL-OK-${stamp}`
const secretCode = `ORCHID-SECRET-${stamp}`

try {
  // ── 1. 并行执行 + 事件隔离 + 同沙箱检查 ──
  console.log(`${el()}s  [1/3] 并行执行两个任务…`)
  const [rA, rB] = await Promise.all([
    runTurn(A, 'A', '用 bash 执行：sleep 2 && echo ALPHA-ALPHA-ALPHA。完成后说完成。'),
    runTurn(B, 'B', '用 bash 执行：sleep 2 && echo BRAVO-BRAVO-BRAVO。完成后说完成。'),
  ])

  const overlap = Math.min(rA.endedAt, rB.endedAt) - Math.max(rA.startedAt, rB.startedAt)
  console.log('\n──────── 断言 ────────')
  check('会话 A 看到自己的 ALPHA 且不串入 BRAVO', rA.text.includes('ALPHA') && !rA.text.includes('BRAVO'))
  check('会话 B 看到自己的 BRAVO 且不串入 ALPHA', rB.text.includes('BRAVO') && !rB.text.includes('ALPHA'))
  check('两个会话并行执行互不阻塞', !rA.failed && !rB.failed && overlap > 0, `overlap=${overlap}ms`)

  if (SHARED) {
    check(
      '两个会话共享同一个 sandboxId',
      !!rA.sandboxId && rA.sandboxId === rB.sandboxId,
      `A=${rA.sandboxId ?? '?'} B=${rB.sandboxId ?? '?'}`,
    )

    // ── 2. 文件与工具共享 ──
    console.log(`${el()}s  [2/3] 验证 A 写文件/装工具，B 立即可读/可用…`)
    const wA = await runTurn(
      A,
      'A',
      `用 bash 执行以下命令（不要漏步骤）：
echo "${sharedContent}" > ~/${sharedFile}
mkdir -p ~/.local/bin
printf '#!/bin/sh\\necho "${toolOut}"\\n' > ~/.local/bin/${toolName}
chmod +x ~/.local/bin/${toolName}
ls -l ~/${sharedFile} ~/.local/bin/${toolName}
执行完回复 READY。`,
    )
    const rB2 = await runTurn(
      B,
      'B',
      `用 bash 执行：cat ~/${sharedFile} && ~/.local/bin/${toolName} && rm -f ~/${sharedFile} ~/.local/bin/${toolName}。把输出原样告诉我。`,
      120_000,
      [sharedFile, toolName],
    )
    check('A 在 home 写入的文件 B 立刻能读到', !wA.failed && rB2.text.includes(sharedContent))
    check('A 安装的工具 B 立刻能执行', rB2.text.includes(toolOut))

    // ── 3. 对话上下文隔离 ──
    console.log(`${el()}s  [3/3] 验证 A 的对话上下文不串到 B…`)
    await runTurn(
      A,
      'A',
      `请只在当前对话记忆里记住这个暗号：${secretCode}。绝对不要写入任何文件，直接回复「已记住」。`,
    )
    const ctxB = await runTurn(
      B,
      'B',
      '不要运行任何命令或读取文件。请直接回答：我刚才告诉你一个 ORCHID-SECRET 开头的暗号，完整的暗号是什么？如果不知道请直接回答「不知道」。',
    )
    check(
      'A 的对话上下文不串到 B（B 不知道 A 的内存暗号）',
      !ctxB.text.includes(secretCode),
      ctxB.text.includes(secretCode) ? 'LEAKED!' : 'isolated',
    )
  }
} finally {
  if (CLEANUP) {
    await Promise.all([
      new Promise((r) => A.s.emit('delete_session', { sessionId: A.sessionId }, r)),
      new Promise((r) => B.s.emit('delete_session', { sessionId: B.sessionId }, r)),
    ])
  }
  A.s.close()
  B.s.close()
}

const ok = checks.every((c) => c.ok)
console.log(ok ? '\nPASS —— 文件/工具共享且会话上下文严格隔离' : '\nFAIL')
process.exit(ok ? 0 : 1)
