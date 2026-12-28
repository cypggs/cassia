/**
 * pi 扩展：浏览器会话守卫（CAS-281 Stage 5，浏览器会话亲和的检测半）。
 *
 * 亲和本身由共享沙箱架构保证：一用户一沙箱，浏览器 profile / Cookie 全部落在
 * 共享 home，后续任务天然亲和（Stage 1）。本扩展补齐 Muse Gemini 教训的
 * 另一半 —— agent 浏览时撞上登录墙的处理流水线（两阶段）：
 *
 *   1. 已保存登录优先：检测到登录墙时先查 ~/.cassia-vault/<host>.env
 *      （用户经保险箱 vault_inject 注入的 LOGIN_USER/LOGIN_PASS）。
 *      有凭据 → 通知「正在自动重登」，并在 promptSnippet 里引导 agent 跑
 *      relogin.cjs；观察后续 tool_result，确认重登被尝试。
 *   2. 失败报具体卡点：凭据缺失立即报卡点（附保存指引）；重登尝试后登录墙
 *      仍在（2 次复检）→ 报卡点（附具体原因）。同 URL 5 分钟只报一次。
 *
 * 仅在 `CASSIA_BROWSER_GUARD !== '0'` 时启用（`BROWSER_GUARD=0` 一键回滚）。
 */
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ExtensionAPI, ToolResultEvent } from '@earendil-works/pi-coding-agent'

const ENABLED = process.env.CASSIA_BROWSER_GUARD !== '0'
/** 同一 URL 重复上报的最小间隔 */
const REPEAT_MS = 5 * 60_000
/** 自动重登尝试后，登录墙仍在的复检次数上限（超过即判失败报卡点） */
const POST_ATTEMPT_GRACE = 2
const SNIPPET_LEN = 160

/** 先抽 URL，再在校验过的 URL 串上查登录签名 —— 路径后必须跟分隔符/结尾，
 *  防 /login-page-design 这类普通路径误中（文案确认仍兜底）。 */
const URL_RE = /https?:\/\/[^\s'"()<>]+/
const LOGIN_PATH_RE = /\/(?:login|signin|sign-in|signup|sign-up|auth|session|sessions)(?:[/?#:]|$)/i
const LOGIN_HOST_RE = /(?:accounts\.google\.com|github\.com\/login|login\.[\w.-]+\.[a-z]{2,})/i
/** 登录页文案确认：必须同时出现，防普通页面里代码/链接误报 */
const LOGIN_TEXT_RE = /sign in to|log in to|create an account|enter your password|登录|登入|登陆|注册账号|创建账户/i

const lastReport = new Map<string, number>()

/** 每个登录墙 URL 的处理状态（两阶段状态机，纯数据便于单测） */
export interface WallState {
  /** 已通知「自动重登中」 */
  reloginNotified: boolean
  /** 重登尝试后登录墙仍出现的次数 */
  postAttemptHits: number
}

/** relogin 尝试是浏览器级事件（tool_result 里出现 relogin.cjs），先于具体 URL 的状态存在 —— 用模块级标记 */
let sawReloginAttempt = false

export type WallAction =
  | { kind: 'auto_relogin' }
  | { kind: 'blocked'; reason: 'no_credential' | 'relogin_failed' }
  | { kind: 'silent' }

/**
 * 两阶段决策（导出供单测；reloginAttempted 由调用侧传入浏览器级标记）：
 * - 已保存凭据 + 还没通知 → auto_relogin；
 * - 已保存凭据 + 已通知 + 已见 relogin 尝试 + 墙仍在超 grace 次 → blocked(relogin_failed)；
 * - 无凭据 → blocked(no_credential)（首次即报，不折腾用户）。
 * 重复 blocked 的限频在调用侧用 lastBlockedAt 门控（不放进决策函数，
 * 否则会吞掉「重登失败」的首次上报）。
 */
export function planLoginWallAction(credSaved: boolean, reloginAttempted: boolean, state: WallState): WallAction {
  if (!credSaved) return { kind: 'blocked', reason: 'no_credential' }
  if (!state.reloginNotified) return { kind: 'auto_relogin' }
  if (reloginAttempted && state.postAttemptHits >= POST_ATTEMPT_GRACE) {
    return { kind: 'blocked', reason: 'relogin_failed' }
  }
  return { kind: 'silent' }
}

function credPathsForHost(host: string): string[] {
  const envDir = process.env.CASSIA_VAULT_DIR
  return [
    ...(envDir ? [join(envDir, `${host}.env`), join(envDir, host)] : []),
    join('/tmp/cassia-vault', `${host}.env`),
    join('/tmp/cassia-vault', host),
    join(homedir(), '.cassia-vault', `${host}.env`),
    join(homedir(), '.cassia-vault', host),
  ]
}

function hasSavedCredForHost(host: string): boolean {
  return credPathsForHost(host).some((p) => existsSync(p))
}

const wallStates = new Map<string, WallState>()
/** 重复 blocked 上报的限频时间戳 */
const lastBlockedAt = new Map<string, number>()

function getWallState(url: string): WallState {
  let st = wallStates.get(url)
  if (!st) {
    st = { reloginNotified: false, postAttemptHits: 0 }
    wallStates.set(url, st)
  }
  return st
}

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
      const text = extractText(event.content)
      // 观察 agent 是否按指引尝试了自动重登（bash 结果里出现 relogin.cjs）——浏览器级事件
      if (text.includes('relogin.cjs')) {
        sawReloginAttempt = true
        return
      }
      const hit = detectLoginWall(text)
      if (!hit) return
      const now = Date.now()
      const st = getWallState(hit.url)

      // 已通知过重登后又撞见同一堵墙 → 计数，超 grace 判失败
      if (st.reloginNotified) st.postAttemptHits++

      let host = hit.url
      try {
        host = new URL(hit.url).hostname
      } catch { /* 保留原样 */ }
      const credSaved = hasSavedCredForHost(host)
      const action = planLoginWallAction(credSaved, sawReloginAttempt, st)
      if (action.kind === 'silent') return
      // 重复 blocked 限频（5 分钟窗口）；auto_relogin 天然只发一次（状态翻转）
      if (action.kind === 'blocked') {
        if (now - (lastBlockedAt.get(hit.url) ?? 0) < REPEAT_MS) return
        lastBlockedAt.set(hit.url, now)
      }

      st.reloginNotified = st.reloginNotified || action.kind === 'auto_relogin'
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
          phase: action.kind,
          reason: action.kind === 'blocked' ? action.reason : undefined,
          credSaved,
          url: hit.url,
          snippet: hit.snippet,
          toolCallId: event.toolCallId,
        }),
        action.kind === 'blocked' ? 'warning' : 'info',
      )
    } catch {
      // 检测器绝不拖死工具链 —— 报错静默丢弃
    }
  })
}
