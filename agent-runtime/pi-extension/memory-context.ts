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
  MAX_MEMORY_INJECT_CHARS,
  MEMORY_FILES,
  MEMORY_MARKER_END,
  MEMORY_MARKER_START,
  MEMORY_SEED_MARKER,
  MEMORY_TEMPLATES,
  shouldInjectSideMemoryOnDemand,
} from '@cassia/shared'

const ENABLED = process.env.CASSIA_MEMORY_FILES !== '0'
const SESSION_KIND = process.env.CASSIA_SESSION_KIND ?? ''
const SHARED_SANDBOX = process.env.CASSIA_SHARED_SANDBOX === '1'
const MEMORY_UPDATE_CUSTOM_TYPE = 'cassia-memory-update'

function seedIfNeeded(cwd: string): void {
  if (!SHARED_SANDBOX || !cwd) return
  try {
    mkdirSync(cwd, { recursive: true })
    const realBase = realpathSync(resolve(cwd))
    const marker = join(realBase, MEMORY_SEED_MARKER)
    if (existsSync(marker)) return
    for (const name of MEMORY_FILES) {
      const target = join(realBase, name)
      if (existsSync(target)) continue
      try {
        writeFileSync(target, MEMORY_TEMPLATES[name], { encoding: 'utf8', mode: 0o644, flag: 'wx' })
      } catch { /* ignore */ }
    }
    try {
      writeFileSync(marker, `seeded_at=${new Date().toISOString()}\n`, { encoding: 'utf8', mode: 0o644, flag: 'wx' })
    } catch { /* ignore */ }
  } catch { /* ignore */ }
}

function readMemoryBlock(cwd: string, mode: 'main' | 'side_ondemand'): string {
  if (!cwd || !existsSync(cwd)) return ''
  let realBase: string
  try {
    realBase = realpathSync(resolve(cwd))
  } catch {
    return ''
  }
  const sections: string[] = []
  for (const name of MEMORY_FILES) {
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
  if (!ENABLED) return
  if (SESSION_KIND !== 'main' && SESSION_KIND !== 'side') return

  let lastInjectedBlock: string | null = null

  pi.on('before_agent_start', (event) => {
    const cwd = process.cwd()
    seedIfNeeded(cwd)

    if (SESSION_KIND === 'main') {
      const block = readMemoryBlock(cwd, 'main')
      const updated = replaceBlock(event.systemPrompt, block)
      if (lastInjectedBlock === null) {
        lastInjectedBlock = extractBlock(event.systemPrompt)
      }
      const changed = block !== lastInjectedBlock
      lastInjectedBlock = block

      if (changed) {
        return {
          ...(updated !== event.systemPrompt ? { systemPrompt: updated } : {}),
          message: {
            customType: MEMORY_UPDATE_CUSTOM_TYPE,
            content: buildMemoryDeltaNotice(block),
            display: false,
          },
        }
      }
      if (updated !== event.systemPrompt) return { systemPrompt: updated }
      return
    }

    // side 会话：仅当本轮用户消息触及偏好/记忆/人格文件时按需注入
    const promptText = 'prompt' in event && typeof event.prompt === 'string' ? event.prompt : ''
    const block = shouldInjectSideMemoryOnDemand(promptText)
      ? readMemoryBlock(cwd, 'side_ondemand')
      : ''
    const updated = replaceBlock(event.systemPrompt, block)
    const changed = !!block && block !== lastInjectedBlock
    if (block) lastInjectedBlock = block

    if (changed) {
      return {
        ...(updated !== event.systemPrompt ? { systemPrompt: updated } : {}),
        message: {
          customType: MEMORY_UPDATE_CUSTOM_TYPE,
          content: buildMemoryDeltaNotice(block),
          display: false,
        },
      }
    }
    if (updated !== event.systemPrompt) return { systemPrompt: updated }
  })

  // 裁剪旧的记忆热更新通知：同一会话多次更新 A→B 时，仅保留最新一条，避免旧值残留在上下文中干扰模型
  pi.on('context', (event) => {
    let lastUpdateIdx = -1
    let updateCount = 0
    for (let i = 0; i < event.messages.length; i++) {
      const m = event.messages[i] as { role?: string; customType?: string }
      if (m.role === 'custom' && m.customType === MEMORY_UPDATE_CUSTOM_TYPE) {
        lastUpdateIdx = i
        updateCount++
      }
    }
    if (updateCount <= 1) return
    return {
      messages: event.messages.filter((m, idx) => {
        const msg = m as { role?: string; customType?: string }
        return !(msg.role === 'custom' && msg.customType === MEMORY_UPDATE_CUSTOM_TYPE && idx !== lastUpdateIdx)
      }),
    }
  })
}
