import type { AgentEvent, ChatEvent } from '@cassia/shared'
import { hostCredential, messagesEndpoint } from './model-relay.js'
import { resolveModel } from './models.js'

/**
 * 轻量辅助能力（CAS-278）：
 *   1. 旁聊首条消息异步短标题生成（优先小模型，失败/未配自动降级规则截断，绝不阻塞主流程）
 *   2. 旁聊结论「发回主聊天」摘要生成（优先小模型提炼，失败自动降级结构化规则摘要）
 *   3. 主聊天未读旁聊摘要收集（用户下次在主聊天发消息时自动注入 pi 上下文，不污染用户气泡）
 *
 * 密钥只在内存发往已配置的 provider，绝不落盘、绝不打印到日志。
 */

export interface AuxLlmOptions {
  maxTokens?: number
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
  fetchFn?: typeof fetch
  signal?: AbortSignal
  lowEffort?: boolean
  onUsage?: (usage: { tokens?: number; usd?: number }) => void
}

export async function callAuxLlm(
  system: string,
  user: string,
  opts: AuxLlmOptions = {},
): Promise<string | null> {
  const env = opts.env ?? process.env
  const disabled = env.AUX_LLM_DISABLED?.trim().toLowerCase()
  if (disabled === '1' || disabled === 'true' || disabled === 'yes') return null

  const maxTokens = opts.maxTokens ?? 512
  const timeoutMs = opts.timeoutMs ?? 12_000
  const fetchFn = opts.fetchFn ?? fetch
  const timeout = AbortSignal.timeout(timeoutMs)
  const signal = opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout
  const report = (u?: Record<string, number>) => {
    if (!opts.onUsage || !u) return
    const count =
      u.total_tokens ??
      u.input_tokens +
        u.output_tokens +
        (u.cache_creation_input_tokens ?? 0) +
        (u.cache_read_input_tokens ?? 0)
    opts.onUsage({
      tokens: Number.isSafeInteger(count) && count >= 0 ? count : undefined,
      usd: Number.isFinite(u.cost_usd) && u.cost_usd >= 0 ? u.cost_usd : undefined,
    })
  }

  try {
    // 1. Anthropic / Anthropic 兼容网关（如 Kimi Coding k3.2-flash）
    const anthropicKey = hostCredential('ANTHROPIC_API_KEY', env)
    if (anthropicKey) {
      const base = (env.ANTHROPIC_BASE_URL?.trim() || 'https://api.anthropic.com').replace(/\/$/, '')
      const rawModel = env.AUX_LLM_MODEL?.trim() || resolveModel(env)
      const model = rawModel.startsWith('anthropic/')
        ? rawModel.slice('anthropic/'.length)
        : rawModel.includes('/')
          ? 'claude-haiku-4-5'
          : rawModel
      const res = await fetchFn(messagesEndpoint(base, '/v1/messages').toString(), {
        method: 'POST',
        redirect: 'error',
        headers: {
          'content-type': 'application/json',
          'x-api-key': anthropicKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model,
          max_tokens: maxTokens,
          ...(opts.lowEffort && model === 'k3.2-flash' && new URL(base).hostname === 'agent-gw.kimi.com'
            ? { thinking: { type: 'adaptive' }, output_config: { effort: 'low' } }
            : {}),
          system,
          messages: [{ role: 'user', content: user }],
        }),
        signal,
      })
      if (!res.ok) return null
      const data = (await res.json()) as {
        usage?: Record<string, number>
        content?: Array<{ type?: string; text?: string }>
      }
      report(data.usage)
      const text = data.content
        ?.filter((c) => c.type === 'text' && typeof c.text === 'string')
        .map((c) => c.text)
        .join('')
        .trim()
      return text && !text.includes(anthropicKey) ? text : null
    }

    // 2. DeepSeek（OpenAI 兼容接口）
    const deepseekKey = hostCredential('DEEPSEEK_API_KEY', env)
    if (deepseekKey) {
      const res = await fetchFn('https://api.deepseek.com/v1/chat/completions', {
        method: 'POST', redirect: 'error',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${deepseekKey}`,
        },
        body: JSON.stringify({
          model: env.AUX_LLM_MODEL?.trim() || 'deepseek-chat',
          max_tokens: maxTokens,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
        }),
        signal,
      })
      if (!res.ok) return null
      const data = (await res.json()) as {
        usage?: Record<string, number>
        choices?: Array<{ message?: { content?: string } }>
      }
      report(data.usage)
      const text = data.choices?.[0]?.message?.content?.trim()
      return text && !text.includes(deepseekKey) ? text : null
    }

    // 3. OpenAI
    const openaiKey = hostCredential('OPENAI_API_KEY', env)
    if (openaiKey) {
      const res = await fetchFn('https://api.openai.com/v1/chat/completions', {
        method: 'POST', redirect: 'error',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${openaiKey}`,
        },
        body: JSON.stringify({
          model: env.AUX_LLM_MODEL?.trim() || 'gpt-4o-mini',
          max_tokens: maxTokens,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
        }),
        signal,
      })
      if (!res.ok) return null
      const data = (await res.json()) as {
        usage?: Record<string, number>
        choices?: Array<{ message?: { content?: string } }>
      }
      report(data.usage)
      const text = data.choices?.[0]?.message?.content?.trim()
      return text && !text.includes(openaiKey) ? text : null
    }

    return null
  } catch {
    return null
  }
}

/** 规则截断：去代码块/URL/客套前缀，取首句精炼为 ≤28 字短标题 */
export function extractRuleTitle(raw: string): string {
  const cleaned = raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return ''

  const stripped = cleaned
    .replace(/^(请帮我|帮我|麻烦你|请问|请|我想让你|能不能帮我)\s*/u, '')
    .replace(/^(please\s+help\s+me\s+(to\s+)?|can\s+you\s+(please\s+)?|could\s+you\s+(please\s+)?|help\s+me\s+(to\s+)?|please\s+)/i, '')
    .trim()
  const base = stripped || cleaned
  const firstClause = base.split(/[。！？!?\n；;]/)[0]?.trim() || base
  if (firstClause.length <= 28) return firstClause
  return firstClause.slice(0, 27).trimEnd() + '…'
}

function sanitizeGeneratedTitle(raw: string): string | null {
  const line = raw
    .split(/\r?\n/)[0]
    ?.replace(/^["'「」『』【】《》#*\-\s]+/, '')
    .replace(/["'「」『』【】《》。！？!?.,:：\s]+$/, '')
    .trim()
  if (!line || line.length < 2) return null
  return line.slice(0, 36)
}

/**
 * 异步为旁聊首条消息生成短标题（小模型优先，失败自动回退规则截断）。
 * 返回 null 表示保持现有标题即可。
 */
export async function generateSideTitle(
  firstUserText: string,
  opts: AuxLlmOptions = {},
): Promise<string | null> {
  const trimmed = firstUserText.trim()
  if (!trimmed) return null

  const llmOut = await callAuxLlm(
    '你是会话标题生成器。根据用户的第一条消息生成一个简短清晰的专题标题：中文 4-16 字，英文 3-7 词。只输出标题本身，不要引号、序号、前缀或句号。',
    trimmed.slice(0, 600),
    // 兼容 reasoning 模型（如 k3.2-flash 会先输出 thinking 块再输出 text 块），给足 token 预算
    { ...opts, maxTokens: 512, timeoutMs: opts.timeoutMs ?? 10_000 },
  )
  if (llmOut) {
    const clean = sanitizeGeneratedTitle(llmOut)
    if (clean) return clean
  }

  const rule = extractRuleTitle(trimmed)
  return rule || null
}

/** 提取旁聊中 Agent 创建/修改过的文件路径列表 */
function collectTouchedFiles(events: AgentEvent[]): string[] {
  const files = new Set<string>()
  for (const e of events) {
    if (e.type !== 'toolUsed' || !e.detail || !('textEditor' in e.detail)) continue
    const d = e.detail.textEditor
    if ((d.action === 'create' || d.action === 'edit') && d.path) {
      files.add(d.path)
    }
  }
  return [...files].slice(0, 8)
}

/** 规则兜底摘要：零依赖、确定性输出（保留最近多轮核心结论与涉及文件） */
export function buildRuleSummary(sideTitle: string, events: AgentEvent[]): string {
  const chats = events.filter((e): e is ChatEvent => e.type === 'chat')
  const firstUser = chats.find((c) => c.sender === 'user')
  const assistants = chats.filter((c) => c.sender === 'assistant').slice(-3)
  const touched = collectTouchedFiles(events)

  const lines: string[] = [`**[来自旁聊「${sideTitle}」的结论摘要]**`, '']
  if (firstUser) {
    const goal = firstUser.content.replace(/\s+/g, ' ').trim()
    lines.push(`- **主题**：${goal.length > 260 ? goal.slice(0, 259) + '…' : goal}`)
  }
  if (assistants.length === 1) {
    const body = assistants[0].content.trim()
    const clipped = body.length > 800 ? body.slice(0, 799) + '…' : body
    lines.push(`- **结论**：${clipped}`)
  } else if (assistants.length > 1) {
    const joined = assistants
      .map((a, i) => `(${i + 1}) ${a.content.trim().slice(0, 420)}`)
      .join('\n  ')
    lines.push(`- **结论要点**：\n  ${joined.length > 1200 ? joined.slice(0, 1199) + '…' : joined}`)
  } else if (chats.length > 1) {
    const lastUser = chats[chats.length - 1]
    const body = lastUser.content.replace(/\s+/g, ' ').trim()
    lines.push(`- **最新进展**：${body.length > 300 ? body.slice(0, 299) + '…' : body}`)
  } else {
    lines.push('- **状态**：该旁聊暂无模型回复。')
  }
  if (touched.length) {
    lines.push(`- **涉及共享电脑文件**：${touched.map((p) => `\`${p}\``).join('、')}`)
  }
  return lines.join('\n')
}

/**
 * 为「旁聊结论发回主聊天」生成精炼摘要（小模型优先，失败自动回退规则摘要）。
 */
export async function summarizeSideChatForMain(
  sideTitle: string,
  events: AgentEvent[],
  opts: AuxLlmOptions = {},
): Promise<string> {
  const chats = events.filter((e): e is ChatEvent => e.type === 'chat')
  if (!chats.length) return buildRuleSummary(sideTitle, events)

  const recent = chats.slice(-12)
  const transcript = recent
    .map((c) => `${c.sender === 'user' ? '用户' : '助手'}：${c.content.trim().slice(0, 800)}`)
    .join('\n\n')
    .slice(0, 4_200)
  const touched = collectTouchedFiles(events)
  const filesNote = touched.length ? `\n\n涉及共享电脑文件：${touched.join(', ')}` : ''

  const llmOut = await callAuxLlm(
    '你是专业的技术与工作助手。请把下面的旁聊记录提炼成发回主聊天的结论摘要（2-5 条简洁要点，使用对话相同语言，必须保留关键结论、精确数字/标识符与产出的文件路径，不要客套寒暄）。',
    `旁聊标题：${sideTitle}\n\n${transcript}${filesNote}`,
    // 给 reasoning 模型预留 thinking + 最终摘要输出空间
    { ...opts, maxTokens: 1200, timeoutMs: opts.timeoutMs ?? 12_000 },
  )
  if (llmOut) {
    return `**[来自旁聊「${sideTitle}」的结论摘要]**\n\n${llmOut}`
  }
  return buildRuleSummary(sideTitle, events)
}

/**
 * 收集主聊天中「在上一条普通用户消息之后」收到的旁聊摘要/主动汇报，
 * 以便用户下次在主聊天发言时自动喂给 main 的 pi 上下文（避免 main 对刚发回的结论失忆）。
 */
export function collectUnseenMainHandoffs(events: AgentEvent[]): ChatEvent[] {
  function* newestFirst() {
    for (let i = events.length - 1; i >= 0; i--) yield events[i]
  }
  return collectRecentHandoffs(newestFirst())
}

/** 最新事件在前。按需消费，读到普通用户消息或第五条汇报时立即停止。 */
export function collectRecentHandoffs(events: Iterable<AgentEvent>): ChatEvent[] {
  const handoffs: ChatEvent[] = []
  for (const e of events) {
    if (e.type !== 'chat') continue
    if (e.sender === 'user' && !e.origin) break
    if (e.origin) handoffs.push(e)
    if (handoffs.length === 5) break
  }
  return handoffs.reverse()
}

export function withMainHandoffContext(text: string, handoffs: ChatEvent[]): string {
  if (!handoffs.length) return text
  const items = handoffs.map((h) => {
    const label =
      h.origin?.kind === 'side_summary'
        ? `旁聊「${h.origin.sourceTitle ?? h.origin.sourceSessionId ?? '未知'}」`
        : h.origin?.kind === 'scheduled'
          ? '定时任务汇报'
          : '主动任务汇报'
    return `--- ${label} ---\n${h.content.slice(0, 1_500)}`
  })
  return (
    `[以下为近期发回主聊天的旁聊摘要/汇报，已自动纳入本轮上下文参考]\n` +
    `${items.join('\n\n')}\n\n` +
    `[用户当前消息]\n${text}`
  )
}
