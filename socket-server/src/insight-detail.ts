import { redactSecretsDeep, redactSecretString, type AgentEvent, type ToolUsedEvent } from '@cassia/shared'
import type { StepDetail } from '../../shared/src/insights.js'
import type { Insights } from './insights.js'
import type { Store } from './store.js'

const MAX = 24_000
const json = (v: unknown) => JSON.stringify(redactSecretsDeep(v), null, 2)
const tool = (e: AgentEvent): e is ToolUsedEvent => e.type === 'toolUsed'
const isCall = (lane: string) => lane === 'tool' || lane === 'agent'

function mask(text: string) {
  if (
    /-----BEGIN [^-\n]*PRIVATE KEY-----|\b(?:CASSIA_VAULT_DIR|CASSIA_RELAY_CAP)\b|\/(?:\.?cassia-vault|\.cassia\/vault|\.pi\/agent\/cassia-sessions|\.ssh|\.aws)\//i.test(
      text,
    )
  )
    return '[redacted]'
  return redactSecretString(text.slice(0, MAX + 1024), MAX + 1024)
    .replace(
      /((?:authorization|cookie|set-cookie|\b[\w-]{0,64}(?:api[_-]?key|token|password|passwd|secret))["']?\s*[:=]\s*)[^\n]*/gi,
      '$1[redacted]',
    )
    .replace(/\b(?:crly_|sk-|gh[pousr]_|e2b_|ark_|AKIA)[\w*-]{6,}/g, '[redacted]')
}

function vaultCall(e: ToolUsedEvent) {
  return !!e.detail && 'other' in e.detail && /^vault_/i.test(e.detail.other.action)
}

function callDetail(events: ToolUsedEvent[]) {
  if (events.some(vaultCall)) return { input: '[redacted]', output: '[redacted]' }
  const first = events[0],
    last = events.at(-1)!
  const d = last.detail
  if (d && 'terminal' in d)
    return {
      input: d.terminal.command || first.message?.param,
      output: events
        .map((e) => (e.detail && 'terminal' in e.detail ? e.detail.terminal.output.join('') : ''))
        .join(''),
    }
  if (d && 'textEditor' in d) {
    const { action, path, content, oldContent } = d.textEditor
    return action === 'view'
      ? { input: path, output: content }
      : { input: json({ action, path, oldContent, content }), output: last.status }
  }
  if (d && 'other' in d) {
    const p = d.other.payload as { args?: unknown; output?: unknown } | undefined
    return {
      input: json(p?.args ?? first.message?.param),
      output: events
        .map((e) => {
          const v =
            e.detail && 'other' in e.detail && (e.detail.other.payload as { output?: unknown })?.output
          return typeof v === 'string' ? v : v ? json(v) : ''
        })
        .join(''),
    }
  }
  return { input: first.message?.param, output: d && 'browser' in d ? json(d.browser) : last.status }
}

// Projection is requested by the browser only, after trace and session ownership checks.
// Small bounded reads also work with old traces that predate event links.
export async function projectStep(
  store: Pick<Store, 'eventsForInsight'>,
  { trace: r, refs, index }: NonNullable<ReturnType<Insights['step']>>,
): Promise<StepDetail> {
  const step = r.steps[index]
  const result: StepDetail = {}
  const input: string[] = [],
    output: string[] = []
  const add = (list: string[], v?: string) => {
    if (v) list.push(v)
  }
  const readable = r.source === 'main' || r.source === 'side'
  const read = async (ids: string[], from?: number, to?: number) => {
    if (!readable) return []
    const rows = await store.eventsForInsight(r.session, ids.slice(0, 64), from, to)
    if (ids.length > rows.length || rows.length > 64) result.truncated = true
    if (!ids.length) return rows
    const byId = new Map(rows.map((e) => [e.id, e]))
    return ids.slice(0, 64).flatMap((id) => byId.get(id) ?? [])
  }
  const prompt = async () => {
    if (!r.event) return
    const [e] = await read([r.event])
    if (e?.type === 'chat' && e.sender === 'user') add(input, e.content)
  }
  async function calls(i: number) {
    const s = r.steps[i],
      ids = refs[i]
    if (ids.length) return (await read(ids)).filter(tool)
    if (refs.some((row) => row.length)) return []
    // Legacy tool bursts share a clock. Require the complete matching group in
    // event order, plus consistent names, status, start/end times and durations.
    if (!s.end || s.state === 'cut') return []
    const events = (await read([], r.start + s.at - 250, r.start + s.end + 250)).filter(tool)
    const groups = new Map<string, ToolUsedEvent[]>()
    for (const e of events) {
      if (!groups.has(e.actionId)) groups.set(e.actionId, [])
      groups.get(e.actionId)!.push(e)
    }
    const matches = [...groups.values()].filter((group) => {
      const a = group[0],
        b = group.at(-1)!
      const d = a.detail
      const name =
        d &&
        ('terminal' in d
          ? 'bash'
          : 'other' in d
            ? vaultCall(a)
              ? 'other'
              : d.other.action
            : 'textEditor' in d
              ? { view: 'read', create: 'write', edit: 'edit' }[d.textEditor.action]
              : 'browser')
      return (
        name === s.name &&
        a.status === 'running' &&
        b.status !== 'running' &&
        Math.abs(a.timestamp - r.start - s.at) < 100 &&
        Math.abs(b.timestamp - r.start - s.end!) < 100
      )
    })
    const peers = r.steps.filter(
      (x) =>
        x.name === s.name && x.end != null && Math.abs(x.at - s.at) < 100 && Math.abs(x.end - s.end!) < 100,
    )
    if (peers.length !== matches.length || !peers.length || result.truncated) return []
    for (const [j, peer] of peers.entries()) {
      const group = matches[j],
        last = group.at(-1)!
      if (
        j &&
        peer.at === peers[j - 1].at &&
        peer.end === peers[j - 1].end &&
        peer.runtimeMs === peers[j - 1].runtimeMs
      )
        return []
      if (
        (peer.state === 'error') !== (last.status === 'error') ||
        peer.state === 'cut' ||
        Math.abs(group[0].timestamp - r.start - peer.at) >= 100 ||
        Math.abs(last.timestamp - r.start - peer.end!) >= 100 ||
        (peer.runtimeMs != null && last.durationMs != null && last.durationMs !== peer.runtimeMs)
      )
        return []
    }
    const hit = matches[peers.indexOf(s)]
    if (!hit) return []
    result.note = 'legacy'
    return hit
  }
  if (isCall(step.lane)) {
    const events = await calls(index)
    if (events.length) {
      if (events.some(vaultCall)) {
        return { note: result.note === 'legacy' ? 'privateLegacy' : 'private', output: events.at(-1)!.status }
      }
      const v = callDetail(events)
      add(input, v.input)
      add(output, v.output || events.at(-1)?.status)
      if (events.at(-1)?.status === 'running' && step.end != null) result.truncated = true
    }
  } else if (step.lane === 'model') {
    result.note = 'visible'
    let prev = index - 1
    while (prev >= 0 && r.steps[prev].lane !== 'model') prev--
    if (prev < 0) await prompt()
    // Adjacent visible changes only. Never infer system instructions or hidden reasoning.
    const ids = new Set(refs[index])
    for (let i = prev + 1; i < r.steps.length; i++) {
      const s = r.steps[i]
      if (i > index && s.lane === 'model') break
      if (!isCall(s.lane) && s.lane !== 'steer') continue
      for (const id of i > index ? refs[i].slice(0, 1) : refs[i]) ids.add(id)
    }
    let historicalReads = 0
    const rows = ids.size ? await read([...ids]) : []
    const byId = new Map(rows.map((e) => [e.id, e]))
    for (let i = prev + 1; i < r.steps.length; i++) {
      const s = r.steps[i]
      if (i > index && s.lane === 'model') break
      const events = refs[i].flatMap((id) => byId.get(id) ?? [])
      if (isCall(s.lane) && !ids.size && !refs.some((row) => row.length)) {
        if (historicalReads++ >= 3) {
          result.truncated = true
          continue
        }
        events.push(...(await calls(i)))
      }
      if (isCall(s.lane) && events.some(tool)) {
        const v = callDetail(events.filter(tool))
        const text = i < index ? (mask(v.input ?? '') === '[redacted]' ? '[redacted]' : v.output) : v.input
        if (text) add(i < index ? input : output, s.name + '\n' + text)
      } else
        for (const e of events)
          if (e.type === 'chat' && !e.origin) {
            if (i === index && e.sender === 'assistant') add(output, e.content)
            if (i < index && e.steer && e.sender === 'user') add(input, e.content)
          }
    }
    if (!refs.some((row) => row.length) && step.end != null && !output.length) {
      const old = await read([], r.start + step.at, r.start + step.end)
      const visible = old.filter((e) => e.type === 'chat' && e.sender === 'assistant' && !e.origin)
      if (visible.length === 1 && visible[0].type === 'chat') {
        result.note = 'legacy'
        add(output, visible[0].content)
      }
    }
    if (!input.length) add(input, json({ messages: step.messages, model: r.model }))
    if (!output.length) add(output, json({ usage: step.usage, status: step.state, code: step.code }))
  } else if (step.lane === 'sandbox' || step.lane === 'queue' || step.lane === 'context') {
    await prompt()
    add(
      output,
      json(
        step.lane === 'context' ? r.context : { source: r.source, sandbox: r.sandbox, status: step.state },
      ),
    )
  } else {
    const rows = refs[index].length ? await read(refs[index]) : []
    if (step.lane === 'reply' && !refs.some((row) => row.length)) {
      const model = r.steps
        .slice(0, index)
        .reverse()
        .find((s) => s.lane === 'model')
      if (model?.end != null) {
        const visible = (await read([], r.start + model.at, r.start + model.end)).filter(
          (e) => e.type === 'chat' && e.sender === 'assistant' && !e.origin,
        )
        if (visible.length === 1) {
          rows.push(visible[0])
          result.note = 'legacy'
        }
      }
    }
    for (const e of rows) {
      if (e.type === 'chat' && !e.origin) add(e.sender === 'user' ? input : output, e.content)
      if (e.type === 'approvalUpdate') {
        if (!input.length)
          add(
            input,
            json({
              tool: e.spec.toolName,
              action: e.spec.action,
              target: e.spec.target,
              rule: e.spec.matchedRule,
            }),
          )
        add(output, e.status)
      }
    }
  }
  const a = mask(input.join('\n\n')),
    b = a === '[redacted]' ? '[redacted]' : mask(output.join('\n\n'))
  if (a.length > MAX || b.length > MAX) result.truncated = true
  if (a === '[redacted]' || b === '[redacted]')
    result.note = result.note === 'legacy' ? 'privateLegacy' : 'private'
  if (a) result.input = a.slice(0, MAX)
  if (b) result.output = b.slice(0, MAX)
  return result
}
