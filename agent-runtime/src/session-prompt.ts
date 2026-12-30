import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import {
  MAX_MEMORY_INJECT_CHARS,
  MEMORY_FILES,
  MEMORY_MARKER_END,
  MEMORY_MARKER_START,
  MEMORY_SEED_MARKER,
  MEMORY_SEED_MARKER_V2,
  MEMORY_TEMPLATES,
  memoryFilesToSeed,
  type MemoryFileName,
  type SessionKind,
} from '@cassia/shared'

/**
 * agent-runtime 的系统提示词组装（CAS-278 主聊天 vs 旁聊 + CAS-279 记忆/人格文件）。
 *
 * 语义差异：
 *   - main（主聊天）：长期主线，启动与每轮 `before_agent_start` 动态注入共享 home 下的
 *     SOUL.md / USER.md / MEMORY.md，并指导 Agent 将学到的长期事实写回 MEMORY.md 且可见告知用户。
 *   - side（旁聊）：独立专题线程，默认轻上下文、不预加载记忆文件；仅在用户消息明确涉及
 *     偏好/长期记忆时按需注入，或由 Agent 按需用 read 查看 ~/MEMORY.md / ~/USER.md。
 */

export const BASE_PROMPT = `
你在一个可视化的 Agent 平台里工作，用户能实时看到你的每一步操作。
调用工具前先用一句话说明你要做什么以及为什么 —— 这句话会显示在用户的任务时间线上。
用用户提问所使用的语言作答。
3 步以上的任务必须用 plan 工具建计划并随进展更新 —— 用户有一个专门的计划面板在盯着它。
用户在你执行过程中随时可能发来「插话（steer）」消息修改方向、补充要求或叫停；收到插话时，保留此前已完成的有效工作并立即按新指示调整后续行动。
如果某个危险工具调用被审批机制拒绝或熔断，请尊重决定，不要试图用其他命令绕过审批；直接向用户说明情况即可。
`.trim()

export const SHARED_SANDBOX_PROMPT = `
你运行在用户的个人共享电脑（home 目录）里：用户的多个会话共享同一文件系统、已装工具和浏览器登录态，但每个会话的对话上下文完全独立。
如果发现文件刚被其他会话修改，先用 read 读取最新版本再编辑，或把本会话的临时产物放到独立文件名/子目录，避免覆盖其他会话的工作。
`.trim()

export const MAIN_SESSION_PROMPT = `
当前会话是用户的「主聊天（Main Chat）」：这是用户的长期主线对话，承载跨专题的连续上下文，也是旁聊结论摘要与主动/定时任务汇报的默认入口。
请保持长期连贯性；若下方注入了用户的记忆或人格文件（SOUL.md / USER.md / MEMORY.md），请自然遵循其中的人设、称呼、风格偏好与长期事实。
当你从对话中学到对未来仍有价值的持久事实（如用户身份、项目代号、长期偏好、常用环境约定）或用户要求记住某事时，请使用 edit 或 write 工具把该事实简洁追加/更新到 ~/MEMORY.md，并在回复中明确告知用户「已记住并写入 MEMORY.md」。
严禁把任何密码、API Key、Token 或一次性临时信息写入 MEMORY.md；不要擅自改写 SOUL.md 或 USER.md，除非用户明确要求。
`.trim()

export const SIDE_SESSION_PROMPT = `
当前会话是一个独立的「旁聊（Side Chat）」专题线程：你的对话历史与主聊天及其他旁聊完全隔离，不会污染主聊天上下文。
你与主聊天共享同一台个人电脑（home 目录文件、已装工具和浏览器登录态互通）。用户的记忆与人格文件（~/SOUL.md、~/USER.md、~/MEMORY.md）位于共享 home 中；旁聊默认不预加载以保持轻盈，仅当当前任务需要了解用户偏好或长期背景时再按需 read 查阅。
若在本旁聊中学到值得跨会话保留的长期事实，可写入 ~/MEMORY.md 并在回复中明确告知用户（严禁写入密钥）。完成后用户可一键将本旁聊结论发回主聊天。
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

浏览时撞上登录页（页面要求登录）有两条确定性的路：
1. 先查 \`ls ~/.cassia-vault/<host>.env\`（host 为站点域名，如 github.com；
   没有就让用户在「保险箱」保存，凭据内容两行：LOGIN_USER=… / LOGIN_PASS=…，
   再 vault_inject 注入）。有凭据就执行
   \`node /opt/cassia-desktop/bin/relogin.cjs <当前URL>\` 自动重登，
   退出码 0 即成功；退出码 3 是无凭据、退出码 1 是重登失败（看 stderr JSON 的卡点）。
2. 没有凭据或重登失败时，明确告知用户具体卡点（哪个站、失败原因），请其在
   「画面」接管登录后再继续，不要反复盲目重试密码。
`.trim()

/** Stage 3 记忆/人格文件列表（保持导出兼容 Stage 2 测试） */
export const MAIN_MEMORY_FILES = MEMORY_FILES

/**
 * 首次初始化共享 home 时非破坏性地播种 SOUL.md / USER.md / MEMORY.md 模板：
 *   - 绝不覆盖已有文件（使用 wx 独占创建）；
 *   - 写下 `.cassia-memory-seeded` 标记，用户主动删除某文件后不会被悄悄复活。
 */
export function seedMemoryTemplatesIfNeeded(cwd: string, legacyMode = false): boolean {
  if (!cwd) return false
  try {
    mkdirSync(cwd, { recursive: true })
    const realBase = realpathSync(resolve(cwd))
    const plan = memoryFilesToSeed(
      existsSync(join(realBase, MEMORY_SEED_MARKER)),
      existsSync(join(realBase, MEMORY_SEED_MARKER_V2)),
      legacyMode,
    )
    if (!plan.files.length) return false

    let seededAny = false
    for (const name of plan.files) {
      const target = join(realBase, name)
      if (existsSync(target)) continue
      try {
        writeFileSync(target, MEMORY_TEMPLATES[name], { encoding: 'utf8', mode: 0o644, flag: 'wx' })
        seededAny = true
      } catch {
        // 并发创建或文件已存在时静默跳过
      }
    }
    const stamp = `seeded_at=${new Date().toISOString()}\n`
    if (plan.writeV1) {
      try {
        writeFileSync(join(realBase, MEMORY_SEED_MARKER), stamp, { encoding: 'utf8', mode: 0o644, flag: 'wx' })
      } catch { /* 并发标记已存在 */ }
    }
    if (plan.writeV2) {
      try {
        writeFileSync(join(realBase, MEMORY_SEED_MARKER_V2), stamp, { encoding: 'utf8', mode: 0o644, flag: 'wx' })
      } catch { /* 并发标记已存在 */ }
    }
    return seededAny
  } catch {
    return false
  }
}

/** 旧路径（PROMPT_PIPELINE=0）注入的原三文件，与 Stage 3-5 完全一致 */
const LEGACY_MEMORY_FILES: readonly MemoryFileName[] = ['SOUL.md', 'USER.md', 'MEMORY.md'] as const

export function loadMemoryFilesSection(
  cwd: string,
  mode: 'main' | 'side_ondemand' = 'main',
  files: readonly MemoryFileName[] = MEMORY_FILES,
): string {
  if (!cwd || !existsSync(cwd)) return ''
  let realBase: string
  try {
    realBase = realpathSync(resolve(cwd))
  } catch {
    return ''
  }

  const sections: string[] = []
  for (const name of files) {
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
        raw.length > MAX_MEMORY_INJECT_CHARS
          ? raw.slice(0, MAX_MEMORY_INJECT_CHARS) + '\n…（内容过长已截断，完整内容请用 read 查看）'
          : raw
      sections.push(`### ${name}\n${content}`)
    } catch {
      // 单文件读取失败不阻塞会话启动
    }
  }

  if (!sections.length) return ''
  const heading =
    mode === 'main'
      ? '## 用户记忆与人格文件（主聊天自动注入）'
      : '## 用户记忆与人格文件（旁聊按需注入）'
  return `${MEMORY_MARKER_START}\n${heading}\n\n${sections.join('\n\n')}\n${MEMORY_MARKER_END}`
}

export function loadMainMemoryFiles(cwd: string): string {
  return loadMemoryFilesSection(cwd, 'main')
}

/** 确定性替换系统提示词中的动态记忆区块，避免重复拼接 */
export function replaceMemoryBlock(systemPrompt: string, nextBlock: string): string {
  const startIdx = systemPrompt.indexOf(MEMORY_MARKER_START)
  const endIdx = systemPrompt.indexOf(MEMORY_MARKER_END)
  let base = systemPrompt
  if (startIdx !== -1 && endIdx !== -1 && endIdx >= startIdx) {
    const before = systemPrompt.slice(0, startIdx).trimEnd()
    const after = systemPrompt.slice(endIdx + MEMORY_MARKER_END.length).trimStart()
    base = [before, after].filter(Boolean).join('\n\n')
  }
  if (!nextBlock.trim()) return base
  return base ? `${base}\n\n${nextBlock}` : nextBlock
}

export const SPACES_PROMPT = `
你拥有「Spaces（交互空间）」能力（工具：space_create / space_update / space_save_result / space_get / space_list）：
- 当用户希望你做一个看板、额度表、待办工具、对比器或可交互小应用时，调用 \`space_create\` 生成自包含 HTML（内联 CSS/JS，禁止引用外部 CDN）和初始 JSON \`data\`；
- 空间运行在严格沙箱化 iframe 内，通过内置 \`window.cassiaSpace\` SDK 与平台通信：\`getData()\`、\`getRuns()\`、\`submit(action, payload, prompt)\`、\`saveData(patch)\`、\`onUpdate(fn)\`；
- 当收到空间派发的动作任务（含 \`spaceId\` 与 \`runId\`）时，执行任务后务必调用 \`space_save_result\` 将更新后的结构化结果写回该空间，用户打开的页面会自动实时刷新；
- 安全红线：严禁在空间 HTML 或数据中写入任何 API Key、Token、密码或敏感环境变量。
`.trim()

export const SCHEDULER_PROMPT = `
你拥有「定时任务与条件型 Hook」能力（工具：schedule_create / schedule_list / schedule_update / schedule_delete）：
- 一次性提醒 / 单次延时任务（\`kind="cron"\`，\`scheduleExpr="once <N><s|m|h>"\`，如 \`once 30s\`、\`once 1m\`、\`once 2h\`）：仅触发一次，控制面在到点领取时即自动暂停并清空下一次触发时间、保留历史，不会自动重复；需要再次触发时再通过 \`schedule_update\` 显式设为 \`status="active"\`。切勿使用 \`every\` 或 cron 周期任务并指望后台任务自行调用 \`schedule_delete\` 来模拟单次提醒（后台任务无权操作调度器，会导致重复循环）；
- 周期定时任务（\`kind="cron"\`）：按 5 段 cron 或 \`every Ns\`/\`every Nm\`/\`every Nh\`/\`every Nd\` 定期唤醒你在共享沙箱中执行并把结果汇报回主聊天（main）；
- 条件型 Hook（\`kind="hook"\`）：提供轻量只读 \`checkScript\` 在共享沙箱轮询（仅支持周期表达式，不支持 \`once\`），输出指纹无变化时不唤醒模型（零 token），仅变化时才唤醒你；
- 主动汇报前系统会执行「今昔对比」检查：若你核实后发现问题已消失或无需打扰用户，请在回复最开头输出 \`[NO_REPORT]\` 加简短原因，系统将静默取消汇报。
`.trim()

export interface BuildSystemPromptOptions {
  sharedSandbox?: boolean
  sessionKind?: SessionKind
  cwd?: string
  hasDisplay?: boolean
  memoryFilesEnabled?: boolean
  spacesEnabled?: boolean
  schedulerEnabled?: boolean
}

export function buildSystemPrompt(opts: BuildSystemPromptOptions): string {
  const parts = [BASE_PROMPT]
  if (opts.sharedSandbox) parts.push(SHARED_SANDBOX_PROMPT)
  if (opts.sessionKind === 'main') {
    parts.push(MAIN_SESSION_PROMPT)
  } else if (opts.sessionKind === 'side') {
    parts.push(SIDE_SESSION_PROMPT)
  }
  if (opts.spacesEnabled !== false) parts.push(SPACES_PROMPT)
  if (opts.schedulerEnabled !== false) parts.push(SCHEDULER_PROMPT)
  if (opts.hasDisplay) parts.push(BROWSER_PROMPT)
  // 动态记忆区块始终放在末尾，确保静态前缀最大化且与 replaceMemoryBlock 位置严格一致
  if (opts.sessionKind === 'main' && opts.cwd && opts.memoryFilesEnabled !== false) {
    // 旧组装路径：保持 Stage 3-5 的三文件注入（五文件 + 治理是新流水线行为）
    const mem = loadMemoryFilesSection(opts.cwd, 'main', LEGACY_MEMORY_FILES)
    if (mem) parts.push(mem)
  }
  return parts.join('\n\n')
}
