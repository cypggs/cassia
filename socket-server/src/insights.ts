import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { nid, type AgentEvent, type ToolUsedEvent } from '@cassia/shared'
import {
  compare,
  criteria,
  evaluate,
  type Criterion,
  findings,
  partition,
  stats,
  type InsightResponse,
  type InsightTrace,
  type Step,
  type TraceRow,
} from '../../shared/src/insights.js'
import type { BridgePromptAssemblyReport, RuntimeBridge } from './bridge.js'

const DAY = 86400000
const MAX_STEPS = 512
const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) && x > 0 ? x : 0)
export const toolNames: ReadonlySet<string> = new Set([
  'bash',
  'edit',
  'write',
  'read',
  'ls',
  'find',
  'grep',
  'web_search',
  'web_fetch',
  'space_create',
  'space_update',
  'space_get',
  'space_list',
  'space_save_result',
  'schedule_create',
  'schedule_list',
  'schedule_update',
  'schedule_delete',
  'cassia_insights',
  'subagent',
  'delegate',
  'agent',
  'browser',
  'search',
  'other',
])

function toolInfo(e: ToolUsedEvent) {
  const d = e.detail
  let raw: string = e.tool
  let arg: unknown = e.message?.param
  if (d && 'terminal' in d) {
    raw = 'bash'
    arg = d.terminal.command
  }
  if (d && 'textEditor' in d) {
    const t = d.textEditor
    raw = t.action === 'view' ? 'read' : t.action === 'create' ? 'write' : 'edit'
    arg = [t.path, t.content, t.oldContent]
  }
  if (d && 'other' in d) {
    raw = d.other.action
    arg = (d.other.payload as { args?: unknown })?.args ?? arg
  }
  // Short-lived correlation within this turn only. Neither args nor their hash leave memory.
  const fingerprint =
    arg == null
      ? undefined
      : createHash('sha256')
          .update(JSON.stringify([raw, arg]))
          .digest('base64')
  return { name: toolNames.has(raw) ? raw : 'other', fingerprint }
}

import { checkExcerpts, observeSearch, type Reading } from './search-eval.js'
type Turn = {
  pages?: Reading[]
  lastAnswer?: string
  refs: Map<Step, string[]>
  remaining: number
  owner: string
  data: InsightTrace
  open: Map<string, Step>
  seen: Map<string, number>
  lastSteeredReply?: string
  usageIds: Set<string>
  modelStep?: Step
  assembledAt?: number
}
// Keep only opaque event IDs. Streaming chat overwrites one ID, tool deltas have distinct IDs.
function link(t: Turn, s: Step | undefined, e: AgentEvent) {
  if (!s || e.noPersistent || !e.id || e.id.length > 96 || !t.remaining) return
  const ids = t.refs.get(s) ?? []
  if (ids.at(-1) === e.id || ids.length >= 65) return
  ids.push(e.id)
  t.refs.set(s, ids)
  t.remaining--
}

function readSummary(value: unknown): TraceRow {
  const row: TraceRow = JSON.parse(String(value))
  // Older collectors grouped a missing terminal event with execution failures.
  if (row.state === 'interrupted') row.issues = row.issues.map(i => i === 'failed' ? 'interrupted' : i)
  return row
}

function add(t: Turn, s: Step, key?: string) {
  if (t.data.steps.length >= MAX_STEPS) {
    t.data.dropped++
    return
  }
  t.data.steps.push(s)
  if (key) t.open.set(key, s)
  return s
}
function close(t: Turn, key: string, at: number, state: Step['state'] = 'ok') {
  const s = t.open.get(key)
  if (!s) return
  t.open.delete(key)
  s.end = Math.max(s.at, at)
  s.state = state
  return s
}

function snapshot(t: Turn, now: number) {
  const r = t.data
  r.ms = Math.max(0, now - r.start)
  Object.assign(r, partition(r.steps, r.ms))
  r.issues = findings(r, r.steps)
  return r
}

function overview({ steps, ...row }: InsightTrace): TraceRow {
  return row
}

export class Insights {
  private active = new Map<string, Turn>()
  private prefs = new Map<string, boolean>()
  // Keep only an opaque revision, never a second copy of trace rows. A live
  // turn, a change of owner/window or an aging sample forces a fresh response.
  private idle = new Map<string, { revision: string; days: number; until: number }>()
  private db: DatabaseSync
  private cleanup: NodeJS.Timeout
  private lastWarning = 0
  constructor(
    path: string,
    private model: string,
    private version: string,
    private sandbox: string,
    private initial = false,
    private clock = Date.now,
  ) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    if (path !== ':memory:') chmodSync(path, 0o600)
    this.db.exec(`PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS prefs (owner TEXT PRIMARY KEY, enabled INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS traces (owner TEXT, id TEXT, sid TEXT, start INTEGER, summary TEXT, steps TEXT,
        PRIMARY KEY(owner,id));
      CREATE INDEX IF NOT EXISTS recent ON traces(owner,start DESC);
      CREATE INDEX IF NOT EXISTS by_session ON traces(owner,sid,start DESC);`)
    for (const p of this.db.prepare('SELECT * FROM prefs').all()) this.prefs.set(String(p.owner), !!p.enabled)
    const prune = () =>
      this.safe(() => this.db.prepare('DELETE FROM traces WHERE start < ?').run(this.clock() - 30 * DAY))
    prune()
    this.cleanup = setInterval(prune, 3600000)
    this.cleanup.unref()
  }

  dispose() {
    clearInterval(this.cleanup)
    this.db.close()
  }

  // A telemetry failure must never abort a model call, tool run or user message.
  private safe<T>(fn: () => T): T | undefined {
    try {
      return fn()
    } catch {
      if (Date.now() - this.lastWarning > 60000) {
        this.lastWarning = Date.now()
        console.warn('[insights] sample or query unavailable')
      }
    }
  }
  onSample?: () => void

  enabled(owner: string) {
    return this.prefs.get(owner) ?? this.initial
  }

  begin(
    owner: string,
    sid: string,
    source: TraceRow['source'],
    event?: string,
    queuedAt?: number,
    handoffs = 0,
  ) {
    if (!this.enabled(owner)) return
    this.safe(() => {
      this.finish(sid, 'interrupted')
      const now = this.clock()
      const start = Math.min(now, queuedAt ?? now)
      const data: InsightTrace = {
        id: nid(),
        session: sid,
        source,
        event,
        start,
        ms: 0,
        state: 'live',
        verdict: 'unknown',
        cohort: '',
        model: this.model,
        version: this.version,
        sandbox: this.sandbox,
        handoffs,
        calls: 0,
        tools: 0,
        errors: 0,
        repeats: 0,
        retries: 0,
        steers: 0,
        dropped: 0,
        steps: [],
        issues: [],
        ...partition([], 0),
      }
      const t: Turn = {
        owner,
        data,
        refs: new Map(),
        remaining: 2048,
        seen: new Map(),
        open: new Map(),
        usageIds: new Set(),
      }
      this.active.set(sid, t)
      if (now > start) add(t, { lane: 'queue', at: 0, end: now - start, state: 'ok' })
      add(t, { lane: 'sandbox', at: now - start }, 'sandbox')
      this.save(t, now)
    })
  }

  measuring(sid: string) {
    return this.active.has(sid)
  }

  policy(sid: string, version: string, at: number) {
    const t = this.active.get(sid)
    if (!t) return
    close(t, 'sandbox', at - t.data.start)
    t.data.policy = version
    t.data.model = '—'
    t.data.sandbox = 'QuickJS · WASM'
    t.data.usage = { input: 0, output: 0, read: 0, write: 0, usd: 0 }
  }

  ready(sid: string) {
    const t = this.active.get(sid)
    if (t) close(t, 'sandbox', this.clock() - t.data.start)
  }

  bind(sid: string, bridge: RuntimeBridge) {
    bridge.on('inference', (e: Inference) => this.inference(sid, e))
    bridge.on('inference_metrics', (m: Record<string, unknown>) => {
      const s = this.active.get(sid)?.modelStep
      if (!s || s.usage || !m || typeof m !== 'object') return
      s.usage = {
        input: num(m.input),
        output: num(m.output),
        read: num(m.read),
        write: num(m.write),
        usd: num(m.usd) || undefined,
      }
      if (typeof m.reasoningMs === 'number') s.reasoningMs = num(m.reasoningMs)
    })
    bridge.on('prompt_assembly', (p: BridgePromptAssemblyReport) => this.context(sid, p))
  }

  context(sid: string, p: BridgePromptAssemblyReport) {
    const t = this.active.get(sid)
    if (t && p)
      this.safe(() => {
        if (t.data.context && t.assembledAt === p.assembledAt) return
        t.assembledAt = p.assembledAt
        t.data.context = {
          tokens: num(p.totalTokens),
          layers: p.layers.length,
          cached: p.cacheHit === true,
          truncated: p.layers.filter((l) => l.truncated).length,
          ms: num(p.elapsedMs),
        }
        add(t, { lane: 'context', at: this.clock() - t.data.start, runtimeMs: num(p.elapsedMs) })
      })
  }

  inference(sid: string, e: Inference) {
    const t = this.active.get(sid)
    if (!t) return
    const at = this.clock() - t.data.start
    const key = 'm' + e.id
    if (e.phase === 'start') {
      t.data.calls++
      t.modelStep = add(t, { lane: 'model', at, messages: e.messages }, key)
    } else if (e.phase === 'data') {
      const s = t.open.get(key)
      if (s) s.firstByte ??= at
    } else {
      const s = close(t, key, at, e.status ? 'error' : 'ok')
      if (s && e.status) s.code = e.status
    }
  }

  observe(sid: string, e: AgentEvent) {
    const t = this.active.get(sid)
    if (!t) return
    this.safe(() => {
      const r = t.data,
        at = (r.policy && e.type === 'toolUsed' ? e.timestamp : this.clock()) - r.start
      switch (e.type) {
        case 'chat':
          if (t.pages && e.sender === 'assistant' && !e.origin && !e.noPersistent) t.lastAnswer = e.content
          if (e.sender === 'assistant' && !e.origin && e.content?.trim()) link(t, t.modelStep, e)
          // Count distinct visible messages since the most recent correction, not streaming chunks.
          if (r.repliesAfterSteer != null && e.sender === 'assistant' && !e.origin &&
              !e.noPersistent && e.content?.trim() && t.lastSteeredReply !== e.id) {
            t.lastSteeredReply = e.id
            r.repliesAfterSteer++
          }
          if (
            e.sender === 'assistant' &&
            !e.origin &&
            !e.noPersistent &&
            r.firstText == null &&
            e.content?.trim()
          ) {
            r.firstText = at
            r.firstAction ??= at
            link(t, add(t, { lane: 'reply', at }), e)
          } else if (e.steer && e.sender === 'user') {
            r.steers++
            r.repliesAfterSteer = 0
            t.lastSteeredReply = undefined
            link(t, add(t, { lane: 'steer', at }), e)
          }
          break
        case 'approvalUpdate': {
          const key = 'a' + e.approvalId
          if (e.status !== 'pending') link(t, close(t, key, at, e.status === 'approved' ? 'ok' : 'error'), e)
          else if (!t.open.has(key)) link(t, add(t, { lane: 'approval', at }, key), e)
          break
        }
        case 'toolUsed': {
          const key = 't' + e.actionId
          if (e.status === 'running') {
            if (t.open.has(key)) return link(t, t.open.get(key), e)
            if (r.steps.length >= MAX_STEPS) {
              r.dropped++
              return
            }
            const { name, fingerprint } = toolInfo(e)
            const prev = fingerprint ? t.seen.get(fingerprint) : undefined
            if (prev != null) {
              r.repeats++
              if (r.steps[prev].state === 'error') r.retries++
            }
            if (fingerprint) t.seen.set(fingerprint, r.steps.length)
            r.firstAction ??= at
            r.tools++
            link(
              t,
              add(
                t,
                {
                  lane: ['agent', 'delegate', 'subagent'].includes(name) ? 'agent' : 'tool',
                  at,
                  name,
                  repeatOf: prev,
                },
                key,
              ),
              e,
            )
          } else {
            const s = close(t, key, at, e.status === 'error' ? 'error' : 'ok')
            link(t, s, e)
            if (s && (s.name === 'web_search' || s.name === 'web_fetch') && e.detail && 'other' in e.detail) {
              const reading = observeSearch(s,(e.detail.other.payload as {output?:unknown})?.output)
              if (reading) {
                t.pages = [...(t.pages ?? []).slice(-2),reading]
                t.lastAnswer = undefined
              }
            }
            if (s && e.durationMs != null) s.runtimeMs = num(e.durationMs)
            if (s && e.status === 'error') r.errors++
          }
          break
        }
        case 'usageReport': {
          if (t.usageIds.has(e.id)) break
          t.usageIds.add(e.id)
          const u = r.usage
          r.usage = {
            input: (u?.input ?? 0) + num(e.input),
            output: (u?.output ?? 0) + num(e.output),
            read: (u?.read ?? 0) + num(e.cacheRead),
            write: (u?.write ?? 0) + num(e.cacheWrite),
            usd: num(e.costUsd) && (!u || u.usd != null) ? (u?.usd ?? 0) + num(e.costUsd) : undefined,
          }
          break
        }
        case 'statusUpdate':
          // Fixed runtime signal only. Never copy status text or infer a cause from elapsed time.
          if (e.agentStatus === 'failed' && e.brief === '审批扩展未就绪，已拒绝执行')
            r.guardBlocked = true
          if (e.agentStatus !== 'running')
            this.finish(
              sid,
              e.agentStatus === 'failed'
                ? 'failed'
                : e.brief === '任务已停止'
                  ? 'aborted'
                  : e.id.startsWith('revived-')
                    ? 'interrupted'
                    : 'ended',
            )
      }
    })
  }

  finish(sid: string, state: Exclude<TraceRow['state'], 'live'>) {
    const t = this.active.get(sid)
    if (!t) return
    this.active.delete(sid)
    const now = this.clock()
    if (t.pages && t.lastAnswer && state === 'ended') checkExcerpts(t.pages,t.lastAnswer)
    t.data.state = state
    for (const key of t.open.keys()) close(t, key, now - t.data.start, 'cut')
    this.safe(() => this.save(t, now))
    const r = t.data
    if (
      this.onSample &&
      state === 'ended' &&
      r.source === 'side' &&
      !r.policy &&
      r.tools === 1 &&
      r.steps.some((s) => s.name === 'cassia_insights')
    )
      this.onSample()
  }

  private save(t: Turn, now: number) {
    this.idle.delete(t.owner)
    const r = snapshot(t, now)
    // On restart a missing terminal event is explicitly unknown, never a success.
    const row = overview(r)
    if (row.state === 'live') {
      row.state = 'interrupted'
      row.issues = ['interrupted']
    }
    this.db
      .prepare('INSERT OR REPLACE INTO traces VALUES (?,?,?,?,?,?)')
      .run(
        t.owner,
        r.id,
        r.session,
        r.start,
        JSON.stringify(row),
        JSON.stringify(r.steps.map((s) => ({ ...s, refs: t.refs.get(s) }))),
      )
    if (r.state !== 'live')
      this.db
        .prepare(
          `DELETE FROM traces WHERE owner=? AND start <
      (SELECT start FROM traces WHERE owner=? ORDER BY start DESC LIMIT 1 OFFSET 1999)`,
        )
        .run(t.owner, t.owner)
  }

  forget(owner: string, sid: string) {
    this.idle.delete(owner)
    if (this.active.get(sid)?.owner === owner) this.active.delete(sid)
    this.safe(() => this.db.prepare('DELETE FROM traces WHERE owner=? AND sid=?').run(owner, sid))
  }
  private history(owner: string, days: unknown, session?: string): TraceRow[] {
    const since = this.clock() - (typeof days === 'number' && [1, 7, 30].includes(days) ? days : 30) * DAY
    const sql =
      'SELECT summary FROM traces WHERE owner=? AND start>=?' +
      (session ? ' AND sid=?' : '') +
      ' ORDER BY start DESC LIMIT 2000'
    const rows = this.db.prepare(sql).all(owner, since, ...(session ? [session] : []))
    return rows.map(({ summary }) => {
      const r = readSummary(summary)
      const t = this.active.get(r.session)
      return t?.owner === owner && t.data.id === r.id ? overview(snapshot(t, this.clock())) : r
    })
  }

  private detail(owner: string, id: unknown, refs?: string[][]): InsightTrace | undefined {
    if (typeof id !== 'string' || id.length !== 22) return
    const row = this.db
      .prepare('SELECT summary,steps FROM traces WHERE owner=? AND id=? AND start>=?')
      .get(owner, id, this.clock() - 30 * DAY)
    if (!row) return
    const r = readSummary(row.summary)
    const t = this.active.get(r.session)
    if (t?.owner === owner && t.data.id === id) {
      if (refs) for (const s of t.data.steps) refs.push(t.refs.get(s) ?? [])
      return snapshot(t, this.clock())
    }
    const steps: (Step & { refs?: string[] })[] = JSON.parse(String(row.steps))
    for (const s of steps) {
      refs?.push(s.refs ?? [])
      delete s.refs
    }
    return { ...r, steps }
  }

  step(owner: string, id: unknown, index: unknown) {
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) return
    const refs: string[][] = []
    const trace = this.safe(() => this.detail(owner, id, refs))
    if (trace?.steps[index]) return { trace, refs, index }
  }

  request(owner: string, p: Record<string, unknown>): InsightResponse {
    return (
      this.safe<InsightResponse>(() => {
        if (p.op === 'list') {
          const days = p.days === 1 || p.days === 7 ? p.days : 30
          const session = typeof p.session === 'string' ? p.session : undefined
          const tag = this.idle.get(owner)
          const enabled = this.enabled(owner)
          const valid = tag && tag.days === days && this.clock() <= tag.until
          if (!session && valid && p.known === tag.revision) {
            return { ok: true, enabled, revision: tag.revision }
          }
          const rows = this.history(owner, days, session)
          if (session || rows.some((r) => r.state === 'live')) return { ok: true, enabled, rows }
          const revision = valid ? tag.revision : nid()
          const oldest = rows.at(-1)
          this.idle.set(owner, { revision, days, until: oldest ? oldest.start + days * DAY : Infinity })
          return { ok: true, enabled, rows, revision }
        }
        if (p.op === 'enable' && typeof p.enabled === 'boolean') {
          this.db.prepare('INSERT OR REPLACE INTO prefs VALUES (?,?)').run(owner, Number(p.enabled))
          this.idle.delete(owner)
          this.prefs.set(owner, p.enabled)
          if (!p.enabled) {
            for (const [sid, t] of this.active) if (t.owner === owner) this.finish(sid, 'interrupted')
          }
        } else if (p.op === 'clear') {
          this.idle.delete(owner)
          this.db.prepare('DELETE FROM traces WHERE owner=?').run(owner)
          for (const [sid, t] of this.active) if (t.owner === owner) this.active.delete(sid)
        } else if (p.op === 'trace' || p.op === 'grade') {
          const trace = this.detail(owner, p.id)
          if (!trace) return { ok: false }
          if (p.op === 'grade') {
            if (trace.state === 'live') return { ok: false }
            if ('criterion' in p) {
              const key = p.criterion as Criterion
              if (!criteria.includes(key) || 'cohort' in p) return { ok: false }
              const checks = { ...trace.checks }
              if (p.verdict === 'unknown') delete checks[key]
              else if (p.verdict === 'pass' || p.verdict === 'fail') checks[key] = p.verdict
              else return { ok: false }
              if (Object.keys(checks).length) trace.checks = checks
              else delete trace.checks
            } else if (p.verdict === 'pass' || p.verdict === 'fail' || p.verdict === 'unknown')
              trace.verdict = p.verdict
            else if (p.cohort === 'A' || p.cohort === 'B' || p.cohort === '') trace.cohort = p.cohort
            else return { ok: false }
            this.idle.delete(owner)
            // Grading an older build must not silently rescore its recorded performance signals.
            trace.issues = trace.issues.filter(i => i !== 'rejected')
            if (trace.verdict === 'fail') trace.issues.push('rejected')
            this.db
              .prepare('UPDATE traces SET summary=? WHERE owner=? AND id=?')
              .run(JSON.stringify(overview(trace)), owner, trace.id)
          }
          return { ok: true, enabled: this.enabled(owner), trace }
        } else return { ok: false }
        return { ok: true, enabled: this.enabled(owner) }
      }) ?? { ok: false }
    )
  }

  // Read-only, scoped by the controller, bounded for a model context. Never route
  // arbitrary browser commands through the agent's RPC.
  query(owner: string, sid: string, p: Record<string, unknown>) {
    if (!this.enabled(owner)) return { ok: false, error: 'Insights disabled' }
    return (
      this.safe(() => {
        if (p.op === 'trace') {
          const trace = this.detail(owner, p.id)
          if (!trace) return { ok: false }
          const { session, event, steps, ...row } = trace
          const offset = Math.min(MAX_STEPS, Math.floor(num(p.offset)))
          return { ok: true, row, steps: steps.slice(offset, offset + 40), total: steps.length }
        }
        const rows = this.history(owner, p.days, p.current === true ? sid : undefined).filter(
          (r) =>
            r.state !== 'live' &&
            (!p.version || r.version === p.version) &&
            (!p.source || r.source === p.source),
        )
        if (p.op === 'evaluate') return { ok: true, bySource: evaluate(rows) }
        if (p.op === 'compare') return { ok: true, ...compare(rows) }
        if (p.op !== 'summary') return { ok: false }
        return {
          ok: true,
          ...stats(rows),
          bySourceQuery: { op: 'evaluate' },
          recent: rows
            .filter((r) => !p.issue || r.issues.some((i) => i === p.issue))
            .slice(0, 10)
            .map(({ id, source, state, ms, version, issues, verdict }) => ({
              id,
              source,
              state,
              ms,
              version,
              issues,
              verdict,
            })),
        }
      }) ?? { ok: false }
    )
  }
}

export type Inference = { id: string; phase: 'start' | 'data' | 'end'; messages?: number; status?: number }

export function openInsights(model: string, sandbox: string) {
  if (process.env.CASSIA_INSIGHTS === '0') return
  const path = process.env.DB_PATH ?? '.workspace/cassia.db'
  const release = process.env.CASSIA_RELEASE ?? ''
  try {
    return new Insights(
      path === ':memory:' ? path : path + '.insights',
      model,
      /^[a-zA-Z0-9_.-]{1,64}$/.test(release) ? release : 'local',
      sandbox,
      process.env.CASSIA_INSIGHTS === '1',
    )
  } catch {
    console.warn('[insights] unavailable, continuing without traces')
  }
}
