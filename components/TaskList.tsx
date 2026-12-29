'use client'

import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ScheduledTaskRecord, SearchHit, SessionSummary, SpaceSummary } from '@cassia/shared'
import { LangToggle, useI18n } from '@/lib/i18n'
import { ThemeToggle } from '@/lib/theme'
import { SiteFooter } from '@/components/SiteFooter'

/**
 * 左侧栏（桌面左栏 & 移动端左抽屉共用同一 DOM）：
 *   - MAIN_SIDE_CHAT=1：顶部固定「主聊天」入口 + 跨聊搜索 + 旁聊列表（按最近活跃排序）+ 折叠归档区；
 *   - MAIN_SIDE_CHAT=0：自动回退平铺任务列表，无需重建前端。
 */
export function TaskList({
  sessions,
  current,
  connected,
  mainSideChat,
  spacesEnabled,
  schedulerEnabled,
  spaces,
  activeSpaceId,
  schedules,
  schedulesActive,
  insightsActive, onInsights,
  onOpen,
  onOpenHit,
  onOpenSpace,
  onNewSpacePrompt,
  onOpenSchedules,
  onNew,
  onRename,
  onPin,
  onArchive,
  onDelete,
  onSearch,
  user,
  onSignOut,
  balance,
  sessionCredits,
  onTopUp,
  onCollapse,
  gutter,
}: {
  sessions: SessionSummary[]
  current: string | null
  connected: boolean
  mainSideChat: boolean
  spacesEnabled?: boolean
  schedulerEnabled?: boolean
  spaces?: SpaceSummary[]
  activeSpaceId?: string | null
  schedules?: ScheduledTaskRecord[]
  schedulesActive?: boolean
  insightsActive?: boolean
  onInsights?(): void
  onOpen(id: string): void
  onOpenHit(sessionId: string, eventId?: string): void
  onOpenSpace?(spaceId: string): void
  onNewSpacePrompt?(): void
  onOpenSchedules?(): void
  onNew(): void
  onRename(id: string, title: string): void
  onPin(id: string, pinned: boolean): void
  onArchive(id: string, archived: boolean): void
  onDelete(id: string): void
  onSearch(query: string): Promise<SearchHit[]>
  /** 登录用户信息（开放模式没有） */
  user?: { name?: string | null; image?: string | null }
  onSignOut?(): void
  /** 积分余额（undefined = 积分治理未启用，钱包 UI 不出现） */
  balance?: number
  /** 当前会话累计消耗（积分）；只有当前行显示 */
  sessionCredits?: number
  onTopUp?(): void
  /** 折叠侧边栏 */
  onCollapse?(): void
  /** 右缘分隔条（拖动改栏宽），由父级渲染传入 */
  gutter?: ReactNode
}) {
  const { t } = useI18n()
  /** 行内重命名中的会话 */
  const [editingId, setEditingId] = useState<string | null>(null)
  /** 待确认删除的会话（弹框） */
  const [confirming, setConfirming] = useState<SessionSummary | null>(null)
  /** 归档区展开态 */
  const [archivedOpen, setArchivedOpen] = useState(false)
  /** 跨聊搜索框 */
  const [query, setQuery] = useState('')
  const [searching, setSearching] = useState(false)
  const [hits, setHits] = useState<SearchHit[]>([])
  const searchSeqRef = useRef(0)

  const trimmedQuery = query.trim()

  useEffect(() => {
    if (!trimmedQuery) {
      setHits([])
      setSearching(false)
      return
    }
    const seq = ++searchSeqRef.current
    setSearching(true)
    const timer = setTimeout(() => {
      void onSearch(trimmedQuery).then((res) => {
        if (searchSeqRef.current !== seq) return
        setHits(res)
        setSearching(false)
      })
    }, 180)
    return () => clearTimeout(timer)
  }, [trimmedQuery, onSearch])

  const commitRename = (id: string, value: string) => {
    setEditingId(null)
    const title = value.trim()
    if (title) onRename(id, title)
  }

  const effectiveMainSide = mainSideChat && sessions.some((s) => s.kind === 'main')

  const { mainSession, activeSides, archivedSides } = useMemo(() => {
    if (!effectiveMainSide) {
      return {
        mainSession: undefined as SessionSummary | undefined,
        activeSides: sessions.filter((s) => !s.archived),
        archivedSides: sessions.filter((s) => !!s.archived),
      }
    }
    const main = sessions.find((s) => s.kind === 'main')
    const sides = sessions.filter((s) => s.kind !== 'main')
    return {
      mainSession: main,
      activeSides: sides.filter((s) => !s.archived),
      archivedSides: sides.filter((s) => !!s.archived),
    }
  }, [effectiveMainSide, sessions])

  const displayTitle = (s: SessionSummary): string => {
    if (s.kind === 'main') {
      return s.title === '主聊天' || s.title === 'Main Chat' ? t('nav.mainChat') : s.title
    }
    if (effectiveMainSide && s.title === '新任务') return t('nav.untitledSide')
    return s.title
  }

  const renderSideRow = (s: SessionSummary, isArchived = false) => {
    const label = displayTitle(s)
    const ts = s.lastActivity || s.updatedAt
    const isProtectedMain = s.kind === 'main' || s.protected === true
    return (
      <div
        key={s.id}
        role="button"
        tabIndex={0}
        data-session-id={s.id}
        data-session-kind={s.kind ?? 'side'}
        data-archived={isArchived ? '1' : '0'}
        className={[
          'task',
          s.id === current && !activeSpaceId && !schedulesActive && !insightsActive && 'on',
          isArchived && 'archived',
        ]
          .filter(Boolean)
          .join(' ')}
        title={label}
        onClick={() => onOpen(s.id)}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return
          if (e.key === 'Enter') onOpen(s.id)
        }}
      >
        <span className={`state ${s.agentStatus}`} />
        {editingId === s.id ? (
          <input
            className="task-edit"
            defaultValue={s.title === '新任务' && effectiveMainSide ? '' : s.title}
            autoFocus
            onFocus={(e) => e.target.select()}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              // 阻止按键冒泡到整行 role="button"，避免按 Enter 误触发 onOpen 切会话/关抽屉
              e.stopPropagation()
              if (e.key === 'Enter') {
                e.preventDefault()
                commitRename(s.id, e.currentTarget.value)
              }
              if (e.key === 'Escape') {
                e.preventDefault()
                setEditingId(null)
              }
            }}
            onBlur={(e) => commitRename(s.id, e.target.value)}
          />
        ) : (
          <span className="task-title">
            {!!s.pinnedAt && !isArchived && <span className="task-pinned">📌</span>}
            {label}
            {s.id === current && !!sessionCredits && (
              <span className="task-cost">
                💎 {sessionCredits} {t('credits.sessionUsed')}
              </span>
            )}
          </span>
        )}
        <span className="task-side">
          <span className="task-time">{fmt(ts)}</span>
          <span className="task-actions" onClick={(e) => e.stopPropagation()}>
            {!isArchived && (
              <button
                className={s.pinnedAt ? 'task-act pinned' : 'task-act'}
                title={s.pinnedAt ? t('nav.unpin') : t('nav.pin')}
                aria-label={s.pinnedAt ? t('nav.unpin') : t('nav.pin')}
                onClick={() => onPin(s.id, !s.pinnedAt)}
              >
                📌
              </button>
            )}
            <button
              className="task-act"
              title={t('nav.rename')}
              aria-label={t('nav.rename')}
              onClick={() => setEditingId(s.id)}
            >
              ✎
            </button>
            {mainSideChat && !isProtectedMain && (
              <button
                className="task-act"
                title={isArchived ? t('nav.unarchive') : t('nav.archive')}
                aria-label={isArchived ? t('nav.unarchive') : t('nav.archive')}
                onClick={() => onArchive(s.id, !isArchived)}
              >
                {isArchived ? '↩' : '📦'}
              </button>
            )}
            {!isProtectedMain && (
              <button
                className="task-act danger"
                title={t('nav.delete')}
                aria-label={t('nav.delete')}
                onClick={() => setConfirming(s)}
              >
                ×
              </button>
            )}
          </span>
        </span>
      </div>
    )
  }

  return (
    <div className="panel tasks">
      <div className="panel-head">
        <span className="brand">
          Cassia
          <i className={connected ? 'led on' : 'led'} title={connected ? t('nav.connected') : t('nav.disconnected')} />
        </span>
        <span className="head-actions">
          {onCollapse && (
            <button className="side-toggle" onClick={onCollapse} title={t('nav.collapse')}>
              «
            </button>
          )}
          <ThemeToggle />
          <LangToggle />
          <button
            className="new"
            data-action="new-side"
            onClick={onNew}
            title={effectiveMainSide ? t('nav.newSideTitle') : t('nav.newTask')}
          >
            {effectiveMainSide ? t('nav.newSide') : t('nav.newTask')}
          </button>
        </span>
      </div>

      {/* 跨聊搜索栏（桌面与移动端抽屉共用） */}
      {mainSideChat && (
        <div className="side-search">
          <span className="side-search-ico" aria-hidden="true">⌕</span>
          <input
            type="search"
            className="side-search-input"
            value={query}
            placeholder={t('nav.searchPlaceholder')}
            aria-label={t('nav.searchPlaceholder')}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setQuery('')
            }}
          />
          {query && (
            <button
              className="side-search-clear"
              onClick={() => setQuery('')}
              title={t('nav.searchClear')}
              aria-label={t('nav.searchClear')}
            >
              ×
            </button>
          )}
        </div>
      )}

      {/* 顶部固定主聊天入口（独立于下方滚动区，永远置顶可见、不可删不可归档） */}
      {!trimmedQuery && effectiveMainSide && mainSession && (
        <div className="main-chat-slot">
          <div
            role="button"
            tabIndex={0}
            data-session-id={mainSession.id}
            data-session-kind="main"
            className={mainSession.id === current && !activeSpaceId && !schedulesActive && !insightsActive ? 'main-chat-card on' : 'main-chat-card'}
            onClick={() => onOpen(mainSession.id)}
            onKeyDown={(e) => e.key === 'Enter' && onOpen(mainSession.id)}
          >
            <span className="main-chat-icon" aria-hidden="true">✦</span>
            <span className="main-chat-info">
              <span className="main-chat-row">
                <span className="main-chat-title">{displayTitle(mainSession)}</span>
                <span className={`state ${mainSession.agentStatus}`} />
                <span className="main-chat-time">{fmt(mainSession.lastActivity || mainSession.updatedAt)}</span>
              </span>
              <span className="main-chat-sub">
                {t('nav.mainSubtitle')}
                {mainSession.id === current && !!sessionCredits && (
                  <span className="main-chat-cost"> · 💎 {sessionCredits}</span>
                )}
              </span>
            </span>
          </div>
        </div>
      )}

      <div className="panel-body list">
        {trimmedQuery ? (
          <div className="search-results" data-search-results="1">
            {searching ? (
              <p className="dim pad">{t('nav.searchSearching')}</p>
            ) : hits.length === 0 ? (
              <p className="dim pad">{t('nav.searchEmpty')}</p>
            ) : (
              hits.map((hit, idx) => (
                <button
                  key={`${hit.sessionId}:${hit.eventId ?? 'title'}:${idx}`}
                  className="search-hit"
                  data-hit-session={hit.sessionId}
                  data-hit-event={hit.eventId ?? ''}
                  onClick={() => onOpenHit(hit.sessionId, hit.eventId)}
                >
                  <div className="search-hit-head">
                    <span className={`hit-kind ${hit.sessionKind}`}>
                      {hit.sessionKind === 'main' ? t('nav.kindMain') : t('nav.kindSide')}
                    </span>
                    {hit.archived && <span className="hit-archived">{t('nav.archivedBadge')}</span>}
                    <span className="search-hit-title">
                      {hit.sessionKind === 'main' && (hit.sessionTitle === '主聊天' || hit.sessionTitle === 'Main Chat')
                        ? t('nav.mainChat')
                        : hit.sessionTitle}
                    </span>
                    <span className="search-hit-time">{fmt(hit.timestamp)}</span>
                  </div>
                  <div className="search-hit-snippet">
                    <HighlightedText text={hit.snippet} query={trimmedQuery} />
                  </div>
                </button>
              ))
            )}
          </div>
        ) : (
          <>
            {/* Stage 4：Spaces 交互空间入口（侧栏一键打开） */}
            {spacesEnabled !== false && onOpenSpace && (
              <div className="stage4-nav-block" data-spaces-nav="1">
                <div className="section-head">
                  <span>
                    {t('spaces.section')}
                    <span className="section-count">{spaces?.length ?? 0}</span>
                  </span>
                  {onNewSpacePrompt && (
                    <button
                      className="section-add"
                      data-action="new-space-hint"
                      onClick={onNewSpacePrompt}
                      title={t('spaces.newPromptHint')}
                      aria-label={t('spaces.newPromptHint')}
                    >
                      +
                    </button>
                  )}
                </div>
                {!spaces?.length ? (
                  <p className="dim stage4-empty-hint">{t('spaces.empty')}</p>
                ) : (
                  spaces.map((sp) => (
                    <button
                      key={sp.id}
                      type="button"
                      data-space-id={sp.id}
                      className={activeSpaceId === sp.id ? 'space-nav-item on' : 'space-nav-item'}
                      onClick={() => onOpenSpace(sp.id)}
                      title={sp.description || sp.title}
                    >
                      <span className="space-nav-ico" aria-hidden="true">
                        {sp.icon || '⊞'}
                      </span>
                      <span className="space-nav-title">{sp.title}</span>
                      {(sp.activeRunCount ?? 0) > 0 ? (
                        <span className="state running" title={t('spaces.running')} />
                      ) : (
                        <span className="space-nav-rev dim">#{sp.revision}</span>
                      )}
                    </button>
                  ))
                )}
              </div>
            )}

            {onInsights && (
              <div className="stage4-nav-block">
                <button data-nav="insights" className={insightsActive ? 'schedules-nav-btn on' : 'schedules-nav-btn'} onClick={onInsights}>
                  <span><svg width="15" height="13" viewBox="0 0 18 14" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden><path d="M0 8h4l3-6 4 10 3-6h4"/></svg> Insights</span>
                </button>
              </div>
            )}
            {/* Stage 4：定时任务与条件型 Hook 管理入口 */}
            {schedulerEnabled !== false && onOpenSchedules && (
              <div className="stage4-nav-block">
                <button
                  type="button"
                  data-nav="schedules"
                  className={schedulesActive ? 'schedules-nav-btn on' : 'schedules-nav-btn'}
                  onClick={onOpenSchedules}
                >
                  <span>⏱ {t('schedules.nav')}</span>
                  <span className="section-count">
                    {(schedules ?? []).filter((x) => x.status === 'active').length} {t('schedules.activeCount')}
                  </span>
                </button>
              </div>
            )}

            {effectiveMainSide && (
              <div className="section-head">
                <span>
                  {t('nav.sideSection')}
                  <span className="section-count">{activeSides.length}</span>
                </span>
                <button
                  className="section-add"
                  onClick={onNew}
                  title={t('nav.newSideTitle')}
                  aria-label={t('nav.newSide')}
                >
                  +
                </button>
              </div>
            )}

            {activeSides.length === 0 && (
              <p className="dim pad">{effectiveMainSide ? t('nav.sideEmpty') : t('nav.empty')}</p>
            )}
            {activeSides.map((s) => renderSideRow(s, false))}

            {archivedSides.length > 0 && (
              <div className="archived-section">
                <button
                  className="archived-toggle"
                  aria-expanded={archivedOpen}
                  data-action="toggle-archived"
                  onClick={() => setArchivedOpen((v) => !v)}
                >
                  <span>
                    {archivedOpen ? '▾' : '▸'} {t('nav.archivedSection')}
                  </span>
                  <span className="section-count">{archivedSides.length}</span>
                </button>
                {archivedOpen && archivedSides.map((s) => renderSideRow(s, true))}
              </div>
            )}
          </>
        )}
      </div>

      {(user || balance !== undefined) && (
        <div className="user-bar">
          {user && (
            <>
              {user.image ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img className="user-avatar" src={user.image} alt="" referrerPolicy="no-referrer" />
              ) : (
                <span className="user-avatar user-avatar-fallback">{(user.name ?? '?')[0]}</span>
              )}
              <span className="user-name" title={user.name ?? ''}>
                {user.name}
              </span>
            </>
          )}
          {balance !== undefined && (
            <button
              className={`wallet-chip${balance <= 0 ? ' empty' : balance <= 50 ? ' low' : ''}`}
              onClick={onTopUp}
              title={t('credits.balanceTitle')}
            >
              💎 {balance}
            </button>
          )}
          {user && (
            <button className="user-signout" onClick={onSignOut} title={t('nav.signOut')}>
              {t('nav.signOut')}
            </button>
          )}
        </div>
      )}
      <SiteFooter />
      {gutter}

      {confirming && (
        <div className="modal-overlay" onClick={() => setConfirming(null)}>
          <div className="modal" role="alertdialog" onClick={(e) => e.stopPropagation()}>
            <h3>{t('delete.title')}</h3>
            <p className="modal-sub">{displayTitle(confirming)}</p>
            <p className="dim">{t(confirming.sandboxShared ? 'delete.bodyShared' : 'delete.body')}</p>
            <div className="modal-actions">
              <button className="modal-cancel" onClick={() => setConfirming(null)}>
                {t('delete.cancel')}
              </button>
              <button
                className="modal-danger"
                autoFocus
                onClick={() => {
                  onDelete(confirming.id)
                  setConfirming(null)
                }}
              >
                {t('delete.confirm')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

function HighlightedText({ text, query }: { text: string; query: string }) {
  const terms = query
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 5)
  if (!terms.length) return <>{text}</>
  const escaped = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const re = new RegExp(`(${escaped.join('|')})`, 'gi')
  const parts = text.split(re)
  return (
    <>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <mark key={i} className="search-mark">
            {part}
          </mark>
        ) : (
          <Fragment key={i}>{part}</Fragment>
        ),
      )}
    </>
  )
}

function fmt(ts: number): string {
  const d = new Date(ts)
  const now = Date.now()
  if (now - ts < 86_400_000) {
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  }
  return `${d.getMonth() + 1}/${d.getDate()}`
}
