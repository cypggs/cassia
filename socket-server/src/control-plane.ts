import {
  nid,
  type AgentEvent,
  type JobInterruptPoint,
  type JobSnapshot,
  type JobStatus,
} from '@cassia/shared'

/**
 * Stage 3 插话式控制面核心组件（CAS-279）：
 *
 *   1. **JobRegistry（作业注册表）**：
 *      每个运行中任务拥有独立 jobId、状态机、当前阶段/工具、可中断点、插话计数、
 *      关联审批单与时间戳；所有状态变化产出标准 `JobSnapshot` 推送给前端状态条。
 *   2. **SessionEventQueue（统一事件队列）**：
 *      按会话串行化并按优先级调度所有控制面动作：
 *        - Priority 0（最高）：`abort` —— 清空待执行队列与挂起插话，立刻叫停
 *        - Priority 1（高）：`approval_decision` —— 立刻解锁挂起的 tool_call
 *        - Priority 2（高）：`steer` —— 抢在普通 prompt 之前高优先级注入运行中任务
 *        - Priority 3（普通）：`prompt` —— 新任务请求（如已有任务运行则平滑排队）
 */

export type QueueActionKind = 'abort' | 'approval_decision' | 'steer' | 'prompt'

const KIND_PRIORITY: Record<QueueActionKind, number> = {
  abort: 0,
  approval_decision: 1,
  steer: 2,
  prompt: 3,
}

interface InternalJob extends JobSnapshot {
  userId?: string
}

const MAX_RECENT_JOBS_PER_SESSION = 15

export class JobRegistry {
  private active = new Map<string, InternalJob>()
  private recent = new Map<string, InternalJob[]>()

  startJob(sessionId: string, goalPreview: string, userId?: string): JobSnapshot {
    const now = Date.now()
    const cleanGoal = goalPreview.replace(/\s+/g, ' ').trim().slice(0, 80)
    const job: InternalJob = {
      jobId: nid(),
      sessionId,
      userId,
      status: 'running',
      phase: '准备任务',
      interruptible: true,
      interruptPoint: 'preparing',
      steerCount: 0,
      pendingSteers: 0,
      goalPreview: cleanGoal,
      startedAt: now,
      updatedAt: now,
    }
    this.active.set(sessionId, job)
    return snapshotOf(job)
  }

  getActive(sessionId: string): JobSnapshot | null {
    const j = this.active.get(sessionId)
    return j ? snapshotOf(j) : null
  }

  isActive(sessionId: string): boolean {
    return this.active.has(sessionId)
  }

  markSteerQueued(sessionId: string): JobSnapshot | null {
    const j = this.active.get(sessionId)
    if (!j) return null
    j.pendingSteers++
    if (j.status !== 'awaiting_approval' && j.status !== 'stopping') {
      j.status = 'steering'
      j.phase = '插话排队中，即将注入'
    }
    j.updatedAt = Date.now()
    return snapshotOf(j)
  }

  markSteerInjected(sessionId: string): JobSnapshot | null {
    const j = this.active.get(sessionId)
    if (!j) return null
    if (j.pendingSteers > 0) j.pendingSteers--
    j.steerCount++
    if (j.status !== 'awaiting_approval' && j.status !== 'stopping') {
      j.status = 'steering'
      j.phase = '已注入插话，调整方向中'
    }
    j.updatedAt = Date.now()
    return snapshotOf(j)
  }

  markSteerFailed(sessionId: string): JobSnapshot | null {
    const j = this.active.get(sessionId)
    if (!j) return null
    if (j.pendingSteers > 0) j.pendingSteers--
    if (j.status === 'steering' && j.pendingSteers === 0) {
      j.status = 'running'
      j.phase = j.currentTool ? `执行中：${j.currentTool}` : '继续执行'
    }
    j.updatedAt = Date.now()
    return snapshotOf(j)
  }

  markAwaitingApproval(sessionId: string, approvalId: string, title: string): JobSnapshot | null {
    const j = this.active.get(sessionId)
    if (!j) return null
    j.status = 'awaiting_approval'
    j.pendingApprovalId = approvalId
    j.phase = `等待审批：${title}`
    j.interruptible = true
    j.interruptPoint = 'awaiting_approval'
    j.updatedAt = Date.now()
    return snapshotOf(j)
  }

  clearApprovalWait(sessionId: string, approvalId: string, nextPhase = '继续执行'): JobSnapshot | null {
    const j = this.active.get(sessionId)
    if (!j || j.pendingApprovalId !== approvalId) return null
    j.pendingApprovalId = undefined
    if (j.status === 'awaiting_approval') {
      j.status = 'running'
      j.phase = nextPhase
      j.interruptPoint = 'between_turns'
    }
    j.updatedAt = Date.now()
    return snapshotOf(j)
  }

  markStopping(sessionId: string): JobSnapshot | null {
    const j = this.active.get(sessionId)
    if (!j) return null
    j.status = 'stopping'
    j.phase = '正在停止…'
    j.interruptible = false
    j.interruptPoint = 'none'
    j.pendingSteers = 0
    j.pendingApprovalId = undefined
    j.updatedAt = Date.now()
    return snapshotOf(j)
  }

  finishJob(
    sessionId: string,
    finalStatus: 'completed' | 'aborted' | 'failed',
    phase?: string,
  ): JobSnapshot | null {
    const j = this.active.get(sessionId)
    if (!j) return null
    const now = Date.now()
    j.status = finalStatus
    j.phase =
      phase ??
      (finalStatus === 'aborted'
        ? '任务已停止'
        : finalStatus === 'failed'
          ? '任务失败'
          : '任务已完成')
    j.currentTool = undefined
    j.pendingApprovalId = undefined
    j.pendingSteers = 0
    j.interruptible = false
    j.interruptPoint = 'none'
    j.updatedAt = now
    j.endedAt = now
    this.active.delete(sessionId)
    const list = this.recent.get(sessionId) ?? []
    list.unshift(j)
    if (list.length > MAX_RECENT_JOBS_PER_SESSION) list.length = MAX_RECENT_JOBS_PER_SESSION
    this.recent.set(sessionId, list)
    return snapshotOf(j)
  }

  /** 根据 AgentEvent 更新活跃作业的状态、阶段与可中断点 */
  onAgentEvent(sessionId: string, event: AgentEvent): JobSnapshot | null {
    const j = this.active.get(sessionId)
    if (!j) return null
    const now = Date.now()

    if (event.type === 'statusUpdate') {
      if (event.agentStatus === 'running') {
        if (j.status !== 'stopping' && j.status !== 'awaiting_approval') {
          j.status = j.steerCount > 0 && j.status === 'steering' ? 'steering' : 'running'
          j.phase = '思考与规划中'
          j.interruptible = true
          j.interruptPoint = 'between_turns'
        }
        j.updatedAt = now
        return snapshotOf(j)
      }
      if (event.agentStatus === 'stopped') {
        const wasStopping = j.status === 'stopping' || event.brief === '任务已停止'
        return this.finishJob(sessionId, wasStopping ? 'aborted' : 'completed', event.brief)
      }
      if (event.agentStatus === 'failed') {
        return this.finishJob(sessionId, 'failed', event.brief ?? '任务失败')
      }
    }

    // Transition once per phase, without an extra job snapshot per token.
    if (event.type === 'chat' && event.sender === 'assistant' && !event.origin &&
        !event.noPersistent && j.status === 'running' && !j.currentTool &&
        j.phase !== '正在回复' && event.content.trim()) {
      j.phase = '正在回复'
      j.updatedAt = now
      return snapshotOf(j)
    }

    if (event.type === 'toolUsed') {
      if (event.status === 'running') {
        j.currentTool = event.brief ?? event.message.action
        if (j.status !== 'stopping' && j.status !== 'awaiting_approval') {
          j.status = 'running'
          j.phase = `执行中：${event.message.action}`
          j.interruptible = true
          j.interruptPoint = 'during_tool'
        }
        j.updatedAt = now
        return snapshotOf(j)
      }
      // 工具完成回到轮次间可中断点
      j.currentTool = undefined
      if (j.status !== 'stopping' && j.status !== 'awaiting_approval') {
        j.phase = '思考下一步'
        j.interruptible = true
        j.interruptPoint = 'between_turns'
      }
      j.updatedAt = now
      return snapshotOf(j)
    }

    if (event.type === 'liveStatus' && j.status !== 'stopping' && j.status !== 'awaiting_approval') {
      j.phase = event.text
      j.updatedAt = now
      return snapshotOf(j)
    }

    return null
  }

  listJobs(opts?: { userId?: string; sessionId?: string; limit?: number }): JobSnapshot[] {
    const limit = Math.max(1, Math.min(50, opts?.limit ?? 20))
    const all: InternalJob[] = []
    if (opts?.sessionId) {
      const a = this.active.get(opts.sessionId)
      if (a) all.push(a)
      for (const r of this.recent.get(opts.sessionId) ?? []) all.push(r)
    } else {
      for (const a of this.active.values()) all.push(a)
      for (const list of this.recent.values()) all.push(...list)
    }
    return all
      .filter((j) => (!opts?.userId ? true : j.userId === opts.userId))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit)
      .map(snapshotOf)
  }

  deleteSession(sessionId: string): void {
    this.active.delete(sessionId)
    this.recent.delete(sessionId)
  }
}

function snapshotOf(j: InternalJob): JobSnapshot {
  const { userId: _omit, ...snap } = j
  return { ...snap }
}

interface QueueEntry {
  id: number
  kind: QueueActionKind
  priority: number
  run: () => Promise<unknown>
  resolve: (value: unknown) => void
  reject: (err: unknown) => void
}

/**
 * 统一会话事件队列：
 *   - 单会话内按优先级有序消费（abort > approval_decision > steer > prompt），同优先级 FIFO；
 *   - 触发 abort 时可立刻清空队列中尚未执行的 steer / prompt，保证叫停即时生效；
 *   - 任何单个任务异常不会阻塞后续队列消费。
 */
export class SessionEventQueue {
  private queues = new Map<string, QueueEntry[]>()
  private draining = new Set<string>()
  private seq = 0

  enqueue<T>(sessionId: string, kind: QueueActionKind, run: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let list = this.queues.get(sessionId)
      if (!list) {
        list = []
        this.queues.set(sessionId, list)
      }

      // abort 到来时，立刻清理尚未执行的低优先级 prompt/steer（保留 approval_decision 以便审计落库）
      if (kind === 'abort') {
        this.cancelPending(sessionId)
      }

      const entry: QueueEntry = {
        id: ++this.seq,
        kind,
        priority: KIND_PRIORITY[kind],
        run: run as () => Promise<unknown>,
        resolve: resolve as (v: unknown) => void,
        reject,
      }

      // 按 priority 升序插入，同优先级保 FIFO
      let insertAt = list.length
      for (let i = 0; i < list.length; i++) {
        if (entry.priority < list[i].priority) {
          insertAt = i
          break
        }
      }
      list.splice(insertAt, 0, entry)

      if (!this.draining.has(sessionId)) {
        void this.drain(sessionId)
      }
    })
  }

  /** 同步清除队列中尚未开始的 prompt/steer，可由 abort 在入队前立即抢占调用 */
  cancelPending(sessionId: string): number {
    const list = this.queues.get(sessionId)
    if (!list) return 0
    let removed = 0
    for (let i = list.length - 1; i >= 0; i--) {
      const item = list[i]
      if (item.kind === 'prompt' || item.kind === 'steer') {
        list.splice(i, 1)
        item.resolve(undefined)
        removed++
      }
    }
    return removed
  }

  pendingCount(sessionId: string): number {
    return this.queues.get(sessionId)?.length ?? 0
  }

  clearSession(sessionId: string): void {
    const list = this.queues.get(sessionId)
    if (list) {
      for (const item of list) item.resolve(undefined)
      this.queues.delete(sessionId)
    }
  }

  private async drain(sessionId: string): Promise<void> {
    this.draining.add(sessionId)
    try {
      for (;;) {
        const list = this.queues.get(sessionId)
        if (!list || list.length === 0) break
        const next = list.shift()!
        try {
          const result = await next.run()
          next.resolve(result)
        } catch (err) {
          next.reject(err)
        }
      }
    } finally {
      this.draining.delete(sessionId)
      const list = this.queues.get(sessionId)
      if (list && list.length === 0) this.queues.delete(sessionId)
    }
  }
}

export type { JobInterruptPoint, JobStatus }

/**
 * 同步抢占式取消跟踪器：
 *   - `trigger(sessionId, jobId)` 在 abort 进入串行队列**之前**立刻递增会话 epoch、
 *     记录 abortedJobIds 并唤醒所有等待者（包括正在 await ensureRuntime / waitAndSend / steerAck 的协程）；
 *   - 保证准备阶段点击停止必然抢占 prompt 发送（顺序恒为 abort 先于任何发送，绝不先发后停）。
 */
export class SessionAbortTracker {
  private epochs = new Map<string, number>()
  private abortedJobs = new Set<string>()
  private waiters = new Map<string, Set<() => void>>()

  epoch(sessionId: string): number {
    return this.epochs.get(sessionId) ?? 0
  }

  trigger(sessionId: string, jobId?: string): number {
    const next = (this.epochs.get(sessionId) ?? 0) + 1
    this.epochs.set(sessionId, next)
    if (jobId) {
      this.abortedJobs.add(jobId)
      if (this.abortedJobs.size > 500) {
        const first = this.abortedJobs.values().next().value
        if (first) this.abortedJobs.delete(first)
      }
    }
    const set = this.waiters.get(sessionId)
    if (set) {
      this.waiters.delete(sessionId)
      for (const fn of set) fn()
    }
    return next
  }

  isAborted(sessionId: string, sinceEpoch: number, jobId?: string): boolean {
    if ((this.epochs.get(sessionId) ?? 0) !== sinceEpoch) return true
    if (jobId && this.abortedJobs.has(jobId)) return true
    return false
  }

  clearJob(jobId?: string): void {
    if (jobId) this.abortedJobs.delete(jobId)
  }

  waitAbort(sessionId: string, sinceEpoch: number, jobId?: string, timeoutMs?: number): Promise<boolean> {
    if (this.isAborted(sessionId, sinceEpoch, jobId)) return Promise.resolve(true)
    return new Promise<boolean>((resolve) => {
      let timer: NodeJS.Timeout | undefined
      const cleanup = () => {
        if (timer) clearTimeout(timer)
        this.waiters.get(sessionId)?.delete(onAbort)
      }
      const onAbort = () => {
        cleanup()
        resolve(true)
      }
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          cleanup()
          resolve(false)
        }, timeoutMs)
        timer.unref()
      }
      let set = this.waiters.get(sessionId)
      if (!set) {
        set = new Set()
        this.waiters.set(sessionId, set)
      }
      set.add(onAbort)
    })
  }

  async race<T>(
    sessionId: string,
    sinceEpoch: number,
    jobId: string | undefined,
    task: Promise<T>,
  ): Promise<{ aborted: true } | { aborted: false; value: T }> {
    // 防止被抢占后原 task 延迟 reject 触发 unhandledRejection
    task.catch(() => {})
    if (this.isAborted(sessionId, sinceEpoch, jobId)) {
      return { aborted: true }
    }
    let settled = false
    return new Promise<{ aborted: true } | { aborted: false; value: T }>((resolve, reject) => {
      const cleanup = () => {
        this.waiters.get(sessionId)?.delete(onAbort)
      }
      const onAbort = () => {
        if (settled) return
        settled = true
        cleanup()
        resolve({ aborted: true })
      }
      let set = this.waiters.get(sessionId)
      if (!set) {
        set = new Set()
        this.waiters.set(sessionId, set)
      }
      set.add(onAbort)

      task.then(
        (value) => {
          if (settled) return
          settled = true
          cleanup()
          if (this.isAborted(sessionId, sinceEpoch, jobId)) {
            resolve({ aborted: true })
          } else {
            resolve({ aborted: false, value })
          }
        },
        (err) => {
          if (settled) return
          settled = true
          cleanup()
          if (this.isAborted(sessionId, sinceEpoch, jobId)) {
            resolve({ aborted: true })
          } else {
            reject(err)
          }
        },
      )
    })
  }

  deleteSession(sessionId: string): void {
    this.trigger(sessionId)
    this.epochs.delete(sessionId)
  }
}
