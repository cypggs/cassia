'use client'

import { useState, type FormEvent } from 'react'
import {
  parseScheduleExpr,
  type ScheduledRunStatus,
  type ScheduledTaskKind,
  type ScheduledTaskRecord,
  type ScheduledTaskRunRecord,
  type ScheduledTaskStatus,
  type ScheduleMutationResult,
  type ScheduleRunNowResult,
} from '@cassia/shared'
import { useI18n, type I18nKey } from '@/lib/i18n'

const RUN_STATUS_KEY: Record<ScheduledRunStatus, I18nKey> = {
  running: 'schedules.run.running',
  reported: 'schedules.run.reported',
  suppressed: 'schedules.run.suppressed',
  baseline: 'schedules.run.baseline',
  unchanged: 'schedules.run.unchanged',
  failed: 'schedules.run.failed',
}

/**
 * 定时任务（Cron）与条件型 Hook 管理面板（CAS-280 Stage 4）：
 * 列表、新建、暂停/恢复、立即执行、删除、轮询/唤醒统计、最近运行结果与「今昔对比」判定展示。
 */
export function SchedulesPanel({
  tasks,
  runs,
  onBack,
  onRefresh,
  onCreate,
  onUpdate,
  onDelete,
  onRunNow,
  onOpenMainReport,
}: {
  tasks: ScheduledTaskRecord[]
  runs: ScheduledTaskRunRecord[]
  onBack(): void
  onRefresh(): void
  onCreate(payload: {
    title: string
    kind: ScheduledTaskKind
    scheduleExpr: string
    timezone?: string
    prompt: string
    checkScript?: string
    verifyScript?: string
    status?: ScheduledTaskStatus
  }): Promise<ScheduleMutationResult>
  onUpdate(
    taskId: string,
    patch: { status?: ScheduledTaskStatus; title?: string; scheduleExpr?: string; prompt?: string },
  ): Promise<ScheduleMutationResult>
  onDelete(taskId: string): Promise<boolean>
  onRunNow(taskId: string, forceWake?: boolean): Promise<ScheduleRunNowResult>
  onOpenMainReport(eventId?: string): void
}) {
  const { t, locale } = useI18n()
  const [creating, setCreating] = useState(false)
  const [title, setTitle] = useState('')
  const [kind, setKind] = useState<ScheduledTaskKind>('cron')
  const [scheduleExpr, setScheduleExpr] = useState('every 1h')
  const [prompt, setPrompt] = useState('')
  const [checkScript, setCheckScript] = useState('')
  const [verifyScript, setVerifyScript] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [runningId, setRunningId] = useState<string | null>(null)
  const [filterTaskId, setFilterTaskId] = useState<string | null>(null)

  const parsed = parseScheduleExpr(scheduleExpr)
  const reminder = kind === 'cron' && /^remind\s/i.test(scheduleExpr.trim())
  const exprValid = parsed && !(kind === 'hook' && /^(once|remind) /.test(parsed.normalized))
  const presets = kind === 'cron'
    ? ['remind 1m', 'once 1m', 'every 1m', '0 * * * *']
    : ['every 30s', 'every 1m', '0 * * * *']

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (submitting) return
    setError(null)
    if (!title.trim() || !prompt.trim()) {
      setError('请填写任务名称和指令')
      return
    }
    if (!exprValid) {
      setError('调度表达式不合法（如 `* * * * *`、`0 * * * *`、`every 1m`、`every 1h`、`every 30s`）')
      return
    }
    if (kind === 'hook' && !checkScript.trim()) {
      setError('条件型 Hook 必须填写轻量检查脚本')
      return
    }
    setSubmitting(true)
    try {
      const res = await onCreate({
        title: title.trim(),
        kind,
        scheduleExpr: scheduleExpr.trim(),
        prompt: prompt.trim(),
        checkScript: kind === 'hook' ? checkScript.trim() || undefined : undefined,
        verifyScript: reminder ? undefined : verifyScript.trim() || undefined,
      })
      if (!res.ok) {
        setError(res.error ?? '创建失败')
        return
      }
      setTitle('')
      setPrompt('')
      setCheckScript('')
      setVerifyScript('')
      setCreating(false)
    } finally {
      setSubmitting(false)
    }
  }

  const visibleRuns = filterTaskId ? runs.filter((r) => r.taskId === filterTaskId) : runs
  const taskTitleById = new Map(tasks.map((x) => [x.id, x.title] as const))

  return (
    <div className="schedules-panel" data-schedules-panel="1">
      <div className="space-bar">
        <button className="session-bar-btn" data-action="schedules-back" onClick={onBack}>
          ← {t('spaces.backToChat')}
        </button>
        <span className="space-bar-title">⏱ {t('schedules.title')}</span>
        <div className="space-bar-actions">
          <button
            className="send"
            data-action="schedule-new-toggle"
            onClick={() => {
              setCreating((v) => !v)
              setError(null)
            }}
          >
            {creating ? t('schedules.cancel') : t('schedules.newBtn')}
          </button>
          <button className="session-bar-btn" onClick={onRefresh} title={t('spaces.refresh')}>
            ↻
          </button>
        </div>
      </div>

      <div className="schedules-body">
        <p className="schedules-sub dim">{t('schedules.subtitle')}</p>

        {creating && (
          <form className="schedule-form" data-schedule-form="1" onSubmit={(e) => void handleSubmit(e)}>
            <div className="schedule-form-row">
              <label className="schedule-field">
                <span>{t('schedules.formTitle')}</span>
                <input
                  type="text"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="e.g. Hourly workspace summary"
                  required
                />
              </label>
              <label className="schedule-field">
                <span>{t('schedules.formKind')}</span>
                <div className="schedule-kind-tabs">
                  <button
                    type="button"
                    className={kind === 'cron' ? 'audit-filter on' : 'audit-filter'}
                    onClick={() => {
                      setKind('cron')
                      if (scheduleExpr === 'every 30s') setScheduleExpr('every 1h')
                    }}
                  >
                    ⏱ {t('schedules.kindCron')}
                  </button>
                  <button
                    type="button"
                    className={kind === 'hook' ? 'audit-filter on' : 'audit-filter'}
                    onClick={() => {
                      setKind('hook')
                      if (scheduleExpr === 'every 1h' || reminder || parsed?.normalized.startsWith('once ')) setScheduleExpr('every 30s')
                    }}
                  >
                    ⚡ {t('schedules.kindHook')}
                  </button>
                </div>
              </label>
            </div>

            <label className="schedule-field">
              <span>{t(kind === 'cron' ? 'schedules.formExpr' : 'schedules.hookExpr')}</span>
              <div className="schedule-expr-row">
                <input
                  type="text"
                  value={scheduleExpr}
                  onChange={(e) => setScheduleExpr(e.target.value)}
                  className={exprValid ? 'mono-input' : 'mono-input invalid'}
                  placeholder="* * * * * / 0 * * * * / every 1m"
                  required
                />
                <div className="schedule-presets">
                  {presets.map((p) => (
                    <button
                      type="button"
                      key={p}
                      className="preset-chip"
                      onClick={() => setScheduleExpr(p)}
                    >
                      {p === 'remind 1m' ? t('schedules.remind') : p === 'once 1m' ? t('schedules.once') : p}
                    </button>
                  ))}
                </div>
              </div>
            </label>

            <label className="schedule-field">
              <span>{t(reminder ? 'schedules.reminderText' : 'schedules.formPrompt')}</span>
              <textarea
                rows={2}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder={reminder ? undefined : "检查共享目录中的最新变化并向主聊天汇报关键要点…"}
                required
              />
            </label>

            {kind === 'hook' && (
              <label className="schedule-field">
                <span>{t('schedules.formCheckScript')}</span>
                <textarea
                  rows={2}
                  className="mono-input"
                  value={checkScript}
                  onChange={(e) => setCheckScript(e.target.value)}
                  placeholder="cat ~/watch-signal.txt 2>/dev/null || echo EMPTY"
                  required
                />
              </label>
            )}

            {!reminder && (
              <label className="schedule-field">
                <span>{t('schedules.formVerifyScript')}</span>
                <input
                  type="text"
                  className="mono-input"
                  value={verifyScript}
                  onChange={(e) => setVerifyScript(e.target.value)}
                  placeholder="test -f ~/alert.flag"
                />
              </label>
            )}

            {error && <div className="approval-err">{error}</div>}

            <div className="schedule-form-actions">
              <button type="button" className="ghost" onClick={() => setCreating(false)}>
                {t('schedules.cancel')}
              </button>
              <button type="submit" className="send" disabled={submitting || !exprValid}>
                {t('schedules.create')}
              </button>
            </div>
          </form>
        )}

        <div className="schedule-list" data-schedule-list="1">
          {tasks.length === 0 ? (
            <div className="empty-inline dim">{t('schedules.empty')}</div>
          ) : (
            tasks.map((task) => {
              const active = task.status === 'active'
              const selected = filterTaskId === task.id
              return (
                <div
                  key={task.id}
                  data-schedule-id={task.id}
                  data-schedule-status={task.status}
                  className={['schedule-card', !active && 'paused', selected && 'selected'].filter(Boolean).join(' ')}
                >
                  <div className="schedule-card-head">
                    <span className={`schedule-kind-pill ${task.kind}`}>
                      {task.kind === 'hook' ? `⚡ ${t('schedules.kindHook')}` : `⏱ ${t('schedules.kindCron')}`}
                    </span>
                    <strong
                      className="schedule-card-title"
                      onClick={() => setFilterTaskId(selected ? null : task.id)}
                    >
                      {task.title}
                    </strong>
                    <span className={`schedule-status-pill ${task.status}`}>
                      {active ? t('schedules.statusActive') : t('schedules.statusPaused')}
                    </span>
                    <code className="schedule-expr-pill">{task.scheduleExpr}</code>
                    <div className="schedule-card-actions">
                      <button
                        className="session-bar-btn"
                        data-action="schedule-toggle"
                        onClick={() =>
                          void onUpdate(task.id, { status: active ? 'paused' : 'active' })
                        }
                      >
                        {active ? `⏸ ${t('schedules.pause')}` : `▶ ${t(/^(once|remind) /.test(task.scheduleExpr) ? 'schedules.rearm' : 'schedules.resume')}`}
                      </button>
                      <button
                        className="session-bar-btn"
                        data-action="schedule-run"
                        disabled={runningId === task.id}
                        onClick={() => {
                          setRunningId(task.id)
                          void onRunNow(task.id, false).finally(() => setRunningId(null))
                        }}
                      >
                        ⚡ {t('schedules.runNow')}
                      </button>
                      <button
                        className="session-bar-btn danger-btn"
                        data-action="schedule-delete"
                        onClick={() => void onDelete(task.id)}
                      >
                        ×
                      </button>
                    </div>
                  </div>

                  <div className="schedule-card-prompt">{task.prompt}</div>

                  {task.checkScript && (
                    <div className="schedule-card-script dim">
                      <code>$ {task.checkScript}</code>
                    </div>
                  )}

                  <div className="schedule-card-meta dim">
                    {task.kind === 'hook' && (
                      <span>
                        {task.checkCount} {t('schedules.checks')} · {task.wakeCount} {t('schedules.wakes')}
                      </span>
                    )}
                    {task.kind === 'cron' && (
                      <span>
                        {task.wakeCount} {t('schedules.wakes')}
                      </span>
                    )}
                    {active && task.nextRunAt && (
                      <span>
                        · {t('schedules.nextRun')}:{' '}
                        {new Date(task.nextRunAt).toLocaleTimeString(locale, { hour12: false })}
                      </span>
                    )}
                    {task.lastRunStatus && (
                      <span className={`sched-run-pill ${task.lastRunStatus}`}>
                        {t(RUN_STATUS_KEY[task.lastRunStatus])}
                      </span>
                    )}
                  </div>

                  {task.lastRunSummary && (
                    <div className="schedule-card-summary dim">{task.lastRunSummary}</div>
                  )}
                </div>
              )
            })
          )}
        </div>

        <div className="schedule-runs-section">
          <div className="schedule-runs-head">
            <span>
              {t('schedules.recentRuns')}
              {filterTaskId && (
                <button className="preset-chip" onClick={() => setFilterTaskId(null)}>
                  {taskTitleById.get(filterTaskId) ?? filterTaskId} ×
                </button>
              )}
            </span>
            <span className="dim">{visibleRuns.length}</span>
          </div>

          {visibleRuns.length === 0 ? (
            <div className="empty-inline dim">{t('schedules.runsEmpty')}</div>
          ) : (
            <div className="schedule-runs-list" data-schedule-runs="1">
              {visibleRuns.map((run) => (
                <div key={run.id} className={`schedule-run-row status-${run.status}`} data-schedule-run-id={run.id}>
                  <div className="schedule-run-top">
                    <span className={`sched-run-pill ${run.status}`}>{t(RUN_STATUS_KEY[run.status])}</span>
                    <strong>{taskTitleById.get(run.taskId) ?? run.taskId.slice(0, 8)}</strong>
                    <span className="dim">
                      {run.agentAwakened ? 'Agent' : '0 token'}
                    </span>
                    <span className="schedule-run-time dim">
                      {new Date(run.startedAt).toLocaleTimeString(locale, { hour12: false })}
                    </span>
                    {run.reportEventId && (
                      <button
                        className="toast-action"
                        onClick={() => onOpenMainReport(run.reportEventId)}
                      >
                        {t('schedules.viewReport')} →
                      </button>
                    )}
                  </div>
                  {(run.nowThenReason || run.summary || run.error) && (
                    <div className="schedule-run-summary dim">
                      {run.error ? run.error : run.summary || run.nowThenReason}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
