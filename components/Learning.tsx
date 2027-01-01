'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import type { Socket } from 'socket.io-client'
import type { LearningState, Trial } from '../shared/src/learning'
import { useI18n } from '@/lib/i18n'

type Op =
  | { op: 'state' }
  | { op: 'configure'; enabled?: boolean; limit?: number }
  | { op: 'run' }
  | { op: 'rollback' }
type Reply = { ok: true; state: LearningState } | { ok: false }

const ms = (n?: number) =>
  n == null
    ? '—'
    : n < 1000
      ? Math.round(n) + ' ms'
      : n < 60000
        ? (n / 1000).toFixed(2) + ' s'
        : Math.floor(n / 60000) + ' min ' + Math.floor((n / 1000) % 60) + ' s'
const num = (n?: number) => (n == null ? '—' : n.toLocaleString())
const cost = (n: number) => '$' + Number(n.toPrecision(4))
const kb = (n: number) => (n < 1024 ? n + ' B' : (n / 1024).toFixed(1) + ' KB')
const ratio = (a: number, b: number) => (b ? a + ' / ' + b : '—')
const share = (a: number, b: number) => (b ? ((a * 100) / b).toFixed(a > 0 && a * 10 < b ? 2 : 1) + '%' : '—')
const time = (n: number) =>
  new Date(n).toLocaleString(undefined, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })

const REASONS: Record<string, [string, string]> = {
  noProgram: ['未生成程序', 'No program returned'],
  timeout: ['探索请求超时', 'Research request timed out'],
  generating: ['正在编写策略', 'Writing a policy'],
  validating: ['等待独立评测', 'Awaiting evaluation'],
  passed: ['通过开发与独立验证', 'Passed dev and independent validation'],
  invalid: ['策略无效或不符合约束', 'Invalid strategy or violates constraints'],
  dev: ['未通过开发集检验', 'Did not pass development set'],
  blind: ['未通过独立盲测', 'Failed independent blind test'],
  regression: ['相对基线出现回退', 'Regressed against baseline'],
  duplicate: ['与已有策略重复', 'Duplicate of an existing strategy'],
  provider: ['模型服务异常，可稍后重试', 'Model provider error, retry later'],
  interrupted: ['运行中断，未完成验证', 'Interrupted before completion'],
  budget: ['达到每日请求或预算上限', 'Reached daily request or budget cap'],
  insufficient: ['同类历史样本不足', 'Not enough matching history samples'],
  unchanged: ['策略无实质变化', 'No effective change from current'],
  disabled: ['学习已关停，未执行或已撤回', 'Learning disabled or stopped'],
}
const STATUS: Record<Trial['status'], [string, string]> = {
  running: ['探索中', 'In progress'],
  active: ['生效中', 'Active'],
  rejected: ['未通过', 'Rejected'],
  retired: ['已退役', 'Retired'],
  withdrawn: ['已撤回', 'Withdrawn'],
  error: ['出错', 'Error'],
}
const Metric = ({ k, v, d }: { k: string; v: string; d: string }) => (
  <div>
    <small>{k}</small>
    <b>{v}</b>
    <small>{d}</small>
  </div>
)

export default function Learning({
  getSocket,
  recording,
  onEnableRecording,
}: {
  getSocket: () => Socket | null
  recording?: boolean
  onEnableRecording?: () => Promise<void>
}) {
  const { lang } = useI18n()
  const l = useCallback((zh: string, en: string) => (lang === 'zh' ? zh : en), [lang])
  const reasonText = (code?: string) =>
    code ? (Object.hasOwn(REASONS, code) ? l(REASONS[code][0], REASONS[code][1]) : code) : '—'
  const access = useRef('')
  const [unlock, setUnlock] = useState(false)
  const [state, setState] = useState<LearningState>()
  const [error, setError] = useState(false)
  const [busy, setBusy] = useState(false)
  const [limitDraft, setLimitDraft] = useState('')
  const seq = useRef(0)
  const busyRef = useRef(false)
  const pollRef = useRef(false)
  const retryOp = useRef<Op>({ op: 'state' })

  const send = useCallback(
    async (p: Op, quiet = false): Promise<boolean> => {
      if (quiet ? busyRef.current || pollRef.current : busyRef.current) return false
      if (quiet) pollRef.current = true
      else {
        busyRef.current = true
        setBusy(true)
      }
      const req = ++seq.current
      try {
        const sock = getSocket()
        if (!sock) throw new Error('offline')
        const res = (await sock.timeout(8000).emitWithAck('learning', { ...p, key: access.current })) as
          | Reply
          | undefined
        if (req !== seq.current) return false
        if (!res || res.ok !== true || !res.state) {
          retryOp.current = p
          setError(true)
          return false
        }
        if (res.state.manage) setUnlock(false)
        setState(res.state)
        setError(false)
        return true
      } catch {
        if (req === seq.current && !quiet) {
          retryOp.current = p
          setError(true)
        }
        return false
      } finally {
        if (quiet) pollRef.current = false
        else {
          busyRef.current = false
          setBusy(false)
        }
      }
    },
    [getSocket],
  )

  useEffect(() => {
    void send({ op: 'state' })
    return () => {
      seq.current++
    }
  }, [send])

  const running = !!state?.running
  useEffect(() => {
    if (!running) return
    const tick = () => {
      if (!document.hidden) void send({ op: 'state' }, true)
    }
    const timer = setInterval(tick, 3000)
    document.addEventListener('visibilitychange', tick)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [running, send])

  const limit = state?.limit
  useEffect(() => {
    if (limit != null) setLimitDraft(String(limit))
  }, [limit])
  const commitLimit = () => {
    if (!state || busy) return
    const max = Math.max(1, state.cap)
    const raw = Number(limitDraft)
    const next = Number.isFinite(raw) ? Math.min(max, Math.max(1, Math.round(raw))) : state.limit
    setLimitDraft(String(next))
    if (next !== state.limit) void send({ op: 'configure', limit: next })
  }

  if (!state) {
    return (
      <div className="ci-empty">
        {error ? (
          <>
            <p role="alert">
              {l(
                '学习状态加载失败，请检查连接后重试。',
                'Failed to load learning state. Check connection and retry.',
              )}
            </p>
            <button disabled={busy} onClick={() => void send({ op: 'state' })}>
              {l('重试', 'Retry')}
            </button>
          </>
        ) : (
          l('正在加载学习状态…', 'Loading learning state…')
        )}
      </div>
    )
  }

  const activeTrial = state.trials.find((t) => t.status === 'active')
  const cap = Math.max(1, state.cap)
  const heads = [
    l('版本', 'Version'),
    l('状态与原因', 'Status & reason'),
    l('开发集', 'Dev'),
    l('独立盲测', 'Blind test'),
    l('体积', 'Size'),
    l('复用 / 回退', 'Hits / fallback'),
    l('探索耗时', 'Elapsed'),
  ]
  const h = state.history
  const audit = state.evidence
  return (
    <div className="ci-learning">
      {error && (
        <p role="alert" className="ci-note">
          {l('学习请求失败或超时。', 'Learning request failed or timed out.')}{' '}
          <button disabled={busy} onClick={() => void send(retryOp.current)}>
            {l('重试', 'Retry')}
          </button>{' '}
          <button disabled={busy} onClick={() => void send({ op: 'state' })}>
            {l('刷新状态', 'Refresh state')}
          </button>
        </p>
      )}
      {state.lastError && (
        <p className="ci-note">
          <b>{l('最近错误', 'Last error')}</b> · {reasonText(state.lastError)}
        </p>
      )}
      <div className="ci-line ci-lhead">
        <h3>{l('一次查询，直接回答', 'Read metrics in one call')}</h3>
        <div className="ci-push" />
        <button disabled={busy} onClick={() => void send({ op: 'state' })}>
          {l('刷新', 'Refresh')}
        </button>
        {!state.manage && <button onClick={() => setUnlock(!unlock)}>{l('管理', 'Manage')}</button>}
      </div>
      {unlock && (
        <form
          className="ci-line ci-lkey"
          onSubmit={(e) => {
            e.preventDefault()
            access.current = String(new FormData(e.currentTarget).get('key') ?? '').trim()
            e.currentTarget.reset()
            void send({ op: 'state' })
          }}
        >
          <input
            required
            type="password"
            autoComplete="off"
            maxLength={128}
            name="key"
            placeholder={l('本机学习管理密钥', 'Host learning key')}
            aria-label={l('管理密钥', 'Management key')}
          />
          <button type="submit" disabled={busy}>
            {l('解锁', 'Unlock')}
          </button>
          {access.current && !state.manage && !busy && (
            <small role="alert">{l('密钥无效', 'Invalid key')}</small>
          )}
        </form>
      )}
      {state.manage && (
        <div className="ci-line ci-lbar">
          <button
            role="switch"
            aria-checked={state.enabled}
            disabled={busy || (!state.enabled && recording !== true)}
            title={
              recording !== true && !state.enabled
                ? l('需先开启 Insights 采集', 'Enable Insights recording first')
                : undefined
            }
            onClick={() => void send({ op: 'configure', enabled: !state.enabled })}
          >
            <i />
            {state.enabled ? l('学习已开启', 'Learning on') : l('开启学习', 'Enable learning')}
          </button>
          <label className="ci-llimit">
            {l('每日上限', 'Daily cap')}
            <input
              type="number"
              min={1}
              max={cap}
              value={limitDraft}
              disabled={busy}
              onChange={(e) => setLimitDraft(e.target.value)}
              onBlur={commitLimit}
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
              }}
            />
            <small>/ {num(cap)}</small>
          </label>
          <button
            disabled={busy || running || !state.enabled || state.used >= state.limit || recording !== true}
            onClick={() => void send({ op: 'run' })}
          >
            {running ? l('探索运行中…', 'Exploring…') : l('手动探索', 'Run exploration')}
          </button>
          <button disabled={busy || !state.active} onClick={() => void send({ op: 'rollback' })}>
            {l('撤回当前版本', 'Roll back')}
          </button>
        </div>
      )}
      <p className="ci-lusage">
        {l('今日探索请求', 'Model requests used today')} <b>{num(state.used)}</b> / {num(state.limit)} ·{' '}
        {l('硬上限', 'Host cap')} {num(cap)} · {running ? l('探索中', 'Running') : l('空闲', 'Idle')}
        {!state.manage &&
          ' · ' +
            (state.enabled ? l('已开启 · 只读', 'On · Read only') : l('已关闭 · 只读', 'Off · Read only'))}
      </p>
      <p className="ci-lnote">
        {l(
          '开启后，新样本可触发探索。每轮最多两次请求，额度按北京时间重置。',
          'New samples trigger up to two requests per round. Budget resets at midnight in Shanghai.',
        )}
      </p>
      {recording === false && (
        <p className="ci-note">
          {l(
            'Insights 采集已关闭：不可开启学习或运行探索，仍可关停学习、调整上限和回滚版本。',
            'Insights recording is off: cannot enable learning or run exploration, but you can still disable learning, change the limit or roll back.',
          )}{' '}
          {onEnableRecording && (
            <button disabled={busy} onClick={() => void onEnableRecording()}>
              {l('开启采集', 'Enable recording')}
            </button>
          )}
        </p>
      )}

      {!!audit?.pairs && (
        <section className="ci-evidence ci-lcompare">
          <h3>
            {l('同一请求，前后对照', 'Matched requests')}{' '}
            <small>{l(audit.pairs + ' 对', audit.pairs + ' pairs')}</small>
          </h3>
          <div className="ci-metrics ci-lmetrics">
            <Metric
              k={l('平均耗时', 'Mean duration')}
              v={ms(audit.beforeMs / audit.pairs) + ' → ' + ms(audit.afterMs / audit.pairs)}
              d={l('从提交到结束', 'End to end')}
            />
            <Metric
              k={l('核对正确', 'Correct outputs')}
              v={audit.previousCorrect + '/' + audit.pairs + ' → ' + audit.pairedCorrect + '/' + audit.pairs}
              d={l('按各自的工具快照', 'Against each tool snapshot')}
            />
            <Metric
              k={l('模型调用', 'Model calls')}
              v={num(audit.beforeCalls) + ' → ' + num(audit.afterCalls)}
              d={l('配对样本合计', 'Paired totals')}
            />
            <Metric
              k="Token"
              v={audit.unmetered ? '—' : num(audit.beforeTokens) + ' → ' + num(audit.afterTokens)}
              d={l('含缓存读写', 'Including cache')}
            />
          </div>
          <p className="ci-lnote">
            {l(
              '仅匹配同版本、同原文的先后两次执行，每条基线只用一次。探索消耗另计。',
              'Same release and exact text. Each prior baseline is used once. Research usage is separate.',
            )}
          </p>
          <p className="ci-lnote">
            {l('配对任务合计用时差 ', 'Observed time difference ')}
            {ms(Math.abs(audit.beforeMs - audit.afterMs))} ·{' '}
            {l('后台探索累计 ', 'Total background research ')}
            {ms(state.researchMs)}
            {(state.missingTokens > 0 || state.totalUsd == null) &&
              l(' · 成本数据不全，无法判断是否回本', ' · Incomplete cost data')}
          </p>
        </section>
      )}
      <h3 className="ci-lsec">
        {l('版本复用', 'Policy reuse')}{' '}
        <small>{state.active ? l('版本 ', 'Version ') + state.active.slice(0, 12) : ''}</small>
      </h3>
      <p className="ci-lnote">
        {l(
          '在旁聊中明确指定 cassia_insights 查询范围、指标和顺序时，已验证的策略可直接查询实时数字。其他问题仍交给模型。',
          'A verified policy can read live metrics in one call for explicit cassia_insights requests in side chats. Other requests continue to the model.',
        )}
      </p>
      {state.active && activeTrial ? (
        <div className="ci-metrics ci-lmetrics">
          <Metric
            k={l('真实复用次数', 'Real reuse hits')}
            v={num(activeTrial.hits)}
            d={
              audit?.checked
                ? l(
                    '近期核对 ' + audit.correct + '/' + audit.checked,
                    'Verified ' + audit.correct + '/' + audit.checked,
                  )
                : l('新任务实际命中', 'Actual hits on new tasks')
            }
          />
          <Metric
            k={l('策略与查询耗时', 'Policy and query time')}
            v={ms(activeTrial.hitMs)}
            d={
              l('单次均值 ', 'Avg per hit ') +
              ms(activeTrial.hits ? activeTrial.hitMs / activeTrial.hits : undefined)
            }
          />
          <Metric
            k={l('回退原路径', 'Fallbacks')}
            v={num(activeTrial.fallbacks)}
            d={
              l('占复用与回退 ', 'Of hits + fallbacks ') +
              share(activeTrial.fallbacks, activeTrial.hits + activeTrial.fallbacks)
            }
          />
        </div>
      ) : (
        <p className="ci-note">
          {state.active
            ? l(
                '生效版本统计尚未返回，稍后刷新查看。',
                'Live stats for the active version are not available yet. Refresh shortly.',
              )
            : l(
                '当前无生效版本，同类提问仍走原路径。策略通过验证后会在此统计真实复用。',
                'No active version; matching questions use the original path. Validated strategies report real reuse here.',
              )}
        </p>
      )}

      <h3 className="ci-lsec">{l('历史基线', 'Historical baseline')}</h3>
      <div className="ci-metrics ci-lmetrics">
        <Metric
          k={l('样本数', 'Matched samples')}
          v={num(h.matched)}
          d={l('历史重复提问', 'Repeated historical questions')}
        />
        <Metric
          k={l('核对正确', 'Verified correct')}
          v={num(h.correct)}
          d={l('正确率 ', 'Share ') + share(h.correct, h.matched)}
        />
        <Metric k={l('累计耗时', 'Total time')} v={ms(h.ms)} d={l('历史样本累计', 'Historical total')} />
        <Metric k="Token" v={num(h.tokens)} d={l('历史累计 Token', 'Historical total tokens')} />
        <Metric
          k={l('模型调用', 'Model calls')}
          v={num(h.calls)}
          d={l('历史累计调用', 'Historical total calls')}
        />
      </div>
      <p className="ci-lnote">
        {l(
          '基线来自最近 30 天的旁聊。按当时工具返回值核对，历史总量不代表实际节省。',
          'Last 30 days of side chats, checked against captured tool results. Historical totals are not savings.',
        )}
      </p>

      {audit?.search && (audit.search.searches > 0 || audit.search.reads > 0) && (() => {
        const m = audit.search
        return <details className="ci-patterns"><summary>{l('联网检索','Web research')} · {m.searches} {l('次搜索','searches')} · {m.reads} {l('次正文读取','reads')}</summary>
          <p>{l('近 30 天最多 96 条交互记录。逐字匹配只检查单来源短引，不能证明结论正确。','Up to 96 interactive traces over 30 days. Single-source quote matches do not establish correctness.')}</p>
          <div><b>{l('失败 / 重复','Failures / repeats')} {m.failed} / {m.repeated}</b>
            <span>{l('具备来源记录','With provider data')} {m.observed} · {l('空结果','Empty')} {m.empty} · {l('限流','Quota')} {m.quota} · {l('超时','Timeout')} {m.timeout}</span>
            <small>{l('回退后有结果','Recovered after fallback')} {m.recovered}/{m.fallback} · {l('正文读取失败','Read failures')} {m.readFailures} · {l('原文匹配','Verbatim')} {m.matched}/{m.checked}</small>
          </div>
          <p>{m.checked>m.matched ? l('优先回放引文不匹配的任务，核对截断与来源。','Review quote mismatches for truncation and source errors.') :
            m.failed || m.readFailures ? l('优先复测失败来源及回退耗时。','Replay failures and compare fallback latency.') :
            l('积累对照样本后再调整搜索策略。','Collect paired samples before changing routing.')}</p></details>
      })()}
      {!!audit?.patterns?.length && (
        <details className="ci-patterns">
          <summary>
            {l('还发现了哪些重复操作', 'Repeated tool sequences')} · {audit.patterns.length}
          </summary>
          <p>
            {l(
              '按累计耗时排序。仅观察近 30 天最多 96 条人工任务，其他操作尚需独立评测，未开放自动执行。',
              'Up to 96 recent interactive traces by total time. Other operations need independent checks before activation.',
            )}
          </p>
          {audit.patterns.map((x, i) => (
            <div key={i}>
              <b>{x.tools.join(' → ')}</b>
              <span>
                {l(x.runs + ' 次任务', x.runs + ' tasks')} · {ms(x.ms)} · {num(x.calls)}{' '}
                {l('次推理', 'calls')} · {x.metered ? num(x.tokens) : '—'} Token
              </span>
              <small>
                {l('排队与审批 ', 'Queue and approvals ')}
                {ms(x.waitMs)} · {l('失败 ', 'Failures ')}
                {x.failed} · {l('重试 ', 'Retries ')}
                {x.retries}
              </small>
            </div>
          ))}
        </details>
      )}
      <h3 className="ci-lsec">{l('研究总消耗', 'Total research consumption')}</h3>
      <div className="ci-metrics ci-lmetrics">
        <Metric
          k={l('探索耗时', 'Research time')}
          v={ms(state.researchMs)}
          d={l('含失败尝试', 'Including failed attempts')}
        />
        <Metric
          k="Token"
          v={state.missingTokens && !state.totalTokens ? '—' : num(state.totalTokens)}
          d={
            state.missingTokens
              ? l('其中 ' + state.missingTokens + ' 次用量未知', state.missingTokens + ' unknown usages')
              : l('累计模型 Token', 'Total model tokens')
          }
        />
        <Metric
          k={l('累计金额', 'Total cost')}
          v={state.totalUsd == null ? l('未知', 'Unknown') : cost(state.totalUsd)}
          d={
            state.totalUsd == null
              ? l('金额缺失显示未知', 'Amount unavailable')
              : l('服务商回报', 'Reported USD')
          }
        />
        <Metric
          k={l('缺少价格的请求', 'Unpriced calls')}
          v={num(state.unmetered)}
          d={l('不按免费计算', 'Excluded from cost totals')}
        />
      </div>

      <h3 className="ci-lsec">
        {l('实验履历', 'Experiment history')} <small>{state.trials.length}</small>
      </h3>
      <p className="ci-lnote">
        {l(
          '盲测分开列出经过安全校验的结果、程序原始结果和其中的历史留出样本。其余为合成题。',
          'Blind scores show guarded results, raw predictions and the held-out historical subset. The other cases are synthetic.',
        )}
      </p>
      {!state.trials.length ? (
        <div className="ci-empty">
          <p>
            {l(
              '开启学习后，将从重复的只读任务中挑选可验证的样本。',
              'Turn on learning to find verifiable repeated tasks.',
            )}
          </p>
          <button disabled={busy} onClick={() => void send({ op: 'state' })}>
            {l('刷新', 'Refresh')}
          </button>
        </div>
      ) : (
        <div className="ci-table ci-ltable">
          <table>
            <thead>
              <tr>
                {heads.map((x) => (
                  <th key={x} scope="col">
                    {x}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {state.trials.map((t) => {
                const st = STATUS[t.status]
                const hasBlind = t.blind != null && !!t.blindTotal
                return (
                  <tr key={t.id}>
                    <td title={t.version}>
                      {t.version.slice(0, 10) || '—'}
                      {t.method === 'guard' && (
                        <small className="ci-lsub">{l('收窄触发范围', 'Refine eligibility')}</small>
                      )}
                      <small className="ci-lsub">{time(t.at)}</small>
                    </td>
                    <td>
                      <span
                        data-state={
                          t.status === 'active' ? 'live' : t.status === 'error' ? 'error' : undefined
                        }
                      >
                        {st ? l(st[0], st[1]) : t.status}
                      </span>
                      <small className="ci-lsub" title={t.reason}>
                        {reasonText(t.reason)}
                      </small>
                    </td>
                    <td>
                      <small className="ci-lk" aria-hidden="true">
                        {heads[2]}
                      </small>
                      {t.version ? ratio(t.dev, t.devTotal) : '—'}
                    </td>
                    <td title={hasBlind ? undefined : l('本轮未进行盲测', 'No blind test for this round')}>
                      <small className="ci-lk" aria-hidden="true">
                        {heads[3]}
                      </small>
                      {hasBlind ? ratio(t.blind!, t.blindTotal!) : '—'}
                      {t.rawBlind != null && (
                        <small className="ci-lsub">
                          {l('原始 ', 'Raw ')}
                          {ratio(t.rawBlind, t.blindTotal!)}
                        </small>
                      )}
                      {t.realTotal != null && (
                        <small className="ci-lsub">
                          {l('历史 ', 'Real ')}
                          {ratio(t.realPassed!, t.realTotal)}
                        </small>
                      )}
                    </td>
                    <td>
                      <small className="ci-lk" aria-hidden="true">
                        {heads[4]}
                      </small>
                      {kb(t.bytes)}
                    </td>
                    <td>
                      <small className="ci-lk" aria-hidden="true">
                        {heads[5]}
                      </small>
                      {num(t.hits)} / {num(t.fallbacks)}
                    </td>
                    <td>
                      <small className="ci-lk" aria-hidden="true">
                        {heads[6]}
                      </small>
                      {ms(t.elapsedMs)}
                      {(t.tokens != null || t.usd != null) && (
                        <small className="ci-lsub">
                          {t.tokens != null ? num(t.tokens) + ' tok' : ''}
                          {t.tokens != null && t.usd != null ? ' · ' : ''}
                          {t.usd != null ? cost(t.usd) : ''}
                        </small>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
