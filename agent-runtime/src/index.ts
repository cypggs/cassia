import { randomBytes, createPublicKey, verify } from 'node:crypto'
import { childEnvironment } from './child-env.js'
import { deliverModelFrame, disconnectModel, modelServer } from './model-relay.js'
import { createServer } from 'node:http'
import { chmodSync, existsSync, readFileSync, mkdirSync, readdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { WebSocketServer, type WebSocket } from 'ws'
import * as pty from 'node-pty'
import {
  DEFAULT_APPROVAL_TIMEOUT_MS,
  isMemoryFileName,
  nid,
  sanitizeForDisplay,
  type AgentEvent,
  type ApprovalSpec,
  type SessionKind,
} from '@cassia/shared'
import { FileConflictTracker } from './file-guard.js'
import { SessionLogBuffer } from './log-buffer.js'
import { PiClient, type PiEvent } from './pi-client.js'
import {
  assembleSpawnPrompt,
  fullAssemblyText,
  reportOf,
  type PromptAssemblyReport,
} from './prompt-assembly.js'
import { buildSystemPrompt, seedMemoryTemplatesIfNeeded } from './session-prompt.js'
import { canPark, checkpoint, matches, type Checkpoint, type PiState } from './idle.js'
import { Revision } from './steer-turn.js'
import { Translator } from './translate.js'

/**
 * agent-runtime —— 跑在沙箱里（也可以跑在本机）的那一层。
 *
 * 职责：驱动 pi、把 pi 的事件翻译成平台事件、承载审批/记忆/并发写扩展并把控制帧推给控制面。
 *
 * 上行（控制面 → runtime）：
 *   {type:'attach', sessionId, model?, proof?, token?, sharedSandbox?, userId?, sessionKind?,
 *    approvalGate?, memoryFiles?, steerControlPlane?, approvalTimeoutMs?}
 *   {type:'prompt', text}
 *   {type:'steer', text, steerId?}
 *   {type:'abort'}
 *   {type:'approval_decision', approvalId, decision, specHash, reason?}
 *   {type:'bash', command}
 *   {type:'console_start'|'console_input'|'console_resize'|'console_close'}
 *   {type:'session_close'}
 * 下行（runtime → 控制面）：
 *   {type:'event', event: AgentEvent}
 *   {type:'steer_ack', steerId, ok, disposition?}
 *   {type:'approval_request', approvalId, toolCallId, spec, timeoutMs}
 *   {type:'approval_result', approvalId, specHash, toolCallId, outcome, summary?}
 *   {type:'approval_circuit_broken', approvalId, toolCallId, spec, reason}
 *   {type:'memory_file_changed', file}
 *   {type:'console', data}  {type:'console_exit', code}
 */

process.umask(0o077)
const PORT = Number(process.env.PORT ?? 8330)
const WORKSPACE_ROOT = process.env.WORKSPACE ?? process.cwd()
/** 沙箱镜像里由 Dockerfile 注入 `/home/user`；本机开发未设时按 userId 落 WORKSPACE/shared/<userKey> */
const SANDBOX_SHARED_HOME =
  process.env.CASSIA_SHARED_HOME || (WORKSPACE_ROOT === '/home/user/workspace' ? homedir() : undefined)
const MODEL = process.env.PI_MODEL ?? 'deepseek/deepseek-flash'
const THINKING = process.env.PI_THINKING ?? 'off'
/** pi 工具集增量调整(逗号分隔,如 "+codemode")。默认空 = pi 默认工具 */
const TOOLS_ADJUST = (process.env.PI_TOOLS_ADJUST ?? '').split(',').map((s) => s.trim()).filter(Boolean)
/** 日志回传开关（CAS-281 Stage 5）：默认开启；设 LOG_SHIPPING=0 停止向控制面推送 */
const LOG_SHIPPING = process.env.LOG_SHIPPING !== '0'
/** Stage 6 宪法分层 + Prompt 组装流水线：默认开启；设 CASSIA_PROMPT_PIPELINE=0 回旧组装 */
const PROMPT_PIPELINE = process.env.CASSIA_PROMPT_PIPELINE !== '0'
/** 推送批次间隔：1s 一批，防刷屏 */
const LOG_FLUSH_MS = 1_000

const APPROVAL_GUARD_EXTENSION = fileURLToPath(new URL('../pi-extension/approval-guard.ts', import.meta.url))
const MEMORY_CONTEXT_EXTENSION = fileURLToPath(new URL('../pi-extension/memory-context.ts', import.meta.url))
const SPACE_TOOLS_EXTENSION = fileURLToPath(new URL('../pi-extension/space-tools.ts', import.meta.url))
const SCHEDULE_TOOLS_EXTENSION = fileURLToPath(new URL('../pi-extension/schedule-tools.ts', import.meta.url))
const BROWSER_GUARD_EXTENSION = fileURLToPath(new URL('../pi-extension/browser-guard.ts', import.meta.url))
const VAULT_TOOLS_EXTENSION = fileURLToPath(new URL('../pi-extension/vault-tools.ts', import.meta.url))
const SHELL_EXTENSION = fileURLToPath(new URL('../pi-extension/persistent-shell.ts', import.meta.url))
const PLAN_EXTENSION = fileURLToPath(new URL('../pi-extension/plan.ts', import.meta.url))
const FILE_GUARD_EXTENSION = fileURLToPath(new URL('../pi-extension/file-guard.ts', import.meta.url))
const BASE_EXTENSIONS = [SHELL_EXTENSION, PLAN_EXTENSION].filter(existsSync)

const MCP_CONFIG = join(homedir(), '.pi/agent/mcp.json')

interface PendingApprovalEntry {
  approvalId: string
  rpcReqId: string
  toolCallId: string
  specHash: string
}

interface PendingToolRpcEntry {
  callId: string
  rpcReqId: string
  tool: string
}

interface Agent {
  relayCap?: string
  pi: PiClient
  translator: Translator
  clients: Set<WebSocket>
  /** 重建 pi 要用的原始配置（首次 attach 及配置变更重连时更新） */
  opts: AttachOpts
  /** 决定 pi 进程形态的配置签名（开关/超时/模型/模式任一变化即安全重建 pi） */
  configKey: string
  /** 解析后的工作目录（共享模式 = home 或 WORKSPACE/shared/<userKey>；旧模式 = WORKSPACE/<sid>） */
  cwd: string
  /** 共享模式下的会话落盘隔离目录（传给 pi --session-dir） */
  sessionDir?: string
  /** pi RPC 及必选扩展（含 approval-guard）已就绪，可安全接收 prompt/steer */
  ready: boolean
  /** approval-guard 扩展已在 session_start 上报 ready */
  approvalGuardReady: boolean
  /** approvalGate 开启但扩展缺失或加载报错 → fail-closed 拒接所有任务 */
  approvalGuardBroken: boolean
  /** 自愈或配置热重建进行中 —— 看门狗和 exit 处理器都别重复触发 */
  reviving: boolean
  /** 单调代际号：防止旧 pi 的退出或过期重建回调覆盖最新配置 */
  reconfigGen: number
  /** 会话已被主动关闭（delete_session）—— exit 时禁止触发自愈 */
  disposed: boolean
  /** 启动/重建/自愈窗口里收到的消息 —— 暂存，待新 pi 与扩展就绪后再放行 */
  pendingMsgs: Array<{ type: 'prompt' | 'steer' | 'bash'; text: string; steerId?: string }>
  /** 自愈尝试时间戳（限频：10 分钟内最多 3 次，防死亡循环） */
  reviveLog: number[]
  /** 正在执行中的文件写/读工具调用，供 FileConflictTracker 在 tool_execution_end 结算 */
  activeFileTools: Map<string, { kind: 'read' | 'write'; path: string }>
  /** 等待审批决议的挂起 tool_call（approvalId -> RPC request 信息，单次消费） */
  pendingApprovals: Map<string, PendingApprovalEntry>
  /** 等待控制面返回的 Stage 4 工具 RPC（callId -> pi extension_ui_request id） */
  pendingToolRpcs: Map<string, PendingToolRpcEntry>
  /** pi 当前是否处于运行中（agent_start → agent_settled），用于消除 steer 边界竞态 */
  running: boolean
  measure?: boolean
  /** 会话级日志环形缓冲（pi stderr + runtime 生命周期，回传控制面排障用） */
  logBuffer: SessionLogBuffer
  /** 若 steer 在本轮即将结束的毫秒级窗口到达并滞留在 pi 队列，settled 后自动升格为新 prompt */
  unconsumedSteers: { text: string }[]
  revision?: Revision
  lastUse: number
  parked?: Checkpoint
  pinned?: boolean
  stopping?: Promise<boolean>
  retryStartup?: boolean
  /** Stage 6：组装流水线最近一次结果（prompt_get 出口 + 审计） */
  lastAssemblyText?: string
  lastAssemblyReport?: PromptAssemblyReport
}

/** attach 时控制面可以带的会话级配置 */
interface AttachOpts {
  model?: string
  sharedSandbox?: boolean
  userId?: string
  /** 会话语义类型：main（主聊天，注入记忆/人格文件）| side（轻量隔离旁聊） */
  sessionKind?: SessionKind
  insights?: boolean
  /** Stage 3 feature flags */
  approvalGate?: boolean
  memoryFiles?: boolean
  steerControlPlane?: boolean
  approvalTimeoutMs?: number
  /** Stage 4 feature flags */
  spacesEnabled?: boolean
  schedulerEnabled?: boolean
  /** Stage 5：浏览器登录墙检测上报开关 */
  browserGuard?: boolean
  /** Stage 5：凭据保险箱工具开关 */
  vaultEnabled?: boolean
  /** Stage 6：宪法分层 + Prompt 组装流水线开关（控制面 attach 下发；env CASSIA_PROMPT_PIPELINE=0 全局回旧路径） */
  promptPipeline?: boolean
}

const agents = new Map<string, Agent>()
const idleMs = Number(process.env.CASSIA_PI_IDLE_MS ?? 0)
const idleEnabled = Number.isFinite(idleMs) && idleMs >= 1000
const fileGuard = new FileConflictTracker()

function sanitizeUserKey(raw?: string): string {
  const clean = (raw ?? 'default').replace(/[^a-zA-Z0-9._-]/g, '_')
  return clean || 'default'
}

function resolveWorkDir(sessionId: string, opts: AttachOpts): string {
  if (!opts.sharedSandbox) return join(WORKSPACE_ROOT, sessionId)
  if (SANDBOX_SHARED_HOME) return SANDBOX_SHARED_HOME
  return join(WORKSPACE_ROOT, 'shared', sanitizeUserKey(opts.userId))
}

function resolveSessionDir(sessionId: string, opts: AttachOpts): string | undefined {
  if (!opts.sharedSandbox) return undefined
  const safeSid = sanitizeUserKey(sessionId)
  if (SANDBOX_SHARED_HOME) return join(homedir(), '.pi/agent/cassia-sessions', safeSid)
  return join(WORKSPACE_ROOT, '.cassia-sessions', safeSid)
}

function broadcastFrame(sessionId: string, frame: Record<string, unknown>): void {
  const a = agents.get(sessionId)
  if (!a) return
  const raw = JSON.stringify(frame)
  for (const ws of a.clients) {
    if (ws.readyState === ws.OPEN) ws.send(raw)
  }
}

function broadcast(sessionId: string, event: AgentEvent): void {
  broadcastFrame(sessionId, { type: 'event', event })
}

// ── Console：用户独立 shell ────────────────────────────────────────────

const consoles = new Map<string, pty.IPty>()

try {
  const pkgDir = dirname(createRequire(import.meta.url).resolve('node-pty/package.json'))
  for (const dir of ['build/Release', `prebuilds/${process.platform}-${process.arch}`]) {
    try {
      chmodSync(join(pkgDir, dir, 'spawn-helper'), 0o755)
    } catch { /* 该布局下没有这个文件就跳过 */ }
  }
} catch { /* 解析不到 node-pty 包路径也不挡 runtime 启动 */ }

function broadcastConsole(sessionId: string, frame: Record<string, unknown>): void {
  broadcastFrame(sessionId, frame)
}

function consoleStart(sessionId: string, cols: number, rows: number): void {
  const existing = consoles.get(sessionId)
  if (existing) {
    try {
      existing.resize(Math.max(cols, 2), Math.max(rows, 2))
    } catch { /* PTY 正在退出 */ }
    return
  }
  const agent = agents.get(sessionId)
  const cwd = agent?.cwd ?? join(WORKSPACE_ROOT, sessionId)
  mkdirSync(cwd, { recursive: true })
  const shell = pty.spawn('/bin/bash', [], {
    name: 'xterm-256color',
    cols: Math.max(cols, 2),
    rows: Math.max(rows, 2),
    cwd,
    env: childEnvironment({ TERM: 'xterm-256color' }),
  })
  consoles.set(sessionId, shell)
  shell.onData((data) => broadcastConsole(sessionId, { type: 'console', data }))
  shell.onExit(({ exitCode }) => {
    if (consoles.get(sessionId) === shell) consoles.delete(sessionId)
    broadcastConsole(sessionId, { type: 'console_exit', code: exitCode })
  })
}

function runtimeConfigKey(opts: AttachOpts): string {
  return JSON.stringify({
    approvalGate: opts.approvalGate !== false,
    memoryFiles: opts.memoryFiles !== false,
    spacesEnabled: opts.spacesEnabled !== false,
    schedulerEnabled: opts.schedulerEnabled !== false,
    browserGuard: opts.browserGuard !== false,
    vaultEnabled: opts.vaultEnabled !== false,
    insights: opts.insights === true,
    promptPipeline: opts.promptPipeline !== false,
    approvalTimeoutMs: opts.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS,
    sharedSandbox: !!opts.sharedSandbox,
    sessionKind: opts.sessionKind ?? '',
    model: opts.model ?? MODEL,
  })
}

function promptPipelineAvailable(agent: Agent): boolean {
  return PROMPT_PIPELINE && agent.opts.promptPipeline !== false
}

function sendFrame(ws: WebSocket, frame: Record<string, unknown>): void {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame))
}

function getAgent(sessionId: string, opts?: AttachOpts): Agent {
  const existing = agents.get(sessionId)
  if (existing) return existing

  const initOpts = opts ?? {}
  const cwd = resolveWorkDir(sessionId, initOpts)
  const sessionDir = resolveSessionDir(sessionId, initOpts)
  const agent: Agent = {
    pi: null as unknown as PiClient, // spawnPi 立刻填上
    translator: new Translator(),
    clients: new Set(),
    opts: initOpts,
    configKey: runtimeConfigKey(initOpts),
    cwd,
    sessionDir,
    ready: false,
    approvalGuardReady: false,
    approvalGuardBroken: false,
    reviving: true,
    reconfigGen: 1,
    disposed: false,
    pendingMsgs: [],
    reviveLog: [],
    activeFileTools: new Map(),
    pendingApprovals: new Map(),
    pendingToolRpcs: new Map(),
    running: false,
    unconsumedSteers: [],
    lastUse: Date.now(),
    logBuffer: new SessionLogBuffer(Number(process.env.LOG_BUFFER_LINES ?? 500)),
  }
  // One-time operator handover in a root-owned tmpfs. Never infer a file from directory order.
  const dir = process.env.CASSIA_PI_HANDOVER_DIR
  if (dir && sessionDir && idleEnabled && /^[a-zA-Z0-9_-]{22}$/.test(sessionId)) {
    const entry = join(dir, sessionId)
    if (existsSync(entry)) {
      const saved: Checkpoint = JSON.parse(readFileSync(entry, 'utf8'))
      agent.pi = new PiClient({ cwd }) // dormant, no child until wake()
      agent.parked = saved
      agent.reviving = false
      agents.set(sessionId, agent)
      return agent
    }
  }
  agents.set(sessionId, agent)
  spawnPi(sessionId, agent)
  void finalizePiStartup(sessionId, agent, agent.pi, agent.reconfigGen, { restarted: false })
  return agent
}

function attachClient(sessionId: string, opts: AttachOpts, ws: WebSocket): Agent {
  const existing = agents.get(sessionId)
  if (!existing) {
    const created = getAgent(sessionId, opts)
    created.clients.add(ws)
    return created
  }

  if (existing.opts.userId !== opts.userId || !!existing.opts.sharedSandbox !== !!opts.sharedSandbox) {
    ws.close(4401, 'session scope mismatch')
    return existing
  }
  existing.clients.add(ws)
  const nextKey = runtimeConfigKey(opts)
  if (existing.parked) {
    existing.opts = opts
    existing.configKey = nextKey
    return existing
  }
  if (nextKey !== existing.configKey) {
    console.log(`[session ${sessionId}] attach 配置变更，安全重建 pi: ${existing.configKey} -> ${nextKey}`)
    void reconfigureAgent(sessionId, existing, opts)
    return existing
  }

  if (existing.approvalGuardBroken) {
    sendFrame(ws, {
      type: 'attach_ready',
      sessionId,
      ok: false,
      restarted: false,
      configKey: existing.configKey,
      error: 'approval_guard_not_ready',
    })
  } else if (existing.ready && !existing.reviving) {
    // A replacement controller has an empty prompt cache. A warm Pi will not
    // emit another ready event, so replay the assembly report to this client.
    if (existing.lastAssemblyReport) {
      sendFrame(ws, { type: 'prompt_assembly', report: existing.lastAssemblyReport })
    }
    sendFrame(ws, {
      type: 'attach_ready',
      sessionId,
      ok: true,
      restarted: false,
      configKey: existing.configKey,
    })
  }
  return existing
}

function waitPiExit(pi: PiClient, timeoutMs = 2_000): Promise<void> {
  return new Promise((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      pi.off('exit', finish)
      resolve()
    }
    const timer = setTimeout(finish, timeoutMs)
    pi.once('exit', finish)
  })
}

function dispatchLiveSteer(sessionId: string, agent: Agent, text: string, steerId?: string): void {
  if (!agent.running) {
    try {
      agent.pi.prompt(text)
      if (steerId) broadcastFrame(sessionId, { type: 'steer_ack', steerId, ok: true, disposition: 'promoted_to_prompt' })
    } catch (e) {
      console.warn(`[pi ${sessionId}] steer→prompt 失败（暂存等自愈）:`, e instanceof Error ? e.message : e)
      agent.pendingMsgs.push({ type: 'prompt', text })
      if (steerId) broadcastFrame(sessionId, { type: 'steer_ack', steerId, ok: false, disposition: 'error' })
    }
    return
  }
  const { pi, revision } = agent
  const ticket = { text }
  revision?.requested(ticket)
  agent.unconsumedSteers.push(ticket)
  const rejected = () => {
    if (agent.pi !== pi || agent.disposed) return
    const index = agent.unconsumedSteers.indexOf(ticket)
    if (index >= 0) agent.unconsumedSteers.splice(index, 1)
    const prior = revision?.rejected(ticket)
    if (prior) broadcast(sessionId, prior)
  }
  void pi
    .steerWithAck(text, 10_000)
    .then((resp) => {
      const disposition = (resp.data as { disposition?: string } | undefined)?.disposition
      if (!resp.success || disposition === 'handled') rejected()
      if (steerId) {
        broadcastFrame(sessionId, {
          type: 'steer_ack',
          steerId,
          ok: resp.success === true,
          disposition: disposition ?? (resp.success ? 'queued' : 'failed'),
        })
      }
    })
    .catch((e) => {
      rejected()
      console.warn(`[pi ${sessionId}] steer 失败:`, e instanceof Error ? e.message : e)
      if (steerId) broadcastFrame(sessionId, { type: 'steer_ack', steerId, ok: false, disposition: 'error' })
    })
}

function rejectPendingMessages(sessionId: string, agent: Agent, disposition: string, errorBrief?: string): void {
  const dropped = agent.pendingMsgs.splice(0)
  for (const m of dropped) {
    if (m.type === 'steer' && m.steerId) {
      broadcastFrame(sessionId, { type: 'steer_ack', steerId: m.steerId, ok: false, disposition })
    }
  }
  if (errorBrief && dropped.length > 0) {
    broadcast(sessionId, {
      id: `guard-reject-${sessionId}-${Date.now()}`,
      type: 'statusUpdate',
      timestamp: Date.now(),
      agentStatus: 'failed',
      brief: errorBrief,
    })
  }
}

function flushPendingMessages(sessionId: string, agent: Agent): void {
  if (agent.disposed || !agent.ready || agent.reviving || agent.approvalGuardBroken) return
  for (const m of agent.pendingMsgs.splice(0)) {
    try {
      if (m.type === 'prompt') agent.pi.prompt(m.text)
      else if (m.type === 'bash') agent.pi.bash(m.text)
      else dispatchLiveSteer(sessionId, agent, m.text, m.steerId)
    } catch (e) {
      console.error(`[pi ${sessionId}] 补发消息失败:`, e instanceof Error ? e.message : e)
      if (m.type === 'steer' && m.steerId) {
        broadcastFrame(sessionId, { type: 'steer_ack', steerId: m.steerId, ok: false, disposition: 'error' })
      }
    }
  }
}

async function waitForApprovalGuardReady(agent: Agent, pi: PiClient, timeoutMs = 2_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (agent.disposed || agent.pi !== pi || agent.approvalGuardBroken) return false
    if (agent.approvalGuardReady) return true
    await new Promise((r) => setTimeout(r, 40))
  }
  return agent.approvalGuardReady && !agent.approvalGuardBroken
}

async function finalizePiStartup(
  sessionId: string,
  agent: Agent,
  pi: PiClient,
  gen: number,
  opts: { restarted: boolean; sessionFile?: string; resume?: Checkpoint },
): Promise<boolean> {
  const approvalEnabled = agent.opts.approvalGate !== false
  try {
    const initial = await pi.request('get_state', {}, 30_000)
    if (!initial.success || (opts.resume && (!matches(opts.resume, initial.data as PiState) ||
        !agent.sessionDir || checkpoint(agent.sessionDir, opts.resume.file)?.stamp !== opts.resume.stamp)))
      throw Error('Pi did not restore the expected conversation')
    if (agent.disposed || agent.pi !== pi || agent.reconfigGen !== gen) return false

    if (approvalEnabled) {
      const guardOk = await waitForApprovalGuardReady(agent, pi, 2_500)
      if (!guardOk) {
        agent.approvalGuardBroken = true
        agent.ready = false
        agent.reviving = false
        console.error(`[pi ${sessionId}] approval-guard 扩展未就绪（fail-closed 拒接任务）`)
        rejectPendingMessages(sessionId, agent, 'approval_guard_error', '审批扩展未就绪，已拒绝执行')
        broadcastFrame(sessionId, {
          type: 'attach_ready',
          sessionId,
          ok: false,
          restarted: opts.restarted,
          configKey: agent.configKey,
          error: 'approval_guard_not_ready',
        })
        return false
      }
    }

    if (opts.sessionFile) {
      const sw = await pi.switchSession(opts.sessionFile).catch(() => null)
      if (agent.disposed || agent.pi !== pi || agent.reconfigGen !== gen) return false
      if (!sw?.success || (sw.data as { cancelled?: boolean })?.cancelled)
        throw Error('Pi did not restore the selected session')
      if (approvalEnabled) {
        // switch_session 复用同一进程已加载扩展，但仍校验未报扩展错误
        if (agent.approvalGuardBroken) {
          agent.ready = false
          agent.reviving = false
          rejectPendingMessages(sessionId, agent, 'approval_guard_error', '审批扩展异常，已拒绝执行')
          return false
        }
      }
    }

    await pi.setSteeringMode('all').catch(() => {})
    if (agent.disposed || agent.pi !== pi || agent.reconfigGen !== gen) return false

    if (opts.resume) agent.logBuffer.push('runtime', 'Pi 已恢复会话上下文')
    agent.lastUse = Date.now()
    agent.ready = true
    agent.reviving = false
    broadcastFrame(sessionId, {
      type: 'attach_ready',
      sessionId,
      ok: true,
      restarted: opts.restarted,
      configKey: agent.configKey,
    })
    flushPendingMessages(sessionId, agent)
    return true
  } catch (e) {
    if (agent.disposed || agent.pi !== pi || agent.reconfigGen !== gen) return false
    agent.ready = false
    agent.reviving = false
    if (opts.resume) {
      agent.parked = opts.resume
      stopForSleep(agent)
    } else {
      agent.retryStartup = true
    }
    console.error(`[pi ${sessionId}] 启动/重建就绪检查失败:`, e instanceof Error ? e.message : e)
    rejectPendingMessages(sessionId, agent, 'startup_failed', 'Agent 启动失败，请重试')
    broadcastFrame(sessionId, {
      type: 'attach_ready',
      sessionId,
      ok: false,
      restarted: opts.restarted,
      configKey: agent.configKey,
      error: e instanceof Error ? e.message : String(e),
    })
    return false
  }
}

async function reconfigureAgent(sessionId: string, agent: Agent, nextOpts: AttachOpts): Promise<void> {
  if (agent.disposed) return
  const gen = ++agent.reconfigGen
  agent.reviving = true
  agent.ready = false
  agent.approvalGuardReady = false
  agent.approvalGuardBroken = false

  const sessionFile = latestSessionFile(agent.cwd, agent.sessionDir)
  cancelAllPendingApprovals(agent, 'aborted')
  cancelAllPendingToolRpcs(agent, 'reconfiguring')
  agent.running = false
  agent.unconsumedSteers.length = 0

  const oldPi = agent.pi
  const exitWait = oldPi ? waitPiExit(oldPi, 2_000) : Promise.resolve()
  try { oldPi?.abort() } catch { /* ignore */ }
  oldPi?.stop()
  await exitWait
  if (agent.disposed || agents.get(sessionId) !== agent || agent.reconfigGen !== gen) return

  agent.opts = nextOpts
  agent.configKey = runtimeConfigKey(nextOpts)
  agent.cwd = resolveWorkDir(sessionId, nextOpts)
  agent.sessionDir = resolveSessionDir(sessionId, nextOpts)
  agent.translator = new Translator()

  spawnPi(sessionId, agent)
  await finalizePiStartup(sessionId, agent, agent.pi, gen, { restarted: true, sessionFile })
}

function cancelAllPendingApprovals(agent: Agent, reason: string): void {
  for (const [, entry] of agent.pendingApprovals) {
    agent.pi.sendExtensionUiResponse(entry.rpcReqId, {
      value: JSON.stringify({
        approvalId: entry.approvalId,
        decision: 'deny',
        specHash: entry.specHash,
        reason,
      }),
    })
  }
  agent.pendingApprovals.clear()
}

function cancelAllPendingToolRpcs(agent: Agent, reason: string): void {
  for (const [, entry] of agent.pendingToolRpcs) {
    try {
      agent.pi.sendExtensionUiResponse(entry.rpcReqId, {
        value: JSON.stringify({ ok: false, error: reason }),
      })
    } catch { /* pi 已退出 */ }
  }
  agent.pendingToolRpcs.clear()
}

function closeSessionResources(sessionId: string): void {
  const c = consoles.get(sessionId)
  consoles.delete(sessionId)
  if (c) {
    try { c.kill() } catch { /* 已退出 */ }
  }
  fileGuard.onSessionClose(sessionId)
  const agent = agents.get(sessionId)
  if (!agent) return
  agent.disposed = true
  cancelAllPendingApprovals(agent, 'aborted')
  cancelAllPendingToolRpcs(agent, 'session_closed')
  agents.delete(sessionId)
  agent.pi.stop()
  console.log(`[session] closed ${sessionId} (remaining=${agents.size})`)
}

/**
 * 为会话起一个 pi 进程并接好所有线。首次创建和看门狗自愈共用。
 */
function spawnPi(sessionId: string, agent: Agent, resume?: Checkpoint): void {
  mkdirSync(agent.cwd, { recursive: true })
  if (agent.sessionDir) mkdirSync(agent.sessionDir, { recursive: true })

  const memoryEnabled = agent.opts.memoryFiles !== false
  const approvalEnabled = agent.opts.approvalGate !== false
  const spacesEnabled = agent.opts.spacesEnabled !== false
  const schedulerEnabled = agent.opts.schedulerEnabled !== false
  const browserGuard = agent.opts.browserGuard !== false
  const vaultEnabled = agent.opts.vaultEnabled !== false
  // Stage 6：控制面 attach 下发 + 沙箱镜像 env 兜底双开关
  const promptPipeline = PROMPT_PIPELINE && agent.opts.promptPipeline !== false
  agent.approvalGuardReady = false
  agent.approvalGuardBroken = false
  if (agent.opts.sharedSandbox && memoryEnabled) {
    // 旧路径播种保持 Stage 3-5 三文件；新流水线才补种 IDENTITY/AGENTS
    seedMemoryTemplatesIfNeeded(agent.cwd, !promptPipeline)
  }

  // 扩展加载顺序严格：approval-guard 排第一（最先拦截 tool_call，在拿文件锁和执行之前）
  const extensions: string[] = []
  if (approvalEnabled) {
    if (!existsSync(APPROVAL_GUARD_EXTENSION)) {
      agent.approvalGuardBroken = true
      throw new Error(`approval-guard 扩展不存在: ${APPROVAL_GUARD_EXTENSION}`)
    }
    extensions.push(APPROVAL_GUARD_EXTENSION)
  }
  // memory-context 始终加载：开启时做热重载与临时增量注入；关闭时负责剥离旧 JSONL 残留记忆通知
  if (existsSync(MEMORY_CONTEXT_EXTENSION)) {
    extensions.push(MEMORY_CONTEXT_EXTENSION)
  }
  extensions.push(...BASE_EXTENSIONS)
  if (process.env.CASSIA_WEB_SEARCH === '1') {
    const search = fileURLToPath(new URL('../pi-extension/search.ts', import.meta.url))
    if (existsSync(search) && existsSync(new URL('../search/providers.mjs', import.meta.url))) extensions.push(search)
  }
  const insights = fileURLToPath(new URL('../pi-extension/insights.ts', import.meta.url))
  if (agent.opts.insights && existsSync(insights)) extensions.push(insights)
  if (spacesEnabled && existsSync(SPACE_TOOLS_EXTENSION)) {
    extensions.push(SPACE_TOOLS_EXTENSION)
  }
  if (schedulerEnabled && existsSync(SCHEDULE_TOOLS_EXTENSION)) {
    extensions.push(SCHEDULE_TOOLS_EXTENSION)
  }
  // browser-guard 默认加载（无侵入观察器，失败静默）；CASSIA_BROWSER_GUARD=0 关闭
  if (browserGuard && existsSync(BROWSER_GUARD_EXTENSION)) {
    extensions.push(BROWSER_GUARD_EXTENSION)
  }
  if (vaultEnabled && existsSync(VAULT_TOOLS_EXTENSION)) {
    extensions.push(VAULT_TOOLS_EXTENSION)
  }
  if (agent.opts.sharedSandbox && existsSync(FILE_GUARD_EXTENSION)) {
    extensions.push(FILE_GUARD_EXTENSION)
  }
  if (existsSync(MCP_CONFIG)) extensions.push('builtin:mcp')
  if (TOOLS_ADJUST.includes('+codemode')) extensions.push('builtin:codemode')

  // This capability expires with the Pi instance. It never carries a provider credential.
  agent.relayCap = 'crly_' + randomBytes(32).toString('hex')
  const childEnv: Record<string, string> = {
    CASSIA_RELAY_CAP: agent.relayCap,
    CASSIA_SESSION_ID: sessionId,
    CASSIA_APPROVAL_GATE: approvalEnabled ? '1' : '0',
    CASSIA_MEMORY_FILES: memoryEnabled ? '1' : '0',
    CASSIA_SPACES: spacesEnabled ? '1' : '0',
    CASSIA_SCHEDULER: schedulerEnabled ? '1' : '0',
    CASSIA_SEARCH_TUN: process.env.CASSIA_SEARCH_TUN === '1' ? '1' : '0',
    CASSIA_BROWSER_GUARD: browserGuard ? '1' : '0',
    CASSIA_VAULT: vaultEnabled ? '1' : '0',
    CASSIA_PROMPT_PIPELINE: promptPipeline ? '1' : '0',
    CASSIA_APPROVAL_TIMEOUT_MS: String(agent.opts.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS),
    ...(agent.opts.sharedSandbox ? { CASSIA_SHARED_SANDBOX: '1' } : {}),
    ...(agent.opts.sessionKind ? { CASSIA_SESSION_KIND: agent.opts.sessionKind } : {}),
  }

  // Stage 6 组装流水线：确定性 L0→L1→能力目录→L2，缓存命中不重组装
  let systemPromptAppend: string
  if (promptPipeline) {
    const timed = assembleSpawnPrompt({
      cwd: agent.cwd,
      sessionKind: agent.opts.sessionKind === 'side' ? 'side' : 'main',
      model: agent.opts.model ?? MODEL,
      hasDisplay: !!process.env.DISPLAY,
      capabilitiesOpts: {
        approvalGate: approvalEnabled,
        steerControlPlane: agent.opts.steerControlPlane,
        memoryFiles: memoryEnabled,
        spacesEnabled,
        schedulerEnabled,
        vaultEnabled,
        sharedSandbox: !!agent.opts.sharedSandbox,
        hasDisplay: !!process.env.DISPLAY,
      },
    })
    systemPromptAppend = fullAssemblyText(timed)
    agent.lastAssemblyText = systemPromptAppend
    agent.lastAssemblyReport = reportOf(timed, agent.opts.sessionKind)
    const layerStats = agent.lastAssemblyReport.layers.map((l) => `${l.id}:${l.tokens}tok`).join(' ')
    agent.logBuffer.push(
      'runtime',
      `prompt assembly v=${agent.lastAssemblyReport.promptVersion} hash=${agent.lastAssemblyReport.inputHash} ` +
        `tokens=${agent.lastAssemblyReport.totalTokens} elapsed=${timed.elapsedMs}ms cacheHit=${timed.cacheHit} [${layerStats}]`,
    )
  } else {
    systemPromptAppend = buildSystemPrompt({
      sharedSandbox: agent.opts.sharedSandbox,
      sessionKind: agent.opts.sessionKind,
      cwd: agent.cwd,
      hasDisplay: !!process.env.DISPLAY,
      memoryFilesEnabled: memoryEnabled,
      spacesEnabled,
      schedulerEnabled,
    })
    agent.lastAssemblyText = undefined
    agent.lastAssemblyReport = undefined
  }

  const pi = new PiClient({
    cwd: agent.cwd,
    sessionDir: agent.sessionDir,
    resumeFile: resume?.file,
    model: agent.opts.model ?? MODEL,
    thinking: THINKING,
    systemPromptAppend,
    env: childEnv,
    extensions,
    toolsAdjust: TOOLS_ADJUST,
  })
  agent.pi = pi
  agent.retryStartup = false
  agent.revision = process.env.CASSIA_STEER_REVISIONS === '1' ? new Revision() : undefined
  agent.logBuffer.push('runtime', `spawn pi model=${agent.opts.model ?? MODEL} cwd=${agent.cwd} shared=${!!agent.opts.sharedSandbox} approval=${approvalEnabled ? 'on' : 'off'}`)

  // Observe only timing boundaries and numeric counters. Never copy a thought or tool argument.
  let thinkingAt: number | undefined
  let reasoningMs: number | undefined
  pi.on('event', (ev) => {
    if (agent.pi !== pi || agent.parked || agent.disposed) return
    if (ev.type === 'extension_error') {
      const extPath = String(ev.extensionPath ?? '')
      agent.logBuffer.push('pi', `extension_error (${extPath}): ${String(ev.error ?? '')}`)
      console.error(`[pi ${sessionId}] extension_error (${extPath}):`, ev.error)
      if (approvalEnabled && extPath.includes('approval-guard')) {
        agent.approvalGuardBroken = true
      }
      return
    }
    if (ev.type === 'extension_ui_request') {
      handleExtensionUiRequest(sessionId, agent, ev)
      return
    }
    if (ev.type === 'tool_execution_start' && ev.toolName === 'bash') agent.pinned = true
    if (ev.type === 'message_start') agent.revision?.consumed(ev.message as { role?: string })
    if (ev.type === 'agent_start') {
      agent.running = true
    } else if (ev.type === 'turn_start') {
      // 新一轮 LLM 调用开始，说明此前排队的 steer 已被 pi 消费
      agent.unconsumedSteers.length = 0
    } else if (ev.type === 'agent_settled') {
      agent.running = false
      agent.lastUse = Date.now()
      const leftover = agent.unconsumedSteers.splice(0)
      if (leftover.length && !agent.disposed && agent.pi === pi) {
        // 竞态兜底：steer 恰好在 pi 结束瞬间落到队列未被消费，清队列并升格为 prompt 立即执行
        void pi
          .clearQueue()
          .catch(() => {})
          .finally(() => {
            if (!agent.disposed && agent.pi === pi) {
              try {
                pi.prompt(leftover.map(m => m.text).join('\n\n'))
              } catch { /* ignore */ }
            }
          })
      }
    }
    if (agent.measure) {
      if (ev.type === 'message_start') {
        thinkingAt = reasoningMs = undefined
      } else if (ev.type === 'message_update') {
        const part = ev.assistantMessageEvent as { type?: string } | undefined
        if (part?.type === 'thinking_start') thinkingAt = Date.now()
        if (part?.type === 'thinking_end' && thinkingAt != null) {
          reasoningMs = (reasoningMs ?? 0) + Math.max(0, Date.now() - thinkingAt)
          thinkingAt = undefined
        }
      } else if (ev.type === 'message_end') {
        const msg = ev.message as { role?: string; usage?: Record<string, unknown> } | undefined
        if (msg?.role === 'assistant' && msg.usage) {
          const n = (v: unknown) => typeof v === 'number' && v >= 0 && Number.isFinite(v) ? v : 0
          const u = msg.usage
          broadcastFrame(sessionId, {
            type: 'inference_metrics',
            metrics: {
              input: n(u.input), output: n(u.output), read: n(u.cacheRead), write: n(u.cacheWrite),
              usd: n((u.cost as { total?: number })?.total) || undefined, reasoningMs,
            },
          })
        }
      }
    }
    if (agent.opts.sharedSandbox) trackSharedFileTool(sessionId, agent, ev)
    for (const out of agent.translator.translate(ev)) {
      if (!agent.revision) broadcast(sessionId, out)
      else for (const visible of agent.revision.project(out)) broadcast(sessionId, visible)
    }
  })
  pi.on('stderr', (s: string) => {
    if (agent.pi !== pi || agent.parked || agent.disposed) return
    agent.logBuffer.push('pi', s)
    console.error(`[pi ${sessionId}]`, s.trimEnd())
    if (approvalEnabled && /approval-guard/i.test(s) && /error|failed|cannot find/i.test(s)) {
      agent.approvalGuardBroken = true
    }
  })
  pi.on('error', (e: Error) => {
    if (agent.pi !== pi || agent.parked || agent.disposed) return
    agent.logBuffer.push('runtime', `spawn error: ${e.message}`)
    console.error(`[pi ${sessionId}] spawn error:`, e.message)
  })
  pi.on('ready', () => {
    if (agent.pi !== pi || agent.parked || agent.disposed) return
    console.log(
      `[pi ${sessionId}] rpc ready  cwd=${agent.cwd} shared=${!!agent.opts.sharedSandbox} kind=${agent.opts.sessionKind ?? 'legacy'} approval=${approvalEnabled ? 'on' : 'off'} memory=${memoryEnabled ? 'on' : 'off'} pipeline=${promptPipeline ? 'on' : 'off'}`,
    )
    // 允许连续多条插话消息全部按序送达模型，避免 one-at-a-time 滞留
    void pi.setSteeringMode('all').catch(() => {})
    // Stage 6：把本次组装结果（版本/哈希/各层 token/冲突）推给控制面供查看器使用
    if (agent.lastAssemblyReport) {
      broadcastFrame(sessionId, { type: 'prompt_assembly', report: agent.lastAssemblyReport })
    }
  })
  pi.on('exit', (code: number | null) => {
    if (agent.pi !== pi || agent.parked || agent.disposed) return
    agent.logBuffer.push('runtime', `pi exited with ${code}`)
    console.error(`[pi ${sessionId}] exited with ${code}`)
    agent.ready = false
    agent.activeFileTools.clear()
    agent.pendingApprovals.clear()
    agent.pendingToolRpcs.clear()
    fileGuard.onSessionClose(sessionId)
    if (agent.disposed || agent.reviving) return
    void reviveAgent(sessionId, `进程退出 code=${code}`)
  })

  pi.start()
}

function handleExtensionUiRequest(sessionId: string, agent: Agent, ev: PiEvent): void {
  const method = String(ev.method ?? '')
  const rpcReqId = String(ev.id ?? '')

  // 1. 审批卡阻塞请求：approval-guard 发起 ctx.ui.input('__cassia_approval__', payload)
  if (method === 'input' && ev.title === '__cassia_approval__' && rpcReqId) {
    let payload: { toolCallId?: string; spec?: ApprovalSpec; timeoutMs?: number }
    try {
      payload = JSON.parse(String(ev.placeholder ?? '{}'))
    } catch {
      agent.pi.sendExtensionUiResponse(rpcReqId, { cancelled: true })
      return
    }
    if (!payload.spec?.specHash || !payload.toolCallId) {
      agent.pi.sendExtensionUiResponse(rpcReqId, { cancelled: true })
      return
    }
    const approvalId = nid()
    agent.pendingApprovals.set(approvalId, {
      approvalId,
      rpcReqId,
      toolCallId: payload.toolCallId,
      specHash: payload.spec.specHash,
    })
    broadcastFrame(sessionId, {
      type: 'approval_request',
      approvalId,
      toolCallId: payload.toolCallId,
      spec: payload.spec,
      timeoutMs: payload.timeoutMs ?? agent.opts.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS,
    })
    return
  }

  // 1.5 Stage 4 控制面工具 RPC（Spaces / Schedules）：安全走现有 WS 往返控制面
  if (method === 'input' && ev.title === '__cassia_tool_rpc__' && rpcReqId) {
    let payload: { tool?: string; args?: Record<string, unknown> }
    try {
      payload = JSON.parse(String(ev.placeholder ?? '{}'))
    } catch {
      agent.pi.sendExtensionUiResponse(rpcReqId, { value: JSON.stringify({ ok: false, error: 'bad_rpc_payload' }) })
      return
    }
    if (!payload.tool) {
      agent.pi.sendExtensionUiResponse(rpcReqId, { value: JSON.stringify({ ok: false, error: 'missing_tool' }) })
      return
    }
    const callId = nid()
    agent.pendingToolRpcs.set(callId, { callId, rpcReqId, tool: payload.tool })
    broadcastFrame(sessionId, {
      type: 'tool_rpc_request',
      callId,
      tool: payload.tool,
      args: payload.args && typeof payload.args === 'object' ? payload.args : {},
    })
    return
  }

  // 2. 审批执行结果与硬熔断审计通知
  if (method === 'notify' && typeof ev.message === 'string' && ev.message.startsWith('{')) {
    try {
      const data = JSON.parse(ev.message) as {
        __cassiaApproval?: string
        __cassiaBrowser?: string
        approvalId?: string
        specHash?: string
        toolCallId?: string
        spec?: ApprovalSpec
        outcome?: string
        summary?: string
        reason?: string
        url?: string
        snippet?: string
        phase?: string
        credSaved?: boolean
      }
      if (data.__cassiaApproval === 'ready') {
        agent.approvalGuardReady = true
        return
      }
      // Stage 5 浏览器登录墙（两阶段）：先自动重登（有已保存凭据），失败/无凭据才报卡点
      if (data.__cassiaBrowser === 'login_wall' && data.url) {
        if (data.phase === 'auto_relogin') {
          broadcast(sessionId, {
            id: nid(),
            type: 'explanation',
            timestamp: Date.now(),
            content:
              `🔐 浏览器遇到登录页：${data.url}\n` +
              '已找到该站保存的凭据，正在自动重登…（重登失败会再提醒你）',
            status: 'end',
          })
          return
        }
        const reasonText =
          data.reason === 'no_credential'
            ? '未找到该站已保存的凭据。'
            : data.reason === 'relogin_failed'
              ? '已保存凭据自动重登后仍停在登录页（可能需要验证码/二次验证或站点风控）。'
              : ''
        const credHint =
          data.reason === 'no_credential'
            ? '可以在「保险箱」tab 保存一条名为该域名（如 github.com）的凭据（内容两行：LOGIN_USER=… / LOGIN_PASS=…），下次会自动重登；'
            : ''
        broadcast(sessionId, {
          id: nid(),
          type: 'explanation',
          timestamp: Date.now(),
          content:
            `🔐 浏览器被登录页拦截：${data.url}\n` +
            `${reasonText}${credHint}也可以在右侧「画面」接管浏览器完成登录，然后回来说「继续」。`,
          status: 'end',
        })
        return
      }
      if (data.__cassiaApproval === 'result' && data.approvalId) {
        broadcastFrame(sessionId, {
          type: 'approval_result',
          approvalId: data.approvalId,
          specHash: data.specHash,
          toolCallId: data.toolCallId,
          outcome: data.outcome,
          summary: data.summary,
        })
      } else if (data.__cassiaApproval === 'circuit_broken' && data.spec) {
        broadcastFrame(sessionId, {
          type: 'approval_circuit_broken',
          approvalId: nid(),
          toolCallId: data.toolCallId ?? '',
          spec: data.spec,
          reason: data.reason ?? '熔断拦截',
        })
      }
    } catch { /* 非 JSON notify 忽略 */ }
  }
}

function trackSharedFileTool(sessionId: string, agent: Agent, ev: { type: string; [k: string]: unknown }): void {
  if (ev.type === 'tool_execution_start') {
    const toolCallId = String(ev.toolCallId ?? '')
    const toolName = String(ev.toolName ?? '')
    const args = (ev.args ?? {}) as Record<string, unknown>
    const rawPath = String(args.path ?? args.file_path ?? '')
    if (!rawPath) return
    if (toolName === 'read') {
      agent.activeFileTools.set(toolCallId, { kind: 'read', path: rawPath })
      fileGuard.onRead(sessionId, agent.cwd, rawPath)
    } else if (toolName === 'write' || toolName === 'edit' || toolName === 'multi_edit') {
      agent.activeFileTools.set(toolCallId, { kind: 'write', path: rawPath })
      const notice = fileGuard.onWriteStart(sessionId, agent.cwd, rawPath)
      if (notice) {
        console.warn(`[file-guard] session=${sessionId} ${notice.kind} path=${notice.displayPath} others=${notice.otherSessions.join(',')}`)
        broadcast(sessionId, {
          id: nid(),
          type: 'explanation',
          timestamp: Date.now(),
          content: `⚠️ ${notice.message}`,
          status: 'end',
        })
      }
    }
  } else if (ev.type === 'tool_execution_end') {
    const toolCallId = String(ev.toolCallId ?? '')
    const tracked = agent.activeFileTools.get(toolCallId)
    if (!tracked) return
    agent.activeFileTools.delete(toolCallId)
    if (tracked.kind === 'read') {
      fileGuard.onRead(sessionId, agent.cwd, tracked.path)
    } else {
      const ok = ev.isError !== true
      fileGuard.onWriteEnd(sessionId, agent.cwd, tracked.path, ok)
      // Agent 写回 SOUL.md / USER.md / MEMORY.md 时通知控制面刷新前端记忆面板
      if (ok && agent.opts.memoryFiles !== false) {
        const name = basename(tracked.path)
        if (isMemoryFileName(name)) {
          broadcastFrame(sessionId, { type: 'memory_file_changed', file: name })
        }
      }
    }
  }
}

async function reviveAgent(sessionId: string, reason: string): Promise<void> {
  const agent = agents.get(sessionId)
  if (!agent || agent.reviving || agent.disposed || agent.parked) return
  agent.reviving = true

  const now = Date.now()
  agent.reviveLog = agent.reviveLog.filter((t) => now - t < 10 * 60_000)
  if (agent.reviveLog.length >= 3) {
    console.error(`[pi ${sessionId}] 自愈超过限频，放弃`)
    broadcast(sessionId, {
      id: `revive-giveup-${sessionId}-${now}`,
      type: 'statusUpdate',
      timestamp: now,
      agentStatus: 'failed',
      brief: 'Agent 进程反复异常',
      description: '自动恢复多次失败，请发新消息重试',
    })
    agents.delete(sessionId)
    return
  }
  agent.reviveLog.push(now)
  agent.logBuffer.push('runtime', `看门狗触发自愈: ${reason}`)
  console.error(`[pi ${sessionId}] 看门狗触发自愈: ${reason}`)

  const gen = ++agent.reconfigGen
  agent.ready = false
  const sessionFile = latestSessionFile(agent.cwd, agent.sessionDir)

  cancelAllPendingApprovals(agent, 'aborted')
  cancelAllPendingToolRpcs(agent, 'reviving')
  agent.pi.stop()
  await new Promise((r) => setTimeout(r, 6_000))
  if (agent.disposed || agents.get(sessionId) !== agent || agent.reconfigGen !== gen) return

  spawnPi(sessionId, agent)
  agent.translator = new Translator()

  agent.running = false
  agent.unconsumedSteers.length = 0
  if (await finalizePiStartup(sessionId, agent, agent.pi, gen, { restarted: true, sessionFile })) {
    agent.logBuffer.push('runtime', 'Pi 已自动恢复')
    broadcast(sessionId, {
      id: `revived-${sessionId}-${Date.now()}`,
      type: 'statusUpdate',
      timestamp: Date.now(),
      agentStatus: 'stopped',
      brief: 'Agent 进程异常，已自动恢复',
      description: sessionFile ? '上下文已接回，可以继续' : '尚无可恢复的历史记录',
    })
  } else if (!agent.disposed && gen === agent.reconfigGen) {
    broadcast(sessionId, {
      id: nid(), type: 'statusUpdate', timestamp: Date.now(),
      agentStatus: 'failed', brief: 'Agent 自动恢复失败，请重试',
    })
  }
}

function latestSessionFile(cwd: string, sessionDir?: string): string | undefined {
  let dir: string
  if (sessionDir) {
    dir = sessionDir
  } else {
    let real = resolve(cwd)
    try { real = realpathSync(real) } catch { /* 目录不存在就按原样 */ }
    const safe = `--${real.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`
    dir = join(homedir(), '.pi/agent/sessions', safe)
  }
  try {
    const files = readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort()
    return files.length ? join(dir, files[files.length - 1]) : undefined
  } catch {
    return undefined
  }
}

// Never start two writers for the same Pi file, even if the next prompt arrives mid-exit.
function stopForSleep(a: Agent) {
  const pi = a.pi
  a.relayCap = undefined
  if (pi.exited) return
  a.stopping = new Promise<boolean>(resolve => {
    const timeout = setTimeout(() => resolve(false), 7_000)
    pi.once('exit', () => {
      clearTimeout(timeout)
      if (a.pi === pi) a.stopping = undefined
      resolve(true)
    })
    pi.stop()
  })
}

function park(sid: string, a: Agent, state: PiState, checkedAt: number) {
  if (!idleEnabled || !a.sessionDir || !a.opts.sharedSandbox || a.parked ||
      !canPark(a, consoles.has(sid), checkedAt - idleMs) || !state?.sessionFile) return
  const saved = checkpoint(a.sessionDir, state.sessionFile, state)
  if (!saved) return
  a.parked = saved
  a.ready = false
  stopForSleep(a)
  a.logBuffer.push('runtime', 'Pi 空闲休眠')
}

async function wake(sid: string, a: Agent) {
  const saved = a.parked
  if (!saved || !a.sessionDir || a.reviving) return
  a.reviving = true
  const gen = ++a.reconfigGen
  try {
    const stopped = await (a.stopping ?? true)
    if (a.disposed || gen !== a.reconfigGen) return
    if (!stopped || checkpoint(a.sessionDir, saved.file)?.stamp !== saved.stamp)
      throw Error('checkpoint mismatch')
    a.translator = new Translator()
    spawnPi(sid, a, saved)
    a.parked = undefined
    await finalizePiStartup(sid, a, a.pi, gen, { restarted: true, resume: saved })
  } catch {
    if (a.disposed || gen !== a.reconfigGen) return
    a.reviving = false
    rejectPendingMessages(sid, a, 'restore_failed', '会话上下文恢复未通过校验，已停止执行')
  }
}

/** 看门狗：每分钟对每个会话的 pi 独立探活，单会话卡死只自愈该会话 */
const WATCHDOG_MS = Number(process.env.PI_WATCHDOG_MS ?? 60_000)
const watchdog = setInterval(() => {
  for (const [sessionId, agent] of agents) {
    if (agent.reviving || agent.disposed || agent.parked) continue
    const pi = agent.pi
    const checkedAt = Date.now()
    void pi.request('get_state', {}, 15_000).then(result => {
      if (result.success && agent.pi === pi) park(sessionId, agent, result.data as PiState, checkedAt)
    }).catch(() => {
      if (agent.pi === pi && agent.lastUse <= checkedAt && !agent.reviving && !agent.parked)
        void reviveAgent(sessionId, 'get_state 15s 无响应')
    })
  }
}, WATCHDOG_MS)
watchdog.unref()

/** 日志回传：每秒把各会话缓冲里的新行批量推给控制面；关闭时仅丢弃不推送 */
const logFlush = setInterval(() => {
  for (const [sessionId, agent] of agents) {
    if (!LOG_SHIPPING) {
      agent.logBuffer.drain()
      continue
    }
    const batch = agent.logBuffer.drain(200)
    if (batch.length) broadcastFrame(sessionId, { type: 'log_batch', lines: batch })
  }
}, LOG_FLUSH_MS)
logFlush.unref()

const server = createServer((req, res) => {
  if (req.url === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json' })
    const parked = idleEnabled ? [...agents.values()].filter(a => a.parked && !a.stopping).length : undefined
    res.end(JSON.stringify({ ok: true, parked }))
    return
  }
  res.writeHead(404).end()
})

const wss = new WebSocketServer({ server, path: '/ws' })

const publicKey = process.env.CASSIA_RUNTIME_PUBLIC_KEY
  ? createPublicKey({ key: Buffer.from(process.env.CASSIA_RUNTIME_PUBLIC_KEY, 'base64'), format: 'der', type: 'spki' })
  : undefined
if ((publicKey && publicKey.asymmetricKeyType !== 'ed25519') ||
    (!publicKey && process.env.CASSIA_REQUIRE_SIGNATURE === '1')) throw new Error('Missing or invalid controller public key')

const relay = modelServer(cap => {
  if (!/^crly_[a-f0-9]{64}$/.test(cap)) return
  const agent = [...agents.values()].find(a => a.relayCap === cap)
  if (!agent?.running || agent.disposed) return
  return [...agent.clients].reverse().find(ws => ws.readyState === ws.OPEN)
})
relay.listen(Number(process.env.CASSIA_RELAY_PORT ?? 8331), '127.0.0.1')

wss.on('connection', (ws, req) => {
  let sessionId: string | null = null
  let closedBySessionClose = false

  const challenge = publicKey ? randomBytes(32).toString('hex') : undefined
  if (challenge) sendFrame(ws, { type: 'challenge', challenge })
  const want = publicKey ? undefined : process.env.RUNTIME_AUTH_TOKEN
  const subprotocol = req.headers['sec-websocket-protocol']
  const urlToken = (() => {
    try { return new URL(req.url ?? '', 'http://x').searchParams.get('token') } catch { return null }
  })()
  let authed = !publicKey && (!want || (typeof subprotocol === 'string' && subprotocol === want) || urlToken === want)
  let authChecked = authed
  const authTimer = !authed
    ? setTimeout(() => {
        if (!authChecked) {
          console.warn('[ws] 鉴权超时（3s 内未带有效 token），断开')
          ws.close(4401, 'unauthorized')
        }
      }, 3000)
    : null
  const markAuthed = () => {
    if (authChecked) return
    authChecked = true
    authed = true
    if (authTimer) clearTimeout(authTimer)
  }

  ws.on('message', (raw) => {
    let msg: {
      type?: string
      sessionId?: string
      proof?: string
      id?: string
      end?: boolean
      status?: number
      text?: string
      steerId?: string
      command?: string
      measure?: boolean
      model?: string
      token?: string
      sharedSandbox?: boolean
      userId?: string
      sessionKind?: SessionKind
      approvalGate?: boolean
      memoryFiles?: boolean
      steerControlPlane?: boolean
      approvalTimeoutMs?: number
      spacesEnabled?: boolean
      schedulerEnabled?: boolean
      browserGuard?: boolean
      vaultEnabled?: boolean
      insights?: boolean
      promptPipeline?: boolean
      approvalId?: string
      decision?: 'approve' | 'deny'
      specHash?: string
      reason?: string
      callId?: string
      result?: unknown
      data?: string
      cols?: number
      rows?: number
    }
    try {
      msg = JSON.parse(raw.toString())
    } catch {
      return
    }

    try {
      if (closedBySessionClose) return
      if (msg.type === 'attach') {
        if (sessionId || typeof msg.sessionId !== 'string' || !msg.sessionId) return ws.close(4401, 'unauthorized')
        if (publicKey && typeof msg.proof === 'string' && msg.proof.length < 128 &&
            verify(null, Buffer.from(JSON.stringify(['cassia-attach-v1', challenge, msg.sessionId])),
              publicKey, Buffer.from(msg.proof, 'base64'))) markAuthed()
        if (want && !authed && msg.token === want) markAuthed()
        if (!authed) {
          console.warn('[ws] 拒绝未认证连接')
          if (authTimer) clearTimeout(authTimer)
          ws.close(4401, 'unauthorized')
          return
        }
        if (!msg.sessionId) return
        sessionId = msg.sessionId
        attachClient(
          sessionId,
          {
            model: msg.model,
            sharedSandbox: msg.sharedSandbox,
            userId: msg.userId,
            sessionKind: msg.sessionKind === 'main' || msg.sessionKind === 'side' ? msg.sessionKind : undefined,
            approvalGate: msg.approvalGate,
            memoryFiles: msg.memoryFiles,
            steerControlPlane: msg.steerControlPlane,
            approvalTimeoutMs: msg.approvalTimeoutMs,
            spacesEnabled: msg.spacesEnabled,
            schedulerEnabled: msg.schedulerEnabled,
            browserGuard: msg.browserGuard,
            vaultEnabled: msg.vaultEnabled,
            insights: msg.insights,
            promptPipeline: msg.promptPipeline,
          },
          ws,
        )
        console.log(
          `[ws] attached to ${sessionId} (shared=${!!msg.sharedSandbox} kind=${msg.sessionKind ?? 'legacy'} approval=${msg.approvalGate !== false ? 'on' : 'off'} memory=${msg.memoryFiles !== false ? 'on' : 'off'} spaces=${msg.spacesEnabled !== false ? 'on' : 'off'} scheduler=${msg.schedulerEnabled !== false ? 'on' : 'off'} pipeline=${msg.promptPipeline !== false ? 'on' : 'off'})`,
        )
        return
      }

      if (!sessionId || !authed) return
      const agent = agents.get(sessionId)
      if (!agent?.clients.has(ws)) return

      if (msg.type === 'model_response') {
        deliverModelFrame(ws, msg)
        return
      }
      if (msg.type === 'session_close') {
        const closingId = sessionId
        closedBySessionClose = true
        sessionId = null
        closeSessionResources(closingId)
        return
      }

      if (msg.type === 'prompt' || msg.type === 'steer' || msg.type === 'bash') {
        agent.lastUse = Date.now()
        if (agent.parked && (msg.type === 'bash' ? msg.command : msg.text)) void wake(sessionId, agent)
        else if (agent.retryStartup && !agent.reviving) void reviveAgent(sessionId, '重试会话恢复')
      }
      const { pi } = agent

      switch (msg.type) {
        case 'prompt': {
          if (!msg.text) break
          agent.measure = msg.measure === true
          if (agent.approvalGuardBroken) {
            broadcast(sessionId, {
              id: `guard-blocked-${sessionId}-${Date.now()}`,
              type: 'statusUpdate',
              timestamp: Date.now(),
              agentStatus: 'failed',
              brief: '审批扩展未就绪，已拒绝执行',
            })
            break
          }
          if (agent.reviving || !agent.ready) {
            agent.pendingMsgs.push({ type: 'prompt', text: msg.text })
            break
          }
          try {
            pi.prompt(msg.text)
          } catch (e) {
            console.warn(`[pi ${sessionId}] 写入失败（暂存等自愈）:`, e instanceof Error ? e.message : e)
            agent.pendingMsgs.push({ type: 'prompt', text: msg.text })
          }
          break
        }
        case 'steer': {
          if (!msg.text) break
          const steerId = msg.steerId
          if (agent.approvalGuardBroken) {
            if (steerId) broadcastFrame(sessionId, { type: 'steer_ack', steerId, ok: false, disposition: 'approval_guard_error' })
            break
          }
          if (agent.reviving || !agent.ready) {
            agent.pendingMsgs.push({ type: 'steer', text: msg.text, steerId })
            break
          }
          dispatchLiveSteer(sessionId, agent, msg.text, steerId)
          break
        }
        case 'approval_decision': {
          if (!msg.approvalId) break
          const pending = agent.pendingApprovals.get(msg.approvalId)
          if (!pending) break
          // 单次消费 + 二道确定性 specHash 校验
          agent.pendingApprovals.delete(msg.approvalId)
          const specMatches = msg.specHash === pending.specHash
          const effectiveDecision = msg.decision === 'approve' && specMatches ? 'approve' : 'deny'
          const effectiveReason = !specMatches && msg.decision === 'approve' ? 'spec_mismatch' : msg.reason
          pi.sendExtensionUiResponse(pending.rpcReqId, {
            value: JSON.stringify({
              approvalId: pending.approvalId,
              decision: effectiveDecision,
              specHash: pending.specHash,
              reason: effectiveReason,
            }),
          })
          break
        }
        case 'tool_rpc_response': {
          if (!msg.callId) break
          const pending = agent.pendingToolRpcs.get(msg.callId)
          if (!pending) break
          agent.pendingToolRpcs.delete(msg.callId)
          pi.sendExtensionUiResponse(pending.rpcReqId, {
            value: JSON.stringify(msg.result ?? { ok: false, error: 'empty_result' }),
          })
          break
        }
        case 'abort': {
          agent.unconsumedSteers.length = 0
          rejectPendingMessages(sessionId, agent, 'aborted')
          agent.revision?.reset()
          if (agent.parked || agent.reviving) break
          agent.translator.markAbortRequested()
          // 立刻解锁所有挂起审批卡与控制面 RPC，防止 abort 时 tool_call 悬空等待超时
          cancelAllPendingApprovals(agent, 'aborted')
          cancelAllPendingToolRpcs(agent, 'aborted')
          void pi.clearQueue().catch(() => {})
          pi.abort()
          break
        }
        case 'bash':
          if (msg.command && !agent.approvalGuardBroken) {
            agent.pinned = true
            if (agent.reviving || !agent.ready) {
              agent.pendingMsgs.push({ type: 'bash', text: msg.command })
              break
            }
            try { pi.bash(msg.command) } catch (e) {
              console.warn(`[pi ${sessionId}] bash 发送失败:`, e instanceof Error ? e.message : e)
            }
          }
          break
        case 'console_start':
          consoleStart(sessionId, Number(msg.cols) || 80, Number(msg.rows) || 24)
          break
        case 'console_input': {
          if (typeof msg.data !== 'string') break
          try { consoles.get(sessionId)?.write(msg.data) } catch { /* PTY 已退出 */ }
          break
        }
        case 'console_resize': {
          const c = consoles.get(sessionId)
          if (c) {
            try { c.resize(Number(msg.cols) || 80, Number(msg.rows) || 24) } catch { /* PTY 已退出 */ }
          }
          break
        }
        case 'console_close': {
          const c = consoles.get(sessionId)
          consoles.delete(sessionId)
          if (c) {
            try { c.kill() } catch { /* 已退出 */ }
          }
          break
        }
        case 'logs_get': {
          // 控制面（或 UI 经控制面）拉全量快照 —— 断线重连后对账用。
          // 快照已含全部行，顺手清掉待推送队列，避免快照+后续批次重复同一条。
          const target = agents.get(sessionId)
          const lines = target?.logBuffer.snapshot() ?? []
          target?.logBuffer.drain()
          sendFrame(ws, { type: 'logs_snapshot', sessionId, lines })
          break
        }
        case 'prompt_get': {
          // Stage 6：生效 Prompt 查看器的数据源。全文经脱敏后仅此出口。
          if (!agent.lastAssemblyText || !agent.lastAssemblyReport) {
            sendFrame(ws, {
              type: 'prompt_snapshot',
              sessionId,
              ok: false,
              error: promptPipelineAvailable(agent)
                ? '组装结果尚未生成（pi 未就绪）'
                : 'PROMPT_PIPELINE=0：当前为旧组装路径，无组装结果',
            })
            break
          }
          sendFrame(ws, {
            type: 'prompt_snapshot',
            sessionId,
            ok: true,
            report: agent.lastAssemblyReport,
            text: sanitizeForDisplay(agent.lastAssemblyText),
          })
          break
        }
      }
    } catch (err) {
      console.error(`[ws ${sessionId ?? '?'}] 消息处理异常:`, err instanceof Error ? err.message : err)
    }
  })

  ws.on('close', () => {
    disconnectModel(ws)
    if (authTimer) clearTimeout(authTimer)
    if (sessionId) agents.get(sessionId)?.clients.delete(ws)
  })
})

// Development without a controller credential must stay local.
server.listen(PORT, publicKey || process.env.RUNTIME_AUTH_TOKEN ? undefined : '127.0.0.1', () => {
  console.log(`agent-runtime on :${PORT}  workspace=${WORKSPACE_ROOT}  sharedHome=${SANDBOX_SHARED_HOME ?? '(local-per-user)'}  model=${MODEL}`)
})

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    relay.close()
    for (const a of agents.values()) {
      a.disposed = true
      cancelAllPendingApprovals(a, 'aborted')
      cancelAllPendingToolRpcs(a, 'shutdown')
      a.pi.stop()
    }
    for (const c of consoles.values()) c.kill()
    server.close(() => process.exit(0))
  })
}
