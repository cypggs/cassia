import { createServer } from 'node:http'
import { chmodSync, existsSync, mkdirSync, readdirSync, realpathSync } from 'node:fs'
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
  type AgentEvent,
  type ApprovalSpec,
  type SessionKind,
} from '@cassia/shared'
import { FileConflictTracker } from './file-guard.js'
import { PiClient, type PiEvent } from './pi-client.js'
import { buildSystemPrompt, seedMemoryTemplatesIfNeeded } from './session-prompt.js'
import { Translator } from './translate.js'

/**
 * agent-runtime —— 跑在沙箱里（也可以跑在本机）的那一层。
 *
 * 职责：驱动 pi、把 pi 的事件翻译成平台事件、承载审批/记忆/并发写扩展并把控制帧推给控制面。
 *
 * 上行（控制面 → runtime）：
 *   {type:'attach', sessionId, model?, env?, token?, sharedSandbox?, userId?, sessionKind?,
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

const PORT = Number(process.env.PORT ?? 8330)
const WORKSPACE_ROOT = process.env.WORKSPACE ?? process.cwd()
/** 沙箱镜像里由 Dockerfile 注入 `/home/user`；本机开发未设时按 userId 落 WORKSPACE/shared/<userKey> */
const SANDBOX_SHARED_HOME =
  process.env.CASSIA_SHARED_HOME || (WORKSPACE_ROOT === '/home/user/workspace' ? homedir() : undefined)
const MODEL = process.env.PI_MODEL ?? 'deepseek/deepseek-flash'
const THINKING = process.env.PI_THINKING ?? 'off'
/** pi 工具集增量调整(逗号分隔,如 "+codemode")。默认空 = pi 默认工具 */
const TOOLS_ADJUST = (process.env.PI_TOOLS_ADJUST ?? '').split(',').map((s) => s.trim()).filter(Boolean)

const APPROVAL_GUARD_EXTENSION = fileURLToPath(new URL('../pi-extension/approval-guard.ts', import.meta.url))
const MEMORY_CONTEXT_EXTENSION = fileURLToPath(new URL('../pi-extension/memory-context.ts', import.meta.url))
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

interface Agent {
  pi: PiClient
  translator: Translator
  clients: Set<WebSocket>
  /** 重建 pi 要用的原始配置（来自首次 attach） */
  opts: AttachOpts
  /** 解析后的工作目录（共享模式 = home 或 WORKSPACE/shared/<userKey>；旧模式 = WORKSPACE/<sid>） */
  cwd: string
  /** 共享模式下的会话落盘隔离目录（传给 pi --session-dir） */
  sessionDir?: string
  /** 自愈进行中 —— 看门狗和 exit 处理器都别重复触发 */
  reviving: boolean
  /** 会话已被主动关闭（delete_session）—— exit 时禁止触发自愈 */
  disposed: boolean
  /** 自愈窗口里收到的消息 —— 旧 pi 已死、新 pi 没好，先攒着，自愈完补发 */
  pendingMsgs: Array<{ type: 'prompt' | 'steer'; text: string }>
  /** 自愈尝试时间戳（限频：10 分钟内最多 3 次，防死亡循环） */
  reviveLog: number[]
  /** 正在执行中的文件写/读工具调用，供 FileConflictTracker 在 tool_execution_end 结算 */
  activeFileTools: Map<string, { kind: 'read' | 'write'; path: string }>
  /** 等待审批决议的挂起 tool_call（approvalId -> RPC request 信息，单次消费） */
  pendingApprovals: Map<string, PendingApprovalEntry>
  /** pi 当前是否处于运行中（agent_start → agent_settled），用于消除 steer 边界竞态 */
  running: boolean
  /** 若 steer 在本轮即将结束的毫秒级窗口到达并滞留在 pi 队列，settled 后自动升格为新 prompt */
  unconsumedSteers: string[]
}

/** attach 时控制面可以带的会话级配置 */
interface AttachOpts {
  model?: string
  /** provider 的 API key。镜像里不烤密钥，运行时也不依赖 E2B 的 envs 时序。 */
  env?: Record<string, string>
  sharedSandbox?: boolean
  userId?: string
  /** 会话语义类型：main（主聊天，注入记忆/人格文件）| side（轻量隔离旁聊） */
  sessionKind?: SessionKind
  /** Stage 3 feature flags */
  approvalGate?: boolean
  memoryFiles?: boolean
  steerControlPlane?: boolean
  approvalTimeoutMs?: number
}

const agents = new Map<string, Agent>()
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
    env: { ...process.env, TERM: 'xterm-256color' } as Record<string, string>,
  })
  consoles.set(sessionId, shell)
  shell.onData((data) => broadcastConsole(sessionId, { type: 'console', data }))
  shell.onExit(({ exitCode }) => {
    if (consoles.get(sessionId) === shell) consoles.delete(sessionId)
    broadcastConsole(sessionId, { type: 'console_exit', code: exitCode })
  })
}

function getAgent(sessionId: string, opts: AttachOpts = {}): Agent {
  const existing = agents.get(sessionId)
  if (existing) return existing

  const cwd = resolveWorkDir(sessionId, opts)
  const sessionDir = resolveSessionDir(sessionId, opts)
  const agent: Agent = {
    pi: null as unknown as PiClient, // spawnPi 立刻填上
    translator: new Translator(),
    clients: new Set(),
    opts,
    cwd,
    sessionDir,
    reviving: false,
    disposed: false,
    pendingMsgs: [],
    reviveLog: [],
    activeFileTools: new Map(),
    pendingApprovals: new Map(),
    running: false,
    unconsumedSteers: [],
  }
  agents.set(sessionId, agent)
  spawnPi(sessionId, agent)
  return agent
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
  agents.delete(sessionId)
  agent.pi.stop()
  console.log(`[session] closed ${sessionId} (remaining=${agents.size})`)
}

/**
 * 为会话起一个 pi 进程并接好所有线。首次创建和看门狗自愈共用。
 */
function spawnPi(sessionId: string, agent: Agent): void {
  mkdirSync(agent.cwd, { recursive: true })
  if (agent.sessionDir) mkdirSync(agent.sessionDir, { recursive: true })

  const memoryEnabled = agent.opts.memoryFiles !== false
  const approvalEnabled = agent.opts.approvalGate !== false
  if (agent.opts.sharedSandbox && memoryEnabled) {
    seedMemoryTemplatesIfNeeded(agent.cwd)
  }

  // 扩展加载顺序严格：approval-guard 排第一（最先拦截 tool_call，在拿文件锁和执行之前）
  const extensions: string[] = []
  if (approvalEnabled && existsSync(APPROVAL_GUARD_EXTENSION)) {
    extensions.push(APPROVAL_GUARD_EXTENSION)
  }
  if (memoryEnabled && existsSync(MEMORY_CONTEXT_EXTENSION)) {
    extensions.push(MEMORY_CONTEXT_EXTENSION)
  }
  extensions.push(...BASE_EXTENSIONS)
  if (agent.opts.sharedSandbox && existsSync(FILE_GUARD_EXTENSION)) {
    extensions.push(FILE_GUARD_EXTENSION)
  }
  if (existsSync(MCP_CONFIG)) extensions.push('builtin:mcp')
  if (TOOLS_ADJUST.includes('+codemode')) extensions.push('builtin:codemode')

  const childEnv: Record<string, string> = {
    ...(agent.opts.env ?? {}),
    CASSIA_SESSION_ID: sessionId,
    CASSIA_APPROVAL_GATE: approvalEnabled ? '1' : '0',
    CASSIA_MEMORY_FILES: memoryEnabled ? '1' : '0',
    CASSIA_APPROVAL_TIMEOUT_MS: String(agent.opts.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS),
    ...(agent.opts.sharedSandbox ? { CASSIA_SHARED_SANDBOX: '1' } : {}),
    ...(agent.opts.sessionKind ? { CASSIA_SESSION_KIND: agent.opts.sessionKind } : {}),
  }

  const pi = new PiClient({
    cwd: agent.cwd,
    sessionDir: agent.sessionDir,
    model: agent.opts.model ?? MODEL,
    thinking: THINKING,
    systemPromptAppend: buildSystemPrompt({
      sharedSandbox: agent.opts.sharedSandbox,
      sessionKind: agent.opts.sessionKind,
      cwd: agent.cwd,
      hasDisplay: !!process.env.DISPLAY,
      memoryFilesEnabled: memoryEnabled,
    }),
    env: childEnv,
    extensions,
    toolsAdjust: TOOLS_ADJUST,
  })
  agent.pi = pi

  pi.on('event', (ev) => {
    if (ev.type === 'extension_ui_request') {
      handleExtensionUiRequest(sessionId, agent, ev)
      return
    }
    if (ev.type === 'agent_start') {
      agent.running = true
    } else if (ev.type === 'turn_start') {
      // 新一轮 LLM 调用开始，说明此前排队的 steer 已被 pi 消费
      agent.unconsumedSteers.length = 0
    } else if (ev.type === 'agent_settled') {
      agent.running = false
      const leftover = agent.unconsumedSteers.splice(0)
      if (leftover.length && !agent.disposed) {
        // 竞态兜底：steer 恰好在 pi 结束瞬间落到队列未被消费，清队列并升格为 prompt 立即执行
        void pi
          .clearQueue()
          .catch(() => {})
          .finally(() => {
            if (!agent.disposed) {
              try {
                pi.prompt(leftover.join('\n\n'))
              } catch { /* ignore */ }
            }
          })
      }
    }
    if (agent.opts.sharedSandbox) trackSharedFileTool(sessionId, agent, ev)
    for (const out of agent.translator.translate(ev)) broadcast(sessionId, out)
  })
  pi.on('stderr', (s: string) => console.error(`[pi ${sessionId}]`, s.trimEnd()))
  pi.on('error', (e: Error) => console.error(`[pi ${sessionId}] spawn error:`, e.message))
  pi.on('ready', () => {
    console.log(
      `[pi ${sessionId}] rpc ready  cwd=${agent.cwd} shared=${!!agent.opts.sharedSandbox} kind=${agent.opts.sessionKind ?? 'legacy'} approval=${approvalEnabled ? 'on' : 'off'} memory=${memoryEnabled ? 'on' : 'off'}`,
    )
    // 允许连续多条插话消息全部按序送达模型，避免 one-at-a-time 滞留
    void pi.setSteeringMode('all').catch(() => {})
  })
  pi.on('exit', (code: number | null) => {
    console.error(`[pi ${sessionId}] exited with ${code}`)
    agent.activeFileTools.clear()
    agent.pendingApprovals.clear()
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

  // 2. 审批执行结果与硬熔断审计通知
  if (method === 'notify' && typeof ev.message === 'string' && ev.message.startsWith('{')) {
    try {
      const data = JSON.parse(ev.message) as {
        __cassiaApproval?: string
        approvalId?: string
        specHash?: string
        toolCallId?: string
        spec?: ApprovalSpec
        outcome?: string
        summary?: string
        reason?: string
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
  if (!agent || agent.reviving || agent.disposed) return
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
  console.error(`[pi ${sessionId}] 看门狗触发自愈: ${reason}`)

  const sessionFile = latestSessionFile(agent.cwd, agent.sessionDir)

  cancelAllPendingApprovals(agent, 'aborted')
  agent.pi.stop()
  await new Promise((r) => setTimeout(r, 6_000))
  if (agent.disposed || agents.get(sessionId) !== agent) return

  spawnPi(sessionId, agent)
  agent.translator = new Translator()

  try {
    await agent.pi.request('get_state', {}, 30_000)
    let restored = false
    if (sessionFile) {
      const r = await agent.pi.switchSession(sessionFile).catch(() => null)
      restored = !!r && r.success === true
    }
    broadcast(sessionId, {
      id: `revived-${sessionId}-${Date.now()}`,
      type: 'statusUpdate',
      timestamp: Date.now(),
      agentStatus: 'stopped',
      brief: 'Agent 进程异常，已自动恢复',
      description: restored ? '上下文已接回，可以继续' : '上下文未能接回，相当于重新开始',
    })
    console.error(`[pi ${sessionId}] 自愈完成，上下文${restored ? '已接回' : '未接回'}`)
  } catch (e) {
    console.error(`[pi ${sessionId}] 自愈失败:`, e instanceof Error ? e.message : e)
    broadcast(sessionId, {
      id: `revive-fail-${sessionId}-${Date.now()}`,
      type: 'statusUpdate',
      timestamp: Date.now(),
      agentStatus: 'failed',
      brief: 'Agent 进程异常且自动恢复失败',
      description: e instanceof Error ? e.message : String(e),
    })
  } finally {
    agent.reviving = false
    if (!agent.disposed) {
      for (const m of agent.pendingMsgs.splice(0)) {
        try {
          if (m.type === 'prompt') agent.pi.prompt(m.text)
          else agent.pi.steer(m.text)
        } catch (e) {
          console.error(`[pi ${sessionId}] 补发消息失败:`, e instanceof Error ? e.message : e)
        }
      }
    }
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

/** 看门狗：每分钟对每个会话的 pi 独立探活，单会话卡死只自愈该会话 */
const WATCHDOG_MS = Number(process.env.PI_WATCHDOG_MS ?? 60_000)
const watchdog = setInterval(() => {
  for (const [sessionId, agent] of agents) {
    if (agent.reviving || agent.disposed) continue
    void agent.pi.ping(15_000).then((alive) => {
      if (!alive && !agent.disposed) void reviveAgent(sessionId, 'get_state 15s 无响应')
    })
  }
}, WATCHDOG_MS)
watchdog.unref()

const server = createServer((req, res) => {
  if (req.url === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      ok: true,
      workspace: WORKSPACE_ROOT,
      sharedHome: SANDBOX_SHARED_HOME ?? null,
      model: MODEL,
      sessions: [...agents.keys()],
    }))
    return
  }
  res.writeHead(404).end()
})

const wss = new WebSocketServer({ server, path: '/ws' })

wss.on('connection', (ws, req) => {
  let sessionId: string | null = null
  let closedBySessionClose = false

  const want = process.env.RUNTIME_AUTH_TOKEN
  const subprotocol = req.headers['sec-websocket-protocol']
  const urlToken = (() => {
    try { return new URL(req.url ?? '', 'http://x').searchParams.get('token') } catch { return null }
  })()
  let authed = !want || (typeof subprotocol === 'string' && subprotocol === want) || urlToken === want
  let authChecked = authed
  const authTimer = want && !authed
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
      text?: string
      steerId?: string
      command?: string
      model?: string
      env?: Record<string, string>
      token?: string
      sharedSandbox?: boolean
      userId?: string
      sessionKind?: SessionKind
      approvalGate?: boolean
      memoryFiles?: boolean
      steerControlPlane?: boolean
      approvalTimeoutMs?: number
      approvalId?: string
      decision?: 'approve' | 'deny'
      specHash?: string
      reason?: string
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
        if (want && !authed && msg.token === want) markAuthed()
        if (want && !authed) {
          console.warn(`[ws] 鉴权失败 session=${msg.sessionId ?? '?'}（token 缺失或不匹配）`)
          if (authTimer) clearTimeout(authTimer)
          ws.close(4401, 'unauthorized')
          return
        }
        if (!msg.sessionId) return
        sessionId = msg.sessionId
        getAgent(sessionId, {
          model: msg.model,
          env: msg.env,
          sharedSandbox: msg.sharedSandbox,
          userId: msg.userId,
          sessionKind: msg.sessionKind === 'main' || msg.sessionKind === 'side' ? msg.sessionKind : undefined,
          approvalGate: msg.approvalGate,
          memoryFiles: msg.memoryFiles,
          steerControlPlane: msg.steerControlPlane,
          approvalTimeoutMs: msg.approvalTimeoutMs,
        }).clients.add(ws)
        console.log(`[ws] attached to ${sessionId} (shared=${!!msg.sharedSandbox} kind=${msg.sessionKind ?? 'legacy'})`)
        return
      }

      if (!sessionId || !authed) return

      if (msg.type === 'session_close') {
        const closingId = sessionId
        closedBySessionClose = true
        sessionId = null
        closeSessionResources(closingId)
        return
      }

      const agent = getAgent(sessionId)
      const { pi } = agent

      switch (msg.type) {
        case 'prompt': {
          if (!msg.text) break
          if (agent.reviving) {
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
          if (agent.reviving) {
            agent.pendingMsgs.push({ type: 'steer', text: msg.text })
            if (steerId) broadcastFrame(sessionId, { type: 'steer_ack', steerId, ok: true, disposition: 'queued_reviving' })
            break
          }
          const sid = sessionId
          // 若 pi 当前未在执行，直接升格为 prompt 避免滞留在 steeringQueue
          if (!agent.running) {
            try {
              pi.prompt(msg.text)
              if (steerId) broadcastFrame(sid, { type: 'steer_ack', steerId, ok: true, disposition: 'promoted_to_prompt' })
            } catch (e) {
              console.warn(`[pi ${sid}] steer→prompt 失败（暂存等自愈）:`, e instanceof Error ? e.message : e)
              agent.pendingMsgs.push({ type: 'prompt', text: msg.text })
              if (steerId) broadcastFrame(sid, { type: 'steer_ack', steerId, ok: false, disposition: 'error' })
            }
            break
          }
          agent.unconsumedSteers.push(msg.text)
          void pi
            .steerWithAck(msg.text, 10_000)
            .then((resp) => {
              const disposition = (resp.data as { disposition?: string } | undefined)?.disposition
              if (steerId) {
                broadcastFrame(sid, {
                  type: 'steer_ack',
                  steerId,
                  ok: resp.success === true,
                  disposition: disposition ?? (resp.success ? 'queued' : 'failed'),
                })
              }
            })
            .catch((e) => {
              console.warn(`[pi ${sid}] steer 失败（暂存等自愈）:`, e instanceof Error ? e.message : e)
              agent.pendingMsgs.push({ type: 'steer', text: msg.text! })
              if (steerId) broadcastFrame(sid, { type: 'steer_ack', steerId, ok: false, disposition: 'error' })
            })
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
        case 'abort': {
          agent.unconsumedSteers.length = 0
          agent.translator.markAbortRequested()
          // 立刻解锁所有挂起审批卡，防止 abort 时 tool_call 悬空等待审批超时
          cancelAllPendingApprovals(agent, 'aborted')
          void pi.clearQueue().catch(() => {})
          pi.abort()
          break
        }
        case 'bash':
          if (msg.command) {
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
      }
    } catch (err) {
      console.error(`[ws ${sessionId ?? '?'}] 消息处理异常:`, err instanceof Error ? err.message : err)
    }
  })

  ws.on('close', () => {
    if (authTimer) clearTimeout(authTimer)
    if (sessionId) agents.get(sessionId)?.clients.delete(ws)
  })
})

server.listen(PORT, () => {
  console.log(`agent-runtime on :${PORT}  workspace=${WORKSPACE_ROOT}  sharedHome=${SANDBOX_SHARED_HOME ?? '(local-per-user)'}  model=${MODEL}`)
})

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    for (const a of agents.values()) {
      a.disposed = true
      cancelAllPendingApprovals(a, 'aborted')
      a.pi.stop()
    }
    for (const c of consoles.values()) c.kill()
    server.close(() => process.exit(0))
  })
}
