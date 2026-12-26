'use client'

import { useCallback, useEffect, useState } from 'react'
import type {
  ApprovalAuditRecord,
  ApprovalCategory,
  ApprovalStatus,
  MemoryFileEntry,
  MemoryFileName,
} from '@cassia/shared'
import { useI18n, type I18nKey } from '@/lib/i18n'

const MEMORY_FILES: readonly MemoryFileName[] = ['SOUL.md', 'USER.md', 'MEMORY.md'] as const
const MAX_MEMORY_INJECT_CHARS = 4_000

const DESC_KEY: Record<MemoryFileName, I18nKey> = {
  'SOUL.md': 'memory.desc.SOUL.md',
  'USER.md': 'memory.desc.USER.md',
  'MEMORY.md': 'memory.desc.MEMORY.md',
}

/**
 * 共享 home 记忆与人格文件编辑器（SOUL.md / USER.md / MEMORY.md）。
 * 文件即记忆：用户随时直接查看、修改、恢复模板或删除，无黑盒向量库。
 */
export function MemoryView({
  active,
  files,
  revision,
  onLoad,
  onSave,
  onDelete,
  onReset,
}: {
  active: boolean
  files: MemoryFileEntry[]
  revision: number
  onLoad(): Promise<{ ok: boolean; files?: MemoryFileEntry[]; error?: string }>
  onSave(name: MemoryFileName, content: string): Promise<{ ok: boolean; file?: MemoryFileEntry; error?: string }>
  onDelete(name: MemoryFileName): Promise<{ ok: boolean; error?: string }>
  onReset(name: MemoryFileName): Promise<{ ok: boolean; file?: MemoryFileEntry; error?: string }>
}) {
  const { t } = useI18n()
  const [selected, setSelected] = useState<MemoryFileName>('USER.md')
  const [draft, setDraft] = useState('')
  const [dirty, setDirty] = useState(false)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [loadedOnce, setLoadedOnce] = useState(false)
  const [loadedRevision, setLoadedRevision] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [savedNotice, setSavedNotice] = useState(false)

  const currentFile = files.find((f) => f.name === selected)

  const refresh = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await onLoad()
      if (!res.ok) {
        setError(res.error ?? 'Failed to load memory files')
      } else {
        setLoadedOnce(true)
        setLoadedRevision(revision)
        const hit = res.files?.find((f) => f.name === selected)
        if (hit) {
          setDraft(hit.content)
          setDirty(false)
        }
      }
    } finally {
      setLoading(false)
    }
  }, [onLoad, revision, selected])

  // 首次打开记忆 tab 自动拉取共享 home 文件（并按需播种默认模板）
  useEffect(() => {
    if (active && !loadedOnce && !loading) {
      void refresh()
    }
  }, [active, loadedOnce, loading, refresh])

  // 切文件 tab 时同步内容
  useEffect(() => {
    if (!currentFile) return
    setDraft(currentFile.content)
    setDirty(false)
    setSavedNotice(false)
    setError(null)
  }, [selected, currentFile?.content, currentFile?.exists])

  // 若 Agent 写回了 MEMORY.md 且当前用户没有未保存草稿，切回或处于本 tab 时自动同步
  useEffect(() => {
    if (active && loadedOnce && revision > loadedRevision && !dirty && !loading) {
      void refresh()
    }
  }, [active, loadedOnce, revision, loadedRevision, dirty, loading, refresh])

  const handleSave = async () => {
    setSaving(true)
    setError(null)
    try {
      const res = await onSave(selected, draft)
      if (!res.ok) {
        setError(res.error ?? 'Save failed')
      } else {
        setDirty(false)
        setSavedNotice(true)
        setLoadedRevision(revision)
        setTimeout(() => setSavedNotice(false), 2500)
      }
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async () => {
    setSaving(true)
    setError(null)
    try {
      const res = await onDelete(selected)
      if (!res.ok) {
        setError(res.error ?? 'Delete failed')
      } else {
        setDraft('')
        setDirty(false)
      }
    } finally {
      setSaving(false)
    }
  }

  const handleReset = async () => {
    setSaving(true)
    setError(null)
    try {
      const res = await onReset(selected)
      if (!res.ok) {
        setError(res.error ?? 'Reset failed')
      } else if (res.file) {
        setDraft(res.file.content)
        setDirty(false)
        setSavedNotice(true)
        setTimeout(() => setSavedNotice(false), 2500)
      }
    } finally {
      setSaving(false)
    }
  }

  const staleRemote = loadedOnce && revision > loadedRevision && dirty

  return (
    <div className="memory-panel" data-memory-panel="1">
      <div className="memory-banner dim">{t('memory.banner')}</div>

      <div className="memory-tabs">
        {MEMORY_FILES.map((name) => {
          const entry = files.find((f) => f.name === name)
          return (
            <button
              key={name}
              data-memory-file={name}
              className={selected === name ? 'memory-tab on' : 'memory-tab'}
              onClick={() => setSelected(name)}
            >
              {name}
              {entry && !entry.exists && <span className="memory-missing-dot" title="Deleted">·</span>}
            </button>
          )
        })}
        <button
          className="memory-refresh"
          onClick={() => void refresh()}
          disabled={loading}
          title={t('approval.refresh')}
        >
          ↻
        </button>
      </div>

      <div className="memory-meta">
        <span className="dim">{t(DESC_KEY[selected])}</span>
        <span className="memory-count dim">
          {draft.length} / {MAX_MEMORY_INJECT_CHARS} ({t('memory.injectWindow')})
        </span>
      </div>

      {staleRemote && (
        <div className="memory-notice">
          <span>{t('memory.updatedByAgent')}</span>
          <button className="session-bar-btn" onClick={() => void refresh()}>
            {t('approval.refresh')}
          </button>
        </div>
      )}

      {currentFile && !currentFile.exists && (
        <div className="memory-deleted-hint">{t('memory.deletedHint')}</div>
      )}

      {error && <div className="approval-err">{error}</div>}

      {loading && !loadedOnce ? (
        <div className="empty">
          <p className="dim">{t('memory.loading')}</p>
        </div>
      ) : (
        <textarea
          className="memory-editor"
          data-memory-editor={selected}
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value)
            setDirty(true)
            setSavedNotice(false)
          }}
          spellCheck={false}
        />
      )}

      <div className="memory-actions">
        <button
          className="send"
          data-action="memory-save"
          disabled={saving || loading || (!dirty && currentFile?.exists)}
          onClick={() => void handleSave()}
        >
          {saving ? t('memory.saving') : savedNotice ? `✓ ${t('memory.saved')}` : t('memory.save')}
        </button>
        <button
          className="ghost"
          data-action="memory-reset"
          disabled={saving || loading}
          onClick={() => void handleReset()}
        >
          {t('memory.reset')}
        </button>
        <button
          className="ghost danger-ghost"
          data-action="memory-delete"
          disabled={saving || loading || !currentFile?.exists}
          onClick={() => void handleDelete()}
        >
          {t('memory.delete')}
        </button>
      </div>
    </div>
  )
}

const CAT_KEY: Record<ApprovalCategory, I18nKey> = {
  delete_file: 'approval.cat.delete_file',
  external_send: 'approval.cat.external_send',
  spend_money: 'approval.cat.spend_money',
  prod_config: 'approval.cat.prod_config',
  circuit_breaker: 'approval.cat.circuit_breaker',
}

const STATUS_KEY: Record<ApprovalStatus, I18nKey> = {
  pending: 'approval.pending',
  approved: 'approval.approved',
  denied: 'approval.denied',
  timed_out: 'approval.timedOut',
  aborted: 'approval.aborted',
  circuit_broken: 'approval.circuitBroken',
}

/**
 * 审批与熔断审计日志面板：谁、何时、批了什么（含 specHash）、最终执行结果。
 */
export function ApprovalAuditView({
  audits,
  sessionId,
  onRefresh,
}: {
  audits: ApprovalAuditRecord[]
  sessionId: string | null
  onRefresh(sessionOnly?: boolean): void
}) {
  const { t, locale } = useI18n()
  const [scope, setScope] = useState<'session' | 'all'>('all')

  const visible = scope === 'session' && sessionId ? audits.filter((a) => a.sessionId === sessionId) : audits

  return (
    <div className="audit-panel" data-audit-panel="1">
      <div className="audit-bar">
        <span className="audit-title">{t('approval.auditTitle')}</span>
        <div className="audit-controls">
          <button
            className={scope === 'session' ? 'audit-filter on' : 'audit-filter'}
            onClick={() => setScope('session')}
          >
            {t('approval.filterSession')}
          </button>
          <button
            className={scope === 'all' ? 'audit-filter on' : 'audit-filter'}
            onClick={() => setScope('all')}
          >
            {t('approval.filterAll')}
          </button>
          <button className="audit-filter" onClick={() => onRefresh(false)} title={t('approval.refresh')}>
            ↻
          </button>
        </div>
      </div>

      {visible.length === 0 ? (
        <div className="empty">
          <p className="dim">{t('approval.auditEmpty')}</p>
        </div>
      ) : (
        <div className="audit-list">
          {visible.map((rec) => (
            <div key={rec.id} className={`audit-row status-${rec.status}`} data-audit-id={rec.id}>
              <div className="audit-row-head">
                <span className={`approval-status-pill ${rec.status}`}>{t(STATUS_KEY[rec.status])}</span>
                <span className="approval-cat-pill">{t(CAT_KEY[rec.category])}</span>
                <span className="approval-spec-chip" title={rec.specHash}>
                  #{rec.specHash.slice(0, 10)}
                </span>
                <span className="audit-time dim">
                  {new Date(rec.createdAt).toLocaleTimeString(locale, { hour12: false })}
                </span>
              </div>
              <div className="audit-row-body">
                <strong>{rec.action}</strong> → <code>{rec.target}</code>
              </div>
              <div className="audit-row-params dim">{rec.paramsSummary}</div>
              <div className="audit-row-meta dim">
                <span>{rec.decidedBy ?? '—'}</span>
                {rec.outcome && (
                  <span className={`approval-outcome ${rec.outcome}`}>
                    {rec.outcome === 'executed_ok'
                      ? t('approval.outcomeOk')
                      : rec.outcome === 'executed_error'
                        ? t('approval.outcomeErr')
                        : t('approval.outcomeBlocked')}
                  </span>
                )}
                {rec.decisionReason && <span>· {rec.decisionReason}</span>}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
