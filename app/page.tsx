'use client'

import { useCallback, useEffect, useRef, useState, type ClipboardEvent } from 'react'
import type { JobSnapshot } from '@cassia/shared'
import type { UserSchema } from '@insforge/sdk'
import { useCassia, type Attachment } from '@/lib/useCassia'
import { AUTH_ENABLED, insforge } from '@/lib/commercial/insforge'
import { setSocketToken } from '@/lib/commercial/authToken'
import { I18nProvider, LangToggle, useI18n } from '@/lib/i18n'
import { ThemeToggle } from '@/lib/theme'
import dynamic from 'next/dynamic'
const Insights = dynamic(() => import('@/components/Insights'), {ssr:false})
import { TaskList } from '@/components/TaskList'
import { Timeline } from '@/components/Timeline'
import { ComputerPanel } from '@/components/ComputerPanel'
import { SpaceView } from '@/components/SpaceView'
import { SchedulesPanel } from '@/components/SchedulesPanel'
import { RechargeModal } from '@/components/RechargeModal'
import { SiteFooter } from '@/components/SiteFooter'

/**
 * 开放模式（没配 InsForge env）直接进工作台，和鉴权引入前一样；
 * 启用后先过 AuthGate：OAuth 登录 → 取 accessToken → 工作台。
 */
export default function Page() {
  return (
    <I18nProvider>
      {AUTH_ENABLED ? <AuthGate /> : <Workspace />}
    </I18nProvider>
  )
}

function AuthGate() {
  const { t } = useI18n()
  const [user, setUser] = useState<UserSchema | null>(null)
  const [status, setStatus] = useState<'loading' | 'anon' | 'authed'>('loading')
  // 令牌过期后控制面会拒连，epoch+1 重挂载 Workspace 换新连接
  const [epoch, setEpoch] = useState(0)

  /**
   * 恢复/刷新会话。getCurrentUser 会自动等未完成的 OAuth 回调换票，
   * 也会用 httpOnly refresh cookie 恢复刷新后的登录态；拿到用户后再取
   * 一个 handshake 安全的 accessToken 交给控制面。
   */
  const loadSession = useCallback(async (): Promise<boolean> => {
    if (!insforge) return false
    const { data, error } = await insforge.auth.getCurrentUser()
    if (error || !data.user) return false
    const token = await insforge.getHttpClient().getValidAccessToken()
    if (!token) return false
    setSocketToken(token)
    setUser(data.user)
    return true
  }, [])

  useEffect(() => {
    void loadSession().then((ok) => setStatus(ok ? 'authed' : 'anon'))
  }, [loadSession])

  useEffect(() => {
    const onExpired = () =>
      void loadSession().then((ok) => {
        if (ok) setEpoch((n) => n + 1)
        else setStatus('anon')
      })
    window.addEventListener('cassia:unauthorized', onExpired)
    return () => window.removeEventListener('cassia:unauthorized', onExpired)
  }, [loadSession])

  if (status === 'loading') {
    return (
      <div className="login-page">
        <p className="dim">{t('login.loading')}</p>
      </div>
    )
  }
  if (status !== 'authed' || !user) return <Login />
  return (
    <Workspace
      key={epoch}
      user={{ name: user.profile?.name ?? user.email, image: user.profile?.avatar_url }}
      onSignOut={() => {
        setSocketToken(null)
        setUser(null)
        setStatus('anon')
        void insforge?.auth.signOut()
      }}
    />
  )
}

function Login() {
  const { t } = useI18n()
  const login = (provider: 'github' | 'google') => {
    // SDK 负责跳转；回来后 URL 带 insforge_code，getCurrentUser 自动换票
    void insforge?.auth.signInWithOAuth(provider, { redirectTo: window.location.origin })
  }
  return (
    <div className="login-page">
      <span className="login-lang">
        <ThemeToggle />
        <LangToggle />
      </span>
      <div className="login-card">
        <h1>Cassia</h1>
        <p className="dim">{t('login.tagline')}</p>
        <button className="login-btn" onClick={() => login('github')}>
          {t('login.github')}
        </button>
        <button className="login-btn" onClick={() => login('google')}>
          {t('login.google')}
        </button>
      </div>
      <SiteFooter />
    </div>
  )
}

interface PendingFile {
  id: number
  name: string
  size: number
  progress: number
  status: 'uploading' | 'done' | 'error'
  attachment?: Attachment
  error?: string
}

let nextFileId = 1

function Workspace({
  user,
  onSignOut,
}: {
  user?: { name?: string | null; image?: string | null }
  onSignOut?(): void
}) {
  const os = useCassia()
  const { t } = useI18n()
  const [draft, setDraft] = useState('')
  const [files, setFiles] = useState<PendingFile[]>([])
  const pickerRef = useRef<HTMLInputElement>(null)
  const composerRef = useRef<HTMLTextAreaElement>(null)

  /**
   * 移动端软键盘挤压处理（Stage 5）：visualViewport 收缩时把可视高度写进
   * --app-height，layout 高度跟随，终端/画面/输入框不被弹出的键盘顶飞。
   * 桌面浏览器 visualViewport 与窗口同高，写入无害。
   */
  useEffect(() => {
    const vv = window.visualViewport
    if (!vv) return
    const root = document.documentElement
    const onResize = () => {
      const h = Math.round(vv.height)
      // 仅在真的收缩/恢复时写，避免无谓的样式失效
      if (Math.abs((parseInt(root.style.getPropertyValue('--app-height')) || 0) - h) > 1) {
        root.style.setProperty('--app-height', `${h}px`)
      }
    }
    vv.addEventListener('resize', onResize)
    onResize()
    return () => vv.removeEventListener('resize', onResize)
  }, [])
  const [sendingToMain, setSendingToMain] = useState(false)
  const [summaryToast, setSummaryToast] = useState<{
    text: string
    mainSessionId?: string
    eventId?: string
    isError?: boolean
  } | null>(null)

  // ── 三栏布局：折叠态 + 两条可拖分隔条 ──
  // 列宽存在 .layout 的内联 CSS 变量里（--side-w / --right-w），
  // 默认值写在 globals.css，和改动前的比例完全一致；拖过才落 inline，
  // 双击分隔条 removeProperty 即还原。偏好持久化在 localStorage。
  const layoutRef = useRef<HTMLElement | null>(null)
  const [sideCollapsed, setSideCollapsed] = useState(false)
  const [rightCollapsed, setRightCollapsed] = useState(false)
  // 移动端（≤820px，规则在 globals.css 媒体查询）：单栏布局，
  // 会话列表 = 左抽屉，电脑面板 = 右抽屉，顶栏两个按钮切换
  const [mobileSide, setMobileSide] = useState(false)
  const [artifact, setArtifact] = useState<{ session: string; path: string }>()
  const showArtifact = useCallback((path: string) => {
    if (!os.sessionId) return
    setArtifact({ session: os.sessionId, path })
    setRightCollapsed(false)
    setMobileSide(false)
    if (matchMedia('(max-width: 820px), (hover: none)').matches) setMobilePc(true)
  }, [os.sessionId])
  useEffect(() => setArtifact(undefined), [os.sessionId])
  const [mobilePc, setMobilePc] = useState(false)
  /** 中栏视图模式：对话（默认）| 交互空间（Space）| 定时任务/Hook 管理器；右侧电脑面板始终常驻不卸载 */
  const [centerView, setCenterView] = useState<'chat' | 'space' | 'schedules' | 'insights'>('chat')

  useEffect(() => {
    const el = layoutRef.current
    if (!el) return
    try {
      const saved = JSON.parse(localStorage.getItem('cassia-layout') ?? '{}')
      if (saved.sideW) el.style.setProperty('--side-w', `${saved.sideW}px`)
      if (saved.rightW) el.style.setProperty('--right-w', `${saved.rightW}px`)
      if (saved.collapsed) setSideCollapsed(true)
      if (saved.rightCollapsed) setRightCollapsed(true)
    } catch { /* 没存过/存坏了就用默认布局 */ }
  }, [])

  const persistLayout = useCallback((collapsed = sideCollapsed, right = rightCollapsed) => {
    const el = layoutRef.current
    if (!el) return
    const num = (p: string) => parseInt(el.style.getPropertyValue(p)) || undefined
    try {
      localStorage.setItem('cassia-layout', JSON.stringify({
        sideW: num('--side-w'),
        rightW: num('--right-w'),
        collapsed,
        rightCollapsed: right,
      }))
    } catch { /* 隐私模式写不进就拉倒，布局照常工作 */ }
  }, [sideCollapsed, rightCollapsed])

  const toggleSide = () => {
    setSideCollapsed(!sideCollapsed)
    persistLayout(!sideCollapsed, rightCollapsed)
  }

  const toggleRight = () => {
    setRightCollapsed(!rightCollapsed)
    persistLayout(sideCollapsed, !rightCollapsed)
  }

  // 折叠后保留 xterm 和 VNC 实例，展开时重新测量可用宽度。
  useEffect(() => {
    const frame = requestAnimationFrame(() => window.dispatchEvent(new Event('resize')))
    return () => cancelAnimationFrame(frame)
  }, [sideCollapsed, rightCollapsed])

  /** 分隔条拖动。which='side' 拖左栏右缘；'right' 拖中栏右缘（即右栏左缘） */
  const startDrag = useCallback((which: 'side' | 'right') => {
    return (e: React.PointerEvent<HTMLButtonElement>) => {
      if (which === 'side' && sideCollapsed) return
      e.preventDefault()
      const el = layoutRef.current
      if (!el) return
      const target = e.currentTarget
      const rect = el.getBoundingClientRect()
      const prop = which === 'side' ? '--side-w' : '--right-w'
      const min = which === 'side' ? 180 : 300
      const max = which === 'side' ? 480 : Math.round(rect.width * 0.75)
      el.classList.add('dragging')
      target.setPointerCapture(e.pointerId)
      let raf = 0
      let lastFit = 0
      const onMove = (ev: PointerEvent) => {
        const w = Math.round(which === 'side' ? ev.clientX - rect.left : rect.right - ev.clientX)
        const clamped = Math.min(max, Math.max(min, w))
        if (raf) cancelAnimationFrame(raf)
        raf = requestAnimationFrame(() => el.style.setProperty(prop, `${clamped}px`))
        // xterm 的 fit 跟着 window resize 走 —— 拖动中节流触发
        const now = Date.now()
        if (now - lastFit > 120) {
          lastFit = now
          window.dispatchEvent(new Event('resize'))
        }
      }
      const onUp = () => {
        target.removeEventListener('pointermove', onMove)
        target.removeEventListener('pointerup', onUp)
        target.removeEventListener('pointercancel', onUp)
        if (raf) cancelAnimationFrame(raf)
        el.classList.remove('dragging')
        window.dispatchEvent(new Event('resize'))
        persistLayout()
      }
      target.addEventListener('pointermove', onMove)
      target.addEventListener('pointerup', onUp)
      target.addEventListener('pointercancel', onUp)
    }
  }, [sideCollapsed, persistLayout])

  /** 双击分隔条 → 该列恢复默认宽度 */
  const resetDrag = useCallback((which: 'side' | 'right') => {
    return () => {
      layoutRef.current?.style.removeProperty(which === 'side' ? '--side-w' : '--right-w')
      window.dispatchEvent(new Event('resize'))
      persistLayout()
    }
  }, [persistLayout])

  /** 键盘可调（role=separator）：←→ 每次 16px，Home 还原 */
  const nudgeDrag = useCallback((which: 'side' | 'right') => {
    return (e: React.KeyboardEvent<HTMLButtonElement>) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home') return
      e.preventDefault()
      const el = layoutRef.current
      if (!el || (which === 'side' && sideCollapsed)) return
      const prop = which === 'side' ? '--side-w' : '--right-w'
      if (e.key === 'Home') {
        el.style.removeProperty(prop)
      } else {
        const panel = el.querySelector(which === 'side' ? '.panel.tasks' : '.panel.computer')
        if (!panel) return
        const cur = Math.round(panel.getBoundingClientRect().width)
        const delta = (e.key === 'ArrowRight') === (which === 'side') ? 16 : -16
        const min = which === 'side' ? 180 : 300
        const max = which === 'side' ? 480 : Math.round(el.getBoundingClientRect().width * 0.75)
        el.style.setProperty(prop, `${Math.min(max, Math.max(min, cur + delta))}px`)
      }
      window.dispatchEvent(new Event('resize'))
      persistLayout()
    }
  }, [sideCollapsed, persistLayout])
  /** 支付跳回的提示（?checkout=success） */
  const [checkoutToast, setCheckoutToast] = useState(false)
  /** 会话加载失败提示（join ack null —— 后端抖动时不再无声卡住） */
  const [loadErrorToast, setLoadErrorToast] = useState(false)

  useEffect(() => {
    if (!os.loadError) return
    setLoadErrorToast(true)
    const timer = setTimeout(() => setLoadErrorToast(false), 5000)
    return () => clearTimeout(timer)
  }, [os.loadError])

  // 托管收银台支付成功后跳回首页带 ?checkout=success —— 提示一句然后抹掉参数；
  // 积分到账靠 webhook → wallet_update 推送，不在这里轮询
  useEffect(() => {
    if (!window.location.search.includes('checkout=success')) return
    setCheckoutToast(true)
    window.history.replaceState(null, '', window.location.pathname)
    const timer = setTimeout(() => setCheckoutToast(false), 6000)
    return () => clearTimeout(timer)
  }, [])

  const running = os.status === 'running' || !!os.activeJob
  const showJobBar = os.features.steerControlPlane !== false && running
  const readyAttachments = files.filter((f) => f.status === 'done' && f.attachment)
  const uploading = files.some((f) => f.status === 'uploading')
  const activeSession = os.sessions.find((s) => s.id === os.sessionId)
  const hasChatMessages = os.events.some((e) => e.type === 'chat')
  const showMainSide = os.features.mainSideChat && os.sessions.some((s) => s.kind === 'main')

  const focusComposer = useCallback(() => {
    requestAnimationFrame(() => composerRef.current?.focus())
  }, [])

  /** 一键新建旁聊 → 自动关闭移动端抽屉并直达输入框 */
  const handleNewSide = useCallback(() => {
    setMobileSide(false)
    setCenterView('chat')
    os.closeSpace()
    os.newSession(() => {
      focusComposer()
    })
  }, [os, focusComposer])

  const handleOpenSession = useCallback(
    (id: string, focusEventId?: string) => {
      setMobileSide(false)
      setCenterView('chat')
      os.closeSpace()
      os.openSession(id, focusEventId)
    },
    [os],
  )

  const handleOpenSpace = useCallback(
    (spaceId: string) => {
      setMobileSide(false)
      setCenterView('space')
      void os.openSpace(spaceId)
    },
    [os],
  )

  const handleOpenSchedules = useCallback(() => {
    setMobileSide(false)
    os.closeSpace()
    setCenterView('schedules')
    os.loadSchedules()
  }, [os])

  const handleNewSpacePrompt = useCallback(() => {
    setMobileSide(false)
    os.closeSpace()
    setCenterView('chat')
    setDraft('请帮我创建一个交互式待办/额度看板空间（Space），支持提交动作后由你执行并写回自动刷新。')
    focusComposer()
  }, [os, focusComposer])

  const handleOpenMainReport = useCallback(
    (eventId?: string) => {
      const main = os.sessions.find((s) => s.kind === 'main') ?? os.sessions[0]
      if (main) handleOpenSession(main.id, eventId)
    },
    [os.sessions, handleOpenSession],
  )

  /** 旁聊结论一键发回主聊天 */
  const handleSendToMain = useCallback(async () => {
    if (!activeSession || activeSession.kind !== 'side' || sendingToMain) return
    setSendingToMain(true)
    try {
      const res = await os.sendToMain(activeSession.id)
      if (res.ok && res.mainSessionId) {
        setSummaryToast({
          text: t('chat.sentToMainToast'),
          mainSessionId: res.mainSessionId,
          eventId: res.eventId,
        })
      } else {
        setSummaryToast({
          text: res.error ? `${t('chat.sendToMainFailed')}: ${res.error}` : t('chat.sendToMainFailed'),
          isError: true,
        })
      }
    } finally {
      setSendingToMain(false)
    }
  }, [activeSession, sendingToMain, os, t])

  useEffect(() => {
    if (!summaryToast) return
    const timer = setTimeout(() => setSummaryToast(null), 6500)
    return () => clearTimeout(timer)
  }, [summaryToast])

  const activeSessionLabel = activeSession
    ? activeSession.kind === 'main'
      ? activeSession.title === '主聊天' || activeSession.title === 'Main Chat'
        ? t('nav.mainChat')
        : activeSession.title
      : showMainSide && activeSession.title === '新任务'
        ? t('nav.untitledSide')
        : activeSession.title
    : ''

  function pick(selected: FileList | File[] | null) {
    if (!selected?.length) return
    for (const raw of Array.from(selected)) {
      const file = withMeaningfulName(raw)
      const id = nextFileId++
      setFiles((prev) => [...prev, { id, name: file.name, size: file.size, progress: 0, status: 'uploading' }])
      os.upload(file, (pct) =>
        setFiles((prev) => prev.map((f) => (f.id === id ? { ...f, progress: pct } : f))),
      ).then(
        (attachment) =>
          setFiles((prev) => prev.map((f) => (f.id === id ? { ...f, status: 'done', progress: 100, attachment } : f))),
        (e: Error) =>
          setFiles((prev) => prev.map((f) => (f.id === id ? { ...f, status: 'error', error: e.message } : f))),
      )
    }
  }

  /** 粘贴板里的图名字都是 image.png，重了谁也分不清 —— 按时间戳起个名 */
  function withMeaningfulName(file: File): File {
    if (file.name && !/^(image|blob|file)(\.|$)/i.test(file.name)) return file
    const ext = file.type.split('/')[1]?.replace('jpeg', 'jpg') || 'png'
    const ts = new Date().toLocaleString('zh-CN', { hour12: false }).replace(/[/: ]/g, '-')
    return new File([file], `${t('composer.pastedName')}-${ts}.${ext}`, { type: file.type })
  }

  /** 剪贴板有文件（截图/复制的图）时直接进上传队列；纯文本粘贴不受影响 */
  function onPaste(e: ClipboardEvent) {
    const pasted = Array.from(e.clipboardData?.files ?? [])
    if (!pasted.length) return
    e.preventDefault()
    pick(pasted)
  }

  function submit() {
    // 只有附件没有文字时，替用户说一句 —— 气泡和 prompt 都用它，不说悄悄话
    const text = draft.trim() || (readyAttachments.length ? t('composer.autoText') : '')
    if (!text || uploading) return
    const attachments = readyAttachments.map((f) => f.attachment!)
    // 任务跑着的时候发消息 = 插话干预，不是新任务；没有会话时 send 会自己建
    if (running) os.steer(text, attachments)
    else os.send(text, attachments)
    setDraft('')
    setFiles([])
  }

  return (
    <main
      ref={layoutRef}
      onTransitionEnd={(e) => {
        if (e.propertyName === 'grid-template-columns') window.dispatchEvent(new Event('resize'))
      }}
      className={
        ['layout',
          sideCollapsed && 'side-collapsed',
          (rightCollapsed || centerView === 'insights') && 'right-collapsed',
          mobileSide && 'm-side-open',
          mobilePc && 'm-pc-open',
        ].filter(Boolean).join(' ')
      }
    >
      <TaskList
        sessions={os.sessions}
        current={os.sessionId}
        connected={os.connected}
        mainSideChat={os.features.mainSideChat}
        spacesEnabled={os.features.spaces}
        schedulerEnabled={os.features.scheduler}
        spaces={os.spaces}
        activeSpaceId={centerView === 'space' ? os.activeSpace?.id ?? null : null}
        schedules={os.schedules}
        schedulesActive={centerView === 'schedules'}
        onOpen={(id) => handleOpenSession(id)}
        onOpenHit={(sid, eventId) => handleOpenSession(sid, eventId)}
        onOpenSpace={handleOpenSpace}
        onNewSpacePrompt={handleNewSpacePrompt}
        insightsActive={centerView === 'insights'}
        onInsights={os.features.insights ? () => {
          setMobileSide(false)
          os.closeSpace()
          setCenterView('insights')
        } : undefined}
        onOpenSchedules={handleOpenSchedules}
        onNew={handleNewSide}
        onRename={os.renameSession}
        onPin={os.togglePin}
        onArchive={os.archiveSession}
        onDelete={os.deleteSession}
        onSearch={os.searchMessages}
        user={user}
        onSignOut={onSignOut}
        balance={os.wallet?.balance}
        sessionCredits={os.sessionCredits}
        onTopUp={() => os.setRechargeOpen(true)}
        onCollapse={toggleSide}
        gutter={
          <button
            className="gutter"
            aria-label={t('nav.collapse')}
            role="separator"
            aria-orientation="vertical"
            onPointerDown={startDrag('side')}
            onDoubleClick={resetDrag('side')}
            onKeyDown={nudgeDrag('side')}
          />
        }
      />

      {sideCollapsed && (
        <button className="side-expand" onClick={toggleSide} title={t('nav.expand')}>
          »
        </button>
      )}

      <div className="panel center">
        <div className="mobile-bar">
          <button
            className={mobileSide ? 'mb-btn on' : 'mb-btn'}
            onClick={() => {
              setMobileSide((v) => !v)
              setMobilePc(false)
            }}
            title={t('mobile.sessions')}
          >
            ☰
          </button>
          <span className="mb-brand">
            {centerView === 'insights' ? 'Insights' : centerView === 'space' && os.activeSpace
              ? os.activeSpace.title
              : centerView === 'schedules'
                ? t('schedules.nav')
                : activeSessionLabel
                  ? activeSessionLabel
                  : 'Cassia'}{' '}
            <i className={os.connected ? 'led on' : 'led'} title={os.connected ? t('nav.connected') : t('nav.disconnected')} />
          </span>
          <button
            className={mobilePc ? 'mb-btn on' : 'mb-btn'}
            onClick={() => {
              setMobilePc((v) => !v)
              setMobileSide(false)
            }}
            title={t('mobile.computer')}
          >
            🖥️
          </button>
        </div>

        {centerView === 'insights' ? (
          <Insights learning={os.features.learning} getSocket={os.getSocket} sessions={os.sessions} onOpen={handleOpenSession}
            back={() => setCenterView('chat')} />
        ) : centerView === 'space' && os.activeSpace ? (
          <SpaceView
            space={os.activeSpace}
            runs={os.activeSpaceRuns}
            onBack={() => {
              os.closeSpace()
              setCenterView('chat')
            }}
            onRefresh={os.refreshActiveSpace}
            onDelete={os.deleteSpace}
            onSubmitAction={os.submitSpaceAction}
            onPatchData={os.patchSpaceData}
          />
        ) : centerView === 'schedules' ? (
          <SchedulesPanel
            tasks={os.schedules}
            runs={os.scheduleRuns}
            onBack={() => setCenterView('chat')}
            onRefresh={os.loadSchedules}
            onCreate={os.createSchedule}
            onUpdate={os.updateSchedule}
            onDelete={os.deleteSchedule}
            onRunNow={os.runScheduleNow}
            onOpenMainReport={handleOpenMainReport}
          />
        ) : (
          <>
        {showMainSide && activeSession && (
          <div className="session-bar" data-session-bar-kind={activeSession.kind ?? 'side'}>
            <span className={`kind-pill ${activeSession.kind === 'main' ? 'main' : 'side'}`}>
              {activeSession.kind === 'main' ? `✦ ${t('nav.kindMain')}` : `↳ ${t('nav.kindSide')}`}
            </span>
            <span className="session-bar-title" title={activeSessionLabel}>
              {activeSessionLabel}
            </span>
            {activeSession.archived && (
              <span className="session-bar-archived">
                <span className="hit-archived">{t('nav.archivedBadge')}</span>
                <button
                  className="session-bar-btn"
                  onClick={() => os.archiveSession(activeSession.id, false)}
                >
                  ↩ {t('nav.unarchive')}
                </button>
              </span>
            )}
            {activeSession.kind === 'side' && (
              <button
                className="send-main-btn"
                data-action="send-to-main"
                onClick={() => void handleSendToMain()}
                disabled={sendingToMain || !hasChatMessages}
                title={t('chat.sendToMainTitle')}
              >
                ↗ {sendingToMain ? t('chat.sendingToMain') : t('chat.sendToMain')}
              </button>
            )}
          </div>
        )}

        {showMainSide && activeSession?.archived && (
          <div className="archived-banner">
            <span>{t('chat.archivedHint')}</span>
          </div>
        )}

        <div className="panel-body">
          <Timeline
            onPreview={showArtifact}
            events={os.events}
            sessionId={os.sessionId}
            highlightEventId={os.highlightEventId}
            onClearHighlight={os.clearHighlight}
            onOpenSession={(sid) => os.openSession(sid)}
            onDecideApproval={os.decideApproval}
          />
        </div>
        {showJobBar && (
          <RunningJobBar
            job={os.activeJob}
            onFocusSteer={focusComposer}
            onStop={os.abort}
          />
        )}
        <div className={running ? 'composer steering' : 'composer'}>
          {files.length > 0 && (
            <div className="chips">
              {files.map((f) => (
                <span className={`chip ${f.status}`} key={f.id} title={f.error ?? f.name}>
                  {f.status === 'uploading' && <span className="chip-spin" />}
                  {f.name}
                  {f.status === 'uploading' && <span className="dim"> {f.progress}%</span>}
                  {f.status === 'error' && <span className="chip-err"> {t('composer.failed')}</span>}
                  <button
                    className="chip-x"
                    onClick={() => setFiles((prev) => prev.filter((x) => x.id !== f.id))}
                    title={t('composer.remove')}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}
          <textarea
            ref={composerRef}
            value={draft}
            placeholder={
              running ? t('composer.steerPlaceholder') : t('composer.goalPlaceholder')
            }
            onChange={(e) => setDraft(e.target.value)}
            onPaste={onPaste}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                submit()
              }
            }}
          />
          <div className="composer-actions">
            <input
              ref={pickerRef}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                pick(e.target.files)
                e.target.value = ''
              }}
            />
            <button
              className="attach"
              onClick={() => pickerRef.current?.click()}
              disabled={!os.sessionId}
              title={t('composer.attachTitle')}
            >
              📎
            </button>
            {running && (
              <button className="ghost" onClick={os.abort}>
                {t('composer.stop')}
              </button>
            )}
            <button
              className="send"
              onClick={submit}
              disabled={uploading || (!draft.trim() && !readyAttachments.length)}
            >
              {running ? t('composer.steer') : t('composer.send')}
            </button>
          </div>
        </div>
          </>
        )}
        <button
          className="gutter"
          hidden={rightCollapsed}
          aria-label="Resize panels"
          role="separator"
          aria-orientation="vertical"
          onPointerDown={startDrag('right')}
          onDoubleClick={resetDrag('right')}
          onKeyDown={nudgeDrag('right')}
        />
      </div>

      <ComputerPanel
        artifact={artifact?.session === os.sessionId ? artifact : undefined}
        onPreview={showArtifact}
        onDismiss={()=>setArtifact(undefined)}
        events={os.events}
        sessionId={os.sessionId}
        sandboxShared={activeSession?.sandboxShared ?? os.features.sharedSandbox}
        stickySharedSandbox={os.stickySharedSandbox}
        onClose={() => setMobilePc(false)}
        onCollapse={toggleRight}
        memoryFilesEnabled={os.features.memoryFiles}
        approvalGateEnabled={os.features.approvalGate}
        logs={os.logs}
        loadLogs={os.loadLogs}
        promptPipelineEnabled={os.features.promptPipeline}
        loadPromptAssembly={os.loadPromptAssembly}
        listMemoryVersions={os.listMemoryVersions}
        readMemoryVersion={os.readMemoryVersion}
        rollbackMemoryVersion={os.rollbackMemoryVersion}
        usageSummary={os.usageSummary}
        loadUsageSummary={os.loadUsageSummary}
        vaultSecrets={os.vaultSecrets}
        loadVault={os.loadVault}
        saveVaultSecret={os.saveVaultSecret}
        deleteVaultSecret={os.deleteVaultSecret}
        memoryFiles={os.memoryFiles}
        memoryRevision={os.memoryRevision}
        loadMemoryFiles={os.loadMemoryFiles}
        saveMemoryFile={os.saveMemoryFile}
        deleteMemoryFile={os.deleteMemoryFile}
        resetMemoryFile={os.resetMemoryFile}
        approvalAudits={os.approvalAudits}
        pendingApprovalCount={os.pendingApprovalCount}
        refreshApprovals={os.refreshApprovals}
        subscribeConsole={os.subscribeConsole}
        consoleStart={os.consoleStart}
        consoleInput={os.consoleInput}
        consoleResize={os.consoleResize}
        consoleClose={os.consoleClose}
      />

      {rightCollapsed && centerView !== 'insights' && (
        <button
          className="side-expand pc-expand"
          title={t('nav.expandComputer')}
          aria-label={t('nav.expandComputer')}
          aria-controls="computer-panel"
          onClick={toggleRight}
        >
          «
        </button>
      )}

      {checkoutToast && <div className="toast">{t('recharge.successToast')}</div>}
      {loadErrorToast && <div className="toast">{t('error.loadSession')}</div>}
      {summaryToast && (
        <div className={summaryToast.isError ? 'toast toast-err' : 'toast'} role="status">
          <span>{summaryToast.text}</span>
          {summaryToast.mainSessionId && (
            <button
              className="toast-action"
              onClick={() => {
                os.openSession(summaryToast.mainSessionId!, summaryToast.eventId)
                setSummaryToast(null)
              }}
            >
              {t('chat.viewMain')} →
            </button>
          )}
        </div>
      )}
      {(mobileSide || mobilePc) && (
        <div
          className="drawer-backdrop"
          onClick={() => {
            setMobileSide(false)
            setMobilePc(false)
          }}
        />
      )}
      {os.wallet && (
        <RechargeModal
          wallet={os.wallet}
          open={os.rechargeOpen}
          onClose={() => os.setRechargeOpen(false)}
          createCheckout={os.createCheckout}
        />
      )}
    </main>
  )
}

/**
 * 运行中作业状态条（Stage 3 插话控制面）：
 * 显示作业 ID、当前阶段/工具、已运行时长、可中断提示，并提供「插话」与即时「停止」入口。
 */
function RunningJobBar({
  job,
  onFocusSteer,
  onStop,
}: {
  job: JobSnapshot | null
  onFocusSteer(): void
  onStop(): void
}) {
  const { t } = useI18n()
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [job?.jobId])

  const status = job?.status ?? 'running'
  const elapsedSec = job ? Math.max(0, Math.floor((now - job.startedAt) / 1000)) : 0
  const statusLabel =
    status === 'awaiting_approval'
      ? t('job.awaitingApproval')
      : status === 'steering'
        ? t('job.steering')
        : status === 'stopping'
          ? t('job.stopping')
          : status === 'queued'
            ? t('job.queued')
            : t('job.running')

  return (
    <div
      className={`job-bar status-${status}`}
      data-job-bar="1"
      data-job-id={job?.jobId ?? ''}
      data-job-status={status}
    >
      <span className={`job-dot ${status}`} />
      <span className="job-status-label">{statusLabel}</span>
      {job && (
        <span className="job-id-pill" title={job.jobId}>
          #{job.jobId.slice(0, 6)}
        </span>
      )}
      <span className="job-phase" title={job?.currentTool ?? job?.phase ?? ''}>
        {job?.currentTool ? job.currentTool : job?.phase || t('job.interruptible')}
      </span>
      {job && job.steerCount > 0 && (
        <span className="job-steer-count">
          ↳ {job.steerCount} {t('job.steeredCount')}
        </span>
      )}
      {job && <span className="job-elapsed dim">{elapsedSec}s</span>}
      <div className="job-bar-actions">
        <button
          className="job-btn steer"
          data-action="job-steer"
          onClick={onFocusSteer}
          disabled={status === 'stopping'}
        >
          ↳ {t('job.steerBtn')}
        </button>
        <button
          className="job-btn stop"
          data-action="job-stop"
          onClick={onStop}
          disabled={status === 'stopping'}
        >
          ■ {status === 'stopping' ? t('job.stopping') : t('job.stopBtn')}
        </button>
      </div>
    </div>
  )
}
