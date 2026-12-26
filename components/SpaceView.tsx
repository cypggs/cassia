'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  buildSandboxedSpaceSrcDoc,
  type SpaceActionResult,
  type SpaceMutationResult,
  type SpaceRecord,
  type SpaceRunRecord,
  type SpaceRunStatus,
} from '@cassia/shared'
import { useI18n, type I18nKey } from '@/lib/i18n'

const RUN_STATUS_KEY: Record<SpaceRunStatus, I18nKey> = {
  queued: 'spaces.run.queued',
  running: 'spaces.run.running',
  completed: 'spaces.run.completed',
  failed: 'spaces.run.failed',
}

/**
 * 交互式 Space 沙箱化渲染容器（CAS-280 Stage 4）：
 *   - 使用 `<iframe sandbox="allow-scripts allow-forms" referrerPolicy="no-referrer">`（刻意不加 allow-same-origin），
 *     隔离在不透明源 `null`，物理阻断对父页面 DOM、localStorage、cookie 与认证 JWT 的访问；
 *   - 通过带随机 `channelToken` 的 postMessage 桥接 `window.cassiaSpace.submit / saveData / refresh`；
 *   - 仅当 `space.id` 或 `space.html` 变化时重建 srcDoc；纯 `data / revision / runs` 更新通过 postMessage
 *     原地推送给空间脚本，零刷新闪烁。
 */
export function SpaceView({
  space,
  runs,
  onBack,
  onRefresh,
  onDelete,
  onSubmitAction,
  onPatchData,
}: {
  space: SpaceRecord
  runs: SpaceRunRecord[]
  onBack(): void
  onRefresh(): Promise<{ ok: boolean; space?: SpaceRecord; runs?: SpaceRunRecord[] }>
  onDelete(spaceId: string): Promise<boolean>
  onSubmitAction(
    spaceId: string,
    action: string,
    payload: Record<string, unknown>,
    prompt?: string,
  ): Promise<SpaceActionResult>
  onPatchData(spaceId: string, patch: Record<string, unknown>): Promise<SpaceMutationResult>
}) {
  const { t, locale } = useI18n()
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const [runsOpen, setRunsOpen] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)

  // 每次空间 ID 或 HTML 变化生成新的随机通道令牌，防止跨空间/外部消息伪造
  const channelToken = useMemo(() => {
    const rand =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`
    return `csp_${space.id}_${rand}`
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [space.id, space.html])

  // 仅在空间 ID 或 HTML 变化时重新组装 srcDoc；data/runs 变化靠 postMessage 热推，不重载 iframe
  const initialSpaceRef = useRef(space)
  const initialRunsRef = useRef(runs)
  initialSpaceRef.current = space
  initialRunsRef.current = runs

  const srcDoc = useMemo(
    () =>
      buildSandboxedSpaceSrcDoc({
        space: initialSpaceRef.current,
        runs: initialRunsRef.current,
        channelToken,
      }),
    [channelToken],
  )

  const pushStateToIframe = useCallback(
    (nextSpace: SpaceRecord, nextRuns: SpaceRunRecord[]) => {
      const win = iframeRef.current?.contentWindow
      if (!win) return
      win.postMessage(
        {
          __cassiaSpace: channelToken,
          type: 'update',
          title: nextSpace.title,
          description: nextSpace.description ?? '',
          revision: nextSpace.revision,
          data: nextSpace.data ?? {},
          runs: nextRuns,
          latestRun: nextRuns[0] ?? null,
        },
        '*',
      )
    },
    [channelToken],
  )

  // 数据 / revision / runs 任一变更时立刻推送到已挂载的沙箱 iframe
  useEffect(() => {
    pushStateToIframe(space, runs)
  }, [space.revision, space.data, space.title, space.description, runs, pushStateToIframe])

  // 处理来自沙箱 iframe 的受限 postMessage 请求（严格校验 source 与 channelToken）
  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      const win = iframeRef.current?.contentWindow
      if (!win || ev.source !== win) return
      const msg = ev.data as {
        __cassiaSpace?: string
        type?: string
        reqId?: string
        action?: string
        payload?: Record<string, unknown>
        prompt?: string
        patch?: Record<string, unknown>
      } | null
      if (!msg || msg.__cassiaSpace !== channelToken || !msg.reqId) return

      const reply = (result: unknown) => {
        iframeRef.current?.contentWindow?.postMessage(
          { __cassiaSpace: channelToken, type: 'reply', reqId: msg.reqId, result },
          '*',
        )
      }

      if (msg.type === 'submit') {
        void onSubmitAction(
          space.id,
          String(msg.action ?? 'action'),
          msg.payload && typeof msg.payload === 'object' ? msg.payload : {},
          typeof msg.prompt === 'string' ? msg.prompt : undefined,
        ).then((res) => reply(res))
        return
      }

      if (msg.type === 'save_data') {
        void onPatchData(
          space.id,
          msg.patch && typeof msg.patch === 'object' ? msg.patch : {},
        ).then((res) =>
          reply(
            res.ok && res.space
              ? { ok: true, revision: res.space.revision, data: res.space.data }
              : { ok: false, error: res.error ?? 'Save failed' },
          ),
        )
        return
      }

      if (msg.type === 'refresh') {
        void onRefresh().then((res) =>
          reply(
            res.ok && res.space
              ? { ok: true, revision: res.space.revision, data: res.space.data, runs: res.runs ?? [] }
              : { ok: false, error: 'Refresh failed' },
          ),
        )
      }
    }

    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [channelToken, space.id, onSubmitAction, onPatchData, onRefresh])

  const hasRunning = runs.some((r) => r.status === 'queued' || r.status === 'running')

  return (
    <div className="space-view" data-space-view={space.id}>
      <div className="space-bar">
        <button className="session-bar-btn" data-action="space-back" onClick={onBack}>
          ← {t('spaces.backToChat')}
        </button>
        <span className="space-bar-icon" aria-hidden="true">
          {space.icon || '⊞'}
        </span>
        <span className="space-bar-title" title={space.title}>
          {space.title}
        </span>
        <span className="space-rev-pill" data-space-rev={space.revision}>
          rev #{space.revision}
        </span>
        <span className="space-sandbox-pill" title={t('spaces.sandboxBadgeTitle')}>
          🔒 {t('spaces.sandboxBadge')}
        </span>
        {hasRunning && (
          <span className="space-running-pill" data-space-running="1">
            <span className="pulse" />
            {t('spaces.running')}
          </span>
        )}
        <div className="space-bar-actions">
          <button
            className={runsOpen ? 'session-bar-btn on' : 'session-bar-btn'}
            data-action="space-toggle-runs"
            onClick={() => setRunsOpen((v) => !v)}
          >
            {t('spaces.runs')} ({runs.length})
          </button>
          <button
            className="session-bar-btn"
            data-action="space-refresh"
            onClick={() => void onRefresh()}
            title={t('spaces.refresh')}
          >
            ↻
          </button>
          <button
            className="session-bar-btn danger-btn"
            data-action="space-delete"
            onClick={() => setConfirmDelete(true)}
            title={t('spaces.delete')}
          >
            ×
          </button>
        </div>
      </div>

      {space.description && <div className="space-desc dim">{space.description}</div>}

      <div className="space-frame-wrap">
        <iframe
          ref={iframeRef}
          className="space-iframe"
          title={space.title}
          sandbox="allow-scripts allow-forms"
          referrerPolicy="no-referrer"
          srcDoc={srcDoc}
          data-space-iframe={space.id}
          onLoad={() => pushStateToIframe(space, runs)}
        />
      </div>

      {runsOpen && (
        <div className="space-runs-drawer" data-space-runs="1">
          <div className="space-runs-head">
            <span>{t('spaces.runs')}</span>
            <button className="task-act" onClick={() => setRunsOpen(false)}>
              ×
            </button>
          </div>
          {runs.length === 0 ? (
            <div className="dim pad">{t('spaces.runsEmpty')}</div>
          ) : (
            <div className="space-runs-list">
              {runs.map((r) => (
                <div key={r.id} className={`space-run-row status-${r.status}`} data-space-run-id={r.id}>
                  <span className={`space-run-pill ${r.status}`}>{t(RUN_STATUS_KEY[r.status])}</span>
                  <strong className="space-run-action">{r.action}</strong>
                  <span className="space-run-summary dim">
                    {r.error ? r.error : r.summary || r.prompt}
                  </span>
                  <span className="space-run-time dim">
                    {new Date(r.createdAt).toLocaleTimeString(locale, { hour12: false })}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {confirmDelete && (
        <div className="modal-overlay" onClick={() => setConfirmDelete(false)}>
          <div className="modal" role="alertdialog" onClick={(e) => e.stopPropagation()}>
            <h3>{t('spaces.delete')}</h3>
            <p className="modal-sub">{space.title}</p>
            <p className="dim">{t('spaces.deleteConfirm')}</p>
            <div className="modal-actions">
              <button className="modal-cancel" onClick={() => setConfirmDelete(false)}>
                {t('delete.cancel')}
              </button>
              <button
                className="modal-danger"
                onClick={() => {
                  setConfirmDelete(false)
                  void onDelete(space.id).then((ok) => {
                    if (ok) onBack()
                  })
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
