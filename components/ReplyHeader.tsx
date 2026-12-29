'use client'

import { memo, useEffect, useRef, useState } from 'react'
import type { ReplyStats } from '@/shared/src/reply-stats'
import { useI18n } from '@/lib/i18n'

const seconds = (ms: number) => (ms / 1000).toFixed(1) + 's'

export const ReplyHeader = memo(function ReplyHeader({ stats, content }: { stats?: ReplyStats; content: string }) {
  const { lang, locale } = useI18n()
  const zh = lang === 'zh'
  const [copied, setCopied] = useState<'ok' | 'fail' | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(content)
      setCopied('ok')
    } catch { setCopied('fail') }
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setCopied(null), 1800)
  }
  const copyText = copied === 'ok' ? (zh ? '已复制' : 'Copied') : copied === 'fail'
    ? (zh ? '复制失败' : 'Copy failed') : (zh ? '复制原文' : 'Copy Markdown')
  const model = stats?.model?.split('/').pop() || 'Cassia'
  const usage = stats?.usage
  const speed = stats?.rate
  const band = stats?.rateType === 'turn' ? 'average' : speed === undefined ? undefined
    : speed >= 50 ? 'fast' : speed >= 30 ? 'normal' : speed >= 15 ? 'moderate' : 'slow'
  const rateText = stats?.rateType === 'stream'
    ? (zh ? '估算流速，按首批文字后新增的可见文本计算' : 'Estimated visible text rate after the first chunk')
    : (zh ? '整轮平均速率，含等待和工具时间' : 'Turn average including wait and tools')
  return (
    <div className="reply-head">
      <span className="reply-model" title={stats?.model}>{model}</span>
      {stats && (
        <details className="reply-stats">
          <summary aria-label={zh ? '查看用量与速度' : 'View tokens and speed'}>
            <span className="reply-output" title={usage ? (zh ? '整轮输出 token' : 'Turn output tokens') : (zh ? '估算可见文本 token' : 'Estimated text tokens')}>
              ↓ {usage ? '' : '≈'}{stats.tokens.toLocaleString(locale)}
            </span>
            {stats.rate !== undefined && (
              <span className="reply-speed" data-band={band} title={rateText}>
                {stats.rateType === 'turn' ? (zh ? '均 ' : 'avg ') : '≈'}{stats.rate.toFixed(1)} t/s
              </span>
            )}
            <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="m3 4.5 3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.4" /></svg>
          </summary>
          <div className="reply-details">
            <strong>{stats.model || 'Cassia'}</strong>
            {usage ? (
              <div>{zh ? '本轮输入' : 'Turn input'} {usage.input.toLocaleString(locale)} · {zh ? '输出' : 'Output'} {usage.output.toLocaleString(locale)} · {zh ? '缓存读取' : 'Cache read'} {usage.cacheRead.toLocaleString(locale)} · {zh ? '缓存写入' : 'Cache write'} {usage.cacheWrite.toLocaleString(locale)}</div>
            ) : <div>{zh ? '可见文本 token 估算' : 'Estimated visible text tokens'}</div>}
            {stats.firstMs !== undefined && <div>{zh ? '启动至首字' : 'Start to first text'} {seconds(stats.firstMs)}</div>}
            {stats.elapsedMs !== undefined && <div>{zh ? '整轮耗时' : 'Turn duration'} {seconds(stats.elapsedMs)}</div>}
            {stats.rate !== undefined && <div>{rateText}</div>}
          </div>
        </details>
      )}
      <button type="button" className="reply-copy" onClick={copy} aria-label={copyText} title={copyText}>
        {copied ? copyText : (
          <svg width="14" height="14" viewBox="0 0 16 16" stroke="currentColor" fill="none" strokeWidth="1.3" aria-hidden="true">
            <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" /><path d="M10.5 4V3.5A1.5 1.5 0 0 0 9 2H3.5A1.5 1.5 0 0 0 2 3.5V9a1.5 1.5 0 0 0 1.5 1.5H4" />
          </svg>
        )}
      </button>
    </div>
  )
}, (a, b) => a.content === b.content && a.stats?.usage === b.stats?.usage &&
  a.stats?.tokens === b.stats?.tokens && a.stats?.rate === b.stats?.rate &&
  a.stats?.model === b.stats?.model && a.stats?.firstMs === b.stats?.firstMs &&
  a.stats?.elapsedMs === b.stats?.elapsedMs && a.stats?.rateType === b.stats?.rateType)
