/**
 * pi 扩展：定时任务（Cron）与条件型 Hook 控制面工具集（CAS-280 Stage 4）。
 *
 * 通过 `ctx.ui.input('__cassia_tool_rpc__', ...)` 经由控制面鉴权与落盘，
 * 调度运行在控制面，执行在用户共享沙箱，结果经「今昔对比」后汇报回 main session。
 *
 * 仅在 `CASSIA_SCHEDULER !== '0'` 时启用（支持 `SCHEDULER_ENABLED=0` 一键回滚）。
 */

import type { ExtensionAPI, ExtensionToolContext } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'

const ENABLED = process.env.CASSIA_SCHEDULER !== '0'
const RPC_TIMEOUT_MS = 30_000

async function callControlPlane(
  ctx: ExtensionToolContext,
  tool: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (!ctx.ui?.input) {
    return { ok: false, error: 'Scheduler RPC 通道不可用' }
  }
  const raw = await ctx.ui.input(
    '__cassia_tool_rpc__',
    JSON.stringify({ tool, args }),
    { timeout: RPC_TIMEOUT_MS },
  )
  if (!raw) return { ok: false, error: 'Scheduler RPC 超时或已取消' }
  try {
    return JSON.parse(raw) as Record<string, unknown>
  } catch {
    return { ok: false, error: 'Scheduler RPC 返回格式异常' }
  }
}

function asToolText(res: Record<string, unknown>): {
  content: Array<{ type: 'text'; text: string }>
  details: Record<string, unknown>
  isError?: boolean
} {
  return {
    content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
    details: res,
    ...(res.ok === false ? { isError: true } : {}),
  }
}

export default function (pi: ExtensionAPI): void {
  if (!ENABLED) return

  pi.registerTool({
    name: 'schedule_create',
    label: '创建定时任务/纯提醒/条件 Hook',
    description: '创建提醒或定时任务，结果发回主聊天。固定文案用 remind 原文直达，不启动模型或工具。需要到时执行操作用 once。仅用户明确需要重复时用 every 或 5 段 cron。',
    promptSnippet: 'schedule_create: remind 单次提醒、once 延时执行、every/cron 周期任务、hook 条件监控',
    promptGuidelines: [
      '例：一分钟后提醒我喝水 → kind="cron", scheduleExpr="remind 1m", prompt="喝水"。不传脚本。',
      '延后查资料、执行或分析用 once 1m。单次任务自动暂停，禁止用周期任务自删模拟。',
      '条件监控用 hook、周期表达式和轻量只读 checkScript，输出变化才唤醒。',
    ],
    parameters: Type.Object({
      title: Type.String({ description: '任务名称（简短清晰）' }),
      kind: Type.Union([Type.Literal('cron'), Type.Literal('hook')], {
        description: 'cron=定时触发（支持纯提醒 remind、一次性执行 once 与周期 cron/every）；hook=轻量脚本轮询、输出变化才唤醒 Agent（不支持 once/remind）',
      }),
      scheduleExpr: Type.String({
        description: '调度表达式：纯文案提醒 "remind 20s"/"remind 1m"/"remind 2h"（仅 kind="cron"，原样发送 prompt 不调模型）；一次性 Agent 执行 "once 30s"/"once 1m"/"once 2h"（仅 kind="cron"，到点唤醒模型）；5 段 cron（如 "* * * * *"）或周期（"every 1m"、"every 30s"）；s/m/h 正整数且满足 10s 下限与上限约束',
      }),
      timezone: Type.Optional(Type.String({ description: 'IANA 时区，默认 UTC（如 Asia/Shanghai）' })),
      prompt: Type.String({ description: 'remind 纯提醒时为要原样发送给用户的固定短文案；once/every/cron/hook 时为唤醒 Agent 执行的任务指令' }),
      checkScript: Type.Optional(
        Type.String({ description: 'kind="hook" 必填：在共享沙箱执行的轻量只读检查脚本，输出指纹变化才唤醒 Agent（remind 禁止使用）' }),
      ),
      verifyScript: Type.Optional(
        Type.String({ description: '可选：汇报发出前用于「今昔对比」复核的轻量脚本（hook 默认复用 checkScript；remind 禁止使用）' }),
      ),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const res = await callControlPlane(ctx, 'schedule_create', params as Record<string, unknown>)
      return asToolText(res)
    },
  })

  pi.registerTool({
    name: 'schedule_list',
    label: '列出定时任务',
    description: '列出当前用户的全部定时任务与条件型 Hook 及其状态、轮询/唤醒次数与最近运行结果。',
    promptSnippet: 'schedule_list: 查看当前用户的定时任务与 Hook 列表',
    parameters: Type.Object({}),
    async execute(_id, _params, _signal, _onUpdate, ctx) {
      const res = await callControlPlane(ctx, 'schedule_list', {})
      return asToolText(res)
    },
  })

  pi.registerTool({
    name: 'schedule_update',
    label: '更新/暂停定时任务',
    description: '暂停（status="paused"）、恢复/重新安排（status="active"，对已暂停的 once/remind 显式启用时会重新安排下一次单次触发）或修改已有定时任务/纯提醒/Hook 的配置；纯提醒（remind）不可搭配 checkScript/verifyScript。',
    promptSnippet: 'schedule_update: 暂停、恢复/重新启用或修改定时任务、remind 纯提醒与 Hook',
    parameters: Type.Object({
      taskId: Type.String({ description: '任务 ID' }),
      status: Type.Optional(Type.Union([Type.Literal('active'), Type.Literal('paused')])),
      title: Type.Optional(Type.String()),
      scheduleExpr: Type.Optional(Type.String({
        description: '调度表达式：仅 kind="cron" 支持纯提醒 "remind Ns/Nm/Nh"（原文直发）与一次性执行 "once Ns/Nm/Nh"（唤醒 Agent）；cron 与 hook 均支持 5 段 cron 或 "every ..."',
      })),
      timezone: Type.Optional(Type.String()),
      prompt: Type.Optional(Type.String({ description: 'remind 任务为修改后要原样发送的固定文案；其余为新的 Agent 任务指令' })),
      checkScript: Type.Optional(Type.String()),
      verifyScript: Type.Optional(Type.String()),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const res = await callControlPlane(ctx, 'schedule_update', params as Record<string, unknown>)
      return asToolText(res)
    },
  })

  pi.registerTool({
    name: 'schedule_delete',
    label: '删除定时任务',
    description: '永久删除当前用户的指定定时任务或条件型 Hook。',
    promptSnippet: 'schedule_delete: 删除指定的定时任务或 Hook',
    parameters: Type.Object({
      taskId: Type.String({ description: '任务 ID' }),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const res = await callControlPlane(ctx, 'schedule_delete', params as Record<string, unknown>)
      return asToolText(res)
    },
  })
}
