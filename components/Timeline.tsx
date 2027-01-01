'use client'

import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { artifactPath, PublishButton } from './Artifact'
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type {
  AgentEvent,
  ApprovalDecisionResult,
  ApprovalUpdateEvent,
  ChatOrigin,
  PlanTask,
  PlanUpdateEvent,
  ToolUsedEvent,
} from '@cassia/shared'
import { downloadSessionFile } from '@/lib/commercial/authToken'
import { useI18n } from '@/lib/i18n'
import { ReplyHeader } from './ReplyHeader'
import { replyStats } from '@/shared/src/reply-stats'
import { ApprovalCard } from './ApprovalCard'

/**
 * 中间栏：任务执行过程。
 *
 * 这里只读 `toolUsed.message`（人话），不碰 `detail`（原始数据，那是右侧的事）。
 * 双表示的价值就在这 —— 中间栏不需要知道终端输出长什么样。
 *
 * 同一个 actionId 的多条事件折叠成一行，状态原地变化，
 * 否则一个跑 30 秒的命令会刷出几十条重复气泡。
 */
const PAGE_SIZE = 64

export function Timeline({
  events,
  sessionId,
  highlightEventId,
  onClearHighlight,
  onPreview,
  onOpenSession,
  onDecideApproval,
}: {
  events: AgentEvent[]
  sessionId: string | null
  highlightEventId?: string | null
  onClearHighlight?(): void
  onPreview?(path:string):void
  onOpenSession?(sessionId: string): void
  onDecideApproval?(
    approvalId: string,
    decision: 'approve' | 'deny',
    specHash: string,
    reason?: string,
  ): Promise<ApprovalDecisionResult>
}) {
  const { t, lang } = useI18n()
  const rootRef = useRef<HTMLDivElement>(null)
  const following = useRef(true)
  const [showLatest, setShowLatest] = useState(false)
  const jumpToLatest = () => {
    const panel = rootRef.current?.parentElement
    if (!panel) return
    following.current = true
    setShowLatest(false)
    panel.scrollTop = panel.scrollHeight
  }

  const rows = collapse(events)
  const grouped = groupTools(rows)
  const stats = replyStats(rows)
  const live = lastLiveStatus(events)
  const plan = lastPlan(events)

  // Keep the full event list for statistics, search and the computer panel.
  // Freeze the leading offset once, so incoming text never evicts a read row.
  const [page, setPage] = useState<{ session: string | null; offset: number }>()
  const pending = grouped.findIndex(e => !Array.isArray(e) && e.type === 'approvalUpdate' && e.status === 'pending')
  const maxOffset = Math.max(0, Math.min(grouped.length - PAGE_SIZE, pending < 0 ? Infinity : pending))
  const offset = highlightEventId ? 0 : page?.session === sessionId ? Math.min(maxOffset, page.offset) : maxOffset
  const anchor = useRef<{ node: Element; top: number } | null>(null)
  useLayoutEffect(() => {
    if (grouped.length && (page?.session !== sessionId || page.offset !== offset)) {
      setPage({ session: sessionId, offset })
    }
    const saved = anchor.current
    if (saved && saved.node.isConnected && rootRef.current?.parentElement) {
      rootRef.current.parentElement.scrollTop += saved.node.getBoundingClientRect().top - saved.top
    }
    anchor.current = null
  }, [sessionId, offset, grouped.length, page])

  const showEarlier = useCallback((all = false) => {
    if (!offset) return
    const node = rootRef.current?.querySelector('.timeline-earlier')?.nextElementSibling
    if (node) anchor.current = { node, top: node.getBoundingClientRect().top }
    setPage({ session: sessionId, offset: all ? 0 : Math.max(0, offset - PAGE_SIZE) })
  }, [offset, sessionId])

  useEffect(() => {
    if (!offset) return
    const panel = rootRef.current?.parentElement
    if (!panel) return
    const onScroll = () => {
      if (panel.scrollTop < 96 && !following.current) showEarlier()
    }
    const onFind = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') showEarlier(true)
    }
    panel.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('keydown', onFind, true)
    return () => {
      panel.removeEventListener('scroll', onScroll)
      window.removeEventListener('keydown', onFind, true)
    }
  }, [offset, showEarlier])

  // Remember the reader's position before the next chunk increases scrollHeight.
  useLayoutEffect(() => {
    const panel = rootRef.current?.parentElement
    if (!panel) return
    following.current = true
    setShowLatest(false)
    const track = () => {
      following.current = panel.scrollHeight - panel.clientHeight - panel.scrollTop < 56
      setShowLatest(!following.current)
    }
    panel.addEventListener('scroll', track, { passive: true })
    return () => panel.removeEventListener('scroll', track)
  }, [sessionId])

  useLayoutEffect(() => {
    if (highlightEventId || !following.current) return
    const panel = rootRef.current?.parentElement
    if (panel) panel.scrollTop = panel.scrollHeight
  }, [events, highlightEventId, sessionId])

  const hitReady = !!highlightEventId && rows.some(e => e.id === highlightEventId)
  useEffect(() => {
    if (!highlightEventId || !hitReady || !rootRef.current) return
    const target = rootRef.current.querySelector<HTMLElement>(
      `[data-event-id="${CSS.escape(highlightEventId)}"]`,
    )
    if (!target) return
    following.current = false
    target.scrollIntoView({ behavior: 'smooth', block: 'center' })
    const timer = setTimeout(() => onClearHighlight?.(), 3200)
    return () => clearTimeout(timer)
  }, [highlightEventId, hitReady, onClearHighlight])

  return (
    <div className="timeline" ref={rootRef}>
      {plan && <PlanCard plan={plan} planLabel={t('timeline.plan')} />}
      {rows.length === 0 && (
        <div className="empty">
          <h2>{t('timeline.emptyTitle')}</h2>
          <p className="dim">{t('timeline.emptyBody')}</p>
        </div>
      )}

      {offset > 0 && (
        <button className="timeline-earlier" type="button" onClick={() => showEarlier()}>
          ↑ {lang === 'zh' ? '查看更早的消息' : 'Show earlier messages'}
        </button>
      )}
      {grouped.slice(offset).map((e) => {
        if (Array.isArray(e)) {
          const actions = [...new Set(e.map(step => step.message.action))].join(' · ')
          return (
            <details key={'tools-' + e[0].actionId} className="tool-group">
              <summary>
                <span>{lang === 'zh' ? `已完成 ${e.length} 次工具调用` : `${e.length} tool calls completed`}</span>
                <span className="tool-group-actions">{actions}</span>
              </summary>
              {e.map(step => <ToolRow key={step.actionId} e={step} t={t} />)}
            </details>
          )
        }
        if (e.type === 'chat') {
          const isHit = highlightEventId === e.id
          return (
            <div
              key={e.id}
              data-event-id={e.id}
              className={[
                'row',
                e.sender === 'user' ? 'user' : 'assistant',
                e.origin ? 'from-origin' : '',
                e.steer ? 'is-steer' : '',
                isHit ? 'hit-highlight' : '',
              ]
                .filter(Boolean)
                .join(' ')}
            >
              {e.sender === 'assistant' && !e.origin && !e.noPersistent && (
                <ReplyHeader stats={stats.get(e.id)} content={e.content} />
              )}
              <div className="bubble">
                {e.steer && (
                  <div className="bubble-steer-tag">↳ {t('job.steerTag')}</div>
                )}
                {e.origin && (
                  <OriginBadge origin={e.origin} onOpenSession={onOpenSession} />
                )}
                {e.sender === 'assistant' && e.publishFile && sessionId && artifactPath(e.publishFile) ? (
                  <div className="ship-offer">
                    <button type="button" onClick={()=>onPreview?.(e.publishFile!)}>{lang==='zh'?'预览':'Preview'} · {e.publishFile}</button>
                    <PublishButton sessionId={sessionId} path={e.publishFile} />
                  </div>
                ) : e.sender === 'user' ? (
                  e.content
                ) : (
                  <AssistantMarkdown onPreview={onPreview} content={e.content} />
                )}
                {e.attachments?.length ? (
                  <span className="bubble-files">
                    {e.attachments.map((a) => (
                      <a
                        key={a.path}
                        className="bubble-file"
                        href="#"
                        onClick={(ev) => {
                          ev.preventDefault()
                          const path = artifactPath(a.path)
                          if (path && onPreview) onPreview(path)
                          else if (sessionId) void downloadSessionFile(sessionId, a.path)
                        }}
                        title={`${a.path} (${fmtSize(a.size)}) — ${t('files.download')}`}
                      >
                        📎 {a.name}
                      </a>
                    ))}
                  </span>
                ) : null}
              </div>
            </div>
          )
        }
        if (e.type === 'approvalUpdate') {
          return (
            <div key={e.approvalId} className="row approval">
              <ApprovalCard event={e} onDecide={onDecideApproval} />
            </div>
          )
        }
        if (e.type === 'toolUsed') return <ToolRow key={e.actionId} e={e} t={t} />
        // 每轮成本：小灰字。积分是服务端扣费那一刻的快照，展示不做二次换算
        if (e.type === 'usageReport') {
          if (e.credits == null) return null
          return (
            <div key={e.id} className="row cost">
              💎 {t('credits.turnUsed')} {e.credits} {t('credits.credits')}
              <span className="dim">
                {' '}(${e.costUsd.toFixed(4)}
                {e.model ? ` · ${e.model.split('/').pop()}` : ''})
              </span>
            </div>
          )
        }
        if (e.type === 'statusUpdate' && (e.brief || e.code) && !e.noRender) {
          // 积分类事件文案以本地语言为准（服务端 brief 只是兜底）
          const brief =
            e.code === 'insufficient_credits'
              ? t('credits.insufficientBrief')
              : e.code === 'session_budget_cap'
                ? t('credits.budgetCapBrief')
                : e.brief
          return (
            <div key={e.id} className={`row status ${e.agentStatus}`}>
              <span>{brief}</span>
              {!e.code && e.description && <span className="dim"> — {e.description}</span>}
            </div>
          )
        }
        return null
      })}

      {live && (
        <div className="row live">
          <span className="pulse" />
          {live}
        </div>
      )}
      <div className="timeline-anchor">
        {showLatest && (
          <button type="button" className="timeline-latest" onClick={jumpToLatest}>
            ↓ {lang === 'zh' ? '回到最新' : 'Jump to latest'}
          </button>
        )}
      </div>
    </div>
  )
}

function OriginBadge({
  origin,
  onOpenSession,
}: {
  origin: ChatOrigin
  onOpenSession?(sessionId: string): void
}) {
  const { t } = useI18n()
  if (origin.kind === 'side_summary') {
    const label = `${t('chat.originSidePrefix')} ${origin.sourceTitle ?? origin.sourceSessionId ?? ''}`
    if (origin.sourceSessionId && onOpenSession) {
      return (
        <button
          className="bubble-origin clickable"
          onClick={() => onOpenSession(origin.sourceSessionId!)}
        >
          ↗ {label}
        </button>
      )
    }
    return <div className="bubble-origin">↗ {label}</div>
  }
  const titleSuffix = origin.sourceTitle ? ` · ${origin.sourceTitle}` : ''
  return (
    <div className="bubble-origin" data-origin-kind={origin.kind} data-origin-task={origin.sourceTaskId ?? ''}>
      {origin.kind === 'scheduled'
        ? `⏱ ${t('chat.originScheduled')}${titleSuffix}`
        : `⚡ ${t('chat.originProactive')}${titleSuffix}`}
    </div>
  )
}

/**
 * assistant 气泡的 Markdown。memo 按 content 跳过老消息的重复解析 ——
 * 流式期间每条新事件都会重渲染时间线，没有它几百条历史气泡每次都要重新 parse。
 * react-markdown 默认不渲染原始 HTML，注入安全；GFM 补表格/删除线/任务列表。
 */
const AssistantMarkdown = memo(function AssistantMarkdown({ content, onPreview }: { content: string; onPreview?(path:string):void }) {
  const { lang } = useI18n()
  if (content.length > 100_000) {
    return (
      <details className="reply-plain">
        <summary>{lang === 'zh' ? '长回复，展开查看纯文本' : 'Long reply · show plain text'} · {content.length.toLocaleString()}</summary>
        <pre>{content}</pre>
      </details>
    )
  }
  return (
    <div className="md">
      <ReactMarkdown remarkPlugins={[remarkGfm]}
        urlTransform={(url,key)=>key==='href' && artifactPath(url) ? encodeURI(artifactPath(url)!) : defaultUrlTransform(url)}
        components={{ a: ({href,children,title}) => {
          const path = artifactPath(href)
          return path && onPreview ? <a href="#" title={path} onClick={ev=>{ev.preventDefault();onPreview(path)}}>{children}</a>
            : <a href={href} title={title}>{children}</a>
        } }}>{content}</ReactMarkdown>
    </div>
  )
})

// Only adjacent successful actions share a summary. Never tuck away pending
// tools, approvals, failures or messages, and preserve plan-step boundaries.
function groupTools(rows: AgentEvent[]): (AgentEvent | ToolUsedEvent[])[] {
  const result: (AgentEvent | ToolUsedEvent[])[] = []
  let group: ToolUsedEvent[] = []
  const flush = () => {
    if (group.length >= 3) result.push(group)
    else result.push(...group)
    group = []
  }
  for (const e of rows) {
    if (e.type === 'toolUsed' && e.status === 'success') {
      if (group.length && e.planStepId !== group[0].planStepId) flush()
      group.push(e)
    } else {
      if (group.length) flush()
      result.push(e)
    }
  }
  if (group.length) flush()
  return result
}

const ToolRow = memo(function ToolRow({ e, t }: { e: ToolUsedEvent; t: ReturnType<typeof useI18n>['t'] }) {
  const icon = { terminal: '▸', textEditor: '✎', browser: '◍', search: '⌕', other: '·' }[e.tool]
  return (
    <div className={`row tool ${e.status}`}>
      <span className="tool-icon">{icon}</span>
      <span className="tool-action">{e.message.action}</span>
      {e.message.param && <code className="tool-param">{e.message.param}</code>}
      <span className="tool-status">
        {e.status === 'running' ? t('timeline.running') : e.status === 'error' ? t('timeline.failed') : ''}
        {e.durationMs !== undefined && e.status !== 'running' && (
          <span className="tool-duration">{(e.durationMs / 1000).toFixed(1)}s</span>
        )}
      </span>
    </div>
  )
})

/**
 * 折叠：toolUsed 按 actionId 取最后一条；其余按 id 去重。
 * 事件流本身允许重复投递，折叠放在渲染层做，存储层保持纯追加。
 */
function collapse(events: AgentEvent[]): AgentEvent[] {
  const out: AgentEvent[] = []
  const toolIndex = new Map<string, number>()
  const approvalIndex = new Map<string, number>()
  const seen = new Set<string>()

  for (const e of events) {
    if (e.type === 'liveStatus' || e.type === 'jobUpdate') continue
    if (e.type === 'sandboxUpdate') continue
    // 计划走顶部的常驻卡片，不在消息流里留快照尸体
    if (e.type === 'planUpdate') continue
    if (e.type === 'newPlanStep') continue
    if (e.type === 'approvalUpdate') {
      const i = approvalIndex.get(e.approvalId)
      if (i !== undefined) {
        const prev = out[i] as ApprovalUpdateEvent
        out[i] = { ...prev, ...e, timestamp: prev.timestamp }
      } else {
        approvalIndex.set(e.approvalId, out.length)
        out.push(e)
      }
      continue
    }
    if (e.type === 'toolUsed') {
      const i = toolIndex.get(e.actionId)
      if (i !== undefined) out[i] = e
      else {
        toolIndex.set(e.actionId, out.length)
        out.push(e)
      }
      continue
    }
    if (seen.has(e.id)) continue
    seen.add(e.id)
    out.push(e)
  }
  return out
}

function lastLiveStatus(events: AgentEvent[]): string | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]
    if (e.type === 'liveStatus') return e.text
    if (e.type === 'statusUpdate' && e.agentStatus !== 'running') return null
  }
  return null
}

/** planUpdate 是全量快照 —— 面板只关心最新一份 */
function lastPlan(events: AgentEvent[]): PlanUpdateEvent | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]
    if (e.type === 'planUpdate') return e
  }
  return undefined
}

const PLAN_ICON: Record<PlanTask['status'], string> = {
  todo: '○',
  doing: '◐',
  done: '●',
  failed: '✕',
}

/**
 * 计划卡片：常驻时间线顶部（sticky），随 planUpdate 原地刷新。
 * 这是「任务进度」心智的落点 —— 用户一眼看到整体走到哪了，
 * 不用在工具流里翻。
 */
function PlanCard({ plan, planLabel }: { plan: PlanUpdateEvent; planLabel: string }) {
  const done = plan.tasks.filter((t) => t.status === 'done').length
  const total = plan.tasks.length
  const failed = plan.tasks.some((t) => t.status === 'failed')
  return (
    <div className={`plan-card${failed ? ' has-failed' : ''}`}>
      <div className="plan-card-head">
        <span>{planLabel}</span>
        <span className="dim">
          {done}/{total}
        </span>
      </div>
      <div className="plan-bar">
        <div className="plan-bar-fill" style={{ width: `${(done / total) * 100}%` }} />
      </div>
      <ul className="plan-list">
        {plan.tasks.map((t, i) => (
          <li key={i} className={`plan-item ${t.status}`}>
            <span className="plan-ico">{PLAN_ICON[t.status]}</span>
            {t.title}
          </li>
        ))}
      </ul>
    </div>
  )
}

function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)}KB`
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`
}
