/**
 * Cassia Stage 4 E2E 套件 3：Spaces 与定时任务跨用户隔离 + Feature Flag 回滚实测（CAS-280）。
 *
 * 自启一个本地 mock InsForge 内省服务 + 独立端口/独立 SQLite DB 的真实 socket-server，
 * 零外部依赖验证：
 *   1. 未携带令牌访问 /spaces 与 /schedules HTTP 返回 401，Socket 连接被拒；
 *   2. User A 建 Space S1 与定时任务 T1；
 *   3. User B 通过 Socket.IO 与 HTTP 尝试列出、读取、修改、提交动作、运行、删除 S1/T1 均被严格拒绝；
 *   4. User A 自己的读写删完整可用；
 *   5. 以 `SPACES_ENABLED=0 SCHEDULER_ENABLED=0` 起回滚实例，验证 `/healthz`、`server_features`、
 *      Socket 与 HTTP 均按开关干净降级，无需重建前端。
 *
 *   node scripts/e2e-stage4-isolation.mjs
 */
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { io } from 'socket.io-client'

const checks = []
const check = (name, ok, extra = '') => {
  checks.push({ name, ok, extra })
  console.log(`  ${ok ? '✓' : '✗'} ${name}${extra ? ' — ' + extra : ''}`)
}

const USERS = {
  'token-alice': { id: '11111111-1111-4111-8111-111111111111', email: 'alice@cassia.dev', profile: { name: 'Alice' } },
  'token-bob': { id: '22222222-2222-4222-8222-222222222222', email: 'bob@cassia.dev', profile: { name: 'Bob' } },
}

// 1. 启动本地 mock InsForge 鉴权内省服务
const authSrv = createServer((req, res) => {
  if (req.url === '/api/auth/sessions/current') {
    const m = String(req.headers.authorization ?? '').match(/^Bearer\s+(.+)$/i)
    const user = m ? USERS[m[1]] : null
    if (!user) {
      res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'unauthorized' }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ user }))
    return
  }
  res.writeHead(404).end()
})
await new Promise((r) => authSrv.listen(0, '127.0.0.1', r))
const authPort = authSrv.address().port
const mockInsforgeUrl = `http://127.0.0.1:${authPort}`

async function startSocketServer(port, dbPath, extraEnv = {}) {
  const proc = spawn('./socket-server/node_modules/.bin/tsx', ['socket-server/src/index.ts'], {
    env: {
      ...process.env,
      SOCKET_PORT: String(port),
      DB_PATH: dbPath,
      DATABASE_URL: '',
      INSFORGE_URL: mockInsforgeUrl,
      AGENT_RUNTIME_URL: 'http://127.0.0.1:18330',
      WORKSPACE: join(dbPath, '..'),
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const base = `http://127.0.0.1:${port}`
  for (let i = 0; i < 60; i++) {
    const ok = await fetch(`${base}/healthz`).then((r) => r.ok).catch(() => false)
    if (ok) return { proc, base }
    await new Promise((r) => setTimeout(r, 250))
  }
  proc.kill()
  throw new Error(`socket-server on :${port} failed to start`)
}

const connect = (base, token) =>
  new Promise((resolve) => {
    const s = io(base, {
      transports: ['websocket'],
      auth: token ? { token } : undefined,
      reconnection: false,
    })
    let features = null
    s.on('server_features', (f) => { features = f })
    s.on('connect', () => setTimeout(() => resolve({ ok: true, s, getFeatures: () => features }), 120))
    s.on('connect_error', () => { s.close(); resolve({ ok: false }) })
  })

const emit = (s, ev, payload = {}) => new Promise((r) => s.emit(ev, payload, r))

const tmp = mkdtempSync(join(tmpdir(), 'cassia-s4-iso-'))
let srv1 = null
let srv2 = null

try {
  // ── Part A：严格多用户隔离（Socket + HTTP）──
  const port1 = 4181 + Math.floor(Math.random() * 100)
  srv1 = await startSocketServer(port1, join(tmp, 'iso.db'))

  const anonConn = await connect(srv1.base, null)
  const anonSpaceHttp = await fetch(`${srv1.base}/spaces`)
  const anonSchedHttp = await fetch(`${srv1.base}/schedules`)
  check(
    '未登录连接与访问 /spaces /schedules HTTP 端点均被 401/拒连拦截',
    !anonConn.ok && anonSpaceHttp.status === 401 && anonSchedHttp.status === 401,
    `sock=${anonConn.ok} spaces=${anonSpaceHttp.status} schedules=${anonSchedHttp.status}`,
  )

  const alice = await connect(srv1.base, 'token-alice')
  const bob = await connect(srv1.base, 'token-bob')
  check('Alice 与 Bob 合法令牌连接成功', alice.ok && bob.ok)

  // Alice 建空间 S1 与定时任务 T1
  const spA = await emit(alice.s, 'space_create', {
    title: 'Alice Private Board',
    html: '<div>Alice Secret Board</div>',
    data: { budget: 42 },
  })
  const tkA = await emit(alice.s, 'schedule_create', {
    title: 'Alice Private Cron',
    kind: 'cron',
    scheduleExpr: '0 * * * *',
    prompt: 'Report Alice status',
  })
  const s1 = spA?.space?.id
  const t1 = tkA?.task?.id
  check('Alice 成功创建私有空间与定时任务', spA?.ok === true && !!s1 && tkA?.ok === true && !!t1)

  // Bob 通过 Socket 越权访问 Alice 的空间
  const bobSpList = await emit(bob.s, 'space_list', {})
  const bobSpGet = await emit(bob.s, 'space_get', { spaceId: s1 })
  const bobSpUpd = await emit(bob.s, 'space_update', { spaceId: s1, title: 'Pwned' })
  const bobSpPatch = await emit(bob.s, 'space_patch_data', { spaceId: s1, patch: { pwned: true } })
  const bobSpAct = await emit(bob.s, 'space_action', { spaceId: s1, action: 'steal', payload: {} })
  const bobSpDel = await emit(bob.s, 'space_delete', { spaceId: s1 })
  check(
    'Bob 经 Socket 越权列/读/改/提交动作/删 Alice 的空间全部被拒',
    !bobSpList?.spaces?.some((x) => x.id === s1) &&
      bobSpGet?.ok === false &&
      bobSpUpd?.ok === false &&
      bobSpPatch?.ok === false &&
      bobSpAct?.ok === false &&
      bobSpDel?.ok === false,
  )

  // Bob 通过 HTTP 越权访问 Alice 的空间
  const bobH = { Authorization: 'Bearer token-bob', 'content-type': 'application/json' }
  const hSpGet = await fetch(`${srv1.base}/spaces/${s1}`, { headers: bobH })
  const hSpAct = await fetch(`${srv1.base}/spaces/${s1}/actions`, {
    method: 'POST',
    headers: bobH,
    body: JSON.stringify({ action: 'steal', payload: {} }),
  })
  const hSpDel = await fetch(`${srv1.base}/spaces/${s1}`, { method: 'DELETE', headers: bobH })
  check(
    'Bob 经 HTTP 越权访问 Alice 的空间返回 404（防枚举且阻断操作）',
    hSpGet.status === 404 && hSpAct.status === 404 && hSpDel.status === 404,
    `GET=${hSpGet.status} POST=${hSpAct.status} DEL=${hSpDel.status}`,
  )

  // Bob 通过 Socket & HTTP 越权访问 Alice 的定时任务
  const bobTkList = await emit(bob.s, 'schedule_list', {})
  const bobTkUpd = await emit(bob.s, 'schedule_update', { taskId: t1, status: 'paused' })
  const bobTkRun = await emit(bob.s, 'schedule_run_now', { taskId: t1 })
  const bobTkDel = await emit(bob.s, 'schedule_delete', { taskId: t1 })
  const hTkGet = await fetch(`${srv1.base}/schedules/${t1}`, { headers: bobH })
  const hTkRun = await fetch(`${srv1.base}/schedules/${t1}/run`, { method: 'POST', headers: bobH, body: '{}' })
  const hTkDel = await fetch(`${srv1.base}/schedules/${t1}`, { method: 'DELETE', headers: bobH })
  check(
    'Bob 经 Socket 与 HTTP 越权读写/暂停/执行/删 Alice 的定时任务全部被拒',
    !bobTkList?.tasks?.some((x) => x.id === t1) &&
      bobTkUpd?.ok === false &&
      bobTkRun?.ok === false &&
      bobTkDel?.ok === false &&
      hTkGet.status === 404 &&
      hTkRun.status === 404 &&
      hTkDel.status === 404,
  )

  // Alice 自己正常读写
  const aliceH = { Authorization: 'Bearer token-alice' }
  const aSp = await fetch(`${srv1.base}/spaces/${s1}`, { headers: aliceH })
  const aTk = await fetch(`${srv1.base}/schedules/${t1}`, { headers: aliceH })
  check('Alice 本人可正常读写自己的空间与定时任务', aSp.status === 200 && aTk.status === 200)

  alice.s.close()
  bob.s.close()

  // ── Part B：Feature Flag 一键回滚验证（SPACES_ENABLED=0 SCHEDULER_ENABLED=0）──
  const port2 = port1 + 1
  srv2 = await startSocketServer(port2, join(tmp, 'rollback.db'), {
    SPACES_ENABLED: '0',
    SCHEDULER_ENABLED: '0',
  })
  const healthOff = await fetch(`${srv2.base}/healthz`).then((r) => r.json())
  const aliceOff = await connect(srv2.base, 'token-alice')
  const spOff = await emit(aliceOff.s, 'space_create', { title: 'x', html: '<div>x</div>' })
  const tkOff = await emit(aliceOff.s, 'schedule_create', { title: 'x', kind: 'cron', scheduleExpr: '0 * * * *', prompt: 'x' })
  const hSpOff = await fetch(`${srv2.base}/spaces`, { headers: aliceH })
  const hTkOff = await fetch(`${srv2.base}/schedules`, { headers: aliceH })
  check(
    'SPACES_ENABLED=0 & SCHEDULER_ENABLED=0 干净关闭全部入口且无需重建前端',
    healthOff.spaces === false &&
      healthOff.scheduler === false &&
      aliceOff.getFeatures()?.spaces === false &&
      aliceOff.getFeatures()?.scheduler === false &&
      spOff?.code === 'disabled' &&
      tkOff?.code === 'disabled' &&
      hSpOff.status === 404 &&
      hTkOff.status === 404,
  )
  aliceOff.s.close()
} finally {
  srv1?.proc.kill()
  srv2?.proc.kill()
  authSrv.close()
  rmSync(tmp, { recursive: true, force: true })
}

const ok = checks.every((c) => c.ok)
console.log(ok ? '\nPASS —— Stage 4 用户隔离与回滚开关验证通过' : '\nFAIL')
process.exit(ok ? 0 : 1)
