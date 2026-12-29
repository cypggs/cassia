import type { AgentEvent, ChatEvent, UsageReportEvent } from './events.js'

export interface ReplyStats {
  model?: string
  tokens: number
  rate?: number
  rateType?: 'stream' | 'turn'
  firstMs?: number
  elapsedMs?: number
  usage?: UsageReportEvent
}

interface Sample {
  at: number
  tokens: number
  // Bounded prefix cache for incremental estimates, never sent to logs.
  prefix: string
  units: number
}

// One quarter token per non-CJK code unit, matching estimateTokens.
// Rounding only after adding the suffix avoids overcounting small deltas.
function tokenUnits(text: string, sample?: Sample) {
  const append = sample && text.startsWith(sample.prefix)
  let total = append ? sample.units : 0
  for (let i = append ? sample.prefix.length : 0; i < text.length; i++) {
    total += /[⺀-鿿豈-﫿！-｠]/.test(text[i]) ? 4 : 1
  }
  return total
}

// The server upserts each assistant bubble by id. Reuse its original sample
// across re-renders, including when an in-progress reply is reopened.
export class ReplySamples {
  private starts = new Map<string, Sample>()

  observe(e: ChatEvent, model?: string): void {
    if (e.sender !== 'assistant' || e.origin || e.noPersistent || !e.content.trim()) return
    const prev = this.starts.get(e.id)
    const units = tokenUnits(e.content, prev)
    const tokens = Math.ceil(units / 4)
    const reset = !prev || !e.content.startsWith(prev.prefix) || e.timestamp < prev.at
    const start = {
      at: reset ? e.timestamp : prev.at, tokens: reset ? tokens : prev.tokens,
      prefix: e.content, units,
    }
    this.starts.set(e.id, start)
    if (this.starts.size > 32) this.starts.delete(this.starts.keys().next().value!)
    e.stream = { model, firstAt: start.at, firstTokens: start.tokens, tokens }
  }
}

// Model usage is a turn total. Associate it only with the last text before
// that report, so tool calls and intermediate assistant bubbles cannot multiply it.
export function replyStats(events: AgentEvent[]): Map<string, ReplyStats> {
  const items = new Map<string, ReplyStats>()
  let started: number | undefined
  let last: ChatEvent | undefined
  let first: number | undefined
  for (const e of events) {
    if (e.noPersistent) continue
    if (e.type === 'statusUpdate') {
      if (e.agentStatus === 'running') {
        started ??= e.timestamp
      } else {
        last = undefined
        started = first = undefined
      }
    } else if (e.type === 'chat' && !e.origin && !e.steer) {
      if (e.sender === 'user') {
        last = undefined
        started = first = undefined
        continue
      }
      last = e
      if (!e.stream) continue
      const { firstAt, firstTokens, tokens, model } = e.stream
      first ??= firstAt
      const duration = e.timestamp - firstAt
      const rate = duration >= 500 && tokens > firstTokens ? (tokens - firstTokens) * 1000 / duration : undefined
      items.set(e.id, { model, tokens, rate, rateType: rate ? 'stream' : undefined,
        firstMs: started !== undefined && first >= started ? first - started : undefined })
    } else if (e.type === 'usageReport' && last) {
      const item = items.get(last.id)
      const elapsedMs = started !== undefined && e.timestamp > started ? e.timestamp - started : undefined
      const average = elapsedMs && e.output > 0 ? e.output * 1000 / elapsedMs : undefined
      items.set(last.id, {
        ...item, model: e.model || item?.model, tokens: e.output, usage: e, elapsedMs,
        rate: item?.rate ?? average, rateType: item?.rate ? 'stream' : average ? 'turn' : undefined,
      })
      last = undefined
      started = first = undefined
    }
  }
  return items
}
