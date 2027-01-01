import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { childEnvironment } from './child-env.js'
import { EventEmitter } from 'node:events'

/**
 * pi `--mode rpc` 的 JSON 行协议封装。
 *
 * 命令走 stdin（每行一个 JSON 对象，字段名是 `type` 不是 `command`），
 * 事件走 stdout。stderr 只有告警噪音，不参与协议。
 */

export interface PiClientOptions {
  cwd: string
  /**
   * 显式会话存储目录（`--session-dir`）。
   * 共享沙箱模式下多会话共用同一个 cwd（home），必须按 sessionId 隔离
   * 会话落盘目录，否则崩溃自愈时 switch_session 会串到其他会话的 .jsonl。
   */
  sessionDir?: string
  resumeFile?: string
  model?: string
  provider?: string
  thinking?: string
  /**
   * pi 1.1+ 的 --tools 增量调整项(如 ['+codemode'] 叠加 codemode,
   * ['-write'] 关掉 write)。空 = pi 默认工具集。
   */
  toolsAdjust?: string[]
  systemPromptAppend?: string
  bin?: string
  /** Internal session settings only. */
  env?: Record<string, string>
  /**
   * 显式加载的 pi 扩展路径（`-e`）。和 `--no-extensions` 不冲突 ——
   * 后者只是不自动发现，显式给的照加载。
   * 接受文件路径或 `builtin:<name>`：MCP 是内置扩展，`-ne` 会连它
   * 一起禁掉，配了 MCP 的会话要显式给 `builtin:mcp` 加回来。
   */
  extensions?: string[]
}

/** pi 输出事件（实测采集，见 docs/03-pi-rpc.md） */
export interface PiEvent {
  type: string
  [k: string]: unknown
}

export class PiClient extends EventEmitter {
  private child?: ChildProcessWithoutNullStreams
  private buf = ''
  private ready = false
  private reqSeq = 0
  /** reqKey(id 或 command) → 等待中的 response */
  private pending = new Map<string, { command: string; resolve: (e: PiEvent) => void; timer: NodeJS.Timeout }>()

  constructor(private opts: PiClientOptions) {
    super()
  }

  start(): void {
    const args = ['--mode', 'rpc', '--no-extensions', '--no-skills']
    if (this.opts.sessionDir) args.push('--session-dir', this.opts.sessionDir)
    if (this.opts.resumeFile) args.push('--session', this.opts.resumeFile)
    for (const ext of this.opts.extensions ?? []) args.push('-e', ext)
    if (this.opts.toolsAdjust?.length) args.push('--tools', this.opts.toolsAdjust.join(','))
    if (this.opts.model) args.push('--model', this.opts.model)
    if (this.opts.provider) args.push('--provider', this.opts.provider)
    if (this.opts.thinking) args.push('--thinking', this.opts.thinking)
    if (this.opts.systemPromptAppend) {
      args.push('--append-system-prompt', this.opts.systemPromptAppend)
    }

    const env = childEnvironment(this.opts.env)

    this.child = spawn(this.opts.bin ?? 'pi', args, {
      cwd: this.opts.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
    })

    // 共享沙箱里多个 pi 共存：向已崩溃子进程的 stdin 写入会异步触发 EPIPE，
    // 不挂 error 监听会变成未捕获异常拖死整个 agent-runtime 进程。
    this.child.stdin.on('error', (err) => {
      this.emit('stderr', `[stdin error] ${err.message}`)
    })
    this.child.stdout.on('data', (d: Buffer) => this.onStdout(d))
    this.child.stderr.on('data', (d: Buffer) => {
      const s = d.toString()
      // pi 会为未识别的 thinking level 之类打告警，不是错误
      if (!s.includes('Warning:')) this.emit('stderr', s)
    })
    this.child.on('exit', (code) => {
      this.ready = false
      // 进程没了，等 response 的请求全部落空 —— 立刻拒掉，别等各自的超时
      for (const [, p] of this.pending) {
        clearTimeout(p.timer)
        p.resolve({ type: 'response', command: p.command, success: false, error: `pi exited (${code})` })
      }
      this.pending.clear()
      this.emit('exit', code)
    })
    this.child.on('error', (err) => this.emit('error', err))
  }

  private onStdout(chunk: Buffer): void {
    this.buf += chunk.toString()
    let i: number
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i)
      this.buf = this.buf.slice(i + 1)
      if (!line.trim()) continue
      let ev: PiEvent
      try {
        ev = JSON.parse(line) as PiEvent
      } catch {
        this.emit('stderr', `[unparseable] ${line.slice(0, 200)}`)
        continue
      }
      // 第一个 response 意味着 RPC 循环已就绪
      if (!this.ready && ev.type === 'response') {
        this.ready = true
        this.emit('ready')
      }
      // request/response 配对：优先按 id 精确配对（支持并发 steer/get_state），回退 command
      if (ev.type === 'response') {
        const key = typeof ev.id === 'string' && this.pending.has(ev.id)
          ? ev.id
          : typeof ev.command === 'string'
            ? [...this.pending.entries()].find(([, v]) => v.command === ev.command)?.[0]
            : undefined
        if (key) {
          const p = this.pending.get(key)
          if (p) {
            this.pending.delete(key)
            clearTimeout(p.timer)
            p.resolve(ev)
          }
        }
      }
      this.emit('event', ev)
    }
  }

  private send(o: Record<string, unknown>): void {
    const c = this.child
    if (!c || c.killed || c.exitCode !== null || c.stdin.destroyed || !c.stdin.writable) {
      throw new Error('pi not running')
    }
    c.stdin.write(JSON.stringify(o) + '\n')
  }

  prompt(message: string): void {
    this.send({ type: 'prompt', message })
  }

  /** 任务执行中途插话干预 —— pi 原生就有，自己写循环要重新踩一遍 */
  steer(message: string): void {
    this.send({ type: 'steer', message })
  }

  /** 带 RPC 回执的插话：可得知 pi 是立即注入还是在空窗期排队 */
  steerWithAck(message: string, timeoutMs = 10_000): Promise<PiEvent> {
    return this.request('steer', { message }, timeoutMs)
  }

  /** 将 steering 模式设为 all，确保短时间连续多条插话按序全部送达 */
  setSteeringMode(mode: 'all' | 'one-at-a-time'): Promise<PiEvent> {
    return this.request('set_steering_mode', { mode }, 10_000)
  }

  /** 清空 pi 内部未消费的 steering/followUp 队列（abort 停止时调用） */
  clearQueue(): Promise<PiEvent> {
    return this.request('clear_queue', {}, 5_000)
  }

  /** 回应 pi 扩展发出的 extension_ui_request（审批卡确认/拒绝/超时/取消） */
  sendExtensionUiResponse(
    id: string,
    payload: { value?: string; confirmed?: boolean; cancelled?: boolean },
  ): void {
    try {
      this.send({ type: 'extension_ui_response', id, ...payload })
    } catch { /* pi 已退出 */ }
  }

  abort(): void {
    try {
      this.send({ type: 'abort' })
    } catch { /* pi 已退出，无需 abort */ }
  }

  /**
   * 宿主直接执行 bash（不经模型）。
   * 注意它走的是 `bash_execution_update`，delta 是**真增量**；
   * 而模型自己调 bash 工具走 `tool_execution_update`，是**累积快照**。
   */
  bash(command: string): void {
    this.send({ type: 'bash', command })
  }

  /**
   * 发一条带 id 关联的 RPC 命令并等它。看门狗探活（get_state）、
   * 崩溃自愈（switch_session）与插话回执（steer）都走这条。
   */
  request(command: string, payload: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<PiEvent> {
    const id = `rpc-${++this.reqSeq}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`request ${command} ${timeoutMs}ms 无响应`))
      }, timeoutMs)
      this.pending.set(id, { command, resolve, timer })
      try {
        this.send({ id, type: command, ...payload })
      } catch (e) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(e)
      }
    })
  }

  /** 看门狗探活。resolve 即活，reject/超时即死。 */
  async ping(timeoutMs = 15_000): Promise<boolean> {
    try {
      await this.request('get_state', {}, timeoutMs)
      return true
    } catch {
      return false
    }
  }

  /** 崩溃自愈：接回落盘的旧会话（活证据：scripts/e2e-chaos.mjs 场景 B） */
  switchSession(sessionPath: string): Promise<PiEvent> {
    return this.request('switch_session', { sessionPath }, 30_000)
  }

  /** 先礼后兵：SIGTERM 给 5s 体面退出的机会，再 SIGKILL */
  stop(): void {
    const c = this.child
    if (!c || c.killed || c.exitCode !== null) return
    try {
      c.kill('SIGTERM')
    } catch { /* 已退出 */ }
    setTimeout(() => {
      if (c.exitCode === null && c.signalCode === null) {
        try { c.kill('SIGKILL') } catch { /* 已退出 */ }
      }
    }, 5_000).unref()
  }
}
