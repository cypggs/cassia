/**
 * pi 扩展：浏览器会话守卫（CAS-281 Stage 5，浏览器会话亲和的检测半）。
 *
 * 亲和本身由共享沙箱架构保证：一用户一沙箱，浏览器 profile / Cookie 全部落在
 * 共享 home，后续任务天然亲和（Stage 1）。本扩展补齐的是 Muse Gemini 教训的
 * 另一半 —— agent 浏览时撞上登录墙，要「报具体卡点」而不是默默卡死或瞎试：
 *
 *   1. 订阅全部 `tool_result`，抽取文本扫描登录墙签名（URL 路径 + 文案双确认，
 *      防代码内容误报）；
 *   2. 命中后按 URL 限频（同一 URL 5 分钟只报一次），经 `ctx.ui.notify` 上报
 *      agent-runtime → 转成会话内 explanation 事件，用户看到具体 URL 与
 *      「画面接管登录后发『继续』」的指引；
 *   3. agent 侧同时收到 promptSnippet 提示，优先引导用户接管登录而不是反复重试。
 *
 * 仅在 `CASSIA_BROWSER_GUARD !== '0'` 时启用（`BROWSER_GUARD=0` 一键回滚）。
 */
import type { ExtensionAPI, ToolResultEvent } from '@earendil-works/pi-coding-agent'

const ENABLED = process.env.CASSIA_BROWSER_GUARD !== '0'
/** 同一 URL 重复上报的最小间隔 */
const REPEAT_MS = 5 * 60_000
const SNIPPET_LEN = 160

/** 先抽 URL，再在校验过的 URL 串上查登录签名 —— 路径后必须跟分隔符/结尾，
 *  防 /login-page-design 这类普通路径误中（文案确认仍兜底）。 */
const URL_RE = /https?:\/\/[^\s'"()<>]+/
const LOGIN_PATH_RE = /\/(?:login|signin|sign-in|signup|sign-up|auth|session|sessions)(?:[/?#:]|$)/i
const LOGIN_HOST_RE = /(?:accounts\.google\.com|github\.com\/login|login\.[\w.-]+\.[a-z]{2,})/i
/** 登录页文案确认：必须同时出现，防普通页面里代码/链接误报 */
const LOGIN_TEXT_RE = /sign in to|log in to|create an account|enter your password|登录|登入|登陆|注册账号|创建账户/i

const lastReport = new Map<string, number>()

function extractText(content: ToolResultEvent['content']): string {
  if (!Array.isArray(content)) return ''
  return content
    .map((c) => (c && typeof c === 'object' && 'text' in c ? String((c as { text?: unknown }).text ?? '') : ''))
    .join('\n')
}

/** 双确认检测：URL 签名 + 文案签名都命中才算登录墙；返回 URL 供上报 */
export function detectLoginWall(text: string): { url: string; snippet: string } | null {
  if (!text) return null
  const urlMatch = text.match(URL_RE)
  if (!urlMatch) return null
  const url = urlMatch[0].slice(0, 200)
  if (!LOGIN_PATH_RE.test(url) && !LOGIN_HOST_RE.test(url)) return null
  if (!LOGIN_TEXT_RE.test(text)) return null
  return {
    url,
    snippet: text.replace(/\s+/g, ' ').trim().slice(0, SNIPPET_LEN),
  }
}

export default function (pi: ExtensionAPI): void {
  if (!ENABLED) return

  pi.on('tool_result', (event: ToolResultEvent, ctx) => {
    try {
      const hit = detectLoginWall(extractText(event.content))
      if (!hit) return
      const now = Date.now()
      const prev = lastReport.get(hit.url) ?? 0
      if (now - prev < REPEAT_MS) return
      lastReport.set(hit.url, now)
      // 缓冲只留最近 200 条，长跑不膨胀
      if (lastReport.size > 200) {
        for (const [k, v] of lastReport) {
          if (now - v > REPEAT_MS * 4) lastReport.delete(k)
        }
      }
      ctx.ui?.notify?.(
        JSON.stringify({
          __cassiaBrowser: 'login_wall',
          url: hit.url,
          snippet: hit.snippet,
          toolCallId: event.toolCallId,
        }),
        'warning',
      )
    } catch {
      // 检测器绝不拖死工具链 —— 报错静默丢弃
    }
  })
}
