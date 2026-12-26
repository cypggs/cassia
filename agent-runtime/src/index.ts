import { createServer } from 'node:http'
import { chmodSync, existsSync, mkdirSync, readdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { WebSocketServer, type WebSocket } from 'ws'
import * as pty from 'node-pty'
import { nid, type AgentEvent } from '@cassia/shared'
import { FileConflictTracker } from './file-guard.js'
import { PiClient } from './pi-client.js'
import { Translator } from './translate.js'

/**
 * agent-runtime —— 跑在沙箱里（也可以跑在本机）的那一层。
 *
 * 职责只有三件：驱动 pi、把 pi 的事件翻译成平台事件、把事件推给控制面。
 * 它对「自己在哪」无感知 —— 本机跑和沙箱里跑是同一份代码，
 * 差别只在控制面用什么地址拨过来。
 *
 * **一用户一共享沙箱（CAS-277）+ 向后兼容旧模式：**
 * - `attach.sharedSandbox === true`：同用户全部 session 共享同一个 home/工作区目录、
 *   浏览器与工具链，同时每个 session 拥有独立的 pi 进程、独立 `--session-dir`
 *   落盘上下文、独立 Console PTY（cwd 默认 home，可各自 cd）与同文件并发写防护。
 * - `attach.sharedSandbox` 为 false/未传（回滚 `SHARED_SANDBOX=0`）：沿用旧路径，
 *   每个 session 使用独立子目录 `WORKSPACE/<sessionId>`。
 *
 * 上行（控制面 → runtime）：
 *   {type:'attach', sessionId, model?, env?, token?, sharedSandbox?, userId?}
 *   {type:'prompt', text}  {type:'steer', text}  {type:'abort'}  {type:'bash', command}
 *   {type:'console_start', cols, rows}  {type:'console_input', data}
 *   {type:'console_resize', cols, rows}  {type:'console_close'}
 *   {type:'session_close'}   ← 删会话时仅终止该 session 的 pi/PTY，不影响共享沙箱内其他会话
 * 下行（runtime → 控制面）：
 *   {type:'event', event: AgentEvent}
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

const BASE_PROMPT = `
你在一个可视化的 Agent 平台里工作，用户能实时看到你的每一步操作。
调用工具前先用一句话说明你要做什么以及为什么 —— 这句话会显示在用户的任务时间线上。
用用户提问所使用的语言作答。
3 步以上的任务必须用 plan 工具建计划并随进展更新 —— 用户有一个专门的计划面板在盯着它。
`.trim()

const SHARED_SANDBOX_PROMPT = `
你运行在用户的个人共享电脑（home 目录）里：用户的多个会话共享同一文件系统、已装工具和浏览器登录态，但每个会话的对话上下文完全独立。
如果发现文件刚被其他会话修改，先用 read 读取最新版本再编辑，或把本会话的临时产物放到独立文件名/子目录，避免覆盖其他会话的工作。
`.trim()

const BROWSER_PROMPT = `
这台机器有图形桌面，用户能在「画面」面板里实时看到它。
桌面上已经有一个常驻的 Chromium 在跑，CDP 端口是 9222。
需要浏览网页时，**接管这个实例**，不要另开 headless 浏览器 ——
只有这个实例的画面用户看得见。用 playwright-core 连上去：

  const { chromium } = require('playwright-core')
  const browser = await chromium.connectOverCDP('http://localhost:9222')
  const page = browser.contexts()[0].pages()[0]
  await page.goto('https://example.com')

playwright-core 是全局安装的，脚本里可能要设 NODE_PATH=$(npm root -g)。
简单场景也可以直接用 xdotool 操作桌面。

用完**不要调 browser.close()**，那会把用户正看着的浏览器关掉，画面会黑一下。
但脚本结尾**必须调 \`await browser.disconnect()\`** 再退出 —— CDP 连接会
撑住 node 事件循环，不断开的话脚本打印完输出也不退出，命令一直挂到超时。
close 杀浏览器，disconnect 只断开连接，浏览器照常开着。
`.trim()

function buildSystemPrompt(sharedSandbox?: boolean): string {
  const parts = [BASE_PROMPT]
  if (sharedSandbox) parts.push(SHARED_SANDBOX_PROMPT)
  if (process.env.DISPLAY) parts.push(BROWSER_PROMPT)
  return parts.join('\n\n')
}

const SHELL_EXTENSION = fileURLToPath(new URL('../pi-extension/persistent-shell.ts', import.meta.url))
const PLAN_EXTENSION = fileURLToPath(new URL('../pi-extension/plan.ts', import.meta.url))
const FILE_GUARD_EXTENSION = fileURLToPath(new URL('../pi-extension/file-guard.ts', import.meta.url))
const BASE_EXTENSIONS = [SHELL_EXTENSION, PLAN_EXTENSION].filter(existsSync)

const MCP_CONFIG = join(homedir(), '.pi/agent/mcp.json')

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
}

/** attach 时控制面可以带的会话级配置 */
interface AttachOpts {
  model?: string
  /** provider 的 API key。镜像里不烤密钥，运行时也不依赖 E2B 的 envs 时序。 */
  env?: Record<string, string>
  sharedSandbox?: boolean
  userId?: string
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

function broadcast(sessionId: string, event: AgentEvent): void {
  const a = agents.get(sessionId)
  if (!a) return
  const frame = JSON.stringify({ type: 'event', event })
  for (const ws of a.clients) {
    if (ws.readyState === ws.OPEN) ws.send(frame)
  }
}

// ── Console：用户独立 shell ────────────────────────────────────────────
//
// 每会话一个 node-pty，bash 交互式：
//   - 共享模式：cwd 默认 home（或本机 shared/<userKey>），每会话独立 PTY 可各自 cd
//   - 旧模式：cwd 是会话工作区 WORKSPACE/<sessionId>

const consoles = new Map<string, pty.IPty>()

try {
  const pkgDir = dirname(createRequire(import.meta.url).resolve('node-pty/package.json'))
  for (const dir of ['build/Release', `prebuilds/${process.platform}-${process.arch}`]) {
    try {
      chmodSync(join(pkgDir, dir, 'spawn-helper'), 0o755)
    } catch { /* 该布局下没有这个文件就跳过 */ }
  }
} catch { /* 解析不到 node-pty 包路径也不挡 runtime 启动 */ }

/** 下行广播一条 console 帧（所有 attached 的 ws 都收到，多标签页共享一个 shell） */
function broadcastConsole(sessionId: string, frame: Record<string, unknown>): void {
  const a = agents.get(sessionId)
  if (!a) return
  const raw = JSON.stringify(frame)
  for (const ws of a.clients) {
    if (ws.readyState === ws.OPEN) ws.send(raw)
  }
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
  }
  agents.set(sessionId, agent)
  spawnPi(sessionId, agent)
  return agent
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
  agents.delete(sessionId)
  agent.pi.stop()
  console.log(`[session] closed ${sessionId} (remaining=${agents.size})`)
}

/**
 * 为会话起一个 pi 进程并接好所有线。首次创建和看门狗自愈共用。
 *
 * pi 退出（崩溃/被杀）只影响本 session，绝不拖死共享沙箱内其他 session：
 * 交给 reviveAgent 重建并按本 session 的隔离目录接回落盘上下文。
 */
function spawnPi(sessionId: string, agent: Agent): void {
  mkdirSync(agent.cwd, { recursive: true })
  if (agent.sessionDir) mkdirSync(agent.sessionDir, { recursive: true })

  const extensions = [...BASE_EXTENSIONS]
  if (agent.opts.sharedSandbox && existsSync(FILE_GUARD_EXTENSION)) {
    extensions.push(FILE_GUARD_EXTENSION)
  }
  if (existsSync(MCP_CONFIG)) extensions.push('builtin:mcp')
  if (TOOLS_ADJUST.includes('+codemode')) extensions.push('builtin:codemode')

  const childEnv: Record<string, string> = {
    ...(agent.opts.env ?? {}),
    CASSIA_SESSION_ID: sessionId,
    ...(agent.opts.sharedSandbox ? { CASSIA_SHARED_SANDBOX: '1' } : {}),
  }

  const pi = new PiClient({
    cwd: agent.cwd,
    sessionDir: agent.sessionDir,
    model: agent.opts.model ?? MODEL,
    thinking: THINKING,
    systemPromptAppend: buildSystemPrompt(agent.opts.sharedSandbox),
    env: childEnv,
    extensions,
    toolsAdjust: TOOLS_ADJUST,
  })
  agent.pi = pi

  pi.on('event', (ev) => {
    if (agent.opts.sharedSandbox) trackSharedFileTool(sessionId, agent, ev)
    for (const out of agent.translator.translate(ev)) broadcast(sessionId, out)
  })
  pi.on('stderr', (s: string) => console.error(`[pi ${sessionId}]`, s.trimEnd()))
  pi.on('error', (e: Error) => console.error(`[pi ${sessionId}] spawn error:`, e.message))
  pi.on('ready', () => console.log(`[pi ${sessionId}] rpc ready  cwd=${agent.cwd} shared=${!!agent.opts.sharedSandbox}`))
  pi.on('exit', (code: number | null) => {
    console.error(`[pi ${sessionId}] exited with ${code}`)
    agent.activeFileTools.clear()
    fileGuard.onSessionClose(sessionId)
    // 主动关闭（delete_session）或自愈流程自己杀的 pi，不重复触发自愈
    if (agent.disposed || agent.reviving) return
    void reviveAgent(sessionId, `进程退出 code=${code}`)
  })

  pi.start()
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
      fileGuard.onWriteEnd(sessionId, agent.cwd, tracked.path, ev.isError !== true)
    }
  }
}

/**
 * pi 崩溃自愈：杀掉旧进程 → 重起 → switch_session 接回本会话落盘上下文 →
 * 广播诚实的状态（只影响本 session，绝不干扰共享沙箱内其他 session）。
 */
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

  // 先记下旧会话文件 —— 共享模式下只看本会话专属的 sessionDir，绝不误接其他会话
  const sessionFile = latestSessionFile(agent.cwd, agent.sessionDir)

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

/**
 * 找该会话最新的 pi 落盘文件：
 *   - 共享模式：直接查本会话专属的 sessionDir（与 cwd 解耦，绝不串会话）
 *   - 旧模式：沿用 pi 默认路径 ~/.pi/agent/sessions/<编码cwd>/
 */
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
      command?: string
      model?: string
      env?: Record<string, string>
      token?: string
      sharedSandbox?: boolean
      userId?: string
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
        }).clients.add(ws)
        console.log(`[ws] attached to ${sessionId} (shared=${!!msg.sharedSandbox})`)
        return
      }

      if (!sessionId || !authed) return

      if (msg.type === 'session_close') {
        closeSessionResources(sessionId)
        return
      }

      const agent = getAgent(sessionId)
      const { pi } = agent

      switch (msg.type) {
        case 'prompt':
        case 'steer': {
          if (!msg.text) break
          if (agent.reviving) {
            agent.pendingMsgs.push({ type: msg.type, text: msg.text })
            break
          }
          try {
            if (msg.type === 'prompt') pi.prompt(msg.text)
            else pi.steer(msg.text)
          } catch (e) {
            // pi 刚崩溃但 exit 事件尚未回调 —— 暂存消息等待自愈补发，不让异常外溢
            console.warn(`[pi ${sessionId}] 写入失败（暂存等自愈）:`, e instanceof Error ? e.message : e)
            agent.pendingMsgs.push({ type: msg.type, text: msg.text })
          }
          break
        }
        case 'abort':
          pi.abort()
          break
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
      // 故障隔离：单会话处理异常绝不拖死共享沙箱里的 agent-runtime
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
      a.pi.stop()
    }
    for (const c of consoles.values()) c.kill()
    server.close(() => process.exit(0))
  })
}
