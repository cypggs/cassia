/**
 * pi 扩展：共享 home 记忆与人格文件动态注入（CAS-279 Stage 3）。
 *
 * 职责：
 *   - 仅导入 `@cassia/shared` 与 Node 内置模块（兼容本地开发与 Docker `/opt/cassia/pi-extension`）。
 *   - `main` 会话：每轮 `before_agent_start` 从磁盘重新读取 `~/SOUL.md` / `~/USER.md` / `~/MEMORY.md`
 *     并刷新系统提示词中的受控区块，用户改完 `USER.md` 或 Agent 写入 `MEMORY.md` 后无需重启 pi
 *     即可在下一轮对话立即生效。
 *   - `side` 会话：默认不注入记忆文件以保持上下文轻盈；仅当本轮用户消息显式触及记忆/偏好/人设
 *     （`shouldInjectSideMemoryOnDemand`）时按需注入该轮，不污染其他无关旁聊轮次。
 *
 * 仅在 `CASSIA_MEMORY_FILES=1` 时启用（支持 `MEMORY_FILES=0` 一键回滚）。
 */

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import {
  buildL1Block,
  CASSIA_L1_END,
  CASSIA_L1_START,
  MAX_MEMORY_INJECT_CHARS,
  MEMORY_FILES,
  MEMORY_MARKER_END,
  MEMORY_MARKER_START,
  MEMORY_SEED_MARKER,
  MEMORY_SEED_MARKER_V2,
  MEMORY_TEMPLATES,
  memoryFilesToSeed,
  shouldInjectSideMemoryOnDemand,
  type L1InputFile,
  type MemoryFileName,
} from '@cassia/shared'

const ENABLED = process.env.CASSIA_MEMORY_FILES !== '0'
/** Stage 6：组装流水线开启时，热重载刷新的是 L1 区块（冲突隔离 + 预算截断与启动块一致） */
const PIPELINE = process.env.CASSIA_PROMPT_PIPELINE === '1'
const SESSION_KIND = process.env.CASSIA_SESSION_KIND ?? ''
const SHARED_SANDBOX = process.env.CASSIA_SHARED_SANDBOX === '1'
const MEMORY_UPDATE_CUSTOM_TYPE = 'cassia-memory-update'

function seedIfNeeded(cwd: string): void {
  if (!SHARED_SANDBOX || !cwd) return
  try {
    mkdirSync(cwd, { recursive: true })
    const realBase = realpathSync(resolve(cwd))
    // 旧路径（PIPELINE=0）播种行为与 Stage 3-5 完全一致；新路径才补种五文件
    const plan = memoryFilesToSeed(
      existsSync(join(realBase, MEMORY_SEED_MARKER)),
      existsSync(join(realBase, MEMORY_SEED_MARKER_V2)),
      !PIPELINE,
    )
    if (!plan.files.length) return
    for (const name of plan.files) {
      const target = join(realBase, name)
      if (existsSync(target)) continue
      try {
        writeFileSync(target, MEMORY_TEMPLATES[name], { encoding: 'utf8', mode: 0o644, flag: 'wx' })
      } catch { /* ignore */ }
    }
    const stamp = `seeded_at=${new Date().toISOString()}\n`
    if (plan.writeV1) {
      try {
        writeFileSync(join(realBase, MEMORY_SEED_MARKER), stamp, { encoding: 'utf8', mode: 0o644, flag: 'wx' })
      } catch { /* ignore */ }
    }
    if (plan.writeV2) {
      try {
        writeFileSync(join(realBase, MEMORY_SEED_MARKER_V2), stamp, { encoding: 'utf8', mode: 0o644, flag: 'wx' })
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

const LEGACY_MEMORY_FILES: readonly MemoryFileName[] = ['SOUL.md', 'USER.md', 'MEMORY.md'] as const

function readMemoryBlock(cwd: string, mode: 'main' | 'side_ondemand'): string {
  if (!cwd || !existsSync(cwd)) return ''
  let realBase: string
  try {
    realBase = realpathSync(resolve(cwd))
  } catch {
    return ''
  }
  const sections: string[] = []
  for (const name of LEGACY_MEMORY_FILES) {
    const candidate = join(realBase, name)
    try {
      if (!existsSync(candidate)) continue
      const lst = lstatSync(candidate)
      if (!lst.isFile() && !lst.isSymbolicLink()) continue
      const realFile = realpathSync(candidate)
      const rel = relative(realBase, realFile)
      if (rel.startsWith('..') || rel === '') continue
      const raw = readFileSync(realFile, 'utf8').trim()
      if (!raw) continue
      const content =
        raw.length > MAX_MEMORY_INJECT_CHARS
          ? raw.slice(0, MAX_MEMORY_INJECT_CHARS) + '\n…（内容过长已截断，完整内容请用 read 查看）'
          : raw
      sections.push(`### ${name}\n${content}`)
    } catch { /* 单文件异常不阻断对话 */ }
  }
  if (!sections.length) return ''
  const heading =
    mode === 'main'
      ? '## 用户记忆与人格文件（主聊天自动注入）'
      : '## 用户记忆与人格文件（旁聊按需注入）'
  return `${MEMORY_MARKER_START}\n${heading}\n\n${sections.join('\n\n')}\n${MEMORY_MARKER_END}`
}

/** 读全部五文件（Stage 6）：符号链接越界防护与旧 readMemoryBlock 一致 */
function readL1FilesAll(cwd: string): L1InputFile[] {
  const out: L1InputFile[] = []
  if (!cwd || !existsSync(cwd)) return out
  let realBase: string
  try {
    realBase = realpathSync(resolve(cwd))
  } catch {
    return out
  }
  for (const name of MEMORY_FILES as readonly MemoryFileName[]) {
    try {
      const candidate = join(realBase, name)
      if (!existsSync(candidate)) continue
      const lst = lstatSync(candidate)
      if (!lst.isFile() && !lst.isSymbolicLink()) continue
      const realFile = realpathSync(candidate)
      const rel = relative(realBase, realFile)
      if (rel.startsWith('..') || rel === '') continue
      out.push({ name, content: readFileSync(realFile, 'utf8') })
    } catch { /* 单文件异常不阻断 */ }
  }
  return out
}

function replaceL1Block(systemPrompt: string, nextBlock: string): string {
  const s = systemPrompt.indexOf(CASSIA_L1_START)
  const e = systemPrompt.indexOf(CASSIA_L1_END)
  let base = systemPrompt
  if (s !== -1 && e !== -1 && e >= s) {
    const before = systemPrompt.slice(0, s).trimEnd()
    const after = systemPrompt.slice(e + CASSIA_L1_END.length).trimStart()
    base = [before, after].filter(Boolean).join('\n\n')
  }
  if (!nextBlock.trim()) return base
  return base ? `${base}\n\n${nextBlock}` : nextBlock
}

function extractL1Block(systemPrompt: string): string {
  const s = systemPrompt.indexOf(CASSIA_L1_START)
  const e = systemPrompt.indexOf(CASSIA_L1_END)
  if (s === -1 || e === -1 || e < s) return ''
  return systemPrompt.slice(s, e + CASSIA_L1_END.length)
}

function extractBlock(systemPrompt: string): string {
  const s = systemPrompt.indexOf(MEMORY_MARKER_START)
  const e = systemPrompt.indexOf(MEMORY_MARKER_END)
  if (s === -1 || e === -1 || e < s) return ''
  return systemPrompt.slice(s, e + MEMORY_MARKER_END.length)
}

function replaceBlock(systemPrompt: string, nextBlock: string): string {
  const s = systemPrompt.indexOf(MEMORY_MARKER_START)
  const e = systemPrompt.indexOf(MEMORY_MARKER_END)
  let base = systemPrompt
  if (s !== -1 && e !== -1 && e >= s) {
    const before = systemPrompt.slice(0, s).trimEnd()
    const after = systemPrompt.slice(e + MEMORY_MARKER_END.length).trimStart()
    base = [before, after].filter(Boolean).join('\n\n')
  }
  if (!nextBlock.trim()) return base
  return base ? `${base}\n\n${nextBlock}` : nextBlock
}

function buildMemoryDeltaNotice(block: string): string {
  if (!block.trim()) {
    return (
      '[系统同步：共享 home 记忆/人格文件已清空]\n' +
      '磁盘上的 SOUL.md / USER.md / MEMORY.md 当前为空或已删除。' +
      '从本轮起请不再沿用历史对话中来自旧记忆文件的称呼或偏好设定。'
    )
  }
  return (
    '[系统同步：共享 home 记忆/人格文件已更新]\n' +
    '用户刚刚修改了磁盘上的记忆/人格文件。从本轮起必须严格以以下最新权威内容为准；' +
    '若与历史对话中出现过的旧称呼、旧偏好或旧记忆冲突，一律使用当前最新版本，切勿沿用旧值。\n\n' +
    block
  )
}

export default function (pi: ExtensionAPI): void {
  let lastInjectedBlock: string | null = null
  let activeTurnNotice: string | null = null
  let announcedAfterRestore = false

  // 即使 CASSIA_MEMORY_FILES=0 也始终注册 context 净化钩子：
  // 1) 过滤任何历史 JSONL 中遗留的 cassia-memory-update（确保关闭或回滚后零旧值残留）；
  // 2) 开启时仅向本次请求副本做不落盘的临时注入，绝不写入会话 .jsonl 历史。
  pi.on('context', (event) => {
    const cleaned = event.messages.filter((m) => {
      const msg = m as { role?: string; customType?: string }
      return !(msg.role === 'custom' && msg.customType === MEMORY_UPDATE_CUSTOM_TYPE)
    })

    if (!ENABLED || (SESSION_KIND !== 'main' && SESSION_KIND !== 'side')) {
      return cleaned.length !== event.messages.length ? { messages: cleaned } : undefined
    }

    let notice = activeTurnNotice
    if (!notice && SESSION_KIND === 'main' && !announcedAfterRestore && lastInjectedBlock) {
      const hasPriorHistory = cleaned.some((m) => (m as { role?: string }).role === 'assistant')
      if (hasPriorHistory) {
        notice = buildMemoryDeltaNotice(lastInjectedBlock)
      }
      announcedAfterRestore = true
    }

    if (!notice) {
      return cleaned.length !== event.messages.length ? { messages: cleaned } : undefined
    }

    const ephemeral = {
      role: 'custom' as const,
      customType: MEMORY_UPDATE_CUSTOM_TYPE,
      content: notice,
      display: false,
      timestamp: Date.now(),
    }
    // 插在最后一条 user 消息之后，避免打断 assistant(tool_calls) → toolResult 顺序
    let lastUserIdx = -1
    for (let i = cleaned.length - 1; i >= 0; i--) {
      if ((cleaned[i] as { role?: string }).role === 'user') {
        lastUserIdx = i
        break
      }
    }
    const next = cleaned.slice()
    if (lastUserIdx >= 0) next.splice(lastUserIdx + 1, 0, ephemeral as never)
    else next.push(ephemeral as never)
    return { messages: next }
  })

  pi.on('agent_end', () => {
    activeTurnNotice = null
  })

  pi.on('before_agent_start', (event) => {
    activeTurnNotice = null

    if (!ENABLED) {
      // 关闭记忆开关时若系统提示词中残留受控记忆块，强制剥离
      const stripped = replaceBlock(event.systemPrompt, '')
      if (stripped !== event.systemPrompt) return { systemPrompt: stripped }
      return
    }
    if (SESSION_KIND !== 'main' && SESSION_KIND !== 'side') return

    const cwd = process.cwd()
    seedIfNeeded(cwd)

    // Stage 6 组装流水线：热重载 L1 区块（buildL1Block 与启动块同一函数，隔离/截断逐字节一致）
    if (PIPELINE) {
      if (SESSION_KIND === 'main') {
        const { block } = buildL1Block(readL1FilesAll(cwd), 'main')
        const updated = replaceL1Block(event.systemPrompt, block)
        if (lastInjectedBlock === null) {
          lastInjectedBlock = extractL1Block(event.systemPrompt) || extractBlock(event.systemPrompt)
        }
        const changed = block !== lastInjectedBlock
        lastInjectedBlock = block
        if (changed) {
          activeTurnNotice = buildMemoryDeltaNotice(block)
          announcedAfterRestore = true
        }
        if (updated !== event.systemPrompt) return { systemPrompt: updated }
        return
      }

      // side 会话：仅当本轮用户消息触及偏好/记忆/人格文件时按需注入
      const promptText = 'prompt' in event && typeof event.prompt === 'string' ? event.prompt : ''
      const want = shouldInjectSideMemoryOnDemand(promptText)
      const { block } = buildL1Block(want ? readL1FilesAll(cwd) : [], 'side_ondemand')
      const updated = replaceL1Block(event.systemPrompt, block)
      const changed = !!block && block !== lastInjectedBlock
      if (block) {
        lastInjectedBlock = block
        if (changed) activeTurnNotice = buildMemoryDeltaNotice(block)
      }
      if (updated !== event.systemPrompt) return { systemPrompt: updated }
      return
    }

    if (SESSION_KIND === 'main') {
      const block = readMemoryBlock(cwd, 'main')
      const updated = replaceBlock(event.systemPrompt, block)
      if (lastInjectedBlock === null) {
        lastInjectedBlock = extractBlock(event.systemPrompt)
      }
      const changed = block !== lastInjectedBlock
      lastInjectedBlock = block
      if (changed) {
        activeTurnNotice = buildMemoryDeltaNotice(block)
        announcedAfterRestore = true
      }
      if (updated !== event.systemPrompt) return { systemPrompt: updated }
      return
    }

    // side 会话：仅当本轮用户消息触及偏好/记忆/人格文件时按需注入（同样不落盘）
    const promptText = 'prompt' in event && typeof event.prompt === 'string' ? event.prompt : ''
    const block = shouldInjectSideMemoryOnDemand(promptText)
      ? readMemoryBlock(cwd, 'side_ondemand')
      : ''
    const updated = replaceBlock(event.systemPrompt, block)
    const changed = !!block && block !== lastInjectedBlock
    if (block) {
      lastInjectedBlock = block
      if (changed) activeTurnNotice = buildMemoryDeltaNotice(block)
    }
    if (updated !== event.systemPrompt) return { systemPrompt: updated }
  })
}
