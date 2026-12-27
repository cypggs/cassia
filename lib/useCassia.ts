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
  MemoryFileEntry,
  MemoryFileName,
  SandboxUpdateEvent,
  SearchHit,
  SendToMainResult,
  ServerFeatures,
  SessionSummary,
} from '@cassia/shared'
import { SOCKET_URL, getSocketToken, authHeaders } from './commercial/authToken'
import { useWallet } from './commercial/useWallet'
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
  })
  const [sessions, setSessions] = useState<SessionSummary[]>([])
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [events, setEvents] = useState<AgentEvent[]>([])
  const [activeJob, setActiveJob] = useState<JobSnapshot | null>(null)
  const [approvalAudits, setApprovalAudits] = useState<ApprovalAuditRecord[]>([])
  const [memoryFiles, setMemoryFiles] = useState<MemoryFileEntry[]>([])
  const [memoryRevision, setMemoryRevision] = useState(0)
  const [highlightEventId, setHighlightEventId] = useState<string | null>(null)
  const [stickySharedSandbox, setStickySharedSandbox] = useState<SandboxUpdateEvent | null>(null)
  const lastIdRef = useRef<string | undefined>(undefined)
  /** 会话加载失败计数（join ack null）—— 页面据此弹 toast 提示重试 */
  const [loadError, setLoadError] = useState(0)

  const currentSessionRef = useRef<string | null>(null)
  useEffect(() => {
    currentSessionRef.current = sessionId
  }, [sessionId])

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

      if (timelineIncoming.some((e) => e.type === 'statusUpdate' || e.type === 'chat' || e.type === 'approvalUpdate')) {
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
      setActiveJob(null)
      setHighlightEventId(focusEventId ?? null)
      lastIdRef.current = undefined
      s.emit('join_session', { sessionId: id }, (ack: JoinSessionAck | null) => {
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
      const sid = currentSessionRef.current
      if (sid) {
        s.emit(
          'join_session',
          { sessionId: sid, lastMessageId: lastIdRef.current },
          (ack: JoinSessionAck | null) => {
            if (!ack) return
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

  return {
    connected, features, sessions, sessionId, events, status, activeJob,
    approvalAudits, pendingApprovalCount, memoryFiles, memoryRevision,
    stickySharedSandbox, highlightEventId, clearHighlight,
    newSession, openSession, send, steer, abort, upload,
    decideApproval, refreshApprovals,
    loadMemoryFiles, saveMemoryFile, deleteMemoryFile, resetMemoryFile,
    renameSession, togglePin, archiveSession, deleteSession,
    searchMessages, sendToMain,
    subscribeConsole, consoleStart, consoleInput, consoleResize, consoleClose,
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
