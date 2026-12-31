import { EventEmitter } from 'node:events'
import WebSocket from 'ws'
import { ModelRelay, hostCredential, signChallenge, type ModelRequest } from './model-relay.js'
import type {
  AgentEvent,
  ApprovalOutcome,
  ApprovalSpec,
  LogLine,
  MemoryFileName,
  SessionKind,
} from '@cassia/shared'

/**
 * 控制面 ↔ 沙箱内 agent-runtime 的连接。
 *
 * 方向是**控制面主动拨出去**，不是 runtime 连回来。理由很实际：
 * E2B 的端口转发让沙箱有公网地址，而本地开发时控制面没有 —— 拨出去两边都成立。
 *
 * 断线自动重连。沙箱冷启动要几秒，第一次连必然失败，所以重连不是异常路径，
 * 是正常路径。
 */
export interface BridgeOptions {
  headers?: Record<string, string>
  model?: string
  /** 发给 runtime WS 的鉴权 token（agent-runtime 的 RUNTIME_AUTH_TOKEN） */
  token?: string
  /** 是否运行在共享沙箱模式 */
  sharedSandbox?: boolean
  /** 所属用户键（本地开发模式下用于区分不同用户的共享目录） */
  userId?: string
  /** 会话语义类型：main | side（MAIN_SIDE_CHAT=0 时省略） */
  sessionKind?: SessionKind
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
  /** Stage 6：宪法分层 + Prompt 组装流水线开关 */
  insights?: boolean
  promptPipeline?: boolean
}

/** Stage 6：runtime 上报的组装结果摘要（全文经 prompt_get 按需拉取） */
export interface BridgePromptAssemblyReport {
  schema: string
  promptVersion: string
  inputHash: string
  totalChars: number
  totalTokens: number
  elapsedMs: number
  cacheHit: boolean
  assembledAt: number
  layers: Array<{
    id: string
    title: string
    source: string
    version?: string
    hash: string
    chars: number
    tokens: number
    truncated: boolean
    conflicts: unknown[]
  }>
  conflicts: Array<{ file: string; line: number; text: string; rule: string; ruleLabel: string }>
  sessionKind: string
}

export interface BridgePromptSnapshot {
  ok: boolean
  report?: BridgePromptAssemblyReport
  text?: string
  error?: string
}

export interface BridgeToolRpcRequest {
  callId: string
  tool: string
  args: Record<string, unknown>
}

export interface BridgeApprovalRequest {
  approvalId: string
  toolCallId: string
  spec: ApprovalSpec
  timeoutMs: number
}

export interface BridgeApprovalResult {
  approvalId: string
  specHash?: string
  toolCallId?: string
  outcome: ApprovalOutcome
  summary?: string
}

export interface BridgeCircuitBroken {
  approvalId: string
  toolCallId: string
  spec: ApprovalSpec
  reason: string
}

export interface BridgeSteerAck {
  steerId: string
  ok: boolean
  disposition?: string
}

export interface BridgeAttachReady {
  ok: boolean
  restarted: boolean
  configKey?: string
  error?: string
}

export class RuntimeBridge extends EventEmitter {
  private ws?: WebSocket
  private relay?: ModelRelay
  private attached = false
  private closed = false
  private retry = 0
  private timer?: NodeJS.Timeout
  private heartbeat?: NodeJS.Timeout
  /** 发出 ping 后在等 pong —— 下个心跳周期还没等到就是半开僵尸连接 */
  private waitingPong = false
  private attachReadyState: BridgeAttachReady | null = null

  constructor(
    private url: string,
    private sessionId: string,
    private opts: BridgeOptions = {},
  ) {
    super()
  }

  connect(): void {
    if (this.closed) return
    const ws = new WebSocket(this.url, { headers: this.opts.headers })
    this.ws = ws

    const relay = new ModelRelay(this.opts.model || '', frame => {
      if (ws.readyState !== WebSocket.OPEN) return
      if (ws.bufferedAmount > 24 * 1024 * 1024) return ws.terminate()
      if (frame.end) this.emit('inference', {id:frame.id, phase:'end', status:frame.status})
      ws.send(JSON.stringify(frame))
    }, process.env, fetch, e => this.emit('inference', e))
    this.relay = relay
    const signed = !!hostCredential('CASSIA_SIGNING_KEY')
    const attach = (proof?: string) => {
      if (this.attached || this.closed || ws !== this.ws) return
      this.attached = true
      this.retry = 0
      this.waitingPong = false
      this.attachReadyState = null
      ws.send(JSON.stringify({
        type: 'attach',
        sessionId: this.sessionId,
        model: this.opts.model,
        proof,
        token: signed ? undefined : this.opts.token,
        sharedSandbox: this.opts.sharedSandbox,
        userId: this.opts.userId,
        sessionKind: this.opts.sessionKind,
        approvalGate: this.opts.approvalGate,
        memoryFiles: this.opts.memoryFiles,
        steerControlPlane: this.opts.steerControlPlane,
        approvalTimeoutMs: this.opts.approvalTimeoutMs,
        spacesEnabled: this.opts.spacesEnabled,
        schedulerEnabled: this.opts.schedulerEnabled,
        browserGuard: this.opts.browserGuard,
        vaultEnabled: this.opts.vaultEnabled,
        insights: this.opts.insights,
        promptPipeline: this.opts.promptPipeline,
      }))
      this.startHeartbeat()
      this.emit('open')
    }
    const handshake = setTimeout(() => { if (!this.attached) ws.terminate() }, 10000)
    handshake.unref()
    ws.on('open', () => { if (!signed) attach() })

    ws.on('message', (raw) => {
      this.waitingPong = false
      let msg: {
        type?: string
        challenge?: string
        event?: AgentEvent
        data?: string
        code?: number
        lines?: unknown[]
        approvalId?: string
        toolCallId?: string
        spec?: ApprovalSpec
        specHash?: string
        timeoutMs?: number
        outcome?: ApprovalOutcome
        summary?: string
        reason?: string
        steerId?: string
        ok?: boolean
        disposition?: string
        file?: MemoryFileName
        restarted?: boolean
        configKey?: string
        error?: string
        callId?: string
        tool?: string
        args?: Record<string, unknown>
        report?: unknown
        metrics?: unknown
        text?: string
      }
      try {
        msg = JSON.parse(raw.toString())
      } catch {
        return
      }
      if (!msg || ws !== this.ws) return
      if (!this.attached) {
        if (signed && msg.type === 'challenge' && typeof msg.challenge === 'string') {
          try { attach(signChallenge(msg.challenge, this.sessionId)) } catch { ws.terminate() }
        }
        return
      }
      if (msg.type === 'model_request' || msg.type === 'model_cancel') {
        void relay.receive(msg as ModelRequest)
        return
      }
      if (msg.type === 'inference_metrics') {
        this.emit('inference_metrics', msg.metrics)
        return
      }
      if (msg.type === 'event' && msg.event) {
        if (msg.event.type === 'statusUpdate' && msg.event.agentStatus !== 'running') relay.stop()
        this.emit('event', msg.event)
      }
      else if (msg.type === 'console' && typeof msg.data === 'string') this.emit('console', msg.data)
      else if (msg.type === 'console_exit') this.emit('console_exit', msg.code ?? 0)
      else if (msg.type === 'log_batch' && Array.isArray(msg.lines)) this.emit('log_batch', msg.lines as LogLine[])
      else if (msg.type === 'logs_snapshot' && Array.isArray(msg.lines)) this.emit('logs_snapshot', msg.lines as LogLine[])
      else if (msg.type === 'approval_request' && msg.approvalId && msg.spec) {
        this.emit('approval_request', {
          approvalId: msg.approvalId,
          toolCallId: msg.toolCallId ?? '',
          spec: msg.spec,
          timeoutMs: Number(msg.timeoutMs) || 60_000,
        } satisfies BridgeApprovalRequest)
      } else if (msg.type === 'approval_result' && msg.approvalId && msg.outcome) {
        this.emit('approval_result', {
          approvalId: msg.approvalId,
          specHash: msg.specHash,
          toolCallId: msg.toolCallId,
          outcome: msg.outcome,
          summary: msg.summary,
        } satisfies BridgeApprovalResult)
      } else if (msg.type === 'approval_circuit_broken' && msg.approvalId && msg.spec) {
        this.emit('approval_circuit_broken', {
          approvalId: msg.approvalId,
          toolCallId: msg.toolCallId ?? '',
          spec: msg.spec,
          reason: msg.reason ?? '熔断拦截',
        } satisfies BridgeCircuitBroken)
      } else if (msg.type === 'steer_ack' && msg.steerId) {
        this.emit('steer_ack', {
          steerId: msg.steerId,
          ok: msg.ok === true,
          disposition: msg.disposition,
        } satisfies BridgeSteerAck)
      } else if (msg.type === 'memory_file_changed' && msg.file) {
        this.emit('memory_file_changed', msg.file)
      } else if (msg.type === 'prompt_assembly' && msg.report) {
        this.emit('prompt_assembly', msg.report as BridgePromptAssemblyReport)
      } else if (msg.type === 'prompt_snapshot') {
        this.emit('prompt_snapshot', {
          ok: msg.ok === true,
          report: msg.report as BridgePromptAssemblyReport | undefined,
          text: typeof msg.text === 'string' ? msg.text : undefined,
          error: typeof msg.error === 'string' ? msg.error : undefined,
        } satisfies BridgePromptSnapshot)
      } else if (msg.type === 'tool_rpc_request' && msg.callId && msg.tool) {
        this.emit('tool_rpc_request', {
          callId: msg.callId,
          tool: msg.tool,
          args: msg.args && typeof msg.args === 'object' ? msg.args : {},
        } satisfies BridgeToolRpcRequest)
      } else if (msg.type === 'attach_ready') {
        const info: BridgeAttachReady = {
          ok: msg.ok === true,
          restarted: msg.restarted === true,
          configKey: msg.configKey,
          error: msg.error,
        }
        this.attachReadyState = info
        this.emit('attach_ready', info)
      }
    })
    ws.on('pong', () => {
      this.waitingPong = false
    })

    ws.on('error', (e) => this.emit('warn', e.message))
    ws.on('close', () => {
      clearTimeout(handshake)
      relay.stop()
      this.attached = false
      this.stopHeartbeat()
      this.attachReadyState = null
      if (this.closed) return
      if (++this.retry > MAX_RETRY) {
        this.emit('unreachable')
        return
      }
      const delay = Math.min(1000 * 2 ** (this.retry - 1), 10_000)
      this.emit('warn', `runtime 连接断开，${delay}ms 后重试`)
      this.timer = setTimeout(() => this.connect(), delay)
    })
  }

  private startHeartbeat(): void {
    this.stopHeartbeat()
    this.heartbeat = setInterval(() => {
      if (this.closed || this.ws?.readyState !== WebSocket.OPEN) return
      if (this.waitingPong) {
        this.ws?.terminate()
        return
      }
      this.waitingPong = true
      this.ws.ping()
    }, HEARTBEAT_MS)
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat)
    this.heartbeat = undefined
    this.waitingPong = false
  }

  private send(o: Record<string, unknown>): boolean {
    if (!this.attached || this.ws?.readyState !== WebSocket.OPEN) return false
    this.ws.send(JSON.stringify(o))
    return true
  }

  prompt(text: string, measure = false, htmlDelivery = false): boolean {
    const sent = this.send({ type: 'prompt', text, measure })
    if (sent) this.relay?.begin(htmlDelivery)
    return sent
  }

  steer(text: string, steerId?: string): boolean {
    return this.send({ type: 'steer', text, ...(steerId ? { steerId } : {}) })
  }

  approvalDecision(payload: {
    approvalId: string
    decision: 'approve' | 'deny'
    specHash: string
    reason?: string
  }): boolean {
    return this.send({ type: 'approval_decision', ...payload })
  }

  toolRpcResponse(callId: string, result: unknown): boolean {
    return this.send({ type: 'tool_rpc_response', callId, result })
  }

  abort(): boolean {
    this.relay?.stop()
    return this.send({ type: 'abort' })
  }

  consoleStart(cols: number, rows: number): boolean {
    return this.send({ type: 'console_start', cols, rows })
  }

  consoleInput(data: string): boolean {
    return this.send({ type: 'console_input', data })
  }

  consoleResize(cols: number, rows: number): boolean {
    return this.send({ type: 'console_resize', cols, rows })
  }

  consoleClose(): boolean {
    return this.send({ type: 'console_close' })
  }

  /** 拉取沙箱内该会话的日志全量快照（断线重连/日志面板打开时对账） */
  logsGet(): boolean {
    return this.send({ type: 'logs_get' })
  }

  /** Stage 6：拉取生效 Prompt 组装全文（查看器数据源，runtime 侧已脱敏） */
  promptGet(): boolean {
    return this.send({ type: 'prompt_get' })
  }

  getAttachReady(): BridgeAttachReady | null {
    return this.attachReadyState
  }

  /** 共享沙箱模式下删单个会话：通知 runtime 仅终止本会话的 pi 与 PTY，不杀共享沙箱 */
  closeSession(): boolean {
    return this.send({ type: 'session_close' })
  }

  close(): void {
    this.closed = true
    if (this.timer) clearTimeout(this.timer)
    this.stopHeartbeat()
    this.ws?.close()
  }
}

const HEARTBEAT_MS = 15_000
const MAX_RETRY = 6
