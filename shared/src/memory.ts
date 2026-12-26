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
export const MAX_MEMORY_FILE_BYTES = 64 * 1024
export const MAX_MEMORY_INJECT_CHARS = 4_000

export const MEMORY_MARKER_START = '<!-- CASSIA_MEMORY_START -->'
export const MEMORY_MARKER_END = '<!-- CASSIA_MEMORY_END -->'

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
