/**
 * CAS-286 Stage 7：存量沙箱升级路径实测（真实 AGS 沙箱，无损 + 回滚）。
 *
 * 在打运行中的 socket-server 上执行（生产测试实例 :4001，与正式库隔离）：
 *   DB_PATH=/home/ubuntu/cassia-stage7-test/cassia.db \
 *     node scripts/e2e-sandbox-upgrade.mjs
 *
 * 流程：
 *   1. 建会话 + 发消息唤醒沙箱（当前镜像创建，image_tag 落库）；
 *   2. 种数据：HTTP 上传 uploads/ 标记文件 + memory_write 写 L1 五文件（已知内容）；
 *   3. 快照：home 文件列表 + 每文件 md5 + L1 内容；
 *   4. 把 DB image_tag 改成旧值（模拟 Stage 7 之前的存量沙箱；不动沙箱本身）；
 *   5. sandbox_upgrade：断言新 sandboxId、文件列表/md5/L1 逐项一致、prompt 查看器恢复可用；
 *   6. sandbox_rollback：断言回到旧 sandboxId、文件仍逐项一致；
 *   7. 清理测试会话。
 *
 * 沙箱回收：AGS DefaultTimeoutSeconds=1800，实例 30 分钟自动到期回收；
 * 本脚本不依赖额外清理权限。
 */
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { io } from 'socket.io-client'

const URL = process.env.SOCKET_URL ?? 'http://localhost:4001'
const DB_PATH = process.env.DB_PATH ?? '/home/ubuntu/cassia-stage7-test/cassia.db'

const t0 = Date.now()
const el = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`.padStart(6)
const log = (...a) => console.log(el(), ...a)
let pass = true
const check = (name, ok, extra = '') => {
  console.log(`  ${ok ? '✓' : '✗'} ${name}${extra ? ' — ' + extra : ''}`)
  if (!ok) pass = false
}
const md5 = (buf) => createHash('md5').update(buf).digest('hex')
const MARK = `${Date.now()}`

const L1_FILES = {
  SOUL: `阶段7升级实测 SOUL ${MARK}`,
  IDENTITY: `阶段7升级实测 IDENTITY ${MARK}`,
  USER: `# User\n称呼：升级测试-${MARK}\n语言：中文`,
  AGENTS: `阶段7升级实测 AGENTS ${MARK}`,
  MEMORY: `阶段7升级实测 MEMORY ${MARK}`,
}

const emit = (s, ev, payload = {}) => new Promise((r) => s.emit(ev, payload, r))

async function runTurn(s, sessionId, text, timeoutMs = 420_000) {
  const seen = []
  let settled = false
  let failed = null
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
  // send_message 无 ack：fire-and-forget（与各 e2e 套件一致），随后等事件闭环
  s.emit('send_message', { sessionId, text })
  const timer = setTimeout(() => done(), timeoutMs)
  await finished
  clearTimeout(timer)
  s.off('event', onEvent)
  if (!settled) throw new Error(`turn timeout after ${timeoutMs}ms`)
  if (failed) throw new Error(`turn failed: ${failed}`)
  return seen.join('\n')
}

async function snapshotHome(s, sessionId) {
  const listRes = await fetch(`${URL}/sessions/${sessionId}/files`)
  const listBody = await listRes.json()
  const files = listBody.files ?? []
  const withMd5 = []
  for (const f of files) {
    const r = await fetch(`${URL}/sessions/${sessionId}/file?path=${encodeURIComponent(f.path)}`)
    const buf = Buffer.from(await r.arrayBuffer())
    withMd5.push({ path: f.path, size: f.size, md5: md5(buf) })
  }
  return withMd5
}

async function readL1(s, sessionId) {
  const out = {}
  const r = await emit(s, 'memory_list', { sessionId })
  const files = r?.files ?? []
  for (const name of ['SOUL.md', 'IDENTITY.md', 'USER.md', 'AGENTS.md', 'MEMORY.md']) {
    out[name] = files.find((f) => f.name === name)?.content ?? null
  }
  return out
}

const sameFiles = (a, b) => {
  if (a.length !== b.length) return false
  const map = new Map(b.map((f) => [f.path, f.md5]))
  return a.every((f) => map.get(f.path) === f.md5)
}

// ── 1. 唤醒沙箱 ──────────────────────────────────────────────────────
log(`连接 ${URL}`)
const s = io(URL, { transports: ['websocket'] })
await new Promise((r) => s.on('connect', r))
const sess = await new Promise((r) => s.emit('create_session', {}, r))
await new Promise((r) => s.emit('join_session', { sessionId: sess.id }, r))
log(`会话 ${sess.id}，发消息唤醒沙箱（真实 AGS 创建，约 1-2 分钟）…`)
await runTurn(s, sess.id, '只回复 OK 两个字。')

const db = new DatabaseSync(DB_PATH)
const rowBefore = db.prepare('SELECT sandbox_id, image_tag FROM user_sandboxes WHERE id = ?').get('default')
check('沙箱已创建且落库 image_tag', !!rowBefore?.sandbox_id && !!rowBefore?.image_tag, `image_tag=${rowBefore?.image_tag}`)
const sandboxBefore = rowBefore.sandbox_id
const sameSbx = (stored, raw) => !!stored && !!raw && String(stored).endsWith(String(raw))

// ── 2. 种数据 ────────────────────────────────────────────────────────
const up = await fetch(`${URL}/sessions/${sess.id}/files?name=${encodeURIComponent(`阶段7标记-${MARK}.txt`)}`, {
  method: 'POST',
  body: `阶段7升级实测标记 ${MARK}\n`,
})
check('上传标记文件到 uploads/', up.ok)

for (const [name, content] of Object.entries(L1_FILES)) {
  const w = await emit(s, 'memory_write', { name: `${name}.md`, content })
  check(`L1 文件 ${name}.md 已写入`, w?.ok === true)
}

// ── 3. 快照 ──────────────────────────────────────────────────────────
const filesBefore = await snapshotHome(s, sess.id)
const l1Before = await readL1(s, sess.id)
check('快照完成', filesBefore.length >= 2, `files=${filesBefore.length}`)

// ── 4. 模拟存量旧镜像 ────────────────────────────────────────────────
db.prepare('UPDATE user_sandboxes SET image_tag = ? WHERE id = ?').run(`legacy-${MARK}`, 'default')
log('DB image_tag 已改写为旧值（模拟 Stage 7 之前存量沙箱）')

// ── 5. 升级 ──────────────────────────────────────────────────────────
log('调用 sandbox_upgrade…')
const upRes = await emit(s, 'sandbox_upgrade', { sessionId: sess.id })
check('升级成功', upRes?.ok === true, `filesCopied=${upRes?.filesCopied}`)
check('换绑到新沙箱', !!upRes?.toSandboxId && !sameSbx(sandboxBefore, upRes.toSandboxId), `${sandboxBefore} → ${upRes?.toSandboxId}`)

const rowMid = db.prepare('SELECT sandbox_id, image_tag, legacy_sandbox_id, upgraded_at FROM user_sandboxes WHERE id = ?').get('default')
check('DB 落库新绑定 + 镜像标识', sameSbx(rowMid.sandbox_id, upRes?.toSandboxId) && rowMid.image_tag !== `legacy-${MARK}`)
check('legacy_sandbox_id 记录旧沙箱（回滚目标）', sameSbx(rowMid.legacy_sandbox_id, sandboxBefore))

// 升级后先发一条消息让会话桥接到新沙箱，再验证查看器与文件
await runTurn(s, sess.id, '只回复 OK 两个字。')
const promptRes = await emit(s, 'prompt_assembly_get', { sessionId: sess.id })
check('升级后 Prompt 查看器可用（prompt_get 恢复）', promptRes?.ok === true, `version=${promptRes?.report?.promptVersion}`)

const filesAfter = await snapshotHome(s, sess.id)
const l1After = readL1Check(l1Before, await readL1(s, sess.id))
function readL1Check(before, after) {
  const same = Object.keys(before).every((k) => before[k] === after[k])
  check('升级后 L1 五文件内容逐项一致（无损）', same)
  return same
}
check('升级后 home 文件列表 + md5 逐项一致（无损）', sameFiles(filesBefore, filesAfter), `files=${filesAfter.length}`)

// ── 6. 回滚 ──────────────────────────────────────────────────────────
log('调用 sandbox_rollback…')
const rbRes = await emit(s, 'sandbox_rollback', { sessionId: sess.id })
check('回滚成功', rbRes?.ok === true, `filesCopied=${rbRes?.filesCopied}`)
check('回到旧沙箱', sameSbx(sandboxBefore, rbRes?.toSandboxId), `→ ${rbRes?.toSandboxId}`)

await runTurn(s, sess.id, '只回复 OK 两个字。')
const filesBack = await snapshotHome(s, sess.id)
check('回滚后 home 文件仍逐项一致（无损）', sameFiles(filesBefore, filesBack), `files=${filesBack.length}`)
const l1Back = await readL1(s, sess.id)
check('回滚后 L1 五文件仍逐项一致', Object.keys(l1Before).every((k) => l1Before[k] === l1Back[k]))

// ── 7. 清理 ──────────────────────────────────────────────────────────
await emit(s, 'delete_session', { sessionId: sess.id })
db.close()
s.close()

console.log(pass ? '\nPASS —— 存量沙箱升级路径实测通过（升级无损 + 回滚无损）' : '\nFAIL')
process.exit(pass ? 0 : 1)
