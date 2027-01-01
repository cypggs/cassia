'use client'

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Socket } from 'socket.io-client'
import type { SessionSummary } from '@cassia/shared'
import {
  compare,
  evaluate,
  criteria,
  lanesWithOther,
  stats,
  tokens,
  type StepDetail as StepDetailData,
  type InsightQuery,
  type InsightResponse,
  type InsightTrace,
  type TraceRow,
  type Issue,
} from '../shared/src/insights'
import { useI18n } from '@/lib/i18n'
import Learning from './Learning'
import './insights.css'

const ms = (n?: number | null) => (n == null ? '—' : n < 1000 ? n + ' ms' : (n / 1000).toFixed(2) + ' s')
const count = (n?: number) => (n == null ? '—' : n.toLocaleString())
const cost = (n?: number) => (n == null ? '—' : '$' + Number(n.toPrecision(4)))
const time = (n: number) =>
  new Date(n).toLocaleString(undefined, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
function share(n: number, total: number) {
  if (!total) return '—'
  const pct = (n * 100) / total
  return pct > 0 && pct < 1 ? '<1%' : +pct.toFixed(1) + '%'
}
const ratio = (n: number, d: number) => (d ? n + ' / ' + d : '—')

type StepDetailState = { status: 'loading' } | { status: 'error' } | { status: 'ok'; data: StepDetailData }

function textInfo(text: string) {
  let lines = text ? 1 : 0
  let maxLine = 0
  let cur = 0
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      lines++
      if (cur > maxLine) maxLine = cur
      cur = 0
    } else {
      cur++
    }
  }
  if (cur > maxLine) maxLine = cur
  return { lines, maxLine }
}

function StepTextBlock({
  label,
  text,
  l,
}: {
  label: string
  text: string
  l: (zh: string, en: string) => string
}) {
  const [open, setOpen] = useState(false)
  const [wrap, setWrap] = useState(true)
  const [copied, setCopied] = useState<'ok' | 'fail' | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  useEffect(() => {
    setOpen(false)
    setCopied(null)
  }, [text])
  const info = useMemo(() => textInfo(text), [text])
  const collapsible = text.length > 720 || info.lines > 8 || info.maxLine > 320
  const hasLongLine = info.maxLine > 80
  const size = Array.from(text).length.toLocaleString() + l(' 字', ' chars')

  const copy = async () => {
    clearTimeout(timer.current)
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)
      } else {
        const ta = document.createElement('textarea')
        ta.value = text
        ta.style.position = 'fixed'
        ta.style.opacity = '0'
        document.body.appendChild(ta)
        ta.select()
        const ok = document.execCommand('copy')
        ta.remove()
        if (!ok) throw new Error('copy failed')
      }
      setCopied('ok')
    } catch {
      setCopied('fail')
    }
    timer.current = setTimeout(() => setCopied(null), 1600)
  }

  return (
    <section className="ci-detail-block">
      <div className="ci-detail-head">
        <strong>{label}</strong>
        <small>
          {info.lines} {l('行', 'lines')} · {size}
        </small>
        <div className="ci-push" />
        {hasLongLine && (
          <button
            type="button"
            className={wrap ? 'pick' : ''}
            aria-pressed={wrap}
            onClick={() => setWrap(!wrap)}
          >
            {wrap ? l('自动换行', 'Wrap') : l('不换行', 'No wrap')}
          </button>
        )}
        <button type="button" onClick={() => void copy()}>
          {copied === 'ok'
            ? l('已复制 ✓', 'Copied ✓')
            : copied === 'fail'
              ? l('复制失败', 'Copy failed')
              : l('复制', 'Copy')}
        </button>
      </div>
      <div className={'ci-detail-body' + (collapsible && !open ? ' clamp' : '')}>
        <pre className={'ci-detail-pre' + (wrap ? '' : ' nowrap')}>{text}</pre>
      </div>
      {collapsible && (
        <button
          type="button"
          className="ci-detail-toggle"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? l('收起', 'Show less') : l('展开全文', 'Show all')}
        </button>
      )}
    </section>
  )
}

function useLabels() {
  const zh = useI18n().lang === 'zh'
  const l = (a: string, b: string) => (zh ? a : b)
  const words: Record<string, string> = {
    delivery: '交付可用',
    instruction: '遵循指令',
    continuity: '保留前文要求',
    main: '主聊',
    side: '旁聊',
    space: '空间任务',
    schedule: '定时任务',
    queue: '排队与准备',
    sandbox: '连接沙箱',
    model: '模型',
    tool: '工具',
    agent: '子智能体',
    approval: '审批',
    other: '其他间隔',
    steer: '插话',
    reply: '首字',
    context: '上下文',
    ended: '已结束',
    failed: '失败',
    live: '运行中',
    aborted: '已停止',
    interrupted: '记录中断',
    unknown: '未验收',
    pass: '通过',
    fail: '未通过',
    cut: '中断',
    error: '错误',
    ok: '完成',
  }
  const tips: Record<Issue, string> = {
    failed: l('执行失败，检查最后一步和服务状态', 'Execution failed. Inspect the last step.'),
    interrupted: l(
      '记录中断，执行结果未知，请核对原任务',
      'Trace interrupted. Check the original task for its outcome.',
    ),
    empty: l('结束时没有可见答复，核实交付物', 'No visible answer. Check deliverables.'),
    rejected: l('验收未通过，复查交付标准', 'Rejected. Review acceptance criteria.'),
    repeat: l('相同工具参数重复出现，检查能否复用结果', 'Repeated arguments. Consider reusing results.'),
    retry: l('失败后原样重试，先检查失败原因', 'Identical retry after error. Check the cause first.'),
    stalled: l('有至少 15 秒未归因间隔，检查事件或调度', 'Unattributed gap ≥15s. Check dispatch and events.'),
    slowTool: l(
      '有工具运行至少 30 秒，检查交互提示、分页或超时设置',
      'Tool ≥30s. Check interactive prompts, paging and timeouts.',
    ),
    slowStart: l(
      '首个动作等待至少 10 秒，检查首个模型请求和沙箱',
      'First action ≥10s. Check initial model and sandbox.',
    ),
    toolError: l('工具报错，检查参数与前置条件', 'Tool errors. Check inputs and prerequisites.'),
    contextLimit: l('上下文层被截断，精简长指令', 'Truncated context. Trim long instructions.'),
    modelError: l('模型请求出错，检查响应码与重试', 'Model error. Inspect status and retries.'),
  }
  const names: Record<string, string> = {
    delivery: 'Usable output',
    instruction: 'Instructions',
    continuity: 'Prior requirements',
  }
  return { l, tips, word: (k: string) => (zh ? (words[k] ?? k) : (names[k] ?? k)) }
}

type Props = {
  getSocket: () => Socket | null
  sessions: SessionSummary[]
  onOpen: (id: string, event?: string) => void
  back: () => void
  learning?: boolean
}
export default function Insights({ getSocket, sessions, onOpen, back, learning }: Props) {
  const { l, word, tips } = useLabels()
  const [rows, setRows] = useState<TraceRow[]>([])
  const [enabled, setEnabled] = useState<boolean>()
  const [days, setDays] = useState(7)
  const [sid, setSid] = useState('')
  const [issue, setIssue] = useState<Issue>()
  const [id, setId] = useState('')
  const [trace, setTrace] = useState<InsightTrace>()
  const [error, setError] = useState(false)
  const [limit, setLimit] = useState(30)
  const [tab, setTab] = useState<'overview' | 'compare' | 'learning'>('overview')
  const [daily, setDaily] = useState(false)
  const [highlight, setHighlight] = useState<number>()
  const seq = useRef(0)
  const revision = useRef<string | undefined>(undefined)
  const ask = useCallback(
    async (p: InsightQuery) => {
      const request = ++seq.current
      try {
        const res: InsightResponse = await getSocket()?.timeout(6000).emitWithAck('insights', p)
        if (request !== seq.current) return
        if (!res?.ok) throw Error()
        setError(false)
        setEnabled(res.enabled)
        if (p.op === 'list') revision.current = res.revision
        if (res.rows) setRows(res.rows)
        if (res.trace) setTrace(res.trace)
        return true
      } catch {
        if (request === seq.current) setError(true)
      }
    },
    [getSocket],
  )
  const refresh = useCallback(() => ask(id ? { op: 'trace', id } : { op: 'list', days }), [ask, id, days])
  useEffect(() => {
    void refresh()
    return () => {
      seq.current++
    }
  }, [refresh])
  const live = id ? trace?.state === 'live' : rows.some((r) => r.state === 'live')
  useEffect(() => {
    if (id && !live) return
    const tick = () => {
      if (!document.hidden) void (id ? refresh() : ask({ op: 'list', days, known: revision.current }))
    }
    const interval = setInterval(tick, live ? 2000 : 15000)
    document.addEventListener('visibilitychange', tick)
    return () => {
      clearInterval(interval)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [refresh, live, id, ask, days])
  const names = new Map(sessions.map((x) => [x.id, x.title]))
  const title = (r: TraceRow) => names.get(r.session) || word(r.source)
  const siblings = trace ? rows.filter((r) => r.session === trace.session) : []
  const index = siblings.findIndex((r) => r.id === id)
  const filtered = rows.filter((r) => !sid || r.session === sid)
  const list = filtered.filter((r) => !issue || r.issues.includes(issue))
  const s = stats(filtered)
  const runs = compare(filtered)
  const columns = [
    'P50',
    'P95',
    l('首动作 P50', 'First action P50'),
    l('首字 P50/P95', 'First text P50/P95'),
    l('失败', 'Failed'),
    l('验收通过', 'Verified'),
    l('平均用量', 'Avg tokens'),
  ]
  const textSummary = (x: { textP50: number | null; textP95: number | null; textN: number }) =>
    x.textN ? `${ms(x.textP50)} / ${ms(x.textP95)} · n=${x.textN}` : '— · n=0'
  const delta = runs.A.p50 != null && runs.B.p50 != null ? runs.B.p50 - runs.A.p50 : null
  const tokenDelta =
    runs.A.metered && runs.B.metered
      ? Math.round(runs.B.tokens / runs.B.metered - runs.A.tokens / runs.A.metered)
      : null
  const order = new Map<string, number>()
  const sessionCounts = new Map<string, number>()
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i],
      n = (sessionCounts.get(r.session) ?? 0) + 1
    sessionCounts.set(r.session, n)
    order.set(r.id, n)
  }
  const total = Object.values(s.totals).reduce((a, b) => a + b, 0)
  const issues = (Object.keys(s.findings) as Issue[]).sort((a, b) => s.findings[b]! - s.findings[a]!)
  const periods = days === 1 ? 24 : days
  const step = (86400000 * days) / periods
  const now = Date.now()
  const buckets: { start: number; p50: number | null; n: number; id?: string; failed?: boolean }[] = daily
    ? Array.from({ length: periods }, (_, i) => {
        const start = now - (periods - i) * step
        const { p50, durationN: n } = stats(
          filtered.filter((r) => r.start >= start && r.start < start + step),
        )
        return { start, p50, n }
      })
    : filtered
        .filter((r) => r.state !== 'live' && r.state !== 'interrupted')
        .slice(0, 36)
        .reverse()
        .map((r) => ({ start: r.start, p50: r.ms, n: 1, id: r.id, failed: r.state === 'failed' }))
  const peak = Math.max(1, ...buckets.map((b) => b.p50 ?? 0))
  const focus = buckets[highlight ?? buckets.length - 1]
  const options = new Map(rows.filter((r) => !r.session.startsWith('bg-')).map((r) => [r.session, title(r)]))
  const go = (next: string) => {
    setTrace(undefined)
    setId(next)
    setHighlight(undefined)
  }
  const report: [string, string | number, string, [string, string, string, string]?][] = [
    [l('任务', 'Tasks'), s.n + s.live, s.live + ' ' + word('live') + ' · ' + s.failed + ' ' + word('failed')],
    [
      l('首次动作', 'First action'),
      ms(s.firstP50),
      l('动作 P50 · n=', 'Action P50 · n=') + s.firstN,
      [l('首字', 'First text'), 'P50 ' + ms(s.textP50), 'P95 ' + ms(s.textP95), 'n=' + s.textN],
    ],
    [l('总耗时中位数', 'Duration P50'), ms(s.p50), 'P95 · ' + ms(s.p95)],
    [l('验收通过', 'Verified'), ratio(s.passed, s.judged), l('未验收 ', 'Unrated ') + (s.n - s.judged)],
    [
      'Tokens',
      s.metered ? count(s.tokens) : '—',
      s.priced
        ? cost(s.knownUsd) + ' · ' + s.priced + '/' + s.n
        : l('已计量 ', 'Metered ') + s.metered + '/' + s.n + l(' · 费用未知', ' · Price unknown'),
    ],
  ]
  const view = learning && tab === 'learning' ? 'learning' : tab === 'compare' ? 'compare' : 'overview'
  return (
    <div className="ci">
      <header>
        <button onClick={() => (id ? go('') : back())} aria-label={l('返回', 'Back')}>
          ←
        </button>
        <strong>Cassia Insights</strong>
        <div className="ci-push" />
        <button onClick={() => void refresh()} aria-label={l('刷新', 'Refresh')}>
          ↻
        </button>
        <button
          role="switch"
          aria-checked={!!enabled}
          disabled={enabled == null}
          title={l(
            '步骤明细复用可见聊天记录，不另存正文',
            'Step details reuse visible chat history. Message bodies are not stored separately',
          )}
          onClick={async () => {
            if (await ask({ op: 'enable', enabled: !enabled })) void refresh()
          }}
        >
          <i />
          {enabled ? l('采集中', 'Recording') : l('开启采集', 'Record')}
        </button>
      </header>
      <div className="ci-scroll" key={id}>
        <main>
          {error && (
            <p role="alert">
              {l('记录暂不可用或已删除，请刷新。', 'Unavailable or removed. Refresh to retry.')}
            </p>
          )}
          {id ? (
            trace && (
              <>
                {index >= 0 && siblings.length > 1 && (
                  <div className="ci-line ci-history">
                    <button disabled={!siblings[index + 1]} onClick={() => go(siblings[index + 1].id)}>
                      ‹ {l('上一轮', 'Previous')}
                    </button>
                    <small>
                      {l('会话回放', 'Session replay')} · {siblings.length - index} / {siblings.length}
                    </small>
                    <button disabled={!siblings[index - 1]} onClick={() => go(siblings[index - 1].id)}>
                      {l('下一轮', 'Next')} ›
                    </button>
                  </div>
                )}
                <Replay
                  key={trace.id}
                  r={trace}
                  title={title(trace)}
                  ask={ask}
                  getSocket={getSocket}
                  open={() => onOpen(trace.session, trace.event)}
                />
              </>
            )
          ) : (
            <>
              <div className={'ci-line ci-filters' + (learning ? ' ci-filters-learn' : '')}>
                <button className={view === 'overview' ? 'pick' : ''} onClick={() => setTab('overview')}>
                  {l('执行概览', 'Overview')}
                </button>
                <button className={view === 'compare' ? 'pick' : ''} onClick={() => setTab('compare')}>
                  {l('对照评估', 'Compare')}
                </button>
                {learning && (
                  <button className={view === 'learning' ? 'pick' : ''} onClick={() => setTab('learning')}>
                    {l('学习', 'Learning')}
                  </button>
                )}
                <div className="ci-push" />
                {view !== 'learning' && (
                <>
                <select
                  aria-label={l('会话', 'Session')}
                  value={sid}
                  onChange={(e) => {
                    setSid(e.target.value)
                    setIssue(undefined)
                  }}
                >
                  <option value="">{l('全部会话', 'All sessions')}</option>
                  {Array.from(options, ([v, label]) => (
                    <option value={v} key={v}>
                      {label}
                    </option>
                  ))}
                </select>
                <select
                  aria-label={l('时间', 'Window')}
                  value={days}
                  onChange={(e) => {
                    setDays(+e.target.value)
                    setIssue(undefined)
                    setSid('')
                  }}
                >
                  {[1, 7, 30].map((n) => (
                    <option value={n} key={n}>
                      {n === 1 ? '24 h' : n + l(' 天', ' days')}
                    </option>
                  ))}
                </select>
                </>
                )}
              </div>
              {view === 'learning' ? (
                <Learning
                  getSocket={getSocket}
                  recording={enabled}
                  onEnableRecording={async () => {
                    if (await ask({ op: 'enable', enabled: true })) void refresh()
                  }}
                />
              ) : (
              <>
              {enabled === false && (
                <p className="ci-note">
                  {l(
                    '采集已关。开启后记录新任务的步骤与指标。明细复用可见聊天记录，不另存正文。',
                    'Off. Record new task steps and metrics. Step details reuse visible chat history without storing message bodies separately.',
                  )}
                </p>
              )}
              {!filtered.length ? (
                <div className="ci-empty">
                  {enabled == null
                    ? '…'
                    : enabled
                      ? l(
                          '当前范围没有任务。发送一条消息，再来查看执行轨迹。',
                          'No traces in this window. Send a message to begin.',
                        )
                      : l('开启采集，了解一次任务如何完成。', 'Enable recording to see how tasks run.')}
                </div>
              ) : view === 'compare' ? (
                <>
                  <h3>{l('按来源验收', 'Evaluation by source')}</h3>
                  <p>
                    {l(
                      '按轮统计，运行中除外。点击信号查看最近一例，信号只用于定位。',
                      'Per turn, excluding live runs. Open the latest example for each signal to investigate.',
                    )}
                  </p>
                  {evaluate(filtered).map((g) => (
                    <section key={g.source} className="ci-eval">
                      <div className="ci-line">
                        <strong>
                          {word(g.source)} · {g.n}
                        </strong>
                        <span>
                          {word('ended')} {g.ended} · {word('failed')} {g.failed}
                        </span>
                        {!!g.aborted && (
                          <span>
                            {word('aborted')} {g.aborted}
                          </span>
                        )}
                        {!!g.interrupted && (
                          <span>
                            {word('interrupted')} {g.interrupted}
                          </span>
                        )}
                        <div className="ci-push" />
                        <small>
                          {l('通过 / 已验收', 'Passed / rated')} {ratio(g.passed, g.judged)} ·{' '}
                          {word('unknown')} {g.unknown}
                        </small>
                      </div>
                      <div className="ci-line">
                        {(
                          [
                            [
                              l('末次插话后多条回复', 'Multiple replies after last steer'),
                              g.multipleReplies,
                            ],
                            [l('已结束但未通过', 'Ended but rejected'), g.endedRejected],
                            [l('失败且无模型或工具调用记录', 'Failed without recorded calls'), g.noCalls],
                            [l('审批扩展未就绪', 'Approval guard unavailable'), g.guardBlocked],
                            [l('失败且出现模型请求错误', 'Failed with model errors'), g.modelErrors],
                          ] as const
                        ).map(
                          ([label, hit]) =>
                            hit.id && (
                              <button key={label} onClick={() => go(hit.id!)}>
                                {label} · {hit.n} ↗
                              </button>
                            ),
                        )}
                        {g.checks.map(
                          (c) =>
                            c.unknown < g.n && (
                              <span key={c.criterion}>
                                {word(c.criterion)} {ratio(c.pass, g.n - c.unknown)}
                                {c.fail.id && (
                                  <button onClick={() => go(c.fail.id!)}>
                                    {word('fail')} · {c.fail.n} ↗
                                  </button>
                                )}
                              </span>
                            ),
                        )}
                      </div>
                    </section>
                  ))}
                  <h3>{l('对照组与实验组', 'Control and treatment')}</h3>
                  <p>
                    {l(
                      '在任务回放中标记 A 或 B。请使用相同任务、模型和验收标准。分组只做描述性比较。',
                      'Assign A or B in replay. Match tasks, models and criteria. Descriptive only.',
                    )}
                  </p>
                  {delta != null && (
                    <div className="ci-selection ci-difference">
                      <strong>{l('B 相对 A', 'B vs A')}</strong>
                      <span>
                        P50 {delta > 0 ? '+' : delta < 0 ? '−' : ''}
                        {ms(Math.abs(delta))}
                      </span>
                      {tokenDelta != null && (
                        <span>
                          {l('平均用量', 'Avg tokens')} {tokenDelta > 0 ? '+' : ''}
                          {count(tokenDelta)}
                        </span>
                      )}
                      <small>
                        {l('样本', 'Samples')} A {runs.A.durationN} · B {runs.B.durationN}
                      </small>
                    </div>
                  )}
                  <div className="ci-table">
                    <table>
                      <thead>
                        <tr>
                          {[l('分组', 'Group'), 'N', ...columns].map((x) => (
                            <th key={x} scope="col">
                              {x}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {[{ version: 'A', ...runs.A }, { version: 'B', ...runs.B }, ...runs.releases].map(
                          (x, i) => (
                            <tr key={i}>
                              <td title={x.version}>
                                {i >= 2 ? l('版本 ', 'Build ') : ''}
                                {x.version.slice(0, 10)}
                              </td>
                              <td>
                                <small aria-hidden="true">N = </small>
                                {x.n}
                              </td>
                              {[
                                ms(x.p50),
                                ms(x.p95),
                                ms(x.firstP50),
                                textSummary(x),
                                x.failed,
                                ratio(x.passed, x.judged),
                                x.metered ? count(Math.round(x.tokens / x.metered)) : '—',
                              ].map((value, j) => (
                                <td key={columns[j]}>
                                  <small aria-hidden="true">{columns[j]}</small>
                                  {value}
                                </td>
                              ))}
                            </tr>
                          ),
                        )}
                      </tbody>
                    </table>
                  </div>
                  <p>
                    {l(
                      '下方版本行按控制面发布版本统计。空值代表没有样本，验收只计算手动标记。',
                      'Release rows use the controller version. Dashes mean no data. Only explicit verdicts count.',
                    )}
                  </p>
                </>
              ) : (
                <>
                  <div className="ci-metrics">
                    {report.map(([k, v, d, extra]) => (
                      <div key={k}>
                        <small>{k}</small>
                        <b>{v}</b>
                        <small>{d}</small>
                        {extra && (
                          <small style={{ display: 'flex', flexWrap: 'wrap', columnGap: 6 }}>
                            <span style={{ whiteSpace: 'nowrap' }}>{extra[0]}</span>{' '}
                            <span style={{ whiteSpace: 'nowrap' }}>{extra[1]}</span>{' '}
                            <span style={{ whiteSpace: 'nowrap' }}>{extra[2]}</span>{' '}
                            <span style={{ whiteSpace: 'nowrap' }}>{extra[3]}</span>
                          </small>
                        )}
                      </div>
                    ))}
                  </div>
                  <div className="ci-grid">
                    <div>
                      <div className="ci-line ci-chart-head">
                        <h3>{l('耗时趋势', 'Duration')}</h3>
                        <div className="ci-push" />
                        <button
                          className={!daily ? 'pick' : ''}
                          onClick={() => {
                            setDaily(false)
                            setHighlight(undefined)
                          }}
                        >
                          {l('逐轮', 'Runs')}
                        </button>
                        <button
                          className={daily ? 'pick' : ''}
                          onClick={() => {
                            setDaily(true)
                            setHighlight(undefined)
                          }}
                        >
                          {days === 1 ? '1h' : '24h'} P50
                        </button>
                      </div>
                      <div className="ci-trend" onMouseLeave={() => setHighlight(undefined)}>
                        {buckets.map((x, i) => (
                          <button
                            key={i}
                            aria-label={time(x.start) + ' · n=' + x.n + ' · ' + ms(x.p50)}
                            className={highlight === i ? 'focus' : ''}
                            onClick={() => (x.id ? go(x.id) : setHighlight(i))}
                            onMouseEnter={() => setHighlight(i)}
                            onFocus={() => setHighlight(i)}
                          >
                            <i
                              data-failed={x.failed}
                              style={{
                                height: x.n ? Math.max(5, (94 * (x.p50 || 0)) / peak) + '%' : 2,
                                opacity: x.n ? 1 : 0.16,
                              }}
                            />
                            {x.n > 0 && buckets.length <= 6 && <span>{ms(x.p50)}</span>}
                          </button>
                        ))}
                      </div>
                      <small>
                        {focus
                          ? time(focus.start) + ' · ' + ms(focus.p50) + (daily ? ' · n=' + focus.n : '')
                          : '—'}
                      </small>
                    </div>
                    <div>
                      <h3>
                        {l('时间分布', 'Duration share')}{' '}
                        <small>
                          {ms(total)} · {l('已去重', 'Exclusive')}
                        </small>
                      </h3>
                      <div className="ci-stack">
                        {lanesWithOther.map((k) => (
                          <i key={k} data-kind={k} style={{ flex: s.totals[k] }} />
                        ))}
                      </div>
                      <div className="ci-legend">
                        {lanesWithOther
                          .filter((k) => s.totals[k])
                          .sort((a, b) => s.totals[b] - s.totals[a])
                          .map((k) => (
                            <span key={k}>
                              <i data-kind={k} />
                              {word(k)} {share(s.totals[k], total)}
                            </span>
                          ))}
                      </div>
                    </div>
                  </div>
                  {!!issues.length && (
                    <div className="ci-notes">
                      {issues.map((k) => (
                        <button
                          key={k}
                          className={issue === k ? 'pick' : ''}
                          onClick={() => setIssue(issue === k ? undefined : k)}
                        >
                          <b>{s.findings[k]}</b> {tips[k]}
                        </button>
                      ))}
                    </div>
                  )}
                </>
              )}
              <h3>
                {l('执行轨迹', 'Traces')} <small>{list.length}</small>{' '}
                {issue && <button onClick={() => setIssue(undefined)}>{l('清除筛选', 'Reset')} ×</button>}
              </h3>
              {list.slice(0, limit).map((r) => (
                <button data-trace={r.id} className="ci-row" key={r.id} onClick={() => go(r.id)}>
                  <div>
                    <strong>
                      {(sessionCounts.get(r.session) ?? 0) > 1 && (
                        <span className="ci-num">#{order.get(r.id)}</span>
                      )}
                      {title(r)}
                    </strong>
                    <small>
                      {time(r.start)} · {word(r.source)} · {r.version.slice(0, 7)}
                    </small>
                  </div>
                  <div className="ci-stack ci-mini">
                    {lanesWithOther.map((k) => (
                      <i key={k} data-kind={k} style={{ flex: r.times[k] }} />
                    ))}
                  </div>
                  <span>
                    {r.cohort} {r.verdict !== 'unknown' && word(r.verdict)}{' '}
                    {r.issues.length ? '△ ' + r.issues.length : ''}
                  </span>
                  <small>
                    {r.calls} LLM · {r.tools} {l('工具', 'tools')}
                  </small>
                  <span data-state={r.state}>{word(r.state)}</span>
                  <b>{ms(r.ms)}</b>
                </button>
              ))}
              {limit < list.length && (
                <button onClick={() => setLimit(limit + 30)}>{l('加载更多', 'More')}</button>
              )}
              <footer>
                {l(
                  '明细复用可见聊天记录，不另存正文。指标保存在当前服务器，最长 30 天或最近 2,000 轮。关闭后保留已有记录。开放模式下所有访客共享。',
                  'Details reuse visible chat history. Message bodies are not stored separately. Metrics stay on this server for up to 30 days or 2,000 turns. Turning off retains records. Shared in open mode.',
                )}
                {!!rows.length && (
                  <button
                    onClick={async () => {
                      if (
                        confirm(
                          l(
                            '永久清除全部 Insights 记录和标记？不影响聊天。',
                            'Permanently remove all Insights data and grades? Chats are kept.',
                          ),
                        ) &&
                        (await ask({ op: 'clear' }))
                      ) {
                        setSid('')
                        setIssue(undefined)
                        void refresh()
                      }
                    }}
                  >
                    {l('清除记录', 'Clear')}
                  </button>
                )}
              </footer>
            </>
          )}
              </>
              )}
        </main>
      </div>
    </div>
  )
}
function Replay({
  r,
  title,
  open,
  ask,
  getSocket,
}: {
  r: InsightTrace
  title: string
  open: () => void
  ask: (q: InsightQuery) => Promise<unknown>
  getSocket: () => Socket | null
}) {
  const { l, word, tips } = useLabels()
  const [cursor, setCursor] = useState<number>()
  const [play, setPlay] = useState(false)
  const end = cursor ?? r.ms
  useEffect(() => {
    if (!play) return
    const t = setInterval(
      () => setCursor((c) => Math.min(r.ms, (c ?? 0) + Math.max(1, Math.ceil(r.ms / 160)))),
      50,
    )
    return () => clearInterval(t)
  }, [play, r.ms])
  useEffect(() => {
    if (end >= r.ms) setPlay(false)
  }, [end, r.ms])
  const u = r.usage
  const major = lanesWithOther.reduce((a, b) => (r.times[b] > r.times[a] ? b : a))
  const heavy = r.steps.reduce(
    (max, s, i) =>
      s.lane === major && (s.end ?? r.ms) - s.at > max.ms ? { i, ms: (s.end ?? r.ms) - s.at } : max,
    { i: -1, ms: 0 },
  )
  const longest = r.steps[heavy.i]
  const [selected, select] = useState<number>()
  const detail = r.steps[selected ?? (heavy.i >= 0 ? heavy.i : r.steps.findIndex((s) => s.lane === 'model'))]
  const [detailState, setDetailState] = useState<StepDetailState>()
  const detailCache = useRef(new Map<string, StepDetailData>())
  const detailSeq = useRef(0)
  useEffect(
    () => () => {
      detailSeq.current++
    },
    [],
  )
  const loadDetail = useCallback(
    async (index: number, force = false) => {
      const key = `${r.id}:${index}`
      const cached = detailCache.current.get(key)
      if (!force && cached) {
        detailSeq.current++
        setDetailState({ status: 'ok', data: cached })
        return
      }
      const req = ++detailSeq.current
      setDetailState({ status: 'loading' })
      try {
        const socket = getSocket()
        if (!socket) throw new Error('socket unavailable')
        const res = (await socket
          .timeout(8000)
          .emitWithAck('insights', { op: 'detail', id: r.id, index })) as
          | { ok?: boolean; detail?: StepDetailData }
          | null
          | undefined
        if (req !== detailSeq.current) return
        if (!res || res.ok !== true || !res.detail || typeof res.detail !== 'object') {
          setDetailState({ status: 'error' })
          return
        }
        const d = res.detail
        const clean: StepDetailData = {
          input: typeof d.input === 'string' ? d.input : undefined,
          output: typeof d.output === 'string' ? d.output : undefined,
          note: typeof d.note === 'string' ? d.note : undefined,
          truncated: d.truncated === true,
        }
        if (r.state !== 'live') {
          if (detailCache.current.size >= 12)
            detailCache.current.delete(detailCache.current.keys().next().value!)
          detailCache.current.set(key, clean)
        }
        setDetailState({ status: 'ok', data: clean })
      } catch {
        if (req === detailSeq.current) setDetailState({ status: 'error' })
      }
    },
    [getSocket, r.id, r.state],
  )
  useEffect(() => {
    if (selected != null && r.steps[selected]) void loadDetail(selected)
    // Only re-fetch when the clicked step index or trace changes, not on live trace polls.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, loadDetail])
  const okDetail = detailState?.status === 'ok' ? detailState.data : undefined
  const detailInput = okDetail?.input ? okDetail.input : undefined
  const detailOutput = okDetail?.output ? okDetail.output : undefined
  const detailNote =
    okDetail?.note === 'privateLegacy'
      ? l('历史匹配。已隐藏敏感内容。', 'Historical match. Sensitive content hidden.')
      : okDetail?.note === 'private'
        ? l('已隐藏敏感内容。', 'Sensitive content hidden.')
        : okDetail?.note === 'visible'
          ? l(
              '本次新增的可见内容，省略系统提示和私有推理。',
              'Visible changes only. System prompts and private reasoning are omitted.',
            )
          : okDetail?.note === 'legacy'
            ? l('按时间与工具匹配的历史记录。', 'Historical match by time and tool.')
            : undefined
  const firstWait = longest?.firstByte == null ? 0 : longest.firstByte - longest.at
  const advice =
    major === 'model'
      ? longest?.reasoningMs && longest.reasoningMs > heavy.ms / 2 && longest.reasoningMs >= 1000
        ? l(
            '第 ' +
              (heavy.i + 1) +
              ' 步推理耗时 ' +
              ms(longest.reasoningMs) +
              '。同类任务可对照较低的推理强度，复核验收结果。',
            'Step ' +
              (heavy.i + 1) +
              ' spent ' +
              ms(longest.reasoningMs) +
              ' reasoning. Test lower effort on matched tasks and check quality.',
          )
        : firstWait > heavy.ms / 2
          ? l(
              '首包等待占主导，可对照测试更短的输入或更快的模型。',
              'Time to first data dominates. Compare smaller inputs or a faster model.',
            )
          : l('优先检查请求轮次与输出长度。', 'Review request count and output size.')
      : major === 'approval'
        ? l('先核对人工审批的等待时间。', 'Check time waiting for approval.')
        : major === 'tool'
          ? l('检查耗时最长的工具能否减少往返。', 'Review the longest tool for extra round trips.')
          : major === 'sandbox'
            ? l('对照冷启动和复用环境的准备时间。', 'Compare cold and warm setup.')
            : major === 'other'
              ? l('当前间隔没有足够的事件可供归因。', 'No events account for these intervals.')
              : ''
  const inspector = (
    <>
      {detail && detail.at <= end && (
        <div className="ci-selection">
          <strong>
            #{r.steps.indexOf(detail) + 1} · {detail.name || word(detail.lane)}
          </strong>
          {detail.lane === 'context' && (
            <span>
              {l('提示词估算', 'Est. prompt')} {count(r.context?.tokens)} · {l('层数', 'Layers')}{' '}
              {count(r.context?.layers)}
            </span>
          )}
          {detail.lane === 'reply' && (
            <span>
              {l('首次可见文本', 'First visible text')} +{ms(detail.at)}
            </span>
          )}
          {detail.lane !== 'model' && detail.end != null && detail.end <= end && (
            <span>
              +{ms(detail.at)} → +{ms(detail.end)} · {ms(detail.end - detail.at)}
            </span>
          )}
          {detail.lane === 'model' && detail.end != null && detail.end <= end && (
            <>
              <span>
                {l('输入', 'Input')} {count(detail.usage?.input)}
              </span>
              <span>
                {l('输出', 'Output')} {count(detail.usage?.output)}
              </span>
              <span>
                {l('缓存读 / 写', 'Cache R/W')} {count(detail.usage?.read)} / {count(detail.usage?.write)}
              </span>
              {detail.reasoningMs != null && (
                <span>
                  {l('推理', 'Reasoning')} {ms(detail.reasoningMs)}
                </span>
              )}
              <span>USD {cost(detail.usage?.usd)}</span>
            </>
          )}
          {selected == null ? (
            <small>{l('点选步骤查看明细', 'Select a step for details')}</small>
          ) : (
            <button type="button" onClick={() => select(undefined)}>
              {l('收起详情', 'Collapse')}
            </button>
          )}
        </div>
      )}
      {selected != null && r.steps[selected] && (
        <section className="ci-detail" aria-label={l('步骤输入输出', 'Step input and output')}>
          {(!detailState || detailState.status === 'loading') && (
            <div className="ci-detail-status" role="status">
              {l('正在加载步骤明细…', 'Loading step detail…')}
            </div>
          )}
          {detailState?.status === 'error' && (
            <div className="ci-detail-status" role="alert">
              <span>{l('明细加载失败或暂不可用。', 'Step detail unavailable or failed to load.')}</span>
              <button type="button" onClick={() => void loadDetail(selected, true)}>
                {l('重试', 'Retry')}
              </button>
            </div>
          )}
          {detailState?.status === 'ok' && (
            <>
              {detailNote && <p className="ci-detail-note">{detailNote}</p>}
              {detailInput !== undefined && (
                <StepTextBlock
                  key={`${r.id}:${selected}:input`}
                  label={l('输入', 'Input')}
                  text={detailInput}
                  l={l}
                />
              )}
              {detailOutput !== undefined && (
                <StepTextBlock
                  key={`${r.id}:${selected}:output`}
                  label={l('输出', 'Output')}
                  text={detailOutput}
                  l={l}
                />
              )}
              {detailInput === undefined && detailOutput === undefined && (
                <p className="ci-detail-empty">
                  {detailNote
                    ? l(
                        '此步骤仅提供以上说明，没有输入或输出正文。',
                        'Only the note above is available for this step.',
                      )
                    : l('此步骤暂无输入或输出内容。', 'No input or output recorded for this step.')}
                </p>
              )}
              {okDetail?.truncated && (
                <small className="ci-detail-truncated">
                  {l(
                    '部分内容过长或不可用，仅展示可读取的片段。',
                    'Partial view. Some content is too large or unavailable.',
                  )}
                </small>
              )}
            </>
          )}
        </section>
      )}
    </>
  )
  return (
    <>
      <div className="ci-line">
        <span data-state={r.state}>{word(r.state)}</span>
        <small>
          {time(r.start)} · {r.policy ? l('已学习策略 ', 'Learned policy ') + r.policy.slice(0,10) : r.model} · {r.version.slice(0, 9)} · {r.sandbox}
        </small>
        {r.event && <button onClick={open}>{l('定位对话', 'Open turn')} ↗</button>}
      </div>
      <h2>{title}</h2>
      <div className="ci-metrics">
        {[
          [l('总耗时', 'Duration'), ms(r.ms)],
          [l('首个动作', 'First action'), ms(r.firstAction)],
          [l('首字', 'First text'), ms(r.firstText)],
          ['Tokens', count(tokens(r))],
          ['USD', cost(u?.usd)],
        ].map(([k, v]) => (
          <div key={k}>
            <small>{k}</small>
            <b>{v}</b>
          </div>
        ))}
      </div>
      <div className="ci-line">
        <h3>{l('执行回放', 'Replay')}</h3>
        <button
          disabled={!r.ms || r.state === 'live'}
          onClick={() => {
            if (end >= r.ms) setCursor(0)
            setPlay(!play)
          }}
        >
          {play ? 'Ⅱ' : '▶'}
        </button>
        <input
          aria-label={l('回放进度', 'Position')}
          type="range"
          min="0"
          max={r.ms}
          value={end}
          onChange={(e) => {
            setPlay(false)
            setCursor(+e.target.value)
          }}
        />
        <small>{ms(Math.round(end))}</small>
      </div>
      <div className="ci-water">
        {r.steps.map((s, i) => {
          const marker = ['steer', 'context', 'reply'].includes(s.lane)
          const stop = marker ? s.at : Math.min(end, s.end ?? r.ms)
          const shown = s.at <= end
          const complete = s.end != null && s.end <= end
          const first = s.firstByte != null && s.firstByte <= end ? s.firstByte - s.at : undefined
          const label = [
            s.messages != null ? s.messages + l(' 条消息', ' msgs') : '',
            first != null ? l('首包 ', 'First ') + ms(first) : '',
            complete && s.code ? 'HTTP ' + s.code : '',
            s.repeatOf != null ? '↻ #' + (s.repeatOf + 1) : '',
            complete && s.search ? [s.search.provider, s.search.count + l(' 条结果',' hits'),
              s.search.fallback && l('回退','fallback'),s.search.timeout && l('超时','timeout'),s.search.quota && l('限流','quota')].filter(Boolean).join(' · ') : '',
            complete && s.page ? s.page.chars + l(' 字符',' chars') + (s.page.truncated ? l(' · 截断',' · clipped') : '') : '',
            complete && s.page?.quotes ? l('原文匹配 ','Verbatim ') + s.page.quotes.matched + '/' + s.page.quotes.checked : '',
            complete && s.runtimeMs != null ? 'Pi ' + ms(s.runtimeMs) : '',
          ]
            .filter(Boolean)
            .join(' · ')
          return (
            <Fragment key={i}>
              <button
                className={'ci-step' + (s === detail ? ' current' : '')}
                aria-pressed={s === detail}
                aria-expanded={i === selected}
                style={{ visibility: shown ? 'visible' : 'hidden' }}
                onClick={() => {
                  detailSeq.current++
                  setDetailState(undefined)
                  select(selected === i ? undefined : i)
                }}
              >
                <div>
                  <span data-state={complete ? s.state : ''}>
                    {i + 1} · {s.name || word(s.lane)}{' '}
                    {complete && s.state !== 'ok' ? word(s.state ?? '') : ''}
                  </span>
                  <small>
                    <span>+{ms(s.at)}</span>
                    {label && label.split(' · ').map((part, j) => <span key={j}> · {part}</span>)}
                  </small>
                </div>
                <div className="ci-track">
                  <i
                    data-kind={s.lane}
                    data-failed={complete && s.state === 'error'}
                    style={{
                      left: (100 * s.at) / (r.ms || 1) + '%',
                      width: (100 * (stop - s.at)) / (r.ms || 1) + '%',
                    }}
                  />
                </div>
                <b>{marker ? '·' : ms(Math.round(stop - s.at))}</b>
              </button>
              {shown && selected === i && inspector}
            </Fragment>
          )
        })}
      </div>
      {selected == null && inspector}
      {r.ms > 0 && !r.dropped && (
        <p className="ci-evidence">
          <strong>
            {word(major)} · {ms(r.times[major])} · {share(r.times[major], r.ms)}
          </strong>{' '}
          {advice}
        </p>
      )}
      <p>
        {l('最长未归因间隔', 'Largest gap')} {ms(r.gap)} · {l('模型请求', 'LLM')} {r.calls} ·{' '}
        {l('工具错误', 'Tool errors')} {r.errors}/{r.tools} · {l('重复', 'Repeats')} {r.repeats} ·{' '}
        {l('重试', 'Retries')} {r.retries} · {l('插话', 'Steers')} {r.steers}
        {r.repliesAfterSteer != null && (
          <>
            {' '}
            · {l('末次插话后回复', 'Replies after last steer')} {r.repliesAfterSteer}
          </>
        )}
      </p>
      {r.dropped > 0 && (
        <p role="alert">{l('记录达到上限，部分步骤未展示。', 'Step limit reached. Partial trace.')}</p>
      )}
      {r.issues.map((i) => (
        <div className="ci-note" key={i}>
          {tips[i]}
        </div>
      ))}
      <h3>{l('上下文与用量', 'Context and usage')}</h3>
      <p>
        {l('交接', 'Handoffs')} {r.handoffs} · {l('系统提示词估算', 'Est. prompt')} {count(r.context?.tokens)}{' '}
        · {l('层数', 'Layers')} {count(r.context?.layers)} · {l('截断', 'Truncated')}{' '}
        {count(r.context?.truncated)} · {l('组装', 'Assembly')} {ms(r.context?.ms)}
      </p>
      <p>
        {l('输入', 'Input')} {count(u?.input)} · {l('输出', 'Output')} {count(u?.output)} ·{' '}
        {l('缓存读', 'Cache read')} {count(u?.read)} · {l('缓存写', 'Cache write')} {count(u?.write)} ·{' '}
        {u?.usd == null && l('定价未知', 'Price unknown')}
      </p>
      {r.state !== 'live' && (
        <div className="ci-line">
          <h3>{l('结果验收', 'Verdict')}</h3>
          {(['unknown', 'pass', 'fail'] as const).map((v) => (
            <button
              key={v}
              className={r.verdict === v ? 'pick' : ''}
              onClick={() => ask({ op: 'grade', id: r.id, verdict: v })}
            >
              {word(v)}
            </button>
          ))}
          <div className="ci-push" />
          <div className="ci-line ci-cohort">
            <small>{l('实验分组', 'Cohort')}</small>
            {(['A', 'B'] as const).map((c) => (
              <button
                key={c}
                className={r.cohort === c ? 'pick' : ''}
                onClick={() => ask({ op: 'grade', id: r.id, cohort: r.cohort === c ? '' : c })}
              >
                {c}
              </button>
            ))}
          </div>
        </div>
      )}
      {r.state !== 'live' && (
        <details className="ci-checks" key={r.id}>
          <summary>
            {l('分项验收', 'Individual checks')} · {Object.keys(r.checks ?? {}).length}/{criteria.length}
          </summary>
          <p>
            {l(
              '不适用的项目可留空。分项独立记录，不会改变结果验收。',
              'Skip checks that do not apply. Each is independent of the verdict.',
            )}
          </p>
          {criteria.map((criterion) => (
            <div key={criterion} className="ci-line" role="group" aria-label={word(criterion)}>
              <span>{word(criterion)}</span>
              {(['unknown', 'pass', 'fail'] as const).map((verdict) => (
                <button
                  key={verdict}
                  aria-pressed={(r.checks?.[criterion] ?? 'unknown') === verdict}
                  className={(r.checks?.[criterion] ?? 'unknown') === verdict ? 'pick' : ''}
                  onClick={() => ask({ op: 'grade', id: r.id, criterion, verdict })}
                >
                  {word(verdict)}
                </button>
              ))}
            </div>
          ))}
        </details>
      )}
      {r.guardBlocked && (
        <p className="ci-note">{l(
          '审批扩展未就绪，已拒绝执行。请检查运行时启动记录和沙箱资源。',
          'The approval guard was not ready. Check runtime startup logs and sandbox capacity.',
        )}</p>
      )}
      <footer>Trace · {r.id}</footer>
    </>
  )
}
