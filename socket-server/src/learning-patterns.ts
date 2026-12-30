import { toolNames } from './insights.js'
import type { InsightTrace } from '../../shared/src/insights.js'

export type Pattern = {
  tools: string[]
  runs: number
  ms: number
  tokens: number
  metered: number
  calls: number
  failed: number
  retries: number
  waitMs: number
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)

function toolSeq(steps: InsightTrace['steps']): string[] {
  const out: string[] = []
  const sorted = (steps ?? [])
    .filter(
      (s): s is InsightTrace['steps'][number] & { name: string } =>
        (s.lane === 'tool' || s.lane === 'agent') &&
        typeof s.name === 'string' &&
        s.name !== 'other' &&
        toolNames.has(s.name),
    )
    .sort((a, b) => num(a.at) - num(b.at))
  for (const s of sorted) {
    if (out[out.length - 1] !== s.name) out.push(s.name)
  }
  return out
}

export function patterns(traces: InsightTrace[]): Pattern[] {
  const seen = new Set<string>()
  const groups = new Map<string, Pattern>()

  for (const t of traces) {
    if (t.source !== 'main' && t.source !== 'side') continue
    if (t.state !== 'ended' && t.state !== 'failed') continue
    if (t.policy?.trim()) continue
    if (t.dropped > 0 || (t.context?.truncated ?? 0) > 0) continue
    if (t.id) {
      if (seen.has(t.id)) continue
      seen.add(t.id)
    }

    const tools = toolSeq(t.steps)
    if (!tools.length) continue

    const key = tools.join('>')
    let g = groups.get(key)
    if (!g) {
      g = { tools, runs: 0, ms: 0, tokens: 0, metered: 0, calls: 0, failed: 0, retries: 0, waitMs: 0 }
      groups.set(key, g)
    }
    g.runs += 1
    g.ms += num(t.ms)
    if (t.usage) {
      g.metered += 1
      g.tokens += num(t.usage.input) + num(t.usage.output) + num(t.usage.read) + num(t.usage.write)
    }
    g.calls += num(t.calls)
    if (t.state === 'failed') g.failed += 1
    g.retries += num(t.retries)
    g.waitMs += num(t.times?.queue) + num(t.times?.approval)
  }

  return Array.from(groups.values())
    .filter((g) => g.runs >= 2)
    .sort((a, b) => b.ms - a.ms || b.runs - a.runs || a.tools.join('>').localeCompare(b.tools.join('>')))
    .slice(0, 3)
}
