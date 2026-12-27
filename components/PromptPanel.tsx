'use client'

import { useCallback, useEffect, useState } from 'react'
import type { ConflictItem, AssemblyLayer } from '@cassia/shared'
import { useI18n } from '@/lib/i18n'

export interface PromptAssemblyViewModel {
  ok: boolean
  report?: {
    schema: string
    promptVersion: string
    inputHash: string
    totalChars: number
    totalTokens: number
    elapsedMs: number
    cacheHit: boolean
    assembledAt: number
    layers: AssemblyLayer[]
    conflicts: ConflictItem[]
    sessionKind: string
  }
  text?: string
  cached?: boolean
  error?: string
  /** Stage 7：沙箱 runtime 版本较旧，不支持 Prompt 查看器；可一键升级 */
  code?: 'LEGACY_RUNTIME' | string
  upgradeAvailable?: boolean
}

/**
 * 生效 Prompt 查看器（CAS-282 Stage 6）。
 * 看组装全文（密钥已脱敏）、各层来源/版本/哈希/token、L1 冲突标注。
 * 数据来自控制面 prompt_assembly_get → runtime prompt_get。
 */
export function PromptView({
  active,
  sessionId,
  pipelineEnabled,
  onLoad,
  onUpgrade,
  onRollback,
}: {
  active: boolean
  sessionId: string | null
  pipelineEnabled?: boolean
  onLoad(sid: string): Promise<PromptAssemblyViewModel | null>
  /** Stage 7：一键升级旧沙箱（可选，未提供时不显示升级入口） */
  onUpgrade?(sid: string): Promise<{ ok: boolean; error?: string } | null>
  /** Stage 7：回滚到升级前的沙箱（可选） */
  onRollback?(sid: string): Promise<{ ok: boolean; error?: string } | null>
}) {
  const { t } = useI18n()
  const [data, setData] = useState<PromptAssemblyViewModel | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadedOnce, setLoadedOnce] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [showText, setShowText] = useState(false)
  const [openLayers, setOpenLayers] = useState<Record<string, boolean>>({})
  const [upgrading, setUpgrading] = useState(false)
  const [upgradeMsg, setUpgradeMsg] = useState<string | null>(null)
  const [upgraded, setUpgraded] = useState(false)
  const [rollingBack, setRollingBack] = useState(false)

  const refresh = useCallback(async () => {
    const sid = sessionId
    if (!sid) return
    setLoading(true)
    setError(null)
    try {
      const res = await onLoad(sid)
      setData(res)
      setLoadedOnce(true)
      if (res && !res.ok) setError(res.error ?? t('prompt.loadFailed'))
    } catch {
      setError(t('prompt.loadFailed'))
    } finally {
      setLoading(false)
    }
  }, [onLoad, sessionId, t])

  const doUpgrade = useCallback(async () => {
    const sid = sessionId
    if (!sid || !onUpgrade || upgrading) return
    setUpgrading(true)
    setUpgradeMsg(null)
    try {
      const res = await onUpgrade(sid)
      if (res?.ok) {
        setUpgraded(true)
        setUpgradeMsg(t('prompt.upgradeDone'))
        setLoadedOnce(false)
        await refresh()
      } else {
        setUpgradeMsg(res?.error ?? t('prompt.upgradeFailed'))
      }
    } catch {
      setUpgradeMsg(t('prompt.upgradeFailed'))
    } finally {
      setUpgrading(false)
    }
  }, [onUpgrade, sessionId, upgrading, refresh, t])

  const doRollback = useCallback(async () => {
    const sid = sessionId
    if (!sid || !onRollback || rollingBack) return
    setRollingBack(true)
    setUpgradeMsg(null)
    try {
      const res = await onRollback(sid)
      setUpgradeMsg(res?.ok ? t('prompt.rollbackDone') : (res?.error ?? t('prompt.upgradeFailed')))
      if (res?.ok) {
        setUpgraded(false)
        setLoadedOnce(false)
        await refresh()
      }
    } catch {
      setUpgradeMsg(t('prompt.upgradeFailed'))
    } finally {
      setRollingBack(false)
    }
  }, [onRollback, sessionId, rollingBack, refresh, t])

  useEffect(() => {
    if (active && !loadedOnce && !loading) void refresh()
  }, [active, loadedOnce, loading, refresh])

  if (pipelineEnabled === false) {
    return <div className="prompt-panel"><div className="memory-banner dim">{t('prompt.disabled')}</div></div>
  }
  if (!sessionId) {
    return <div className="prompt-panel"><div className="memory-banner dim">{t('prompt.noSession')}</div></div>
  }

  const report = data?.report
  const conflicts = report?.conflicts ?? []

  return (
    <div className="prompt-panel" data-prompt-panel="1">
      <div className="memory-banner dim">{t('prompt.banner')}</div>

      {data?.code === 'LEGACY_RUNTIME' && (
        <div className="memory-banner" data-prompt-legacy="1">
          <div>{t('prompt.legacySandbox')}</div>
          {data.upgradeAvailable && onUpgrade && (
            <button className="session-bar-btn" onClick={() => void doUpgrade()} disabled={upgrading}>
              {upgrading ? t('prompt.upgrading') : t('prompt.upgradeNow')}
            </button>
          )}
        </div>
      )}
      {upgradeMsg && <div className="memory-banner dim">{upgradeMsg}</div>}
      {upgraded && onRollback && (
        <button className="session-bar-btn" onClick={() => void doRollback()} disabled={rollingBack}>
          {rollingBack ? t('prompt.rollingBack') : t('prompt.rollback')}
        </button>
      )}

      {conflicts.length > 0 && (
        <div className="prompt-conflicts" data-prompt-conflicts="1">
          <div className="prompt-conflicts-title">⚠️ {t('prompt.conflicts')}（{conflicts.length}）</div>
          {conflicts.map((c, i) => (
            <div key={i} className="prompt-conflict-item">
              <code>{c.file}:{c.line}</code> <span className="dim">{c.ruleLabel}</span>
              <div className="prompt-conflict-text">{c.text}</div>
            </div>
          ))}
        </div>
      )}

      {report && (
        <div className="prompt-summary">
          <div className="prompt-row">
            <span className="dim">{t('prompt.version')}</span>
            <code data-prompt-version="1">{report.promptVersion}</code>
          </div>
          <div className="prompt-row">
            <span className="dim">{t('prompt.inputHash')}</span>
            <code>{report.inputHash}</code>
          </div>
          <div className="prompt-row">
            <span className="dim">{t('prompt.tokens')}</span>
            <span data-prompt-tokens="1">
              {report.totalTokens} tok / {report.totalChars} chars
            </span>
          </div>
          <div className="prompt-row">
            <span className="dim">{t('prompt.assembleMs')}</span>
            <span data-prompt-elapsed="1">
              {report.elapsedMs} ms{report.cacheHit ? ` · ${t('prompt.cacheHit')}` : ''}
              {data?.cached ? ` · ${t('prompt.cached')}` : ''}
            </span>
          </div>
          <div className="prompt-row">
            <span className="dim">{t('prompt.assembledAt')}</span>
            <span>{new Date(report.assembledAt).toLocaleString()}</span>
          </div>
        </div>
      )}

      {report && (
        <div className="prompt-layers">
          {report.layers.map((layer, i) => {
            const key = `${layer.id}-${i}`
            const open = openLayers[key] ?? false
            const layerConflicts = layer.conflicts?.length ?? 0
            return (
              <div key={key} className="prompt-layer" data-prompt-layer={layer.id}>
                <button className="prompt-layer-head" onClick={() => setOpenLayers((p) => ({ ...p, [key]: !open }))}>
                  <span className="prompt-layer-title">
                    {layer.title}
                    {layer.truncated && <span className="prompt-badge"> {t('prompt.truncated')}</span>}
                    {layerConflicts > 0 && <span className="prompt-badge warn"> {t('prompt.layerConflicts')}（{layerConflicts}）</span>}
                  </span>
                  <span className="dim">
                    {layer.version ? `v${layer.version} · ` : ''}{layer.tokens} tok · {layer.hash}
                  </span>
                </button>
                {open && (
                  <div className="prompt-layer-body dim">
                    <div>{t('prompt.source')}: {layer.source}</div>
                    {layer.conflicts?.map((c, j) => (
                      <div key={j} className="prompt-conflict-text">
                        {c.file}:{c.line} — {c.ruleLabel}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}

      <div className="prompt-actions">
        <button className="session-bar-btn" onClick={() => void refresh()} disabled={loading}>
          {loading ? '…' : t('approval.refresh')}
        </button>
        {data?.text !== undefined && (
          <button className="session-bar-btn" onClick={() => setShowText((v) => !v)}>
            {showText ? t('prompt.hideText') : t('prompt.showText')}
          </button>
        )}
      </div>

      {error && <div className="memory-error">{error}</div>}
      {data?.ok === false && data?.error && <div className="memory-error">{data.error}</div>}

      {showText && data?.text && (
        <pre className="prompt-text" data-prompt-text="1">{data.text}</pre>
      )}
    </div>
  )
}
