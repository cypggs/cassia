// A checkpoint points to Pi's own file. Never duplicate or log the conversation.
import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'

export type Checkpoint = { file: string; id: string; count?: number; stamp: string }
export type PiState = {
  sessionFile?: string
  sessionId?: string
  messageCount?: number
  pendingMessageCount?: number
  isStreaming?: boolean
  isCompacting?: boolean
}

export function checkpoint(dir: string, file: string, state?: PiState): Checkpoint | undefined {
  try {
    if (dirname(file) !== resolve(dir) || !file.endsWith('.jsonl')) return
    const id = basename(file, '.jsonl').split('_').at(-1)
    if (!id || !/^[a-f0-9-]{32,36}$/i.test(id)) return
    if (
      state &&
      (!matches({ file, id }, state) ||
        state.pendingMessageCount !== 0 ||
        state.isStreaming !== false ||
        state.isCompacting !== false)
    )
      return
    const stat = lstatSync(file)
    if (
      !stat.isFile() ||
      !stat.size ||
      stat.nlink !== 1 ||
      lstatSync(dir).isSymbolicLink() ||
      dirname(realpathSync(file)) !== realpathSync(dir)
    )
      return
    return {
      file,
      id,
      count: state?.messageCount,
      stamp: [stat.dev, stat.ino, stat.size, stat.mtimeMs].join('/'),
    }
  } catch {
    return
  }
}

export function matches(saved: Omit<Checkpoint, 'stamp'>, state?: PiState) {
  return (
    state?.sessionId === saved.id &&
    state.sessionFile === saved.file &&
    Number.isSafeInteger(state.messageCount) &&
    state.messageCount! > 0 &&
    (saved.count === undefined || saved.count === state.messageCount)
  )
}

// Controller connections are long-lived. A connected client by itself is not activity.
export function canPark(
  a: {
    disposed: boolean
    ready: boolean
    running: boolean
    reviving: boolean
    pinned?: boolean
    approvalGuardBroken: boolean
    lastUse: number
    pendingMsgs: unknown[]
    pendingApprovals: { size: number }
    pendingToolRpcs: { size: number }
    activeFileTools: { size: number }
    unconsumedSteers: unknown[]
  },
  hasConsole: boolean,
  idleSince: number,
) {
  return (
    a.ready &&
    !a.disposed &&
    !a.running &&
    !a.reviving &&
    !a.pinned &&
    !hasConsole &&
    !a.approvalGuardBroken &&
    !a.pendingMsgs.length &&
    !a.pendingApprovals.size &&
    !a.pendingToolRpcs.size &&
    !a.activeFileTools.size &&
    !a.unconsumedSteers.length &&
    a.lastUse <= idleSince
  )
}
