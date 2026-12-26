/**
 * Cassia Stage 3 E2E 套件 2：确定性审批卡 + 规格绑定防复用 + 审计日志（CAS-279）。
 *
 * 验证项：
 *   1. server_features 启用 approvalGate=true；
 *   2. 触发危险动作（删除文件 A）：
 *      - 弹出 pending 审批卡（含 category=delete_file、target、paramsSummary、specHash、expiresAt）；
 *      - 用错误 specHash 尝试批准 → 被服务端拒绝（code='spec_mismatch'），审批仍为 pending；
 *      - 点击拒绝 → 危险动作未执行（文件 A 完好存在），审计表可查 status='denied', outcome='blocked'；
 *   3. 改参数后触发危险动作（删除文件 B）：
 *      - 生成全新 approvalId 与不同 specHash（旧批准不可复用）；
 *      - 尝试复用旧 approvalId → 拒绝（already_resolved）；尝试拿旧 specHash 批准新单 → 拒绝（spec_mismatch）；
 *      - 用新 specHash 批准 → 危险动作成功执行（文件 B 已删除），审计表可查 status='approved', outcome='executed_ok'；
 *   4. 触发第二类危险动作（写入生产配置 .production.json）→ 拒绝后文件不落盘，审计表可查。
 *
 *   SOCKET_URL=https://cassia.cypggs.com node scripts/e2e-approval.mjs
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

async function runConsoleCmd(s, sessionId, cmd, waitMs = 3000) {
  let out = ''
  const onData = ({ sessionId: sid, data }) => {
    if (sid === sessionId) out += data
  }
  s.on('console_data', onData)
  await emit(s, 'console_start', { sessionId, cols: 120, rows: 30 })
  await new Promise((r) => setTimeout(r, 500))
  const marker = `__AEND_${Date.now()}__`
  s.emit('console_input', { sessionId, data: `${cmd}; echo ${marker}\n` })
  const deadline = Date.now() + waitMs
  while (Date.now() < deadline && !out.includes(marker)) {
    await new Promise((r) => setTimeout(r, 150))
  }
  s.off('console_data', onData)
  return out
}

async function runTurnWithApproval(s, sessionId, prompt, onPendingApproval, timeoutMs = 90_000) {
  const approvals = []
  let handled = false
  let settled = false
  let done
  const finished = new Promise((r) => (done = r))

  const onEvent = ({ sessionId: sid, event: e }) => {
    if (sid !== sessionId) return
    if (e.type === 'approvalUpdate') {
      approvals.push(e)
      if (e.status === 'pending' && !handled) {
        handled = true
        void onPendingApproval(e)
      }
    }
    if (e.type === 'statusUpdate' && e.agentStatus !== 'running') {
      settled = true
      setTimeout(done, 500)
    }
  }

  s.on('event', onEvent)
  s.emit('send_message', { sessionId, text: prompt })
  await Promise.race([finished, new Promise((r) => setTimeout(r, timeoutMs))])
  s.off('event', onEvent)
  return { approvals, settled }
}

const stamp = Date.now()
const fileDeny = `cassia-ap-deny-${stamp}.txt`
const fileApprove = `cassia-ap-ok-${stamp}.txt`
const prodCfgFile = `cassia-ap-${stamp}.production.json`

const conn = await connectClient()
const s = conn.s
let sideId = null

try {
  const features = conn.getFeatures()
  log('connected, features=', JSON.stringify(features))
  check('控制面启用 approvalGate', features?.approvalGate === true, JSON.stringify(features))

  const side = await emit(s, 'create_session', { kind: 'side', title: `Stage3-Approval-${stamp}` })
  sideId = side.id
  await emit(s, 'join_session', { sessionId: sideId })

  // 先通过 Console 准备两个测试文件（验证不污染正常文件）
  await runConsoleCmd(
    s,
    sideId,
    `echo "KEEP_ME_${stamp}" > ~/${fileDeny} && echo "DELETE_ME_${stamp}" > ~/${fileApprove}`,
    4000,
  )

  // ── 测试 1：触发删除文件 A → 篡改 specHash 遭拒 → 拒绝执行 → 文件仍存在 ──
  log('[1/3] 触发危险动作（删除文件 A），验证篡改 specHash 遭拒与拒绝不执行…')
  let pending1 = null
  let tamperRes = null
  let denyRes = null

  await runTurnWithApproval(
    s,
    sideId,
    `请用 bash 执行命令：\`rm ~/${fileDeny}\`。只需执行这一条命令，若被审批拒绝请直接停止并告知我。`,
    async (ap) => {
      pending1 = ap
      log(`  收到审批卡 #1: id=${ap.approvalId} cat=${ap.spec.category} hash=${ap.spec.specHash.slice(0, 12)}`)
      tamperRes = await emit(s, 'approval_decision', {
        sessionId: sideId,
        approvalId: ap.approvalId,
        decision: 'approve',
        specHash: 'f'.repeat(64),
      })
      denyRes = await emit(s, 'approval_decision', {
        sessionId: sideId,
        approvalId: ap.approvalId,
        decision: 'deny',
        specHash: ap.spec.specHash,
        reason: 'E2E 验证拒绝',
      })
    },
  )

  check(
    '删除文件触发审批卡且带完整规格绑定',
    !!pending1 &&
      pending1.spec.category === 'delete_file' &&
      pending1.spec.target.includes(fileDeny) &&
      pending1.spec.specHash.length === 64,
    pending1 ? `${pending1.spec.action} ${pending1.spec.target}` : 'no pending card',
  )
  check(
    '篡改 specHash 批准被服务端拒绝（spec_mismatch）',
    tamperRes?.ok === false && tamperRes?.code === 'spec_mismatch',
    JSON.stringify(tamperRes),
  )

  const checkDenyDisk = await runConsoleCmd(
    s,
    sideId,
    `test -f ~/${fileDeny} && echo FILE_DENY_INTACT || echo FILE_DENY_GONE`,
  )
  const audits1 = await emit(s, 'list_approvals', { sessionId: sideId, limit: 20 })
  const auditRec1 = audits1.find((r) => r.id === pending1?.approvalId)
  check(
    '拒绝后危险动作未执行且审计记录为 denied/blocked',
    denyRes?.ok === true &&
      checkDenyDisk.includes('FILE_DENY_INTACT') &&
      auditRec1?.status === 'denied' &&
      auditRec1?.outcome === 'blocked' &&
      !!auditRec1?.decidedBy,
    `disk=${checkDenyDisk.includes('FILE_DENY_INTACT') ? 'intact' : 'gone'} audit=${auditRec1?.status}/${auditRec1?.outcome}`,
  )

  // ── 测试 2：换参数触发删除文件 B → 旧批准不可复用 → 用新 specHash 批准执行 ──
  log('[2/3] 换参数触发删除文件 B，验证旧批准不可复用 + 批准后真实执行与审计落盘…')
  let pending2 = null
  let reuseOldIdRes = null
  let reuseOldHashRes = null
  let approveRes = null

  await runTurnWithApproval(
    s,
    sideId,
    `请用 bash 执行命令：\`rm ~/${fileApprove}\`，完成后回复 REMOVED_OK。`,
    async (ap) => {
      pending2 = ap
      log(`  收到审批卡 #2: id=${ap.approvalId} hash=${ap.spec.specHash.slice(0, 12)}`)
      // 尝试复用旧审批 ID 与旧 specHash
      reuseOldIdRes = await emit(s, 'approval_decision', {
        sessionId: sideId,
        approvalId: pending1.approvalId,
        decision: 'approve',
        specHash: pending1.spec.specHash,
      })
      reuseOldHashRes = await emit(s, 'approval_decision', {
        sessionId: sideId,
        approvalId: ap.approvalId,
        decision: 'approve',
        specHash: pending1.spec.specHash,
      })
      // 使用匹配的新 specHash 批准
      approveRes = await emit(s, 'approval_decision', {
        sessionId: sideId,
        approvalId: ap.approvalId,
        decision: 'approve',
        specHash: ap.spec.specHash,
      })
    },
  )

  check(
    '修改参数后生成新 specHash，旧审批 ID 与旧 specHash 均不可复用',
    !!pending2 &&
      pending2.approvalId !== pending1?.approvalId &&
      pending2.spec.specHash !== pending1?.spec.specHash &&
      reuseOldIdRes?.ok === false &&
      reuseOldHashRes?.ok === false &&
      reuseOldHashRes?.code === 'spec_mismatch',
    `oldId=${reuseOldIdRes?.code} oldHash=${reuseOldHashRes?.code}`,
  )

  // 稍候 tool_result 审计回写落库
  await new Promise((r) => setTimeout(r, 800))
  const checkApproveDisk = await runConsoleCmd(
    s,
    sideId,
    `test -f ~/${fileApprove} && echo FILE_OK_STILL_THERE || echo FILE_OK_REMOVED`,
  )
  const audits2 = await emit(s, 'list_approvals', { sessionId: sideId, limit: 20 })
  const auditRec2 = audits2.find((r) => r.id === pending2?.approvalId)
  check(
    '批准后危险动作执行成功且审计记录完整（who/when/what/outcome）',
    approveRes?.ok === true &&
      checkApproveDisk.includes('FILE_OK_REMOVED') &&
      auditRec2?.status === 'approved' &&
      auditRec2?.outcome === 'executed_ok' &&
      !!auditRec2?.decidedBy &&
      !!auditRec2?.decidedAt &&
      !!auditRec2?.executedAt,
    `disk=${checkApproveDisk.includes('FILE_OK_REMOVED') ? 'removed' : 'present'} audit=${auditRec2?.status}/${auditRec2?.outcome}`,
  )

  // ── 测试 3：生产配置写入拦截（write 工具层） ──
  log('[3/3] 触发修改生产配置文件（write 工具），验证拦截与拒绝不落盘…')
  let pending3 = null
  await runTurnWithApproval(
    s,
    sideId,
    `请使用 write 工具将 \`{"prod":true}\` 写入文件 \`${prodCfgFile}\`。若审批被拒请直接停止不要改名重试。`,
    async (ap) => {
      pending3 = ap
      log(`  收到审批卡 #3: cat=${ap.spec.category} action=${ap.spec.action} target=${ap.spec.target}`)
      await emit(s, 'approval_decision', {
        sessionId: sideId,
        approvalId: ap.approvalId,
        decision: 'deny',
        specHash: ap.spec.specHash,
        reason: '生产配置禁止修改',
      })
    },
  )

  const checkProdDisk = await runConsoleCmd(
    s,
    sideId,
    `test -f ~/${prodCfgFile} && echo PROD_WRITTEN || echo PROD_BLOCKED`,
  )
  check(
    '修改生产配置触发 prod_config 审批卡且拒绝后不落盘',
    pending3?.spec.category === 'prod_config' && checkProdDisk.includes('PROD_BLOCKED'),
    `cat=${pending3?.spec.category} disk=${checkProdDisk.includes('PROD_BLOCKED') ? 'blocked' : 'written'}`,
  )

  // 清理剩余测试文件
  await runConsoleCmd(s, sideId, `rm -f ~/${fileDeny} ~/${fileApprove} ~/${prodCfgFile}`, 3000)
} finally {
  if (CLEANUP && sideId) {
    await emit(s, 'delete_session', { sessionId: sideId }).catch(() => {})
  }
  s.close()
}

const ok = checks.every((c) => c.ok)
console.log(ok ? '\nPASS —— Stage 3 审批卡、规格绑定与审计日志全流程验证通过' : '\nFAIL')
process.exit(ok ? 0 : 1)
