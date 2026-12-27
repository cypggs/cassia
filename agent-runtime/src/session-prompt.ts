import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import type { SessionKind } from '@cassia/shared'

/**
 * agent-runtime 的系统提示词组装（CAS-278 主聊天 vs 旁聊语义差异）。
 *
 * 语义差异（不是只加个 UI 标签）：
 *   - main（主聊天）：长期主线，上下文最完整；启动时自动注入共享 home 下的
 *     SOUL.md / USER.md / MEMORY.md（与 Stage 3/6 衔接的前向钩子），并承接
 *     旁聊发回的摘要与未来主动/定时任务的汇报。
 *   - side（旁聊）：独立专题线程，上下文轻量、隔离、不污染主聊天，不默认注入
 *     人格/记忆文件；但与主聊天共享同一台电脑（home 文件、工具链、浏览器登录态）。
 */

export const BASE_PROMPT = `
你在一个可视化的 Agent 平台里工作，用户能实时看到你的每一步操作。
调用工具前先用一句话说明你要做什么以及为什么 —— 这句话会显示在用户的任务时间线上。
用用户提问所使用的语言作答。
3 步以上的任务必须用 plan 工具建计划并随进展更新 —— 用户有一个专门的计划面板在盯着它。
`.trim()

export const SHARED_SANDBOX_PROMPT = `
你运行在用户的个人共享电脑（home 目录）里：用户的多个会话共享同一文件系统、已装工具和浏览器登录态，但每个会话的对话上下文完全独立。
如果发现文件刚被其他会话修改，先用 read 读取最新版本再编辑，或把本会话的临时产物放到独立文件名/子目录，避免覆盖其他会话的工作。
`.trim()

export const MAIN_SESSION_PROMPT = `
当前会话是用户的「主聊天（Main Chat）」：这是用户的长期主线对话，承载跨专题的连续上下文，也是旁聊结论摘要与主动/定时任务汇报的默认入口。
请保持长期连贯性；若下方注入了用户的记忆或人格文件（SOUL.md / USER.md / MEMORY.md），请自然遵循并善用其中的偏好与长期事实。
`.trim()

export const SIDE_SESSION_PROMPT = `
当前会话是一个独立的「旁聊（Side Chat）」专题线程：你的对话历史与主聊天及其他旁聊完全隔离，不会污染主聊天上下文。
你与主聊天共享同一台个人电脑（home 目录文件、已装工具和浏览器登录态互通）。请聚焦解决当前专题；完成后用户可一键将本旁聊的结论摘要发回主聊天。
`.trim()

export const BROWSER_PROMPT = `
这台机器有图形桌面，用户能在「画面」面板里实时看到它。
桌面上已经有一个常驻的 Chromium 在跑，CDP 端口是 9222。
需要浏览网页时，**接管这个实例**，不要另开 headless 浏览器 ——
只有这个实例的画面用户看得见。用 playwright-core 连上去：

  const { chromium } = require('playwright-core')
  const browser = await chromium.connectOverCDP('http://localhost:9222')
  const page = browser.contexts()[0].pages()[0]
  await page.goto('https://example.com')

playwright-core 是全局安装的，脚本里可能要设 NODE_PATH=$(npm root -g)。
简单场景也可以直接用 xdotool 操作桌面。

用完**不要调 browser.close()**，那会把用户正看着的浏览器关掉，画面会黑一下。
但脚本结尾**必须调 \`await browser.disconnect()\`** 再退出 —— CDP 连接会
撑住 node 事件循环，不断开的话脚本打印完输出也不退出，命令一直挂到超时。
close 杀浏览器，disconnect 只断开连接，浏览器照常开着。
`.trim()

/** Stage 3 记忆/人格文件列表（仅 main session 默认注入，单文件上限 4000 字符） */
export const MAIN_MEMORY_FILES = ['SOUL.md', 'USER.md', 'MEMORY.md'] as const
const MAX_MEMORY_FILE_CHARS = 4_000

export function loadMainMemoryFiles(cwd: string): string {
  if (!cwd || !existsSync(cwd)) return ''
  let realBase: string
  try {
    realBase = realpathSync(resolve(cwd))
  } catch {
    return ''
  }

  const sections: string[] = []
  for (const name of MAIN_MEMORY_FILES) {
    const candidate = join(realBase, name)
    try {
      if (!existsSync(candidate)) continue
      const lst = lstatSync(candidate)
      if (!lst.isFile() && !lst.isSymbolicLink()) continue
      const realFile = realpathSync(candidate)
      const rel = relative(realBase, realFile)
      // 防止符号链接越出用户 home 目录
      if (rel.startsWith('..') || rel === '') continue
      const raw = readFileSync(realFile, 'utf8').trim()
      if (!raw) continue
      const content =
        raw.length > MAX_MEMORY_FILE_CHARS
          ? raw.slice(0, MAX_MEMORY_FILE_CHARS) + '\n…（内容过长已截断，完整内容请用 read 查看）'
          : raw
      sections.push(`### ${name}\n${content}`)
    } catch {
      // 单文件读取失败不阻塞会话启动
    }
  }

  if (!sections.length) return ''
  return `## 用户记忆与人格文件（仅主聊天默认注入）\n\n${sections.join('\n\n')}`
}

export interface BuildSystemPromptOptions {
  sharedSandbox?: boolean
  sessionKind?: SessionKind
  cwd?: string
  hasDisplay?: boolean
}

export function buildSystemPrompt(opts: BuildSystemPromptOptions): string {
  const parts = [BASE_PROMPT]
  if (opts.sharedSandbox) parts.push(SHARED_SANDBOX_PROMPT)
  if (opts.sessionKind === 'main') {
    parts.push(MAIN_SESSION_PROMPT)
    if (opts.cwd) {
      const mem = loadMainMemoryFiles(opts.cwd)
      if (mem) parts.push(mem)
    }
  } else if (opts.sessionKind === 'side') {
    parts.push(SIDE_SESSION_PROMPT)
  }
  if (opts.hasDisplay) parts.push(BROWSER_PROMPT)
  return parts.join('\n\n')
}
