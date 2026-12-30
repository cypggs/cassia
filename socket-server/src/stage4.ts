import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  classifyToolApproval,
  computeNextRunAt,
  detectNoReportMarker,
  isOnceScheduleExpr,
  isRemindScheduleExpr,
  MAX_CHECK_SCRIPT_BYTES,
  MAX_SCHEDULE_PROMPT_BYTES,
  MAX_SPACE_DATA_BYTES,
  MAX_SPACE_DESC_LEN,
  MAX_SPACE_HTML_BYTES,
  MAX_SPACE_PAYLOAD_BYTES,
  MAX_SPACE_TITLE_LEN,
  nid,
  normalizeCheckOutput,
  normalizeTimezone,
  parseScheduleExpr,
  redactSecretString,
  redactSecretsDeep,
  sanitizeSpaceData,
  sanitizeSpaceHtml,
  sanitizeSpaceSummaryText,
  type AgentEvent,
  type ChatEvent,
  type ChatOrigin,
  type ScheduledRunTrigger,
  type ScheduledTaskKind,
  type ScheduledTaskRecord,
  type ScheduledTaskRunRecord,
  type ScheduledTaskStatus,
  type ScheduleMutationResult,
  type ScheduleRunNowResult,
  type SpaceActionResult,
  type SpaceMutationResult,
  type SpaceRecord,
  type SpaceRunRecord,
  type SpaceSummary,
  type UsageReportEvent,
} from '@cassia/shared'
import { RuntimeBridge, type BridgeToolRpcRequest } from './bridge.js'
import { callAuxLlm } from './chat-assist.js'
import type { Commercial } from './commercial/index.js'
import type { RuntimeHandle } from './sandbox.js'
import { userSandboxKey, type CoreStore } from './store.js'

/**
 * Stage 4 控制面核心编排器（CAS-280）：
 *   1. Spaces（空间）：CRUD、沙箱化安全脱敏、动作派发（submit → 共享沙箱后台 Agent → saveResult 写回）与实时推送；
 *   2. 定时任务（Cron）+ 条件型 Hook：控制面轻量调度循环、共享沙箱无模型脚本轮询（变化才唤醒）、
 *      汇报回 main session 前的「今昔对比（Now-vs-Then）」防打扰闸门；
 *   3. 统一 Tool RPC 处理器：处理来自任意 pi 会话（主聊/旁聊/后台 worker）的 `space_*` 与 `schedule_*` 工具调用，
 *      严格绑定服务端鉴权后的 `ownerUserId`；
 *   4. 用户级鉴权 HTTP 端点：`/spaces/*` 与 `/schedules/*`。
 */

export interface BackgroundRunResult {
  ok: boolean
  text: string
  error?: string
}

export interface Stage4Deps {
  insights?: import('./insights.js').Insights
  store: CoreStore
  commercial: Commercial
  spacesEnabled: boolean
  schedulerEnabled: boolean
  model: string
  sharedSandbox: boolean
  approvalGate: boolean
  memoryFiles: boolean
  approvalTimeoutMs: number
  runtimeAuthToken: string
  /** 获取或唤醒该用户的共享沙箱句柄（并发安全） */
  ensureSandboxHandle(ownerUserId: string | null, reason: string): Promise<RuntimeHandle>
  /** 引用计数保护：后台任务执行期间保活用户共享沙箱，防止被空闲回收中断 */
  trackBackgroundRun<T>(ownerUserId: string | null, workerId: string, fn: () => Promise<T>): Promise<T>
  /** 统一向用户唯一的 main session 投递主动/定时汇报 */
  postReportToMain(
    userId: string | undefined,
    report: { origin: ChatOrigin; content: string },
  ): Promise<{ main: { id: string }; event: ChatEvent }>
  /** 向目标用户的在线 Socket 广播实时刷新事件 */
  emitToUser(ownerUserId: string | null, eventName: string, payload: unknown): void
  /** 可选覆盖后台 Agent 执行器（单元测试注入） */
  runBackgroundAgentOverride?: (opts: {
    ownerUserId: string | null
    workerId: string
    prompt: string
    handle: RuntimeHandle
    onToolRpc: (req: BridgeToolRpcRequest) => Promise<unknown>
  }) => Promise<BackgroundRunResult>
  /** 可选覆盖调度检查周期（默认 10s，测试可缩短） */
  tickIntervalMs?: number
  /** 后台任务单次执行超时（默认 150s） */
  bgTaskTimeoutMs?: number
}

function ownerOf(userId: string | null | undefined): string | null {
  const s = userId?.trim()
  return s ? s : null
}

function jsonBytes(v: unknown): number {
  return Buffer.byteLength(JSON.stringify(v ?? {}), 'utf8')
}

function jsonRes(res: ServerResponse, code: number, body: unknown): void {
  res.writeHead(code, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

async function readJsonBody(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.byteLength
    if (total > maxBytes) return null
    chunks.push(buf)
  }
  if (!total) return {}
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function validateSafeScript(script: string): string | null {
  const trimmed = script.trim()
  if (!trimmed) return '脚本不能为空'
  if (Buffer.byteLength(trimmed, 'utf8') > MAX_CHECK_SCRIPT_BYTES) {
    return `脚本长度超过上限（${Math.round(MAX_CHECK_SCRIPT_BYTES / 1024)}KB）`
  }
  const check = classifyToolApproval('bash', { command: trimmed })
  if (check) {
    return check.hardDenyReason ?? '无人值守脚本不能执行需要审批的操作'
  }
  if (redactSecretString(trimmed, trimmed.length) !== trimmed) return '脚本不能包含明文凭据'
  return null
}

// A claimed one-shot is already paused. A later rearm or edit invalidates this delivery.
function scheduleStillCurrent(
  previous: ScheduledTaskRecord,
  current: ScheduledTaskRecord,
  trigger: ScheduledRunTrigger,
  claimed = false,
) {
  if (trigger === 'manual') return true
  if (!claimed) return current.status === 'active'
  return current.status === 'paused' && current.nextRunAt == null &&
    previous.scheduleExpr === current.scheduleExpr && previous.prompt === current.prompt &&
    previous.checkScript === current.checkScript && previous.verifyScript === current.verifyScript
}

export class Stage4Manager {
  private tickTimer?: NodeJS.Timeout
  private ticking = false
  /** 按任务 ID 串行防重入，避免同一任务前一次尚未跑完又被下一次 tick 叠加唤醒 */
  private runningTaskIds = new Set<string>()
  private disposed = false
  // One writer per board. Each worker reads the preceding action's committed data.
  private spaceQueues = new Map<string, Promise<void>>()

  constructor(private deps: Stage4Deps) {}

  startScheduler(): void {
    if (!this.deps.schedulerEnabled || this.tickTimer) return
    const ms = Math.max(1_000, this.deps.tickIntervalMs ?? Number(process.env.SCHEDULER_TICK_MS ?? 10_000))
    this.tickTimer = setInterval(() => {
      void this.tickScheduler().catch((e) =>
        console.warn('[scheduler] tick 异常:', e instanceof Error ? e.message : e),
      )
    }, ms)
    this.tickTimer.unref()
  }

  stopScheduler(): void {
    this.disposed = true
    if (this.tickTimer) {
      clearInterval(this.tickTimer)
      this.tickTimer = undefined
    }
  }

  // ── Spaces 核心业务 ───────────────────────────────────────────────────

  async listSpaces(userId: string | null | undefined): Promise<SpaceSummary[]> {
    if (!this.deps.spacesEnabled) return []
    return this.deps.store.listSpaces(ownerOf(userId))
  }

  async getSpaceDetail(
    userId: string | null | undefined,
    spaceId: string,
  ): Promise<{ space: SpaceRecord; runs: SpaceRunRecord[] } | null> {
    if (!this.deps.spacesEnabled || !spaceId) return null
    const owner = ownerOf(userId)
    const space = await this.deps.store.getSpace(spaceId, owner)
    if (!space) return null
    const runs = await this.deps.store.listSpaceRuns(spaceId, owner, 25)
    return { space, runs }
  }

  async createSpace(
    userId: string | null | undefined,
    input: {
      title?: string
      description?: string
      icon?: string
      html?: string
      data?: Record<string, unknown>
      sourceSessionId?: string
    },
  ): Promise<SpaceMutationResult> {
    if (!this.deps.spacesEnabled) {
      return { ok: false, code: 'disabled', error: 'Spaces 功能未开启' }
    }
    const title = redactSecretString(String(input.title ?? '').trim(), MAX_SPACE_TITLE_LEN)
    const html = String(input.html ?? '')
    if (!title) return { ok: false, code: 'invalid', error: '空间标题不能为空' }
    if (!html.trim()) return { ok: false, code: 'invalid', error: '空间 HTML 不能为空' }
    if (Buffer.byteLength(html, 'utf8') > MAX_SPACE_HTML_BYTES) {
      return { ok: false, code: 'too_large', error: `空间 HTML 超过 ${Math.round(MAX_SPACE_HTML_BYTES / 1024)}KB 上限` }
    }
    const safeData = sanitizeSpaceData(input.data ?? {})
    if (jsonBytes(safeData) > MAX_SPACE_DATA_BYTES) {
      return { ok: false, code: 'too_large', error: `空间数据超过 ${Math.round(MAX_SPACE_DATA_BYTES / 1024)}KB 上限` }
    }
    const owner = ownerOf(userId)
    const space = await this.deps.store.createSpace({
      userId: owner,
      title,
      description: input.description ? redactSecretString(String(input.description).trim(), MAX_SPACE_DESC_LEN) : undefined,
      icon: input.icon ? redactSecretString(String(input.icon).trim(), 8) : '⊞',
      html: sanitizeSpaceHtml(html),
      data: safeData,
      sourceSessionId: input.sourceSessionId,
    })
    this.deps.emitToUser(owner, 'space_updated', { space })
    return { ok: true, space }
  }

  async updateSpace(
    userId: string | null | undefined,
    spaceId: string,
    patch: {
      title?: string
      description?: string
      icon?: string
      html?: string
      data?: Record<string, unknown>
      mergeData?: boolean
    },
  ): Promise<SpaceMutationResult> {
    if (!this.deps.spacesEnabled) {
      return { ok: false, code: 'disabled', error: 'Spaces 功能未开启' }
    }
    if (!spaceId) return { ok: false, code: 'invalid', error: '缺少 spaceId' }
    if (patch.html !== undefined && Buffer.byteLength(patch.html, 'utf8') > MAX_SPACE_HTML_BYTES) {
      return { ok: false, code: 'too_large', error: '空间 HTML 超出上限' }
    }
    if (patch.data !== undefined && jsonBytes(patch.data) > MAX_SPACE_DATA_BYTES) {
      return { ok: false, code: 'too_large', error: '空间数据超出上限' }
    }
    const owner = ownerOf(userId)
    const updated = await this.deps.store.updateSpace(spaceId, owner, {
      title: patch.title !== undefined ? redactSecretString(String(patch.title).trim(), MAX_SPACE_TITLE_LEN) : undefined,
      description:
        patch.description !== undefined ? redactSecretString(String(patch.description).trim(), MAX_SPACE_DESC_LEN) : undefined,
      icon: patch.icon !== undefined ? redactSecretString(String(patch.icon).trim(), 8) : undefined,
      html: patch.html !== undefined ? sanitizeSpaceHtml(patch.html) : undefined,
      data: patch.data !== undefined ? sanitizeSpaceData(patch.data) : undefined,
      mergeData: patch.mergeData,
    })
    if (!updated) return { ok: false, code: 'not_found', error: '空间不存在或无权访问' }
    this.deps.emitToUser(owner, 'space_updated', { space: updated })
    return { ok: true, space: updated }
  }

  async deleteSpace(userId: string | null | undefined, spaceId: string): Promise<boolean> {
    if (!this.deps.spacesEnabled || !spaceId) return false
    const owner = ownerOf(userId)
    const ok = await this.deps.store.deleteSpace(spaceId, owner)
    if (ok) this.deps.emitToUser(owner, 'space_deleted', { spaceId })
    return ok
  }

  /**
   * 空间「结果邮箱」写回（供 Agent 工具 `space_save_result` 调用）：
   * 原子更新空间 data/revision、结算对应 runId，并实时推送给用户打开的空间界面。
   */
  async saveSpaceResult(
    userId: string | null | undefined,
    input: {
      spaceId: string
      runId?: string
      patch?: Record<string, unknown>
      data?: Record<string, unknown>
      summary: string
      html?: string
    },
  ): Promise<{ ok: boolean; space?: SpaceRecord; run?: SpaceRunRecord; error?: string }> {
    if (!this.deps.spacesEnabled) return { ok: false, error: 'Spaces 功能未开启' }
    const owner = ownerOf(userId)
    const existing = await this.deps.store.getSpace(input.spaceId, owner)
    if (!existing) return { ok: false, error: '空间不存在或无权访问' }

    if (input.runId) {
      const run = await this.deps.store.getSpaceRun(input.runId)
      if (!run || run.spaceId !== input.spaceId || ownerOf(run.userId) !== owner || run.status !== 'running') {
        return { ok: false, error: '空间任务不存在或已经结束' }
      }
    }
    const summary = sanitizeSpaceSummaryText(String(input.summary ?? '已完成'), 400)
    const hasReplace = input.data && typeof input.data === 'object' && !Array.isArray(input.data)
    const hasPatch = input.patch && typeof input.patch === 'object' && !Array.isArray(input.patch)
    const dataToWrite = hasReplace
      ? sanitizeSpaceData(input.data)
      : hasPatch
        ? sanitizeSpaceData(input.patch)
        : undefined
    if (dataToWrite && jsonBytes(dataToWrite) > MAX_SPACE_DATA_BYTES) {
      return { ok: false, error: '写回数据超出大小上限' }
    }
    if (input.html !== undefined && Buffer.byteLength(input.html, 'utf8') > MAX_SPACE_HTML_BYTES) {
      return { ok: false, error: '空间 HTML 超出大小上限' }
    }

    const updatedSpace = await this.deps.store.updateSpace(input.spaceId, owner, {
      data: dataToWrite,
      mergeData: !hasReplace && !!hasPatch,
      html: input.html !== undefined ? sanitizeSpaceHtml(input.html) : undefined,
    })
    if (!updatedSpace) return { ok: false, error: '更新空间失败' }

    let updatedRun: SpaceRunRecord | undefined
    if (input.runId) {
      updatedRun = await this.deps.store.updateSpaceRun(input.runId, {
        status: 'completed',
        result: dataToWrite ?? updatedSpace.data,
        summary,
        finishedAt: Date.now(),
      })
    }

    this.deps.emitToUser(owner, 'space_updated', { space: updatedSpace, latestRun: updatedRun })
    if (updatedRun) {
      this.deps.emitToUser(owner, 'space_run_updated', { spaceId: updatedSpace.id, run: updatedRun })
    }
    return { ok: true, space: updatedSpace, run: updatedRun }
  }

  /**
   * 空间 Action 派发入口（submit → 派发后台 Agent 在共享沙箱执行 → saveResult 写回）：
   * 立即返回 `{ ok: true, run }`（前端不阻塞），后台执行完毕自动推 `space_updated` / `space_run_updated`。
   */
  async submitSpaceAction(
    userId: string | null | undefined,
    spaceId: string,
    input: { action?: string; payload?: Record<string, unknown>; prompt?: string },
  ): Promise<SpaceActionResult> {
    if (!this.deps.spacesEnabled) {
      return { ok: false, code: 'disabled', error: 'Spaces 功能未开启' }
    }
    const owner = ownerOf(userId)
    const space = await this.deps.store.getSpace(spaceId, owner)
    if (!space) return { ok: false, code: 'not_found', error: '空间不存在或无权访问' }

    const action = redactSecretString(String(input.action ?? 'action').trim(), 64) || 'action'
    const payload = sanitizeSpaceData(input.payload ?? {})
    if (jsonBytes(payload) > MAX_SPACE_PAYLOAD_BYTES) {
      return { ok: false, code: 'invalid', error: '动作参数体积超出上限' }
    }

    const main = await this.deps.store.ensureMainSession(owner ?? undefined)
    if (!(await this.deps.commercial.hasCredits(owner ?? undefined, main.id))) {
      return { ok: false, code: 'insufficient_credits', error: '积分不足，请充值后再试' }
    }

    const userPrompt = redactSecretString(String(input.prompt ?? '').trim(), 4_000)
    const now = Date.now()
    const run: SpaceRunRecord = {
      id: nid(),
      spaceId: space.id,
      userId: owner ?? undefined,
      action,
      payload,
      prompt: userPrompt || `处理空间动作 ${action}`,
      status: 'queued',
      createdAt: now,
    }
    await this.deps.store.createSpaceRun(run)
    this.deps.emitToUser(owner, 'space_run_updated', { spaceId: space.id, run })

    // 异步在共享沙箱内执行，立即把 queued run 回给前端
    const previous = this.spaceQueues.get(space.id) ?? Promise.resolve()
    const pending = previous.then(() => this.executeSpaceActionRun(owner, space.id, run))
      .catch(() => console.error(`[space:${space.id}] run=${run.id} 执行异常`))
      .finally(() => {
        if (this.spaceQueues.get(space.id) === pending) this.spaceQueues.delete(space.id)
      })
    this.spaceQueues.set(space.id, pending)

    return { ok: true, run }
  }

  private async executeSpaceActionRun(
    owner: string | null,
    spaceId: string,
    run: SpaceRunRecord,
  ): Promise<void> {
    const started = await this.deps.store.updateSpaceRun(run.id, {
      status: 'running',
      startedAt: Date.now(),
    })
    if (started) this.deps.emitToUser(owner, 'space_run_updated', { spaceId, run: started })

    const workerId = `bg-space-${run.id}`
    try {
      const latestSpace = await this.deps.store.getSpace(spaceId, owner)
      if (!latestSpace) {
        await this.deps.store.updateSpaceRun(run.id, {
          status: 'failed',
          error: '空间已被删除',
          finishedAt: Date.now(),
        })
        return
      }

      const dataPreview = JSON.stringify(latestSpace.data ?? {}).slice(0, 12_000)
      const payloadPreview = JSON.stringify(run.payload ?? {}).slice(0, 4_000)
      const fullPrompt = [
        `你正在处理用户交互空间「${latestSpace.title}」（spaceId=${latestSpace.id}）提交的后台动作任务。`,
        `runId: ${run.id}`,
        `action: ${run.action}`,
        `payload: ${payloadPreview}`,
        `当前空间 data（revision=${latestSpace.revision}）:\n${dataPreview}`,
        '',
        `任务要求：${run.prompt}`,
        '',
        '执行要求：',
        '1. 可在共享电脑（home 目录）执行所需计算、查文件或脚本；',
        `2. 完成后**必须**调用 \`space_save_result\` 工具，传入 \`spaceId: "${latestSpace.id}"\`、\`runId: "${run.id}"\`、更新后的 \`data\` 或 \`patch\` 以及简明 \`summary\`，将结果写回空间；`,
        '3. 严禁在写回数据或摘要中泄露任何 API Key、Token、密码或环境变量。',
      ].join('\n')

      const result = await this.runBackgroundAgent(owner, workerId, fullPrompt, undefined, run)

      // 若 Agent 已经调用了 space_save_result 完成写回，不覆盖它的结构化结果
      const curRun = await this.deps.store.getSpaceRun(run.id)
      if (curRun?.status === 'completed') return

      if (result.ok && result.text.trim()) {
        // 兜底：若模型直接输出文本未调 space_save_result，仍自动把结论写回结果邮箱
        const summary = sanitizeSpaceSummaryText(result.text.trim(), 400)
        await this.saveSpaceResult(owner, {
          spaceId,
          runId: run.id,
          patch: {
            lastActionResult: {
              runId: run.id,
              action: run.action,
              summary,
              updatedAt: Date.now(),
            },
          },
          summary,
        })
        return
      }

      const failedRun = await this.deps.store.updateSpaceRun(run.id, {
        status: 'failed',
        error: sanitizeSpaceSummaryText(result.error ?? '空间动作执行未返回结果', 260),
        finishedAt: Date.now(),
      })
      if (failedRun) this.deps.emitToUser(owner, 'space_run_updated', { spaceId, run: failedRun })
    } catch (e) {
      const failedRun = await this.deps.store.updateSpaceRun(run.id, {
        status: 'failed',
        error: sanitizeSpaceSummaryText(e instanceof Error ? e.message : String(e), 260),
        finishedAt: Date.now(),
      })
      if (failedRun) this.deps.emitToUser(owner, 'space_run_updated', { spaceId, run: failedRun })
    }
  }

  // ── 定时任务 + 条件型 Hook 核心业务 ────────────────────────────────────

  async listScheduledTasks(userId: string | null | undefined): Promise<ScheduledTaskRecord[]> {
    if (!this.deps.schedulerEnabled) return []
    return this.deps.store.listScheduledTasks(ownerOf(userId))
  }

  async listScheduledRuns(
    userId: string | null | undefined,
    taskId?: string,
    limit = 30,
  ): Promise<ScheduledTaskRunRecord[]> {
    if (!this.deps.schedulerEnabled) return []
    const owner = ownerOf(userId)
    if (taskId) return this.deps.store.listScheduledTaskRuns(taskId, owner, limit)
    return this.deps.store.listRecentScheduledRunsByUser(owner, limit)
  }

  async createScheduledTask(
    userId: string | null | undefined,
    input: {
      title?: string
      kind?: ScheduledTaskKind
      scheduleExpr?: string
      timezone?: string
      prompt?: string
      checkScript?: string
      verifyScript?: string
      status?: ScheduledTaskStatus
    },
  ): Promise<ScheduleMutationResult> {
    if (!this.deps.schedulerEnabled) {
      return { ok: false, code: 'disabled', error: '定时任务调度未开启' }
    }
    const title = redactSecretString(String(input.title ?? '').trim(), 100)
    if (!title) return { ok: false, code: 'invalid', error: '任务标题不能为空' }
    const kind: ScheduledTaskKind = input.kind === 'hook' ? 'hook' : 'cron'
    const parsed = parseScheduleExpr(String(input.scheduleExpr ?? ''))
    if (!parsed) {
      return {
        ok: false,
        code: 'invalid',
        error: '调度表达式不合法（支持 5 段 cron 如 "* * * * *" / "0 * * * *"、周期 "every 1m" / "every 1h" / "every 30s"、一次性执行 "once 1m" / "once 30s" / "once 1h" 或纯提醒 "remind 20s" / "remind 1m" / "remind 2h"）',
      }
    }
    if (kind === 'hook' && (parsed.type === 'once' || parsed.type === 'remind')) {
      return {
        ok: false,
        code: 'invalid',
        error: '条件型 Hook 不支持一次性表达式（once/remind），请使用 kind="cron" 或改用周期表达式',
      }
    }
    if (parsed.type === 'remind' && (input.checkScript?.trim() || input.verifyScript?.trim())) {
      return { ok: false, code: 'invalid', error: '纯提醒（remind）不支持 checkScript 或 verifyScript' }
    }
    const prompt = redactSecretString(String(input.prompt ?? '').trim(), Number.MAX_SAFE_INTEGER)
    if (!prompt) return { ok: false, code: 'invalid', error: '任务指令不能为空' }
    if (Buffer.byteLength(prompt, 'utf8') > MAX_SCHEDULE_PROMPT_BYTES) {
      return { ok: false, code: 'invalid', error: '任务指令过长' }
    }

    const checkScript = input.checkScript?.trim() || undefined
    const verifyScript = input.verifyScript?.trim() || undefined
    if (kind === 'hook' && !checkScript) {
      return { ok: false, code: 'invalid', error: '条件型 Hook 必须提供轻量 checkScript' }
    }
    if (checkScript) {
      const err = validateSafeScript(checkScript)
      if (err) return { ok: false, code: 'invalid', error: err }
    }
    if (verifyScript) {
      const err = validateSafeScript(verifyScript)
      if (err) return { ok: false, code: 'invalid', error: err }
    }

    const tz = normalizeTimezone(input.timezone)
    const now = Date.now()
    const status: ScheduledTaskStatus = input.status === 'paused' ? 'paused' : 'active'
    // 条件型 Hook 首次激活后在下一轮调度立刻采集基线（无需空等首个整小时周期），后续按 scheduleExpr 轮询
    const nextRunAt =
      status === 'active'
        ? kind === 'hook'
          ? now
          : computeNextRunAt(parsed.normalized, now, tz) ?? undefined
        : undefined
    const owner = ownerOf(userId)

    if (nextRunAt === undefined && status === 'active') {
      return { ok: false, code: 'invalid', error: '调度周期内没有有效日期' }
    }
    const task = await this.deps.store.createScheduledTask({
      userId: owner,
      title,
      kind,
      scheduleExpr: parsed.normalized,
      timezone: tz,
      prompt,
      checkScript,
      verifyScript,
      status,
      nextRunAt,
      now,
    })
    this.deps.emitToUser(owner, 'schedule_updated', { task })
    return { ok: true, task }
  }

  async updateScheduledTask(
    userId: string | null | undefined,
    taskId: string,
    patch: {
      title?: string
      scheduleExpr?: string
      timezone?: string
      prompt?: string
      checkScript?: string | null
      verifyScript?: string | null
      status?: ScheduledTaskStatus
    },
  ): Promise<ScheduleMutationResult> {
    if (!this.deps.schedulerEnabled) {
      return { ok: false, code: 'disabled', error: '定时任务调度未开启' }
    }
    const owner = ownerOf(userId)
    const cur = await this.deps.store.getScheduledTask(taskId, owner)
    if (!cur) return { ok: false, code: 'not_found', error: '定时任务不存在或无权访问' }

    let nextExpr = cur.scheduleExpr
    if (patch.scheduleExpr !== undefined) {
      const parsed = parseScheduleExpr(patch.scheduleExpr)
      if (!parsed) return { ok: false, code: 'invalid', error: '调度表达式不合法' }
      if (cur.kind === 'hook' && (parsed.type === 'once' || parsed.type === 'remind')) {
        return { ok: false, code: 'invalid', error: '条件型 Hook 不支持一次性表达式（once/remind）' }
      }
      nextExpr = parsed.normalized
    }
    const nextTz = patch.timezone !== undefined ? normalizeTimezone(patch.timezone) : cur.timezone
    const nextStatus = patch.status === 'active' || patch.status === 'paused' ? patch.status : cur.status

    if (typeof patch.checkScript === 'string' && patch.checkScript.trim()) {
      const err = validateSafeScript(patch.checkScript)
      if (err) return { ok: false, code: 'invalid', error: err }
    }
    if (typeof patch.verifyScript === 'string' && patch.verifyScript.trim()) {
      const err = validateSafeScript(patch.verifyScript)
      if (err) return { ok: false, code: 'invalid', error: err }
    }
    if (cur.kind === 'hook' && patch.checkScript !== undefined && !patch.checkScript?.trim()) {
      return { ok: false, code: 'invalid', error: '条件型 Hook 的 checkScript 不能为空' }
    }
    if (isRemindScheduleExpr(nextExpr)) {
      const nextCheckScript = patch.checkScript !== undefined ? patch.checkScript?.trim() || undefined : cur.checkScript
      const nextVerifyScript = patch.verifyScript !== undefined ? patch.verifyScript?.trim() || undefined : cur.verifyScript
      if (nextCheckScript || nextVerifyScript) {
        return { ok: false, code: 'invalid', error: '纯提醒（remind）不支持 checkScript 或 verifyScript' }
      }
      const nextPrompt = patch.prompt !== undefined
        ? redactSecretString(String(patch.prompt).trim(), MAX_SCHEDULE_PROMPT_BYTES)
        : cur.prompt
      if (!nextPrompt) return { ok: false, code: 'invalid', error: '提醒文案不能为空' }
    }

    const now = Date.now()
    const isOnce = isOnceScheduleExpr(nextExpr)
    const recomputeNext =
      patch.scheduleExpr !== undefined ||
      (patch.timezone !== undefined && !isOnce) ||
      (patch.status === 'active' && cur.status !== 'active')
    const nextRunAt =
      nextStatus === 'paused'
        ? null
        : recomputeNext
          ? computeNextRunAt(nextExpr, now, nextTz)
          : cur.nextRunAt ?? computeNextRunAt(nextExpr, now, nextTz)

    if (nextRunAt == null && nextStatus === 'active') {
      return { ok: false, code: 'invalid', error: '调度周期内没有有效日期' }
    }
    const updated = await this.deps.store.updateScheduledTask(taskId, owner, {
      title: patch.title !== undefined ? redactSecretString(String(patch.title).trim(), 100) || cur.title : undefined,
      scheduleExpr: patch.scheduleExpr !== undefined ? nextExpr : undefined,
      timezone: patch.timezone !== undefined ? nextTz : undefined,
      prompt: patch.prompt !== undefined ? redactSecretString(String(patch.prompt).trim(), MAX_SCHEDULE_PROMPT_BYTES) : undefined,
      checkScript: patch.checkScript !== undefined ? (patch.checkScript?.trim() || null) : undefined,
      verifyScript: patch.verifyScript !== undefined ? (patch.verifyScript?.trim() || null) : undefined,
      status: nextStatus,
      nextRunAt,
      resetBaseline: patch.checkScript !== undefined && patch.checkScript?.trim() !== cur.checkScript,
      now,
    })
    if (!updated) return { ok: false, code: 'not_found', error: '定时任务不存在或无权访问' }
    this.deps.emitToUser(owner, 'schedule_updated', { task: updated })
    return { ok: true, task: updated }
  }

  async deleteScheduledTask(userId: string | null | undefined, taskId: string): Promise<boolean> {
    if (!this.deps.schedulerEnabled || !taskId) return false
    const owner = ownerOf(userId)
    const ok = await this.deps.store.deleteScheduledTask(taskId, owner)
    if (ok) this.deps.emitToUser(owner, 'schedule_deleted', { taskId })
    return ok
  }

  /** 手动立即执行（用户点「立即运行」或 E2E 加速验证 hook 轮询） */
  async runScheduledTaskNow(
    userId: string | null | undefined,
    taskId: string,
    opts?: { forceWake?: boolean },
  ): Promise<ScheduleRunNowResult> {
    if (!this.deps.schedulerEnabled) {
      return { ok: false, code: 'disabled', error: '定时任务调度未开启' }
    }
    const owner = ownerOf(userId)
    const task = await this.deps.store.getScheduledTask(taskId, owner)
    if (!task) return { ok: false, code: 'not_found', error: '定时任务不存在或无权访问' }
    if (this.runningTaskIds.has(task.id)) {
      return { ok: false, code: 'already_running', error: '该任务正在执行中' }
    }
    return this.executeScheduledTask(task, 'manual', opts?.forceWake === true)
  }

  /** 控制面定时扫描：只执行 status='active' 且到点的任务（暂停后绝不再执行） */
  async tickScheduler(now = Date.now()): Promise<number> {
    if (!this.deps.schedulerEnabled || this.disposed || this.ticking) return 0
    this.ticking = true
    let triggered = 0
    try {
      const due = await this.deps.store.listDueScheduledTasks(now)
      for (const task of due) {
        if (this.disposed) break
        if (task.status !== 'active') continue
        // Never run anonymous jobs after switching to authenticated mode or vice versa.
        if (Boolean(task.userId) !== this.deps.commercial.enabled) continue
        if (this.runningTaskIds.has(task.id)) continue
        const parsed = parseScheduleExpr(task.scheduleExpr)
        if (!parsed) continue
        if (task.kind === 'hook' && (parsed.type === 'once' || parsed.type === 'remind')) continue
        const isOnce = parsed.type === 'once' || parsed.type === 'remind'
        const nextRunAt = isOnce ? null : computeNextRunAt(task.scheduleExpr, now, task.timezone)
        if (!isOnce && nextRunAt == null) continue
        // 先在存储中原子领取：周期任务推进 next_run_at，一次性任务直接暂停并清空 next_run_at，
        // 确保并发、失败或重启都不会自动重复触发
        const claimed = await this.deps.store.updateScheduledTaskRuntimeState(task.id, {
          nextRunAt,
          now,
          expectedDueAt: task.nextRunAt ?? null,
          expectedScheduleExpr: task.scheduleExpr,
        })
        if (!claimed) continue
        if (isOnce) {
          this.deps.emitToUser(ownerOf(claimed.userId), 'schedule_updated', { task: claimed })
        }
        triggered++
        const trigger: ScheduledRunTrigger = task.kind === 'hook' ? 'hook_change' : 'cron'
        void this.executeScheduledTask(claimed, trigger, false, isOnce).catch((e) =>
          console.error(`[scheduler] task=${task.id} 执行异常:`, e),
        )
      }
      return triggered
    } finally {
      this.ticking = false
    }
  }

  private async executeScheduledTask(
    task: ScheduledTaskRecord,
    trigger: ScheduledRunTrigger,
    forceWake: boolean,
    oneShotClaimed = false,
  ): Promise<ScheduleRunNowResult> {
    if (this.runningTaskIds.has(task.id)) {
      return { ok: false, code: 'already_running', error: '任务已在运行中' }
    }
    this.runningTaskIds.add(task.id)
    const owner = ownerOf(task.userId)
    const startedAt = Date.now()
    let runningId: string | undefined

    try {
      // ── 0. 显式纯提醒（kind=cron + scheduleExpr=remind Ns/Nm/Nh）：固定文案原样直达主聊天 ──
      // 不启动沙箱、模型或脚本工具，不做 LLM 改写/今昔对比，不增加 wakeCount，agentAwakened=false。
      if (isRemindScheduleExpr(task.scheduleExpr)) {
        const current = await this.deps.store.getScheduledTask(task.id, owner)
        if (!current || !scheduleStillCurrent(task, current, trigger, oneShotClaimed) ||
            current.prompt !== task.prompt || current.scheduleExpr !== task.scheduleExpr) {
          return { ok: false, code: 'not_found', error: '任务已暂停、删除或修改' }
        }
        task = current
        const content = redactSecretString(task.prompt, MAX_SCHEDULE_PROMPT_BYTES)
        const summary = sanitizeSpaceSummaryText(content, 260)
        const runId = nid()
        const runningRun: ScheduledTaskRunRecord = {
          id: runId,
          taskId: task.id,
          userId: owner ?? undefined,
          triggerType: trigger,
          status: 'running',
          agentAwakened: false,
          startedAt,
        }
        await this.deps.store.createScheduledTaskRun(runningRun)
        runningId = runId
        this.deps.emitToUser(owner, 'schedule_run_updated', { taskId: task.id, run: runningRun })

        // 投递前复核归属、删除/暂停/重排及内容修改，防止已失效的旧提醒发出
        const latest = await this.deps.store.getScheduledTask(task.id, owner)
        if (!latest || ownerOf(latest.userId) !== owner ||
            !scheduleStillCurrent(task, latest, trigger, oneShotClaimed) ||
            latest.prompt !== task.prompt || latest.scheduleExpr !== task.scheduleExpr) {
          const suppressedRun = await this.deps.store.updateScheduledTaskRun(runId, {
            status: 'suppressed',
            agentAwakened: false,
            nowThenVerdict: 'obsolete_suppressed',
            nowThenReason: '任务已删除、暂停、重新安排或修改，取消旧提醒',
            summary: '已取消旧提醒（未投递）',
            finishedAt: Date.now(),
          })
          const updatedTask = await this.deps.store.updateScheduledTaskRuntimeState(task.id, {
            lastRunStatus: 'suppressed',
            lastRunSummary: suppressedRun?.summary ?? '已取消旧提醒',
          })
          if (updatedTask) this.deps.emitToUser(owner, 'schedule_updated', { task: updatedTask })
          if (suppressedRun) this.deps.emitToUser(owner, 'schedule_run_updated', { taskId: task.id, run: suppressedRun })
          return { ok: true, run: suppressedRun, task: updatedTask }
        }

        const { event } = await this.deps.postReportToMain(owner ?? undefined, {
          origin: {
            kind: 'scheduled',
            sourceTitle: task.title,
            sourceTaskId: task.id,
          },
          content,
        })
        const reportedRun = await this.deps.store.updateScheduledTaskRun(runId, {
          status: 'reported',
          agentAwakened: false,
          nowThenVerdict: 'skipped',
          nowThenReason: '纯提醒原文直达主聊天，未启动沙箱、模型或工具',
          reportEventId: event.id,
          summary,
          finishedAt: Date.now(),
        })
        const updatedTask = await this.deps.store.updateScheduledTaskRuntimeState(task.id, {
          lastRunAt: startedAt,
          lastRunStatus: 'reported',
          lastRunSummary: summary,
        })
        if (updatedTask) this.deps.emitToUser(owner, 'schedule_updated', { task: updatedTask })
        if (reportedRun) this.deps.emitToUser(owner, 'schedule_run_updated', { taskId: task.id, run: reportedRun })
        return { ok: true, run: reportedRun, task: updatedTask }
      }

      const handle = await this.deps.ensureSandboxHandle(owner, `schedule:${task.id}`)

      const current = await this.deps.store.getScheduledTask(task.id, owner)
      if (!current || !scheduleStillCurrent(task, current, trigger, oneShotClaimed)) {
        return { ok: false, code: 'not_found', error: '任务已暂停或删除' }
      }
      task = current
      // ── 1. 条件型 Hook：先在共享沙箱跑轻量脚本，输出指纹无变化时不唤醒模型（零 token）──
      let beforeHash: string | undefined = task.lastCheckHash
      let beforeOutput: string | undefined = task.lastCheckOutput
      let triggerHash: string | undefined
      let triggerOutput: string | undefined

      for (const script of [task.checkScript, task.verifyScript]) {
        if (!script) continue
        const error = validateSafeScript(script)
        if (error) throw new Error(error)
      }
      if (task.kind === 'hook' && task.checkScript) {
        const res = await handle.execCommand(task.checkScript, { timeoutMs: 15_000 })
        const norm = normalizeCheckOutput(res.stdout, res.stderr, res.exitCode)
        const redactedOut = redactSecretString(norm.normalized, 2_000)
        triggerHash = norm.hash
        triggerOutput = redactedOut

        // 1a. 首次采集基线（未强制唤醒时只记基线，不烧 token）
        if (!task.lastCheckHash && !forceWake) {
          const run: ScheduledTaskRunRecord = {
            id: nid(),
            taskId: task.id,
            userId: owner ?? undefined,
            triggerType: trigger,
            status: 'baseline',
            agentAwakened: false,
            checkOutputAfter: redactedOut,
            nowThenVerdict: 'skipped',
            nowThenReason: '首次采集基线快照，未唤醒模型（零 token）',
            summary: `基线已记录（exit=${res.exitCode}）：${redactedOut.slice(0, 120) || '(empty)'}`,
            startedAt,
            finishedAt: Date.now(),
          }
          await this.deps.store.createScheduledTaskRun(run)
          const updatedTask = await this.deps.store.updateScheduledTaskRuntimeState(task.id, {
            lastCheckHash: norm.hash,
            lastCheckOutput: redactedOut,
            lastCheckAt: startedAt,
            checkCountDelta: 1,
            lastRunStatus: 'baseline',
            lastRunSummary: run.summary,
          })
          if (updatedTask) this.deps.emitToUser(owner, 'schedule_updated', { task: updatedTask })
          this.deps.emitToUser(owner, 'schedule_run_updated', { taskId: task.id, run })
          return { ok: true, run, task: updatedTask }
        }

        // 1b. 指纹未变化（非强制唤醒）→ 零 token 跳过！
        if (task.lastCheckHash === norm.hash && !forceWake) {
          const updatedTask = await this.deps.store.updateScheduledTaskRuntimeState(task.id, {
            lastCheckAt: startedAt,
            checkCountDelta: 1,
            lastRunStatus: 'unchanged',
            lastRunSummary: '条件未变化（轻量脚本轮询，未唤醒模型）',
          })
          if (updatedTask) this.deps.emitToUser(owner, 'schedule_updated', { task: updatedTask })
          return { ok: true, task: updatedTask }
        }

        // 1c. 条件变化（或手动触发）→ 更新检查指纹并进入唤醒流程
        await this.deps.store.updateScheduledTaskRuntimeState(task.id, {
          lastCheckHash: norm.hash,
          lastCheckOutput: redactedOut,
          lastCheckAt: startedAt,
          checkCountDelta: 1,
          lastRunAt: startedAt,
          lastRunStatus: 'running',
        })
      } else {
        // Cron 任务：若可选配了 checkScript，顺手采集实时快照喂给模型
        if (task.checkScript) {
          const res = await handle.execCommand(task.checkScript, { timeoutMs: 15_000 })
          const norm = normalizeCheckOutput(res.stdout, res.stderr, res.exitCode)
          beforeHash = task.lastCheckHash
          beforeOutput = task.lastCheckOutput
          triggerHash = norm.hash
          triggerOutput = redactSecretString(norm.normalized, 2_000)
        }
        await this.deps.store.updateScheduledTaskRuntimeState(task.id, {
          ...(triggerHash ? { lastCheckHash: triggerHash, lastCheckOutput: triggerOutput, lastCheckAt: startedAt } : {}),
          ...(task.checkScript ? { checkCountDelta: 1 } : {}),
          lastRunAt: startedAt,
          lastRunStatus: 'running',
        })
      }

      // ── 2. 积分检查 & 记录 running 运行实例 ──
      const main = await this.deps.store.ensureMainSession(owner ?? undefined)
      if (!(await this.deps.commercial.hasCredits(owner ?? undefined, main.id))) {
        const failedRun: ScheduledTaskRunRecord = {
          id: nid(),
          taskId: task.id,
          userId: owner ?? undefined,
          triggerType: trigger,
          status: 'failed',
          agentAwakened: false,
          error: '积分不足，已跳过本次执行',
          startedAt,
          finishedAt: Date.now(),
        }
        await this.deps.store.createScheduledTaskRun(failedRun)
        const updatedTask = await this.deps.store.updateScheduledTaskRuntimeState(task.id, {
          lastRunStatus: 'failed',
          lastRunSummary: failedRun.error,
        })
        if (updatedTask) this.deps.emitToUser(owner, 'schedule_updated', { task: updatedTask })
        this.deps.emitToUser(owner, 'schedule_run_updated', { taskId: task.id, run: failedRun })
        return { ok: false, code: 'insufficient_credits', error: failedRun.error, run: failedRun, task: updatedTask }
      }

      const active = await this.deps.store.getScheduledTask(task.id, owner)
      if (!active || !scheduleStillCurrent(task, active, trigger, oneShotClaimed)) {
        return { ok: false, code: 'not_found', error: '任务已暂停或删除' }
      }
      const runId = nid()
      const runningRun: ScheduledTaskRunRecord = {
        id: runId,
        taskId: task.id,
        userId: owner ?? undefined,
        triggerType: trigger,
        status: 'running',
        agentAwakened: true,
        checkOutputBefore: beforeOutput,
        checkOutputAfter: triggerOutput,
        startedAt,
      }
      await this.deps.store.updateScheduledTaskRuntimeState(task.id, { wakeCountDelta: 1 })
      await this.deps.store.createScheduledTaskRun(runningRun)
      runningId = runId
      this.deps.emitToUser(owner, 'schedule_run_updated', { taskId: task.id, run: runningRun })

      // ── 3. 在共享沙箱内唤醒后台 Agent 执行任务 ──
      const isOnce = isOnceScheduleExpr(task.scheduleExpr)
      const promptLines = [
        `你正在执行用户的${task.kind === 'hook' ? '条件触发型 Hook' : isOnce ? '一次性定时任务' : '定时任务'}「${task.title}」（taskId=${task.id}）。`,
        `触发方式：${trigger === 'manual' ? '手动触发' : task.kind === 'hook' ? '条件变化触发' : isOnce ? '一次性定时到点触发' : '定时到点触发'}`,
        `触发时间：${new Date(startedAt).toISOString()}`,
      ]
      if (task.kind === 'hook' && triggerOutput !== undefined) {
        promptLines.push(
          '',
          `[条件变化快照（昔 → 今）]`,
          `变化前基线：${beforeOutput ?? '(首次)'}`,
          `变化后现状：${triggerOutput || '(empty)'}`,
        )
      } else if (triggerOutput !== undefined) {
        promptLines.push('', `[前置检查输出]\n${triggerOutput}`)
      }
      promptLines.push(
        '',
        `[任务指令]\n${task.prompt}`,
        '',
        '输出规范：',
        '1. 你的回复将经「今昔对比」核验后自动汇报到用户主聊天（main），请简明、准确、直达结论（严禁包含任何密钥/Token）；',
        '2. 如果你在共享沙箱里核实后发现触发原因已消失或目前没有任何需要打扰用户的事项，请在回复最开头输出 `[NO_REPORT]` 并附一句简短理由，系统将静默取消汇报。',
      )

      const workerId = `bg-sched-${runId}`
      const bg = await this.runBackgroundAgent(owner, workerId, promptLines.join('\n'), handle)
      if (!bg.ok) {
        const failedRun = await this.deps.store.updateScheduledTaskRun(runId, {
          status: 'failed',
          error: sanitizeSpaceSummaryText(bg.error ?? '任务执行失败', 260),
          finishedAt: Date.now(),
        })
        const updatedTask = await this.deps.store.updateScheduledTaskRuntimeState(task.id, {
          lastRunStatus: 'failed',
          lastRunSummary: failedRun?.error ?? '任务执行失败',
        })
        if (updatedTask) this.deps.emitToUser(owner, 'schedule_updated', { task: updatedTask })
        if (failedRun) this.deps.emitToUser(owner, 'schedule_run_updated', { taskId: task.id, run: failedRun })
        return { ok: false, code: 'error', error: failedRun?.error, run: failedRun, task: updatedTask }
      }

      // ── 4. 发出前「今昔对比（Now-vs-Then）」检查：理由已消失就不打扰 ──
      const nowThen = await this.evaluateNowVsThen({
        task,
        owner,
        trigger,
        oneShotClaimed,
        startedAt,
        draftReport: bg.text,
        handle,
        beforeHash,
        triggerHash,
        mainSessionId: main.id,
      })

      if (!nowThen.deliver) {
        const suppressedRun = await this.deps.store.updateScheduledTaskRun(runId, {
          status: 'suppressed',
          checkOutputAfter: nowThen.latestOutput ?? triggerOutput,
          nowThenVerdict: 'obsolete_suppressed',
          nowThenReason: nowThen.reason,
          summary: `已静默取消汇报：${nowThen.reason}`,
          finishedAt: Date.now(),
        })
        const updatedTask = await this.deps.store.updateScheduledTaskRuntimeState(task.id, {
          ...(nowThen.latestHash !== undefined
            ? { lastCheckHash: nowThen.latestHash, lastCheckOutput: nowThen.latestOutput ?? '' }
            : {}),
          lastRunStatus: 'suppressed',
          lastRunSummary: suppressedRun?.summary ?? nowThen.reason,
        })
        if (updatedTask) this.deps.emitToUser(owner, 'schedule_updated', { task: updatedTask })
        if (suppressedRun) this.deps.emitToUser(owner, 'schedule_run_updated', { taskId: task.id, run: suppressedRun })
        return { ok: true, run: suppressedRun, task: updatedTask }
      }

      // ── 5. 理由仍然成立 → 正式汇报回主聊天（main session）──
      const cleanReport = redactSecretString(bg.text.trim(), 8_000)
      const header =
        task.kind === 'hook'
          ? `**[主动监控汇报 · ${task.title}]**`
          : `**[定时任务汇报 · ${task.title}]**`
      const { event } = await this.deps.postReportToMain(owner ?? undefined, {
        origin: {
          kind: task.kind === 'hook' ? 'proactive' : 'scheduled',
          sourceTitle: task.title,
          sourceTaskId: task.id,
        },
        content: `${header}\n\n${cleanReport}`,
      })

      const summary = sanitizeSpaceSummaryText(cleanReport, 260)
      const reportedRun = await this.deps.store.updateScheduledTaskRun(runId, {
        status: 'reported',
        checkOutputAfter: nowThen.latestOutput ?? triggerOutput,
        nowThenVerdict: 'still_valid',
        nowThenReason: nowThen.reason,
        reportEventId: event.id,
        summary,
        finishedAt: Date.now(),
      })
      const updatedTask = await this.deps.store.updateScheduledTaskRuntimeState(task.id, {
        ...(nowThen.latestHash !== undefined
          ? { lastCheckHash: nowThen.latestHash, lastCheckOutput: nowThen.latestOutput ?? '' }
          : {}),
        lastRunStatus: 'reported',
        lastRunSummary: summary,
      })
      if (updatedTask) this.deps.emitToUser(owner, 'schedule_updated', { task: updatedTask })
      if (reportedRun) this.deps.emitToUser(owner, 'schedule_run_updated', { taskId: task.id, run: reportedRun })
      return { ok: true, run: reportedRun, task: updatedTask }
    } catch (e) {
      const msg = sanitizeSpaceSummaryText(e instanceof Error ? e.message : String(e), 260)
      let failedRun: ScheduledTaskRunRecord | undefined
      if (runningId) {
        failedRun = await this.deps.store.updateScheduledTaskRun(runningId, {
          status: 'failed', error: msg, finishedAt: Date.now(),
        })
        if (failedRun) this.deps.emitToUser(owner, 'schedule_run_updated', { taskId: task.id, run: failedRun })
      } else {
        const exists = await this.deps.store.getScheduledTask(task.id, owner)
        if (exists) {
          failedRun = await this.deps.store.createScheduledTaskRun({
            id: nid(),
            taskId: task.id,
            userId: owner ?? undefined,
            triggerType: trigger,
            status: 'failed',
            agentAwakened: false,
            error: msg,
            startedAt,
            finishedAt: Date.now(),
          })
          this.deps.emitToUser(owner, 'schedule_run_updated', { taskId: task.id, run: failedRun })
        }
      }
      const updatedTask = await this.deps.store.updateScheduledTaskRuntimeState(task.id, {
        ...(runningId ? {} : { lastRunAt: startedAt }),
        lastRunStatus: 'failed',
        lastRunSummary: msg,
      })
      if (updatedTask) this.deps.emitToUser(owner, 'schedule_updated', { task: updatedTask })
      return { ok: false, code: 'error', error: msg, run: failedRun, task: updatedTask }
    } finally {
      this.runningTaskIds.delete(task.id)
    }
  }

  /**
   * 发出前「今昔对比（Now-vs-Then）」三道闸门：
   *   1. 若非手动触发且任务在执行期间已被用户暂停/删除 → 取消汇报；
   *   2. 若 Agent 自身返回 `[NO_REPORT]` 标记或空文本 → 取消汇报；
   *   3. 确定性复核脚本（`verifyScript` 或 hook 的 `checkScript`）：
   *      - 显式 `verifyScript` 返回非零 → 触发条件已消失，取消汇报；
   *      - Hook 在 Agent 执行期间状态已回退至变化前基线（`nowHash === beforeHash`）→ 理由已消失，取消汇报；
   *   4. 若任务执行期间用户在主聊天里新发了消息，结合最新对话做轻量今昔复判，如已解决则不打扰。
   */
  private async evaluateNowVsThen(opts: {
    task: ScheduledTaskRecord
    owner: string | null
    trigger: ScheduledRunTrigger
    oneShotClaimed?: boolean
    startedAt: number
    draftReport: string
    handle: RuntimeHandle
    beforeHash?: string
    triggerHash?: string
    mainSessionId: string
  }): Promise<{ deliver: boolean; reason: string; latestHash?: string; latestOutput?: string }> {
    // 1. 检查任务执行期间是否被暂停或删除
    const latestTask = await this.deps.store.getScheduledTask(opts.task.id, opts.owner)
    if (!latestTask) {
      return { deliver: false, reason: '任务在执行期间已被删除，取消汇报' }
    }
    if (!scheduleStillCurrent(opts.task, latestTask, opts.trigger, opts.oneShotClaimed)) {
      return { deliver: false, reason: '任务在执行期间已被暂停，取消汇报' }
    }

    // 2. Agent 主动返回 [NO_REPORT]
    const marker = detectNoReportMarker(opts.draftReport)
    if (marker.suppress) {
      return { deliver: false, reason: marker.reason ?? 'Agent 核实无需汇报' }
    }

    // 3. 确定性沙箱现状复查（今 vs 昔）
    let latestHash: string | undefined
    let latestOutput: string | undefined
    // The verifier's exit code is a gate, never the hook's next baseline.
    if (opts.task.verifyScript) {
      const verify = await opts.handle.execCommand(opts.task.verifyScript, { timeoutMs: 15_000 })
      if (verify.exitCode !== 0) {
        return { deliver: false, reason: `复核脚本退出码 ${verify.exitCode}，触发理由已消失` }
      }
    }
    if (opts.task.kind === 'hook' && opts.task.checkScript) {
      const recheck = await opts.handle.execCommand(opts.task.checkScript, { timeoutMs: 15_000 })
      const norm = normalizeCheckOutput(recheck.stdout, recheck.stderr, recheck.exitCode)
      latestHash = norm.hash
      latestOutput = redactSecretString(norm.normalized, 2_000)
      if (norm.hash === opts.beforeHash && opts.beforeHash !== opts.triggerHash) {
        return { deliver: false, reason: '监控状态已恢复至变化前基线', latestHash, latestOutput }
      }
      if (norm.hash !== opts.triggerHash) {
        // Keep the triggering fingerprint so the next poll processes the new value.
        return { deliver: false, reason: '监控值已再次变化，等待下一轮核实' }
      }
    }

    // 4. 若任务运行期间用户在 main 发了新消息，轻量复核是否已提前处理
    try {
      const mainEvents = await this.deps.store.eventsSince(opts.mainSessionId)
      const recentUserChats = mainEvents.filter(
        (e): e is ChatEvent =>
          e.type === 'chat' && e.sender === 'user' && !e.origin && e.timestamp >= opts.startedAt,
      )
      if (recentUserChats.length > 0) {
        const userActivity = recentUserChats
          .slice(-3)
          .map((c) => c.content.slice(0, 300))
          .join('\n')
        const verdict = await callAuxLlm(
          '你是主动汇报防打扰守门员（今昔对比检查）。比较「触发时的待汇报内容」与「任务运行期间用户在主聊天的新发言」，如果用户刚刚已经明确解决或取消了该事项，回复 `SUPPRESS: <简短理由>`；否则回复 `DELIVER`。',
          `任务：${opts.task.title}\n\n待汇报内容：\n${opts.draftReport.slice(0, 1200)}\n\n期间用户主聊新消息：\n${userActivity}`,
          { maxTokens: 128, timeoutMs: 6_000 },
        )
        if (verdict && /^SUPPRESS\b/i.test(verdict.trim())) {
          const reason = verdict.replace(/^SUPPRESS\s*[:：]?\s*/i, '').trim() || '用户在主聊天已处理该事项'
          return { deliver: false, reason: `今昔对比取消打扰：${reason}`, latestHash, latestOutput }
        }
      }
    } catch {
      // 辅助检查失败默认不阻断有效汇报
    }

    const current = await this.deps.store.getScheduledTask(opts.task.id, opts.owner)
    if (!current || (!scheduleStillCurrent(opts.task, current, opts.trigger, opts.oneShotClaimed)) ||
        current.prompt !== opts.task.prompt || current.checkScript !== opts.task.checkScript ||
        current.verifyScript !== opts.task.verifyScript) {
      return { deliver: false, reason: '任务已暂停、删除或修改，取消旧汇报' }
    }
    return {
      deliver: true,
      reason: opts.task.verifyScript || opts.task.checkScript ? '今昔对比复核通过，触发条件仍然成立' : '复核通过，准予汇报',
      latestHash,
      latestOutput,
    }
  }

  // ── 共享沙箱后台 Agent 执行器 ──────────────────────────────────────────

  private async runBackgroundAgent(
    owner: string | null,
    workerId: string,
    prompt: string,
    existingHandle?: RuntimeHandle,
    spaceRun?: SpaceRunRecord,
  ): Promise<BackgroundRunResult> {
    const insights = this.deps.insights
    insights?.begin(userSandboxKey(owner), workerId, spaceRun ? 'space' : 'schedule')
    try {
      const result = await this.dispatchWorker(owner,workerId,prompt,existingHandle,spaceRun)
      insights?.finish(workerId,result.ok ? 'ended' : 'failed')
      return result
    } catch (err) {
      insights?.finish(workerId,'failed')
      throw err
    }
  }

  private async dispatchWorker(owner: string | null, workerId: string, prompt: string,
    existingHandle?: RuntimeHandle, spaceRun?: SpaceRunRecord): Promise<BackgroundRunResult> {
    const handle = existingHandle ?? (await this.deps.ensureSandboxHandle(owner, workerId))
    return this.deps.trackBackgroundRun(owner, workerId, async () => {
      // A background prompt (including HTML-supplied text) cannot register jobs
      // or mutate another board. Bind writes to this dispatch on the server.
      const onToolRpc = async (req: BridgeToolRpcRequest) => {
        if (!spaceRun || !['space_get', 'space_save_result'].includes(req.tool)) {
          return { ok: false, error: '后台任务无权调用此工具' }
        }
        return this.handleToolRpc(owner, undefined, {
          ...req, args: { ...req.args, spaceId: spaceRun.spaceId, runId: spaceRun.id },
        })
      }
      if (this.deps.runBackgroundAgentOverride) {
        return this.deps.runBackgroundAgentOverride({
          ownerUserId: owner,
          workerId,
          prompt,
          handle,
          onToolRpc,
        })
      }
      return this.runViaRuntimeBridge(owner, workerId, prompt, handle, onToolRpc)
    })
  }

  private async runViaRuntimeBridge(
    owner: string | null,
    workerId: string,
    prompt: string,
    handle: RuntimeHandle,
    onToolRpc: (req: BridgeToolRpcRequest) => Promise<unknown>,
  ): Promise<BackgroundRunResult> {
    const timeoutMs = this.deps.bgTaskTimeoutMs ?? Number(process.env.STAGE4_BG_TIMEOUT_MS ?? 150_000)
    const bridge = new RuntimeBridge(handle.wsUrl, workerId, {
      model: this.deps.model,
      token: this.deps.runtimeAuthToken,
      headers: handle.headers,
      sharedSandbox: this.deps.sharedSandbox,
      userId: userSandboxKey(owner),
      sessionKind: 'side',
      approvalGate: true,
      memoryFiles: this.deps.memoryFiles,
      steerControlPlane: false,
      approvalTimeoutMs: this.deps.approvalTimeoutMs,
      spacesEnabled: this.deps.spacesEnabled && workerId.startsWith('bg-space-'),
      schedulerEnabled: false,
    })

    this.deps.insights?.bind(workerId,bridge)
    const assistantParts = new Map<string, string>()
    let settled = false
    let promptSent = false
    let failedReason: string | undefined
    let mainSessionIdForBilling: string | undefined

    const done = new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true
          failedReason = `后台任务超时（${Math.round(timeoutMs / 1000)}s）`
          bridge.abort()
          resolve()
        }
      }, timeoutMs)
      timer.unref()

      const finish = (err?: string) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (err) failedReason = err
        resolve()
      }

      bridge.on('attach_ready', (info: { ok: boolean; error?: string }) => {
        if (!info.ok) {
          finish(info.error ?? 'runtime attach failed')
          return
        }
        if (promptSent) return
        promptSent = true
        if (bridge.prompt(prompt, this.deps.insights?.measuring(workerId))) this.deps.insights?.ready(workerId)
      })

      bridge.on('tool_rpc_request', (req: BridgeToolRpcRequest) => {
        void onToolRpc(req)
          .then((result) => bridge.toolRpcResponse(req.callId, result))
          .catch((err) =>
            bridge.toolRpcResponse(req.callId, {
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            }),
          )
      })

      // 后台无人值守任务若触发危险动作审批：按 fail-closed 立即拒绝，绝不挂起等待超时
      bridge.on('approval_request', (req: { approvalId: string; spec: { specHash: string; title: string } }) => {
        bridge.approvalDecision({
          approvalId: req.approvalId,
          decision: 'deny',
          specHash: req.spec.specHash,
          reason: '后台无人值守任务禁止未经人工批准执行危险动作（fail-closed）',
        })
      })

      bridge.on('event', (ev: AgentEvent) => {
        this.deps.insights?.observe(workerId,ev)
        if (ev.type === 'chat' && ev.sender === 'assistant') {
          assistantParts.set(ev.id, ev.content)
        } else if (ev.type === 'usageReport') {
          void (async () => {
            if (!mainSessionIdForBilling) {
              const main = await this.deps.store.ensureMainSession(owner ?? undefined).catch(() => undefined)
              mainSessionIdForBilling = main?.id
            }
            if (mainSessionIdForBilling) {
              this.deps.commercial.onUsageReport(mainSessionIdForBilling, ev as UsageReportEvent, handle.sandboxId)
            }
          })()
        } else if (ev.type === 'statusUpdate' && ev.agentStatus !== 'running') {
          if (ev.agentStatus === 'failed') {
            finish(ev.description ?? ev.brief ?? 'Agent 执行失败')
          } else {
            finish()
          }
        }
      })

      bridge.on('unreachable', () => finish('沙箱 runtime 连接中断'))
      bridge.connect()
    })

    try {
      await done
      const text = [...assistantParts.values()].join('\n\n').trim()
      if (failedReason) return { ok: false, text, error: failedReason }
      return { ok: true, text }
    } finally {
      bridge.closeSession()
      setTimeout(() => bridge.close(), 120).unref()
    }
  }

  // ── 统一 Tool RPC 入口（来自 pi extension space-tools / schedule-tools）──

  async handleToolRpc(
    ownerUserId: string | null | undefined,
    sourceSessionId: string | undefined,
    req: BridgeToolRpcRequest,
  ): Promise<unknown> {
    const owner = ownerOf(ownerUserId)
    const args = req.args ?? {}

    // A common generation error aborts initialization before onUpdate is registered.
    // Return actionable feedback to pi so it can correct the document in this turn.
    if (req.tool.startsWith('space_') && typeof args.html === 'string' &&
        /\bcassiaSpace\s*\.\s*get(?:Data|Space|Runs)\s*\(\s*\)\s*\.\s*then\s*\(/.test(args.html)) {
      return {
        ok: false,
        error: '请修正 HTML 后重试。getData()、getSpace()、getRuns() 均为同步读取，不能使用 .then()。初始化用 render(window.cassiaSpace.getData())，更新用 window.cassiaSpace.onUpdate(s => render(s.data))。',
      }
    }
    switch (req.tool) {
      case 'space_create':
        return this.createSpace(owner, {
          title: typeof args.title === 'string' ? args.title : '',
          description: typeof args.description === 'string' ? args.description : undefined,
          icon: typeof args.icon === 'string' ? args.icon : undefined,
          html: typeof args.html === 'string' ? args.html : '',
          data: args.data && typeof args.data === 'object' ? (args.data as Record<string, unknown>) : undefined,
          sourceSessionId,
        })

      case 'space_update':
        return this.updateSpace(owner, String(args.spaceId ?? ''), {
          title: typeof args.title === 'string' ? args.title : undefined,
          description: typeof args.description === 'string' ? args.description : undefined,
          icon: typeof args.icon === 'string' ? args.icon : undefined,
          html: typeof args.html === 'string' ? args.html : undefined,
          data: args.data && typeof args.data === 'object' ? (args.data as Record<string, unknown>) : undefined,
          mergeData: args.mergeData === true,
        })

      case 'space_save_result':
        return this.saveSpaceResult(owner, {
          spaceId: String(args.spaceId ?? ''),
          runId: typeof args.runId === 'string' ? args.runId : undefined,
          patch: args.patch && typeof args.patch === 'object' ? (args.patch as Record<string, unknown>) : undefined,
          data: args.data && typeof args.data === 'object' ? (args.data as Record<string, unknown>) : undefined,
          summary: typeof args.summary === 'string' ? args.summary : '已完成',
          html: typeof args.html === 'string' ? args.html : undefined,
        })

      case 'space_get': {
        const detail = await this.getSpaceDetail(owner, String(args.spaceId ?? ''))
        if (!detail) return { ok: false, error: '空间不存在或无权访问' }
        const { space, runs } = detail
        return {
          ok: true,
          space: {
            id: space.id,
            title: space.title,
            description: space.description,
            icon: space.icon,
            revision: space.revision,
            data: space.data,
            updatedAt: space.updatedAt,
            ...(args.includeHtml === true ? { html: space.html.slice(0, 40_000) } : {}),
          },
          recentRuns: runs.slice(0, 10),
        }
      }

      case 'space_list':
        return { ok: true, spaces: await this.listSpaces(owner) }

      case 'schedule_create':
        return this.createScheduledTask(owner, {
          title: typeof args.title === 'string' ? args.title : '',
          kind: args.kind === 'hook' ? 'hook' : 'cron',
          scheduleExpr: typeof args.scheduleExpr === 'string' ? args.scheduleExpr : '',
          timezone: typeof args.timezone === 'string' ? args.timezone : undefined,
          prompt: typeof args.prompt === 'string' ? args.prompt : '',
          checkScript: typeof args.checkScript === 'string' ? args.checkScript : undefined,
          verifyScript: typeof args.verifyScript === 'string' ? args.verifyScript : undefined,
        })

      case 'schedule_list':
        return { ok: true, tasks: await this.listScheduledTasks(owner) }

      case 'schedule_update':
        return this.updateScheduledTask(owner, String(args.taskId ?? ''), {
          status: args.status === 'active' || args.status === 'paused' ? args.status : undefined,
          title: typeof args.title === 'string' ? args.title : undefined,
          scheduleExpr: typeof args.scheduleExpr === 'string' ? args.scheduleExpr : undefined,
          timezone: typeof args.timezone === 'string' ? args.timezone : undefined,
          prompt: typeof args.prompt === 'string' ? args.prompt : undefined,
          checkScript: typeof args.checkScript === 'string' ? args.checkScript : undefined,
          verifyScript: typeof args.verifyScript === 'string' ? args.verifyScript : undefined,
        })

      case 'schedule_delete': {
        const ok = await this.deleteScheduledTask(owner, String(args.taskId ?? ''))
        return ok ? { ok: true } : { ok: false, error: '定时任务不存在或无权访问' }
      }

      default:
        return { ok: false, error: `未知工具 RPC: ${req.tool}` }
    }
  }

  // ── 鉴权 HTTP API（/spaces/* 与 /schedules/*）──────────────────────────

  handleHttp(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
    const p = url.pathname
    if (p === '/spaces' || p.startsWith('/spaces/')) {
      void this.routeSpacesHttp(req, res, p).catch(() => jsonRes(res, 400, { error: '空间请求失败' }))
      return true
    }
    if (p === '/schedules' || p.startsWith('/schedules/')) {
      void this.routeSchedulesHttp(req, res, p).catch(() => jsonRes(res, 400, { error: '任务请求失败' }))
      return true
    }
    return false
  }

  private async routeSpacesHttp(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const auth = await this.deps.commercial.guardUserHttp(req, res)
    if (auth === undefined) return
    if (!this.deps.spacesEnabled) return jsonRes(res, 404, { error: 'Spaces 未开启' })
    const owner = auth ? auth.uid : null

    if (path === '/spaces' && req.method === 'GET') {
      return jsonRes(res, 200, { spaces: await this.listSpaces(owner) })
    }
    if (path === '/spaces' && req.method === 'POST') {
      const body = await readJsonBody(req)
      if (!body) return jsonRes(res, 400, { error: '请求体非法' })
      const r = await this.createSpace(owner, body as Parameters<Stage4Manager['createSpace']>[1])
      return jsonRes(res, r.ok ? 201 : r.code === 'too_large' ? 413 : 400, r)
    }

    const mAction = path.match(/^\/spaces\/([^/]+)\/actions$/)
    if (mAction && req.method === 'POST') {
      const body = await readJsonBody(req)
      if (!body) return jsonRes(res, 400, { error: '请求体非法' })
      const r = await this.submitSpaceAction(owner, mAction[1], body as Parameters<Stage4Manager['submitSpaceAction']>[2])
      return jsonRes(res, r.ok ? 202 : r.code === 'not_found' ? 404 : r.code === 'insufficient_credits' ? 402 : 400, r)
    }

    const mRuns = path.match(/^\/spaces\/([^/]+)\/runs$/)
    if (mRuns && req.method === 'GET') {
      const detail = await this.getSpaceDetail(owner, mRuns[1])
      if (!detail) return jsonRes(res, 404, { error: '空间不存在' })
      return jsonRes(res, 200, { runs: detail.runs })
    }

    const mId = path.match(/^\/spaces\/([^/]+)$/)
    if (mId) {
      const id = mId[1]
      if (req.method === 'GET') {
        const detail = await this.getSpaceDetail(owner, id)
        if (!detail) return jsonRes(res, 404, { error: '空间不存在' })
        return jsonRes(res, 200, detail)
      }
      if (req.method === 'PATCH') {
        const body = await readJsonBody(req)
        if (!body) return jsonRes(res, 400, { error: '请求体非法' })
        const r = await this.updateSpace(owner, id, body as Parameters<Stage4Manager['updateSpace']>[2])
        return jsonRes(res, r.ok ? 200 : r.code === 'not_found' ? 404 : 400, r)
      }
      if (req.method === 'DELETE') {
        const ok = await this.deleteSpace(owner, id)
        return jsonRes(res, ok ? 200 : 404, ok ? { ok: true } : { ok: false, error: '空间不存在' })
      }
    }
    jsonRes(res, 404, { error: 'Not found' })
  }

  private async routeSchedulesHttp(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const auth = await this.deps.commercial.guardUserHttp(req, res)
    if (auth === undefined) return
    if (!this.deps.schedulerEnabled) return jsonRes(res, 404, { error: 'Scheduler 未开启' })
    const owner = auth ? auth.uid : null

    if (path === '/schedules' && req.method === 'GET') {
      return jsonRes(res, 200, { tasks: await this.listScheduledTasks(owner) })
    }
    if (path === '/schedules' && req.method === 'POST') {
      const body = await readJsonBody(req)
      if (!body) return jsonRes(res, 400, { error: '请求体非法' })
      const r = await this.createScheduledTask(owner, body as Parameters<Stage4Manager['createScheduledTask']>[1])
      return jsonRes(res, r.ok ? 201 : 400, r)
    }

    const mRun = path.match(/^\/schedules\/([^/]+)\/run$/)
    if (mRun && req.method === 'POST') {
      const body = await readJsonBody(req)
      if (!body) return jsonRes(res, 400, { error: '请求体非法' })
      const r = await this.runScheduledTaskNow(owner, mRun[1], { forceWake: body.forceWake === true })
      return jsonRes(res, r.ok ? 200 : r.code === 'not_found' ? 404 : r.code === 'already_running' ? 409 : 400, r)
    }

    const mRuns = path.match(/^\/schedules\/([^/]+)\/runs$/)
    if (mRuns && req.method === 'GET') {
      const task = await this.deps.store.getScheduledTask(mRuns[1], owner)
      if (!task) return jsonRes(res, 404, { error: '定时任务不存在' })
      return jsonRes(res, 200, { runs: await this.listScheduledRuns(owner, mRuns[1], 30) })
    }

    const mId = path.match(/^\/schedules\/([^/]+)$/)
    if (mId) {
      const id = mId[1]
      if (req.method === 'GET') {
        const task = await this.deps.store.getScheduledTask(id, owner)
        if (!task) return jsonRes(res, 404, { error: '定时任务不存在' })
        return jsonRes(res, 200, { task, runs: await this.listScheduledRuns(owner, id, 20) })
      }
      if (req.method === 'PATCH') {
        const body = await readJsonBody(req)
        if (!body) return jsonRes(res, 400, { error: '请求体非法' })
        const r = await this.updateScheduledTask(owner, id, body as Parameters<Stage4Manager['updateScheduledTask']>[2])
        return jsonRes(res, r.ok ? 200 : r.code === 'not_found' ? 404 : 400, r)
      }
      if (req.method === 'DELETE') {
        const ok = await this.deleteScheduledTask(owner, id)
        return jsonRes(res, ok ? 200 : 404, ok ? { ok: true } : { ok: false, error: '定时任务不存在' })
      }
    }
    jsonRes(res, 404, { error: 'Not found' })
  }
}

export { redactSecretsDeep }
