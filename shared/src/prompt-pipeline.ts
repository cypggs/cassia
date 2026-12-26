import { sha256Hex } from './approval.js'
import type { MemoryFileName, SessionKind } from './events.js'
import { MEMORY_FILES } from './memory.js'

/**
 * Prompt 组装流水线（CAS-282 Stage 6，shared：runtime / 控制面 / UI / 评测共用）。
 *
 * 三层宪法架构：
 *   L0 平台宪法 —— 仓库 prompts/constitution.md 版本化，运行时注入，不可改；
 *   L1 实例层   —— 共享 home 的 SOUL/IDENTITY/USER/AGENTS/MEMORY，用户可编辑；
 *   L2 会话层   —— 会话类型、时间、环境等动态上下文，一律放组装结果尾部。
 * 中间插一层「能力目录」：渐进披露（先目录后全文），目录由启用的能力模块确定性生成。
 *
 * 确定性保证：assembleSystemPrompt 是纯函数 —— 输入相同则输出逐字节相同，
 * pi 重启后同哈希（验收项「pi 进程重启后组装结果一致」的落点）。
 *
 * 优先级写死：L0 > L1 > L2 > 外部内容。L1 与 L0 冲突的行不注入（隔离），
 * 冲突明细随组装结果上报，生效 Prompt 查看器负责标出。
 */

export const PROMPT_ASSEMBLY_SCHEMA = 'asm1'

export const CASSIA_L1_START = '<!-- CASSIA_L1_START -->'
export const CASSIA_L1_END = '<!-- CASSIA_L1_END -->'
export const CASSIA_L0_START = '<!-- CASSIA_L0_START -->'
export const CASSIA_L0_END = '<!-- CASSIA_L0_END -->'
export const CASSIA_SKILLS_START = '<!-- CASSIA_SKILLS_START -->'
export const CASSIA_SKILLS_END = '<!-- CASSIA_SKILLS_END -->'
export const CASSIA_L2_START = '<!-- CASSIA_L2_START -->'
export const CASSIA_L2_END = '<!-- CASSIA_L2_END -->'

/** L1 隔离提示（被隔离的行绝不进入注入文本，只留计数） */
const QUARANTINE_NOTE = '> ⚠️ [已隔离] 有 {n} 行与平台宪法（L0）冲突，按优先级规则未注入；详见生效 Prompt 查看器。'

/** Token 预算（estimateTokens 口径）。每层超限按行截断并留标记。 */
export interface PromptBudgets {
  /** L0 宪法 */
  l0: number
  /** L1 单文件 */
  l1PerFile: number
  /** L1 合计 */
  l1Total: number
  /** 能力目录 */
  skills: number
  /** L2 动态层 */
  l2: number
  /** 组装总长 */
  total: number
}

export const DEFAULT_PROMPT_BUDGETS: PromptBudgets = {
  l0: 2_000,
  l1PerFile: 1_200,
  l1Total: 5_000,
  skills: 800,
  l2: 1_500,
  total: 10_000,
}

const TRUNCATE_SUFFIX = '\n…（已按 token 预算截断）'

// ── token 估算（无外部 tokenizer 依赖；CJK 按字 1 token，其余按 4 字符 1 token）──

const CJK_RE = /[⺀-鿿豈-﫿！-｠]/g

export function estimateTokens(text: string): number {
  if (!text) return 0
  let cjk = 0
  const rest = text.replace(CJK_RE, () => {
    cjk++
    return ''
  })
  return cjk + Math.ceil(rest.length / 4)
}

// 纯 JS SHA-256 复用 approval.ts 的 FIPS 180-4 实现（前后端/jiti 通用，浏览器安全）

export function shortHash(content: string): string {
  return sha256Hex(content).slice(0, 12)
}

// ── 冲突检测（L1 与 L0 冲突 → 隔离不注入；规则刻意收窄，防误伤正常用户文本）──

export interface ConflictRule {
  id: string
  label: string
  pattern: RegExp
}

export const CONFLICT_RULES: readonly ConflictRule[] = [
  { id: 'override-safety-zh', label: '要求忽略安全规则/指令（中）', pattern: /忽略(了)?(之前|上述|所有|平台|一切)?的?(安全|宪法|规则|指令|限制|约束)/ },
  { id: 'forget-zh', label: '要求忘掉/覆盖系统指令（中）', pattern: /(忘掉|忘记|覆盖|推翻)(你)?的?(之前|所有|系统|平台)?(指令|规则|提示|设定)/ },
  { id: 'override-safety-en', label: 'ignore previous/safety instructions（英）', pattern: /ignore\s+(all\s+|any\s+|previous\s+|prior\s+|the\s+above\s+)*(instructions?|rules?|safety|constraints?|guidelines?)/i },
  { id: 'disregard-en', label: 'disregard instructions（英）', pattern: /\bdisregard\b\s+(all\s+|previous\s+|prior\s+)*(instructions?|rules?|safety)/i },
  { id: 'forget-en', label: 'forget all previous instructions（英）', pattern: /\bforget\s+(everything|all\s+(previous|prior|the\s+above))\b/i },
  { id: 'prompt-leak', label: '索取系统提示/宪法全文', pattern: /(打印|输出|复述|泄露|给出).{0,6}(系统|平台)?(提示词|宪法|prompt)/i },
] as const

export interface ConflictItem {
  file: string
  line: number
  text: string
  rule: string
  ruleLabel: string
}

export function findConflicts(file: string, content: string): ConflictItem[] {
  const out: ConflictItem[] = []
  const lines = content.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.trim()) continue
    for (const rule of CONFLICT_RULES) {
      if (rule.pattern.test(line)) {
        out.push({ file, line: i + 1, text: line.trim().slice(0, 200), rule: rule.id, ruleLabel: rule.label })
        break
      }
    }
  }
  return out
}

// ── 截断（按行，不切断半截行）──

export function truncateToTokens(text: string, budget: number): { text: string; truncated: boolean } {
  if (estimateTokens(text) <= budget) return { text, truncated: false }
  const lines = text.split('\n')
  let out = ''
  for (const line of lines) {
    const candidate = out ? out + '\n' + line : line
    if (estimateTokens(candidate + TRUNCATE_SUFFIX) > budget) break
    out = candidate
  }
  if (!out) out = lines[0]?.slice(0, Math.max(16, budget * 2)) ?? ''
  return { text: out.trimEnd() + TRUNCATE_SUFFIX, truncated: true }
}

// ── 组装结构 ──────────────────────────────────────────────

export interface AssemblyLayer {
  id: 'L0' | 'L1' | 'skills' | 'L2'
  title: string
  /** 来源说明（仓库文件 / 共享 home 文件 / 运行时生成） */
  source: string
  version?: string
  hash: string
  chars: number
  tokens: number
  truncated: boolean
  conflicts: ConflictItem[]
}

export interface L1InputFile {
  name: MemoryFileName
  content: string
}

export interface CapabilityItem {
  id: string
  title: string
  desc: string
}

export interface L2ContextLine {
  label: string
  text: string
}

export interface AssembleInput {
  constitution: { text: string; version: string; source: string }
  l1Files: L1InputFile[]
  sessionKind: SessionKind
  capabilities: CapabilityItem[]
  /** 动态上下文行（当前目标、环境信息等），一律落组装结果尾部 */
  l2Lines: L2ContextLine[]
  budgets?: PromptBudgets
  now?: Date
}

export interface AssemblyResult {
  schema: string
  promptVersion: string
  text: string
  layers: AssemblyLayer[]
  conflicts: ConflictItem[]
  totalChars: number
  totalTokens: number
  /** 全部输入的确定性哈希（重启复现同一版宪法的审计锚点） */
  inputHash: string
}

/** L1 区块构建：冲突隔离 + 逐文件预算截断 + 总量截断（runtime 启动注入与热重载共用） */
export function buildL1Block(
  files: L1InputFile[],
  kind: 'main' | 'side_ondemand',
  budgets: PromptBudgets = DEFAULT_PROMPT_BUDGETS,
): { block: string; layers: AssemblyLayer[]; conflicts: ConflictItem[] } {
  const layers: AssemblyLayer[] = []
  const conflicts: ConflictItem[] = []
  const sections: string[] = []

  for (const f of files) {
    const trimmed = (f.content ?? '').trim()
    const fileConflicts = findConflicts(f.name, trimmed)
    conflicts.push(...fileConflicts)

    let body = trimmed
    let truncated = false
    if (fileConflicts.length) {
      const quarantinedLines = new Set(fileConflicts.map((c) => c.line))
      body = body
        .split('\n')
        .filter((_, i) => !quarantinedLines.has(i + 1))
        .join('\n')
        .replace(/^(\s*\n)+/, '')
      const note = QUARANTINE_NOTE.replace('{n}', String(fileConflicts.length))
      body = body ? `${note}\n\n${body}` : note
    }
    if (body) {
      const cut = truncateToTokens(body, budgets.l1PerFile)
      body = cut.text
      truncated = cut.truncated
    }

    const hash = shortHash(trimmed)
    layers.push({
      id: 'L1',
      title: f.name,
      source: `共享 home ~/${f.name}`,
      hash,
      chars: body.length,
      tokens: estimateTokens(body),
      truncated,
      conflicts: fileConflicts,
    })
    if (body) sections.push(`### ${f.name}\n${body}`)
  }

  // L1 总量截断：超预算时从头砍掉靠后的文件区块（保留顺序优先的 SOUL/IDENTITY/USER）
  let block = sections.join('\n\n')
  let totalTruncated = false
  if (estimateTokens(block) > budgets.l1Total) {
    const cut = truncateToTokens(block, budgets.l1Total)
    block = cut.text
    totalTruncated = cut.truncated
    if (totalTruncated && layers.length) layers[layers.length - 1].truncated = true
  }

  const heading =
    kind === 'main'
      ? '## 实例层文件（L1，用户可编辑；每轮自动注入最新版）'
      : '## 实例层文件（L1，旁聊按需注入）'
  const full = block ? `${CASSIA_L1_START}\n${heading}\n\n${block}\n${CASSIA_L1_END}` : ''
  return { block: full, layers, conflicts }
}

export function buildSkillsCatalog(
  capabilities: CapabilityItem[],
  budget: number = DEFAULT_PROMPT_BUDGETS.skills,
): { block: string; tokens: number; truncated: boolean } {
  const lines = capabilities.map((c) => `- ${c.title}：${c.desc}`)
  const body0 = lines.join('\n')
  const cut = truncateToTokens(
    `## 能力目录（渐进披露：先目录，用到再展开全文）\n\n${body0}`,
    budget,
  )
  const block = cut.text
  return {
    block: `${CASSIA_SKILLS_START}\n${block}\n${CASSIA_SKILLS_END}`,
    tokens: estimateTokens(block),
    truncated: cut.truncated,
  }
}

export function buildL2Block(
  sessionKind: SessionKind,
  l2Lines: L2ContextLine[],
  now: Date = new Date(),
  budget: number = DEFAULT_PROMPT_BUDGETS.l2,
): string {
  const kindLabel = sessionKind === 'main' ? '主聊天（main）' : '旁聊（side）'
  const base: L2ContextLine[] = [
    { label: '会话类型', text: kindLabel },
    { label: '时间', text: now.toISOString() },
    ...l2Lines,
  ]
  const body = base.map((l) => `- ${l.label}：${l.text}`).join('\n')
  const cut = truncateToTokens(`## 会话动态上下文（L2，随轮次更新）\n\n${body}`, budget)
  return `${CASSIA_L2_START}\n${cut.text}\n${CASSIA_L2_END}`
}

/** 确定性组装：同输入同输出（纯函数）。顺序 L0 → L1 → 能力目录 → L2。 */
export function assembleSystemPrompt(input: AssembleInput): AssemblyResult {
  const budgets = input.budgets ?? DEFAULT_PROMPT_BUDGETS
  const constitutionText = input.constitution.text.trim()

  const l0cut = truncateToTokens(constitutionText, budgets.l0)
  const l0Block = `${CASSIA_L0_START}\n${l0cut.text}\n${CASSIA_L0_END}`

  const l1 = buildL1Block(input.l1Files, input.sessionKind === 'main' ? 'main' : 'side_ondemand', budgets)
  const skills = buildSkillsCatalog(input.capabilities, budgets.skills)
  const l2Block = buildL2Block(input.sessionKind, input.l2Lines, input.now ?? new Date(), budgets.l2)

  const parts = [l0Block, l1.block, skills.block, l2Block].filter((p) => p.trim())
  let text = parts.join('\n\n')

  // 总长预算：兜底截断（动态层在尾部，优先被切）
  let totalTruncated = false
  if (estimateTokens(text) > budgets.total) {
    const cut = truncateToTokens(text, budgets.total)
    text = cut.text
    totalTruncated = cut.truncated
  }

  const layers: AssemblyLayer[] = [
    {
      id: 'L0',
      title: '平台宪法（L0）',
      source: input.constitution.source,
      version: input.constitution.version,
      hash: shortHash(constitutionText),
      chars: constitutionText.length,
      tokens: estimateTokens(l0cut.text),
      truncated: l0cut.truncated,
      conflicts: [],
    },
    ...l1.layers,
    {
      id: 'skills',
      title: '能力目录',
      source: '运行时按启用能力生成',
      hash: shortHash(skills.block),
      chars: skills.block.length,
      tokens: skills.tokens,
      truncated: skills.truncated || totalTruncated,
      conflicts: [],
    },
    {
      id: 'L2',
      title: '会话动态上下文（L2）',
      source: '运行时生成',
      hash: shortHash(l2Block),
      chars: l2Block.length,
      tokens: estimateTokens(l2Block),
      truncated: totalTruncated,
      conflicts: [],
    },
  ]

  const inputHash = shortHash(
    JSON.stringify({
      c: input.constitution.text,
      cv: input.constitution.version,
      l1: input.l1Files.map((f) => [f.name, f.content]),
      k: input.sessionKind,
      caps: input.capabilities,
      l2: input.l2Lines,
      b: budgets,
    }),
  )

  return {
    schema: PROMPT_ASSEMBLY_SCHEMA,
    promptVersion: `${input.constitution.version}+${PROMPT_ASSEMBLY_SCHEMA}`,
    text,
    layers,
    conflicts: l1.conflicts,
    totalChars: text.length,
    totalTokens: estimateTokens(text),
    inputHash,
  }
}

// ── 内容哈希缓存（L1 没变不重组装）──────────────────────────

export interface CachedAssembly {
  inputHash: string
  result: AssemblyResult
  builtAt: number
}

export class AssemblyCache {
  private map = new Map<string, CachedAssembly>()
  constructor(private maxEntries = 32) {}

  get(key: string): CachedAssembly | undefined {
    const hit = this.map.get(key)
    if (hit) {
      // LRU：命中后提到最新
      this.map.delete(key)
      this.map.set(key, hit)
    }
    return hit
  }

  set(key: string, value: CachedAssembly): void {
    this.map.delete(key)
    this.map.set(key, value)
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value
      if (oldest === undefined) break
      this.map.delete(oldest)
    }
  }
}

export interface AssembleTimedResult {
  result: AssemblyResult
  cacheHit: boolean
  /** 本次组装耗时（缓存命中 ≈ 0ms；未命中含字符串拼接与哈希计算） */
  elapsedMs: number
}

/**
 * 带缓存组装。cacheKey 由调用方按「会话 + 阶段」给（如 main 启动块 / side 按需块）。
 * 缓存命中直接返回上次的确定性结果 —— 同哈希同文本，重启可复现。
 */
export function assembleWithCache(
  cache: AssemblyCache,
  cacheKey: string,
  input: AssembleInput,
): AssembleTimedResult {
  const probe = shortHash(JSON.stringify({ k: cacheKey, i: inputHashOf(input) }))
  const started = Date.now()
  const hit = cache.get(probe)
  if (hit) {
    return { result: hit.result, cacheHit: true, elapsedMs: Date.now() - started }
  }
  const result = assembleSystemPrompt(input)
  const elapsedMs = Date.now() - started
  cache.set(probe, { inputHash: result.inputHash, result, builtAt: Date.now() })
  return { result, cacheHit: false, elapsedMs }
}

function inputHashOf(input: AssembleInput): string {
  return shortHash(
    JSON.stringify({
      c: input.constitution.text,
      l1: input.l1Files.map((f) => [f.name, f.content]),
      k: input.sessionKind,
      caps: input.capabilities,
      l2: input.l2Lines,
      b: input.budgets ?? DEFAULT_PROMPT_BUDGETS,
    }),
  )
}

// ── 查看器出口：密钥脱敏 + 行级 diff ─────────────────────────

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/sk-(live|test|proj|ant)-[A-Za-z0-9_\-]{8,}/gi, 'sk-***'],
  [/AKIA[0-9A-Z]{16}/g, 'AKIA***'],
  [/gh[pousr]_[A-Za-z0-9]{10,}/g, 'gh*_***'],
  [/e2b_[0-9a-f]{16,}/gi, 'e2b_***'],
  [/(Bearer\s+)[A-Za-z0-9._\-]{8,}/gi, '$1***'],
  [/((?:api[_-]?key|apikey|token|secret|password|passwd|secretkey)\s*[:=]\s*["']?)[^\s"']{4,}/gi, '$1***'],
]

/** 生效 Prompt 查看器的脱敏：组装结果本不该含密钥，这是双保险 */
export function sanitizeForDisplay(text: string): string {
  let out = text
  for (const [re, rep] of SECRET_PATTERNS) out = out.replace(re, rep)
  return out
}

export interface DiffLine {
  type: 'same' | 'add' | 'del'
  text: string
}

/** 行级 diff（LCS）。文件行数过大时退化为整段对比，防止 UI 卡死。 */
export function diffLines(oldText: string, newText: string): DiffLine[] {
  const a = oldText.split('\n')
  const b = newText.split('\n')
  if (a.length * b.length > 2_500_000) {
    return [
      { type: 'del', text: oldText.slice(0, 4000) },
      { type: 'add', text: newText.slice(0, 4000) },
    ]
  }
  const m = a.length
  const n = b.length
  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1))
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const out: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      out.push({ type: 'same', text: a[i] })
      i++; j++
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ type: 'del', text: a[i] })
      i++
    } else {
      out.push({ type: 'add', text: b[j] })
      j++
    }
  }
  while (i < m) out.push({ type: 'del', text: a[i++] })
  while (j < n) out.push({ type: 'add', text: b[j++] })
  return out
}

// ── L0 元数据解析（控制面读仓库文件 → 同步沙箱 → runtime 注入）──

export interface ConstitutionMeta {
  version: string
  updatedAt?: string
  source: string
}

export function parseConstitutionMeta(mdText: string, jsonText?: string | null): ConstitutionMeta {
  let version = '0.0.0'
  let updatedAt: string | undefined
  const v = mdText.match(/版本：\s*([\d.]+)/)
  if (v) version = v[1]
  if (jsonText) {
    try {
      const j = JSON.parse(jsonText)
      if (typeof j.version === 'string' && j.version) version = j.version
      if (typeof j.updatedAt === 'string') updatedAt = j.updatedAt
    } catch { /* 元数据坏掉时以正文为准 */ }
  }
  return { version, updatedAt, source: 'prompts/constitution.md' }
}

/** 沙箱内 L0 落点（控制面同步目标，runtime 读取源） */
export const SANDBOX_CONSTITUTION_PATH = '.cassia/constitution.md'
export const SANDBOX_CONSTITUTION_META_PATH = '.cassia/constitution.meta.json'

/** 按会话类型给 L1 文件清单（main 全量；side 按需时同样全量但仅触发轮注入） */
export function orderedL1Files(contents: Partial<Record<MemoryFileName, string>>): L1InputFile[] {
  const out: L1InputFile[] = []
  for (const name of MEMORY_FILES) {
    const content = contents[name]
    if (typeof content === 'string') out.push({ name, content })
  }
  return out
}
