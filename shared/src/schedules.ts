import { sha256Hex } from './approval.js'

/**
 * 定时任务（Cron）+ 条件型 Hook + 主动汇报协议与确定性调度计算（CAS-280 Stage 4）。
 *
 * 设计要点：
 *   1. 支持标准 5 段 Cron（如 `* * * * *`、`0 * * * *`、`*\/5 * * * *`、`0 9 * * 1-5`）、
 *      直观周期语法（`every 1m`、`every 1h`、`every 30s`、`@hourly`、`@daily`）
 *      一次性延时语法（`once 30s`、`once 1m`、`once 2h`，仅 `kind='cron'`，领取时原子暂停后执行 Agent），
 *      以及显式纯提醒语法（`remind 20s`、`remind 1m`、`remind 2h`，仅 `kind='cron'`，领取时原子暂停并把 `prompt` 原文直达主聊天，不启动沙箱/模型/工具）；
 *   2. 条件型 Hook 通过轻量脚本在共享沙箱中轮询，输出指纹（SHA-256）无变化时不唤醒 Agent，零 token；
 *   3. 汇报回 main session 前强制经过「今昔对比（Now-vs-Then）」检查：
 *      若理由已消失（脚本回归基线 / 验证条件失效 / Agent 判定 `[NO_REPORT]` / 主聊已处理），静默取消不打扰。
 */

export type ScheduledTaskKind = 'cron' | 'hook'
export type ScheduledTaskStatus = 'active' | 'paused'
export type ScheduledRunTrigger = 'cron' | 'hook_change' | 'manual'
export type ScheduledRunStatus =
  | 'running'
  | 'reported'
  | 'suppressed'
  | 'unchanged'
  | 'baseline'
  | 'failed'
export type NowThenVerdict = 'still_valid' | 'obsolete_suppressed' | 'skipped'

export const MIN_SCHEDULE_INTERVAL_SEC = 10
export const MAX_CHECK_SCRIPT_BYTES = 16 * 1024
export const MAX_SCHEDULE_PROMPT_BYTES = 16 * 1024

export interface ScheduledTaskRecord {
  id: string
  userId?: string
  title: string
  kind: ScheduledTaskKind
  scheduleExpr: string
  timezone: string
  prompt: string
  checkScript?: string
  verifyScript?: string
  status: ScheduledTaskStatus
  lastCheckHash?: string
  lastCheckOutput?: string
  lastCheckAt?: number
  checkCount: number
  wakeCount: number
  lastRunAt?: number
  nextRunAt?: number
  lastRunStatus?: ScheduledRunStatus
  lastRunSummary?: string
  createdAt: number
  updatedAt: number
}

export interface ScheduledTaskRunRecord {
  id: string
  taskId: string
  userId?: string
  triggerType: ScheduledRunTrigger
  status: ScheduledRunStatus
  agentAwakened: boolean
  checkOutputBefore?: string
  checkOutputAfter?: string
  nowThenVerdict?: NowThenVerdict
  nowThenReason?: string
  reportEventId?: string
  summary?: string
  error?: string
  startedAt: number
  finishedAt?: number
}

export interface ScheduleMutationResult {
  ok: boolean
  code?: 'not_found' | 'unauthorized' | 'disabled' | 'invalid' | 'error'
  error?: string
  task?: ScheduledTaskRecord
}

export interface ScheduleRunNowResult {
  ok: boolean
  code?: 'not_found' | 'unauthorized' | 'disabled' | 'already_running' | 'insufficient_credits' | 'error'
  error?: string
  run?: ScheduledTaskRunRecord
  task?: ScheduledTaskRecord
}

export type ParsedSchedule =
  | { type: 'interval'; intervalMs: number; normalized: string }
  | { type: 'once'; delayMs: number; normalized: string }
  | { type: 'remind'; delayMs: number; normalized: string }
  | { type: 'cron'; fields: [string, string, string, string, string]; normalized: string }

function validateCronField(field: string, min: number, max: number, allowSeven = false): boolean {
  const parts = field.split(',')
  if (!parts.length) return false
  for (const raw of parts) {
    const p = raw.trim()
    if (!p) return false
    if (p === '*') continue
    const stepMatch = p.match(/^(\*|\d+(?:-\d+)?)\/(\d+)$/)
    if (stepMatch) {
      const range = stepMatch[1]
      const step = Number(stepMatch[2])
      if (!Number.isInteger(step) || step <= 0 || step > max - min + 1) return false
      if (range !== '*') {
        const m = range.match(/^(\d+)(?:-(\d+))?$/)
        if (!m) return false
        const lo = Number(m[1])
        const hi = Number(m[2] ?? max)
        const effMax = allowSeven ? Math.max(max, 7) : max
        if (lo < min || hi > effMax || lo > hi) return false
      }
      continue
    }
    const rangeMatch = p.match(/^(\d+)-(\d+)$/)
    if (rangeMatch) {
      const lo = Number(rangeMatch[1])
      const hi = Number(rangeMatch[2])
      const effMax = allowSeven ? Math.max(max, 7) : max
      if (lo < min || hi > effMax || lo > hi) return false
      continue
    }
    if (/^\d+$/.test(p)) {
      const n = Number(p)
      const effMax = allowSeven ? Math.max(max, 7) : max
      if (n < min || n > effMax) return false
      continue
    }
    return false
  }
  return true
}

function matchCronField(field: string, value: number, min: number, max: number, isDow = false): boolean {
  for (const part of field.split(',')) {
    const p = part.trim()
    if (!p) continue
    if (p === '*') return true
    const stepMatch = p.match(/^(\*|\d+(?:-\d+)?)\/(\d+)$/)
    if (stepMatch) {
      const range = stepMatch[1]
      const step = Number(stepMatch[2])
      let lo = min
      let hi = max
      if (range !== '*') {
        const m = range.match(/^(\d+)(?:-(\d+))?$/)
        if (!m) continue
        lo = Number(m[1])
        hi = Number(m[2] ?? max)
      }
      const candidates = isDow && value === 0 ? [0, 7] : [value]
      if (candidates.some((v) => v >= lo && v <= hi && (v - lo) % step === 0)) return true
      continue
    }
    const rangeMatch = p.match(/^(\d+)-(\d+)$/)
    if (rangeMatch) {
      const lo = Number(rangeMatch[1])
      const hi = Number(rangeMatch[2])
      const candidates = isDow && value === 0 ? [0, 7] : [value]
      if (candidates.some((v) => v >= lo && v <= hi)) return true
      continue
    }
    if (/^\d+$/.test(p)) {
      const n = Number(p)
      if (n === value || (isDow && n === 7 && value === 0)) return true
    }
  }
  return false
}

function parsePositiveInterval(
  numRaw: string,
  unitRaw: string,
  allowDays: boolean,
): { unit: 's' | 'm' | 'h' | 'd'; ms: number; n: number } | null {
  const n = Number(numRaw)
  if (!Number.isInteger(n) || n <= 0) return null
  if (unitRaw.startsWith('s')) {
    if (n < MIN_SCHEDULE_INTERVAL_SEC || n > 86_400) return null
    return { unit: 's', ms: n * 1_000, n }
  }
  if (unitRaw.startsWith('m')) {
    if (n > 1440) return null
    return { unit: 'm', ms: n * 60_000, n }
  }
  if (unitRaw.startsWith('h')) {
    if (n > 168) return null
    return { unit: 'h', ms: n * 3_600_000, n }
  }
  if (allowDays && unitRaw.startsWith('d')) {
    if (n > 31) return null
    return { unit: 'd', ms: n * 86_400_000, n }
  }
  return null
}

/** 校验并规范化调度表达式（5 段 cron、`every Ns/Nm/Nh/Nd`、`once Ns/Nm/Nh`、`remind Ns/Nm/Nh` 或 `@hourly/@daily/@every_minute`） */
export function parseScheduleExpr(raw: string): ParsedSchedule | null {
  const trimmed = String(raw ?? '').trim().replace(/\s+/g, ' ')
  if (!trimmed || trimmed.length > 256) return null
  const lower = trimmed.toLowerCase()

  if (lower === '@every_minute') {
    return { type: 'cron', fields: ['*', '*', '*', '*', '*'], normalized: '* * * * *' }
  }
  if (lower === '@hourly') {
    return { type: 'cron', fields: ['0', '*', '*', '*', '*'], normalized: '0 * * * *' }
  }
  if (lower === '@daily') {
    return { type: 'cron', fields: ['0', '0', '*', '*', '*'], normalized: '0 0 * * *' }
  }

  const every = lower.match(/^every\s+(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/)
  if (every) {
    const dur = parsePositiveInterval(every[1], every[2], true)
    if (!dur) return null
    return { type: 'interval', intervalMs: dur.ms, normalized: `every ${dur.n}${dur.unit}` }
  }

  const single = lower.match(/^(once|remind)\s+(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)$/)
  if (single) {
    const dur = parsePositiveInterval(single[2], single[3], false)
    if (!dur) return null
    const type = single[1] === 'remind' ? 'remind' : 'once'
    return { type, delayMs: dur.ms, normalized: `${type} ${dur.n}${dur.unit}` }
  }

  const fields = trimmed.split(' ')
  if (fields.length !== 5) return null
  const [minF, hourF, domF, monF, dowF] = fields as [string, string, string, string, string]
  if (
    !validateCronField(minF, 0, 59) ||
    !validateCronField(hourF, 0, 23) ||
    !validateCronField(domF, 1, 31) ||
    !validateCronField(monF, 1, 12) ||
    !validateCronField(dowF, 0, 6, true)
  ) {
    return null
  }
  return { type: 'cron', fields: [minF, hourF, domF, monF, dowF], normalized: fields.join(' ') }
}

/** 验证 IANA 时区是否有效（非法则回退 UTC） */
export function normalizeTimezone(raw?: string): string {
  const tz = raw?.trim() || 'UTC'
  if (tz.toUpperCase() === 'UTC') return 'UTC'
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(0)
    return tz
  } catch {
    return 'UTC'
  }
}

interface DateParts {
  minute: number
  hour: number
  day: number
  month: number
  dow: number
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
}

function getDateParts(ms: number, tz: string, fmt?: Intl.DateTimeFormat): DateParts {
  const d = new Date(ms)
  if (tz === 'UTC' || !fmt) {
    return {
      minute: d.getUTCMinutes(),
      hour: d.getUTCHours(),
      day: d.getUTCDate(),
      month: d.getUTCMonth() + 1,
      dow: d.getUTCDay(),
    }
  }
  const parts = fmt.formatToParts(d)
  let minute = 0, hour = 0, day = 1, month = 1, dow = 0
  for (const p of parts) {
    if (p.type === 'minute') minute = Number(p.value)
    else if (p.type === 'hour') hour = Number(p.value) % 24
    else if (p.type === 'day') day = Number(p.value)
    else if (p.type === 'month') month = Number(p.value)
    else if (p.type === 'weekday') dow = WEEKDAY_MAP[p.value] ?? 0
  }
  return { minute, hour, day, month, dow }
}

/** 判断调度表达式是否为一次性任务（`once` 单次执行 Agent 或 `remind` 单次纯提醒，领取时均原子暂停并清空 nextRunAt） */
export function isOnceScheduleExpr(expr: string): boolean {
  const type = parseScheduleExpr(expr)?.type
  return type === 'once' || type === 'remind'
}

/** 判断调度表达式是否为显式纯提醒（`remind Ns/Nm/Nh`，原样直发 prompt，绝不按内容猜测） */
export function isRemindScheduleExpr(expr: string): boolean {
  return parseScheduleExpr(expr)?.type === 'remind'
}

/** 计算 `fromMs` 之后的下一次触发时间戳（ms epoch），无效表达式返回 null */
export function computeNextRunAt(expr: string, fromMs = Date.now(), timezone = 'UTC'): number | null {
  const parsed = parseScheduleExpr(expr)
  if (!parsed) return null
  if (parsed.type === 'interval') {
    return fromMs + parsed.intervalMs
  }
  if (parsed.type === 'once' || parsed.type === 'remind') {
    return fromMs + parsed.delayMs
  }
  const tz = normalizeTimezone(timezone)
  const fmt =
    tz === 'UTC'
      ? undefined
      : new Intl.DateTimeFormat('en-US', {
          timeZone: tz,
          hour12: false,
          hourCycle: 'h23',
          year: 'numeric',
          month: 'numeric',
          day: 'numeric',
          hour: 'numeric',
          minute: 'numeric',
          weekday: 'short',
        })
  const [minF, hourF, domF, monF, dowF] = parsed.fields
  // Compile each field once. Skip to the next local hour when a date or
  // hour cannot match, avoiding hundreds of thousands of Intl calls.
  const matches = (field: string, min: number, max: number, dow = false) =>
    Array.from({ length: max + 1 }, (_, n) => matchCronField(field, n, min, max, dow))
  const minutes = matches(minF, 0, 59)
  const hours = matches(hourF, 0, 23)
  const days = matches(domF, 1, 31)
  const months = matches(monF, 1, 12)
  const weekdays = matches(dowF, 0, 6, true)
  let probe = Math.floor(fromMs / 60_000) * 60_000 + 60_000
  const limit = fromMs + 366 * 24 * 3_600_000
  while (probe <= limit) {
    const p = getDateParts(probe, tz, fmt)
    const dayMatches = domF.startsWith('*') || dowF.startsWith('*')
      ? days[p.day] && weekdays[p.dow]
      : days[p.day] || weekdays[p.dow]
    if (!months[p.month] || !dayMatches || !hours[p.hour]) {
      probe += (60 - p.minute) * 60_000
      continue
    }
    if (minutes[p.minute]) return probe
    probe += 60_000
  }
  return null
}

/** 归一化条件型 Hook 轻量脚本输出并计算确定性 SHA-256 指纹 */
export function normalizeCheckOutput(
  stdout: string,
  stderr: string,
  exitCode: number,
): { normalized: string; hash: string } {
  const cleanOut = String(stdout ?? '').replace(/\r\n/g, '\n').trim()
  const cleanErr = String(stderr ?? '').replace(/\r\n/g, '\n').trim()
  const body = cleanOut || (exitCode !== 0 && cleanErr ? `[stderr] ${cleanErr}` : '')
  const clipped = body.length > 4_000 ? body.slice(0, 4_000) : body
  const fingerprint = `exit=${exitCode}\n${clipped}`
  return {
    normalized: clipped,
    hash: sha256Hex(fingerprint),
  }
}

/** 检测 Agent 主动放弃汇报的确定性标记（`[NO_REPORT]` / `NO_REPORT:`） */
export function detectNoReportMarker(text: string): { suppress: boolean; reason?: string } {
  const trimmed = String(text ?? '').trim()
  if (!trimmed) return { suppress: true, reason: 'Agent 未生成有效汇报内容' }
  const m = trimmed.match(/^(?:\[NO_REPORT\]|NO_REPORT\s*[:：]?)\s*([\s\S]*)$/i)
  if (!m) return { suppress: false }
  const reason = m[1]?.trim().slice(0, 220) || '今昔对比检查判定无需打扰用户'
  return { suppress: true, reason }
}
