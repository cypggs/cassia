/**
 * pi 扩展：Spaces（交互式 HTML 空间）控制面工具集（CAS-280 Stage 4）。
 *
 * 所有持久化与权限校验都在控制面（socket-server）完成，扩展通过
 * `ctx.ui.input('__cassia_tool_rpc__', ...)` 走现有已鉴权 RuntimeBridge 往返调用，
 * 沙箱内绝不持有任何控制面令牌或数据库凭据。
 *
 * 仅在 `CASSIA_SPACES !== '0'` 时启用（支持 `SPACES_ENABLED=0` 一键回滚）。
 */

import type { ExtensionAPI, ExtensionToolContext } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'

const ENABLED = process.env.CASSIA_SPACES !== '0'
const RPC_TIMEOUT_MS = 30_000

async function callControlPlane(
  ctx: ExtensionToolContext,
  tool: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (!ctx.ui?.input) {
    return { ok: false, error: 'Spaces RPC 通道不可用' }
  }
  const raw = await ctx.ui.input(
    '__cassia_tool_rpc__',
    JSON.stringify({ tool, args }),
    { timeout: RPC_TIMEOUT_MS },
  )
  if (!raw) return { ok: false, error: 'Spaces RPC 超时或已取消' }
  try {
    return JSON.parse(raw) as Record<string, unknown>
  } catch {
    return { ok: false, error: 'Spaces RPC 返回格式异常' }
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
    name: 'space_create',
    label: '创建交互空间',
    description:
      '为用户创建一个可交互的 HTML 空间（看板、待办、额度表、小应用），立刻出现在用户侧栏中。' +
      '空间运行在沙箱化 iframe（严格 CSP：仅支持内联 HTML/CSS/JS，禁止外链 CDN 与网络直连），' +
      '内置 `window.cassiaSpace` SDK：`getData()` 读数据、`getRuns()` 读最近动作、`submit(action, payload, prompt)` 派 Agent 干活、`saveData(patch)` 局部更新数据、`onUpdate(fn)` 监听 Agent 写回并自动刷新页面。严禁在 HTML 或数据中写入任何密钥/Token。',
    promptSnippet: 'space_create: 创建交互式 HTML 空间（看板/工具/小应用），支持派 Agent 干活并自动写回刷新',
    promptGuidelines: [
      '空间 HTML 必须是自包含的（内联 <style> 与 <script>），不要引用外部 CDN 脚本/样式（沙箱 CSP 会拦截）',
      '在空间脚本里通过 `window.cassiaSpace.getData()` 渲染初始状态，通过 `window.cassiaSpace.onUpdate((s) => render(s.data, s.runs))` 实时刷新',
      '提交按钮调用 `await window.cassiaSpace.submit(actionName, payloadObj, promptText)` 派 Agent 执行任务，Agent 完成后会调 `space_save_result` 写回数据并自动推送给空间',
      '严禁在空间 HTML 或 data 中包含任何 API Key、Token 或凭据',
    ],
    parameters: Type.Object({
      title: Type.String({ description: '空间标题（简短清晰，≤80 字）' }),
      description: Type.Optional(Type.String({ description: '一句话用途说明' })),
      icon: Type.Optional(Type.String({ description: '单个 Emoji 图标，如 📊 / ✅ / 📋' })),
      html: Type.String({ description: '完整自包含 HTML（内联 CSS/JS，使用 window.cassiaSpace SDK 读写数据与提交动作）' }),
      data: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: '初始结构化 JSON 数据（对象）' })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const res = await callControlPlane(ctx, 'space_create', params as Record<string, unknown>)
      return asToolText(res)
    },
  })

  pi.registerTool({
    name: 'space_update',
    label: '更新交互空间',
    description: '更新已有空间的标题、说明、HTML 界面或结构化数据（仅允许更新当前用户拥有的空间）。',
    promptSnippet: 'space_update: 更新已有空间的 HTML 或数据',
    parameters: Type.Object({
      spaceId: Type.String({ description: '空间 ID' }),
      title: Type.Optional(Type.String({ description: '新标题' })),
      description: Type.Optional(Type.String({ description: '新说明' })),
      icon: Type.Optional(Type.String({ description: '新图标' })),
      html: Type.Optional(Type.String({ description: '新完整 HTML' })),
      data: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: '新 JSON 数据对象' })),
      mergeData: Type.Optional(Type.Boolean({ description: '为 true 时与现有 data 顶层浅合并（默认 false 整体替换）' })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const res = await callControlPlane(ctx, 'space_update', params as Record<string, unknown>)
      return asToolText(res)
    },
  })

  pi.registerTool({
    name: 'space_save_result',
    label: '写回空间结果',
    description:
      '【结果邮箱写回】完成空间派发的动作后调用本工具：将最新结构化结果写回空间的 data（支持 patch 浅合并或 data 全量覆盖），标记 runId 完成，并即时推送给用户打开的空间界面自动刷新。',
    promptSnippet: 'space_save_result: 将动作执行结果写回空间数据并实时刷新空间界面',
    promptGuidelines: [
      '处理空间派发的动作任务时，必须在得出结果后调用 `space_save_result` 传入对应的 `spaceId` 与 `runId` 写回更新后的数据',
    ],
    parameters: Type.Object({
      spaceId: Type.String({ description: '目标空间 ID' }),
      runId: Type.Optional(Type.String({ description: '本次空间动作的 runId（如提示词中提供则务必传回）' })),
      patch: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: '要合并进空间 data 的顶层键值补丁' })),
      data: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: '若提供则全量替换空间 data（与 patch 二选一）' })),
      summary: Type.String({ description: '本次执行结果的简明摘要（≤300 字，严禁含密钥）' }),
      html: Type.Optional(Type.String({ description: '可选：若动作要求改版界面可一并更新 HTML' })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const res = await callControlPlane(ctx, 'space_save_result', params as Record<string, unknown>)
      return asToolText(res)
    },
  })

  pi.registerTool({
    name: 'space_get',
    label: '读取空间详情',
    description: '读取当前用户指定空间的元数据与最新 JSON 数据（可选含 HTML）。',
    promptSnippet: 'space_get: 读取指定空间的当前数据与元信息',
    parameters: Type.Object({
      spaceId: Type.String({ description: '空间 ID' }),
      includeHtml: Type.Optional(Type.Boolean({ description: '是否一并返回完整 HTML（默认 false）' })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const res = await callControlPlane(ctx, 'space_get', params as Record<string, unknown>)
      return asToolText(res)
    },
  })

  pi.registerTool({
    name: 'space_list',
    label: '列出我的空间',
    description: '列出当前用户已创建的全部交互空间。',
    promptSnippet: 'space_list: 列出当前用户的全部空间',
    parameters: Type.Object({}),
    async execute(_id, _params, _signal, _onUpdate, ctx) {
      const res = await callControlPlane(ctx, 'space_list', {})
      return asToolText(res)
    },
  })
}
