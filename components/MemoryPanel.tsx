'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  ApprovalAuditRecord,
  ApprovalCategory,
  ApprovalStatus,
  MemoryFileEntry,
  MemoryFileName,
  MemoryFileVersionMeta,
} from '@cassia/shared'
import { diffLines } from '@cassia/shared'
import { useI18n, type I18nKey } from '@/lib/i18n'

const MEMORY_FILES: readonly MemoryFileName[] = ['SOUL.md', 'IDENTITY.md', 'USER.md', 'AGENTS.md', 'MEMORY.md'] as const
const MAX_MEMORY_INJECT_CHARS = 4_000

const DESC_KEY: Record<MemoryFileName, I18nKey> = {
  'SOUL.md': 'memory.desc.SOUL.md',
  'IDENTITY.md': 'memory.desc.IDENTITY.md',
  'USER.md': 'memory.desc.USER.md',
  'AGENTS.md': 'memory.desc.AGENTS.md',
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
  onListVersions,
  onReadVersion,
  onRollback,
}: {
  active: boolean
  files: MemoryFileEntry[]
  revision: number
  onLoad(): Promise<{ ok: boolean; files?: MemoryFileEntry[]; error?: string }>
  onSave(name: MemoryFileName, content: string): Promise<{ ok: boolean; file?: MemoryFileEntry; error?: string }>
  onDelete(name: MemoryFileName): Promise<{ ok: boolean; error?: string }>
  onReset(name: MemoryFileName): Promise<{ ok: boolean; file?: MemoryFileEntry; error?: string }>
  /** Stage 6 版本历史（可选）：未提供时隐藏版本区 */
  onListVersions?(name: MemoryFileName): Promise<{ ok: boolean; versions?: MemoryVersionMeta[]; error?: string }>
  onReadVersion?(name: MemoryFileName, versionId: string): Promise<{ ok: boolean; content?: string; error?: string }>
  onRollback?(name: MemoryFileName, versionId: string): Promise<{ ok: boolean; error?: string }>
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

  const draftRef = useRef(draft)
  draftRef.current = draft
  const selectedRef = useRef<MemoryFileName>(selected)
  const prevSelectedRef = useRef<MemoryFileName>(selected)
  selectedRef.current = selected
  const pendingSelfUpdatesRef = useRef(0)
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const currentFile = files.find((f) => f.name === selected)

  const flashSaved = useCallback(() => {
    setSavedNotice(true)
    if (savedTimerRef.current) clearTimeout(savedTimerRef.current)
    savedTimerRef.current = setTimeout(() => setSavedNotice(false), 2500)
  }, [])

  useEffect(() => {
    return () => {
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current)
    }
  }, [])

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
        const hit = res.files?.find((f) => f.name === selectedRef.current)
        if (hit) {
          setDraft(hit.content)
          setDirty(false)
        }
      }
    } finally {
      setLoading(false)
    }
  }, [onLoad, revision])

  // 首次打开记忆 tab 自动拉取共享 home 文件（并按需播种默认模板）
  useEffect(() => {
    if (active && !loadedOnce && !loading) {
      void refresh()
    }
  }, [active, loadedOnce, loading, refresh])

  // 切文件 tab 时重置草稿与提示；同 tab 下仅在无未保存修改且非保存中时同步远端内容（保留已保存提示）
  useEffect(() => {
    const tabChanged = prevSelectedRef.current !== selected
    prevSelectedRef.current = selected
    if (tabChanged) {
      setDraft(currentFile?.content ?? '')
      setDirty(false)
      setSavedNotice(false)
      setError(null)
      return
    }
    if (currentFile && !dirty && !saving) {
      setDraft(currentFile.content)
    }
  }, [selected, currentFile?.content, currentFile?.exists, dirty, saving])

  // 消费自身 save/delete/reset 触发的 revision 递增；外部（如 Agent 写回 MEMORY.md）触发且无未保存草稿时自动刷新
  useEffect(() => {
    if (revision <= loadedRevision) return
    if (pendingSelfUpdatesRef.current > 0) {
      pendingSelfUpdatesRef.current -= 1
      setLoadedRevision(revision)
      return
    }
    if (active && loadedOnce && !dirty && !loading && !saving) {
      void refresh()
    }
  }, [active, loadedOnce, revision, loadedRevision, dirty, loading, saving, refresh])

  const handleSave = async () => {
    const target = selected
    const submitted = draft
    setSaving(true)
    setError(null)
    pendingSelfUpdatesRef.current += 1
    try {
      const res = await onSave(target, submitted)
      if (!res.ok) {
        pendingSelfUpdatesRef.current = Math.max(0, pendingSelfUpdatesRef.current - 1)
        setError(res.error ?? 'Save failed')
      } else {
        if (selectedRef.current === target && draftRef.current === submitted) {
          setDirty(false)
        }
        flashSaved()
      }
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async () => {
    const target = selected
    setSaving(true)
    setError(null)
    pendingSelfUpdatesRef.current += 1
    try {
      const res = await onDelete(target)
      if (!res.ok) {
        pendingSelfUpdatesRef.current = Math.max(0, pendingSelfUpdatesRef.current - 1)
        setError(res.error ?? 'Delete failed')
      } else if (selectedRef.current === target) {
        setDraft('')
        setDirty(false)
      }
    } finally {
      setSaving(false)
    }
  }

  const handleReset = async () => {
    const target = selected
    setSaving(true)
    setError(null)
    pendingSelfUpdatesRef.current += 1
    try {
      const res = await onReset(target)
      if (!res.ok) {
        pendingSelfUpdatesRef.current = Math.max(0, pendingSelfUpdatesRef.current - 1)
        setError(res.error ?? 'Reset failed')
      } else if (res.file && selectedRef.current === target) {
        setDraft(res.file.content)
        setDirty(false)
        flashSaved()
      }
    } finally {
      setSaving(false)
    }
  }

  const staleRemote = loadedOnce && revision > loadedRevision && dirty && pendingSelfUpdatesRef.current === 0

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

      {onListVersions && onReadVersion && onRollback && (
        <MemoryVersions
          fileName={selected}
          revision={revision}
          currentContent={currentFile?.content ?? ''}
          onList={onListVersions}
          onRead={onReadVersion}
          onRollback={onRollback}
        />
      )}
    </div>
  )
}

export type MemoryVersionMeta = MemoryFileVersionMeta

const VERSION_SOURCE_KEY: Record<MemoryVersionMeta['source'], I18nKey> = {
  user: 'memory.version.src.user',
  agent: 'memory.version.src.agent',
  rollback: 'memory.version.src.rollback',
}

/**
 * Stage 6：L1 文件版本历史 —— 每次写入留一版，可看与当前的 diff、可一键回滚。
 */
function MemoryVersions({
  fileName,
  revision,
  currentContent,
  onList,
  onRead,
  onRollback,
}: {
  fileName: MemoryFileName
  revision: number
  currentContent: string
  onList(name: MemoryFileName): Promise<{ ok: boolean; versions?: MemoryVersionMeta[]; error?: string }>
  onRead(name: MemoryFileName, versionId: string): Promise<{ ok: boolean; content?: string; error?: string }>
  onRollback(name: MemoryFileName, versionId: string): Promise<{ ok: boolean; error?: string }>
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [versions, setVersions] = useState<MemoryVersionMeta[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [diffVersion, setDiffVersion] = useState<{ id: string; lines: ReturnType<typeof diffLines> } | null>(null)
  const [rollingBack, setRollingBack] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await onList(fileName)
      if (res.ok && Array.isArray(res.versions)) setVersions(res.versions)
      else setError(res.error ?? t('memory.version.loadFailed'))
    } finally {
      setLoading(false)
    }
  }, [fileName, onList, t])

  // 展开时拉取；revision 变化（保存/回滚/agent 写回）时若已展开则刷新
  useEffect(() => {
    if (open) void refresh()
    else setDiffVersion(null)
  }, [open, revision, fileName, refresh])

  const showDiff = async (v: MemoryVersionMeta) => {
    const res = await onRead(fileName, v.id)
    if (!res.ok || typeof res.content !== 'string') {
      setError(res.error ?? t('memory.version.loadFailed'))
      return
    }
    setDiffVersion({ id: v.id, lines: diffLines(res.content, currentContent) })
  }

  const rollback = async (v: MemoryVersionMeta) => {
    if (!window.confirm(t('memory.version.confirmRollback'))) return
    setRollingBack(v.id)
    setError(null)
    try {
      const res = await onRollback(fileName, v.id)
      if (!res.ok) setError(res.error ?? t('memory.version.rollbackFailed'))
      setDiffVersion(null)
    } finally {
      setRollingBack(null)
    }
  }

  return (
    <div className="memory-versions" data-memory-versions={fileName}>
      <button className="memory-versions-head" onClick={() => setOpen((v) => !v)}>
        <span>
          {open ? '▾' : '▸'} {t('memory.version.title')} ({versions.length})
        </span>
      </button>
      {open && (
        <div className="memory-versions-body">
          {loading && <div className="dim">{t('memory.loading')}</div>}
          {error && <div className="memory-error">{error}</div>}
          {!loading && versions.length === 0 && <div className="dim">{t('memory.version.empty')}</div>}
          {versions.map((v) => (
            <div key={v.id} className="memory-version-row">
              <span className={`memory-version-src src-${v.source}`}>{t(VERSION_SOURCE_KEY[v.source])}</span>
              <span className="dim">{new Date(v.createdAt).toLocaleString()}</span>
              <span className="dim">{v.size}B</span>
              <button className="ghost" onClick={() => void showDiff(v)}>
                {t('memory.version.diff')}
              </button>
              <button className="ghost" disabled={rollingBack === v.id} onClick={() => void rollback(v)}>
                {rollingBack === v.id ? '…' : t('memory.version.rollback')}
              </button>
            </div>
          ))}
          {diffVersion && (
            <pre className="memory-diff" data-memory-diff="1">
              {diffVersion.lines.map((l, i) => (
                <div key={i} className={l.type === 'add' ? 'diff-add' : l.type === 'del' ? 'diff-del' : 'diff-same'}>
                  {l.type === 'add' ? '+ ' : l.type === 'del' ? '- ' : '  '}
                  {l.text}
                </div>
              ))}
            </pre>
          )}
          <div className="dim memory-diff-legend">{t('memory.version.diffLegend')}</div>
        </div>
      )}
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
