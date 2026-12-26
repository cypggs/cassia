'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { io, type Socket } from 'socket.io-client'
import type {
  AgentEvent,
  ChatEvent,
  EventEnvelope,
  JoinSessionAck,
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

/**
 * 前端的全部状态都在这里。
 *
 * 事件按 id upsert，不是无脑 push —— assistant 的流式消息和同一次工具调用的
 * 多次进展都复用同一个 id，靠覆盖而不是追加来更新。这样即使事件重复投递
 * 或乱序到达，最终态也是对的。
 *
 * `lastMessageId` 是续传游标：断线重连时报给服务端，只补差集。
 *
 * 共享沙箱模式下保留 `stickySharedSandbox`：切换 session 时 events 短暂清空
 * 等待 join_session ack，但不把共享桌面 vncUrl 清空，避免重建 VNC 连接。
 */
export function useCassia() {
  const { t } = useI18n()
  const socketRef = useRef<Socket | null>(null)
  const [connected, setConnected] = useState(false)
  const [features, setFeatures] = useState<ServerFeatures>({
    sharedSandbox: true,
    mainSideChat: true,
  })
  const [sessions, setSessions] = useState<SessionSummary[]>([])
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [events, setEvents] = useState<AgentEvent[]>([])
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
      for (const e of incoming) {
        if (e.noPersistent !== true) lastIdRef.current = e.id
      }
      setEvents((prev) => {
        const byId = new Map(prev.map((e) => [e.id, e] as const))
        for (const e of incoming) byId.set(e.id, e)
        return [...byId.values()].sort((a, b) => a.timestamp - b.timestamp)
      })
      // 会话列表只在标题/状态可能变化时刷新 —— 终端增量每秒好几条，
      // 跟着一起刷会把控制面打满。
      if (incoming.some((e) => e.type === 'statusUpdate' || e.type === 'chat')) {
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
      setHighlightEventId(focusEventId ?? null)
      lastIdRef.current = undefined
      s.emit('join_session', { sessionId: id }, (ack: JoinSessionAck | null) => {
        if (ack) applyEvents(ack.events)
        else setLoadError((n) => n + 1)
      })
    },
    [applyEvents],
  )

  useEffect(() => {
    // 令牌从模块级存放点读（AuthGate 在挂载前已写好；开放模式为 null）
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
        // 主聊/旁聊模式下首次进入工作台默认直达唯一主聊天
        if (!currentSessionRef.current) {
          const main = sorted.find((x) => x.kind === 'main')
          if (main) openSession(main.id)
        }
      })
      // 重连：带游标回来，服务端只补差集
      const sid = currentSessionRef.current
      if (sid) {
        s.emit(
          'join_session',
          { sessionId: sid, lastMessageId: lastIdRef.current },
          (ack: JoinSessionAck | null) => ack && applyEvents(ack.events),
        )
      }
    })
    s.on('disconnect', () => setConnected(false))
    // 令牌过期的唯一表现就是连不上 —— 通知 AuthGate 重取令牌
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
    // 会话被删（本端或其它端）：从列表抹掉；正好是当前会话则优先退回主聊天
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
          lastIdRef.current = undefined
        }
      }
    })
    // Console（用户独立 shell）的原始字节 —— 瞬时流，绝不进 applyEvents/
    // 持久化，只转给已订阅的视图（ConsoleView 挂载期间）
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
      // 列表/视图的清理由服务端广播的 session_deleted 统一做（本端异端一致），
      // ack 兜底刷新列表确保删非当前会话时也立刻生效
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
      // 主聊/旁聊模式下无选中会话时优先落主聊天；否则按旧版发送即新建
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

  /** 任务跑着的时候插话 */
  const steer = useCallback((text: string, attachments?: Attachment[]) => {
    const sid = currentSessionRef.current
    if (!sid || !text.trim()) return
    socketRef.current?.emit('steer', { sessionId: sid, text, attachments })
  }, [])

  /**
   * 上传附件到当前会话的沙箱（uploads/ 下）。返回的元数据随下一条消息发出，
   * 控制面会在 prompt 里告诉 Agent 文件在哪。
   * 用 XHR 不用 fetch —— fetch 拿不到上传进度。
   */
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

  // ── Console：用户独立 shell。订阅是 listener set（ConsoleView 挂载期间
  // 注册），发送方法直接透传 sessionId（切换会话时视图自己会 close 旧的）。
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

  // 钱包/充值是可选商业模块(lib/commercial/useWallet.ts),这里只组合
  const getSocket = useCallback(() => socketRef.current, [])
  const { wallet, rechargeOpen, setRechargeOpen, createCheckout, refreshWallet } =
    useWallet(getSocket, connected)

  const status = derivedStatus(events)

  /** 当前会话累计消耗（积分快照之和）—— 任务行/时间线共用一个数 */
  const sessionCredits = events.reduce(
    (sum, e) => (e.type === 'usageReport' ? sum + (e.credits ?? 0) : sum),
    0,
  )

  const clearHighlight = useCallback(() => setHighlightEventId(null), [])

  return {
    connected, features, sessions, sessionId, events, status,
    stickySharedSandbox, highlightEventId, clearHighlight,
    newSession, openSession, send, steer, abort, upload,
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
