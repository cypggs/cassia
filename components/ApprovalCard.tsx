'use client'

import { useEffect, useState } from 'react'
import type {
  ApprovalCategory,
  ApprovalDecisionResult,
  ApprovalStatus,
  ApprovalUpdateEvent,
} from '@cassia/shared'
import { useI18n, type I18nKey } from '@/lib/i18n'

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
 * 危险动作审批卡（CAS-279 Stage 3）：
 *   - 展示绑定动作规格（类别、动作、目标、脱敏参数、specHash 签名）；
 *   - pending 态实时倒计时（超时默认拒绝），点击「批准执行」携带精确 specHash；
 *   - 终态展示审计结果（谁、何时、决议与执行结果）。
 */
export function ApprovalCard({
  event,
  onDecide,
}: {
  event: ApprovalUpdateEvent
  onDecide?(
    approvalId: string,
    decision: 'approve' | 'deny',
    specHash: string,
    reason?: string,
  ): Promise<ApprovalDecisionResult>
}) {
  const { t, locale } = useI18n()
  const [submitting, setSubmitting] = useState<'approve' | 'deny' | null>(null)
  const [errMsg, setErrMsg] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())

  const isPending = event.status === 'pending'

  useEffect(() => {
    if (!isPending) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [isPending, event.expiresAt])

  const remainingSec = isPending ? Math.max(0, Math.ceil((event.expiresAt - now) / 1000)) : 0
  const canDecide = isPending && remainingSec > 0 && !!onDecide

  const handleDecision = async (decision: 'approve' | 'deny') => {
    if (!onDecide || submitting) return
    setSubmitting(decision)
    setErrMsg(null)
    try {
      const res = await onDecide(event.approvalId, decision, event.spec.specHash)
      if (!res.ok) setErrMsg(res.error ?? res.code ?? 'Failed')
    } finally {
      setSubmitting(null)
    }
  }

  const outcomeLabel =
    event.outcome === 'executed_ok'
      ? t('approval.outcomeOk')
      : event.outcome === 'executed_error'
        ? t('approval.outcomeErr')
        : event.outcome === 'blocked'
          ? t('approval.outcomeBlocked')
          : null

  return (
    <div
      className={`approval-card status-${event.status} risk-${event.spec.riskLevel}`}
      data-approval-id={event.approvalId}
      data-approval-status={event.status}
      data-spec-hash={event.spec.specHash}
    >
      <div className="approval-head">
        <span className={`approval-status-pill ${event.status}`}>
          {event.status === 'pending' ? '⚠ ' : event.status === 'approved' ? '✓ ' : event.status === 'circuit_broken' ? '🛑 ' : '✕ '}
          {t(STATUS_KEY[event.status])}
        </span>
        <span className="approval-cat-pill">{t(CAT_KEY[event.spec.category])}</span>
        <span className="approval-spec-chip" title={`${t('approval.specTooltip')}\n${event.spec.specHash}`}>
          #{event.spec.specHash.slice(0, 10)}
        </span>
        {isPending && (
          <span className="approval-timer">
            {remainingSec}
            {t('approval.timeoutHint')}
          </span>
        )}
      </div>

      <div className="approval-title">{event.spec.title}</div>

      <div className="approval-grid">
        <span className="approval-label">{t('approval.fieldAction')}</span>
        <code className="approval-val">{event.spec.action}</code>

        <span className="approval-label">{t('approval.fieldTarget')}</span>
        <code className="approval-val">{event.spec.target}</code>

        <span className="approval-label">{t('approval.fieldParams')}</span>
        <code className="approval-val approval-params">{event.spec.paramsSummary}</code>
      </div>

      {canDecide && (
        <div className="approval-actions">
          <button
            className="approval-btn approve"
            data-action="approval-approve"
            disabled={submitting !== null}
            onClick={() => void handleDecision('approve')}
          >
            ✓ {t('approval.approveBtn')}
          </button>
          <button
            className="approval-btn deny"
            data-action="approval-deny"
            disabled={submitting !== null}
            onClick={() => void handleDecision('deny')}
          >
            ✕ {t('approval.denyBtn')}
          </button>
        </div>
      )}

      {errMsg && <div className="approval-err">{errMsg}</div>}

      {!isPending && (
        <div className="approval-audit-foot">
          {event.decidedBy && <span>{event.decidedBy}</span>}
          {event.decidedAt && (
            <span>{new Date(event.decidedAt).toLocaleTimeString(locale, { hour12: false })}</span>
          )}
          {outcomeLabel && (
            <span className={`approval-outcome ${event.outcome ?? ''}`}>{outcomeLabel}</span>
          )}
          {event.decisionReason && <span className="dim">· {event.decisionReason}</span>}
        </div>
      )}
    </div>
  )
}
