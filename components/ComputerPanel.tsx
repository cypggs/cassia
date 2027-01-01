'use client'

import { tryPreview } from './filePreview'
import { Artifact } from './Artifact'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  AgentEvent,
  ApprovalAuditRecord,
  LogLine,
  MemoryFileEntry,
  MemoryFileName,
  SandboxUpdateEvent,
  TerminalDetail,
  TextEditorDetail,
  ToolUsedEvent,
} from '@cassia/shared'
import { SOCKET_URL, type UsageRecordItem, type UsageSummary, type VaultSecretMeta } from '@/lib/useCassia'
import { authHeaders, downloadSessionFile } from '@/lib/commercial/authToken'
import { useI18n, type I18nKey } from '@/lib/i18n'
import { ApprovalAuditView, MemoryView, type MemoryVersionMeta } from './MemoryPanel'
import { PromptView, type PromptAssemblyViewModel } from './PromptPanel'

/**
 * 右侧：Agent 的计算环境。
 *
 * 终端不是「把日志排版成终端的样子」，而是把 runtime 送来的字节流原样喂进
 * xterm.js —— 事件里的 ANSI 转义序列是保留的，颜色、光标、进度条都能正常工作。
 * 这是「真终端」和「假终端」的分界线。
 *
 * 画面 tab 用 sandboxUpdate 里的 vncUrl 连接桌面。
 * 画面排第一个：看到 Agent 亲手操作浏览器是这个产品最直观的情绪价值。
 */

const primaryTabs = ['screen', 'terminal', 'console', 'files'] as const
const extraTabs = ['prompt', 'memory', 'audit', 'logs', 'cost', 'vault'] as const
type Tab = typeof primaryTabs[number] | typeof extraTabs[number]

export interface ConsoleOps {
  subscribeConsole: (onData: (data: string) => void, onExit?: () => void) => () => void
  consoleStart: (sessionId: string, cols: number, rows: number) => void
  consoleInput: (sessionId: string, data: string) => void
  consoleResize: (sessionId: string, cols: number, rows: number) => void
  consoleClose: (sessionId: string) => void
}

/** Stage 5 沙箱日志：快照拉取 + 实时推送累积（useCassia 持有） */
export interface LogsOps {
  logs: LogLine[]
  loadLogs: (sessionId: string, limit?: number) => Promise<LogLine[]>
}

/** Stage 6 生效 Prompt 查看器 + L1 版本历史（useCassia 持有） */
export interface PromptOps {
  promptPipelineEnabled?: boolean
  loadPromptAssembly: (sessionId: string) => Promise<PromptAssemblyViewModel | null>
  upgradeSandbox?: (sessionId: string) => Promise<{ ok: boolean; error?: string } | null>
  rollbackSandbox?: (sessionId: string) => Promise<{ ok: boolean; error?: string } | null>
  listMemoryVersions: (name: MemoryFileName) => Promise<{ ok: boolean; versions?: MemoryVersionMeta[]; error?: string }>
  readMemoryVersion: (name: MemoryFileName, versionId: string) => Promise<{ ok: boolean; content?: string; error?: string }>
  rollbackMemoryVersion: (name: MemoryFileName, versionId: string) => Promise<{ ok: boolean; error?: string }>
}

/** Stage 5 成本看板（useCassia 持有） */
export interface CostOps {
  usageSummary: UsageSummary | null
  loadUsageSummary: () => Promise<UsageSummary | null>
}

/** Stage 5 凭据保险箱（useCassia 持有） */
export interface VaultOps {
  vaultSecrets: VaultSecretMeta[]
  loadVault: () => Promise<VaultSecretMeta[]>
  saveVaultSecret: (name: string, value: string) => Promise<{ ok: boolean; error?: string }>
  deleteVaultSecret: (name: string) => Promise<boolean>
}

export interface Stage3PanelOps {
  memoryFilesEnabled?: boolean
  approvalGateEnabled?: boolean
  memoryFiles: MemoryFileEntry[]
  memoryRevision: number
  loadMemoryFiles: () => Promise<{ ok: boolean; files?: MemoryFileEntry[]; error?: string }>
  saveMemoryFile: (name: MemoryFileName, content: string) => Promise<{ ok: boolean; file?: MemoryFileEntry; error?: string }>
  deleteMemoryFile: (name: MemoryFileName) => Promise<{ ok: boolean; error?: string }>
  resetMemoryFile: (name: MemoryFileName) => Promise<{ ok: boolean; file?: MemoryFileEntry; error?: string }>
  approvalAudits: ApprovalAuditRecord[]
  pendingApprovalCount: number
  refreshApprovals: (sessionOnly?: boolean) => void
}

export function ComputerPanel({
  artifact, onPreview, onDismiss,
  events,
  sessionId,
  sandboxShared,
  stickySharedSandbox,
  onClose,
  onCollapse,
  memoryFilesEnabled,
  approvalGateEnabled,
  memoryFiles,
  memoryRevision,
  loadMemoryFiles,
  saveMemoryFile,
  deleteMemoryFile,
  resetMemoryFile,
  approvalAudits,
  pendingApprovalCount,
  refreshApprovals,
  logs,
  loadLogs,
  promptPipelineEnabled,
  loadPromptAssembly,
  upgradeSandbox,
  rollbackSandbox,
  listMemoryVersions,
  readMemoryVersion,
  rollbackMemoryVersion,
  usageSummary,
  loadUsageSummary,
  vaultSecrets,
  loadVault,
  saveVaultSecret,
  deleteVaultSecret,
  ...consoleOps
}: {
  events: AgentEvent[]
  sessionId: string | null
  sandboxShared?: boolean
  stickySharedSandbox?: SandboxUpdateEvent | null
  onClose?(): void
  artifact?: {path:string}
  onPreview(path:string):void
  onDismiss():void
  onCollapse(): void
} & ConsoleOps & Stage3PanelOps & LogsOps & CostOps & VaultOps & PromptOps) {
  const { t } = useI18n()
  const [selected, setTab] = useState<Tab>('screen')
  useEffect(() => { if (artifact) setTab('files') }, [artifact])
  const [moreOpen, setMoreOpen] = useState(false)
  const moreRef = useRef<HTMLDivElement>(null)
  const moreButton = useRef<HTMLButtonElement>(null)
  const enabled = (key: Tab) => {
    if (key === 'prompt') return promptPipelineEnabled !== false
    if (key === 'memory') return memoryFilesEnabled !== false
    if (key === 'audit') return approvalGateEnabled !== false
    return true
  }
  const tab = enabled(selected) ? selected : 'screen'
  const extraActive = extraTabs.some((key) => key === tab)
  const pending = enabled('audit') && pendingApprovalCount > 0
  const moreLabel = extraActive ? t(`tab.${tab}`) : t('tab.more')

  useEffect(() => {
    if (!moreOpen) return
    const dismiss = (e: Event) => {
      if (!moreRef.current?.contains(e.target as Node)) setMoreOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      setMoreOpen(false)
      moreButton.current?.focus()
    }
    document.addEventListener('pointerdown', dismiss)
    document.addEventListener('focusin', dismiss)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', dismiss)
      document.removeEventListener('focusin', dismiss)
      document.removeEventListener('keydown', onKey)
    }
  }, [moreOpen])

  const selectExtra = (key: Tab) => {
    setTab(key)
    setMoreOpen(false)
    moreButton.current?.focus()
    if (key === 'audit') refreshApprovals(false)
  }
  const eventSandbox = lastSandboxUpdate(events)
  const isShared = eventSandbox?.shared ?? sandboxShared ?? stickySharedSandbox?.shared ?? false
  // 共享沙箱模式下切换 session 时 events 短暂清空等待 join_session ack，
  // 用 stickySharedSandbox 稳住同一个 vncUrl，确保 VNC 视图绝不卸载重连。
  const sandbox = eventSandbox ?? (isShared ? stickySharedSandbox ?? undefined : undefined)

  return (
    <div className="panel computer" id="computer-panel">
      <div className="panel-head">
        <div className="tabs">
          {primaryTabs.map((key) => (
            <button
              key={key}
              className={tab === key ? 'tab on' : 'tab'}
              data-tab={key}
              aria-pressed={tab === key}
              onClick={() => setTab(key)}
            >
              {t(`tab.${key}`)}
            </button>
          ))}
        </div>
        <div className="pc-more" ref={moreRef}>
          <button
            ref={moreButton}
            className={extraActive || moreOpen ? 'tab pc-more-toggle on' : 'tab pc-more-toggle'}
            aria-expanded={moreOpen}
            aria-controls="computer-extras"
            aria-label={extraActive ? t('tab.more') + ' · ' + moreLabel : moreLabel}
            title={moreLabel}
            onClick={() => setMoreOpen((open) => !open)}
          >
            <span className="pc-more-label">{moreLabel}</span>
            <span className="pc-more-icon" aria-hidden="true">•••</span>
            <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
              <path d="m3 4.5 3 3 3-3" stroke="currentColor" strokeWidth="1.5" fill="none" />
            </svg>
            {pending && <span className="tab-badge">{pendingApprovalCount}</span>}
          </button>
          <div id="computer-extras" className="pc-more-list" hidden={!moreOpen}>
            {extraTabs.filter(enabled).map((key) => (
              <button
                key={key}
                data-tab={key}
                aria-pressed={tab === key}
                onClick={() => selectExtra(key)}
              >
                {t(`tab.${key}`)}
                {key === 'audit' && pending && <span className="tab-badge">{pendingApprovalCount}</span>}
                {tab === key && <span aria-hidden="true">✓</span>}
              </button>
            ))}
          </div>
        </div>
        {onClose && (
          <button className="pc-close" onClick={onClose} title={t('mobile.close')}>
            ✕
          </button>
        )}
        <div className="sandbox-meta">
          {isShared && (
            <span className="sandbox-badge" title={t('screen.sharedBadgeTitle')}>
              🖥 {t('screen.sharedBadge')}
            </span>
          )}
          {sandbox && (
            <span className="sandbox-id" title={t('screen.sandboxId')}>
              {sandbox.sandboxId}
            </span>
          )}
        </div>
        <button
          className="side-toggle pc-toggle"
          aria-label={t('nav.collapseComputer')}
          title={t('nav.collapseComputer')}
          aria-controls="computer-panel"
          onClick={onCollapse}
        >
          »
        </button>
      </div>

      {/*
        视图都常驻，只切显隐 —— 不能用条件渲染换掉其中一个。
        换掉的代价有两处，都很实：终端那边，xterm 是异步 import 的，
        重建时 events 往往已经不再变化，写入 effect 再也不触发，
        用户切回来看到的是空白；画面那边，每切一次 tab 就把 VNC
        连接拆了重连，几秒黑屏。
      */}
      <div className="panel-body">
        <div className={tab === 'screen' ? 'view' : 'view off'}>
          <ScreenView vncUrl={sandbox?.vncUrl} status={sandbox?.status} />
        </div>
        <div className={tab === 'terminal' ? 'view' : 'view off'}>
          <TerminalView events={events} sessionId={sessionId} active={tab === 'terminal'} />
        </div>
        <div className={tab === 'console' ? 'view' : 'view off'}>
          <ConsoleView sessionId={sessionId} active={tab === 'console'} shared={isShared} {...consoleOps} />
        </div>
        <div className={tab === 'files' ? 'view' : 'view off'}>
          <div hidden={!!artifact} style={{height:'100%'}}><FilesView key={sessionId} onPreview={onPreview} events={events} sessionId={sessionId} shared={isShared} /></div>
          {artifact && sessionId && tab==='files' && <Artifact key={sessionId+':'+artifact.path} sessionId={sessionId} path={artifact.path} close={onDismiss}/>}
        </div>
        {memoryFilesEnabled !== false && (
          <div className={tab === 'memory' ? 'view' : 'view off'}>
            <MemoryView
              active={tab === 'memory'}
              files={memoryFiles}
              revision={memoryRevision}
              onLoad={loadMemoryFiles}
              onSave={saveMemoryFile}
              onDelete={deleteMemoryFile}
              onReset={resetMemoryFile}
              onListVersions={listMemoryVersions}
              onReadVersion={readMemoryVersion}
              onRollback={rollbackMemoryVersion}
            />
          </div>
        )}
        {approvalGateEnabled !== false && (
          <div className={tab === 'audit' ? 'view' : 'view off'}>
            <ApprovalAuditView
              audits={approvalAudits}
              sessionId={sessionId}
              onRefresh={refreshApprovals}
            />
          </div>
        )}
        {promptPipelineEnabled !== false && (
          <div className={tab === 'prompt' ? 'view' : 'view off'}>
            <PromptView
              active={tab === 'prompt'}
              sessionId={sessionId}
              pipelineEnabled={promptPipelineEnabled}
              onLoad={loadPromptAssembly}
              onUpgrade={upgradeSandbox}
              onRollback={rollbackSandbox}
            />
          </div>
        )}
        <div className={tab === 'logs' ? 'view' : 'view off'}>
          <LogsView logs={logs} sessionId={sessionId} active={tab === 'logs'} onRefresh={() => sessionId && loadLogs(sessionId)} />
        </div>
        <div className={tab === 'cost' ? 'view' : 'view off'}>
          <CostView summary={usageSummary} active={tab === 'cost'} onRefresh={() => loadUsageSummary()} />
        </div>
        <div className={tab === 'vault' ? 'view' : 'view off'}>
          <VaultView
            secrets={vaultSecrets}
            active={tab === 'vault'}
            onRefresh={() => loadVault()}
            onSave={saveVaultSecret}
            onDelete={deleteVaultSecret}
          />
        </div>
      </div>
    </div>
  )
}

function lastSandboxUpdate(events: AgentEvent[]) {
  // 状态取最新一条，但 vncUrl/webRTCUrl 要取「最后一条带地址的」——
  // 沙箱暂停时发的 sandboxUpdate 只有状态没有地址（paused 的机器没有
  // 可连的端口），直接用最新一条会把地址冲掉，画面面板误显示
  // 「本次运行没有图形环境」（线上踩过）。
  let latest: SandboxUpdateEvent | undefined
  let withUrls: SandboxUpdateEvent | undefined
  for (let i = events.length - 1; i >= 0 && (!latest || !withUrls); i--) {
    const e = events[i]
    if (e.type !== 'sandboxUpdate') continue
    if (!latest) latest = e
    if (latest.sandboxId !== e.sandboxId) break // 换实例后不能回退到旧桌面
    if (!withUrls && (e.vncUrl || e.webRTCUrl)) withUrls = e
  }
  if (!latest) return undefined
  return { ...latest, vncUrl: withUrls?.vncUrl, webRTCUrl: withUrls?.webRTCUrl }
}

function TerminalView({
  events,
  sessionId,
  active,
}: {
  events: AgentEvent[]
  sessionId: string | null
  active: boolean
}) {
  const hostRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<{ write(s: string): void; reset(): void; dispose(): void } | null>(null)
  const fitRef = useRef<{ fit(): void } | null>(null)
  /**
   * xterm 是异步 import 的，就绪与否必须是 state 不能只是 ref ——
   * 用 ref 的话，events 在终端就绪前就到齐的情况下不会有任何东西触发重渲染，
   * 那批事件就永远写不进去了。
   */
  const [ready, setReady] = useState(false)
  /** 已写入终端的事件 id —— 事件会因 upsert 重放，写过的不能再写 */
  const writtenRef = useRef(new Set<string>())
  /** 已回显过命令行的 actionId */
  const echoedRef = useRef(new Set<string>())
  const { t } = useI18n()

  useEffect(() => {
    let disposed = false
    let fit: { fit(): void } | null = null

    ;(async () => {
      const [{ Terminal }, { FitAddon }] = await Promise.all([
        import('@xterm/xterm'),
        import('@xterm/addon-fit'),
      ])
      if (disposed || !hostRef.current) return

      const term = new Terminal({
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        fontSize: 12.5,
        lineHeight: 1.35,
        convertEol: true,
        cursorBlink: false,
        theme: {
          background: '#0e1116',
          foreground: '#c9d1d9',
          selectionBackground: '#264f78',
        },
      })
      const fitAddon = new FitAddon()
      term.loadAddon(fitAddon)
      term.open(hostRef.current)
      fitAddon.fit()
      fit = fitAddon
      fitRef.current = fitAddon
      termRef.current = term as unknown as typeof termRef.current
      term.write(`\x1b[90m${t('terminal.waiting')}\x1b[0m\r\n`)
      setReady(true)
    })()

    const onResize = () => fit?.fit()
    window.addEventListener('resize', onResize)
    return () => {
      disposed = true
      window.removeEventListener('resize', onResize)
      termRef.current?.dispose()
      termRef.current = null
      fitRef.current = null
    }
    // 提示语只在终端初建时写一次，语言切换不回溯（它已是终端历史的一行）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 隐藏时容器尺寸是 0，那会儿 fit() 会把终端算成 0 列。
  // 等它重新可见了再量一次。
  useEffect(() => {
    if (active) fitRef.current?.fit()
  }, [active])

  // 切换会话 → 清屏重来
  useEffect(() => {
    writtenRef.current.clear()
    echoedRef.current.clear()
    termRef.current?.reset()
  }, [sessionId])

  useEffect(() => {
    const term = termRef.current
    if (!term) return
    for (const e of events) {
      if (e.type !== 'toolUsed') continue
      const t = terminalDetail(e)
      if (!t) continue
      if (writtenRef.current.has(e.id)) continue
      writtenRef.current.add(e.id)

      // pi 不给提示符，这里补一个，让命令和输出在视觉上分得开
      if (t.command && !echoedRef.current.has(e.actionId)) {
        echoedRef.current.add(e.actionId)
        term.write(`\x1b[32mubuntu@sandbox\x1b[0m:\x1b[34m~\x1b[0m$ ${t.command}\r\n`)
      }
      for (const chunk of t.output) term.write(chunk)
      if (t.finished) term.write('\r\n')
    }
  }, [events, ready])

  return <div className="term-host" data-persistent-view="terminal" ref={hostRef} />
}

function terminalDetail(e: ToolUsedEvent): TerminalDetail | null {
  const d = e.detail
  if (d && 'terminal' in d) return d.terminal
  return null
}

/**
 * Console：用户直接操作的独立 shell（沙箱里每会话一个 node-pty）。
 *
 * 和 Terminal 的本质区别：Terminal 是 Agent 事件的只读回放，这里注册了
 * term.onData —— 每个按键、每次 Ctrl-C 原样写进 PTY，是真交互。
 * shell 与 Agent 的 persistent-shell 完全隔离，但 cwd 是同一会话工作区，
 * 文件互通。输出是瞬时字节流（console_data 事件），不写进 events 持久化。
 */
function ConsoleView({
  sessionId,
  active,
  shared,
  subscribeConsole,
  consoleStart,
  consoleInput,
  consoleResize,
  consoleClose,
}: { sessionId: string | null; active: boolean; shared?: boolean } & ConsoleOps) {
  const hostRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<{ write(s: string): void; reset(): void; dispose(): void; onData(cb: (d: string) => void): void; onResize(cb: (e: { cols: number; rows: number }) => void): void } | null>(null)
  const fitRef = useRef<{ fit(): void } | null>(null)
  const [ready, setReady] = useState(false)
  /** 已为哪个会话启动过 shell（null = 未启动/已退出） */
  const startedForRef = useRef<string | null>(null)
  const { t } = useI18n()

  const start = useCallback(() => {
    const sid = sessionId
    if (!sid || !fitRef.current) return
    const dims = fitRef.current as unknown as { proposeDimensions(): { cols: number; rows: number } | undefined }
    const d = dims.proposeDimensions?.()
    consoleStart(sid, d?.cols ?? 80, d?.rows ?? 24)
    startedForRef.current = sid
  }, [sessionId, consoleStart])

  useEffect(() => {
    let disposed = false
    let fit: { fit(): void } | null = null

    ;(async () => {
      const [{ Terminal }, { FitAddon }] = await Promise.all([
        import('@xterm/xterm'),
        import('@xterm/addon-fit'),
      ])
      if (disposed || !hostRef.current) return

      const term = new Terminal({
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        fontSize: 12.5,
        lineHeight: 1.35,
        convertEol: true,
        cursorBlink: true,
        theme: {
          background: '#0e1116',
          foreground: '#c9d1d9',
          selectionBackground: '#264f78',
        },
      })
      const fitAddon = new FitAddon()
      term.loadAddon(fitAddon)
      term.open(hostRef.current)
      fitAddon.fit()
      fit = fitAddon
      fitRef.current = fitAddon
      termRef.current = term as unknown as typeof termRef.current

      // 每个按键/控制字符直达沙箱 PTY；shell 退出后（startedFor 清空）
      // 第一次按键负责重开 —— 「按任意键重开」
      term.onData((d) => {
        const sid = startedForRef.current
        if (sid) consoleInput(sid, d)
        else start()
      })
      term.onResize(({ cols, rows }) => {
        const sid = startedForRef.current
        if (sid) consoleResize(sid, cols, rows)
      })
      setReady(true)
    })()

    const onResize = () => fit?.fit()
    window.addEventListener('resize', onResize)
    return () => {
      disposed = true
      window.removeEventListener('resize', onResize)
      termRef.current?.dispose()
      termRef.current = null
      fitRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 订阅沙箱回传的原始字节；shell 退出写一行提示，等按键重开
  useEffect(() => {
    if (!ready) return
    return subscribeConsole(
      (data) => termRef.current?.write(data),
      () => {
        startedForRef.current = null
        termRef.current?.write(`\r\n\x1b[90m${t('console.exited')}\x1b[0m\r\n`)
      },
    )
  }, [ready, subscribeConsole, t])

  // 隐藏时容器尺寸是 0，那会儿 fit() 会把终端算成 0 列。
  // 等它重新可见了再量一次；尺寸变化同步给 PTY（onResize 会接着发）
  useEffect(() => {
    if (active) fitRef.current?.fit()
  }, [active])

  // 切换会话 → 关掉旧 shell、清屏重来；首次点开由 onData 或下方 effect 启动
  useEffect(() => {
    if (startedForRef.current && startedForRef.current !== sessionId) {
      consoleClose(startedForRef.current)
    }
    startedForRef.current = null
    termRef.current?.reset()
    termRef.current?.write(`\x1b[90m${t(shared ? 'console.hintShared' : 'console.hint')}\x1b[0m\r\n`)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId])

  // 首次可见（或换会话后首次可见）直接启动，不用等按键
  useEffect(() => {
    if (active && ready && sessionId && startedForRef.current !== sessionId) start()
  }, [active, ready, sessionId, start])

  return <div className="term-host" data-persistent-view="console" ref={hostRef} />
}

type ScreenState = 'connecting' | 'connected' | 'disconnected'

interface Vnc {
  hostRef: { current: HTMLDivElement | null }
  state: ScreenState
  viewOnly: boolean
  setViewOnly(v: boolean): void
  /** 虚拟键盘（触屏接管输入，Stage 5）：打开时画面下方出现输入条 */
  kbOpen: boolean
  setKbOpen(v: boolean): void
  sendKeySym(keysym: number): void
  sendText(text: string): void
}

/** X11 keysym：特殊键（可打印 ASCII 的 keysym == charCode） */
const KEYSYM = {
  enter: 0xff0d,
  backspace: 0xff08,
  escape: 0xff1b,
  tab: 0xff09,
  up: 0xff52,
  down: 0xff54,
  left: 0xff51,
  right: 0xff53,
} as const

/**
 * 一条 noVNC 连接的生命周期。内嵌画面和全屏弹框各持有一条
 * （VNC 的 shared 连接，互不影响），连接/重连/接管同步逻辑共用。
 */
function useVnc(vncUrl: string | undefined, status: string | undefined, initialViewOnly = true): Vnc {
  const hostRef = useRef<HTMLDivElement>(null)
  const rfbRef = useRef<{
    viewOnly: boolean
    disconnect(): void
    focus(): void
    sendKey(keysym: number, code?: string): void
  } | null>(null)
  const [state, setState] = useState<ScreenState>('connecting')
  const [viewOnly, setViewOnly] = useState(initialViewOnly)
  const [kbOpen, setKbOpen] = useState(false)
  /** 重连次数，用来做退避；连上就清零 */
  const retryRef = useRef(0)

  useEffect(() => {
    if (!vncUrl) return
    // 沙箱休眠后 VNC 一定会断，这是预期 —— 不必再立刻重连打醒它，
    // 等 status 回到 running（唤醒完成）再连
    if (status === 'paused') return
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const connect = async () => {
      if (disposed || !hostRef.current) return
      setState('connecting')
      const { default: RFB } = await import('@novnc/novnc')
      if (disposed || !hostRef.current) return

      const rfb = new RFB(hostRef.current, vncUrl, { shared: true })
      rfb.scaleViewport = true
      // 沙箱是固定分辨率（SCREEN_GEOMETRY）。让远端跟着浏览器窗口改分辨率，
      // 会把 Agent 脚本里写死的坐标全部打乱。
      rfb.resizeSession = false
      rfb.viewOnly = true
      rfb.background = '#0e1116'
      rfbRef.current = rfb

      rfb.addEventListener('connect', () => {
        retryRef.current = 0
        setState('connected')
      })
      rfb.addEventListener('disconnect', () => {
        if (disposed) return
        setState('disconnected')
        rfbRef.current = null
        // 沙箱冷启动时 websockify 可能还没起来，重连是正常路径不是异常
        const delay = Math.min(1000 * 2 ** retryRef.current++, 10_000)
        timer = setTimeout(connect, delay)
      })
    }

    void connect()
    return () => {
      disposed = true
      if (timer) clearTimeout(timer)
      rfbRef.current?.disconnect()
      rfbRef.current = null
    }
  }, [vncUrl, status])

  // 接管状态单独同步：切换它不该把连接拆掉重连
  useEffect(() => {
    if (!rfbRef.current) return
    rfbRef.current.viewOnly = viewOnly
    if (!viewOnly) rfbRef.current.focus()
  }, [viewOnly, state])

  const sendKeySym = useCallback((keysym: number) => {
    rfbRef.current?.sendKey(keysym)
  }, [])

  /**
   * 虚拟键盘文本注入：可打印 ASCII 的 X11 keysym == charCode，逐键按下抬起。
   * CJK 等非 ASCII 字符 X11 keysym 无直接映射（需输入法合成），跳过 ——
   * 虚拟键盘的定位是密码/命令/URL 等 ASCII 输入。
   */
  const sendText = useCallback(
    (text: string) => {
      const rfb = rfbRef.current
      if (!rfb || viewOnly) return
      for (const ch of text) {
        const code = ch.codePointAt(0) ?? 0
        if (code < 0x80 && code >= 0x20) rfb.sendKey(code)
        else if (code === 0x0a) rfb.sendKey(KEYSYM.enter)
      }
    },
    [viewOnly],
  )

  return { hostRef, state, viewOnly, setViewOnly, kbOpen, setKbOpen, sendKeySym, sendText }
}

function ScreenStatusText({ status, state }: { status?: string; state: ScreenState }) {
  const { t } = useI18n()
  return (
    <span className="dim">
      {status === 'paused'
        ? t('screen.paused')
        : state === 'connected'
          ? t('screen.connected')
          : state === 'connecting'
            ? t('screen.connecting')
            : t('screen.reconnecting')}
    </span>
  )
}

/**
 * 虚拟键盘条（Stage 5 触控）：接管模式下给触屏设备用的输入通道。
 * 文本经 rfb.sendKey 注入；中文等 CJK 输入经 IME composition 提交后也走 sendText
 *（非 ASCII 字符会被 sendText 丢弃 —— 虚拟键盘定位是 ASCII 输入）。
 */
function VncKeyboardBar({
  onText,
  onSpecial,
}: {
  onText: (text: string) => void
  onSpecial: (keysym: number) => void
}) {
  const { t } = useI18n()
  const inputRef = useRef<HTMLInputElement>(null)
  const composingRef = useRef(false)
  useEffect(() => {
    // 打开即聚焦，软键盘立刻弹起
    inputRef.current?.focus()
  }, [])
  const keys: Array<{ sym: number; label: string; title: string }> = [
    { sym: KEYSYM.escape, label: 'Esc', title: 'Escape' },
    { sym: KEYSYM.tab, label: 'Tab', title: 'Tab' },
    { sym: KEYSYM.up, label: '↑', title: 'Up' },
    { sym: KEYSYM.down, label: '↓', title: 'Down' },
    { sym: KEYSYM.left, label: '←', title: 'Left' },
    { sym: KEYSYM.right, label: '→', title: 'Right' },
    { sym: KEYSYM.backspace, label: '⌫', title: 'Backspace' },
    { sym: KEYSYM.enter, label: '⏎', title: 'Enter' },
  ]
  return (
    <div className="vnc-kb">
      <input
        ref={inputRef}
        className="vnc-kb-input"
        placeholder={t('screen.kbPlaceholder')}
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        onCompositionStart={() => {
          composingRef.current = true
        }}
        onCompositionEnd={(e) => {
          composingRef.current = false
          if (e.data) onText(e.data)
          if (inputRef.current) inputRef.current.value = ''
        }}
        onInput={(e) => {
          if (composingRef.current) return
          const v = e.currentTarget.value
          if (v) {
            onText(v)
            e.currentTarget.value = ''
          }
        }}
      />
      <div className="vnc-kb-keys">
        {keys.map((k) => (
          <button key={k.sym} className="vnc-kb-key" title={k.title} onClick={() => onSpecial(k.sym)}>
            {k.label}
          </button>
        ))}
      </div>
    </div>
  )
}

/**
 * 全屏弹框：接管后在小面板里操作浏览器太憋屈 —— ⛶ 把画面放到整屏。
 * 独立的第二条 shared VNC 连接，内嵌画面不受影响；Esc 或 × 关闭。
 * 打开时继承内嵌画面的接管状态（接管着全屏 = 全屏可操控）。
 */
function ScreenModal({
  vncUrl,
  status,
  initialViewOnly,
  onClose,
}: {
  vncUrl: string
  status?: string
  initialViewOnly: boolean
  onClose(): void
}) {
  const { t } = useI18n()
  const vnc = useVnc(vncUrl, status, initialViewOnly)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // 接管时 noVNC 画布持有键鼠焦点，事件在到达 window 前就被它吃掉 —
        // 用捕获阶段监听，保证 Esc 一定能关掉弹框
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])

  return (
    <div className="screen-modal" role="dialog" aria-modal="true" aria-label={t('tab.screen')}>
      <div className="screen-bar screen-modal-bar">
        <span className={`dot ${status === 'paused' ? 'paused' : vnc.state}`} />
        <ScreenStatusText status={status} state={vnc.state} />
        <button
          className={vnc.viewOnly ? 'takeover' : 'takeover on'}
          onClick={() => vnc.setViewOnly(!vnc.viewOnly)}
          disabled={vnc.state !== 'connected'}
          title={vnc.viewOnly ? t('screen.takeoverTitle') : t('screen.releaseTitle')}
        >
          {vnc.viewOnly ? t('screen.takeover') : t('screen.release')}
        </button>
        <button
          className={vnc.kbOpen ? 'takeover on' : 'takeover'}
          onClick={() => vnc.setKbOpen(!vnc.kbOpen)}
          disabled={vnc.state !== 'connected' || vnc.viewOnly}
          title={t('screen.kbTitle')}
        >
          {t('screen.kb')}
        </button>
        <button className="screen-close" onClick={onClose} title={t('screen.close')}>
          ×
        </button>
      </div>
      <div className="screen-host screen-modal-host" ref={vnc.hostRef} />
      {vnc.kbOpen && !vnc.viewOnly && (
        <VncKeyboardBar onText={vnc.sendText} onSpecial={vnc.sendKeySym} />
      )}
    </div>
  )
}

/**
 * 画面：noVNC 直连沙箱的 websockify，**不经控制面**。
 *
 * 默认只看不操作。Agent 在干活的时候，用户的一次误点可能把它带偏，
 * 而且很难看出是自己点的还是 Agent 点的。要接管得显式按一下 ——
 * 这一下也是「这台电脑是 Agent 的，但我随时能拿回来」这个心智模型的落点。
 */
function ScreenView({ vncUrl, status }: { vncUrl?: string; status?: string }) {
  const { t } = useI18n()
  const vnc = useVnc(vncUrl, status)
  const [expanded, setExpanded] = useState(false)

  return (
    <div className="screen-wrap" data-persistent-view="screen">
      {!vncUrl ? (
        <div className="empty">
          <p>{t('screen.emptyTitle')}</p>
          <p className="dim">{t('screen.emptyBody')}</p>
        </div>
      ) : (
        <div className="screen-bar">
          <span className={`dot ${status === 'paused' ? 'paused' : vnc.state}`} />
          <ScreenStatusText status={status} state={vnc.state} />
          <button
            className="screen-expand"
            onClick={() => setExpanded(true)}
            disabled={vnc.state !== 'connected'}
            title={t('screen.expandTitle')}
          >
            {t('screen.expand')}
          </button>
          <button
            className={vnc.viewOnly ? 'takeover' : 'takeover on'}
            onClick={() => vnc.setViewOnly(!vnc.viewOnly)}
            disabled={vnc.state !== 'connected'}
            title={vnc.viewOnly ? t('screen.takeoverTitle') : t('screen.releaseTitle')}
          >
            {vnc.viewOnly ? t('screen.takeover') : t('screen.release')}
          </button>
          <button
            className={vnc.kbOpen ? 'takeover on' : 'takeover'}
            onClick={() => vnc.setKbOpen(!vnc.kbOpen)}
            disabled={vnc.state !== 'connected' || vnc.viewOnly}
            title={t('screen.kbTitle')}
          >
            {t('screen.kb')}
          </button>
        </div>
      )}
      <div className={vncUrl ? 'screen-host' : 'screen-host off'} data-persistent-host="vnc" ref={vnc.hostRef} />
      {vncUrl && vnc.kbOpen && !vnc.viewOnly && (
        <VncKeyboardBar onText={vnc.sendText} onSpecial={vnc.sendKeySym} />
      )}
      {expanded && vncUrl && (
        <ScreenModal
          vncUrl={vncUrl}
          status={status}
          initialViewOnly={vnc.viewOnly}
          onClose={() => setExpanded(false)}
        />
      )}
    </div>
  )
}

// ── 文件 ────────────────────────────────────────────────────────────

interface FileOp {
  action: TextEditorDetail['action']
  ts: number
  status: ToolUsedEvent['status']
  content?: string
  oldContent?: string
}

interface FileEntry {
  path: string
  ops: FileOp[]
  lastTs: number
}

const ACTION_KEY: Record<FileOp['action'], I18nKey> = {
  view: 'files.opView',
  create: 'files.opCreate',
  edit: 'files.opEdit',
}

/**
 * 文件面板。两区，回答两个不同的问题：
 *
 * - **工作区文件**：沙箱里现在有什么（拉自控制面，可下载）——
 *   Agent 用 bash 产出的文件（PDF、表格）不走 textEditor，只有这里能看到。
 * - **编辑记录**：Agent 动过哪些文件、改成了什么样 —— 数据完全来自事件流里
 *   textEditor 的 detail，刷新页面后从持久化事件重建，不额外查沙箱。
 */
function FilesView({ events, sessionId, shared, onPreview }: { onPreview(path:string):void; events: AgentEvent[]; sessionId: string | null; shared?: boolean }) {
  const { t, locale } = useI18n()
  const [openPath, setOpenPath] = useState<string | null>(null)
  const [wsFiles, setWsFiles] = useState<{ path: string; size: number; mtime: number }[] | null>(null)
  const [wsError, setWsError] = useState(false)

  // 任务落地（statusUpdate 非 running）时刷新一次工作区列表 —— 产出物都是这时候定稿的
  const settled = useMemo(() => {
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i]
      if (e.type === 'statusUpdate' && e.agentStatus !== 'running') return e.timestamp
    }
    return 0
  }, [events])

  useEffect(() => {
    if (!sessionId) return
    let dead = false
    setWsError(false)
    fetch(`${SOCKET_URL}/sessions/${sessionId}/files`, { headers: authHeaders() })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((d) => !dead && setWsFiles(d.files))
      .catch(() => !dead && setWsError(true))
    return () => {
      dead = true
    }
  }, [sessionId, settled])

  const files = useMemo<FileEntry[]>(() => {
    const byPath = new Map<string, FileEntry>()
    for (const e of events) {
      if (e.type !== 'toolUsed' || !e.detail || !('textEditor' in e.detail)) continue
      const d = e.detail.textEditor
      if (!d.path) continue
      let entry = byPath.get(d.path)
      if (!entry) {
        entry = { path: d.path, ops: [], lastTs: 0 }
        byPath.set(d.path, entry)
      }
      // 同一 actionId 会反复 upsert（start/end 各一条），靠时间去重：
      // 同动作同时间戳只留最后一条
      const dup = entry.ops.find((o) => o.action === d.action && Math.abs(o.ts - e.timestamp) < 50)
      if (dup) {
        dup.status = e.status
        dup.content = d.content ?? dup.content
        dup.oldContent = d.oldContent ?? dup.oldContent
      } else {
        entry.ops.push({
          action: d.action,
          ts: e.timestamp,
          status: e.status,
          content: d.content,
          oldContent: d.oldContent,
        })
      }
      entry.lastTs = Math.max(entry.lastTs, e.timestamp)
    }
    return [...byPath.values()].sort((a, b) => b.lastTs - a.lastTs)
  }, [events])

  return (
    <div className="files-list">
      <div className="files-head dim">{t(shared ? 'files.workspaceShared' : 'files.workspace')}</div>
      {shared && <div className="files-hint dim">{t('files.sharedNote')}</div>}
      {wsError ? (
        <div className="files-hint dim">{t('files.unavailable')}</div>
      ) : !wsFiles?.length ? (
        <div className="files-hint dim">{t('files.empty')}</div>
      ) : (
        wsFiles.map((f) => (
          <a
            key={f.path}
            className="file-row file-link"
            href="#"
            onClick={(ev) => {
              ev.preventDefault()
              if (tryPreview(f.path, f.size)) onPreview(f.path)
              else if (sessionId) void downloadSessionFile(sessionId, f.path)
            }}
            title={tryPreview(f.path, f.size) ? f.path : t('files.download')}
          >
            <span className="file-path" title={f.path}>
              {f.path}
            </span>
            <span className="file-time dim">{fmtSize(f.size)}</span>
          </a>
        ))
      )}

      <div className="files-head dim">{t('files.edits')}</div>
      {files.length === 0 ? (
        <div className="files-hint dim">{t('files.noEdits')}</div>
      ) : (
        files.map((f) => {
          const open = openPath === f.path
          const actions = [...new Set(f.ops.map((o) => o.action))]
          return (
            <div className="file-entry" key={f.path}>
              <button className="file-row" onClick={() => setOpenPath(open ? null : f.path)}>
                <span className="file-badges">
                  {actions.map((a) => (
                    <span className={`file-badge ${a}`} key={a}>
                      {t(ACTION_KEY[a])}
                    </span>
                  ))}
                </span>
                <span className="file-path" title={f.path}>
                  {f.path}
                </span>
                <span className="file-time dim">
                  {new Date(f.lastTs).toLocaleTimeString(locale, { hour12: false })}
                </span>
              </button>
              {open && (
                <div className="file-detail">
                  {f.ops.map((op, i) => (
                    <OpView op={op} key={i} />
                  ))}
                </div>
              )}
            </div>
          )
        })
      )}
    </div>
  )
}

function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)}KB`
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`
}

function OpView({ op }: { op: FileOp }) {
  const { t, locale } = useI18n()
  const time = new Date(op.ts).toLocaleTimeString(locale, { hour12: false })
  if (op.action === 'edit') {
    return (
      <div className="op">
        <div className="op-head dim">{t('files.opEdit')} · {time}</div>
        {op.oldContent && <pre className="op-old">{op.oldContent}</pre>}
        {op.content && <pre className="op-new">{op.content}</pre>}
      </div>
    )
  }
  return (
    <div className="op">
      <div className="op-head dim">
        {t(ACTION_KEY[op.action])} · {time}
      </div>
      {op.content
        ? <pre className="op-content">{op.content}</pre>
        : op.status === 'running'
          ? <div className="dim op-loading">{t('files.opRunning')}</div>
          : null}
    </div>
  )
}

/**
 * 沙箱日志视图（Stage 5 日志回传）：pi stderr + runtime 生命周期。
 * 行来自控制面环形缓冲（logs_update 实时推送 + get_logs 快照对账），
 * 视图常驻挂载、切 tab 只切显隐；新行到达自动滚到底部。
 */
function LogsView({
  logs,
  sessionId,
  active,
  onRefresh,
}: {
  logs: LogLine[]
  sessionId: string | null
  active: boolean
  onRefresh: () => void
}) {
  const { t, locale } = useI18n()
  const bodyRef = useRef<HTMLDivElement>(null)
  const stickRef = useRef(true)

  useEffect(() => {
    if (active && sessionId) onRefresh()
    // 打开面板时拉一次快照对账（断线期间的推送会丢）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, sessionId])

  useEffect(() => {
    const el = bodyRef.current
    if (el && stickRef.current) el.scrollTop = el.scrollHeight
  }, [logs])

  return (
    <div className="logs-view">
      <div className="logs-bar">
        <span className="dim">{t('logs.hint')}</span>
        <button className="ghost" onClick={onRefresh} disabled={!sessionId}>
          {t('logs.refresh')}
        </button>
      </div>
      <div
        className="logs-body"
        ref={bodyRef}
        onScroll={(e) => {
          const el = e.currentTarget
          stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
        }}
      >
        {logs.length === 0 ? (
          <div className="empty">
            <p>{t('logs.empty')}</p>
          </div>
        ) : (
          logs.map((l, i) => (
            <div key={i} className={`log-line src-${l.src}`}>
              <span className="log-ts">{new Date(l.ts).toLocaleTimeString(locale, { hour12: false })}</span>
              <span className="log-src">{l.src}</span>
              <span className="log-text">{l.line}</span>
            </div>
          ))
        )}
      </div>
    </div>
  )
}

function fmtMicros(micros: number): string {
  return `$${(micros / 1e6).toFixed(4)}`
}

function fmtDuration(ms: number): string {
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${s % 60}s`
  const h = Math.floor(m / 60)
  return `${h}h ${m % 60}m`
}

/**
 * 成本看板（Stage 5）：按 user 的 usage_records 汇总 + 最近流水。
 * 数字直接来自 get_usage_summary（SQL 汇总），前端不做任何换算 ——
 * 展示与扣费事实来源（usage_records / credit_ledger）天然对得上。
 */
function CostView({
  summary,
  active,
  onRefresh,
}: {
  summary: UsageSummary | null
  active: boolean
  onRefresh: () => void
}) {
  const { t, locale } = useI18n()
  useEffect(() => {
    if (active) onRefresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active])

  const recLabel = (r: UsageRecordItem): string => {
    if (r.recordType === 'sandbox_runtime') return t('cost.recSandbox')
    return r.model ?? t('cost.recLlm')
  }
  const recDetail = (r: UsageRecordItem): string => {
    if (r.recordType === 'sandbox_runtime') return fmtDuration(r.sandboxRuntimeMs)
    return `${r.inputTokens}→${r.outputTokens} tok`
  }

  return (
    <div className="cost-view">
      <div className="logs-bar">
        <span className="dim">{t('cost.hint')}</span>
        <button className="ghost" onClick={onRefresh}>
          {t('logs.refresh')}
        </button>
      </div>
      <div className="cost-body">
        {summary?.balance != null && (
          <div className="cost-balance">
            <span className="dim">{t('cost.balance')}</span>
            <strong>{summary.balance}</strong>
          </div>
        )}
        <div className="cost-cards">
          <div className="cost-card">
            <div className="cost-card-title">{t('cost.sandboxTitle')}</div>
            <div className="cost-card-value">{fmtDuration(summary?.sandbox.totalRuntimeMs ?? 0)}</div>
            <div className="cost-card-sub">
              {fmtMicros(summary?.sandbox.totalCostMicros ?? 0)} · {summary?.sandbox.totalCredits ?? 0} {t('cost.credits')}
            </div>
          </div>
          <div className="cost-card">
            <div className="cost-card-title">{t('cost.llmTitle')}</div>
            <div className="cost-card-value">{summary?.llm.turns ?? 0} {t('cost.turns')}</div>
            <div className="cost-card-sub">
              {fmtMicros(summary?.llm.totalCostMicros ?? 0)} · {summary?.llm.totalCredits ?? 0} {t('cost.credits')}
            </div>
          </div>
        </div>
        <div className="cost-records">
          <div className="cost-records-head">{t('cost.recent')}</div>
          {!summary || summary.records.length === 0 ? (
            <div className="dim cost-empty">{t('cost.empty')}</div>
          ) : (
            summary.records.map((r) => (
              <div key={r.id} className="cost-record-row">
                <span className="cost-record-type">{recLabel(r)}</span>
                <span className="dim">{recDetail(r)}</span>
                <span>{r.creditsCharged} {t('cost.credits')}</span>
                <span className="dim cost-record-time">
                  {new Date(r.createdAt).toLocaleString(locale, { hour12: false })}
                </span>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  )
}

/**
 * 凭据保险箱视图（Stage 5）：用户密钥的增删查。
 * 条目以 AES-256-GCM 密文存控制面；agent 侧永远拿不到明文 ——
 * 只能经 vault_inject 受控注入沙箱文件。这里只列名字与更新时间，不显示值。
 */
function VaultView({
  secrets,
  active,
  onRefresh,
  onSave,
  onDelete,
}: {
  secrets: VaultSecretMeta[]
  active: boolean
  onRefresh: () => void
  onSave: (name: string, value: string) => Promise<{ ok: boolean; error?: string }>
  onDelete: (name: string) => Promise<boolean>
}) {
  const { t, locale } = useI18n()
  const [name, setName] = useState('')
  const [value, setValue] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (active) onRefresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active])

  const submit = async () => {
    if (!name.trim() || !value) return
    setBusy(true)
    setError(null)
    const r = await onSave(name.trim(), value)
    setBusy(false)
    if (r.ok) {
      setName('')
      setValue('')
    } else {
      setError(r.error ?? t('vault.saveFail'))
    }
  }

  return (
    <div className="vault-view">
      <div className="logs-bar">
        <span className="dim">{t('vault.hint')}</span>
        <button className="ghost" onClick={onRefresh}>
          {t('logs.refresh')}
        </button>
      </div>
      <div className="vault-body">
        <div className="vault-form">
          <input
            className="vault-name"
            placeholder={t('vault.namePlaceholder')}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <input
            className="vault-value"
            type="password"
            placeholder={t('vault.valuePlaceholder')}
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
          <button className="send" onClick={() => void submit()} disabled={busy || !name.trim() || !value}>
            {t('vault.save')}
          </button>
        </div>
        {error && <div className="vault-err">{error}</div>}
        <div className="vault-list">
          {secrets.length === 0 ? (
            <div className="dim cost-empty">{t('vault.empty')}</div>
          ) : (
            secrets.map((s) => (
              <div key={s.name} className="vault-row">
                <span className="vault-row-name">🔑 {s.name}</span>
                <span className="dim vault-row-time">
                  {new Date(s.updatedAt).toLocaleString(locale, { hour12: false })}
                </span>
                <button
                  className="ghost"
                  onClick={() => {
                    if (window.confirm(`${t('vault.deleteConfirm')} ${s.name}?`)) void onDelete(s.name)
                  }}
                >
                  {t('vault.delete')}
                </button>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  )
}
