'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { io, type Socket } from 'socket.io-client'
import type {
  AgentEvent,
  ApprovalAuditRecord,
  ApprovalDecisionResult,
  ChatEvent,
  EventEnvelope,
  JobSnapshot,
  JoinSessionAck,
  LogLine,
  MemoryFileEntry,
  MemoryFileName,
  MemoryFileVersionMeta,
  SandboxUpdateEvent,
  ScheduledTaskKind,
  ScheduledTaskRecord,
  ScheduledTaskRunRecord,
  ScheduledTaskStatus,
  ScheduleMutationResult,
  ScheduleRunNowResult,
  SearchHit,
  SendToMainResult,
  ServerFeatures,
  SessionSummary,
  SpaceActionResult,
  SpaceMutationResult,
  SpaceRecord,
  SpaceRunRecord,
  SpaceSummary,
} from '@cassia/shared'
import { SOCKET_URL, getSocketToken, authHeaders } from './commercial/authToken'
import type { PromptAssemblyViewModel } from '@/components/PromptPanel'
import { useWallet } from './commercial/useWallet'
import { ReplySamples } from '@/shared/src/reply-stats'
import { useI18n } from './i18n'

export { SOCKET_URL }
export type { Wallet } from './commercial/useWallet'

export type Attachment = NonNullable<ChatEvent['attachments']>[number]

function sortSessions(list: SessionSummary[]): SessionSummary[] {
  return [...list].sort((a, b) => {
    const ap = a.pinnedAt ? 0 : 1
    const bp = b.pinnedAt ? 0 : 1
    if (ap !== bp) return ap - bp
    const am = a.kind === 'main' ? 0 : 1
    const bm = b.kind === 'main' ? 0 : 1
    if (am !== bm) return am - bm
    return (b.lastActivity || b.updatedAt) - (a.lastActivity || a.updatedAt)
  })
}

function upsertAudit(list: ApprovalAuditRecord[], record: ApprovalAuditRecord): ApprovalAuditRecord[] {
  const idx = list.findIndex((x) => x.id === record.id)
  if (idx === -1) return [record, ...list].slice(0, 100)
  const next = list.slice()
  next[idx] = record
  return next
}

function upsertSpaceSummary(list: SpaceSummary[], space: SpaceRecord, latestRun?: SpaceRunRecord): SpaceSummary[] {
  const prev = list.find((s) => s.id === space.id)
  const summary: SpaceSummary = {
    id: space.id,
    title: space.title,
    description: space.description,
    icon: space.icon,
    revision: space.revision,
    sourceSessionId: space.sourceSessionId,
    createdAt: space.createdAt,
    updatedAt: space.updatedAt,
    activeRunCount: prev?.activeRunCount ?? 0,
    lastRun: latestRun ?? prev?.lastRun,
  }
  const rest = list.filter((s) => s.id !== space.id)
  return [summary, ...rest].sort((a, b) => b.updatedAt - a.updatedAt)
}

function upsertSpaceRun(list: SpaceRunRecord[], run: SpaceRunRecord): SpaceRunRecord[] {
  const idx = list.findIndex((r) => r.id === run.id)
  if (idx === -1) return [run, ...list].slice(0, 50)
  const next = list.slice()
  next[idx] = run
  return next
}

function upsertSchedule(list: ScheduledTaskRecord[], task: ScheduledTaskRecord): ScheduledTaskRecord[] {
  const rest = list.filter((t) => t.id !== task.id)
  return [task, ...rest].sort((a, b) => b.updatedAt - a.updatedAt)
}

function upsertScheduleRun(list: ScheduledTaskRunRecord[], run: ScheduledTaskRunRecord): ScheduledTaskRunRecord[] {
  const idx = list.findIndex((r) => r.id === run.id)
  if (idx === -1) return [run, ...list].slice(0, 80)
  const next = list.slice()
  next[idx] = run
  return next
}

/**
 * 前端的全部状态都在这里。
 *
 * 事件按 id upsert，不是无脑 push —— assistant 的流式消息和同一次工具调用的
 * 多次进展都复用同一个 id，靠覆盖而不是追加来更新。
 *
 * Stage 3 扩展：
 *   - `activeJob`：来自作业注册表 `jobUpdate` / `join_session.activeJob`，驱动运行状态条；
 *   - `approvalAudits`：审批与熔断审计记录，随 `approval_audit_updated` 实时刷新；
 *   - `memoryFiles` / `memoryRevision`：共享 home 下 SOUL/USER/MEMORY 文件 CRUD 与变更通知。
 */
export interface VaultSecretMeta {
  name: string
  createdAt: number
  updatedAt: number
}

/** 成本看板汇总（get_usage_summary 应答；类型与 commercial/store.ts 对齐） */
export interface UsageRecordItem {
  id: string
  recordType: 'llm_turn' | 'sandbox_runtime'
  sessionId: string | null
  sandboxId?: string
  sandboxRuntimeMs: number
  model?: string
  inputTokens: number
  outputTokens: number
  costMicros: number
  creditsCharged: number
  createdAt: number
}

export interface UsageSummary {
  sandbox: { totalRuntimeMs: number; totalCostMicros: number; totalCredits: number }
  llm: {
    turns: number
    totalInputTokens: number
    totalOutputTokens: number
    totalCostMicros: number
    totalCredits: number
  }
  records: UsageRecordItem[]
  balance: number | null
}

export function useCassia() {
  const { t } = useI18n()
  const socketRef = useRef<Socket | null>(null)
  const [connected, setConnected] = useState(false)
  const [features, setFeatures] = useState<ServerFeatures>({
    sharedSandbox: true,
    mainSideChat: true,
    steerControlPlane: true,
    approvalGate: true,
    memoryFiles: true,
    spaces: true,
    scheduler: true,
  })
  const [sessions, setSessions] = useState<SessionSummary[]>([])
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [events, setEvents] = useState<AgentEvent[]>([])
  const [activeJob, setActiveJob] = useState<JobSnapshot | null>(null)
  const [approvalAudits, setApprovalAudits] = useState<ApprovalAuditRecord[]>([])
  const [memoryFiles, setMemoryFiles] = useState<MemoryFileEntry[]>([])
  const [memoryRevision, setMemoryRevision] = useState(0)
  const [spaces, setSpaces] = useState<SpaceSummary[]>([])
  const [activeSpace, setActiveSpace] = useState<SpaceRecord | null>(null)
  const [activeSpaceRuns, setActiveSpaceRuns] = useState<SpaceRunRecord[]>([])
  const [schedules, setSchedules] = useState<ScheduledTaskRecord[]>([])
  const [scheduleRuns, setScheduleRuns] = useState<ScheduledTaskRunRecord[]>([])
  const [highlightEventId, setHighlightEventId] = useState<string | null>(null)
  const [stickySharedSandbox, setStickySharedSandbox] = useState<SandboxUpdateEvent | null>(null)
  /** 当前会话的沙箱日志（logs_update 推送累积；切会话清空重拉） */
  const [logs, setLogs] = useState<LogLine[]>([])
  const [replySamples] = useState(() => new ReplySamples())
  const lastIdRef = useRef<string | undefined>(undefined)
  /** 会话加载失败计数（join ack null）—— 页面据此弹 toast 提示重试 */
  const [loadError, setLoadError] = useState(0)

  const joinVersion = useRef(0)
  const currentSessionRef = useRef<string | null>(null)
  useEffect(() => {
    currentSessionRef.current = sessionId
  }, [sessionId])

  const activeSpaceIdRef = useRef<string | null>(null)
  useEffect(() => {
    activeSpaceIdRef.current = activeSpace?.id ?? null
  }, [activeSpace?.id])

  const sessionsRef = useRef<SessionSummary[]>([])
  useEffect(() => {
    sessionsRef.current = sessions
  }, [sessions])

  const updateStickySandbox = useCallback((incoming: AgentEvent[]) => {
    let latestShared: SandboxUpdateEvent | undefined
    let latestUrls: SandboxUpdateEvent | undefined
    for (let i = incoming.length - 1; i >= 0; i--) {
      const e = incoming[i]
      if (e.type !== 'sandboxUpdate' || e.shared !== true) continue
      if (!latestShared) latestShared = e
      if (latestShared.sandboxId !== e.sandboxId) break
      if (!latestUrls && (e.vncUrl || e.webRTCUrl)) latestUrls = e
    }
    if (!latestShared) return
    setStickySharedSandbox((prev) => {
      const sameBox = prev && prev.sandboxId === latestShared!.sandboxId
      return {
        ...latestShared!,
        vncUrl: latestUrls?.vncUrl ?? (sameBox ? prev.vncUrl : undefined),
        webRTCUrl: latestUrls?.webRTCUrl ?? (sameBox ? prev.webRTCUrl : undefined),
      }
    })
  }, [])

  const applyEvents = useCallback(
    (incoming: AgentEvent[]) => {
      if (!incoming.length) return
      updateStickySandbox(incoming)

      const timelineIncoming: AgentEvent[] = []
      for (const e of incoming) {
        if (e.type === 'jobUpdate') {
          const st = e.job.status
          setActiveJob(
            st === 'completed' || st === 'aborted' || st === 'failed' ? null : e.job,
          )
          continue
        }
        if (e.noPersistent !== true) lastIdRef.current = e.id
        timelineIncoming.push(e)
      }

      if (timelineIncoming.length) {
        setEvents((prev) => {
          const byId = new Map(prev.map((e) => [e.id, e] as const))
          for (const e of timelineIncoming) byId.set(e.id, e)
          return [...byId.values()].sort((a, b) => a.timestamp - b.timestamp)
        })
      }

      // Assistant deltas can arrive dozens of times per second. Refresh at
      // turn boundaries, user activity, handoffs and approval transitions.
      if (timelineIncoming.some((e) => e.type === 'statusUpdate' || e.type === 'approvalUpdate' ||
        (e.type === 'chat' && !e.noPersistent && (e.sender === 'user' || e.origin)))) {
        socketRef.current?.emit('list_sessions', { includeArchived: true }, (list: SessionSummary[]) =>
          setSessions(sortSessions(list)),
        )
      }
    },
    [updateStickySandbox],
  )

  const openSession = useCallback(
    (id: string, focusEventId?: string) => {
      const s = socketRef.current
      if (!s) return
      const prev = currentSessionRef.current
      if (prev === id && focusEventId) {
        setHighlightEventId(focusEventId)
        return
      }
      if (prev && prev !== id) s.emit('leave_session', { sessionId: prev })
      setSessionId(id)
      currentSessionRef.current = id
      setEvents([])
      setLogs([])
      setActiveJob(null)
      setHighlightEventId(focusEventId ?? null)
      lastIdRef.current = undefined
      const version = ++joinVersion.current
      s.emit('join_session', { sessionId: id }, (ack: JoinSessionAck | null) => {
        if (version !== joinVersion.current || currentSessionRef.current !== id || s !== socketRef.current) return
        if (ack) {
          setActiveJob(ack.activeJob ?? null)
          applyEvents(ack.events)
        } else {
          setLoadError((n) => n + 1)
        }
      })
    },
    [applyEvents],
  )

  useEffect(() => {
    const token = getSocketToken()
    const s = io(SOCKET_URL, {
      transports: ['websocket'],
      auth: token ? { token } : undefined,
    })
    socketRef.current = s

    s.on('server_features', (f: ServerFeatures) => {
      if (f) setFeatures(f)
    })

    s.on('connect', () => {
      setConnected(true)
      s.emit('list_sessions', { includeArchived: true }, (list: SessionSummary[]) => {
        const sorted = sortSessions(list)
        setSessions(sorted)
        if (!currentSessionRef.current) {
          const main = sorted.find((x) => x.kind === 'main')
          if (main) openSession(main.id)
        }
      })
      s.emit('list_approvals', { limit: 60 }, (list: ApprovalAuditRecord[]) => {
        if (Array.isArray(list)) setApprovalAudits(list)
      })
      s.emit('space_list', {}, (res: { ok?: boolean; spaces?: SpaceSummary[] }) => {
        if (res?.ok && Array.isArray(res.spaces)) setSpaces(res.spaces)
      })
      s.emit('schedule_list', {}, (res: { ok?: boolean; tasks?: ScheduledTaskRecord[]; runs?: ScheduledTaskRunRecord[] }) => {
        if (res?.ok) {
          if (Array.isArray(res.tasks)) setSchedules(res.tasks)
          if (Array.isArray(res.runs)) setScheduleRuns(res.runs)
        }
      })
      const openSpaceId = activeSpaceIdRef.current
      if (openSpaceId) {
        s.emit('space_get', { spaceId: openSpaceId }, (res: { ok?: boolean; space?: SpaceRecord; runs?: SpaceRunRecord[] }) => {
          if (res?.ok && res.space) {
            setActiveSpace(res.space)
            if (Array.isArray(res.runs)) setActiveSpaceRuns(res.runs)
          }
        })
      }
      const sid = currentSessionRef.current
      if (sid) {
        const version = ++joinVersion.current
        s.emit(
          'join_session',
          { sessionId: sid, lastMessageId: lastIdRef.current },
          (ack: JoinSessionAck | null) => {
            if (!ack || version !== joinVersion.current || currentSessionRef.current !== sid || s !== socketRef.current) return
            setActiveJob(ack.activeJob ?? null)
            applyEvents(ack.events)
          },
        )
      }
    })
    s.on('disconnect', () => setConnected(false))
    s.on('connect_error', (err) => {
      if (err.message === 'unauthorized') window.dispatchEvent(new Event('cassia:unauthorized'))
    })
    s.on('event', ({ sessionId: sid, event }: EventEnvelope) => {
      if (event.type === 'sandboxUpdate' && event.shared === true) {
        updateStickySandbox([event])
      }
      if (sid !== currentSessionRef.current) return
      // Support an older controller until its next idle deployment.
      if (event.type === 'chat' && !event.stream) replySamples.observe(event)
      applyEvents([event])
    })
    s.on('session_updated', ({ session }: { session: SessionSummary }) => {
      if (!session?.id) return
      setSessions((prev) => {
        const idx = prev.findIndex((x) => x.id === session.id)
        const next = idx === -1 ? [session, ...prev] : prev.map((x) => (x.id === session.id ? session : x))
        return sortSessions(next)
      })
    })
    s.on('approval_audit_updated', ({ record }: { record: ApprovalAuditRecord }) => {
      if (!record?.id) return
      setApprovalAudits((prev) => upsertAudit(prev, record))
    })
    s.on('memory_updated', () => {
      setMemoryRevision((n) => n + 1)
    })
    s.on('space_updated', ({ space, latestRun }: { space: SpaceRecord; latestRun?: SpaceRunRecord }) => {
      if (!space?.id) return
      setSpaces((prev) => upsertSpaceSummary(prev, space, latestRun))
      if (activeSpaceIdRef.current === space.id) {
        setActiveSpace(space)
        if (latestRun) setActiveSpaceRuns((prev) => upsertSpaceRun(prev, latestRun))
      }
    })
    s.on('space_deleted', ({ spaceId }: { spaceId: string }) => {
      setSpaces((prev) => prev.filter((x) => x.id !== spaceId))
      if (activeSpaceIdRef.current === spaceId) {
        setActiveSpace(null)
        setActiveSpaceRuns([])
      }
    })
    s.on('space_run_updated', ({ spaceId, run }: { spaceId: string; run: SpaceRunRecord }) => {
      if (!spaceId || !run?.id) return
      if (activeSpaceIdRef.current === spaceId) {
        setActiveSpaceRuns((prev) => upsertSpaceRun(prev, run))
      }
      setSpaces((prev) =>
        prev.map((sp) => {
          if (sp.id !== spaceId) return sp
          const running = run.status === 'queued' || run.status === 'running'
          const nextActive = running
            ? Math.max(1, sp.activeRunCount ?? 0)
            : Math.max(0, (sp.activeRunCount ?? 1) - 1)
          return { ...sp, activeRunCount: nextActive, lastRun: run }
        }),
      )
    })
    s.on('schedule_updated', ({ task }: { task: ScheduledTaskRecord }) => {
      if (!task?.id) return
      setSchedules((prev) => upsertSchedule(prev, task))
    })
    s.on('schedule_deleted', ({ taskId }: { taskId: string }) => {
      setSchedules((prev) => prev.filter((t) => t.id !== taskId))
      setScheduleRuns((prev) => prev.filter((r) => r.taskId !== taskId))
    })
    s.on('schedule_run_updated', ({ run }: { taskId: string; run: ScheduledTaskRunRecord }) => {
      if (!run?.id) return
      setScheduleRuns((prev) => upsertScheduleRun(prev, run))
    })
    s.on('session_deleted', ({ sessionId: sid }: { sessionId: string }) => {
      setSessions((prev) => prev.filter((x) => x.id !== sid))
      if (currentSessionRef.current === sid) {
        const main = sessionsRef.current.find((x) => x.kind === 'main' && x.id !== sid)
        if (main) {
          openSession(main.id)
        } else {
          currentSessionRef.current = null
          setSessionId(null)
          setEvents([])
          setActiveJob(null)
          lastIdRef.current = undefined
        }
      }
    })
    s.on('console_data', ({ data }: { sessionId: string; data: string }) => {
      for (const cb of consoleListenersRef.current) cb(data)
    })
    s.on('console_exited', () => {
      for (const cb of consoleExitListenersRef.current) cb()
    })
    s.on('logs_update', ({ sessionId: sid, lines, reset }: { sessionId: string; lines: LogLine[]; reset?: boolean }) => {
      if (currentSessionRef.current !== sid || !Array.isArray(lines)) return
      setLogs((prev) => {
        const base = reset ? [] : prev
        const merged = [...base, ...lines]
        return merged.length > 1000 ? merged.slice(-1000) : merged
      })
    })

    return () => {
      s.close()
      socketRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const newSession = useCallback(
    (onCreated?: (s: SessionSummary) => void) => {
      socketRef.current?.emit('create_session', { kind: 'side' }, (s: SessionSummary) => {
        setSessions((prev) => sortSessions([s, ...prev.filter((x) => x.id !== s.id)]))
        openSession(s.id)
        onCreated?.(s)
      })
    },
    [openSession],
  )

  const refreshSessions = useCallback(() => {
    socketRef.current?.emit('list_sessions', { includeArchived: true }, (list: SessionSummary[]) =>
      setSessions(sortSessions(list)),
    )
  }, [])

  const renameSession = useCallback(
    (id: string, title: string) => {
      socketRef.current?.emit('rename_session', { sessionId: id, title }, (ok: boolean) => {
        if (ok) refreshSessions()
      })
    },
    [refreshSessions],
  )

  const togglePin = useCallback(
    (id: string, pinned: boolean) => {
      socketRef.current?.emit('pin_session', { sessionId: id, pinned }, (ok: boolean) => {
        if (ok) refreshSessions()
      })
    },
    [refreshSessions],
  )

  const archiveSession = useCallback(
    (id: string, archived: boolean) => {
      socketRef.current?.emit('archive_session', { sessionId: id, archived }, (ok: boolean) => {
        if (ok) refreshSessions()
      })
    },
    [refreshSessions],
  )

  const deleteSession = useCallback(
    (id: string) => {
      socketRef.current?.emit('delete_session', { sessionId: id }, (ok: boolean) => {
        if (ok) refreshSessions()
      })
    },
    [refreshSessions],
  )

  const searchMessages = useCallback((query: string): Promise<SearchHit[]> => {
    const q = query.trim()
    const s = socketRef.current
    if (!s || !q) return Promise.resolve([])
    return new Promise((resolve) => {
      s.emit('search_messages', { query: q, includeArchived: true, limit: 30 }, (hits: SearchHit[]) =>
        resolve(Array.isArray(hits) ? hits : []),
      )
    })
  }, [])

  const sendToMain = useCallback(
    (sideSessionId: string): Promise<SendToMainResult> => {
      const s = socketRef.current
      if (!s) return Promise.resolve({ ok: false, error: t('error.network') })
      return new Promise((resolve) => {
        s.emit('send_to_main', { sessionId: sideSessionId }, (res: SendToMainResult) => {
          if (res?.ok) refreshSessions()
          resolve(res ?? { ok: false, error: t('error.network') })
        })
      })
    },
    [refreshSessions, t],
  )

  const send = useCallback(
    (text: string, attachments?: Attachment[]) => {
      const s = socketRef.current
      if (!s || !text.trim()) return
      const sid = currentSessionRef.current
      if (sid) {
        s.emit('send_message', { sessionId: sid, text, attachments })
        return
      }
      const main = sessionsRef.current.find((x) => x.kind === 'main')
      if (main) {
        openSession(main.id)
        s.emit('send_message', { sessionId: main.id, text, attachments })
        return
      }
      s.emit('create_session', {}, (sess: SessionSummary) => {
        setSessions((prev) => sortSessions([sess, ...prev]))
        openSession(sess.id)
        s.emit('send_message', { sessionId: sess.id, text, attachments })
      })
    },
    [openSession],
  )

  /** 任务跑着的时候高优先级插话 */
  const steer = useCallback((text: string, attachments?: Attachment[]) => {
    const sid = currentSessionRef.current
    if (!sid || !text.trim()) return
    socketRef.current?.emit('steer', { sessionId: sid, text, attachments })
  }, [])

  const decideApproval = useCallback(
    (
      approvalId: string,
      decision: 'approve' | 'deny',
      specHash: string,
      reason?: string,
    ): Promise<ApprovalDecisionResult> => {
      const s = socketRef.current
      const sid = currentSessionRef.current
      if (!s || !sid) return Promise.resolve({ ok: false, error: t('error.noSession') })
      return new Promise((resolve) => {
        s.emit(
          'approval_decision',
          { sessionId: sid, approvalId, decision, specHash, reason },
          (res: ApprovalDecisionResult) => {
            if (res?.record) setApprovalAudits((prev) => upsertAudit(prev, res.record!))
            resolve(res ?? { ok: false, error: t('error.network') })
          },
        )
      })
    },
    [t],
  )

  const refreshApprovals = useCallback((sessionOnly = false) => {
    const s = socketRef.current
    if (!s) return
    const sid = sessionOnly ? currentSessionRef.current ?? undefined : undefined
    s.emit('list_approvals', { sessionId: sid, limit: 80 }, (list: ApprovalAuditRecord[]) => {
      if (Array.isArray(list)) setApprovalAudits(list)
    })
  }, [])

  const loadMemoryFiles = useCallback((): Promise<{
    ok: boolean
    files?: MemoryFileEntry[]
    error?: string
  }> => {
    const s = socketRef.current
    if (!s) return Promise.resolve({ ok: false, error: t('error.network') })
    return new Promise((resolve) => {
      s.emit(
        'memory_list',
        { sessionId: currentSessionRef.current ?? undefined },
        (res: { ok: boolean; files?: MemoryFileEntry[]; error?: string }) => {
          if (res?.ok && Array.isArray(res.files)) setMemoryFiles(res.files)
          resolve(res ?? { ok: false, error: t('error.network') })
        },
      )
    })
  }, [t])

  const saveMemoryFile = useCallback(
    (name: MemoryFileName, content: string): Promise<{ ok: boolean; file?: MemoryFileEntry; error?: string }> => {
      const s = socketRef.current
      if (!s) return Promise.resolve({ ok: false, error: t('error.network') })
      return new Promise((resolve) => {
        s.emit(
          'memory_write',
          { name, content, sessionId: currentSessionRef.current ?? undefined },
          (res: { ok: boolean; file?: MemoryFileEntry; error?: string }) => {
            if (res?.ok && res.file) {
              setMemoryFiles((prev) =>
                prev.length ? prev.map((f) => (f.name === name ? res.file! : f)) : [res.file!],
              )
            }
            resolve(res ?? { ok: false, error: t('error.network') })
          },
        )
      })
    },
    [t],
  )

  const deleteMemoryFile = useCallback(
    (name: MemoryFileName): Promise<{ ok: boolean; error?: string }> => {
      const s = socketRef.current
      if (!s) return Promise.resolve({ ok: false, error: t('error.network') })
      return new Promise((resolve) => {
        s.emit(
          'memory_delete',
          { name, sessionId: currentSessionRef.current ?? undefined },
          (res: { ok: boolean; error?: string }) => {
            if (res?.ok) {
              setMemoryFiles((prev) =>
                prev.map((f) => (f.name === name ? { ...f, exists: false, content: '', size: 0 } : f)),
              )
            }
            resolve(res ?? { ok: false, error: t('error.network') })
          },
        )
      })
    },
    [t],
  )

  const resetMemoryFile = useCallback(
    (name: MemoryFileName): Promise<{ ok: boolean; file?: MemoryFileEntry; error?: string }> => {
      const s = socketRef.current
      if (!s) return Promise.resolve({ ok: false, error: t('error.network') })
      return new Promise((resolve) => {
        s.emit(
          'memory_reset',
          { name, sessionId: currentSessionRef.current ?? undefined },
          (res: { ok: boolean; file?: MemoryFileEntry; error?: string }) => {
            if (res?.ok && res.file) {
              setMemoryFiles((prev) =>
                prev.length ? prev.map((f) => (f.name === name ? res.file! : f)) : [res.file!],
              )
            }
            resolve(res ?? { ok: false, error: t('error.network') })
          },
        )
      })
    },
    [t],
  )

  const upload = useCallback(
    (file: File, onProgress?: (pct: number) => void): Promise<Attachment> => {
      const sid = currentSessionRef.current
      if (!sid) return Promise.reject(new Error(t('error.noSession')))
      return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest()
        xhr.open('POST', `${SOCKET_URL}/sessions/${sid}/files?name=${encodeURIComponent(file.name)}`)
        const headers = authHeaders()
        if (headers.Authorization) xhr.setRequestHeader('Authorization', headers.Authorization)
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable) onProgress?.(Math.round((e.loaded / e.total) * 100))
        }
        xhr.onload = () => {
          try {
            const body = JSON.parse(xhr.responseText || '{}')
            if (xhr.status === 200) resolve(body as Attachment)
            else reject(new Error(body.error ?? `${t('error.uploadFailed')} (${xhr.status})`))
          } catch {
            reject(new Error(`${t('error.uploadFailed')} (${xhr.status})`))
          }
        }
        xhr.onerror = () => reject(new Error(t('error.network')))
        xhr.send(file)
      })
    },
    [t],
  )

  const abort = useCallback(() => {
    const sid = currentSessionRef.current
    if (sid) socketRef.current?.emit('abort', { sessionId: sid })
  }, [])

  const consoleListenersRef = useRef(new Set<(data: string) => void>())
  const consoleExitListenersRef = useRef(new Set<() => void>())

  const subscribeConsole = useCallback((onData: (data: string) => void, onExit?: () => void) => {
    consoleListenersRef.current.add(onData)
    if (onExit) consoleExitListenersRef.current.add(onExit)
    return () => {
      consoleListenersRef.current.delete(onData)
      if (onExit) consoleExitListenersRef.current.delete(onExit)
    }
  }, [])

  const consoleStart = useCallback((sessionId: string, cols: number, rows: number) => {
    socketRef.current?.emit('console_start', { sessionId, cols, rows })
  }, [])

  const consoleInput = useCallback((sessionId: string, data: string) => {
    socketRef.current?.emit('console_input', { sessionId, data })
  }, [])

  const consoleResize = useCallback((sessionId: string, cols: number, rows: number) => {
    socketRef.current?.emit('console_resize', { sessionId, cols, rows })
  }, [])

  const consoleClose = useCallback((sessionId: string) => {
    socketRef.current?.emit('console_close', { sessionId })
  }, [])

  /** 拉当前会话的沙箱日志快照（打开日志面板/重连对账用） */
  const loadLogs = useCallback((sid: string, limit = 300): Promise<LogLine[]> => {
    const s = socketRef.current
    if (!s) return Promise.resolve([])
    return new Promise((resolve) => {
      s.emit('get_logs', { sessionId: sid, limit }, (res: { ok?: boolean; lines?: LogLine[] }) => {
        const lines = res?.ok && Array.isArray(res.lines) ? res.lines : []
        setLogs(lines)
        resolve(lines)
      })
    })
  }, [])

  /** 成本看板：按 user 汇总 usage_records + 积分流水 */
  const [usageSummary, setUsageSummary] = useState<UsageSummary | null>(null)
  const loadUsageSummary = useCallback((): Promise<UsageSummary | null> => {
    const s = socketRef.current
    if (!s) return Promise.resolve(null)
    return new Promise((resolve) => {
      s.emit('get_usage_summary', {}, (res: { ok?: boolean } & Partial<UsageSummary>) => {
        if (!res?.ok) return resolve(null)
        const summary: UsageSummary = {
          sandbox: res.sandbox ?? { totalRuntimeMs: 0, totalCostMicros: 0, totalCredits: 0 },
          llm: res.llm ?? { turns: 0, totalInputTokens: 0, totalOutputTokens: 0, totalCostMicros: 0, totalCredits: 0 },
          records: Array.isArray(res.records) ? res.records : [],
          balance: typeof res.balance === 'number' ? res.balance : null,
        }
        setUsageSummary(summary)
        resolve(summary)
      })
    })
  }, [])

  // ── Stage 5：凭据保险箱（用户级；agent 侧只能经 vault_inject 受控注入） ──
  const [vaultSecrets, setVaultSecrets] = useState<VaultSecretMeta[]>([])
  const loadVault = useCallback((): Promise<VaultSecretMeta[]> => {
    const s = socketRef.current
    if (!s) return Promise.resolve([])
    return new Promise((resolve) => {
      s.emit('vault_list', {}, (res: { ok?: boolean; secrets?: VaultSecretMeta[] }) => {
        const list = res?.ok && Array.isArray(res.secrets) ? res.secrets : []
        setVaultSecrets(list)
        resolve(list)
      })
    })
  }, [])

  const saveVaultSecret = useCallback(
    (name: string, value: string): Promise<{ ok: boolean; error?: string }> => {
      const s = socketRef.current
      if (!s) return Promise.resolve({ ok: false, error: '未连接' })
      return new Promise((resolve) => {
        s.emit('vault_put', { name, value }, (res: { ok?: boolean; error?: string }) => {
          if (res?.ok) void loadVault()
          resolve({ ok: res?.ok === true, error: res?.error })
        })
      })
    },
    [loadVault],
  )

  const deleteVaultSecret = useCallback(
    (name: string): Promise<boolean> => {
      const s = socketRef.current
      if (!s) return Promise.resolve(false)
      return new Promise((resolve) => {
        s.emit('vault_delete', { name }, (res: { ok?: boolean }) => {
          if (res?.ok) void loadVault()
          resolve(res?.ok === true)
        })
      })
    },
    [loadVault],
  )

  // ── Stage 6：生效 Prompt 组装（查看器数据源） ─────────────────────────
  const loadPromptAssembly = useCallback(
    (sid: string): Promise<PromptAssemblyViewModel | null> => {
      const s = socketRef.current
      if (!s || !sid) return Promise.resolve(null)
      return new Promise((resolve) => {
        s.emit('prompt_assembly_get', { sessionId: sid }, (res: unknown) =>
          resolve(((res as PromptAssemblyViewModel | null) ?? null)),
        )
      })
    },
    [],
  )

  // ── Stage 7：存量沙箱一键升级 / 回滚（Prompt 查看器旧 runtime 提示的入口） ──
  const upgradeSandbox = useCallback(
    (sid: string): Promise<{ ok: boolean; error?: string } | null> => {
      const s = socketRef.current
      if (!s || !sid) return Promise.resolve(null)
      return new Promise((resolve) => {
        s.emit('sandbox_upgrade', { sessionId: sid }, (res: { ok: boolean; error?: string }) =>
          resolve(res ?? { ok: false, error: t('error.network') }),
        )
      })
    },
    [t],
  )

  const rollbackSandbox = useCallback(
    (sid: string): Promise<{ ok: boolean; error?: string } | null> => {
      const s = socketRef.current
      if (!s || !sid) return Promise.resolve(null)
      return new Promise((resolve) => {
        s.emit('sandbox_rollback', { sessionId: sid }, (res: { ok: boolean; error?: string }) =>
          resolve(res ?? { ok: false, error: t('error.network') }),
        )
      })
    },
    [t],
  )

  // ── Stage 6：L1 文件版本历史与回滚 ───────────────────────────────────
  const listMemoryVersions = useCallback(
    (name: MemoryFileName): Promise<{ ok: boolean; versions?: MemoryFileVersionMeta[]; error?: string }> => {
      const s = socketRef.current
      if (!s) return Promise.resolve({ ok: false, error: t('error.network') })
      return new Promise((resolve) => {
        s.emit('memory_versions_list', { name }, (res: { ok: boolean; versions?: MemoryFileVersionMeta[]; error?: string }) =>
          resolve(res ?? { ok: false, error: t('error.network') }),
        )
      })
    },
    [t],
  )

  const readMemoryVersion = useCallback(
    (name: MemoryFileName, versionId: string): Promise<{ ok: boolean; content?: string; error?: string }> => {
      const s = socketRef.current
      if (!s) return Promise.resolve({ ok: false, error: t('error.network') })
      return new Promise((resolve) => {
        s.emit(
          'memory_versions_read',
          { name, versionId },
          (res: { ok: boolean; content?: string; error?: string }) =>
            resolve(res ?? { ok: false, error: t('error.network') }),
        )
      })
    },
    [t],
  )

  const rollbackMemoryVersion = useCallback(
    (name: MemoryFileName, versionId: string): Promise<{ ok: boolean; error?: string }> => {
      const s = socketRef.current
      if (!s) return Promise.resolve({ ok: false, error: t('error.network') })
      return new Promise((resolve) => {
        s.emit(
          'memory_versions_rollback',
          { name, versionId },
          (res: { ok: boolean; error?: string }) => {
            if (res?.ok) setMemoryRevision((n) => n + 1)
            resolve(res ?? { ok: false, error: t('error.network') })
          },
        )
      })
    },
    [t],
  )

  const getSocket = useCallback(() => socketRef.current, [])
  const { wallet, rechargeOpen, setRechargeOpen, createCheckout, refreshWallet } =
    useWallet(getSocket, connected)

  const status = derivedStatus(events)

  const sessionCredits = events.reduce(
    (sum, e) => (e.type === 'usageReport' ? sum + (e.credits ?? 0) : sum),
    0,
  )

  const pendingApprovalCount = approvalAudits.filter((a) => a.status === 'pending').length

  const clearHighlight = useCallback(() => setHighlightEventId(null), [])

  // ── Stage 4：Spaces 操作与轮询兜底刷新 ────────────────────────────────
  const loadSpaces = useCallback(() => {
    socketRef.current?.emit('space_list', {}, (res: { ok?: boolean; spaces?: SpaceSummary[] }) => {
      if (res?.ok && Array.isArray(res.spaces)) setSpaces(res.spaces)
    })
  }, [])

  const openSpace = useCallback((spaceId: string): Promise<{ ok: boolean; space?: SpaceRecord; runs?: SpaceRunRecord[] }> => {
    const s = socketRef.current
    if (!s) return Promise.resolve({ ok: false })
    return new Promise((resolve) => {
      s.emit('space_get', { spaceId }, (res: { ok?: boolean; space?: SpaceRecord; runs?: SpaceRunRecord[] }) => {
        if (res?.ok && res.space) {
          setActiveSpace(res.space)
          setActiveSpaceRuns(Array.isArray(res.runs) ? res.runs : [])
          resolve({ ok: true, space: res.space, runs: res.runs ?? [] })
        } else {
          resolve({ ok: false })
        }
      })
    })
  }, [])

  const closeSpace = useCallback(() => {
    setActiveSpace(null)
    setActiveSpaceRuns([])
  }, [])

  const refreshActiveSpace = useCallback((): Promise<{ ok: boolean; space?: SpaceRecord; runs?: SpaceRunRecord[] }> => {
    const id = activeSpaceIdRef.current
    if (!id) return Promise.resolve({ ok: false })
    return openSpace(id)
  }, [openSpace])

  // 当打开的空间有正在执行的后台动作时，开启 4s 轮询兜底（配合实时推送双保险）
  const hasActiveSpaceRun = activeSpaceRuns.some((r) => r.status === 'queued' || r.status === 'running')
  useEffect(() => {
    if (!activeSpace?.id || !hasActiveSpaceRun) return
    const timer = setInterval(() => {
      void refreshActiveSpace()
    }, 4_000)
    return () => clearInterval(timer)
  }, [activeSpace?.id, hasActiveSpaceRun, refreshActiveSpace])

  const createSpace = useCallback(
    (payload: { title: string; description?: string; icon?: string; html: string; data?: Record<string, unknown> }): Promise<SpaceMutationResult> => {
      const s = socketRef.current
      if (!s) return Promise.resolve({ ok: false, error: t('error.network') })
      return new Promise((resolve) => {
        s.emit('space_create', { ...payload, sourceSessionId: currentSessionRef.current ?? undefined }, (res: SpaceMutationResult) => {
          if (res?.ok && res.space) {
            setSpaces((prev) => upsertSpaceSummary(prev, res.space!))
          }
          resolve(res ?? { ok: false, error: t('error.network') })
        })
      })
    },
    [t],
  )

  const deleteSpace = useCallback((spaceId: string): Promise<boolean> => {
    const s = socketRef.current
    if (!s) return Promise.resolve(false)
    return new Promise((resolve) => {
      s.emit('space_delete', { spaceId }, (res: { ok?: boolean }) => {
        if (res?.ok) {
          setSpaces((prev) => prev.filter((x) => x.id !== spaceId))
          if (activeSpaceIdRef.current === spaceId) {
            setActiveSpace(null)
            setActiveSpaceRuns([])
          }
        }
        resolve(res?.ok === true)
      })
    })
  }, [])

  const submitSpaceAction = useCallback(
    (spaceId: string, action: string, payload: Record<string, unknown>, prompt?: string): Promise<SpaceActionResult> => {
      const s = socketRef.current
      if (!s) return Promise.resolve({ ok: false, error: t('error.network') })
      return new Promise((resolve) => {
        s.emit('space_action', { spaceId, action, payload, prompt }, (res: SpaceActionResult) => {
          if (res?.ok && res.run && activeSpaceIdRef.current === spaceId) {
            setActiveSpaceRuns((prev) => upsertSpaceRun(prev, res.run!))
          }
          resolve(res ?? { ok: false, error: t('error.network') })
        })
      })
    },
    [t],
  )

  const patchSpaceData = useCallback(
    (spaceId: string, patch: Record<string, unknown>): Promise<SpaceMutationResult> => {
      const s = socketRef.current
      if (!s) return Promise.resolve({ ok: false, error: t('error.network') })
      return new Promise((resolve) => {
        s.emit('space_patch_data', { spaceId, patch }, (res: SpaceMutationResult) => {
          if (res?.ok && res.space && activeSpaceIdRef.current === spaceId) {
            setActiveSpace(res.space)
          }
          resolve(res ?? { ok: false, error: t('error.network') })
        })
      })
    },
    [t],
  )

  // ── Stage 4：定时任务与条件型 Hook 操作 ───────────────────────────────
  const loadSchedules = useCallback(() => {
    socketRef.current?.emit(
      'schedule_list',
      {},
      (res: { ok?: boolean; tasks?: ScheduledTaskRecord[]; runs?: ScheduledTaskRunRecord[] }) => {
        if (res?.ok) {
          if (Array.isArray(res.tasks)) setSchedules(res.tasks)
          if (Array.isArray(res.runs)) setScheduleRuns(res.runs)
        }
      },
    )
  }, [])

  const createSchedule = useCallback(
    (payload: {
      title: string
      kind: ScheduledTaskKind
      scheduleExpr: string
      timezone?: string
      prompt: string
      checkScript?: string
      verifyScript?: string
      status?: ScheduledTaskStatus
    }): Promise<ScheduleMutationResult> => {
      const s = socketRef.current
      if (!s) return Promise.resolve({ ok: false, error: t('error.network') })
      return new Promise((resolve) => {
        s.emit('schedule_create', payload, (res: ScheduleMutationResult) => {
          if (res?.ok && res.task) setSchedules((prev) => upsertSchedule(prev, res.task!))
          resolve(res ?? { ok: false, error: t('error.network') })
        })
      })
    },
    [t],
  )

  const updateSchedule = useCallback(
    (
      taskId: string,
      patch: {
        title?: string
        scheduleExpr?: string
        timezone?: string
        prompt?: string
        checkScript?: string | null
        verifyScript?: string | null
        status?: ScheduledTaskStatus
      },
    ): Promise<ScheduleMutationResult> => {
      const s = socketRef.current
      if (!s) return Promise.resolve({ ok: false, error: t('error.network') })
      return new Promise((resolve) => {
        s.emit('schedule_update', { taskId, ...patch }, (res: ScheduleMutationResult) => {
          if (res?.ok && res.task) setSchedules((prev) => upsertSchedule(prev, res.task!))
          resolve(res ?? { ok: false, error: t('error.network') })
        })
      })
    },
    [t],
  )

  const deleteSchedule = useCallback((taskId: string): Promise<boolean> => {
    const s = socketRef.current
    if (!s) return Promise.resolve(false)
    return new Promise((resolve) => {
      s.emit('schedule_delete', { taskId }, (res: { ok?: boolean }) => {
        if (res?.ok) {
          setSchedules((prev) => prev.filter((x) => x.id !== taskId))
          setScheduleRuns((prev) => prev.filter((r) => r.taskId !== taskId))
        }
        resolve(res?.ok === true)
      })
    })
  }, [])

  const runScheduleNow = useCallback(
    (taskId: string, forceWake = false): Promise<ScheduleRunNowResult> => {
      const s = socketRef.current
      if (!s) return Promise.resolve({ ok: false, error: t('error.network') })
      return new Promise((resolve) => {
        s.emit('schedule_run_now', { taskId, forceWake }, (res: ScheduleRunNowResult) => {
          if (res?.task) setSchedules((prev) => upsertSchedule(prev, res.task!))
          if (res?.run) setScheduleRuns((prev) => upsertScheduleRun(prev, res.run!))
          resolve(res ?? { ok: false, error: t('error.network') })
        })
      })
    },
    [t],
  )

  return {
    getSocket, connected, features, sessions, sessionId, events, status, activeJob,
    approvalAudits, pendingApprovalCount, memoryFiles, memoryRevision,
    spaces, activeSpace, activeSpaceRuns, schedules, scheduleRuns,
    stickySharedSandbox, highlightEventId, clearHighlight,
    newSession, openSession, send, steer, abort, upload,
    decideApproval, refreshApprovals,
    loadMemoryFiles, saveMemoryFile, deleteMemoryFile, resetMemoryFile,
    loadPromptAssembly, upgradeSandbox, rollbackSandbox, listMemoryVersions, readMemoryVersion, rollbackMemoryVersion,
    loadSpaces, openSpace, closeSpace, refreshActiveSpace, createSpace, deleteSpace, submitSpaceAction, patchSpaceData,
    loadSchedules, createSchedule, updateSchedule, deleteSchedule, runScheduleNow,
    renameSession, togglePin, archiveSession, deleteSession,
    searchMessages, sendToMain,
    subscribeConsole, consoleStart, consoleInput, consoleResize, consoleClose,
    logs, loadLogs,
    usageSummary, loadUsageSummary,
    vaultSecrets, loadVault, saveVaultSecret, deleteVaultSecret,
    wallet, sessionCredits, createCheckout, refreshWallet,
    rechargeOpen, setRechargeOpen, loadError,
  }
}

function derivedStatus(events: AgentEvent[]): 'running' | 'stopped' | 'failed' {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]
    if (e.type === 'statusUpdate') return e.agentStatus
  }
  return 'stopped'
}
