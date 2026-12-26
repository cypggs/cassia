import { relative, resolve } from 'node:path'

/**
 * 共享沙箱的同文件并发写检测器（agent-runtime 进程内协调层）。
 *
 * 与 pi-extension/file-guard.ts（跨进程原子锁 + 盲覆盖拦截）互补：
 *   - 扩展层在 pi 工具执行前挡住并发写撕裂与盲覆盖；
 *   - 本层在 runtime 汇总全部会话的事件，检测到跨会话同文件写冲突时，
 *     立刻向受影响会话广播用户可见提示（用户能直观看到冲突原因）。
 */

export interface FileConflictNotice {
  kind: 'concurrent_write' | 'recent_other_session_write'
  path: string
  displayPath: string
  otherSessions: string[]
  message: string
}

const DEFAULT_WINDOW_MS = 60_000

export class FileConflictTracker {
  /** canonicalPath -> 当前正在写入/编辑的 sessionId 集合 */
  private activeWrites = new Map<string, Set<string>>()
  /** canonicalPath -> 最近一次成功写入的会话与时间 */
  private recentWrites = new Map<string, { sessionId: string; ts: number }>()
  /** sessionId -> (canonicalPath -> 该会话最近一次读取/写入的时间) */
  private sessionSeen = new Map<string, Map<string, number>>()

  constructor(private readonly windowMs = DEFAULT_WINDOW_MS) {}

  canonicalPath(cwd: string, rawPath: string): string {
    return resolve(cwd, rawPath)
  }

  private displayPath(cwd: string, absPath: string): string {
    const rel = relative(cwd, absPath)
    return rel && !rel.startsWith('..') ? rel : absPath
  }

  private markSeen(sessionId: string, absPath: string, now: number): void {
    let m = this.sessionSeen.get(sessionId)
    if (!m) {
      m = new Map()
      this.sessionSeen.set(sessionId, m)
    }
    m.set(absPath, now)
  }

  onRead(sessionId: string, cwd: string, rawPath: string, now = Date.now()): void {
    if (!rawPath) return
    this.markSeen(sessionId, this.canonicalPath(cwd, rawPath), now)
  }

  onWriteStart(
    sessionId: string,
    cwd: string,
    rawPath: string,
    now = Date.now(),
  ): FileConflictNotice | null {
    if (!rawPath) return null
    const absPath = this.canonicalPath(cwd, rawPath)
    const display = this.displayPath(cwd, absPath)

    let writers = this.activeWrites.get(absPath)
    const otherActive = writers ? [...writers].filter((s) => s !== sessionId) : []
    if (!writers) {
      writers = new Set()
      this.activeWrites.set(absPath, writers)
    }
    writers.add(sessionId)

    if (otherActive.length > 0) {
      return {
        kind: 'concurrent_write',
        path: absPath,
        displayPath: display,
        otherSessions: otherActive,
        message: `并发写提示：文件 ${display} 正被其他会话同时写入，已触发共享文件写保护。`,
      }
    }

    const recent = this.recentWrites.get(absPath)
    if (recent && recent.sessionId !== sessionId && now - recent.ts <= this.windowMs) {
      const seenAt = this.sessionSeen.get(sessionId)?.get(absPath) ?? 0
      if (seenAt < recent.ts) {
        return {
          kind: 'recent_other_session_write',
          path: absPath,
          displayPath: display,
          otherSessions: [recent.sessionId],
          message: `文件冲突提示：${display} 刚被其他会话修改且本会话未重新读取，请注意核对内容避免覆盖。`,
        }
      }
    }

    return null
  }

  onWriteEnd(
    sessionId: string,
    cwd: string,
    rawPath: string,
    success: boolean,
    now = Date.now(),
  ): void {
    if (!rawPath) return
    const absPath = this.canonicalPath(cwd, rawPath)
    const writers = this.activeWrites.get(absPath)
    if (writers) {
      writers.delete(sessionId)
      if (writers.size === 0) this.activeWrites.delete(absPath)
    }
    if (success) {
      this.recentWrites.set(absPath, { sessionId, ts: now })
      this.markSeen(sessionId, absPath, now)
    }
  }

  /** 会话退出/崩溃/删除时释放其在途写标记，避免误报 */
  onSessionClose(sessionId: string): void {
    this.sessionSeen.delete(sessionId)
    for (const [absPath, writers] of this.activeWrites) {
      writers.delete(sessionId)
      if (writers.size === 0) this.activeWrites.delete(absPath)
    }
  }
}
