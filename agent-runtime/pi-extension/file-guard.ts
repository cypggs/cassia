/**
 * pi 扩展：共享沙箱同文件并发写防护（原子文件锁 + 跨会话盲覆盖检测）。
 *
 * 背景（CAS-277）：同一用户的多个 session 共享同一台沙箱与 home 目录，
 * 每个 session 运行独立的 pi 进程。当两个 session 并发写不同文件时完全并行、
 * 互不阻塞；当它们碰巧同时修改**同一个文件**时，本扩展提供两道防护：
 *
 *   1. **跨进程原子写锁**（`O_CREAT | O_EXCL`）：写/改同一文件时短等待串行化
 *      （最多 3s，自动清理已死 PID 或超时 30s 的残留锁），防止文件撕裂；
 *      若仍被另一活会话占用，直接阻塞本次调用并给出清晰提示。
 *   2. **跨会话盲覆盖检测**：在锁目录记录每个文件的最近写入者（sessionId + mtime）。
 *      若另一个会话刚改过某文件（60s 内），而本会话自那之后从未 read 过该文件，
 *      `write` 全量覆盖会被拦下并提示先 read 最新版本再修改，避免静默冲掉另一会话成果。
 *      （`edit` 本身带精确 oldText 校验，放行但若命中跨会话修改则在结果里追加提醒。）
 *
 * 仅在共享沙箱模式下加载（由 agent-runtime 显式 `-e` 注入）。
 */

import type { ExtensionAPI, ToolCallEvent, ToolResultEvent } from '@earendil-works/pi-coding-agent'
import { createHash } from 'node:crypto'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

const LOCK_DIR = process.env.CASSIA_FILE_LOCK_DIR || `${tmpdir()}/cassia-file-locks`
const SESSION_ID = process.env.CASSIA_SESSION_ID || `pid-${process.pid}`
const LOCK_WAIT_MS = Number(process.env.CASSIA_FILE_LOCK_WAIT_MS ?? 3_000)
const STALE_LOCK_MS = 30_000
const CONFLICT_WINDOW_MS = Number(process.env.CASSIA_FILE_CONFLICT_WINDOW_MS ?? 60_000)

interface LockPayload {
  pid: number
  sessionId: string
  path: string
  ts: number
}

interface MetaPayload {
  sessionId: string
  mtimeMs: number
  updatedAt: number
}

function hashPath(absPath: string): string {
  return createHash('sha256').update(absPath).digest('hex').slice(0, 32)
}

function lockFileOf(absPath: string): string {
  return `${LOCK_DIR}/${hashPath(absPath)}.lock`
}

function metaFileOf(absPath: string): string {
  return `${LOCK_DIR}/${hashPath(absPath)}.meta.json`
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T
  } catch {
    return null
  }
}

function statMtime(absPath: string): number | null {
  try {
    return statSync(absPath).mtimeMs
  } catch {
    return null
  }
}

function tryAcquireLock(absPath: string): { ok: true; lockFile: string } | { ok: false; holder?: LockPayload } {
  mkdirSync(LOCK_DIR, { recursive: true })
  const lockFile = lockFileOf(absPath)
  const payload: LockPayload = { pid: process.pid, sessionId: SESSION_ID, path: absPath, ts: Date.now() }

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockFile, 'wx', 0o600)
      try {
        writeFileSync(fd, JSON.stringify(payload))
      } finally {
        closeSync(fd)
      }
      return { ok: true, lockFile }
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== 'EEXIST') throw e
      const existing = readJson<LockPayload>(lockFile)
      const isStale =
        !existing ||
        Date.now() - existing.ts > STALE_LOCK_MS ||
        !pidAlive(existing.pid)
      if (isStale) {
        rmSync(lockFile, { force: true })
        continue
      }
      return { ok: false, holder: existing }
    }
  }
  return { ok: false, holder: readJson<LockPayload>(lockFile) ?? undefined }
}

async function acquireLockWithWait(
  absPath: string,
): Promise<{ ok: true; lockFile: string } | { ok: false; holder?: LockPayload }> {
  const deadline = Date.now() + LOCK_WAIT_MS
  let last: { ok: false; holder?: LockPayload } = { ok: false }
  for (;;) {
    const res = tryAcquireLock(absPath)
    if (res.ok) return res
    last = res
    if (Date.now() >= deadline) return last
    await new Promise((r) => setTimeout(r, 50))
  }
}

function pathFromInput(input: Record<string, unknown>, cwd: string): string | null {
  const raw = input.path ?? input.file_path
  if (typeof raw !== 'string' || !raw.trim()) return null
  return resolve(cwd, raw)
}

export default function (pi: ExtensionAPI): void {
  const cwd = process.cwd()
  /** toolCallId -> 持有的锁与路径信息 */
  const heldLocks = new Map<string, { lockFile: string; absPath: string; warnNote?: string }>()
  /** 本会话读过或写过的文件快照（absPath -> mtimeMs） */
  const seenMtime = new Map<string, number>()

  const releaseLock = (toolCallId: string): { absPath: string; warnNote?: string } | undefined => {
    const info = heldLocks.get(toolCallId)
    if (!info) return undefined
    heldLocks.delete(toolCallId)
    rmSync(info.lockFile, { force: true })
    return { absPath: info.absPath, warnNote: info.warnNote }
  }

  const releaseAll = () => {
    for (const info of heldLocks.values()) rmSync(info.lockFile, { force: true })
    heldLocks.clear()
  }
  process.on('exit', releaseAll)

  pi.on('tool_call', async (event: ToolCallEvent) => {
    const input = (event.input ?? {}) as Record<string, unknown>
    const absPath = pathFromInput(input, cwd)
    if (!absPath) return

    if (event.toolName === 'read') {
      const m = statMtime(absPath)
      if (m !== null) seenMtime.set(absPath, m)
      return
    }

    if (event.toolName !== 'write' && event.toolName !== 'edit' && event.toolName !== 'multi_edit') {
      return
    }

    const acquired = await acquireLockWithWait(absPath)
    if (!acquired.ok) {
      const other = acquired.holder?.sessionId ?? 'another-session'
      return {
        block: true,
        reason: `并发写入冲突：文件 ${input.path ?? absPath} 正被另一个会话（${other}）写入。请稍候重试、先用 read 查看最新内容，或写入独立文件名。`,
      }
    }

    let warnNote: string | undefined
    const meta = readJson<MetaPayload>(metaFileOf(absPath))
    const now = Date.now()
    if (meta && meta.sessionId !== SESSION_ID && now - meta.updatedAt <= CONFLICT_WINDOW_MS) {
      const currentMtime = statMtime(absPath)
      const mySeen = seenMtime.get(absPath) ?? 0
      const unseenByMe = currentMtime !== null && mySeen + 1 < Math.max(meta.mtimeMs, currentMtime)

      if (unseenByMe && event.toolName === 'write' && existsSync(absPath)) {
        // 全量覆盖且未读过另一会话刚写入的版本 → 主动拦下，防静默数据丢失
        rmSync(acquired.lockFile, { force: true })
        return {
          block: true,
          reason: `文件冲突防护：${input.path ?? absPath} 刚被另一个会话（${meta.sessionId}）修改，而本会话尚未读取最新版本。请先用 read 读取最新内容，再合并修改或写入其他文件名。`,
        }
      }
      if (unseenByMe) {
        warnNote = `\n[共享沙箱提示] ${input.path ?? absPath} 近期曾被其他会话（${meta.sessionId}）修改，请确认未覆盖对方的变更。`
      }
    }

    heldLocks.set(event.toolCallId, { lockFile: acquired.lockFile, absPath, warnNote })
  })

  pi.on('tool_result', (event: ToolResultEvent) => {
    if (event.toolName === 'read') {
      const absPath = pathFromInput(event.input ?? {}, cwd)
      if (absPath) {
        const m = statMtime(absPath)
        if (m !== null) seenMtime.set(absPath, m)
      }
      return
    }

    const released = releaseLock(event.toolCallId)
    if (!released) return

    if (!event.isError) {
      const m = statMtime(released.absPath) ?? Date.now()
      seenMtime.set(released.absPath, m)
      try {
        mkdirSync(LOCK_DIR, { recursive: true })
        const meta: MetaPayload = { sessionId: SESSION_ID, mtimeMs: m, updatedAt: Date.now() }
        writeFileSync(metaFileOf(released.absPath), JSON.stringify(meta), { mode: 0o600 })
      } catch { /* 元数据写失败不影响正常工具结果 */ }
    }

    if (released.warnNote) {
      return {
        content: [...event.content, { type: 'text', text: released.warnNote }],
        ...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
      }
    }
  })
}
