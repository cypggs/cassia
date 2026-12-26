/**
 * pi 扩展：确定性危险动作审批门 + 任务熔断器（CAS-279 Stage 3）。
 *
 * 硬约束在工具调用代码边执行，绝不依赖 prompt 自觉：
 *   1. `tool_call` 执行前调用 `@cassia/shared` 的 `classifyToolApproval`；
 *   2. 命中极端破坏性规则（`hardDeny`）或单轮拒绝/触发次数超阈值 → 立即熔断拦截并上报审计；
 *   3. 命中危险动作（删除文件 / 对外发送 / 付费或计费资源 / 改生产配置）→
 *      通过 pi RPC `ctx.ui.input('__cassia_approval__', ...)` 向 agent-runtime → 控制面弹出审批卡；
 *   4. 超时或取消默认拒绝（fail-closed）；
 *   5. 放行前再次重算 `specHash`，确保动作规格与批准时严格一致，修改任何参数旧批准即刻失效；
 *   6. 执行完毕在 `tool_result` 中回传执行结果（`executed_ok` / `executed_error`）落入审计表。
 *
 * 仅在 `CASSIA_APPROVAL_GATE=1` 时启用（支持 `APPROVAL_GATE=0` 一键回滚）。
 */

import type { ExtensionAPI, ToolCallEvent, ToolResultEvent } from '@earendil-works/pi-coding-agent'
import {
  classifyToolApproval,
  DEFAULT_APPROVAL_TIMEOUT_MS,
  DEFAULT_CB_MAX_DANGEROUS,
  DEFAULT_CB_MAX_DENIALS,
  sanitizeApprovalText,
} from '@cassia/shared'

const ENABLED = process.env.CASSIA_APPROVAL_GATE !== '0'
const TIMEOUT_MS = Math.max(3_000, Number(process.env.CASSIA_APPROVAL_TIMEOUT_MS ?? DEFAULT_APPROVAL_TIMEOUT_MS))
const MAX_DENIALS = Math.max(1, Number(process.env.CASSIA_CB_MAX_DENIALS ?? DEFAULT_CB_MAX_DENIALS))
const MAX_DANGEROUS = Math.max(1, Number(process.env.CASSIA_CB_MAX_DANGEROUS ?? DEFAULT_CB_MAX_DANGEROUS))

function extractResultText(content: ToolResultEvent['content']): string {
  if (!Array.isArray(content)) return ''
  return content
    .map((c) => (c && typeof c === 'object' && 'text' in c ? String((c as { text?: unknown }).text ?? '') : ''))
    .join(' ')
}

export default function (pi: ExtensionAPI): void {
  if (!ENABLED) return

  let deniedCount = 0
  let dangerousCount = 0
  const approvedCalls = new Map<string, { approvalId: string; specHash: string }>()

  pi.on('session_start', (_event, ctx) => {
    ctx.ui?.notify?.(
      JSON.stringify({
        __cassiaApproval: 'ready',
        timeoutMs: TIMEOUT_MS,
      }),
      'info',
    )
  })

  pi.on('before_agent_start', () => {
    deniedCount = 0
    dangerousCount = 0
  })

  pi.on('tool_call', async (event: ToolCallEvent, ctx) => {
    const input = (event.input ?? {}) as Record<string, unknown>
    const cwd = process.cwd()
    const spec = classifyToolApproval(event.toolName, input, cwd)
    if (!spec) return

    // 1. 极端破坏性命令：确定性硬熔断，不提供批准入口
    if (spec.hardDeny) {
      const reason = spec.hardDenyReason ?? '高危破坏性命令已被确定性熔断拒绝'
      ctx.ui?.notify?.(
        JSON.stringify({
          __cassiaApproval: 'circuit_broken',
          toolCallId: event.toolCallId,
          spec,
          reason,
        }),
        'error',
      )
      return { block: true, reason: `熔断拦截：${reason}` }
    }

    // 2. 任务级熔断阈值：本轮连续拒绝或危险调用过多
    if (deniedCount >= MAX_DENIALS || dangerousCount >= MAX_DANGEROUS) {
      const reason =
        deniedCount >= MAX_DENIALS
          ? `任务熔断已触发：本轮拒绝危险动作达到上限（${MAX_DENIALS} 次），停止后续危险执行。`
          : `任务熔断已触发：本轮危险动作触发次数超过上限（${MAX_DANGEROUS} 次）。`
      ctx.ui?.notify?.(
        JSON.stringify({
          __cassiaApproval: 'circuit_broken',
          toolCallId: event.toolCallId,
          spec,
          reason,
        }),
        'error',
      )
      return { block: true, reason }
    }

    dangerousCount++

    // 3. 审批通道不可用时 fail-closed 默认拒绝
    if (!ctx.ui?.input) {
      deniedCount++
      return { block: true, reason: '审批通道不可用，已按安全策略默认拒绝该危险动作。' }
    }

    const payload = JSON.stringify({
      toolCallId: event.toolCallId,
      spec,
      timeoutMs: TIMEOUT_MS,
    })

    // 4. 阻塞等待控制面审批响应（扩展侧超时略长于服务端超时，避免竞态但保证 fail-closed）
    const raw = await ctx.ui.input('__cassia_approval__', payload, {
      timeout: TIMEOUT_MS + 5_000,
    })

    if (!raw) {
      deniedCount++
      return {
        block: true,
        reason: `审批超时或已取消，默认拒绝执行（${spec.title}：${spec.target}）。`,
      }
    }

    let parsed: {
      approvalId?: string
      decision?: string
      specHash?: string
      reason?: string
    }
    try {
      parsed = JSON.parse(raw)
    } catch {
      deniedCount++
      return { block: true, reason: '审批响应格式异常，已默认拒绝执行。' }
    }

    if (parsed.decision !== 'approve') {
      if (parsed.reason !== 'aborted') deniedCount++
      if (parsed.reason === 'timeout') {
        return {
          block: true,
          reason: `危险动作审批已超时（${Math.round(TIMEOUT_MS / 1000)}s），默认拒绝执行（${spec.title}：${spec.target}）。`,
        }
      }
      if (parsed.reason === 'aborted') {
        return {
          block: true,
          reason: '任务已被用户停止，取消执行该危险动作。',
        }
      }
      return {
        block: true,
        reason: `用户拒绝了危险动作（${spec.title}：${spec.target}）${parsed.reason ? `：${parsed.reason}` : ''}。请停止该操作，不要绕过审批。`,
      }
    }

    // 5. 放行前再次确定性校验 specHash：参数有任何变化，原批准立即失效
    const rechecked = classifyToolApproval(event.toolName, (event.input ?? {}) as Record<string, unknown>, cwd)
    if (!rechecked || rechecked.specHash !== spec.specHash || parsed.specHash !== spec.specHash) {
      deniedCount++
      return {
        block: true,
        reason: '审批规格校验失败：动作参数已变更，原批准自动失效，禁止复用。',
      }
    }

    if (parsed.approvalId) {
      approvedCalls.set(event.toolCallId, {
        approvalId: parsed.approvalId,
        specHash: spec.specHash,
      })
    }
  })

  pi.on('tool_result', (event: ToolResultEvent, ctx) => {
    const info = approvedCalls.get(event.toolCallId)
    if (!info) return
    approvedCalls.delete(event.toolCallId)

    const summary = sanitizeApprovalText(extractResultText(event.content), 220)
    ctx.ui?.notify?.(
      JSON.stringify({
        __cassiaApproval: 'result',
        approvalId: info.approvalId,
        specHash: info.specHash,
        toolCallId: event.toolCallId,
        outcome: event.isError ? 'executed_error' : 'executed_ok',
        summary,
      }),
      'info',
    )
  })
}
