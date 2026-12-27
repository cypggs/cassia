import type { MemoryFileName } from './events.js'

/**
 * 共享沙箱 home 记忆与人格文件规范（CAS-279 Stage 3，前向兼容 Stage 6 CAS-282）。
 *
 * 文件即记忆（不做黑盒向量库）：
 *   - `~/SOUL.md`     — Agent 的人格、语气、工作风格与协作原则
 *   - `~/IDENTITY.md` — Agent 的身份档案：名字、角色定位、能力边界自述
 *   - `~/USER.md`     — 用户档案、称呼、常用技术栈与偏好
 *   - `~/AGENTS.md`   — 协作约定：其他 Agent/会话如何使用本沙箱、共享规矩
 *   - `~/MEMORY.md`   — Agent 学到的长期持久事实（用户可随时查看、修改、删除）
 *
 * 首次初始化通过 `.cassia-memory-seeded` 标记文件保证：
 *   - 新共享 home 自动播种三份清晰模板（绝不覆盖已有文件）；
 *   - 用户主动删除某个文件后不会在下次连接时被悄悄复活，用户可随时点「恢复模板」重建。
 */

export const MEMORY_FILES: readonly MemoryFileName[] = ['SOUL.md', 'IDENTITY.md', 'USER.md', 'AGENTS.md', 'MEMORY.md'] as const
export const MEMORY_SEED_MARKER = '.cassia-memory-seeded'
/**
 * Stage 6 增量播种标记：v1 标记存在的存量 home 不会复活用户主动删除的文件，
 * 但需要补种 Stage 6 新增的两个文件（IDENTITY.md / AGENTS.md）——补种完成后写 v2 标记，
 * 之后用户删除它们同样不被复活。
 */
export const MEMORY_SEED_MARKER_V2 = '.cassia-memory-seeded-v2'
/** v2 增量播种只碰这两个 Stage 6 新增文件 */
export const MEMORY_SEED_V2_FILES: readonly MemoryFileName[] = ['IDENTITY.md', 'AGENTS.md'] as const
export const MAX_MEMORY_FILE_BYTES = 64 * 1024
export const MAX_MEMORY_INJECT_CHARS = 4_000

export const MEMORY_MARKER_START = '<!-- CASSIA_MEMORY_START -->'
export const MEMORY_MARKER_END = '<!-- CASSIA_MEMORY_END -->'

/**
 * 决定本次播种要碰哪些文件（三个播种点共用，保证行为一致）：
 * - legacy（PROMPT_PIPELINE=0 旧路径，行为与 Stage 3-5 完全一致）：无 v1 标记种原三文件；有 v1 标记什么都不做；
 * - pipeline（默认）：无 v1 种全部五文件；有 v1 无 v2（Stage 6 前存量）补种 IDENTITY/AGENTS 后写 v2；双标记齐全不做。
 * 用户主动删除的文件在任何模式下都不会被复活。
 */
export function memoryFilesToSeed(
  hasV1Marker: boolean,
  hasV2Marker: boolean,
  legacy = false,
): { files: readonly MemoryFileName[]; writeV1: boolean; writeV2: boolean } {
  if (legacy) {
    if (hasV1Marker) return { files: [], writeV1: false, writeV2: false }
    return { files: ['SOUL.md', 'USER.md', 'MEMORY.md'], writeV1: true, writeV2: false }
  }
  if (hasV1Marker && hasV2Marker) return { files: [], writeV1: false, writeV2: false }
  if (hasV1Marker) return { files: MEMORY_SEED_V2_FILES, writeV1: false, writeV2: true }
  return { files: MEMORY_FILES, writeV1: true, writeV2: true }
}

export function isMemoryFileName(name: string): name is MemoryFileName {
  return (MEMORY_FILES as readonly string[]).includes(name)
}

export const MEMORY_TEMPLATES: Record<MemoryFileName, string> = {
  'SOUL.md': `# Soul & Working Style

- Be direct, concise, and practical; prioritize verifiable results over filler.
- Explain what you are about to do before running tools, and surface risks clearly.
- Treat the user's shared computer with care; never write secrets or credentials into notes or logs.
`,
  'USER.md': `# User Profile & Preferences

- Preferred language: (match the user's message language by default)
- Preferred name / address:
- Common stack & workflow preferences:
- Communication style: concise, structured, action-oriented
`,
  'IDENTITY.md': `# Agent Identity

- Name: Cassia
- Role: the user's personal agent operating system — a long-term work partner, not a chat toy
- Home: the user's shared personal computer (all sessions share this home)
- Boundary: reliable, direct, verifiable; say "I don't know" instead of bluffing
`,
  'AGENTS.md': `# Agent Collaboration Notes

> Conventions for agents and sessions sharing this home. Users can edit freely.

- All sessions share this filesystem: read the latest version before editing files touched by other sessions.
- Put per-task scratch work in separate filenames or sub-directories; don't clobber other sessions' work.
- Long-term facts worth keeping go to MEMORY.md; never write secrets anywhere in this home.
`,
  'MEMORY.md': `# Long-Term Memory

> Persistent facts learned across sessions live here. You can view, edit, or delete any entry at any time.
> Never store passwords, API keys, or one-off temporary notes in this file.

`,
}

/**
 * 判断旁聊（side）当前用户消息是否需要按需注入 USER.md / MEMORY.md。
 * 规则保守明确：仅当消息提及记忆/偏好/称呼/人格文件或历史长期事实时按需加载，
 * 避免给普通隔离专题旁聊平白增加无关上下文。
 */
export function shouldInjectSideMemoryOnDemand(promptText: string): boolean {
  const text = promptText.trim()
  if (!text) return false
  return /(SOUL\.md|USER\.md|MEMORY\.md|长期记忆|我的记忆|记住的|之前记住|我让你记|我的偏好|用户偏好|我的习惯|怎么称呼我|叫我什么|参考记忆|根据记忆|\bmy preferences\b|\bmy profile\b|\blong[- ]term memory\b|\bremember about me\b|\bfrom memory\b|\bmemory\.md\b)/i.test(
    text,
  )
}
