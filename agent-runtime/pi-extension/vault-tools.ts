/**
 * pi 扩展：凭据保险箱工具（CAS-281 Stage 5）。
 *
 * 安全模型：agent 永远拿不到明文。vault_inject 经 `ctx.ui.input('__cassia_tool_rpc__')`
 * 走控制面受控通道 —— 控制面解密后直写沙箱临时内存目录 `/tmp/cassia-vault/<name>`（700/600，
 * 不落持久卷，默认 15 分钟 TTL 或休眠后自动清理），工具返回值只有注入路径。
 * agent 用 bash `cat`/`source` 该文件使用凭据，明文不进模型上下文、不进事件流、不进日志。
 *
 * 仅在 `CASSIA_VAULT !== '0'` 时注册（`VAULT_ENABLED=0` 一键回滚）。
 */

import type { ExtensionAPI, ExtensionToolContext } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'

const ENABLED = process.env.CASSIA_VAULT !== '0'
const RPC_TIMEOUT_MS = 30_000

async function callControlPlane(
  ctx: ExtensionToolContext,
  tool: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (!ctx.ui?.input) {
    return { ok: false, error: 'Vault RPC 通道不可用' }
  }
  const raw = await ctx.ui.input('__cassia_tool_rpc__', JSON.stringify({ tool, args }), {
    timeout: RPC_TIMEOUT_MS,
  })
  if (!raw) return { ok: false, error: 'Vault RPC 超时或已取消' }
  try {
    return JSON.parse(raw) as Record<string, unknown>
  } catch {
    return { ok: false, error: 'Vault RPC 返回格式异常' }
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
    name: 'vault_inject',
    label: '注入保险箱凭据到沙箱文件',
    description:
      '把用户在凭据保险箱中保存的密钥安全地注入沙箱临时文件（容器内为 /tmp/cassia-vault/<name>，600 权限，默认 15 分钟或休眠自动清理）。' +
      '凭据明文永远不会出现在本工具的返回结果里 —— 返回值只有实际文件路径。' +
      '后续用 bash 读取返回的路径使用凭据（如 `source <path>` 或 `$(cat <path>)`），' +
      '不要把凭据值写进回复、代码或任何会展示给用户的内容里。' +
      '浏览器自动重登约定：保存名为站点域名的凭据（如 github.com 或 github.com.env），内容为两行 ' +
      'LOGIN_USER=… / LOGIN_PASS=… —— 撞登录页时可经 relogin.cjs 自动重登。',
    promptSnippet: 'vault_inject: 需要用户的 API 密钥/凭据时调用 —— 注入沙箱文件后用 bash 读取，明文不进上下文',
    promptGuidelines: [
      '用户说「用我的某某 key / 凭据」时，先 vault_inject 注入，再经 bash 读取使用',
      '绝不在回复中复述凭据值；发现凭据值意外出现在输出里要立即提醒用户轮换',
    ],
    parameters: Type.Object({
      name: Type.String({ description: '凭据在保险箱中的名称（字母数字._-）' }),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const res = await callControlPlane(ctx, 'vault_inject', { name: (params as { name: string }).name })
      return asToolText(res)
    },
  })
}
