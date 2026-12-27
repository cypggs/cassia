import type { LogLine } from '@cassia/shared'

export type { LogLine }

/**
 * 会话级日志环形缓冲（CAS-281 Stage 5 日志回传）。
 *
 * pi 的 stderr、runtime 自身的生命周期事件（spawn/exit/自愈/attach）都收进
 * 这个缓冲，控制面按批次拉走/被推送，UI 排障不用进沙箱手动看。
 *
 * 设计约束：
 * - 内存环形缓冲，默认每会话 500 行（LOG_BUFFER_LINES 可调）——日志是排障
 *   的「最近窗口」，不是审计事实来源（审计走 approval_audits / usage_records）。
 * - 行最长 2000 字符，剥 ANSI 转义，防一次刷屏爆内存。
 * - 纯数据类，不感知 WS —— 发送节奏由调用方决定。
 */

const DEFAULT_MAX_LINES = 500
const MAX_LINE_LEN = 2000

const ANSI_RE = new RegExp('\\x1b\\[[0-9;?]*[a-zA-Z]|\\r', 'g')

export class SessionLogBuffer {
  private lines: LogLine[] = []
  private pending: LogLine[] = []
  private readonly max: number

  constructor(maxLines = DEFAULT_MAX_LINES) {
    this.max = Math.max(50, maxLines)
  }

  push(src: LogLine['src'], raw: string): void {
    const clean = raw.replace(ANSI_RE, '').trimEnd()
    if (!clean) return
    for (const part of clean.split('\n')) {
      if (!part.trim()) continue
      const line: LogLine = { ts: Date.now(), src, line: part.slice(0, MAX_LINE_LEN) }
      this.lines.push(line)
      this.pending.push(line)
      if (this.lines.length > this.max) this.lines.splice(0, this.lines.length - this.max)
    }
  }

  /** 全部缓冲（logs_get 快照应答用） */
  snapshot(): LogLine[] {
    return [...this.lines]
  }

  /** 待推送批次；count 缺省全取。取出即清空。 */
  drain(count?: number): LogLine[] {
    if (count === undefined) {
      if (!this.pending.length) return []
      const out = this.pending
      this.pending = []
      return out
    }
    const out = this.pending.splice(0, count)
    // 防长期无人拉取时 pending 无限涨：最多留 2 倍缓冲
    if (this.pending.length > this.max * 2) {
      this.pending.splice(0, this.pending.length - this.max * 2)
    }
    return out
  }

  get pendingCount(): number {
    return this.pending.length
  }
}
