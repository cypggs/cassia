const DEFAULT_MODEL = 'deepseek/deepseek-flash'
const DEFAULT_ANTHROPIC_GATEWAY_MODEL = 'anthropic/k3.2-flash'

/**
 * 解析 socket-server 生效的 `provider/model` 模型标识。
 *
 * 仅配置 `ANTHROPIC_BASE_URL` 而未显式指定 `PI_MODEL` 时默认使用 `anthropic/k3.2-flash`；
 * 裸模型 ID 在给定 `PI_PROVIDER` 或 `ANTHROPIC_BASE_URL` 时自动补齐前缀，避免 pi 回退到默认 provider。
 */
export function resolveModel(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.PI_MODEL?.trim()
  const provider = env.PI_PROVIDER?.trim()
  const hasAnthropicBase = !!env.ANTHROPIC_BASE_URL?.trim()

  if (!raw) {
    return hasAnthropicBase ? DEFAULT_ANTHROPIC_GATEWAY_MODEL : DEFAULT_MODEL
  }
  if (raw.includes('/')) return raw
  if (provider) return `${provider}/${raw}`
  if (hasAnthropicBase) return `anthropic/${raw}`
  return raw
}

/** 校验并返回规范化后的 ANTHROPIC_BASE_URL（去尾斜杠）；未配置返回 undefined。 */
export function parseAnthropicBaseUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.ANTHROPIC_BASE_URL?.trim()
  if (!raw) return undefined
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error(`ANTHROPIC_BASE_URL 不是合法的 URL: ${raw}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`ANTHROPIC_BASE_URL 仅支持 http/https 协议: ${parsed.protocol}`)
  }
  return raw.replace(/\/+$/, '')
}

/** 供启动日志打印的脱敏 baseUrl（不带路径中的潜在凭据或 userinfo）。 */
export function sanitizeBaseUrlForLog(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = parseAnthropicBaseUrl(env)
  if (!raw) return undefined
  const parsed = new URL(raw)
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '')
}

/**
 * 为沙箱内 pi 生成 `~/.pi/agent/models.json`。
 *
 * pi 1.2.0 的 `anthropic-messages` 传输层显式传 `baseURL: model.baseUrl`，
 * 不会读取环境变量 `ANTHROPIC_BASE_URL`。因此在配置了 `ANTHROPIC_BASE_URL` 时，
 * 由控制面在沙箱就绪后写入非敏感的 `models.json`（不含 API key，密钥仍仅通过
 * WebSocket attach 的 `ANTHROPIC_API_KEY` 下发）。
 *
 * 当模型 ID 不是 pi 内置 Claude 模型（如 `k3.2-flash`）时，同时显式注册该模型并配置
 * Anthropic 兼容网关所需的 `compat` 与 `thinkingLevelMap`（`off: null`，避免
 * `--thinking off` 下发 `thinking: { type: "disabled" }` 触发部分网关 400）。
 */
export function buildSandboxModelsJson(
  model: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const baseUrl = parseAnthropicBaseUrl(env)
  if (!baseUrl) return undefined

  const slash = model.indexOf('/')
  const provider = slash >= 0 ? model.slice(0, slash) : env.PI_PROVIDER?.trim() || 'anthropic'
  const modelId = slash >= 0 ? model.slice(slash + 1) : model

  const anthropicProvider: Record<string, unknown> = { baseUrl }
  if (provider === 'anthropic' && modelId && !modelId.startsWith('claude-')) {
    anthropicProvider.models = [
      {
        id: modelId,
        name: modelId,
        api: 'anthropic-messages',
        reasoning: true,
        input: ['text', 'image'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1048576,
        maxTokens: 131072,
        compat: {
          allowEmptySignature: true,
          forceAdaptiveThinking: true,
        },
        thinkingLevelMap: {
          off: null,
          minimal: null,
          low: 'low',
          medium: null,
          high: 'high',
          xhigh: null,
          max: 'max',
        },
      },
    ]
  }

  return JSON.stringify({ providers: { anthropic: anthropicProvider } }, null, 2)
}
