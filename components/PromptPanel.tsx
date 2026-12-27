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
}: {
  active: boolean
  sessionId: string | null
  pipelineEnabled?: boolean
  onLoad(sid: string): Promise<PromptAssemblyViewModel | null>
}) {
  const { t } = useI18n()
  const [data, setData] = useState<PromptAssemblyViewModel | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadedOnce, setLoadedOnce] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [showText, setShowText] = useState(false)
  const [openLayers, setOpenLayers] = useState<Record<string, boolean>>({})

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
