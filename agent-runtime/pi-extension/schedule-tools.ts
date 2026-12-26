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
    label: '创建定时任务/条件 Hook',
    description:
      '为用户创建定时任务（kind="cron"）或条件触发型 Hook（kind="hook"）。' +
      '定时任务按 cron（如 `* * * * *`、`0 * * * *`、`0 9 * * *`）或间隔（`every 1m`、`every 1h`）定时唤醒 Agent；' +
      '条件型 Hook 按频率在共享沙箱内跑轻量 `checkScript`，仅当脚本输出发生变化时才唤醒 Agent（不烧 token）。' +
      '汇报结果会自动发回用户的主聊天（main），发送前做「今昔对比」检查，理由已消失则静默取消。',
    promptSnippet: 'schedule_create: 创建定时任务（cron）或轻量脚本轮询的条件型 Hook（变化才唤醒，汇报回主聊天）',
    promptGuidelines: [
      '当用户希望「监控某文件/指标变化时通知我」优先建 kind="hook" 并提供轻量只读 `checkScript`（不烧 token）',
      '当用户希望「每小时/每天/每分钟定时做某事并汇报」建 kind="cron" 并使用标准 5 段 cron 或 `every Nm`/`every Nh`',
    ],
    parameters: Type.Object({
      title: Type.String({ description: '任务名称（简短清晰）' }),
      kind: Type.Union([Type.Literal('cron'), Type.Literal('hook')], {
        description: 'cron=定时触发；hook=轻量脚本轮询、输出变化才唤醒 Agent',
      }),
      scheduleExpr: Type.String({
        description: '调度频率：5 段 cron（如 "* * * * *"、"0 * * * *"）或间隔（"every 1m"、"every 1h"、"every 30s"）',
      }),
      timezone: Type.Optional(Type.String({ description: 'IANA 时区，默认 UTC（如 Asia/Shanghai）' })),
      prompt: Type.String({ description: '唤醒 Agent 时执行的任务指令' }),
      checkScript: Type.Optional(
        Type.String({ description: 'kind="hook" 必填：在共享沙箱执行的轻量只读检查脚本，输出指纹变化才唤醒 Agent' }),
      ),
      verifyScript: Type.Optional(
        Type.String({ description: '可选：汇报发出前用于「今昔对比」复核的轻量脚本（hook 默认复用 checkScript）' }),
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
    description: '暂停（status="paused"）、恢复（status="active"）或修改已有定时任务/Hook 的配置。',
    promptSnippet: 'schedule_update: 暂停、恢复或修改定时任务与 Hook',
    parameters: Type.Object({
      taskId: Type.String({ description: '任务 ID' }),
      status: Type.Optional(Type.Union([Type.Literal('active'), Type.Literal('paused')])),
      title: Type.Optional(Type.String()),
      scheduleExpr: Type.Optional(Type.String()),
      timezone: Type.Optional(Type.String()),
      prompt: Type.Optional(Type.String()),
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
