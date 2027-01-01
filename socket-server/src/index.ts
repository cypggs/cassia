import { PublicHtmlJobs, target as publishTarget, shipHint } from './public-html.js'
import { deliveryHint } from './html-delivery.js'
import { projectStep } from './insight-detail.js'
import { openLearning } from './learning.js'
import { openInsights } from './insights.js'
import { ReplySamples } from '../../shared/src/reply-stats.js'
import { TurnObserver, evolutionReply, runtimeReview } from './evolution.js'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { Server } from 'socket.io'
import {
  DEFAULT_APPROVAL_TIMEOUT_MS,
  isMemoryFileName,
  MAX_MEMORY_FILE_BYTES,
  MEMORY_FILES,
  MEMORY_SEED_MARKER,
  MEMORY_SEED_MARKER_V2,
  memoryFilesToSeed,
  MEMORY_TEMPLATES,
  nid,
  sanitizeForDisplay,
  SANDBOX_CONSTITUTION_META_PATH,
  SANDBOX_CONSTITUTION_PATH,
} from '@cassia/shared'
import type {
  AgentEvent,
  ApprovalAuditRecord,
  ApprovalDecisionResult,
  ApprovalUpdateEvent,
  ChatEvent,
  ChatOrigin,
  JobSnapshot,
  JoinSessionAck,
  JoinSessionPayload,
  LogLine,
  MemoryFileEntry,
  MemoryFileName,
  SearchHit,
  SendToMainResult,
  ServerFeatures,
  SessionKind,
  SessionSummary,
  UsageReportEvent,
} from '@cassia/shared'
import { sandboxProvider, LOCAL_ID } from './sandbox-provider.js'
import { AgsScreen, isAgs, preserveAgsSandbox, serveAgsScreens } from './ags.js'
import {
  RuntimeBridge,
  type BridgeApprovalRequest,
  type BridgeApprovalResult,
  type BridgeCircuitBroken,
  type BridgePromptAssemblyReport,
  type BridgePromptSnapshot,
  type BridgeSteerAck,
  type BridgeToolRpcRequest,
} from './bridge.js'
import {
  collectUnseenMainHandoffs,
  generateSideTitle,
  summarizeSideChatForMain,
  withMainHandoffContext,
} from './chat-assist.js'
import { JobRegistry, SessionAbortTracker, SessionEventQueue } from './control-plane.js'
import { resolveModel, sanitizeBaseUrlForLog } from './models.js'
import { hostCredential } from './model-relay.js'
import { provision, reconnect, type RuntimeHandle } from './sandbox.js'
import { Stage4Manager } from './stage4.js'
import {
  createStore,
  DEFAULT_SIDE_TITLE,
  isApprovalGate,
  isBrowserGuard,
  isPromptPipeline,
  isMainSideChat,
  isMemoryFiles,
  isSchedulerEnabled,
  isSharedSandbox,
  isSpacesEnabled,
  isSteerControlPlane,
  userSandboxKey,
  type UserSandboxRecord,
} from './store.js'
import { createCommercial, type Commercial } from './commercial/index.js'
import { compactHistory } from './compact.js'
import { decryptSecret, encryptSecret } from './vault-crypto.js'
import { parseVaultInjectTtlMs, VaultLifecycle } from './vault-lifecycle.js'

/**
 * 控制面。三件事：会话 CRUD、事件流广播、沙箱生命周期。
 *
 * 模式由 feature flag `SHARED_SANDBOX` 决定（默认开启；设 SHARED_SANDBOX=0 立即回退旧路径）：
 *   - SHARED_SANDBOX=1（默认）：一用户一共享沙箱（user_sandboxes），按用户级引用计数保活/休眠/计费，
 *     每个 session 独立 RuntimeBridge + pi 进程 + 对话上下文 + Console PTY。
 *   - SHARED_SANDBOX=0（回滚）：一 session 一沙箱，保持原逻辑不变。
 *
 * E2B 画面直连。AGS 的端口和管理 API 共用令牌，和单机容器均中转 VNC。
 */

const PORT = Number(process.env.SOCKET_PORT ?? 4000)
const MODEL = resolveModel()
const ANTHROPIC_BASE_URL_LOG = sanitizeBaseUrlForLog()
const SHARED_SANDBOX = isSharedSandbox()
const PROVIDER = sandboxProvider()
const LOCAL_DESKTOP = PROVIDER === 'local'
if (LOCAL_DESKTOP && (!SHARED_SANDBOX || !hostCredential('CASSIA_SIGNING_KEY'))) {
  throw new Error('本地容器需要 SHARED_SANDBOX=1 和 CASSIA_SIGNING_KEY')
}
const TEMPLATE = LOCAL_DESKTOP ? LOCAL_ID : PROVIDER === 'dev' ? 'local' : (process.env.E2B_TEMPLATE ?? 'cassia-lite')
const MAIN_SIDE_CHAT = isMainSideChat()
const STEER_CONTROL_PLANE = isSteerControlPlane()
const APPROVAL_GATE = isApprovalGate()
const MEMORY_FILES_ENABLED = isMemoryFiles()
const SPACES_ENABLED = isSpacesEnabled()
const SCHEDULER_ENABLED = isSchedulerEnabled()
const BROWSER_GUARD = isBrowserGuard()
const PROMPT_PIPELINE_ENABLED = isPromptPipeline()
/** Stage 7：当前沙箱镜像标识（AGS 镜像 tag）。新建沙箱落库 image_tag，存量/异 tag = 旧 runtime 可升级；未配 = 按镜像判旧关闭 */
const CURRENT_IMAGE_TAG = process.env.SANDBOX_IMAGE_TAG?.trim() || undefined
/** Stage 7：存量沙箱一键升级总开关（SANDBOX_UPGRADE=0 关闭，立即停入口） */
const SANDBOX_UPGRADE_ENABLED = !LOCAL_DESKTOP && !['0', 'false', 'off', 'no'].includes(
  (process.env.SANDBOX_UPGRADE ?? '1').toLowerCase(),
)
const APPROVAL_TIMEOUT_MS = Math.max(
  3_000,
  Number(process.env.APPROVAL_TIMEOUT_MS ?? DEFAULT_APPROVAL_TIMEOUT_MS),
)
const AUTO_TITLE = !['0', 'false', 'off', 'no'].includes((process.env.AUTO_TITLE ?? '1').toLowerCase())
/** 空闲多久回收沙箱。沙箱是按时间计费的，忘了关就是一直在烧。 */
const IDLE_MS = Number(process.env.SANDBOX_IDLE_MS ?? 15 * 60 * 1000)
/** 运行中但零事件的硬上限，防 settled 丢失 / pi 僵死空烧钱 */
const STUCK_RUN_MS = Number(process.env.STUCK_RUN_MS ?? 3 * 60 * 60 * 1000)
/** 浏览器全断开后的宽限（0 = 关闭） */
const DISCONNECT_GRACE_MS = Number(process.env.SANDBOX_DISCONNECT_GRACE_MS ?? 5 * 60 * 1000)
/** 沙箱寿命硬上限（0 = 关闭） */
const HARD_TIMEOUT_MS = Number(process.env.SANDBOX_HARD_TIMEOUT_MS ?? 24 * 60 * 60 * 1000)

/** 本机模式通常由 socket-server 拉起 runtime —— 生成一枚共享 token，attach 时双向校验 */
const RUNTIME_AUTH_TOKEN =
  process.env.RUNTIME_AUTH_TOKEN || crypto.randomUUID()

const store = await createStore()
const insights = openInsights(MODEL, PROVIDER)
const evolutionDir = process.env.CASSIA_EVOLUTION_DIR
// 重启时把遗留的挂起审批单按 fail-closed 标记为超时拒绝
await store.expirePendingApprovals().catch((e) =>
  console.warn('[approval] 启动清理过期审批失败:', e instanceof Error ? e.message : e),
)

// ── Stage 3 控制面：作业注册表 + 统一事件队列 + 抢占式取消 + 审批定时器 ────
const jobRegistry = new JobRegistry()
const eventQueue = new SessionEventQueue()
const abortTracker = new SessionAbortTracker()
const pendingApprovalTimers = new Map<string, NodeJS.Timeout>()
const pendingApprovalsBySession = new Map<string, Set<string>>()
const queuedPreStartSteers = new Map<string, Array<{ text: string; attachments?: Attachment[] }>>()
const pendingSteerAcks = new Map<string, (ack: BridgeSteerAck) => void>()
const abortFallbackTimers = new Map<string, NodeJS.Timeout>()

// ── 旧模式状态表（SHARED_SANDBOX=0 回滚路径） ────────────────────────────
interface LegacyLive {
  handle: RuntimeHandle
  screen?: AgsScreen
  bridge: RuntimeBridge | null
  createdAt: number
  lastActive: number
  agentRunning: boolean
  dormant: boolean
  consoleActive: boolean
  clients: number
  disconnectedAt?: number
}
const legacyLive = new Map<string, LegacyLive>()
const legacyProvisioning = new Map<string, Promise<LegacyLive>>()

// ── 共享模式状态表（SHARED_SANDBOX=1 一用户一沙箱） ───────────────────────
interface UserSandboxLive {
  userKey: string
  userId?: string
  /** AGS 代理画面路径分段（不含明文 UUID，且跨同一用户的全部 session 稳定不变） */
  screenScopeId: string
  handle: RuntimeHandle
  screen?: AgsScreen
  template: string
  /** 本轮运行的起点（新建/唤醒/接回）—— 用户级寿命封顶起算点 */
  createdAt: number
  /** 最近一次结算运行时长的时间戳 */
  runtimeFlushedAt: number
  /** 该用户任意 session 最近一次活跃时间 —— 用户级空闲休眠起算点 */
  lastActive: number
  /** 休眠态：所有 session bridge 已断开，云端沙箱已 pause/等待 onTimeout pause */
  dormant: boolean
  /** 引用计数：曾接入或正接入本沙箱的 session 集合 */
  sessions: Set<string>
  /** 正在运行 agent 的 session 集合：非空则沙箱保活 */
  runningSessions: Set<string>
  /** Stage 4 后台任务（空间动作 / 定时任务 / Hook）运行集合：非空则沙箱保活，且不进入 sessions 事件广播 */
  backgroundWorkers: Set<string>
  /** 打开了 Console PTY 的 session 集合：非空则心跳保活 */
  consoleSessions: Set<string>
  /** 该用户在线浏览器 socket.id 集合（精确去重，用于用户级断连宽限） */
  clientSockets: Set<string>
  /** 最后一个浏览器客户端断开的时刻 */
  disconnectedAt?: number
}

interface SessionRuntime {
  sessionId: string
  userKey: string
  sandbox: UserSandboxLive
  bridge: RuntimeBridge | null
  agentRunning: boolean
  consoleActive: boolean
  lastActive: number
}

const userSandboxes = new Map<string, UserSandboxLive>()
const userProvisioning = new Map<string, Promise<UserSandboxLive>>()
const userSwaps = new Set<string>()
const sessionRuntimes = new Map<string, SessionRuntime>()
/** 精确维护在线 socket 与用户/会话房间的映射（共享模式断连宽限用） */
const socketUser = new Map<string, string>()
const socketRooms = new Map<string, Set<string>>()

/** sessionId → 等 agent_start 的回调（死窗补投用，见 deliverMessage） */
const startWaiters = new Map<string, Set<() => void>>()
/** sessionId → 等「被判休眠」的回调 */
const dormantWaiters = new Map<string, Set<() => void>>()

const MAX_UPLOAD = Number(process.env.MAX_UPLOAD_MB ?? 100) * 1024 * 1024
/** 上传磁盘配额：每用户沙箱 uploads/ 目录总量硬上限（Stage 5，服务端强制） */
const UPLOAD_QUOTA = Number(process.env.UPLOAD_QUOTA_MB ?? 1024) * 1024 * 1024

// ── 沙箱日志回传（CAS-281 Stage 5） ─────────────────────────────────────
// 控制面侧会话日志环形缓冲：runtime 每秒推 log_batch，断线重连后对账用
// logs_snapshot 全量替换。不持久化 —— 排障「最近窗口」。LOG_SHIPPING=0 时
// 控制面不回填也不广播（runtime 侧同时停止推送，双向静音）。
const LOG_SHIPPING = process.env.LOG_SHIPPING !== '0'
const SESSION_LOG_CAP = 1_000
const sessionLogs = new Map<string, LogLine[]>()

function pushSessionLogs(sessionId: string, lines: LogLine[], replace = false): void {
  if (!LOG_SHIPPING || !lines.length) return
  const buf = replace ? [] : sessionLogs.get(sessionId) ?? []
  buf.push(...lines)
  if (buf.length > SESSION_LOG_CAP) buf.splice(0, buf.length - SESSION_LOG_CAP)
  sessionLogs.set(sessionId, buf)
  io.to(sessionId).emit('logs_update', { sessionId, lines, reset: replace })
}

/** bridge 接好日志通道：批量追加 + 快照替换；bridge open 时主动要一份全量对账 */
function attachLogBridgeHandlers(sessionId: string, bridge: RuntimeBridge): void {
  if (!LOG_SHIPPING) return
  bridge.on('log_batch', (lines: LogLine[]) => pushSessionLogs(sessionId, lines))
  bridge.on('logs_snapshot', (lines: LogLine[]) => pushSessionLogs(sessionId, lines, true))
  bridge.on('open', () => bridge.logsGet())
}

// ── Stage 6：生效 Prompt 组装结果（查看器数据源） ──────────────────────────
/** 每个会话最近一次 runtime 上报的组装摘要（pi 每次 spawn/revive 都会推） */
const lastPromptAssembly = new Map<string, BridgePromptAssemblyReport>()
/** prompt_assembly_get 的挂起请求（bridge 断线即拒绝，防止悬空） */
const pendingPromptGets = new Map<string, (snap: BridgePromptSnapshot) => void>()

function attachPromptBridgeHandlers(sessionId: string, bridge: RuntimeBridge): void {
  insights?.bind(sessionId,bridge)
  bridge.on('prompt_assembly', (report: BridgePromptAssemblyReport) => {
    lastPromptAssembly.set(sessionId, report)
  })
  bridge.on('prompt_snapshot', (snap: BridgePromptSnapshot) => {
    const resolve = pendingPromptGets.get(sessionId)
    if (resolve) {
      pendingPromptGets.delete(sessionId)
      resolve(snap)
    }
  })
  bridge.on('open', () => {
    lastPromptAssembly.delete(sessionId)
    const reject = pendingPromptGets.get(sessionId)
    if (reject) {
      pendingPromptGets.delete(sessionId)
      reject({ ok: false, error: 'runtime 重连中' })
    }
  })
}

// ── Stage 6：L0 宪法同步进沙箱（幂等，内容哈希不变不写；改宪法不用重发镜像） ──
const PROMPTS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'prompts')
let constitutionBundle: { md: string; meta: string } | null = null

function loadConstitutionBundle(): { md: string; meta: string } | null {
  if (constitutionBundle) return constitutionBundle
  try {
    const md = readFileSync(join(PROMPTS_DIR, 'constitution.md'), 'utf8')
    let meta = ''
    try {
      meta = readFileSync(join(PROMPTS_DIR, 'constitution.meta.json'), 'utf8')
    } catch { /* 元数据缺失时正文里的版本号兜底 */ }
    constitutionBundle = { md, meta }
    return constitutionBundle
  } catch (e) {
    console.warn('[stage6] 读取仓库 prompts/constitution.md 失败:', e instanceof Error ? e.message : e)
    return null
  }
}

async function syncConstitutionToHandle(handle: RuntimeHandle): Promise<void> {
  if (!PROMPT_PIPELINE_ENABLED) return
  const bundle = loadConstitutionBundle()
  if (!bundle) return
  try {
    const existingMd = await handle.readTextFile(SANDBOX_CONSTITUTION_PATH)
    const existingMeta = await handle.readTextFile(SANDBOX_CONSTITUTION_META_PATH)
    if (existingMd !== bundle.md || existingMeta !== bundle.meta) {
      await handle.writeFile(SANDBOX_CONSTITUTION_PATH, Buffer.from(bundle.md, 'utf8'))
      if (bundle.meta) await handle.writeFile(SANDBOX_CONSTITUTION_META_PATH, Buffer.from(bundle.meta, 'utf8'))
      console.log(`[stage6] 宪法已同步到沙箱 ${handle.sandboxId}（${bundle.md.length}B）`)
    }
  } catch (e) {
    // 同步失败不阻断会话：runtime 会落到镜像内置兜底副本
    console.warn(`[stage6] 宪法同步到沙箱 ${handle.sandboxId} 失败:`, e instanceof Error ? e.message : e)
  }
}

function screenScopeOf(userKey: string): string {
  return 'u-' + createHash('sha256').update(userKey).digest('hex').slice(0, 16)
}

function activeSocketsForUser(userKey: string): Set<string> {
  const set = new Set<string>()
  for (const [sid, uk] of socketUser) {
    if (uk === userKey && (socketRooms.get(sid)?.size ?? 0) > 0) set.add(sid)
  }
  return set
}

function joinedSessionsForUser(userKey: string): Set<string> {
  const out = new Set<string>()
  for (const [sid, uk] of socketUser) {
    if (uk !== userKey) continue
    for (const room of socketRooms.get(sid) ?? []) out.add(room)
  }
  return out
}

/** 凭据保险箱开关（CAS-281 Stage 5）。设 VAULT_ENABLED=0 关闭（数据表无损保留）。 */
const VAULT_ENABLED = !['0', 'false', 'off', 'no'].includes((process.env.VAULT_ENABLED ?? '1').toLowerCase())
const VAULT_INJECT_TTL_MS = parseVaultInjectTtlMs(process.env.VAULT_INJECT_TTL_MS)
const vaultLifecycle = new VaultLifecycle(VAULT_INJECT_TTL_MS)
const SECRET_NAME_RE = /^[a-zA-Z0-9._-]{1,64}$/
const SECRET_MAX_BYTES = 16 * 1024

/** 校验并返回规范化保险箱条目名；不合法（含 `.`/`..`）返回 null */
function sanitizeSecretName(raw: unknown): string | null {
  const name = String(raw ?? '').trim()
  if (!SECRET_NAME_RE.test(name) || name === '.' || name === '..') return null
  return name
}

/**
 * 凭据注入（agent 经 tool_rpc 触发）：解密 → 写入沙箱临时目录（容器内 `/tmp/cassia-vault/<name>`，
 * 700/600 权限、不落持久卷），并按 TTL（默认 15 分钟）及沙箱休眠/删除自动清理。
 * 明文只活在这一个函数调用里 —— 不进返回值、不进事件流、不进日志。
 */
async function injectSecretToSandbox(
  userId: string | undefined,
  sessionId: string,
  name: string,
): Promise<Record<string, unknown>> {
  const rec = await store.getSecret(userId ?? null, name)
  if (!rec) return { ok: false, error: `保险箱里没有名为 ${name} 的凭据` }
  const plain = decryptSecret(rec.ciphertext)
  try {
    const { handle } = await ensureRuntime(sessionId)
    const scope = SHARED_SANDBOX ? userSandboxKey(userId) : sessionId
    const fallbackAbs = process.env.AGENT_RUNTIME_URL
      ? `${process.env.WORKSPACE ?? ''}/${SHARED_SANDBOX ? `shared/${userSandboxKey(userId)}` : sessionId}/.cassia-vault/${name}`
      : SHARED_SANDBOX
        ? `/home/user/.cassia-vault/${name}`
        : `/home/user/workspace/${sessionId}/.cassia-vault/${name}`
    const { path, ttlSeconds } = await vaultLifecycle.inject(scope, handle, name, plain, fallbackAbs)
    const ttlHint = ttlSeconds > 0 ? `；该临时文件将在 ${ttlSeconds}s 后或沙箱休眠时自动清理` : ''
    return {
      ok: true,
      path,
      ttlSeconds,
      hint: `用 bash 读取该文件获取凭据值；不要把值写进回复或代码里${ttlHint}`,
    }
  } finally {
    // 尽力缩小明文在内存的存活窗口（Node 无法强制清零，语义上到此为止）
    void plain
  }
}

const http = createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', process.env.CORS_ORIGIN ?? '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'content-type, authorization')
  if (req.method === 'OPTIONS') {
    res.writeHead(204).end()
    return
  }
  const url = new URL(req.url ?? '/', 'http://localhost')
  if (url.pathname === '/healthz') {
    void store.listSessions().then((list) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        ok: true,
        sessions: list.length,
        release: process.env.CASSIA_RELEASE,
        evolution: !!evolutionDir,
        sharedSandbox: SHARED_SANDBOX,
        mainSideChat: MAIN_SIDE_CHAT,
        steerControlPlane: STEER_CONTROL_PLANE,
        approvalGate: APPROVAL_GATE,
        memoryFiles: MEMORY_FILES_ENABLED,
        spaces: SPACES_ENABLED,
        scheduler: SCHEDULER_ENABLED,
        promptPipeline: PROMPT_PIPELINE_ENABLED,
        sandboxProvider: PROVIDER,
        sandboxUpgrade: SANDBOX_UPGRADE_ENABLED,
        currentImageTag: CURRENT_IMAGE_TAG,
        activeUserSandboxes: SHARED_SANDBOX ? userSandboxes.size : undefined,
      }))
    })
    return
  }
  if (commercial.handleHttp(req, res, url)) return
  if (stage4.handleHttp(req, res, url)) return
  if (url.pathname === '/deploy' && req.method === 'POST') {
    return void handleDeploy(req, res, url)
  }
  if (url.pathname === '/switch-template' && req.method === 'POST') {
    return void handleSwitchTemplate(req, res, url)
  }
  const files = url.pathname.match(/^\/sessions\/([^/]+)\/files$/)
  if (files && req.method === 'POST') return void uploadFile(files[1], url, req, res)
  if (files && req.method === 'GET') return void listSessionFiles(files[1], req, res)
  const file = url.pathname.match(/^\/sessions\/([^/]+)\/file$/)
  if (file && req.method === 'POST' && url.searchParams.has('publish')) {
    void publishHtml(file[1], url, req, res).catch(() => json(res, 502, {}))
    return
  }
  if (file && req.method === 'GET') return void downloadFile(file[1], url, req, res)
  res.writeHead(404).end()
})

const json = (res: ServerResponse, code: number, body: unknown): void => {
  res.writeHead(code, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

/** 会话（或其所属用户的共享沙箱）有没有过沙箱 —— 没有的话列表/下载不触发 provision */
async function everHadSandbox(sessionId: string): Promise<boolean> {
  if (SHARED_SANDBOX) {
    const owner = await store.sessionOwner(sessionId)
    if (owner === undefined) return false
    const key = userSandboxKey(owner)
    if (userSandboxes.has(key)) return true
    return !!(await store.getUserSandbox(owner))?.sandboxId
  }
  return legacyLive.has(sessionId) || !!(await store.getSession(sessionId))?.sandboxId
}

function sanitizeName(raw: string): string | null {
  const base = raw.split(/[\\/]/).pop()?.replace(/^\.+/, '').trim()
  return base && base.length <= 255 ? base : null
}

function safeRel(raw: string): string | null {
  const parts = raw.split('/').filter(Boolean)
  if (!parts.length || parts.some((p) => p === '.' || p === '..')) return null
  return parts.join('/')
}

async function handleSwitchTemplate(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const BUILTIN_HASH = 'fdc3db78b4c5a24ff70c6c9e4af0803a2db79ef7e54026acbda9b14d06a87580'
  const token = process.env.DEPLOY_TOKEN
  const tokenHash = process.env.DEPLOY_TOKEN_HASH ?? BUILTIN_HASH
  const provided = url.searchParams.get('token') ?? req.headers.authorization?.replace(/^Bearer /, '')
  let ok = false
  if (provided && token && provided === token) ok = true
  if (!ok && provided && tokenHash) {
    const { createHash: sha } = await import('node:crypto')
    ok = sha('sha256').update(provided).digest('hex') === tokenHash
  }
  const template = url.searchParams.get('template')
  if (!ok || !template || !/^[a-z0-9-]+$/.test(template)) {
    res.writeHead(404).end()
    return
  }
  res.writeHead(202, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ok: true, message: `switching to ${template}` }))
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

async function handleDeploy(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const BUILTIN_HASH = 'fdc3db78b4c5a24ff70c6c9e4af0803a2db79ef7e54026acbda9b14d06a87580'
  const token = process.env.DEPLOY_TOKEN
  const tokenHash = process.env.DEPLOY_TOKEN_HASH ?? BUILTIN_HASH
  const provided = url.searchParams.get('token') ?? req.headers.authorization?.replace(/^Bearer /, '')
  let ok = false
  if (provided && token && provided === token) ok = true
  if (!ok && provided && tokenHash) {
    const { createHash: sha } = await import('node:crypto')
    ok = sha('sha256').update(provided).digest('hex') === tokenHash
  }
  if (!ok) {
    res.writeHead(404).end()
    return
  }
  res.writeHead(202, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ok: true, message: 'deploy triggered' }))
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

  let rt: ActiveRuntime
  try {
    rt = await ensureRuntime(sessionId)
  } catch (e) {
    return json(res, 502, { error: `计算环境不可用：${e instanceof Error ? e.message : e}` })
  }

  // ── Stage 5 硬限制 1：单文件大小（Content-Length 预检，流式上传仍走下面的计数器）
  const declared = Number(req.headers['content-length'] ?? 0)
  if (declared > MAX_UPLOAD) {
    return json(res, 413, { error: `文件超过 ${MAX_UPLOAD / 1024 / 1024}MB 上限` })
  }

  // ── Stage 5 硬限制 2：磁盘配额（上传前预检已声明大小）
  try {
    const used = await rt.handle.uploadsSize()
    if (used + Math.max(declared, 0) > UPLOAD_QUOTA) {
      return json(res, 413, {
        error: `上传空间已用尽（配额 ${UPLOAD_QUOTA / 1024 / 1024}MB，已用 ${(used / 1024 / 1024).toFixed(1)}MB）`,
      })
    }
  } catch {
    // 配额预检失败不挡上传（写后还有一次强制结算）
  }

  let size = 0
  const counter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, ctrl) {
      size += chunk.byteLength
      if (size > MAX_UPLOAD) ctrl.error(new Error(`文件超过 ${MAX_UPLOAD / 1024 / 1024}MB 上限`))
      else ctrl.enqueue(chunk)
    },
  })
  try {
    await rt.handle.writeFile(
      `uploads/${name}`,
      Readable.toWeb(req).pipeThrough(counter) as ReadableStream<Uint8Array>,
    )
    touchSession(sessionId)
    // ── Stage 5 硬限制 2 结算：实际落盘字节超配额 → 删掉刚写的文件，不留超限残留
    const used = await rt.handle.uploadsSize().catch(() => 0)
    if (used > UPLOAD_QUOTA) {
      await rt.handle.deleteFile(`uploads/${name}`).catch(() => {})
      return json(res, 413, {
        error: `上传超出空间配额（${UPLOAD_QUOTA / 1024 / 1024}MB），已拒绝本次上传`,
      })
    }
  } catch (e) {
    req.destroy()
    // 超限/中断会留半截文件 —— 尽力清掉
    await rt.handle.deleteFile(`uploads/${name}`).catch(() => {})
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
    const rt = await ensureRuntime(sessionId)
    json(res, 200, { files: await rt.handle.listFiles() })
  } catch (e) {
    json(res, 502, { error: e instanceof Error ? e.message : String(e) })
  }
}

const MIME: Record<string, string> = {
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', mp4: 'video/mp4',
  zip: 'application/zip', gz: 'application/gzip', csv: 'text/csv',
  json: 'application/json', txt: 'text/plain', md: 'text/markdown', html: 'text/html',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

const publishSlots = new Map<string, number>()
async function publishHtml(sessionId: string, url: URL, req: IncomingMessage, res: ServerResponse) {
  const digest = url.searchParams.get('publish') || ''
  const rel = safeRel(url.searchParams.get('path') || '')
  if (!rel || !/\.html?$/i.test(rel) || !/^[a-f0-9]{64}$/.test(digest)) return json(res, 400, {})
  if (process.env.CASSIA_PUBLISH_DISABLED === '1' || !req.headers.host ||
      req.headers.origin !== 'https://' + req.headers.host || req.headers['content-type'] !== 'application/json')
    return json(res, 403, {})
  if ((await commercial.guardHttp(req, res, sessionId)) === undefined) return
  if (!(await store.getSession(sessionId)) || !(await everHadSandbox(sessionId))) return json(res, 404, {})
  const now = Date.now()
  for (const [id,until] of publishSlots) if (now >= until) publishSlots.delete(id)
  if (publishSlots.has(sessionId) || publishSlots.size >= 10) return json(res, 429, {})
  publishSlots.set(sessionId, now+30000)
  try {
    const rt = await ensureRuntime(sessionId)
    const stream = await rt.handle.readFile(rel)
    const chunks: Buffer[] = []
    let size = 0
    for await (const part of Readable.fromWeb(stream as Parameters<typeof Readable.fromWeb>[0])) {
      if ((size += part.length) > 10_000_000) return json(res, 413, {})
      chunks.push(part)
    }
    const body = Buffer.concat(chunks)
    if (createHash('sha256').update(body).digest('hex') !== digest) return json(res, 409, {})
    const r = await fetch('https://ship.page/deploy', {
      method: 'POST', body, headers: { 'content-type': 'text/html' },
      redirect: 'error', signal: AbortSignal.timeout(20000),
    })
    if (!r.ok) return json(res, r.status === 429 ? 429 : 502, {})
    const page = await r.json() as { url: string; expires_at: string }
    if (!/^https:\/\/[a-z0-9-]+\.ship\.place\/$/.test(page.url) || !Number.isFinite(Date.parse(page.expires_at)))
      return json(res, 502, {})
    // Do not send claim credentials to the chat or log the provider response.
    if (url.searchParams.get('chat') === '1') {
      const date = new Date(page.expires_at).toISOString().slice(0,10)
      emit(sessionId, { id:nid(), timestamp:Date.now(), type:'chat', sender:'assistant', messageType:'text',
        content:'已发布到 ship.page · [' + page.url + '](' + page.url + ') · ' + date + ' UTC 到期' })
    }
    json(res, 200, { url: page.url, expires: page.expires_at })
  } catch { json(res, 502, {}) }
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
    const rt = await ensureRuntime(sessionId)
    const stream = await rt.handle.readFile(rel)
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
  perMessageDeflate: { threshold: 1024 },
})

function isAgentRunning(sessionId: string): boolean {
  if (SHARED_SANDBOX) return sessionRuntimes.get(sessionId)?.agentRunning ?? false
  return legacyLive.get(sessionId)?.agentRunning ?? false
}

function getActiveBridge(sessionId: string): RuntimeBridge | null {
  if (SHARED_SANDBOX) {
    const sr = sessionRuntimes.get(sessionId)
    if (!sr || sr.sandbox.dormant) return null
    return sr.bridge
  }
  const l = legacyLive.get(sessionId)
  if (!l || l.dormant) return null
  return l.bridge
}

function getSandboxIdForSession(sessionId: string): string | undefined {
  if (SHARED_SANDBOX) return sessionRuntimes.get(sessionId)?.sandbox.handle.sandboxId
  return legacyLive.get(sessionId)?.handle.sandboxId
}

const commercial: Commercial = createCommercial({
  io,
  store,
  emit,
  isAgentRunning,
  abortBridge: (sessionId) => getActiveBridge(sessionId)?.abort(),
})

const learning =
  !commercial.enabled && STEER_CONTROL_PLANE ? openLearning(evolutionDir, insights, store) : undefined
if (learning && insights) insights.onSample = () => learning.notify()
// Pass the most recent local result to the next Pi turn without replaying user instructions.
const lastSummary = new Map<string, string>()

const stage4 = new Stage4Manager({
  insights,
  store,
  commercial,
  spacesEnabled: SPACES_ENABLED,
  schedulerEnabled: SCHEDULER_ENABLED,
  model: MODEL,
  sharedSandbox: SHARED_SANDBOX,
  approvalGate: APPROVAL_GATE,
  memoryFiles: MEMORY_FILES_ENABLED,
  approvalTimeoutMs: APPROVAL_TIMEOUT_MS,
  runtimeAuthToken: RUNTIME_AUTH_TOKEN,
  async ensureSandboxHandle(ownerUserId, reason) {
    const main = await store.ensureMainSession(ownerUserId ?? undefined)
    if (SHARED_SANDBOX) {
      const { userLive } = await ensureUserSandbox(userSandboxKey(ownerUserId), ownerUserId, main.id)
      userLive.lastActive = Date.now()
      userLive.handle.touch()
      return userLive.handle
    }
    const rt = await ensureRuntime(main.id)
    rt.handle.touch()
    console.log(`[stage4] non-shared sandbox handle for ${reason} -> main=${main.id}`)
    return rt.handle
  },
  async trackBackgroundRun(ownerUserId, workerId, fn) {
    const u = SHARED_SANDBOX ? userSandboxes.get(userSandboxKey(ownerUserId)) : undefined
    if (u) {
      u.backgroundWorkers.add(workerId)
      u.lastActive = Date.now()
      if (!u.dormant) u.handle.touch()
    }
    try {
      return await fn()
    } finally {
      if (u) {
        u.backgroundWorkers.delete(workerId)
        u.lastActive = Date.now()
      }
    }
  },
  postReportToMain,
  emitToUser(ownerUserId, eventName, payload) {
    if (ownerUserId) io.to(`user:${ownerUserId}`).emit(eventName, payload)
    else if (!commercial.enabled) io.emit(eventName, payload)
  },
})
stage4.startScheduler()

if (isAgs() || LOCAL_DESKTOP) {
  serveAgsScreens(http, (scopeId) => {
    if (SHARED_SANDBOX) {
      for (const u of userSandboxes.values()) {
        if (u.screenScopeId === scopeId) return u.screen
      }
      return undefined
    }
    return legacyLive.get(scopeId)?.screen
  })
}

io.use((socket, next) => commercial.authMiddleware(socket, next))

const replySamples = new ReplySamples()
const turnObserver = evolutionDir ? new TurnObserver(
  (sessionId, text) => io.to(sessionId).emit('event', { sessionId, event: systemEvent(text) }),
  (name, ms) => console.log('[evolution] ' + name + '=' + ms),
) : undefined
if (turnObserver) setInterval(() => turnObserver.tick(), 1000).unref()

const publicHtml = new PublicHtmlJobs()
const shipEnabled = process.env.CASSIA_PUBLISH_DISABLED !== '1'
function emit(sessionId: string, event: AgentEvent): void {
  if (shipEnabled) publicHtml.observe(sessionId, event)
  if (event.type === 'chat') replySamples.observe(event, MODEL)
  const latency = turnObserver?.observe(sessionId, event)
  if (latency !== undefined) console.log('[evolution] first_text_ms=' + latency)
  insights?.observe(sessionId,event)
  store.append(sessionId, event)
  io.to(sessionId).emit('event', { sessionId, event })
}

/** 广播会话元数据变更（自动标题、归档/恢复、主聊收到旁聊摘要等） */
function emitSessionUpdated(userId: string | undefined, session: SessionSummary): void {
  if (userId) io.to(`user:${userId}`).emit('session_updated', { session })
  else io.emit('session_updated', { session })
}

function emitJobSnapshot(sessionId: string, job: JobSnapshot | null): void {
  if (!STEER_CONTROL_PLANE || !job) return
  if (job.endedAt) {
    const publishFile = publicHtml.finish(sessionId, job.jobId, job.status === 'completed')
    if (publishFile) emit(sessionId, {
      type:'chat', id:nid(), timestamp:Date.now(), sender:'assistant', messageType:'text', publishFile,
      content:'ship.page · 待确认公开发布',
    })
  }
  if (evolutionDir && job.endedAt) {
    console.log('[evolution] outcome=' + job.status + ' steers=' + job.steerCount)
  }
  io.to(sessionId).emit('event', {
    sessionId,
    event: {
      id: nid(),
      type: 'jobUpdate',
      timestamp: Date.now(),
      noPersistent: true,
      job,
    },
  })
}

function emitApprovalAuditUpdated(userId: string | undefined, record: ApprovalAuditRecord): void {
  if (userId) io.to(`user:${userId}`).emit('approval_audit_updated', { record })
  else io.emit('approval_audit_updated', { record })
}

function emitMemoryUpdated(userId: string | undefined, file?: MemoryFileName): void {
  if (userId) io.to(`user:${userId}`).emit('memory_updated', { file })
  else io.emit('memory_updated', { file })
}

/** Stage 6：L1 文件每次写入记一个版本（失败不阻断主流程，版本历史是增强不是门槛） */
async function recordMemoryVersion(
  userId: string | undefined,
  name: MemoryFileName,
  content: string,
  source: 'user' | 'agent' | 'rollback',
): Promise<void> {
  if (!MEMORY_FILES_ENABLED) return
  try {
    await store.createMemoryFileVersion({ id: nid(), userId: userId ?? null, name, content, source })
  } catch (e) {
    console.warn(`[stage6] 记录 ${name} 版本（${source}）失败:`, e instanceof Error ? e.message : e)
  }
}

function approvalUpdateEventFromRecord(rec: ApprovalAuditRecord): ApprovalUpdateEvent {
  return {
    id: nid(),
    type: 'approvalUpdate',
    timestamp: Date.now(),
    approvalId: rec.id,
    jobId: rec.jobId,
    toolCallId: rec.toolCallId,
    spec: {
      category: rec.category,
      riskLevel: rec.riskLevel,
      toolName: rec.toolName,
      action: rec.action,
      title: rec.title,
      target: rec.target,
      paramsSummary: rec.paramsSummary,
      matchedRule: rec.action,
      specHash: rec.specHash,
    },
    status: rec.status,
    expiresAt: rec.expiresAt,
    decidedBy: rec.decidedBy,
    decisionReason: rec.decisionReason,
    decidedAt: rec.decidedAt,
    outcome: rec.outcome,
    outcomeSummary: rec.outcomeSummary,
    executedAt: rec.executedAt,
  }
}

function clearApprovalTimer(approvalId: string, sessionId?: string): void {
  const timer = pendingApprovalTimers.get(approvalId)
  if (timer) {
    clearTimeout(timer)
    pendingApprovalTimers.delete(approvalId)
  }
  if (sessionId) {
    const set = pendingApprovalsBySession.get(sessionId)
    set?.delete(approvalId)
    if (set && set.size === 0) pendingApprovalsBySession.delete(sessionId)
  } else {
    for (const [sid, set] of pendingApprovalsBySession) {
      if (set.delete(approvalId) && set.size === 0) pendingApprovalsBySession.delete(sid)
    }
  }
}

async function handleApprovalTimeout(
  sessionId: string,
  userId: string | undefined,
  approvalId: string,
  specHash: string,
): Promise<void> {
  clearApprovalTimer(approvalId, sessionId)
  const res = await store.resolveApprovalAudit(approvalId, {
    expectedSessionId: sessionId,
    status: 'timed_out',
    decidedBy: 'system:timeout',
    reason: '审批超时默认拒绝',
  })
  if (!res.ok || !res.record) return
  emit(sessionId, approvalUpdateEventFromRecord(res.record))
  emitApprovalAuditUpdated(userId, res.record)
  emitJobSnapshot(sessionId, jobRegistry.clearApprovalWait(sessionId, approvalId, '审批超时已拒绝'))
  getActiveBridge(sessionId)?.approvalDecision({
    approvalId,
    decision: 'deny',
    specHash,
    reason: 'timeout',
  })
}

async function cancelSessionPendingApprovals(
  sessionId: string,
  userId: string | undefined,
  reason: 'aborted' | 'session_deleted' | 'dormant',
): Promise<void> {
  const ids = [...(pendingApprovalsBySession.get(sessionId) ?? [])]
  if (!ids.length) return
  const reasonText =
    reason === 'aborted'
      ? '任务已被用户停止'
      : reason === 'session_deleted'
        ? '会话已删除'
        : '沙箱已休眠'
  for (const approvalId of ids) {
    clearApprovalTimer(approvalId, sessionId)
    const res = await store.resolveApprovalAudit(approvalId, {
      expectedSessionId: sessionId,
      status: 'aborted',
      decidedBy: `system:${reason}`,
      reason: reasonText,
    })
    if (res.ok && res.record) {
      emit(sessionId, approvalUpdateEventFromRecord(res.record))
      emitApprovalAuditUpdated(userId, res.record)
      getActiveBridge(sessionId)?.approvalDecision({
        approvalId,
        decision: 'deny',
        specHash: res.record.specHash,
        reason: 'aborted',
      })
    }
  }
}

function attachStage3BridgeHandlers(
  sessionId: string,
  bridge: RuntimeBridge,
  ownerUserId: string | undefined,
): void {
  bridge.on('steer_ack', (ack: BridgeSteerAck) => {
    const fn = pendingSteerAcks.get(ack.steerId)
    if (fn) {
      pendingSteerAcks.delete(ack.steerId)
      fn(ack)
    }
  })

  bridge.on('approval_request', (req: BridgeApprovalRequest) => {
    void (async () => {
      const now = Date.now()
      const timeoutMs = Math.max(3_000, Math.min(req.timeoutMs || APPROVAL_TIMEOUT_MS, APPROVAL_TIMEOUT_MS))
      const expiresAt = now + timeoutMs
      const activeJob = jobRegistry.getActive(sessionId)
      const record: ApprovalAuditRecord = {
        id: req.approvalId,
        userId: ownerUserId,
        sessionId,
        jobId: activeJob?.jobId,
        toolCallId: req.toolCallId,
        category: req.spec.category,
        riskLevel: req.spec.riskLevel,
        toolName: req.spec.toolName,
        action: req.spec.action,
        title: req.spec.title,
        target: req.spec.target,
        paramsSummary: req.spec.paramsSummary,
        specHash: req.spec.specHash,
        status: 'pending',
        createdAt: now,
        expiresAt,
      }
      await store.createApprovalAudit(record)
      let set = pendingApprovalsBySession.get(sessionId)
      if (!set) {
        set = new Set()
        pendingApprovalsBySession.set(sessionId, set)
      }
      set.add(req.approvalId)

      const timer = setTimeout(() => {
        void handleApprovalTimeout(sessionId, ownerUserId, req.approvalId, req.spec.specHash)
      }, timeoutMs)
      timer.unref()
      pendingApprovalTimers.set(req.approvalId, timer)

      const ev: ApprovalUpdateEvent = {
        ...approvalUpdateEventFromRecord(record),
        spec: req.spec,
      }
      emit(sessionId, ev)
      emitApprovalAuditUpdated(ownerUserId, record)
      emitJobSnapshot(sessionId, jobRegistry.markAwaitingApproval(sessionId, req.approvalId, req.spec.title))
    })().catch((e) => console.error(`[${sessionId}] 处理 approval_request 失败:`, e))
  })

  bridge.on('approval_circuit_broken', (cb: BridgeCircuitBroken) => {
    void (async () => {
      const now = Date.now()
      const activeJob = jobRegistry.getActive(sessionId)
      const record: ApprovalAuditRecord = {
        id: cb.approvalId,
        userId: ownerUserId,
        sessionId,
        jobId: activeJob?.jobId,
        toolCallId: cb.toolCallId,
        category: cb.spec.category,
        riskLevel: 'critical',
        toolName: cb.spec.toolName,
        action: cb.spec.action,
        title: cb.spec.title,
        target: cb.spec.target,
        paramsSummary: cb.spec.paramsSummary,
        specHash: cb.spec.specHash,
        status: 'circuit_broken',
        decidedBy: 'system:circuit_breaker',
        decisionReason: cb.reason,
        outcome: 'blocked',
        outcomeSummary: cb.reason,
        createdAt: now,
        expiresAt: now,
        decidedAt: now,
        executedAt: now,
      }
      await store.createApprovalAudit(record)
      emit(sessionId, { ...approvalUpdateEventFromRecord(record), spec: cb.spec })
      emitApprovalAuditUpdated(ownerUserId, record)
    })().catch((e) => console.error(`[${sessionId}] 记录 circuit_breaker 审计失败:`, e))
  })

  bridge.on('approval_result', (res: BridgeApprovalResult) => {
    void (async () => {
      const updated = await store.recordApprovalOutcome(res.approvalId, res.outcome, res.summary, Date.now())
      if (!updated) return
      emit(sessionId, approvalUpdateEventFromRecord(updated))
      emitApprovalAuditUpdated(ownerUserId, updated)
    })().catch((e) => console.error(`[${sessionId}] 更新 approval_result 失败:`, e))
  })

  bridge.on('memory_file_changed', (file: MemoryFileName) => {
    if (!MEMORY_FILES_ENABLED) return
    emitMemoryUpdated(ownerUserId, file)
    // agent 经工具写回 L1 文件同样入版本历史（写后内容以沙箱为准）
    void (async () => {
      try {
        const handle = await ensureMemoryHandle(ownerUserId, sessionId)
        const content = await handle.readTextFile(file)
        if (content === null) return
        await recordMemoryVersion(ownerUserId, file, content, 'agent')
      } catch (e) {
        console.warn(`[stage6] 记录 ${file} agent 版本失败:`, e instanceof Error ? e.message : e)
      }
    })()
  })

  bridge.on('tool_rpc_request', (req: BridgeToolRpcRequest) => {
    if (publicHtml.blocks(sessionId, jobRegistry.getActive(sessionId)?.jobId, req.tool)) {
      bridge.toolRpcResponse(req.callId, { ok:false, error:'本轮目标是公网 HTML，禁止写入空间。' + shipHint })
      return
    }
    if (req.tool === 'cassia_insights') {
      const owner = userSandboxKey(ownerUserId)
      const args = req.args ?? {}
      if (args.op === 'review' && evolutionDir && !commercial.enabled && !ownerUserId && insights?.enabled(owner)) {
        void runtimeReview(evolutionDir).then(review => {
          bridge.toolRpcResponse(req.callId, review ? { ok: true, review } : { ok: false })
        }).catch(() => {})
        return
      }
      bridge.toolRpcResponse(req.callId, insights?.query(owner,sessionId,args) ?? {ok:false})
      return
    }
    // Stage 5 凭据注入：不经过 stage4，直接走保险箱通道（解密→写沙箱文件，明文不出控制面）
    if (VAULT_ENABLED && req.tool === 'vault_inject') {
      const name = sanitizeSecretName(req.args?.name)
      void (name
        ? injectSecretToSandbox(ownerUserId, sessionId, name)
        : Promise.resolve({ ok: false, error: '凭据名不合法（仅限字母数字._-，≤64 字符）' })
      )
        .then((result) => bridge.toolRpcResponse(req.callId, result))
        .catch((err) =>
          bridge.toolRpcResponse(req.callId, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          }),
        )
      return
    }
    void stage4
      .handleToolRpc(ownerUserId ?? null, sessionId, req)
      .then((result) => bridge.toolRpcResponse(req.callId, result))
      .catch((err) =>
        bridge.toolRpcResponse(req.callId, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        }),
      )
  })
}

function flushPreStartSteers(sessionId: string): void {
  const queued = queuedPreStartSteers.get(sessionId)
  if (!queued?.length) return
  queuedPreStartSteers.delete(sessionId)
  const bridge = getActiveBridge(sessionId)
  if (!bridge) return
  for (const item of queued) {
    const steerId = nid()
    if (bridge.steer(item.text, steerId)) {
      emitJobSnapshot(sessionId, jobRegistry.markSteerInjected(sessionId))
    }
  }
}

function handleBridgeAgentEventLifecycle(sessionId: string, e: AgentEvent): void {
  if (e.type === 'statusUpdate') {
    if (e.agentStatus === 'running') {
      flushPreStartSteers(sessionId)
    } else {
      const fb = abortFallbackTimers.get(sessionId)
      if (fb) {
        clearTimeout(fb)
        abortFallbackTimers.delete(sessionId)
      }
    }
  }
  if (STEER_CONTROL_PLANE) {
    emitJobSnapshot(sessionId, jobRegistry.onAgentEvent(sessionId, e))
  }
}

async function ensureMemoryHandle(userId: string | undefined, sessionId?: string): Promise<RuntimeHandle> {
  if (SHARED_SANDBOX) {
    const main = MAIN_SIDE_CHAT ? await store.ensureMainSession(userId) : undefined
    const triggerId = sessionId ?? main?.id ?? 'memory-init'
    const { userLive } = await ensureUserSandbox(userSandboxKey(userId), userId ?? null, triggerId)
    return userLive.handle
  }
  if (!sessionId) throw new Error('非共享沙箱模式下请先打开一个会话')
  const { handle } = await ensureRuntime(sessionId)
  return handle
}

async function seedMemoryInHandleIfNeeded(handle: RuntimeHandle): Promise<void> {
  // v1 标记存在的存量 home：不复活用户删过的文件，只补种 Stage 6 新增的两份（一次）
  const plan = memoryFilesToSeed(
    await handle.fileExists(MEMORY_SEED_MARKER),
    await handle.fileExists(MEMORY_SEED_MARKER_V2),
    !PROMPT_PIPELINE_ENABLED,
  )
  if (!plan.files.length) return
  for (const name of plan.files) {
    if (await handle.fileExists(name)) continue
    await handle.writeFile(name, Buffer.from(MEMORY_TEMPLATES[name], 'utf8'))
  }
  const stamp = Buffer.from(`seeded_at=${new Date().toISOString()}\n`, 'utf8')
  if (plan.writeV1) await handle.writeFile(MEMORY_SEED_MARKER, stamp)
  if (plan.writeV2) await handle.writeFile(MEMORY_SEED_MARKER_V2, stamp)
}

async function readAllMemoryFiles(handle: RuntimeHandle): Promise<MemoryFileEntry[]> {
  await seedMemoryInHandleIfNeeded(handle)
  const entries = await Promise.all(
    MEMORY_FILES.map(async (name): Promise<MemoryFileEntry> => {
      const text = await handle.readTextFile(name)
      const exists = text !== null
      const content = text ?? ''
      return {
        name,
        exists,
        content,
        size: Buffer.byteLength(content, 'utf8'),
        template: MEMORY_TEMPLATES[name],
      }
    }),
  )
  return entries
}

/**
 * 主聊天统一投递入口（CAS-278）：
 *   - Stage 2：旁聊结论「发回主聊天」走这里
 *   - Stage 4：主动任务与定时任务的汇报默认回 main，也直接复用此入口
 */
async function postReportToMain(
  userId: string | undefined,
  report: { origin: ChatOrigin; content: string },
): Promise<{ main: SessionSummary; event: ChatEvent }> {
  const main = await store.ensureMainSession(userId)
  const event: ChatEvent = {
    id: nid(),
    type: 'chat',
    timestamp: Date.now(),
    sender: 'assistant',
    messageType: 'text',
    content: report.content,
    origin: report.origin,
  }
  emit(main.id, event)
  const refreshed = (await store.getSession(main.id)) ?? main
  emitSessionUpdated(userId, refreshed)
  return { main: refreshed, event }
}

/** 旁聊首条消息后异步精炼短标题（小模型或规则截断，失败静默降级、绝不阻塞主流程） */
async function triggerAsyncSideTitle(
  sessionId: string,
  userId: string | undefined,
  firstUserText: string,
  initialFallbackTitle: string,
): Promise<void> {
  if (!AUTO_TITLE || !MAIN_SIDE_CHAT) return
  try {
    const generated = await generateSideTitle(firstUserText)
    if (!generated || generated === initialFallbackTitle) return
    const latest = await store.getSession(sessionId)
    // 若用户已经手动改过名或会话已删，绝不覆盖
    if (!latest || latest.kind !== 'side' || latest.title !== initialFallbackTitle) return
    await store.renameSession(sessionId, generated)
    const updated = await store.getSession(sessionId)
    if (updated) emitSessionUpdated(userId, updated)
  } catch (e) {
    console.warn(`[${sessionId}] 异步标题生成失败（保留回退标题）:`, e instanceof Error ? e.message : e)
  }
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

interface ActiveRuntime {
  handle: RuntimeHandle
  bridge: RuntimeBridge | null
}

// ── 共享沙箱路径（SHARED_SANDBOX=1） ──────────────────────────────────────

function openSharedBridge(sessionId: string, u: UserSandboxLive, sessionKind?: SessionKind): RuntimeBridge {
  const bridge = new RuntimeBridge(u.handle.wsUrl, sessionId, {
    model: MODEL,
    token: RUNTIME_AUTH_TOKEN,
    headers: u.handle.headers,
    sharedSandbox: true,
    userId: u.userKey,
    sessionKind,
    approvalGate: APPROVAL_GATE,
    memoryFiles: MEMORY_FILES_ENABLED,
    steerControlPlane: STEER_CONTROL_PLANE,
    approvalTimeoutMs: APPROVAL_TIMEOUT_MS,
    spacesEnabled: SPACES_ENABLED,
    schedulerEnabled: SCHEDULER_ENABLED,
    browserGuard: BROWSER_GUARD,
    vaultEnabled: VAULT_ENABLED,
    insights: !!insights,
    promptPipeline: PROMPT_PIPELINE_ENABLED,
  })
  attachStage3BridgeHandlers(sessionId, bridge, u.userId)
  attachLogBridgeHandlers(sessionId, bridge)
  attachPromptBridgeHandlers(sessionId, bridge)
  bridge.on('event', (e: AgentEvent) => {
    touchSession(sessionId)
    if (e.type === 'statusUpdate') {
      const sr = sessionRuntimes.get(sessionId)
      if (sr) {
        sr.agentRunning = e.agentStatus === 'running'
        if (sr.agentRunning) u.runningSessions.add(sessionId)
        else u.runningSessions.delete(sessionId)
      }
      if (e.agentStatus === 'running') {
        startWaiters.get(sessionId)?.forEach((fn) => fn())
        startWaiters.delete(sessionId)
      }
    }
    if (e.type === 'usageReport') commercial.onUsageReport(sessionId, e, u.handle.sandboxId)
    emit(sessionId, e)
    handleBridgeAgentEventLifecycle(sessionId, e)
  })
  bridge.on('warn', (m: string) => console.warn(`[${sessionId}] ${m}`))
  bridge.on('console', (data: string) => {
    touchSession(sessionId)
    io.to(sessionId).emit('console_data', { sessionId, data })
  })
  bridge.on('console_exit', (code: number) => {
    const sr = sessionRuntimes.get(sessionId)
    if (sr) sr.consoleActive = false
    u.consoleSessions.delete(sessionId)
    io.to(sessionId).emit('console_exited', { sessionId, code })
  })
  bridge.on('unreachable', () => {
    const sr = sessionRuntimes.get(sessionId)
    if (!sr || sr.bridge !== bridge || u.dormant) return
    // 其他会话还在活跃跑任务时，先探活共享沙箱本身：若沙箱仍健康，只断开本条故障 bridge，
    // 不误伤同机其他会话；确认沙箱整体不可达再走整机休眠。
    const otherRunning = [...u.runningSessions].some((sid) => sid !== sessionId)
    if (otherRunning) {
      void isRuntimeHealthy(u.handle).then((healthy) => {
        if (healthy) {
          console.warn(`[${sessionId}] 单会话 bridge 不可达，但共享沙箱仍健康，仅断开本会话 bridge`)
          if (sr.bridge === bridge) {
            sr.bridge = null
            sr.agentRunning = false
            u.runningSessions.delete(sessionId)
          }
          bridge.close()
          return
        }
        if (!u.dormant) void markUserDormant(u)
      })
      return
    }
    void markUserDormant(u)
  })
  bridge.connect()
  return bridge
}

function ensureUserScreen(u: UserSandboxLive): void {
  const { headers, vncUrl } = u.handle
  if (headers && vncUrl) {
    u.screen?.close()
    u.screen = new AgsScreen(u.screenScopeId, vncUrl, headers)
  }
}

function sandboxUpdateEventForUser(u: UserSandboxLive, noPersistent = false): {
  persistEvent: AgentEvent
  wireEvent: AgentEvent
} {
  const { sandboxId, vncUrl, webRTCUrl } = u.handle
  const status = u.dormant ? 'paused' : 'running'
  const base: AgentEvent = {
    id: nid(),
    type: 'sandboxUpdate',
    timestamp: Date.now(),
    sandboxId,
    status,
    shared: true,
    ...(noPersistent ? { noPersistent: true } : {}),
    vncUrl: u.dormant || u.screen ? undefined : vncUrl,
    webRTCUrl: u.dormant ? undefined : webRTCUrl,
  }
  const wire: AgentEvent =
    !u.dormant && u.screen ? { ...base, vncUrl: u.screen.url } : base
  return { persistEvent: base, wireEvent: wire }
}

function announceSharedRunning(u: UserSandboxLive, targetSessions: Iterable<string>): void {
  const seen = new Set<string>()
  for (const sid of targetSessions) {
    if (seen.has(sid)) continue
    seen.add(sid)
    const { persistEvent, wireEvent } = sandboxUpdateEventForUser(u, false)
    store.append(sid, persistEvent)
    io.to(sid).emit('event', { sessionId: sid, event: wireEvent })
  }
}

async function ensureUserSandbox(
  userKey: string,
  owner: string | null | undefined,
  triggerSessionId: string,
): Promise<{ userLive: UserSandboxLive; freshlyActive: boolean }> {
  if (userSwaps.has(userKey)) throw new Error('沙箱正在切换，稍后再试')
  const existing = userSandboxes.get(userKey)
  if (existing && !existing.dormant) {
    return { userLive: existing, freshlyActive: false }
  }
  const inflight = userProvisioning.get(userKey)
  if (inflight) {
    const u = await inflight
    return { userLive: u, freshlyActive: false }
  }

  const realUserId = owner ?? undefined
  const task = (async (): Promise<UserSandboxLive> => {
    const now = Date.now()
    // ── 1. 唤醒休眠中的用户共享沙箱：文件、工具、浏览器登录态和各 session 进程都在
    if (existing?.dormant) {
      emit(triggerSessionId, systemEvent('正在唤醒共享计算环境…'))
      try {
        await existing.handle.resume()
        const resumedAt = Date.now()
        existing.dormant = false
        existing.createdAt = resumedAt
        existing.lastActive = resumedAt
        existing.runtimeFlushedAt = resumedAt
        existing.clientSockets = activeSocketsForUser(userKey)
        existing.disconnectedAt = existing.clientSockets.size === 0 ? resumedAt : undefined
        ensureUserScreen(existing)
        await store.upsertUserSandbox({
          userId: realUserId,
          sandboxId: existing.handle.sandboxId,
          status: 'running',
          template: existing.template,
          now: resumedAt,
        })
        const targets = new Set([...existing.sessions, ...joinedSessionsForUser(userKey), triggerSessionId])
        announceSharedRunning(existing, targets)
        return existing
      } catch (e) {
        if (LOCAL_DESKTOP || preserveAgsSandbox(e)) throw e
        console.warn(`[user:${userKey}] 共享沙箱唤醒失败，改为新建:`, e instanceof Error ? e.message : e)
        await existing.handle.kill().catch(() => {})
        userSandboxes.delete(userKey)
        // 旧沙箱作废，清理残留 sessionRuntimes 避免指向死实例
        for (const sid of existing.sessions) sessionRuntimes.delete(sid)
        emit(triggerSessionId, systemEvent('原共享计算环境已过期回收，正在准备新环境…'))
      }
    }

    // ── 2. 控制面重启后的透明接回：从 user_sandboxes 表取该用户的 sandboxId
    if (!existing) {
      const remembered = await store.getUserSandbox(realUserId)
      if (remembered?.sandboxId) {
        try {
          const handle = await reconnect(remembered.sandboxId, triggerSessionId, MODEL, {
            sharedSandbox: true,
            template: remembered.template,
          })
          const connectedAt = Date.now()
          const clients = activeSocketsForUser(userKey)
          const u: UserSandboxLive = {
            userKey,
            userId: realUserId,
            screenScopeId: screenScopeOf(userKey),
            handle,
            template: handle.template,
            createdAt: connectedAt,
            runtimeFlushedAt: connectedAt,
            lastActive: connectedAt,
            dormant: false,
            sessions: new Set([triggerSessionId]),
            runningSessions: new Set(),
            backgroundWorkers: new Set(),
            consoleSessions: new Set(),
            clientSockets: clients,
            disconnectedAt: clients.size === 0 ? connectedAt : undefined,
          }
          ensureUserScreen(u)
          userSandboxes.set(userKey, u)
          await store.upsertUserSandbox({
            userId: realUserId,
            sandboxId: handle.sandboxId,
            status: 'running',
            template: handle.template,
            now: connectedAt,
            resetActiveSince: true,
          })
          const targets = new Set([...joinedSessionsForUser(userKey), triggerSessionId])
          announceSharedRunning(u, targets)
          return u
        } catch (e) {
          if (LOCAL_DESKTOP || preserveAgsSandbox(e)) throw e
          console.warn(`[user:${userKey}] 接回共享沙箱 ${remembered.sandboxId} 失败，改为新建:`, e instanceof Error ? e.message : e)
        }
      }
    }

    // ── 3. 全新创建该用户的共享沙箱
    emit(triggerSessionId, systemEvent('正在准备共享计算环境…'))
    await store.upsertUserSandbox({
      userId: realUserId,
      status: 'starting',
      template: TEMPLATE,
      imageTag: CURRENT_IMAGE_TAG,
      now,
    })

    const handle = await provision({
      model: MODEL,
      sessionId: triggerSessionId,
      sharedSandbox: true,
      userId: realUserId,
    })
    const readyAt = Date.now()
    const clients = activeSocketsForUser(userKey)
    const u: UserSandboxLive = {
      userKey,
      userId: realUserId,
      screenScopeId: screenScopeOf(userKey),
      handle,
      template: handle.template,
      createdAt: readyAt,
      runtimeFlushedAt: readyAt,
      lastActive: readyAt,
      dormant: false,
      sessions: new Set([triggerSessionId]),
      runningSessions: new Set(),
      backgroundWorkers: new Set(),
      consoleSessions: new Set(),
      clientSockets: clients,
      disconnectedAt: clients.size === 0 ? readyAt : undefined,
    }
    ensureUserScreen(u)
    userSandboxes.set(userKey, u)
    await store.upsertUserSandbox({
      userId: realUserId,
      sandboxId: handle.sandboxId,
      status: 'running',
      template: handle.template,
      now: readyAt,
    })
    const targets = new Set([...joinedSessionsForUser(userKey), triggerSessionId])
    announceSharedRunning(u, targets)
    return u
  })()

  userProvisioning.set(userKey, task)
  try {
    const userLive = await task
    return { userLive, freshlyActive: true }
  } finally {
    userProvisioning.delete(userKey)
  }
}

// ── Stage 7：存量沙箱一键升级 / 回滚（CAS-286） ─────────────────────────

/**
 * 旧 runtime 判定（镜像粒度）。
 *   - 未配 SANDBOX_IMAGE_TAG：判定关闭（恒 false），避免新建沙箱被误标旧；
 *   - 配了：image_tag 为 NULL（Stage 7 之前的存量行）或 ≠ 当前值 = 旧，可升级。
 */
function isLegacyImageTag(rec: UserSandboxRecord | undefined): boolean {
  if (LOCAL_DESKTOP || !CURRENT_IMAGE_TAG || !rec) return false
  return rec.imageTag !== CURRENT_IMAGE_TAG
}

/** 把 src 沙箱用户可见文件（含 L1 五文件，隐藏目录跳过）逐份复制到 dst，返回份数 */
async function copySandboxFiles(src: RuntimeHandle, dst: RuntimeHandle): Promise<number> {
  const files = await src.listFiles()
  let copied = 0
  for (const f of files) {
    const data = await src.readFile(f.path)
    await dst.writeFile(f.path, data)
    copied++
  }
  return copied
}

/**
 * 换绑用户共享沙箱（升级或回滚），全程不丢用户数据：
 *   1. 源沙箱（运行中/休眠先唤醒）只读列出 + 读取文件；
 *   2. 目标沙箱新建（upgrade，当前镜像）或接回（rollback，legacy_sandbox_id 指向的暂停实例）；
 *   3. 逐份复制 → 换绑内存 handle 与各 session bridge → 落库（旧 id 存 legacy_sandbox_id，暂停保留不删）；
 *   4. 任何一步失败：杀掉/丢弃目标沙箱，源沙箱与用户绑定原样不动。
 * 串行化：userSwaps 与 userProvisioning 互斥，换绑结果不能作为运行中的沙箱返回。
 */
async function swapUserSandbox(input: {
  userKey: string
  userId: string | undefined
  triggerSessionId: string
  direction: 'upgrade' | 'rollback'
}): Promise<{ ok: boolean; error?: string; fromSandboxId?: string; toSandboxId?: string; filesCopied?: number }> {
  const { userKey, userId, triggerSessionId, direction } = input
  const fail = (error: string) => ({ ok: false as const, error })
  if (!SHARED_SANDBOX) return fail('共享沙箱模式未开启，无升级对象')
  if (!SANDBOX_UPGRADE_ENABLED) return fail('沙箱升级功能已关闭（SANDBOX_UPGRADE=0）')
  if (process.env.AGENT_RUNTIME_URL) return fail('本机 runtime 模式不支持沙箱升级')

  const inflight = userProvisioning.get(userKey)
  if (inflight || userSwaps.has(userKey)) return fail('沙箱正在准备中，稍后再试')

  const task = (async () => {
    const u = userSandboxes.get(userKey)
    if (!u) return fail('计算环境未运行：先在会话里发一条消息唤醒，再升级')
    if (u.runningSessions.size > 0 || u.backgroundWorkers.size > 0) {
      return fail('有任务正在运行，等它完成后再升级')
    }
    const rec = await store.getUserSandbox(userId)
    const fromHandle = u.handle
    const fromId = fromHandle.sandboxId

    let toHandle: RuntimeHandle
    if (direction === 'upgrade') {
      if (!isLegacyImageTag(rec)) return fail('当前计算环境已是最新版本，无需升级')
      emit(triggerSessionId, systemEvent('正在用最新镜像准备新的计算环境（保留你的全部文件）…'))
      try {
        toHandle = await provision({
          model: MODEL,
          sessionId: triggerSessionId,
          sharedSandbox: true,
          userId,
        })
      } catch (e) {
        return fail(`新环境创建失败：${e instanceof Error ? e.message : String(e)}`)
      }
    } else {
      const legacyId = rec?.legacySandboxId
      if (!legacyId) return fail('没有可回滚的旧计算环境')
      emit(triggerSessionId, systemEvent('正在恢复升级前的计算环境…'))
      try {
        toHandle = await reconnect(legacyId, triggerSessionId, MODEL, {
          sharedSandbox: true,
          template: rec?.template ?? u.template,
        })
      } catch (e) {
        return fail(`旧环境恢复失败：${e instanceof Error ? e.message : String(e)}`)
      }
    }

    // 源沙箱必须可读：休眠（AGS 已暂停）先唤醒，失败即中止（目标沙箱已建则回收）
    try {
      if (u.dormant) {
        await fromHandle.resume()
        u.dormant = false
      }
      const healthUrl = fromHandle.wsUrl.replace(/^ws/, 'http').replace(/\/ws$/, '/healthz')
      const hr = await fetch(healthUrl, {
        headers: fromHandle.headers,
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      }).catch(() => undefined)
      if (!hr?.ok) throw new Error('源沙箱健康检查未通过')
    } catch (e) {
      if (direction === 'upgrade') await toHandle.kill().catch(() => {})
      return fail(`源沙箱暂不可读（${e instanceof Error ? e.message : String(e)}），未做任何改动`)
    }

    emit(triggerSessionId, systemEvent('正在迁移你的文件到新环境…'))
    let filesCopied: number
    try {
      filesCopied = await copySandboxFiles(fromHandle, toHandle)
    } catch (e) {
      if (direction === 'upgrade') await toHandle.kill().catch(() => {})
      return fail(`文件迁移失败（${e instanceof Error ? e.message : String(e)}），原环境未做任何改动`)
    }

    // 结算旧沙箱本轮时长（计费不断档），随后换绑
    await flushUserRuntime(u, 'stopped')
    const now = Date.now()
    const prevHandle = u.handle
    u.handle = toHandle
    u.template = toHandle.template
    u.createdAt = now
    u.runtimeFlushedAt = now
    u.lastActive = now
    u.disconnectedAt = u.clientSockets.size === 0 ? now : undefined
    for (const sid of u.sessions) {
      const sr = sessionRuntimes.get(sid)
      if (sr && sr.sandbox === u) {
        sr.bridge?.close()
        sr.bridge = null
      }
    }
    u.screen?.close()
    u.screen = undefined
    ensureUserScreen(u)
    try {
      await store.upsertUserSandbox({
        userId,
        sandboxId: toHandle.sandboxId,
        status: 'running',
        template: toHandle.template,
        // 升级 → 打上当前镜像标识；回滚 → 旧沙箱无当前镜像标识，清空回「旧」语义
        imageTag: direction === 'upgrade' ? (CURRENT_IMAGE_TAG ?? null) : null,
        legacySandboxId: prevHandle.sandboxId,
        upgradedAt: now,
        resetActiveSince: true,
        now,
      })
    } catch (e) {
      // 落库失败：尽力把内存换绑撤回原句柄
      u.handle = prevHandle
      for (const sid of u.sessions) {
        const sr = sessionRuntimes.get(sid)
        if (sr && sr.sandbox === u && !sr.bridge) sr.bridge = null
      }
      return fail(`绑定更新失败（${e instanceof Error ? e.message : String(e)}），已恢复原状`)
    }

    // 旧沙箱暂停保留（回滚目标），不杀
    void prevHandle.pause?.().catch(() =>
      console.warn(`[user:${userKey}] 旧沙箱 ${prevHandle.sandboxId} 暂停失败，实例仍受超时限制`),
    )

    const targets = new Set([...u.sessions, ...joinedSessionsForUser(userKey), triggerSessionId])
    announceSharedRunning(u, targets)
    for (const sid of targets) {
      emit(sid, systemEvent(direction === 'upgrade'
        ? `计算环境已升级到最新版本，${filesCopied} 个文件已迁移，一切如初`
        : `已回滚到升级前的计算环境，${filesCopied} 个文件已迁回`))
    }
    console.log(`[user:${userKey}] sandbox ${direction}: ${fromId} -> ${toHandle.sandboxId}, files=${filesCopied}`)
    return { ok: true, fromSandboxId: fromId, toSandboxId: toHandle.sandboxId, filesCopied }
  })()

  userSwaps.add(userKey)
  try {
    return await task
  } finally {
    userSwaps.delete(userKey)
  }
}

async function ensureSharedRuntime(sessionId: string): Promise<ActiveRuntime> {
  const owner = await store.sessionOwner(sessionId)
  if (owner === undefined) throw new Error('会话不存在')
  const session = await store.getSession(sessionId)
  const sessionKind = MAIN_SIDE_CHAT ? session?.kind : undefined
  const userKey = userSandboxKey(owner)

  const { userLive, freshlyActive } = await ensureUserSandbox(userKey, owner, sessionId)
  await syncConstitutionToHandle(userLive.handle)
  await store.linkSessionSandbox(sessionId, owner)
  const wasKnown = userLive.sessions.has(sessionId)
  userLive.sessions.add(sessionId)

  let sr = sessionRuntimes.get(sessionId)
  if (!sr || sr.sandbox !== userLive) {
    sr?.bridge?.close()
    sr = {
      sessionId,
      userKey,
      sandbox: userLive,
      bridge: openSharedBridge(sessionId, userLive, sessionKind),
      agentRunning: false,
      consoleActive: false,
      lastActive: Date.now(),
    }
    sessionRuntimes.set(sessionId, sr)
    // 该会话首次接入已在运行中的共享沙箱：立刻落一条 sandboxUpdate，
    // 让本会话的时间线/画面/测试脚本都拿到 sandboxId 与 vncUrl
    if (!freshlyActive || !wasKnown) {
      announceSharedRunning(userLive, [sessionId])
    }
  } else if (!sr.bridge) {
    sr.bridge = openSharedBridge(sessionId, userLive, sessionKind)
    sr.lastActive = Date.now()
    if (!freshlyActive) {
      announceSharedRunning(userLive, [sessionId])
    }
  }
  return { handle: userLive.handle, bridge: sr.bridge }
}

async function flushUserRuntime(u: UserSandboxLive, nextStatus?: 'running' | 'paused' | 'stopped'): Promise<void> {
  const now = Date.now()
  try {
    const { prevTotalMs, deltaMs } = await store.flushUserSandboxRuntime(u.userId, nextStatus, now)
    u.runtimeFlushedAt = now
    if (deltaMs > 0) {
      commercial.onSandboxRuntime(u.userId, u.handle.sandboxId, deltaMs, prevTotalMs)
    }
  } catch (e) {
    console.warn(`[user:${u.userKey}] 结算沙箱运行时长失败:`, e instanceof Error ? e.message : e)
  }
}

async function isRuntimeHealthy(handle: RuntimeHandle): Promise<boolean> {
  try {
    const healthUrl = handle.wsUrl.replace(/^ws/, 'http').replace(/\/ws$/, '/healthz')
    const r = await fetch(healthUrl, {
      headers: handle.headers,
      redirect: 'error',
      signal: AbortSignal.timeout(4000),
    })
    return r.ok
  } catch {
    return false
  }
}

async function markUserDormant(u: UserSandboxLive): Promise<void> {
  if (u.dormant) return
  u.dormant = true

  await flushUserRuntime(u, 'paused')

  const affected = new Set([...u.sessions, ...joinedSessionsForUser(u.userKey)])
  for (const sid of affected) {
    await cancelSessionPendingApprovals(sid, u.userId, 'dormant')
  }
  for (const sid of u.sessions) {
    const sr = sessionRuntimes.get(sid)
    if (sr && sr.sandbox === u) {
      sr.agentRunning = false
      sr.consoleActive = false
      sr.bridge?.close()
      sr.bridge = null
    }
  }
  u.runningSessions.clear()
  u.backgroundWorkers.clear()
  u.consoleSessions.clear()
  u.screen?.close()
  u.screen = undefined
  await vaultLifecycle.clearScope(u.userKey, u.handle)
  void u.handle.pause?.().catch(() =>
    console.warn(`[user:${u.userKey}] 腾讯云暂停失败，实例仍受超时限制`),
  )
  console.log(`[user:${u.userKey}] 休眠共享沙箱 sandbox=${u.handle.sandboxId} sessions=${u.sessions.size}`)

  for (const sid of affected) {
    dormantWaiters.get(sid)?.forEach((fn) => fn())
    dormantWaiters.delete(sid)
    emit(sid, {
      id: nid(),
      type: 'sandboxUpdate',
      timestamp: Date.now(),
      sandboxId: u.handle.sandboxId,
      status: 'paused',
      shared: true,
    })
  }
}

// ── 旧模式路径（SHARED_SANDBOX=0 一 session 一沙箱） ──────────────────────

function openLegacyBridge(
  sessionId: string,
  handle: RuntimeHandle,
  sessionKind?: SessionKind,
  ownerUserId?: string,
): RuntimeBridge {
  const bridge = new RuntimeBridge(handle.wsUrl, sessionId, {
    model: MODEL,
    token: RUNTIME_AUTH_TOKEN,
    headers: handle.headers,
    sharedSandbox: false,
    sessionKind,
    approvalGate: APPROVAL_GATE,
    memoryFiles: MEMORY_FILES_ENABLED,
    steerControlPlane: STEER_CONTROL_PLANE,
    approvalTimeoutMs: APPROVAL_TIMEOUT_MS,
    spacesEnabled: SPACES_ENABLED,
    schedulerEnabled: SCHEDULER_ENABLED,
    browserGuard: BROWSER_GUARD,
    vaultEnabled: VAULT_ENABLED,
    insights: !!insights,
    promptPipeline: PROMPT_PIPELINE_ENABLED,
  })
  attachStage3BridgeHandlers(sessionId, bridge, ownerUserId)
  attachLogBridgeHandlers(sessionId, bridge)
  attachPromptBridgeHandlers(sessionId, bridge)
  bridge.on('event', (e: AgentEvent) => {
    touchSession(sessionId)
    if (e.type === 'statusUpdate') {
      const l = legacyLive.get(sessionId)
      if (l) l.agentRunning = e.agentStatus === 'running'
      if (e.agentStatus === 'running') {
        startWaiters.get(sessionId)?.forEach((fn) => fn())
        startWaiters.delete(sessionId)
      }
    }
    if (e.type === 'usageReport') commercial.onUsageReport(sessionId, e, handle.sandboxId)
    emit(sessionId, e)
    handleBridgeAgentEventLifecycle(sessionId, e)
  })
  bridge.on('warn', (m: string) => console.warn(`[${sessionId}] ${m}`))
  bridge.on('console', (data: string) => {
    touchSession(sessionId)
    io.to(sessionId).emit('console_data', { sessionId, data })
  })
  bridge.on('console_exit', (code: number) => {
    const l = legacyLive.get(sessionId)
    if (l) l.consoleActive = false
    io.to(sessionId).emit('console_exited', { sessionId, code })
  })
  bridge.on('unreachable', () => {
    const l = legacyLive.get(sessionId)
    if (l && l.bridge === bridge) markLegacyDormant(sessionId, l)
  })
  bridge.connect()
  return bridge
}

function announceLegacyRunning(sessionId: string, l: LegacyLive): void {
  const { sandboxId, headers, vncUrl, webRTCUrl } = l.handle
  if (headers && vncUrl) l.screen = new AgsScreen(sessionId, vncUrl, headers)
  const event: AgentEvent = {
    id: nid(), type: 'sandboxUpdate', timestamp: Date.now(), sandboxId, status: 'running',
    shared: false,
    vncUrl: l.screen ? undefined : vncUrl, webRTCUrl,
  }
  store.append(sessionId, event)
  io.to(sessionId).emit('event', { sessionId, event: l.screen ? { ...event, vncUrl: l.screen.url } : event })
}

async function ensureLegacyRuntime(sessionId: string): Promise<ActiveRuntime> {
  const existing = legacyLive.get(sessionId)
  if (existing && !existing.dormant) return existing
  const inflight = legacyProvisioning.get(sessionId)
  if (inflight) return inflight

  const ownerUserId = (await store.sessionOwner(sessionId)) ?? undefined
  const sessionKind = MAIN_SIDE_CHAT ? (await store.getSession(sessionId))?.kind : undefined
  const task = (async () => {
    if (existing?.dormant) {
      emit(sessionId, systemEvent('正在唤醒计算环境…'))
      try {
        await existing.handle.resume()
        await syncConstitutionToHandle(existing.handle)
        existing.bridge = openLegacyBridge(sessionId, existing.handle, sessionKind, ownerUserId)
        existing.dormant = false
        existing.lastActive = Date.now()
        existing.createdAt = Date.now()
        announceLegacyRunning(sessionId, existing)
        return existing
      } catch (e) {
        if (preserveAgsSandbox(e)) throw e
        console.warn(`[${sessionId}] 唤醒失败，改为新建沙箱:`, e instanceof Error ? e.message : e)
        await existing.handle.kill().catch(() => {})
        legacyLive.delete(sessionId)
        emit(sessionId, systemEvent('原计算环境已过期回收，正在准备新环境…'))
      }
    }

    if (!existing) {
      const remembered = (await store.getSession(sessionId))?.sandboxId
      if (remembered) {
        try {
          const handle = await reconnect(remembered, sessionId, MODEL, { sharedSandbox: false })
          await syncConstitutionToHandle(handle)
          const bridge = openLegacyBridge(sessionId, handle, sessionKind, ownerUserId)
          const l: LegacyLive = { handle, bridge, createdAt: Date.now(), lastActive: Date.now(), agentRunning: false, dormant: false, consoleActive: false, clients: 0 }
          legacyLive.set(sessionId, l)
          announceLegacyRunning(sessionId, l)
          return l
        } catch (e) {
          if (preserveAgsSandbox(e)) throw e
          console.warn(`[${sessionId}] 接回沙箱 ${remembered} 失败，改为新建:`, e instanceof Error ? e.message : e)
        }
      }
    }

    emit(sessionId, systemEvent('正在准备计算环境…'))
    const handle = await provision({ model: MODEL, sessionId, sharedSandbox: false })
    await syncConstitutionToHandle(handle)
    const bridge = openLegacyBridge(sessionId, handle, sessionKind, ownerUserId)
    const l: LegacyLive = { handle, bridge, createdAt: Date.now(), lastActive: Date.now(), agentRunning: false, dormant: false, consoleActive: false, clients: 0 }
    legacyLive.set(sessionId, l)
    announceLegacyRunning(sessionId, l)
    return l
  })()

  legacyProvisioning.set(sessionId, task)
  try {
    return await task
  } finally {
    legacyProvisioning.delete(sessionId)
  }
}

function markLegacyDormant(sessionId: string, l: LegacyLive): void {
  if (l.dormant) return
  l.dormant = true
  void cancelSessionPendingApprovals(sessionId, undefined, 'dormant')
  l.consoleActive = false
  l.bridge?.close()
  l.bridge = null
  l.screen?.close()
  l.screen = undefined
  void vaultLifecycle.clearScope(sessionId, l.handle).finally(() => {
    void l.handle.pause?.().catch(() => console.warn(`[${sessionId}] 腾讯云暂停失败，实例仍受超时限制`))
  })
  console.log(`[${sessionId}] 休眠 sandbox=${l.handle.sandboxId}`)
  dormantWaiters.get(sessionId)?.forEach((fn) => fn())
  dormantWaiters.delete(sessionId)
  emit(sessionId, {
    id: nid(),
    type: 'sandboxUpdate',
    timestamp: Date.now(),
    sandboxId: l.handle.sandboxId,
    status: 'paused',
    shared: false,
  })
}

async function ensureRuntime(sessionId: string): Promise<ActiveRuntime> {
  return SHARED_SANDBOX ? ensureSharedRuntime(sessionId) : ensureLegacyRuntime(sessionId)
}

function touchSession(sessionId: string): void {
  const now = Date.now()
  if (SHARED_SANDBOX) {
    const sr = sessionRuntimes.get(sessionId)
    if (!sr) return
    sr.lastActive = now
    sr.sandbox.lastActive = now
    if (!sr.sandbox.dormant) sr.sandbox.handle.touch()
    return
  }
  const l = legacyLive.get(sessionId)
  if (!l) return
  l.lastActive = now
  l.handle.touch()
}

async function reapIdle(): Promise<void> {
  const now = Date.now()

  if (SHARED_SANDBOX) {
    for (const u of userSandboxes.values()) {
      if (u.dormant) continue

      // 1. 用户级寿命硬上限：任意 session 挂机不封顶也会烧钱，到点统一收尾并 pause
      if (HARD_TIMEOUT_MS > 0 && now - u.createdAt >= HARD_TIMEOUT_MS) {
        console.warn(`[user:${u.userKey}] 共享沙箱已运行 ${Math.round((now - u.createdAt) / 3600_0) / 100}h，触达寿命上限，强制收尾`)
        const notify = u.runningSessions.size ? [...u.runningSessions] : [...u.sessions]
        for (const sid of u.runningSessions) {
          const sr = sessionRuntimes.get(sid)
          if (sr) {
            sr.agentRunning = false
            sr.bridge?.abort()
          }
        }
        for (const sid of notify) {
          emit(sid, {
            id: nid(),
            type: 'statusUpdate',
            timestamp: now,
            agentStatus: 'failed',
            brief: '计算环境已达使用时长上限，已自动停止',
            description: `该共享沙箱已连续运行超过 ${Math.round(HARD_TIMEOUT_MS / 3600_0) / 100} 小时，为控制成本已暂停（文件和对话都保留）；发消息可唤醒继续`,
          })
        }
        await markUserDormant(u)
        continue
      }

      // 2. 单会话僵死保险丝：只停僵死的那一个 session，不误伤同一共享沙箱内其他正常会话
      for (const sid of [...u.runningSessions]) {
        const sr = sessionRuntimes.get(sid)
        if (sr && sr.agentRunning && now - sr.lastActive >= STUCK_RUN_MS) {
          console.warn(`[${sid}] 运行中但 ${Math.round((now - sr.lastActive) / 3600_0) / 100}h 零事件，强制收尾`)
          sr.agentRunning = false
          u.runningSessions.delete(sid)
          sr.bridge?.abort()
          emit(sid, {
            id: nid(),
            type: 'statusUpdate',
            timestamp: now,
            agentStatus: 'failed',
            brief: '任务长时间无进展，已自动停止',
            description: `超过 ${Math.round(STUCK_RUN_MS / 3600_0) / 100} 小时没有任何事件，已自动停止本会话任务`,
          })
        }
      }

      // 3. 引用计数保活：只要该用户还有任意 session 或后台任务正在运行，就不休眠
      if (u.runningSessions.size > 0 || u.backgroundWorkers.size > 0) continue

      // 4. 用户级断连宽限：该用户所有浏览器均断开且无 Console 活动，过宽限期提前休眠
      if (
        u.clientSockets.size === 0 &&
        u.consoleSessions.size === 0 &&
        DISCONNECT_GRACE_MS > 0 &&
        u.disconnectedAt !== undefined &&
        now - u.disconnectedAt >= DISCONNECT_GRACE_MS
      ) {
        console.log(`[user:${u.userKey}] 全部浏览器断开 ${Math.round((now - u.disconnectedAt) / 1000)}s，休眠共享沙箱 sandbox=${u.handle.sandboxId}`)
        await markUserDormant(u)
        continue
      }

      // 5. 全部 session 空闲超时 → 暂停共享沙箱（快照保留）
      if (now - u.lastActive >= IDLE_MS) {
        await markUserDormant(u)
      }
    }
    return
  }

  // ── 旧模式 reapIdle（SHARED_SANDBOX=0） ──
  for (const [sessionId, l] of legacyLive) {
    if (l.dormant) continue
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
      markLegacyDormant(sessionId, l)
      continue
    }
    if (l.agentRunning && now - l.lastActive >= STUCK_RUN_MS) {
      console.warn(`[${sessionId}] 运行中但 ${Math.round((now - l.lastActive) / 3600_0) / 100}h 零事件，强制收尾`)
      l.agentRunning = false
      l.bridge?.abort()
      emit(sessionId, {
        id: nid(),
        type: 'statusUpdate',
        timestamp: now,
        agentStatus: 'failed',
        brief: '任务长时间无进展，已自动停止',
        description: `超过 ${Math.round(STUCK_RUN_MS / 3600_0) / 100} 小时没有任何事件，为控制成本已暂停计算环境；发消息可唤醒继续`,
      })
      markLegacyDormant(sessionId, l)
      continue
    }
    if (l.agentRunning || now - l.lastActive < IDLE_MS) continue
    if (l.clients === 0 && DISCONNECT_GRACE_MS > 0) {
      const since = l.disconnectedAt ?? now
      if (now - since >= DISCONNECT_GRACE_MS) {
        console.log(`[${sessionId}] 浏览器全断开 ${Math.round((now - since) / 1000)}s，无人使用，休眠 sandbox=${l.handle.sandboxId}`)
        markLegacyDormant(sessionId, l)
        continue
      }
    }
    markLegacyDormant(sessionId, l)
  }
}

const REAP_MS = Math.max(5_000, Math.min(60_000, Math.floor(IDLE_MS / 3)))
const reaper = setInterval(() => void reapIdle(), REAP_MS)
reaper.unref()

/**
 * 续期心跳 + 用户级沙箱运行时长定期结算（每 60s 一次，按 user 计一份）。
 */
const heartbeat = setInterval(() => {
  if (SHARED_SANDBOX) {
    const now = Date.now()
    for (const u of userSandboxes.values()) {
      if (u.dormant) continue
      if (u.runningSessions.size > 0 || u.backgroundWorkers.size > 0 || u.consoleSessions.size > 0) {
        u.handle.touch()
      }
      // 每分钟定期结算一次用户级时长，即使控制面异常崩溃也最多漏记 <60s
      if (now - u.runtimeFlushedAt >= 60_000) {
        void flushUserRuntime(u, 'running')
      }
    }
    return
  }
  for (const l of legacyLive.values()) {
    if (!l.dormant && (l.agentRunning || l.consoleActive)) l.handle.touch()
  }
}, 60_000)
heartbeat.unref()

io.on('connection', (socket) => {
  const userId = socket.data.userId as string | undefined
  const userKey = userSandboxKey(userId)
  if (userId) void socket.join(`user:${userId}`)
  if (SHARED_SANDBOX) {
    socketUser.set(socket.id, userKey)
    socketRooms.set(socket.id, new Set())
  }

  const personal = userKey === 'default' && !userId ? learning : undefined
  const features: ServerFeatures = {
    learning: !!personal,
    insights: !!insights,
    evolution: !!evolutionDir,
    sharedSandbox: SHARED_SANDBOX,
    mainSideChat: MAIN_SIDE_CHAT,
    steerControlPlane: STEER_CONTROL_PLANE,
    approvalGate: APPROVAL_GATE,
    memoryFiles: MEMORY_FILES_ENABLED,
    spaces: SPACES_ENABLED,
    scheduler: SCHEDULER_ENABLED,
    promptPipeline: PROMPT_PIPELINE_ENABLED,
  }
  socket.emit('server_features', features)
  socket.on('learning', async (p, ack) => {
    if (typeof ack !== 'function') return
    try {
      const result = personal?.request(p)
      if (result?.state && personal) {
        const evidence = await personal.report()
        return ack({ ok: true, state: { ...result.state, evidence } })
      }
      ack({ ok: false })
    } catch {
      ack({ ok: false })
    }
  })
  let readingDetails = 0
  socket.on('insights', async (p, ack) => {
    if (typeof ack !== 'function') return
    if (p?.op !== 'detail') {
      const result = insights?.request(userKey, p)
      if (result?.ok && personal && (p.op === 'clear' || (p.op === 'enable' && !p.enabled))) {
        lastSummary.clear()
        try {
          personal.reset(p.op === 'clear')
        } catch {
          return ack({ ok: false })
        }
      }
      return ack(result ?? { ok: false })
    }
    if (readingDetails >= 3) return ack({ok:false})
    readingDetails++
    try {
      await new Promise<void>(resolve => setImmediate(resolve))
      const selection = insights?.step(userKey,p.id,p.index)
      if (!selection) return ack({ok:false})
      const {trace} = selection
      if ((trace.source === 'side' || trace.source === 'main') &&
          !(await commercial.owns(userId,trace.session))) return ack({ok:false})
      const detail = await projectStep(store,selection)
      ack({ok:true,detail})
    } catch {
      ack({ok:false})
    } finally {
      readingDetails--
    }
  })

  // 首次登录自动创建该用户唯一的 main session（幂等、并发安全）
  if (MAIN_SIDE_CHAT) {
    void store.ensureMainSession(userId).catch((e) =>
      console.warn(`[user:${userKey}] ensureMainSession 失败:`, e instanceof Error ? e.message : e),
    )
  }

  socket.on('get_main_session', async (_: unknown, ack?: (s: SessionSummary | null) => void) => {
    if (!MAIN_SIDE_CHAT) return ack?.(null)
    try {
      ack?.(await store.ensureMainSession(userId))
    } catch (e) {
      console.error(`[user:${userKey}] get_main_session 失败:`, e)
      ack?.(null)
    }
  })

  socket.on(
    'list_sessions',
    async (
      p?: { includeArchived?: boolean } | ((s: SessionSummary[]) => void),
      ack?: (s: SessionSummary[]) => void,
    ) => {
      const cb = typeof p === 'function' ? p : ack
      const opts = typeof p === 'function' ? undefined : p
      if (MAIN_SIDE_CHAT) await store.ensureMainSession(userId)
      cb?.(await store.listSessions(userId, { includeArchived: opts?.includeArchived === true }))
    },
  )

  socket.on(
    'create_session',
    async (
      p?: { title?: string; kind?: 'side' } | ((s: SessionSummary) => void),
      ack?: (s: SessionSummary) => void,
    ) => {
      const cb = typeof p === 'function' ? p : ack
      const opts = typeof p === 'function' ? undefined : p
      const title =
        typeof opts?.title === 'string' && opts.title.trim()
          ? opts.title.trim().slice(0, 60)
          : DEFAULT_SIDE_TITLE
      // 无论传参如何，新建接口只创建 side 旁聊，确保每用户有且仅有一个 main
      cb?.(await store.createSession(title, userId, 'side'))
    },
  )

  socket.on('rename_session', async (p: { sessionId: string; title: string }, ack?: (ok: boolean) => void) => {
    const title = String(p.title ?? '').trim().slice(0, 60)
    if (!title || !(await commercial.owns(userId, p.sessionId))) return ack?.(false)
    await store.renameSession(p.sessionId, title)
    const updated = await store.getSession(p.sessionId)
    if (updated) emitSessionUpdated(userId, updated)
    ack?.(true)
  })

  socket.on('pin_session', async (p: { sessionId: string; pinned: boolean }, ack?: (ok: boolean) => void) => {
    if (!(await commercial.owns(userId, p.sessionId))) return ack?.(false)
    await store.setPinned(p.sessionId, !!p.pinned)
    const updated = await store.getSession(p.sessionId)
    if (updated) emitSessionUpdated(userId, updated)
    ack?.(true)
  })

  socket.on(
    'archive_session',
    async (p: { sessionId: string; archived: boolean }, ack?: (ok: boolean) => void) => {
      if (!(await commercial.owns(userId, p.sessionId))) return ack?.(false)
      const ok = await store.setArchived(p.sessionId, !!p.archived)
      if (!ok) return ack?.(false)
      const updated = await store.getSession(p.sessionId)
      if (updated) emitSessionUpdated(userId, updated)
      ack?.(true)
    },
  )

  socket.on(
    'search_messages',
    async (
      p: { query?: string; includeArchived?: boolean; limit?: number },
      ack?: (hits: SearchHit[]) => void,
    ) => {
      const query = String(p?.query ?? '').trim()
      if (!query) return ack?.([])
      try {
        const hits = await store.searchMessages({
          userId,
          query,
          includeArchived: p?.includeArchived !== false,
          limit: typeof p?.limit === 'number' ? p.limit : 30,
        })
        ack?.(hits)
      } catch (e) {
        console.error(`[search] 搜索失败:`, e)
        ack?.([])
      }
    },
  )

  /**
   * 旁聊结论「发回主聊天」：一键提炼摘要消息写入该用户唯一的 main session。
   * 摘要落盘后，用户下次在主聊天发言时控制面会自动将未读摘要注入 main 的 pi 上下文。
   */
  socket.on(
    'send_to_main',
    async (
      p: { sessionId: string; customSummary?: string; triggerMainAgent?: boolean },
      ack?: (r: SendToMainResult) => void,
    ) => {
      if (!MAIN_SIDE_CHAT) return ack?.({ ok: false, error: '主聊/旁聊模式未开启' })
      if (!p?.sessionId || !(await commercial.owns(userId, p.sessionId))) {
        return ack?.({ ok: false, error: '会话不存在' })
      }
      const side = await store.getSession(p.sessionId)
      if (!side) return ack?.({ ok: false, error: '会话不存在' })
      if (side.kind === 'main') return ack?.({ ok: false, error: '当前已在主聊天中' })

      try {
        const events = await store.eventsSince(side.id)
        const custom = typeof p.customSummary === 'string' ? p.customSummary.trim() : ''
        const summary = custom
          ? `**[来自旁聊「${side.title}」的结论摘要]**\n\n${custom}`
          : await summarizeSideChatForMain(side.title, events)

        const { main, event } = await postReportToMain(userId, {
          origin: {
            kind: 'side_summary',
            sourceSessionId: side.id,
            sourceTitle: side.title,
          },
          content: summary,
        })

        if (p.triggerMainAgent && (await commercial.hasCredits(userId, main.id))) {
          void deliverMessage(main.id, '请结合刚从旁聊发回的摘要继续跟进。', true)
        }

        ack?.({
          ok: true,
          mainSessionId: main.id,
          eventId: event.id,
          summary,
        })
      } catch (e) {
        console.error(`[send_to_main] ${p.sessionId} 失败:`, e)
        ack?.({ ok: false, error: e instanceof Error ? e.message : String(e) })
      }
    },
  )

  /**
   * 删会话：
   *   - 按持久化 kind='main' / protected 无条件禁止删除主聊天（即使 MAIN_SIDE_CHAT=0 也不允许误删）；
   *   - SHARED_SANDBOX=1：仅终止本会话的 pi 进程与 Console PTY，**保留用户的共享沙箱与文件**；
   *   - SHARED_SANDBOX=0：直接 kill 本会话独占的沙箱。
   */
  socket.on('delete_session', async (p: { sessionId: string }, ack?: (ok: boolean) => void) => {
    if (!(await commercial.owns(userId, p.sessionId))) return ack?.(false)
    const target = await store.getSession(p.sessionId)
    if (!target) return ack?.(false)
    if (target.kind === 'main' || target.protected) return ack?.(false)

    await cancelSessionPendingApprovals(p.sessionId, userId, 'session_deleted')
    turnObserver?.cancel(p.sessionId)
    abortTracker.deleteSession(p.sessionId)
    eventQueue.clearSession(p.sessionId)
    jobRegistry.deleteSession(p.sessionId)
    queuedPreStartSteers.delete(p.sessionId)
    sessionLogs.delete(p.sessionId)
    const fb = abortFallbackTimers.get(p.sessionId)
    if (fb) {
      clearTimeout(fb)
      abortFallbackTimers.delete(p.sessionId)
    }

    if (SHARED_SANDBOX) {
      const sr = sessionRuntimes.get(p.sessionId)
      if (sr) {
        sr.bridge?.closeSession()
        // 给 session_close 帧一个短暂发送机会再关 WS，不阻塞删除返回
        const oldBridge = sr.bridge
        sr.bridge = null
        setTimeout(() => oldBridge?.close(), 100).unref()
        sr.sandbox.sessions.delete(p.sessionId)
        sr.sandbox.runningSessions.delete(p.sessionId)
        sr.sandbox.consoleSessions.delete(p.sessionId)
        sessionRuntimes.delete(p.sessionId)
      }
      for (const rooms of socketRooms.values()) rooms.delete(p.sessionId)
    } else {
      const l = legacyLive.get(p.sessionId)
      if (l) {
        l.bridge?.close()
        l.screen?.close()
        legacyLive.delete(p.sessionId)
        await vaultLifecycle.clearScope(p.sessionId, l.handle)
        await l.handle.kill().catch(() => {})
      }
    }
    const deleted = await store.deleteSession(p.sessionId)
    if (!deleted) return ack?.(false)
    lastSummary.delete(p.sessionId)
    personal?.invalidate()
    insights?.forget(userKey,p.sessionId)
    if (userId) io.to(`user:${userId}`).emit('session_deleted', { sessionId: p.sessionId })
    else io.emit('session_deleted', { sessionId: p.sessionId })
    ack?.(true)
  })

  socket.on('join_session', async (p: JoinSessionPayload, ack?: (a: JoinSessionAck | null) => void) => {
    try {
      const session = (await commercial.owns(userId, p.sessionId)) ? await store.getSession(p.sessionId) : undefined
      if (!session) return ack?.(null)
      socket.join(p.sessionId)

      if (SHARED_SANDBOX) {
        socketRooms.get(socket.id)?.add(p.sessionId)
        const u = userSandboxes.get(userKey)
        if (u) {
          u.clientSockets.add(socket.id)
          u.disconnectedAt = undefined
          u.lastActive = Date.now()
          if (!u.dormant) u.handle.touch()
        }
      } else {
        touchSession(p.sessionId)
        const l0 = legacyLive.get(p.sessionId)
        if (l0) {
          l0.clients++
          l0.disconnectedAt = undefined
        }
      }

      const t0 = Date.now()
      const raw = await store.eventsSince(p.sessionId, p.lastMessageId)
      const events = p.lastMessageId ? raw : compactHistory(raw)
      console.log(
        `[join] ${p.sessionId} ${raw.length}→${events.length} events, ` +
          `${(JSON.stringify(events).length / 1024).toFixed(0)}KB, ${Date.now() - t0}ms`,
      )

      if (SHARED_SANDBOX) {
        const u = userSandboxes.get(userKey)
        if (u) {
          // 让新打开的任意会话立刻感知并直连用户的共享电脑（无需发消息也能看画面/状态）
          const { wireEvent } = sandboxUpdateEventForUser(u, true)
          events.push(wireEvent)
        } else {
          const dbSbx = await store.getUserSandbox(userId)
          if (dbSbx?.sandboxId) {
            events.push({
              id: nid(),
              type: 'sandboxUpdate',
              timestamp: Date.now(),
              noPersistent: true,
              sandboxId: dbSbx.sandboxId,
              status: dbSbx.status === 'running' ? 'paused' : dbSbx.status,
              shared: true,
            })
          }
        }
      } else {
        const current = legacyLive.get(p.sessionId)
        if (current?.screen) {
          events.push({
            id: nid(), type: 'sandboxUpdate', timestamp: Date.now(), noPersistent: true,
            sandboxId: current.handle.sandboxId, status: 'running', shared: false, vncUrl: current.screen.url,
          })
        }
      }

      ack?.({
        sessionId: p.sessionId,
        session,
        events,
        activeJob: STEER_CONTROL_PLANE ? jobRegistry.getActive(p.sessionId) : null,
      })
    } catch (e) {
      console.error(`[join] ${p.sessionId} 加载失败:`, e)
      ack?.(null)
    }
  })

  socket.on('leave_session', (p: { sessionId: string }) => {
    socket.leave(p.sessionId)
    if (SHARED_SANDBOX) {
      const rooms = socketRooms.get(socket.id)
      rooms?.delete(p.sessionId)
      if (!rooms || rooms.size === 0) {
        const u = userSandboxes.get(userKey)
        if (u) {
          u.clientSockets.delete(socket.id)
          if (u.clientSockets.size === 0) u.disconnectedAt = Date.now()
        }
      }
    }
  })

  socket.on('disconnecting', () => {
    if (SHARED_SANDBOX) {
      socketRooms.delete(socket.id)
      socketUser.delete(socket.id)
      const u = userSandboxes.get(userKey)
      if (u) {
        u.clientSockets.delete(socket.id)
        if (u.clientSockets.size === 0) u.disconnectedAt = Date.now()
      }
      return
    }
    for (const room of socket.rooms) {
      if (room === socket.id) continue
      const l = legacyLive.get(room)
      if (l && l.clients > 0) l.clients--
      if (l && l.clients === 0) l.disconnectedAt = Date.now()
    }
  })

  socket.on('send_message', async (p: { sessionId: string; text: string; attachments?: Attachment[] }) => {
    if (!(await commercial.owns(userId, p.sessionId))) return
    if (!(await commercial.hasCredits(userId, p.sessionId))) return
    if (evolutionDir && typeof p.text === 'string' && /^\/(进化|evolve)(?:\s|$)/u.test(p.text.trim()) && !p.attachments?.length) {
      if (!(await store.getSession(p.sessionId))) return
      let content = await evolutionReply(evolutionDir, p.text.trim())
      if (personal) {
        const state = personal.state()
        const current = state.trials.find((t) => t.status === 'active')
        content +=
          '\n\n**只读统计学习** · ' +
          (state.enabled ? '已开启' : '已关闭') +
          ' · 今日探索 ' +
          state.used +
          '/' +
          state.limit
        if (current)
          content +=
            ' · 版本 ' +
            current.version.slice(0, 10) +
            ' · 盲测 ' +
            current.blind +
            '/' +
            current.blindTotal +
            ' · 复用 ' +
            current.hits +
            ' 次'
      }
      // Do not persist commands or consume pending handoffs, and only reply to the requester.
      for (const sender of ['user', 'assistant'] as const) {
        socket.emit('event', { sessionId: p.sessionId, event: {
          id: nid(), timestamp: Date.now(), type: 'chat', sender, messageType: 'text',
          content: sender === 'user' ? p.text.trim().slice(0, 120) : content, noPersistent: true,
        } })
      }
      return
    }
    const queuedAt = Date.now()
    const enqueuedEpoch = abortTracker.epoch(p.sessionId)
    if (!STEER_CONTROL_PLANE) {
      await deliverMessage(p.sessionId, p.text, true, p.attachments, undefined, enqueuedEpoch, queuedAt)
      return
    }
    await eventQueue.enqueue(p.sessionId, 'prompt', async () => {
      if (abortTracker.isAborted(p.sessionId, enqueuedEpoch)) return
      await deliverMessage(p.sessionId, p.text, true, p.attachments, undefined, enqueuedEpoch, queuedAt)
    })
  })

  socket.on(
    'steer',
    async (
      p: { sessionId: string; text: string; attachments?: Attachment[] },
      ack?: (r: {
        ok: boolean
        mode?: 'steered' | 'queued_prestart' | 'promoted' | 'timeout' | 'aborted' | 'failed'
        jobId?: string
      }) => void,
    ) => {
      if (!(await commercial.owns(userId, p.sessionId))) return ack?.({ ok: false })
      if (!(await commercial.hasCredits(userId, p.sessionId))) return ack?.({ ok: false })
      const text = withAttachmentNote(p.text, p.attachments) +
        (shipEnabled && publishTarget(p.text) === 'ship' ? shipHint : '')
      const startEpoch = abortTracker.epoch(p.sessionId)

      if (!STEER_CONTROL_PLANE) {
        const bridge = getActiveBridge(p.sessionId)
        if (bridge?.steer(text)) {
          touchSession(p.sessionId)
          emit(p.sessionId, {
            id: nid(),
            type: 'chat',
            timestamp: Date.now(),
            sender: 'user',
            messageType: 'text',
            content: p.text,
            attachments: p.attachments,
          })
          return ack?.({ ok: true, mode: 'steered' })
        }
        await deliverMessage(p.sessionId, p.text, true, p.attachments, undefined, startEpoch)
        return ack?.({ ok: true, mode: 'promoted' })
      }

      type SteerDispatch =
        | {
            kind: 'await_ack'
            steerId: string
            jobId: string
            epoch: number
            ackPromise: Promise<BridgeSteerAck | null>
          }
        | { kind: 'done'; result: { ok: boolean; mode?: 'queued_prestart' | 'aborted'; jobId?: string } }
        | { kind: 'fallback_prompt'; echoed: boolean; jobId?: string; epoch: number }

      // 队列内仅执行非阻塞派发并立即释放队列，确保 abort / approval_decision 零阻塞
      const dispatched = await eventQueue.enqueue<SteerDispatch>(p.sessionId, 'steer', async () => {
        if (abortTracker.isAborted(p.sessionId, startEpoch)) {
          return { kind: 'done', result: { ok: false, mode: 'aborted' } }
        }
        const activeJob = jobRegistry.getActive(p.sessionId)
        const bridge = getActiveBridge(p.sessionId)

        // 1. 作业已进入运行中（pi 正在流式执行）→ 高优先级注入 pi steer，ACK 等待放到队列外
        if (activeJob && activeJob.status !== 'stopping' && bridge && isAgentRunning(p.sessionId)) {
          touchSession(p.sessionId)
          emit(p.sessionId, {
            id: nid(),
            type: 'chat',
            timestamp: Date.now(),
            sender: 'user',
            messageType: 'text',
            content: p.text,
            attachments: p.attachments,
            steer: true,
            jobId: activeJob.jobId,
          })
          emitJobSnapshot(p.sessionId, jobRegistry.markSteerQueued(p.sessionId))

          const steerId = nid()
          let timer: NodeJS.Timeout | undefined
          const ackPromise = new Promise<BridgeSteerAck | null>((resolve) => {
            timer = setTimeout(() => {
              pendingSteerAcks.delete(steerId)
              resolve(null)
            }, 4_000)
            timer.unref()
            pendingSteerAcks.set(steerId, (a) => {
              if (timer) clearTimeout(timer)
              resolve(a)
            })
          })

          if (bridge.steer(text, steerId)) {
            return {
              kind: 'await_ack',
              steerId,
              jobId: activeJob.jobId,
              epoch: startEpoch,
              ackPromise,
            }
          }
          if (timer) clearTimeout(timer)
          pendingSteerAcks.delete(steerId)
          emitJobSnapshot(p.sessionId, jobRegistry.markSteerFailed(p.sessionId))
          // WS 未连通导致未发出去：队列外退化为新 prompt 补投（绝不丢插话）
          return { kind: 'fallback_prompt', echoed: true, jobId: activeJob.jobId, epoch: startEpoch }
        }

        // 2. 作业在启动/唤醒沙箱窗口中（pi 尚未 agent_start）→ 入高优队列，agent_start 瞬间自动注入
        if (activeJob && activeJob.status !== 'stopping') {
          touchSession(p.sessionId)
          emit(p.sessionId, {
            id: nid(),
            type: 'chat',
            timestamp: Date.now(),
            sender: 'user',
            messageType: 'text',
            content: p.text,
            attachments: p.attachments,
            steer: true,
            jobId: activeJob.jobId,
          })
          let list = queuedPreStartSteers.get(p.sessionId)
          if (!list) {
            list = []
            queuedPreStartSteers.set(p.sessionId, list)
          }
          list.push({ text, attachments: p.attachments })
          emitJobSnapshot(p.sessionId, jobRegistry.markSteerQueued(p.sessionId))
          return { kind: 'done', result: { ok: true, mode: 'queued_prestart', jobId: activeJob.jobId } }
        }

        // 3. 当前无活跃作业（竞态：刚结束）→ 自动作为普通消息发出，绝不静默丢弃
        return { kind: 'fallback_prompt', echoed: false, epoch: startEpoch }
      })

      if (!dispatched) return ack?.({ ok: false, mode: 'aborted' })
      if (dispatched.kind === 'done') return ack?.(dispatched.result)

      if (dispatched.kind === 'fallback_prompt') {
        if (abortTracker.isAborted(p.sessionId, dispatched.epoch, dispatched.jobId)) {
          return ack?.({ ok: false, mode: 'aborted', jobId: dispatched.jobId })
        }
        await deliverMessage(p.sessionId, p.text, !dispatched.echoed, p.attachments, undefined, dispatched.epoch)
        if (abortTracker.isAborted(p.sessionId, dispatched.epoch, dispatched.jobId)) {
          return ack?.({ ok: false, mode: 'aborted', jobId: dispatched.jobId })
        }
        return ack?.({ ok: true, mode: 'promoted', jobId: jobRegistry.getActive(p.sessionId)?.jobId })
      }

      // 队列外等待 runtime steer_ack，并与 abort 竞速：超时或失败如实回报 ok:false，绝不伪报成功
      const outcome = await Promise.race([
        dispatched.ackPromise.then((steerAck) => ({ type: 'ack' as const, steerAck })),
        abortTracker
          .waitAbort(p.sessionId, dispatched.epoch, dispatched.jobId)
          .then(() => ({ type: 'aborted' as const })),
      ])

      if (outcome.type === 'aborted' || abortTracker.isAborted(p.sessionId, dispatched.epoch, dispatched.jobId)) {
        pendingSteerAcks.delete(dispatched.steerId)
        emitJobSnapshot(p.sessionId, jobRegistry.markSteerFailed(p.sessionId))
        return ack?.({ ok: false, mode: 'aborted', jobId: dispatched.jobId })
      }

      if (outcome.steerAck === null) {
        emitJobSnapshot(p.sessionId, jobRegistry.markSteerFailed(p.sessionId))
        return ack?.({ ok: false, mode: 'timeout', jobId: dispatched.jobId })
      }

      if (!outcome.steerAck.ok) {
        emitJobSnapshot(p.sessionId, jobRegistry.markSteerFailed(p.sessionId))
        return ack?.({ ok: false, mode: 'failed', jobId: dispatched.jobId })
      }

      emitJobSnapshot(p.sessionId, jobRegistry.markSteerInjected(p.sessionId))
      return ack?.({
        ok: true,
        mode: outcome.steerAck.disposition === 'promoted_to_prompt' ? 'promoted' : 'steered',
        jobId: dispatched.jobId,
      })
    },
  )

  socket.on('abort', async (p: { sessionId: string }, ack?: (r: { ok: boolean }) => void) => {
    if (!(await commercial.owns(userId, p.sessionId))) return ack?.({ ok: false })

    // 抢占式取消：在入串行队列之前同步标记取消并唤醒准备阶段（ensureRuntime / waitAndSend / steerAck）
    turnObserver?.cancel(p.sessionId)
    const activeJobBeforeQueue = jobRegistry.getActive(p.sessionId)
    abortTracker.trigger(p.sessionId, activeJobBeforeQueue?.jobId)
    queuedPreStartSteers.delete(p.sessionId)
    eventQueue.cancelPending(p.sessionId)
    if (STEER_CONTROL_PLANE && activeJobBeforeQueue) {
      emitJobSnapshot(p.sessionId, jobRegistry.markStopping(p.sessionId))
    }
    getActiveBridge(p.sessionId)?.abort()

    await eventQueue.enqueue(p.sessionId, 'abort', async () => {
      queuedPreStartSteers.delete(p.sessionId)
      const activeJob = jobRegistry.getActive(p.sessionId)
      if (activeJob) abortTracker.trigger(p.sessionId, activeJob.jobId)
      await cancelSessionPendingApprovals(p.sessionId, userId, 'aborted')

      if (STEER_CONTROL_PLANE && activeJob && activeJob.status !== 'stopping') {
        emitJobSnapshot(p.sessionId, jobRegistry.markStopping(p.sessionId))
      }

      const bridge = getActiveBridge(p.sessionId)
      const wasRunning = isAgentRunning(p.sessionId)
      bridge?.abort()

      const prevTimer = abortFallbackTimers.get(p.sessionId)
      if (prevTimer) clearTimeout(prevTimer)

      // 若仍在准备阶段或 pi 未及时回报 settled，兜底确保停止按钮 3.5s 内必收敛为 stopped/aborted
      const settleAborted = () => {
        abortFallbackTimers.delete(p.sessionId)
        if (SHARED_SANDBOX) {
          const sr = sessionRuntimes.get(p.sessionId)
          if (sr) {
            sr.agentRunning = false
            sr.sandbox.runningSessions.delete(p.sessionId)
          }
        } else {
          const l = legacyLive.get(p.sessionId)
          if (l) l.agentRunning = false
        }
        const stoppedJob = jobRegistry.finishJob(p.sessionId, 'aborted', '任务已停止')
        if (stoppedJob || wasRunning) {
          emit(p.sessionId, {
            id: nid(),
            type: 'statusUpdate',
            timestamp: Date.now(),
            agentStatus: 'stopped',
            brief: '任务已停止',
          })
          emitJobSnapshot(p.sessionId, stoppedJob)
        }
      }

      if (!wasRunning) {
        settleAborted()
      } else {
        const fb = setTimeout(settleAborted, 3_500)
        fb.unref()
        abortFallbackTimers.set(p.sessionId, fb)
      }
    })
    ack?.({ ok: true })
  })

  // ── Stage 3：审批决议与审计查询 ──────────────────────────────────────
  socket.on(
    'approval_decision',
    async (
      p: {
        sessionId: string
        approvalId: string
        decision: 'approve' | 'deny'
        specHash: string
        reason?: string
      },
      ack?: (r: ApprovalDecisionResult) => void,
    ) => {
      if (!APPROVAL_GATE) {
        return ack?.({ ok: false, code: 'disabled', error: '审批门未开启' })
      }
      if (!p?.sessionId || !p?.approvalId || !(await commercial.owns(userId, p.sessionId))) {
        return ack?.({ ok: false, code: 'unauthorized', error: '无权操作该会话审批' })
      }
      const decision: 'approve' | 'deny' = p.decision === 'approve' ? 'approve' : 'deny'
      const result = await eventQueue.enqueue(p.sessionId, 'approval_decision', async () => {
        const res = await store.resolveApprovalAudit(p.approvalId, {
          expectedSpecHash: p.specHash,
          expectedUserId: userId,
          expectedSessionId: p.sessionId,
          status: decision === 'approve' ? 'approved' : 'denied',
          decidedBy: userId ?? 'open-user',
          reason: typeof p.reason === 'string' ? p.reason.slice(0, 200) : undefined,
        })
        if (!res.ok || !res.record) {
          // 若因超时被拒绝，同步通知 runtime 解锁挂起工具
          if (res.code === 'expired' && res.record) {
            clearApprovalTimer(p.approvalId, p.sessionId)
            emit(p.sessionId, approvalUpdateEventFromRecord(res.record))
            emitApprovalAuditUpdated(userId, res.record)
            emitJobSnapshot(p.sessionId, jobRegistry.clearApprovalWait(p.sessionId, p.approvalId, '审批超时已拒绝'))
            getActiveBridge(p.sessionId)?.approvalDecision({
              approvalId: p.approvalId,
              decision: 'deny',
              specHash: res.record.specHash,
              reason: 'timeout',
            })
          }
          return res
        }

        clearApprovalTimer(p.approvalId, p.sessionId)
        emit(p.sessionId, approvalUpdateEventFromRecord(res.record))
        emitApprovalAuditUpdated(userId, res.record)
        emitJobSnapshot(
          p.sessionId,
          jobRegistry.clearApprovalWait(
            p.sessionId,
            p.approvalId,
            decision === 'approve' ? '已批准，执行中' : '已拒绝危险动作',
          ),
        )
        getActiveBridge(p.sessionId)?.approvalDecision({
          approvalId: p.approvalId,
          decision,
          specHash: res.record.specHash,
          reason: res.record.decisionReason,
        })
        return res
      })
      ack?.(result ?? { ok: false, code: 'not_found', error: '审批处理失败' })
    },
  )

  socket.on(
    'list_approvals',
    async (
      p?: { sessionId?: string; limit?: number } | ((r: ApprovalAuditRecord[]) => void),
      ack?: (r: ApprovalAuditRecord[]) => void,
    ) => {
      const cb = typeof p === 'function' ? p : ack
      const opts = typeof p === 'function' ? undefined : p
      if (opts?.sessionId && !(await commercial.owns(userId, opts.sessionId))) {
        return cb?.([])
      }
      try {
        cb?.(
          await store.listApprovalAudits({
            userId,
            sessionId: opts?.sessionId,
            limit: opts?.limit,
          }),
        )
      } catch (e) {
        console.error('[approval] list_approvals 失败:', e)
        cb?.([])
      }
    },
  )

  socket.on(
    'list_jobs',
    async (
      p?: { sessionId?: string; limit?: number } | ((r: JobSnapshot[]) => void),
      ack?: (r: JobSnapshot[]) => void,
    ) => {
      const cb = typeof p === 'function' ? p : ack
      const opts = typeof p === 'function' ? undefined : p
      if (opts?.sessionId && !(await commercial.owns(userId, opts.sessionId))) {
        return cb?.([])
      }
      cb?.(jobRegistry.listJobs({ userId, sessionId: opts?.sessionId, limit: opts?.limit }))
    },
  )

  // ── Stage 3：共享 home 记忆与人格文件 CRUD（SOUL.md / USER.md / MEMORY.md）──
  socket.on(
    'memory_list',
    async (
      p?: { sessionId?: string } | ((r: { ok: boolean; files?: MemoryFileEntry[]; error?: string }) => void),
      ack?: (r: { ok: boolean; files?: MemoryFileEntry[]; error?: string }) => void,
    ) => {
      const cb = typeof p === 'function' ? p : ack
      const opts = typeof p === 'function' ? undefined : p
      if (!MEMORY_FILES_ENABLED) return cb?.({ ok: false, error: '记忆文件功能未开启' })
      if (opts?.sessionId && !(await commercial.owns(userId, opts.sessionId))) {
        return cb?.({ ok: false, error: '无权访问该会话' })
      }
      try {
        const handle = await ensureMemoryHandle(userId, opts?.sessionId)
        const files = await readAllMemoryFiles(handle)
        cb?.({ ok: true, files })
      } catch (e) {
        cb?.({ ok: false, error: e instanceof Error ? e.message : String(e) })
      }
    },
  )

  socket.on(
    'memory_write',
    async (
      p: { name: string; content: string; sessionId?: string },
      ack?: (r: { ok: boolean; file?: MemoryFileEntry; error?: string }) => void,
    ) => {
      if (!MEMORY_FILES_ENABLED) return ack?.({ ok: false, error: '记忆文件功能未开启' })
      if (!p?.name || !isMemoryFileName(p.name)) {
        return ack?.({ ok: false, error: '仅允许编辑 SOUL.md / IDENTITY.md / USER.md / AGENTS.md / MEMORY.md' })
      }
      if (p.sessionId && !(await commercial.owns(userId, p.sessionId))) {
        return ack?.({ ok: false, error: '无权访问该会话' })
      }
      const content = String(p.content ?? '')
      const bytes = Buffer.byteLength(content, 'utf8')
      if (bytes > MAX_MEMORY_FILE_BYTES) {
        return ack?.({ ok: false, error: `文件过大（上限 ${Math.round(MAX_MEMORY_FILE_BYTES / 1024)}KB）` })
      }
      try {
        const handle = await ensureMemoryHandle(userId, p.sessionId)
        await seedMemoryInHandleIfNeeded(handle)
        await handle.writeFile(p.name, Buffer.from(content, 'utf8'))
        await recordMemoryVersion(userId, p.name, content, 'user')
        emitMemoryUpdated(userId, p.name)
        ack?.({
          ok: true,
          file: {
            name: p.name,
            exists: true,
            content,
            size: bytes,
            updatedAt: Date.now(),
            template: MEMORY_TEMPLATES[p.name],
          },
        })
      } catch (e) {
        ack?.({ ok: false, error: e instanceof Error ? e.message : String(e) })
      }
    },
  )

  socket.on(
    'memory_delete',
    async (
      p: { name: string; sessionId?: string },
      ack?: (r: { ok: boolean; error?: string }) => void,
    ) => {
      if (!MEMORY_FILES_ENABLED) return ack?.({ ok: false, error: '记忆文件功能未开启' })
      if (!p?.name || !isMemoryFileName(p.name)) {
        return ack?.({ ok: false, error: '仅允许删除 SOUL.md / IDENTITY.md / USER.md / AGENTS.md / MEMORY.md' })
      }
      if (p.sessionId && !(await commercial.owns(userId, p.sessionId))) {
        return ack?.({ ok: false, error: '无权访问该会话' })
      }
      try {
        const handle = await ensureMemoryHandle(userId, p.sessionId)
        await seedMemoryInHandleIfNeeded(handle)
        await handle.deleteFile(p.name)
        emitMemoryUpdated(userId, p.name)
        ack?.({ ok: true })
      } catch (e) {
        ack?.({ ok: false, error: e instanceof Error ? e.message : String(e) })
      }
    },
  )

  socket.on(
    'memory_reset',
    async (
      p: { name: string; sessionId?: string },
      ack?: (r: { ok: boolean; file?: MemoryFileEntry; error?: string }) => void,
    ) => {
      if (!MEMORY_FILES_ENABLED) return ack?.({ ok: false, error: '记忆文件功能未开启' })
      if (!p?.name || !isMemoryFileName(p.name)) {
        return ack?.({ ok: false, error: '仅允许重置 SOUL.md / IDENTITY.md / USER.md / AGENTS.md / MEMORY.md' })
      }
      if (p.sessionId && !(await commercial.owns(userId, p.sessionId))) {
        return ack?.({ ok: false, error: '无权访问该会话' })
      }
      try {
        const handle = await ensureMemoryHandle(userId, p.sessionId)
        await seedMemoryInHandleIfNeeded(handle)
        const content = MEMORY_TEMPLATES[p.name]
        await handle.writeFile(p.name, Buffer.from(content, 'utf8'))
        await recordMemoryVersion(userId, p.name, content, 'user')
        emitMemoryUpdated(userId, p.name)
        ack?.({
          ok: true,
          file: {
            name: p.name,
            exists: true,
            content,
            size: Buffer.byteLength(content, 'utf8'),
            updatedAt: Date.now(),
            template: content,
          },
        })
      } catch (e) {
        ack?.({ ok: false, error: e instanceof Error ? e.message : String(e) })
      }
    },
  )

  // ── Stage 6：生效 Prompt 查看器 + L1 版本历史/回滚 ────────────────────
  socket.on(
    'prompt_assembly_get',
    async (
      p: { sessionId?: string },
      ack?: (r: {
        ok: boolean
        report?: BridgePromptAssemblyReport
        text?: string
        cached?: boolean
        code?: 'LEGACY_RUNTIME'
        upgradeAvailable?: boolean
        error?: string
      }) => void,
    ) => {
      if (!PROMPT_PIPELINE_ENABLED) {
        return ack?.({ ok: false, error: 'PROMPT_PIPELINE=0：旧组装路径无组装结果' })
      }
      const sessionId = String(p?.sessionId ?? '')
      if (!sessionId || !(await commercial.owns(userId, sessionId))) {
        return ack?.({ ok: false, error: '会话不存在' })
      }
      const bridge = getActiveBridge(sessionId)
      if (!bridge) {
        const cached = lastPromptAssembly.get(sessionId)
        return ack?.({
          ok: false,
          error: '会话未连接 runtime（发一条消息唤醒后再试）',
          ...(cached ? { report: cached, cached: true } : {}),
        })
      }
      const snap = await new Promise<BridgePromptSnapshot>((resolve) => {
        const timer = setTimeout(() => {
          pendingPromptGets.delete(sessionId)
          resolve({ ok: false, error: 'prompt_get 超时（10s）' })
        }, 10_000)
        timer.unref()
        pendingPromptGets.set(sessionId, (r) => {
          clearTimeout(timer)
          resolve(r)
        })
        if (!bridge.promptGet()) {
          pendingPromptGets.delete(sessionId)
          clearTimeout(timer)
          resolve({ ok: false, error: 'runtime 通道未就绪' })
        }
      })
      if (!snap.ok || !snap.report) {
        const cached = lastPromptAssembly.get(sessionId)
        // Stage 7：prompt_get 超时且用户沙箱是旧镜像 = 旧 runtime 无此能力，
        // 给 UI 明确「可升级」信号，替代含糊的超时提示。
        if (snap.error?.includes('超时')) {
          const rec = await store.getUserSandbox(userId)
          if (isLegacyImageTag(rec)) {
            return ack?.({
              ok: false,
              code: 'LEGACY_RUNTIME',
              error: '当前计算环境的 runtime 版本较旧，不支持 Prompt 查看器。可以一键升级到最新环境，文件与记忆全部保留。',
              upgradeAvailable: SANDBOX_UPGRADE_ENABLED,
              ...(cached ? { report: cached, cached: true } : {}),
            })
          }
        }
        return ack?.({
          ok: false,
          error: snap.error ?? '组装结果不可用',
          ...(cached ? { report: cached, cached: true } : {}),
        })
      }
      lastPromptAssembly.set(sessionId, snap.report)
      // runtime 已脱敏一次，控制面再脱敏一次双保险
      ack?.({ ok: true, report: snap.report, text: sanitizeForDisplay(snap.text ?? '') })
    },
  )

  // ── Stage 7：存量沙箱一键升级 / 回滚（CAS-286） ────────────────────
  socket.on(
    'sandbox_upgrade',
    async (p: { sessionId?: string }, ack?: (r: unknown) => void) => {
      const sessionId = String(p?.sessionId ?? '')
      if (!sessionId || !(await commercial.owns(userId, sessionId))) {
        return ack?.({ ok: false, error: '会话不存在' })
      }
      const owner = await store.sessionOwner(sessionId)
      const result = await swapUserSandbox({
        userKey: userSandboxKey(owner),
        userId: owner ?? undefined,
        triggerSessionId: sessionId,
        direction: 'upgrade',
      })
      ack?.(result)
    },
  )

  socket.on(
    'sandbox_rollback',
    async (p: { sessionId?: string }, ack?: (r: unknown) => void) => {
      const sessionId = String(p?.sessionId ?? '')
      if (!sessionId || !(await commercial.owns(userId, sessionId))) {
        return ack?.({ ok: false, error: '会话不存在' })
      }
      const owner = await store.sessionOwner(sessionId)
      const result = await swapUserSandbox({
        userKey: userSandboxKey(owner),
        userId: owner ?? undefined,
        triggerSessionId: sessionId,
        direction: 'rollback',
      })
      ack?.(result)
    },
  )

  socket.on(
    'memory_versions_list',
    async (
      p: { name?: string; sessionId?: string; limit?: number },
      ack?: (r: { ok: boolean; versions?: unknown[]; error?: string }) => void,
    ) => {
      if (!MEMORY_FILES_ENABLED) return ack?.({ ok: false, error: '记忆文件功能未开启' })
      if (!p?.name || !isMemoryFileName(p.name)) {
        return ack?.({ ok: false, error: '仅支持 SOUL.md / IDENTITY.md / USER.md / AGENTS.md / MEMORY.md' })
      }
      if (p.sessionId && !(await commercial.owns(userId, p.sessionId))) {
        return ack?.({ ok: false, error: '无权访问该会话' })
      }
      try {
        const versions = await store.listMemoryFileVersions(userId ?? null, p.name, p.limit ?? 20)
        // 列表只带元数据；正文经 memory_versions_read 按需取，防超大 payload
        return ack?.({
          ok: true,
          versions: versions.map((v) => ({
            id: v.id,
            name: v.name,
            size: v.size,
            source: v.source,
            createdAt: v.createdAt,
          })),
        })
      } catch (e) {
        return ack?.({ ok: false, error: e instanceof Error ? e.message : String(e) })
      }
    },
  )

  socket.on(
    'memory_versions_read',
    async (
      p: { name?: string; versionId?: string; sessionId?: string },
      ack?: (r: { ok: boolean; content?: string; error?: string }) => void,
    ) => {
      if (!MEMORY_FILES_ENABLED) return ack?.({ ok: false, error: '记忆文件功能未开启' })
      if (!p?.name || !isMemoryFileName(p.name) || !p?.versionId) {
        return ack?.({ ok: false, error: '参数不合法' })
      }
      if (p.sessionId && !(await commercial.owns(userId, p.sessionId))) {
        return ack?.({ ok: false, error: '无权访问该会话' })
      }
      try {
        const versions = await store.listMemoryFileVersions(userId ?? null, p.name, 100)
        const found = versions.find((v) => v.id === p.versionId)
        if (!found) return ack?.({ ok: false, error: '版本不存在（可能已超保留上限 20 版）' })
        return ack?.({ ok: true, content: found.content })
      } catch (e) {
        return ack?.({ ok: false, error: e instanceof Error ? e.message : String(e) })
      }
    },
  )

  socket.on(
    'memory_versions_rollback',
    async (
      p: { name?: string; versionId?: string; sessionId?: string },
      ack?: (r: { ok: boolean; file?: MemoryFileEntry; error?: string }) => void,
    ) => {
      if (!MEMORY_FILES_ENABLED) return ack?.({ ok: false, error: '记忆文件功能未开启' })
      if (!p?.name || !isMemoryFileName(p.name) || !p?.versionId) {
        return ack?.({ ok: false, error: '参数不合法' })
      }
      if (p.sessionId && !(await commercial.owns(userId, p.sessionId))) {
        return ack?.({ ok: false, error: '无权访问该会话' })
      }
      try {
        const versions = await store.listMemoryFileVersions(userId ?? null, p.name, 100)
        const found = versions.find((v) => v.id === p.versionId)
        if (!found) return ack?.({ ok: false, error: '版本不存在（可能已超保留上限 20 版）' })
        const handle = await ensureMemoryHandle(userId, p.sessionId)
        await seedMemoryInHandleIfNeeded(handle)
        await handle.writeFile(p.name, Buffer.from(found.content, 'utf8'))
        // 回滚本身也是一次写入：记为新版本（source=rollback），可再回滚
        await recordMemoryVersion(userId, p.name, found.content, 'rollback')
        emitMemoryUpdated(userId, p.name)
        return ack?.({
          ok: true,
          file: {
            name: p.name,
            exists: true,
            content: found.content,
            size: Buffer.byteLength(found.content, 'utf8'),
            updatedAt: Date.now(),
            template: MEMORY_TEMPLATES[p.name],
          },
        })
      } catch (e) {
        return ack?.({ ok: false, error: e instanceof Error ? e.message : String(e) })
      }
    },
  )

  socket.on('console_start', async (p: { sessionId: string; cols?: number; rows?: number }, ack?: (r: { ok: boolean }) => void) => {
    if (!(await commercial.owns(userId, p.sessionId))) return ack?.({ ok: false })
    try {
      const { bridge } = await ensureRuntime(p.sessionId)
      if (!bridge || !(await waitAndSend(bridge, () => bridge.consoleStart(Number(p.cols) || 80, Number(p.rows) || 24)))) {
        throw new Error('console_start 发送失败（bridge 未就绪）')
      }
      if (SHARED_SANDBOX) {
        const sr = sessionRuntimes.get(p.sessionId)
        if (sr) {
          sr.consoleActive = true
          sr.sandbox.consoleSessions.add(p.sessionId)
        }
      } else {
        const l = legacyLive.get(p.sessionId)
        if (l) l.consoleActive = true
      }
      ack?.({ ok: true })
    } catch (e) {
      console.warn(`[${p.sessionId}] console_start 失败:`, e instanceof Error ? e.message : e)
      ack?.({ ok: false })
    }
  })

  socket.on('console_input', async (p: { sessionId: string; data?: string }) => {
    if (!(await commercial.owns(userId, p.sessionId))) return
    if (typeof p.data !== 'string') return
    const bridge = getActiveBridge(p.sessionId)
    if (bridge?.consoleInput(p.data)) touchSession(p.sessionId)
  })

  socket.on('console_resize', async (p: { sessionId: string; cols?: number; rows?: number }) => {
    if (!(await commercial.owns(userId, p.sessionId))) return
    getActiveBridge(p.sessionId)?.consoleResize(Number(p.cols) || 80, Number(p.rows) || 24)
  })

  socket.on('console_close', async (p: { sessionId: string }) => {
    if (!(await commercial.owns(userId, p.sessionId))) return
    if (SHARED_SANDBOX) {
      const sr = sessionRuntimes.get(p.sessionId)
      if (!sr) return
      sr.consoleActive = false
      sr.sandbox.consoleSessions.delete(p.sessionId)
      sr.bridge?.consoleClose()
      return
    }
    const l = legacyLive.get(p.sessionId)
    if (!l) return
    l.consoleActive = false
    l.bridge?.consoleClose()
  })

  // ── Stage 5：沙箱日志查询（回传管道的控制面出口） ──────────────────────
  socket.on('get_logs', async (p: { sessionId?: string; limit?: number }, ack?: (r: unknown) => void) => {
    const sessionId = String(p?.sessionId ?? '')
    if (!sessionId || !(await commercial.owns(userId, sessionId))) return ack?.({ ok: false })
    const buf = sessionLogs.get(sessionId) ?? []
    const limit = Math.max(1, Math.min(SESSION_LOG_CAP, Number(p?.limit) || 200))
    ack?.({ ok: true, lines: buf.slice(-limit) })
  })

  // ── Stage 5：凭据保险箱（用户级，严格属主隔离；agent 侧只能经 vault_inject 受控注入） ──
  socket.on('vault_list', async (_: unknown, ack?: (r: unknown) => void) => {
    if (!VAULT_ENABLED) return ack?.({ ok: false, error: '保险箱未启用' })
    const list = await store.listSecrets(userId ?? null)
    ack?.({
      ok: true,
      secrets: list.map((s) => ({ name: s.name, createdAt: s.createdAt, updatedAt: s.updatedAt })),
    })
  })

  socket.on('vault_put', async (p: { name?: string; value?: string }, ack?: (r: unknown) => void) => {
    if (!VAULT_ENABLED) return ack?.({ ok: false, error: '保险箱未启用' })
    try {
      const name = sanitizeSecretName(p?.name)
      if (!name) return ack?.({ ok: false, error: '名称仅限字母数字._-，≤64 字符' })
      const value = String(p?.value ?? '')
      if (!value) return ack?.({ ok: false, error: '凭据值不能为空' })
      if (Buffer.byteLength(value, 'utf8') > SECRET_MAX_BYTES) {
        return ack?.({ ok: false, error: `凭据值超过 ${SECRET_MAX_BYTES / 1024}KB 上限` })
      }
      const rec = await store.putSecret({
        id: nid(),
        userId: userId ?? 'default',
        name,
        ciphertext: encryptSecret(value),
      })
      ack?.({ ok: true, secret: { name: rec.name, createdAt: rec.createdAt, updatedAt: rec.updatedAt } })
    } catch (e) {
      ack?.({ ok: false, error: e instanceof Error ? e.message : String(e) })
    }
  })

  socket.on('vault_delete', async (p: { name?: string }, ack?: (r: unknown) => void) => {
    if (!VAULT_ENABLED) return ack?.({ ok: false, error: '保险箱未启用' })
    const name = sanitizeSecretName(p?.name)
    if (!name) return ack?.({ ok: false })
    const ok = await store.deleteSecret(userId ?? null, name)
    if (SHARED_SANDBOX) {
      const key = userSandboxKey(userId)
      const u = userSandboxes.get(key)
      await vaultLifecycle.revoke(key, u && !u.dormant ? u.handle : undefined, name)
    } else {
      for (const [sid, l] of legacyLive) {
        const owner = await store.sessionOwner(sid).catch(() => undefined)
        if (owner !== undefined && (owner ?? null) === (userId ?? null)) {
          await vaultLifecycle.revoke(sid, l.dormant ? undefined : l.handle, name)
        }
      }
    }
    ack?.({ ok })
  })

  // ── Stage 5：成本看板 —— 按 user 汇总 usage_records 与积分流水 ──────
  socket.on('get_usage_summary', async (_: unknown, ack?: (r: unknown) => void) => {
    try {
      // 开放模式用归一化 key（'default'），与 recordSandboxUsage/chargeUsage 落库口径一致
      const key = userSandboxKey(userId)
      const sandbox = await store.sumUserSandboxUsage(userId ?? null)
      const llm = await store.sumUserLlmUsage(key)
      const records = await store.listUserUsageRecords(key, 30)
      ack?.({
        ok: true,
        sandbox,
        llm,
        records,
        balance: userId ? await store.getBalance(userId) : null,
      })
    } catch (e) {
      ack?.({ ok: false, error: e instanceof Error ? e.message : String(e) })
    }
  })

  // ── Stage 4：Spaces 交互空间 Socket API（所有写/读严格绑定当前 userId）──
  socket.on('space_list', async (_: unknown, ack?: (r: unknown) => void) => {
    const cb = typeof _ === 'function' ? (_ as (r: unknown) => void) : ack
    try {
      cb?.({ ok: true, spaces: await stage4.listSpaces(userId ?? null) })
    } catch (e) {
      cb?.({ ok: false, error: e instanceof Error ? e.message : String(e) })
    }
  })

  socket.on('space_get', async (p: { spaceId?: string }, ack?: (r: unknown) => void) => {
    try {
      const detail = await stage4.getSpaceDetail(userId ?? null, String(p?.spaceId ?? ''))
      if (!detail) return ack?.({ ok: false, code: 'not_found', error: '空间不存在或无权访问' })
      ack?.({ ok: true, ...detail })
    } catch (e) {
      ack?.({ ok: false, error: e instanceof Error ? e.message : String(e) })
    }
  })

  socket.on(
    'space_create',
    async (
      p: { title?: string; description?: string; icon?: string; html?: string; data?: Record<string, unknown>; sourceSessionId?: string },
      ack?: (r: unknown) => void,
    ) => {
      try {
        ack?.(await stage4.createSpace(userId ?? null, p ?? {}))
      } catch (e) {
        ack?.({ ok: false, error: e instanceof Error ? e.message : String(e) })
      }
    },
  )

  socket.on(
    'space_update',
    async (
      p: { spaceId?: string; title?: string; description?: string; icon?: string; html?: string; data?: Record<string, unknown>; mergeData?: boolean },
      ack?: (r: unknown) => void,
    ) => {
      try {
        ack?.(await stage4.updateSpace(userId ?? null, String(p?.spaceId ?? ''), p ?? {}))
      } catch (e) {
        ack?.({ ok: false, error: e instanceof Error ? e.message : String(e) })
      }
    },
  )

  socket.on(
    'space_patch_data',
    async (p: { spaceId?: string; patch?: Record<string, unknown> }, ack?: (r: unknown) => void) => {
      try {
        ack?.(
          await stage4.updateSpace(userId ?? null, String(p?.spaceId ?? ''), {
            data: p?.patch && typeof p.patch === 'object' ? p.patch : {},
            mergeData: true,
          }),
        )
      } catch (e) {
        ack?.({ ok: false, error: e instanceof Error ? e.message : String(e) })
      }
    },
  )

  socket.on('space_delete', async (p: { spaceId?: string }, ack?: (r: { ok: boolean }) => void) => {
    try {
      ack?.({ ok: await stage4.deleteSpace(userId ?? null, String(p?.spaceId ?? '')) })
    } catch {
      ack?.({ ok: false })
    }
  })

  socket.on(
    'space_action',
    async (
      p: { spaceId?: string; action?: string; payload?: Record<string, unknown>; prompt?: string },
      ack?: (r: unknown) => void,
    ) => {
      try {
        ack?.(await stage4.submitSpaceAction(userId ?? null, String(p?.spaceId ?? ''), p ?? {}))
      } catch (e) {
        ack?.({ ok: false, error: e instanceof Error ? e.message : String(e) })
      }
    },
  )

  socket.on('space_runs', async (p: { spaceId?: string }, ack?: (r: unknown) => void) => {
    try {
      const detail = await stage4.getSpaceDetail(userId ?? null, String(p?.spaceId ?? ''))
      if (!detail) return ack?.({ ok: false, code: 'not_found', runs: [] })
      ack?.({ ok: true, runs: detail.runs })
    } catch (e) {
      ack?.({ ok: false, runs: [], error: e instanceof Error ? e.message : String(e) })
    }
  })

  // ── Stage 4：定时任务 + 条件型 Hook Socket API ────────────────────────
  socket.on('schedule_list', async (_: unknown, ack?: (r: unknown) => void) => {
    const cb = typeof _ === 'function' ? (_ as (r: unknown) => void) : ack
    try {
      const [tasks, runs] = await Promise.all([
        stage4.listScheduledTasks(userId ?? null),
        stage4.listScheduledRuns(userId ?? null, undefined, 40),
      ])
      cb?.({ ok: true, tasks, runs })
    } catch (e) {
      cb?.({ ok: false, tasks: [], runs: [], error: e instanceof Error ? e.message : String(e) })
    }
  })

  socket.on(
    'schedule_create',
    async (
      p: {
        title?: string
        kind?: 'cron' | 'hook'
        scheduleExpr?: string
        timezone?: string
        prompt?: string
        checkScript?: string
        verifyScript?: string
        status?: 'active' | 'paused'
      },
      ack?: (r: unknown) => void,
    ) => {
      try {
        ack?.(await stage4.createScheduledTask(userId ?? null, p ?? {}))
      } catch (e) {
        ack?.({ ok: false, error: e instanceof Error ? e.message : String(e) })
      }
    },
  )

  socket.on(
    'schedule_update',
    async (
      p: {
        taskId?: string
        title?: string
        scheduleExpr?: string
        timezone?: string
        prompt?: string
        checkScript?: string | null
        verifyScript?: string | null
        status?: 'active' | 'paused'
      },
      ack?: (r: unknown) => void,
    ) => {
      try {
        ack?.(await stage4.updateScheduledTask(userId ?? null, String(p?.taskId ?? ''), p ?? {}))
      } catch (e) {
        ack?.({ ok: false, error: e instanceof Error ? e.message : String(e) })
      }
    },
  )

  socket.on('schedule_delete', async (p: { taskId?: string }, ack?: (r: { ok: boolean }) => void) => {
    try {
      ack?.({ ok: await stage4.deleteScheduledTask(userId ?? null, String(p?.taskId ?? '')) })
    } catch {
      ack?.({ ok: false })
    }
  })

  socket.on(
    'schedule_run_now',
    async (p: { taskId?: string; forceWake?: boolean }, ack?: (r: unknown) => void) => {
      try {
        ack?.(await stage4.runScheduledTaskNow(userId ?? null, String(p?.taskId ?? ''), { forceWake: p?.forceWake === true }))
      } catch (e) {
        ack?.({ ok: false, error: e instanceof Error ? e.message : String(e) })
      }
    },
  )

  socket.on(
    'schedule_runs',
    async (p?: { taskId?: string; limit?: number }, ack?: (r: unknown) => void) => {
      try {
        const runs = await stage4.listScheduledRuns(userId ?? null, p?.taskId, p?.limit ?? 30)
        ack?.({ ok: true, runs })
      } catch (e) {
        ack?.({ ok: false, runs: [], error: e instanceof Error ? e.message : String(e) })
      }
    },
  )

  commercial.registerSocketHandlers(socket, userId)
})

type Attachment = NonNullable<ChatEvent['attachments']>[number]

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

async function deliverMessage(
  sessionId: string,
  text: string,
  echoChat = true,
  attachments?: Attachment[],
  precomputedHandoffs?: ChatEvent[],
  sinceEpoch?: number,
  queuedAt = Date.now(),
): Promise<void> {
  const cancelEpoch = sinceEpoch ?? abortTracker.epoch(sessionId)
  if (abortTracker.isAborted(sessionId, cancelEpoch)) return

  const session = await store.getSession(sessionId)
  if (!session || abortTracker.isAborted(sessionId, cancelEpoch)) return
  const owner = (await store.sessionOwner(sessionId)) ?? undefined
  touchSession(sessionId)

  const shouldAutoTitle =
    echoChat &&
    MAIN_SIDE_CHAT &&
    session.kind === 'side' &&
    session.title === DEFAULT_SIDE_TITLE
  const initialFallbackTitle = text.slice(0, 40)
  const wasArchived = session.archived === true

  // 主聊天在发给 pi 前自动带入上次用户发言之后新收到的旁聊摘要/主动汇报
  const handoffs =
    precomputedHandoffs ??
    (echoChat && MAIN_SIDE_CHAT && session.kind === 'main'
      ? store.recentHandoffs
        ? await store.recentHandoffs(sessionId)
        : collectUnseenMainHandoffs(await store.eventsSince(sessionId))
      : [])
  if (abortTracker.isAborted(sessionId, cancelEpoch)) return

  const direct =
    learning &&
    !owner &&
    echoChat &&
    session.kind === 'side' &&
    !attachments?.length &&
    !precomputedHandoffs &&
    !handoffs.length &&
    !jobRegistry.isActive(sessionId) &&
    !isAgentRunning(sessionId)
  let jobId: string | undefined
  if (echoChat) {
    if (STEER_CONTROL_PLANE) {
      const job = jobRegistry.startJob(sessionId, text, owner)
      jobId = job.jobId
      emitJobSnapshot(sessionId, job)
    }
    const eventId = nid()
    insights?.begin(userSandboxKey(owner), sessionId, session.kind ?? 'side', eventId, queuedAt, handoffs.length)
    emit(sessionId, {
      id: eventId,
      type: 'chat',
      timestamp: Date.now(),
      sender: 'user',
      messageType: 'text',
      content: text,
      attachments,
      ...(jobId ? { jobId } : {}),
    })
    if (wasArchived) {
      const refreshed = await store.getSession(sessionId)
      if (refreshed) emitSessionUpdated(owner, refreshed)
    }
  }

  const isCancelled = () => abortTracker.isAborted(sessionId, cancelEpoch, jobId)
  let promptText = withMainHandoffContext(withAttachmentNote(text, attachments), handoffs)
  if (shipEnabled && !precomputedHandoffs && publishTarget(text) === 'ship') promptText += shipHint
  // Benchmark experiment, opt-in on open servers only. No changes to stored messages.
  if (process.env.CASSIA_HTML_DELIVERY === '1' && echoChat && !owner
    && !precomputedHandoffs && !attachments?.length && !handoffs.length) {
    promptText += deliveryHint(text)
    if (/(?:制作|生成|交付|创建|做|create|make|generate|build).{0,80}(?:pptx?|powerpoint|幻灯片|演示文稿)/i.test(text))
      promptText += '\n交付演示文稿后，请给出实际文件的相对路径 Markdown 链接供右栏预览，例如 [预览](deck.pptx)。'
  }
  if (direct && learning && insights?.measuring(sessionId)) {
    const hit = await learning.execute(sessionId, text, isCancelled).catch(() => undefined)
    if (isCancelled()) {
      abortTracker.clearJob(jobId)
      return
    }
    if (hit) {
      insights.policy(sessionId, hit.version, hit.at)
      const actionId = nid()
      emit(sessionId, { id: nid(), type: 'statusUpdate', timestamp: hit.at, agentStatus: 'running' })
      for (const status of ['running', 'success'] as const) {
        const done = status === 'success'
        const payload = { args: hit.args, ...(done ? { output: JSON.stringify(hit.output) } : {}) }
        emit(sessionId, {
          id: nid(),
          actionId,
          type: 'toolUsed',
          tool: 'other',
          status,
          timestamp: done ? hit.end : hit.at,
          durationMs: done ? hit.end - hit.at : undefined,
          message: { action: 'cassia_insights' },
          detail: { other: { action: 'cassia_insights', payload } },
        })
      }
      emit(sessionId, {
        id: nid(),
        type: 'chat',
        sender: 'assistant',
        timestamp: Date.now(),
        messageType: 'text',
        content: hit.answer,
        jobId,
      })
      emitJobSnapshot(sessionId, jobRegistry.finishJob(sessionId, 'completed', '任务已完成'))
      emit(sessionId, {
        id: nid(),
        type: 'statusUpdate',
        timestamp: Date.now(),
        agentStatus: 'stopped',
        brief: '任务已完成',
      })
      if (lastSummary.size >= 128) lastSummary.delete(lastSummary.keys().next().value!)
      lastSummary.set(sessionId, JSON.stringify({ args: hit.args, result: hit.output, answer: hit.answer }))
      return
    }
  }
  const previous = lastSummary.get(sessionId)
  if (echoChat && previous) {
    promptText =
      '[上一轮 cassia_insights 历史快照，answer 是原样显示的回答。若用户要求重复，保留原文与间隔。] ' +
      previous +
      '\n' +
      promptText
    lastSummary.delete(sessionId)
  }

  try {
    // 准备阶段与抢占式 abort 竞速：点击停止立即解除队列占用，绝不等 ensureRuntime 返回后再发 prompt
    const rt = await abortTracker.race(sessionId, cancelEpoch, jobId, ensureRuntime(sessionId))
    if (rt.aborted || isCancelled()) {
      abortTracker.clearJob(jobId)
      return
    }
    const { bridge } = rt.value
    const sent = await waitAndSend(
      bridge,
      () => {
        if (isCancelled()) return false
        const ok = bridge?.prompt(promptText, insights?.measuring(sessionId)) ?? false
        if (ok) {
          insights?.ready(sessionId)
          const report = lastPromptAssembly.get(sessionId)
          if (report) insights?.context(sessionId,report)
        }
        return ok
      },
      30,
      isCancelled,
    )
    if (isCancelled()) {
      abortTracker.clearJob(jobId)
      return
    }
    if (sent && shouldAutoTitle) {
      // 异步生成旁聊短标题，不阻塞当前对话轮次
      void triggerAsyncSideTitle(sessionId, owner, text, initialFallbackTitle)
    }
    if (echoChat) {
      // 不阻塞统一事件队列：后台看守 agent_start / 死窗补投 / abort 取消，
      // 确保 steer / approval_decision / abort 毫秒级响应。
      void watchPromptDelivery(sessionId, jobId, cancelEpoch, text, attachments, handoffs)
    }
  } catch (e) {
    if (isCancelled()) {
      abortTracker.clearJob(jobId)
      return
    }
    if (STEER_CONTROL_PLANE) {
      emitJobSnapshot(sessionId, jobRegistry.finishJob(sessionId, 'failed', '计算环境启动失败'))
    }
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

async function watchPromptDelivery(
  sessionId: string,
  jobId: string | undefined,
  cancelEpoch: number,
  text: string,
  attachments: Attachment[] | undefined,
  handoffs: ChatEvent[],
): Promise<void> {
  try {
    const verdict = await Promise.race([
      waitAgentStart(sessionId, 75_000).then((ok) => (ok ? ('started' as const) : ('timeout' as const))),
      waitDormant(sessionId, 75_000).then((ok) => (ok ? ('dormant' as const) : ('timeout' as const))),
      abortTracker
        .waitAbort(sessionId, cancelEpoch, jobId, 75_000)
        .then((ok) => (ok ? ('aborted' as const) : ('timeout' as const))),
    ])
    if (verdict === 'aborted' || abortTracker.isAborted(sessionId, cancelEpoch, jobId)) {
      abortTracker.clearJob(jobId)
      return
    }
    if (verdict === 'dormant') {
      console.warn(`[${sessionId}] prompt 疑似进死窗，补投一次`)
      await deliverMessage(sessionId, text, false, attachments, handoffs, cancelEpoch)
      return
    }
    if (verdict !== 'started') {
      throw new Error('agent 未响应（prompt 已发出但 75s 无动静）')
    }
  } catch (e) {
    if (abortTracker.isAborted(sessionId, cancelEpoch, jobId)) {
      abortTracker.clearJob(jobId)
      return
    }
    if (STEER_CONTROL_PLANE) {
      emitJobSnapshot(sessionId, jobRegistry.finishJob(sessionId, 'failed', 'Agent 未响应'))
    }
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

function waitDormant(sessionId: string, ms: number): Promise<boolean> {
  const isDormantNow = SHARED_SANDBOX
    ? (!sessionRuntimes.has(sessionId) || !!sessionRuntimes.get(sessionId)?.sandbox.dormant)
    : (!legacyLive.has(sessionId) || !!legacyLive.get(sessionId)?.dormant)
  if (isDormantNow) return Promise.resolve(true)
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

async function waitAndSend(
  bridge: RuntimeBridge | null,
  send: () => boolean,
  tries = 30,
  isCancelled?: () => boolean,
): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    if (isCancelled?.()) return false
    if (send()) return true
    if (isCancelled?.()) return false
    // A loopback handshake usually finishes in milliseconds. Retry as soon as attach is sent.
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, 500)
      function done() {
        clearTimeout(timer)
        bridge?.off('open', done)
        resolve()
      }
      if (LOCAL_DESKTOP) bridge?.once('open', done)
    })
  }
  return false
}

http.listen(PORT, () => {
  console.log(
    `socket-server on :${PORT}  model=${MODEL}  sharedSandbox=${SHARED_SANDBOX ? 'on' : 'off'}  mainSideChat=${MAIN_SIDE_CHAT ? 'on' : 'off'}  steer=${STEER_CONTROL_PLANE ? 'on' : 'off'}  approval=${APPROVAL_GATE ? 'on' : 'off'}  memory=${MEMORY_FILES_ENABLED ? 'on' : 'off'}  spaces=${SPACES_ENABLED ? 'on' : 'off'}  scheduler=${SCHEDULER_ENABLED ? 'on' : 'off'}  pipeline=${PROMPT_PIPELINE_ENABLED ? 'on' : 'off'}`,
  )
  commercial.logStartup()
  const runtime = PROVIDER === 'cloud' ? `e2b (template=${TEMPLATE})` : PROVIDER
  console.log('runtime:', runtime)
  const fmtHours = (ms: number) => (ms ? `~${Math.round(ms * 100 / 3600000) / 100}h` : 'off')
  console.log('配置:', JSON.stringify({
    model: MODEL,
    provider: process.env.PI_PROVIDER ?? '(从模型前缀解析)',
    anthropicBaseUrl: ANTHROPIC_BASE_URL_LOG,
    sharedSandbox: SHARED_SANDBOX ? 'on' : 'off',
    mainSideChat: MAIN_SIDE_CHAT ? 'on' : 'off',
    steerControlPlane: STEER_CONTROL_PLANE ? 'on' : 'off',
    approvalGate: APPROVAL_GATE ? 'on' : 'off',
    approvalTimeoutMs: APPROVAL_TIMEOUT_MS,
    memoryFiles: MEMORY_FILES_ENABLED ? 'on' : 'off',
    spaces: SPACES_ENABLED ? 'on' : 'off',
    scheduler: SCHEDULER_ENABLED ? 'on' : 'off',
    browserGuard: BROWSER_GUARD ? 'on' : 'off',
    autoTitle: AUTO_TITLE ? 'on' : 'off',
    runtime,
    domain: PROVIDER !== 'cloud' ? undefined : process.env.E2B_DOMAIN || 'e2b.app',
    idle: fmtHours(IDLE_MS),
    stuck: fmtHours(STUCK_RUN_MS),
    hardTimeout: fmtHours(HARD_TIMEOUT_MS),
    disconnectGrace: DISCONNECT_GRACE_MS ? `~${Math.round(DISCONNECT_GRACE_MS / 60_0) / 100}min` : 'off',
    credit: commercial.enabled ? 'on' : 'off',
    auth: commercial.enabled ? 'on' : 'off',
    modelRelay: true,
  }))
})

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, async () => {
    stage4.stopScheduler()
    if (SHARED_SANDBOX) {
      // 关机不杀也不 pause 云端沙箱，但在 DB 中把 active_since 结算并清零（status='paused'），
      // 避免把控制面离线停机窗口错误累加进用户沙箱运行时长；重启 reconnect 后重新起算。
      await Promise.allSettled(
        [...userSandboxes.values()].filter((u) => !u.dormant).map((u) => flushUserRuntime(u, 'paused')),
      )
      for (const sr of sessionRuntimes.values()) sr.bridge?.close()
    } else {
      for (const l of legacyLive.values()) l.bridge?.close()
    }
    await store.close().catch(() => {})
    process.exit(0)
  })
}
