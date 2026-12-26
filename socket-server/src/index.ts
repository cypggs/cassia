import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { Server } from 'socket.io'
import { nid } from '@cassia/shared'
import type {
  AgentEvent,
  ChatEvent,
  JoinSessionAck,
  JoinSessionPayload,
  SessionSummary,
  UsageReportEvent,
} from '@cassia/shared'
import { AgsScreen, isAgs, preserveAgsSandbox, serveAgsScreens } from './ags.js'
import { RuntimeBridge } from './bridge.js'
import { resolveModel, sanitizeBaseUrlForLog } from './models.js'
import { provision, reconnect, type RuntimeHandle } from './sandbox.js'
import { createStore } from './store.js'
import { createCommercial, type Commercial } from './commercial/index.js'
import { compactHistory } from './compact.js'

/**
 * 控制面。三件事：会话 CRUD、事件流广播、沙箱生命周期。
 *
 * E2B 画面直连。AGS 的端口和管理 API 共用令牌，仅此模式中转 VNC。
 */

const PORT = Number(process.env.SOCKET_PORT ?? 4000)
const MODEL = resolveModel()
const ANTHROPIC_BASE_URL_LOG = sanitizeBaseUrlForLog()
/** 空闲多久回收沙箱。沙箱是按时间计费的，忘了关就是一直在烧。 */
const IDLE_MS = Number(process.env.SANDBOX_IDLE_MS ?? 15 * 60 * 1000)
/**
 * 运行中但零事件的硬上限。agentRunning 期间心跳会一直续期（防任务中途
 * 被 E2B 收走），但如果 settled 事件丢了 / pi 僵死，这个「运行中」就是
 * 谎话，沙箱费空烧到地老天荒。命令有 30min 兜底超时，正常任务事件不断，
 * 3 小时零事件只能是状态死了 —— 强制收尾，诚实告知。
 */
const STUCK_RUN_MS = Number(process.env.STUCK_RUN_MS ?? 3 * 60 * 60 * 1000)
/**
 * 浏览器全断开后的宽限：最后一个标签页关了 / 手机切后台，只要用户在宽限内
 * 回来（重连会自动 resume），沙箱就原地醒来、无感。超时才判休眠。
 * 0 = 关闭（保持旧行为：只靠空闲窗口）。
 */
const DISCONNECT_GRACE_MS = Number(process.env.SANDBOX_DISCONNECT_GRACE_MS ?? 5 * 60 * 1000)
/**
 * 沙箱寿命硬上限。空闲回收只管「没人用」，但有人挂着页面、agent 也偶尔
 * 活动（心跳不断续期）的会话，空闲窗口永远不满足 —— 不封顶一台沙箱能
 * 从天亮跑到天黑。到点强制收尾并休眠（paused 快照不计费），发消息可唤醒，
 * 文件/进程/对话都在。0 = 关闭。
 */
const HARD_TIMEOUT_MS = Number(process.env.SANDBOX_HARD_TIMEOUT_MS ?? 24 * 60 * 60 * 1000)

/** 本机模式通常由 socket-server 拉起 runtime —— 生成一枚共享 token，attach 时双向校验 */
const RUNTIME_AUTH_TOKEN =
  process.env.RUNTIME_AUTH_TOKEN || crypto.randomUUID()

const store = await createStore()

interface Live {
  handle: RuntimeHandle
  screen?: AgsScreen
  bridge: RuntimeBridge | null
  /** 沙箱落进 live 表的时刻（新建/唤醒/接回）—— 寿命硬超时的起点 */
  createdAt: number
  /** 最后一次有人跟这个会话交互的时间，用于空闲休眠 */
  lastActive: number
  /**
   * Agent 是否正在执行任务。跑着的会话绝不能当空闲回收 ——
   * 一条 `sleep 600` 可以十几分钟不产生任何事件，lastActive 会撒谎。
   */
  agentRunning: boolean
  /**
   * 休眠 = bridge 已断开、沙箱交给 E2B 的 onTimeout 去暂停。
   * 沙箱本体还在（全内存快照），下次活跃时 resume 原地醒来。
   */
  dormant: boolean
  /** 用户 Console（独立 shell）是否开着 —— 开着期间同样要保活沙箱 */
  consoleActive: boolean
  /** 该会话的浏览器客户端数（join/leave 维护）。0 且 agent 不在跑时，沙箱白烧 */
  clients: number
  /** 最后一个浏览器客户端离开的时刻。clients=0 起算 DISCONNECT_GRACE_MS 后还无人回，判休眠 */
  disconnectedAt?: number
}
const live = new Map<string, Live>()
/** 同一会话的并发 provision 去重 —— 用户连点两下不该起两个沙箱 */
const provisioning = new Map<string, Promise<Live>>()
/** sessionId → 等 agent_start 的回调（死窗补投用，见 deliverMessage） */
const startWaiters = new Map<string, Set<() => void>>()
/** sessionId → 等「被判休眠」的回调（同上：沙箱死了要尽快补投，不能干等） */
const dormantWaiters = new Map<string, Set<() => void>>()

/** 上传上限。不切片不续传，超了就是超了 —— 100MB 对任务材料绰绰有余 */
const MAX_UPLOAD = Number(process.env.MAX_UPLOAD_MB ?? 100) * 1024 * 1024

const http = createServer((req, res) => {
  // 前端 :3000 直连 :4000，文件端点和 socket.io 同样需要 CORS
  res.setHeader('Access-Control-Allow-Origin', process.env.CORS_ORIGIN ?? '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'content-type, authorization')
  if (req.method === 'OPTIONS') {
    res.writeHead(204).end()
    return
  }
  const url = new URL(req.url ?? '/', 'http://localhost')
  if (url.pathname === '/healthz') {
    void store.listSessions().then((list) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, sessions: list.length }))
    })
    return
  }
  // 商业化 HTTP 路由（waffo 支付回执）。返回 true 表示已接管
  if (commercial.handleHttp(req, res, url)) return
  // 部署 webhook：POST /deploy?token=xxx，触发 git pull + 重建 + 重启。
  // 给无 SSH 环境的迭代部署用（/loop 工作流）。token 在 .env.production 的
  // DEPLOY_TOKEN，没配则此端点直接 404。
  if (url.pathname === '/deploy' && req.method === 'POST') {
    return void handleDeploy(req, res, url)
  }
  // 模板切换：POST /switch-template?token=xxx&template=cassia-lite
  if (url.pathname === '/switch-template' && req.method === 'POST') {
    return void handleSwitchTemplate(req, res, url)
  }
  // 附件通道。路径形态：/sessions/:sid/files（POST 上传 / GET 列表）、
  // /sessions/:sid/file?path=（GET 下载）
  const files = url.pathname.match(/^\/sessions\/([^/]+)\/files$/)
  if (files && req.method === 'POST') return void uploadFile(files[1], url, req, res)
  if (files && req.method === 'GET') return void listSessionFiles(files[1], req, res)
  const file = url.pathname.match(/^\/sessions\/([^/]+)\/file$/)
  if (file && req.method === 'GET') return void downloadFile(file[1], url, req, res)
  res.writeHead(404).end()
})

const json = (res: ServerResponse, code: number, body: unknown): void => {
  res.writeHead(code, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

/** 会话有没有过沙箱 —— 没有的话列表/下载不该为它 provision 一台新机器 */
async function everHadSandbox(sessionId: string): Promise<boolean> {
  return live.has(sessionId) || !!(await store.getSession(sessionId))?.sandboxId
}

/** 文件名消毒：只留「最后一个路径段」，去掉首字符的点，空了就拒 */
function sanitizeName(raw: string): string | null {
  const base = raw.split(/[\\/]/).pop()?.replace(/^\.+/, '').trim()
  return base && base.length <= 255 ? base : null
}

/** 路径穿越防护：会话目录内的相对路径，任何 . / .. 段都拒 */
function safeRel(raw: string): string | null {
  const parts = raw.split('/').filter(Boolean)
  if (!parts.length || parts.some((p) => p === '.' || p === '..')) return null
  return parts.join('/')
}

/**
 * 模板切换 webhook。验证同 handleDeploy。
 * POST /switch-template?token=xxx&template=cassia-lite
 */
async function handleSwitchTemplate(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const BUILTIN_HASH = 'fdc3db78b4c5a24ff70c6c9e4af0803a2db79ef7e54026acbda9b14d06a87580'
  const token = process.env.DEPLOY_TOKEN
  const tokenHash = process.env.DEPLOY_TOKEN_HASH ?? BUILTIN_HASH
  const provided = url.searchParams.get('token') ?? req.headers.authorization?.replace(/^Bearer /, '')
  let ok = false
  if (provided && token && provided === token) ok = true
  if (!ok && provided && tokenHash) {
    const { createHash } = await import('node:crypto')
    ok = createHash('sha256').update(provided).digest('hex') === tokenHash
  }
  const template = url.searchParams.get('template')
  if (!ok || !template || !/^[a-z0-9-]+$/.test(template)) {
    res.writeHead(404).end()
    return
  }
  res.writeHead(202, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ok: true, message: `switching to ${template}` }))
  // 同样走 systemd-run:switch-template.sh 会 restart cassia-socket,
  // 直接 spawn 会被 cgroup 株连(见 handleDeploy)。
  const { spawn } = await import('node:child_process')
  const child = spawn('sudo', [
    '-n', 'systemd-run', '--quiet', '--collect',
    `--unit=cassia-switch-${Date.now()}`,
    'bash', '/home/ubuntu/cassia/deploy/switch-template.sh', template,
  ], {
    detached: true,
    stdio: 'ignore',
  })
  child.unref()
  console.log(`[deploy] 切换模板到 ${template}`)
}

/**
 * 部署 webhook 处理。token 对不上或没配直接 404（不暴露端点存在）。
 * 验证方式（按优先级）：
 *   1. DEPLOY_TOKEN 环境变量（明文 token）
 *   2. DEPLOY_TOKEN_HASH 环境变量（sha256 hex）
 *   3. 内置 hash（首次部署用，token 由运维保管）
 * 触发后异步执行 deploy/update.sh，HTTP 立刻回 202。
 */
async function handleDeploy(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  // 内置 hash 对应的 token 由运维在安全渠道保管，不进仓库
  const BUILTIN_HASH = 'fdc3db78b4c5a24ff70c6c9e4af0803a2db79ef7e54026acbda9b14d06a87580'
  const token = process.env.DEPLOY_TOKEN
  const tokenHash = process.env.DEPLOY_TOKEN_HASH ?? BUILTIN_HASH
  const provided = url.searchParams.get('token') ?? req.headers.authorization?.replace(/^Bearer /, '')
  let ok = false
  if (provided && token && provided === token) ok = true
  if (!ok && provided && tokenHash) {
    const { createHash } = await import('node:crypto')
    ok = createHash('sha256').update(provided).digest('hex') === tokenHash
  }
  if (!ok) {
    res.writeHead(404).end()
    return
  }
  res.writeHead(202, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ok: true, message: 'deploy triggered' }))
  // 经 systemd-run 起独立 transient unit:update.sh 第 4 步会 restart
  // cassia-socket,直接 spawn 的话本进程 cgroup 里的 update.sh 会被一起杀掉
  // （systemd 默认 KillMode=control-group)。
  const { spawn } = await import('node:child_process')
  const rebuild = url.searchParams.get('rebuild') === '1' ? '1' : '0'
  const child = spawn('sudo', [
    '-n', 'systemd-run', '--quiet', '--collect',
    `--unit=cassia-update-${Date.now()}`,
    `--setenv=REBUILD_TEMPLATES=${rebuild}`,
    'bash', '/home/ubuntu/cassia/deploy/update.sh',
  ], {
    detached: true,
    stdio: 'ignore',
  })
  child.unref()
  console.log(`[deploy] webhook 触发，后台执行 deploy/update.sh (rebuild=${rebuild})`)
}

async function uploadFile(
  sessionId: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if ((await commercial.guardHttp(req, res, sessionId)) === undefined) return
  if (!(await store.getSession(sessionId))) return json(res, 404, { error: '会话不存在' })
  const name = sanitizeName(url.searchParams.get('name') ?? '')
  if (!name) return json(res, 400, { error: '文件名缺失或不合法' })

  // 上传 = 用户要干活的明确信号：没沙箱 provision、休眠的唤醒
  let l: Live
  try {
    l = await ensureRuntime(sessionId)
  } catch (e) {
    return json(res, 502, { error: `计算环境不可用：${e instanceof Error ? e.message : e}` })
  }

  // 边收边数边转给沙箱，超限即断 —— 不在控制面堆整个文件
  let size = 0
  const counter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, ctrl) {
      size += chunk.byteLength
      if (size > MAX_UPLOAD) ctrl.error(new Error(`文件超过 ${MAX_UPLOAD / 1024 / 1024}MB 上限`))
      else ctrl.enqueue(chunk)
    },
  })
  try {
    await l.handle.writeFile(
      `uploads/${name}`,
      Readable.toWeb(req).pipeThrough(counter) as ReadableStream<Uint8Array>,
    )
  } catch (e) {
    req.destroy()
    const msg = e instanceof Error ? e.message : String(e)
    return json(res, size > MAX_UPLOAD ? 413 : 502, { error: msg })
  }
  json(res, 200, { name, path: `uploads/${name}`, size })
}

async function listSessionFiles(
  sessionId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if ((await commercial.guardHttp(req, res, sessionId)) === undefined) return
  if (!(await store.getSession(sessionId))) return json(res, 404, { error: '会话不存在' })
  if (!(await everHadSandbox(sessionId))) return json(res, 200, { files: [] })
  try {
    const l = await ensureRuntime(sessionId)
    json(res, 200, { files: await l.handle.listFiles() })
  } catch (e) {
    json(res, 502, { error: e instanceof Error ? e.message : String(e) })
  }
}

/** 下载用的 mime 小表，没命中就 octet-stream 让浏览器存盘 */
const MIME: Record<string, string> = {
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', mp4: 'video/mp4',
  zip: 'application/zip', gz: 'application/gzip', csv: 'text/csv',
  json: 'application/json', txt: 'text/plain', md: 'text/markdown', html: 'text/html',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

async function downloadFile(
  sessionId: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if ((await commercial.guardHttp(req, res, sessionId)) === undefined) return
  if (!(await store.getSession(sessionId))) return json(res, 404, { error: '会话不存在' })
  const rel = safeRel(url.searchParams.get('path') ?? '')
  if (!rel) return json(res, 400, { error: '路径不合法' })
  if (!(await everHadSandbox(sessionId))) return json(res, 404, { error: '文件不存在' })

  try {
    const l = await ensureRuntime(sessionId)
    const stream = await l.handle.readFile(rel)
    const name = rel.split('/').pop()!
    const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : ''
    res.writeHead(200, {
      'content-type': MIME[ext] ?? 'application/octet-stream',
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
    })
    Readable.fromWeb(stream as Parameters<typeof Readable.fromWeb>[0]).pipe(res)
  } catch (e) {
    if (!res.headersSent) json(res, 404, { error: `读不到文件：${e instanceof Error ? e.message : e}` })
    else res.destroy()
  }
}

const io = new Server(http, {
  cors: { origin: process.env.CORS_ORIGIN ?? '*' },
  // 历史会话的 join ack 是 MB 级 JSON，websocket 帧压缩能再砍 ~5-10x
  // （浏览器原生协商，客户端零改动）；>1KB 的消息才压，小消息不值 CPU
  perMessageDeflate: { threshold: 1024 },
})

/**
 * 商业化可选模块（鉴权/积分/支付）。开关在构造时一次决定：
 * 没配 INSFORGE_URL 就是 NoopCommercial —— 主链路里没有任何商业化的 if，
 * owns/hasCredits/guardHttp 全是直通。以后换整套商业化方案，
 * 只需要实现 Commercial 接口并换掉 createCommercial。
 */
const commercial: Commercial = createCommercial({
  io,
  store,
  emit,
  isAgentRunning: (sessionId) => live.get(sessionId)?.agentRunning ?? false,
  abortBridge: (sessionId) => live.get(sessionId)?.bridge?.abort(),
})

if (isAgs()) serveAgsScreens(http, (id) => live.get(id)?.screen)

io.use((socket, next) => commercial.authMiddleware(socket, next))

function emit(sessionId: string, event: AgentEvent): void {
  store.append(sessionId, event)
  io.to(sessionId).emit('event', { sessionId, event })
}

function systemEvent(text: string): AgentEvent {
  return {
    id: nid(),
    type: 'liveStatus',
    timestamp: Date.now(),
    text,
    noPersistent: true,
  }
}

function openBridge(sessionId: string, handle: RuntimeHandle): RuntimeBridge {
  const bridge = new RuntimeBridge(handle.wsUrl, sessionId, {
    model: MODEL,
    env: pickApiKeys(),
    token: RUNTIME_AUTH_TOKEN,
    headers: handle.headers,
  })
  bridge.on('event', (e: AgentEvent) => {
    // Agent 自己在干活也算活跃 —— 否则长任务跑到一半会被休眠掉
    touch(sessionId)
    if (e.type === 'statusUpdate') {
      const l = live.get(sessionId)
      if (l) l.agentRunning = e.agentStatus === 'running'
      // agent_start 是「prompt 真的送到了」的唯一证据 —— 唤醒等它的补投逻辑
      if (e.agentStatus === 'running') {
        startWaiters.get(sessionId)?.forEach((fn) => fn())
        startWaiters.delete(sessionId)
      }
    }
    // 成本计量（商业化可选）：turn 结束的真实 usage，定价 + 异步扣费。
    // Noop 版什么都不做 —— 开放模式事件原样广播。
    if (e.type === 'usageReport') commercial.onUsageReport(sessionId, e)
    emit(sessionId, e)
  })
  bridge.on('warn', (m: string) => console.warn(`[${sessionId}] ${m}`))
  // Console（用户独立 shell）的原始字节/退出码 —— 瞬时消息，不落库，
  // 直接广播给该会话房间里的所有浏览器（多标签页共享同一个 shell）
  bridge.on('console', (data: string) => {
    touch(sessionId)
    io.to(sessionId).emit('console_data', { sessionId, data })
  })
  bridge.on('console_exit', (code: number) => {
    const l = live.get(sessionId)
    if (l) l.consoleActive = false
    io.to(sessionId).emit('console_exited', { sessionId, code })
  })
  // 沙箱被外部暂停/回收后 bridge 会 502 空转 —— 收到不可达信号就诚实标记
  // 休眠，下条消息走 ensureRuntime 的 resume 分支原地唤醒
  bridge.on('unreachable', () => {
    const l = live.get(sessionId)
    if (l && l.bridge === bridge) markDormant(sessionId, l)
  })
  bridge.connect()
  return bridge
}

function announceRunning(sessionId: string, l: Live): void {
  const { sandboxId, headers, vncUrl, webRTCUrl } = l.handle
  if (headers && vncUrl) l.screen = new AgsScreen(sessionId, vncUrl, headers)
  const event: AgentEvent = {
    id: nid(), type: 'sandboxUpdate', timestamp: Date.now(), sandboxId, status: 'running',
    vncUrl: l.screen ? undefined : vncUrl, webRTCUrl,
  }
  // 转发地址只在当前运行周期有效，不落库。
  store.append(sessionId, event)
  io.to(sessionId).emit('event', { sessionId, event: l.screen ? { ...event, vncUrl: l.screen.url } : event })
}

async function ensureRuntime(sessionId: string): Promise<Live> {
  const existing = live.get(sessionId)
  if (existing && !existing.dormant) return existing
  const inflight = provisioning.get(sessionId)
  if (inflight) return inflight

  const task = (async () => {
    // ── 唤醒休眠的沙箱：文件、进程、对话上下文都还在
    if (existing?.dormant) {
      emit(sessionId, systemEvent('正在唤醒计算环境…'))
      try {
        await existing.handle.resume()
        existing.bridge = openBridge(sessionId, existing.handle)
        existing.dormant = false
        existing.lastActive = Date.now()
        existing.createdAt = Date.now()
        announceRunning(sessionId, existing)
        return existing
      } catch (e) {
        if (preserveAgsSandbox(e)) throw e
        // 快照有保留期，睡太久的沙箱会被彻底清掉 —— 退回「起一台新的」
        console.warn(`[${sessionId}] 唤醒失败，改为新建沙箱:`, e instanceof Error ? e.message : e)
        await existing.handle.kill().catch(() => {})
        live.delete(sessionId)
        emit(sessionId, systemEvent('原计算环境已过期回收，正在准备新环境…'))
      }
    }

    // ── 服务重启后的透明接回：live 是内存表，重启即空，但 DB 记着每个
    // 会话用过的沙箱。先试着接回去（connect 会自动唤醒 paused 的沙箱），
    // 接不上（快照过期被回收）再退回新建 —— 用户看到的是同一台电脑。
    if (!existing) {
      const remembered = (await store.getSession(sessionId))?.sandboxId
      if (remembered) {
        try {
          const handle = await reconnect(remembered, sessionId, MODEL)
          const bridge = openBridge(sessionId, handle)
          const l: Live = { handle, bridge, createdAt: Date.now(), lastActive: Date.now(), agentRunning: false, dormant: false, consoleActive: false, clients: 0 }
          live.set(sessionId, l)
          announceRunning(sessionId, l)
          return l
        } catch (e) {
          if (preserveAgsSandbox(e)) throw e
          console.warn(`[${sessionId}] 接回沙箱 ${remembered} 失败，改为新建:`, e instanceof Error ? e.message : e)
          // DB 里过期的 sandbox_id 不用清 —— 新建后的 sandboxUpdate 会覆盖它
        }
      }
    }

    emit(sessionId, systemEvent('正在准备计算环境…'))

    const handle = await provision({ model: MODEL, sessionId })

    const bridge = openBridge(sessionId, handle)

    const l: Live = { handle, bridge, createdAt: Date.now(), lastActive: Date.now(), agentRunning: false, dormant: false, consoleActive: false, clients: 0 }
    live.set(sessionId, l)
    announceRunning(sessionId, l)
    return l
  })()

  provisioning.set(sessionId, task)
  try {
    return await task
  } finally {
    provisioning.delete(sessionId)
  }
}

/**
 * 只把 pi 需要的 provider key 透进沙箱，不整包倒环境变量。
 * 这些 key 随 attach 下发给 runtime，不出现在镜像里，也不进 E2B 的 envs。
 */
function pickApiKeys(): Record<string, string> {
  const out: Record<string, string> = {}
  for (const k of [
    'DEEPSEEK_API_KEY',
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
    'MOONSHOT_API_KEY',
    'KIMI_API_KEY',
    'OPENROUTER_API_KEY',
    'ZAI_API_KEY',
    'PI_API_KEY',
    // 非密钥但 pi 强依赖：provider 必须显式指定，否则 deepseek/xxx
    // 会被 pi 0.87 错配到 openrouter。随 attach 下发，和 key 同通道。
    'PI_PROVIDER',
  ]) {
    const v = process.env[k]
    if (v) out[k] = v
  }
  return out
}

function touch(sessionId: string): void {
  const l = live.get(sessionId)
  if (!l) return
  l.lastActive = Date.now()
  // 同时把 E2B 的硬超时往后推 —— 它从创建起算、不随活跃刷新，
  // 不续的话长任务到点会被拦腰斩断
  l.handle.touch()
}

/**
 * 空闲休眠。
 *
 * 不杀沙箱：断开 bridge（不然 bridge 的重连循环产生的流量会干扰休眠语义），
 * 之后 E2B 的 onTimeout 倒计时自然到点，把沙箱做全内存快照挂起 —— 不计费，
 * 文件、进程、pi 的对话上下文全保留。下次活跃走 ensureRuntime 的 resume 分支。
 *
 * Agent 还在跑的时候不算空闲：每次事件流有动静都会 touch。
 */
/**
 * 把会话标记为休眠：断开 bridge，发 paused 事件。
 * 两个触发点：reapIdle（正常闲置）和 bridge 的 unreachable（沙箱被外部
 * 暂停/回收，比如 E2B 自己的 onTimeout —— 那之后 bridge 只会 502 空转，
 * 与其假活不如诚实标记休眠，下条消息走 resume 原地唤醒）。
 */
function markDormant(sessionId: string, l: Live): void {
  if (l.dormant) return
  l.dormant = true
  l.consoleActive = false
  l.bridge?.close()
  l.bridge = null
  l.screen?.close()
  l.screen = undefined
  void l.handle.pause?.().catch(() => console.warn(`[${sessionId}] 腾讯云暂停失败，实例仍受超时限制`))
  console.log(`[${sessionId}] 休眠 sandbox=${l.handle.sandboxId}`)
  // 唤醒可能在等的补投逻辑 —— 沙箱死了要尽快重投，不能干等 agent_start
  dormantWaiters.get(sessionId)?.forEach((fn) => fn())
  dormantWaiters.delete(sessionId)
  emit(sessionId, {
    id: nid(),
    type: 'sandboxUpdate',
    timestamp: Date.now(),
    sandboxId: l.handle.sandboxId,
    status: 'paused',
  })
}

async function reapIdle(): Promise<void> {
  const now = Date.now()
  for (const [sessionId, l] of live) {
    if (l.dormant) continue
    // 寿命硬上限：页面一直挂着、agent 偶尔活动的会话，空闲窗口永远不满足，
    // 不封顶一台沙箱能 24h 连轴转。到点强制收尾并休眠（paused 不计费）。
    if (HARD_TIMEOUT_MS > 0 && now - l.createdAt >= HARD_TIMEOUT_MS) {
      console.warn(`[${sessionId}] 沙箱已运行 ${Math.round((now - l.createdAt) / 3600_0) / 100}h，触达寿命上限，强制收尾`)
      l.agentRunning = false
      l.bridge?.abort()
      emit(sessionId, {
        id: nid(),
        type: 'statusUpdate',
        timestamp: now,
        agentStatus: 'failed',
        brief: '计算环境已达使用时长上限，已自动停止',
        description: `该沙箱已连续运行超过 ${Math.round(HARD_TIMEOUT_MS / 3600_0) / 100} 小时，为控制成本已暂停（文件和对话都保留）；发消息可唤醒继续`,
      })
      markDormant(sessionId, l)
      continue
    }
    // 成本安全带：「运行中」但长期零事件 = 状态在撒谎（settled 丢了 /
    // pi 僵死）。心跳续期会沿着这个谎话一直烧钱 —— 强制收尾。
    if (l.agentRunning && now - l.lastActive >= STUCK_RUN_MS) {
      console.warn(`[${sessionId}] 运行中但 ${Math.round((now - l.lastActive) / 3600_0) / 100}h 零事件，强制收尾`)
      l.agentRunning = false
      l.bridge?.abort() // 万一 turn 还活着，给它一个停下的机会
      emit(sessionId, {
        id: nid(),
        type: 'statusUpdate',
        timestamp: now,
        agentStatus: 'failed',
        brief: '任务长时间无进展，已自动停止',
        description: `超过 ${Math.round(STUCK_RUN_MS / 3600_0) / 100} 小时没有任何事件，为控制成本已暂停计算环境；发消息可唤醒继续`,
      })
      markDormant(sessionId, l)
      continue
    }
    if (l.agentRunning || now - l.lastActive < IDLE_MS) continue
    // 浏览器全断开且过了宽限：沙箱白烧（没人看、agent 也不跑）。判休眠。
    // Console 开着同样保活 —— 用户可能正盯着终端输出。
    if (l.clients === 0 && DISCONNECT_GRACE_MS > 0) {
      const since = l.disconnectedAt ?? now
      if (now - since >= DISCONNECT_GRACE_MS) {
        console.log(`[${sessionId}] 浏览器全断开 ${Math.round((now - since) / 1000)}s，无人使用，休眠 sandbox=${l.handle.sandboxId}`)
        markDormant(sessionId, l)
        continue
      }
    }
    markDormant(sessionId, l)
  }
}
// 检查间隔取空闲窗口的三分之一，封在 [5s, 60s] 内 —— 固定 60s 的话，
// 把窗口调短（测试、或按秒计费的部署）就永远来不及回收。
const REAP_MS = Math.max(5_000, Math.min(60_000, Math.floor(IDLE_MS / 3)))
const reaper = setInterval(() => void reapIdle(), REAP_MS)
reaper.unref()

/**
 * 运行中会话的续期心跳。
 *
 * E2B 的 timeoutMs 不随活跃刷新，平时靠事件流里的 touch 续 —— 但一条
 * 长时间没有输出的命令（比如等网络的 publish）可以整场没有一个事件，
 * E2B 到点就把沙箱暂停了，控制面还以为它在跑（线上事故：agent 卡住、
 * 消息进黑洞、停止无效）。agentRunning 期间每分钟续一次，别让 E2B
 * 在任务中途收走机器。makeTouch 内部有 60s 防抖，这里只管触发。
 */
const heartbeat = setInterval(() => {
  for (const l of live.values()) {
    if (!l.dormant && (l.agentRunning || l.consoleActive)) l.handle.touch()
  }
}, 60_000)
heartbeat.unref()

io.on('connection', (socket) => {
  /** 鉴权模式 = 当前用户；开放模式 = undefined（listSessions 列全部、owns 恒 true） */
  const userId = socket.data.userId as string | undefined
  // 用户级房间：wallet_update 这类不属任何会话的推送往这里发
  if (userId) void socket.join(`user:${userId}`)

  socket.on('list_sessions', async (_: unknown, ack?: (s: SessionSummary[]) => void) => {
    ack?.(await store.listSessions(userId))
  })

  socket.on('create_session', async (_: unknown, ack?: (s: SessionSummary) => void) => {
    ack?.(await store.createSession('新任务', userId))
  })

  socket.on('rename_session', async (p: { sessionId: string; title: string }, ack?: (ok: boolean) => void) => {
    const title = String(p.title ?? '').trim().slice(0, 60)
    if (!title || !(await commercial.owns(userId, p.sessionId))) return ack?.(false)
    await store.renameSession(p.sessionId, title)
    ack?.(true)
  })

  socket.on('pin_session', async (p: { sessionId: string; pinned: boolean }, ack?: (ok: boolean) => void) => {
    if (!(await commercial.owns(userId, p.sessionId))) return ack?.(false)
    await store.setPinned(p.sessionId, !!p.pinned)
    ack?.(true)
  })

  /**
   * 删会话：活着的沙箱连锅端（kill 是真删，paused 快照也没了），事件随库级联。
   * 广播 session_deleted 让同用户的其它客户端把它从界面上抹掉。
   */
  socket.on('delete_session', async (p: { sessionId: string }, ack?: (ok: boolean) => void) => {
    if (!(await commercial.owns(userId, p.sessionId))) return ack?.(false)
    const l = live.get(p.sessionId)
    if (l) {
      l.bridge?.close()
      l.screen?.close()
      live.delete(p.sessionId)
      await l.handle.kill().catch(() => {})
    }
    await store.deleteSession(p.sessionId)
    io.to(p.sessionId).emit('session_deleted', { sessionId: p.sessionId })
    ack?.(true)
  })

  socket.on('join_session', async (p: JoinSessionPayload, ack?: (a: JoinSessionAck | null) => void) => {
    try {
      const session = (await commercial.owns(userId, p.sessionId)) ? await store.getSession(p.sessionId) : undefined
      if (!session) return ack?.(null)
      socket.join(p.sessionId)
      touch(p.sessionId)
      // 断连自动休眠靠它计数。join 在事件加载前，计数先正：加载再慢，
      // 中途的断连检查也不会误判「无人」。
      const l0 = live.get(p.sessionId)
      if (l0) {
        l0.clients++
        l0.disconnectedAt = undefined // 有人回来了，清零断连计时
      }
      const t0 = Date.now()
      const raw = await store.eventsSince(p.sessionId, p.lastMessageId)
      // 全量加载（无游标）走历史压缩：同一动作的终端增量并成一条。
      // 游标续传必须给原始增量，不压。
      const events = p.lastMessageId ? raw : compactHistory(raw)
      console.log(
        `[join] ${p.sessionId} ${raw.length}→${events.length} events, ` +
          `${(JSON.stringify(events).length / 1024).toFixed(0)}KB, ${Date.now() - t0}ms`,
      )
      const current = live.get(p.sessionId)
      if (current?.screen) {
        events.push({
          id: nid(), type: 'sandboxUpdate', timestamp: Date.now(), noPersistent: true,
          sandboxId: current.handle.sandboxId, status: 'running', vncUrl: current.screen.url,
        })
      }
      ack?.({ sessionId: p.sessionId, session, events })
    } catch (e) {
      // PG/TLS 抖动时 ack 必须回（哪怕是 null）—— 不然前端永远停在空时间线
      console.error(`[join] ${p.sessionId} 加载失败:`, e)
      ack?.(null)
    }
  })

  socket.on('leave_session', (p: { sessionId: string }) => {
    socket.leave(p.sessionId)
  })

  // 断连自动休眠：客户端数归 0（关页面/切后台）时记时刻，reapIdle 在宽限后判休眠。
  // 注意 disconnect 比 leave 先到 —— leave 已减过一次的话，这里 clients 可能已是 0。
  socket.on('disconnecting', () => {
    for (const room of socket.rooms) {
      if (room === socket.id) continue
      const l = live.get(room)
      if (l && l.clients > 0) l.clients--
      if (l && l.clients === 0) l.disconnectedAt = Date.now()
    }
  })

  socket.on('send_message', async (p: { sessionId: string; text: string; attachments?: Attachment[] }) => {
    if (!(await commercial.owns(userId, p.sessionId))) return
    if (!(await commercial.hasCredits(userId, p.sessionId))) return
    await deliverMessage(p.sessionId, p.text, true, p.attachments)
  })

  /** 任务执行中途插话 —— pi 的 steer */
  socket.on('steer', async (p: { sessionId: string; text: string; attachments?: Attachment[] }) => {
    if (!(await commercial.owns(userId, p.sessionId))) return
    if (!(await commercial.hasCredits(userId, p.sessionId))) return
    const l = live.get(p.sessionId)
    const text = withAttachmentNote(p.text, p.attachments)
    // 桥活着才走 steer；休眠/桥死（沙箱被外部暂停过）退回完整的消息流程 ——
    // 唤醒后作为新 prompt 投递。前端的 running 状态可能是重启前的旧快照，
    // 但消息绝不能悄悄丢（线上踩过：僵尸连接里 steer 全进黑洞）。
    if (l && !l.dormant && l.bridge?.steer(text)) {
      touch(p.sessionId)
      emit(p.sessionId, {
        id: nid(),
        type: 'chat',
        timestamp: Date.now(),
        sender: 'user',
        messageType: 'text',
        content: p.text,
        attachments: p.attachments,
      })
      return
    }
    await deliverMessage(p.sessionId, p.text, true, p.attachments)
  })

  socket.on('abort', async (p: { sessionId: string }) => {
    if (!(await commercial.owns(userId, p.sessionId))) return
    live.get(p.sessionId)?.bridge?.abort()
  })

  // ── Console：用户独立 shell（每会话一个 node-pty，在沙箱 runtime 里）。
  // 每个 handler 都过 owns() —— 跨用户的 input/resize/close 一律拒绝。
  // console_start 走 ensureRuntime：沙箱睡了会透明唤醒，点开即用。
  socket.on('console_start', async (p: { sessionId: string; cols?: number; rows?: number }, ack?: (r: { ok: boolean }) => void) => {
    if (!(await commercial.owns(userId, p.sessionId))) return ack?.({ ok: false })
    try {
      const { bridge } = await ensureRuntime(p.sessionId)
      // ensureRuntime 成功后 bridge 必然已建好（dormant=false 的 Live 不可能有空 bridge），
      // 但 connect 是异步的 —— WS 可能还没握手完，send 会静默丢，重试到发出去为止
      if (!bridge || !(await waitAndSend(() => bridge.consoleStart(Number(p.cols) || 80, Number(p.rows) || 24)))) {
        throw new Error('console_start 发送失败（bridge 未就绪）')
      }
      live.get(p.sessionId)!.consoleActive = true
      ack?.({ ok: true })
    } catch (e) {
      console.warn(`[${p.sessionId}] console_start 失败:`, e instanceof Error ? e.message : e)
      ack?.({ ok: false })
    }
  })

  socket.on('console_input', async (p: { sessionId: string; data?: string }) => {
    if (!(await commercial.owns(userId, p.sessionId))) return
    if (typeof p.data !== 'string') return
    const l = live.get(p.sessionId)
    if (!l || l.dormant || !l.bridge) return
    if (l.bridge.consoleInput(p.data)) touch(p.sessionId)
  })

  socket.on('console_resize', async (p: { sessionId: string; cols?: number; rows?: number }) => {
    if (!(await commercial.owns(userId, p.sessionId))) return
    const l = live.get(p.sessionId)
    if (!l || l.dormant || !l.bridge) return
    l.bridge.consoleResize(Number(p.cols) || 80, Number(p.rows) || 24)
  })

  socket.on('console_close', async (p: { sessionId: string }) => {
    if (!(await commercial.owns(userId, p.sessionId))) return
    const l = live.get(p.sessionId)
    if (!l) return
    l.consoleActive = false
    l.bridge?.consoleClose()
  })

  // 商业化 socket handlers（钱包/收银台/e2e 后门）。Noop 版不注册任何东西。
  commercial.registerSocketHandlers(socket, userId)
})

type Attachment = NonNullable<ChatEvent['attachments']>[number]

/**
 * 附件指引只进 prompt 不进气泡：Agent 需要知道文件在哪、叫什么，
 * 用户不需要再看一遍自己刚传的东西（气泡里有 chips）。
 */
function withAttachmentNote(text: string, attachments?: Attachment[]): string {
  if (!attachments?.length) return text
  const list = attachments.map((a) => `${a.path}（${fmtSize(a.size)}）`).join('、')
  return `${text}\n\n（用户随这条消息上传了 ${attachments.length} 个文件，在当前工作目录下：${list}。需要时用工具直接读取。）`
}

function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)}KB`
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`
}

/** 投递一条用户消息：落库、确保沙箱在跑、发给 runtime。send_message 和
 *  steer 的兜底路径共用。echoChat=false 用于补投（chat 气泡已经发过一次）。 */
async function deliverMessage(
  sessionId: string,
  text: string,
  echoChat = true,
  attachments?: Attachment[],
): Promise<void> {
  if (!(await store.getSession(sessionId))) return
  touch(sessionId)

  if (echoChat) {
    emit(sessionId, {
      id: nid(),
      type: 'chat',
      timestamp: Date.now(),
      sender: 'user',
      messageType: 'text',
      content: text,
      attachments,
    })
  }

  const promptText = withAttachmentNote(text, attachments)

  try {
    const { bridge } = await ensureRuntime(sessionId)
    // 沙箱刚起来（或刚唤醒）时 WS 可能还没握手完，重试到连上为止。
    // 发没发出去不在这里下结论 —— 写进半开僵尸连接也返回 true（线上踩过），
    // 交给下面的送达闸判。
    await waitAndSend(() => bridge?.prompt(promptText) ?? false)
    // 送达闸：agent_start 是送达到的唯一证据。三条出路 ——
    //  1) 见到 agent_start：送达，完事
    //  2) 会话被判休眠（沙箱确实没了）：立刻走完整流程补投一次
    //     （resume 或新建后重新 prompt），只补一次防循环
    //  3) 超时两头都没见：桥活着但 agent 没反应，诚实报错
    if (echoChat) {
      const verdict = await Promise.race([
        waitAgentStart(sessionId, 75_000).then(() => 'started' as const),
        waitDormant(sessionId, 75_000).then(() => 'dormant' as const),
      ])
      if (verdict === 'dormant') {
        console.warn(`[${sessionId}] prompt 疑似进死窗，补投一次`)
        await deliverMessage(sessionId, text, false, attachments)
        return
      }
      if (verdict !== 'started') throw new Error('agent 未响应（prompt 已发出但 75s 无动静）')
    }
  } catch (e) {
    emit(sessionId, {
      id: nid(),
      type: 'statusUpdate',
      timestamp: Date.now(),
      agentStatus: 'failed',
      brief: '计算环境启动失败',
      description: e instanceof Error ? e.message : String(e),
    })
  }
}

/** 等 agent_start（prompt 送达的证据），超时 false */
function waitAgentStart(sessionId: string, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    function cleanup(): void {
      clearTimeout(timer)
      startWaiters.get(sessionId)?.delete(fn)
    }
    const fn = (): void => { cleanup(); resolve(true) }
    const timer = setTimeout(() => { cleanup(); resolve(false) }, ms)
    let set = startWaiters.get(sessionId)
    if (!set) { set = new Set(); startWaiters.set(sessionId, set) }
    set.add(fn)
  })
}

/** 等会话被判休眠（沙箱死亡的确证），已是休眠/超时立即返回 */
function waitDormant(sessionId: string, ms: number): Promise<boolean> {
  const l = live.get(sessionId)
  if (!l || l.dormant) return Promise.resolve(true)
  return new Promise((resolve) => {
    function cleanup(): void {
      clearTimeout(timer)
      dormantWaiters.get(sessionId)?.delete(fn)
    }
    const fn = (): void => { cleanup(); resolve(true) }
    const timer = setTimeout(() => { cleanup(); resolve(false) }, ms)
    let set = dormantWaiters.get(sessionId)
    if (!set) { set = new Set(); dormantWaiters.set(sessionId, set) }
    set.add(fn)
  })
}

async function waitAndSend(send: () => boolean, tries = 30): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    if (send()) return true
    await new Promise((r) => setTimeout(r, 500))
  }
  return false
}

http.listen(PORT, () => {
  console.log(`socket-server on :${PORT}  model=${MODEL}`)
  commercial.logStartup()
  console.log(
    process.env.AGENT_RUNTIME_URL
      ? `runtime: local (${process.env.AGENT_RUNTIME_URL})`
      : `runtime: e2b (template=${process.env.E2B_TEMPLATE ?? 'cassia-lite'})`,
  )
  // 密钥随 attach 下发进沙箱。这里一个都没有，沙箱里的 pi 会在第一次
  // LLM 调用时无声死掉 —— 事件流零输出，极难排查（踩过）。启动就喊出来。
  if (Object.keys(pickApiKeys()).length === 0)
    console.warn('⚠️  没有任何 provider key（DEEPSEEK_API_KEY 等）—— 沙箱里的 pi 将无法工作。用 set -a && source .env && set +a 起服务。')
  // 启动配置表：一眼核对「这台进程实际吃进去什么」。key 一律打码。
  const fmtHours = (ms: number) => (ms ? `~${Math.round(ms / 3600_0) / 100}h` : 'off')
  console.log('配置:', JSON.stringify({
    model: MODEL,
    provider: process.env.PI_PROVIDER ?? '(从模型前缀解析)',
    anthropicBaseUrl: ANTHROPIC_BASE_URL_LOG,
    runtime: process.env.AGENT_RUNTIME_URL ? 'local' : `e2b (template=${process.env.E2B_TEMPLATE ?? 'cassia-lite'})`,
    domain: process.env.AGENT_RUNTIME_URL ? undefined : process.env.E2B_DOMAIN || 'e2b.app',
    idle: fmtHours(IDLE_MS),
    stuck: fmtHours(STUCK_RUN_MS),
    hardTimeout: fmtHours(HARD_TIMEOUT_MS),
    disconnectGrace: DISCONNECT_GRACE_MS ? `~${Math.round(DISCONNECT_GRACE_MS / 60_0) / 100}min` : 'off',
    credit: commercial.enabled ? 'on' : 'off',
    auth: commercial.enabled ? 'on' : 'off',
    keys: Object.keys(pickApiKeys()).map((k) => k.replace(/_API_KEY$/, '').toLowerCase() + ':' + '✓'),
  }))
})

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, async () => {
    // 只断 bridge，不杀沙箱。重启/部署不该毁掉用户的电脑 —— DB 记着
    // sandboxId，起来后 ensureRuntime 会透明接回。沙箱闲置费用由 E2B 的
    // lifecycle 兜底：timeout 到点自动 pause，暂停不计费。
    // （混沌测试踩过：这里 kill 沙箱，「重启后接回」就永远是 404。）
    for (const l of live.values()) {
      l.bridge?.close()
    }
    process.exit(0)
  })
}
