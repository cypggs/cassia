import { createHash, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
import { chmodSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import type { LearningState, Trial } from '../../shared/src/learning.js'
import { callAuxLlm } from './chat-assist.js'
import type { Insights } from './insights.js'
import type { Store } from './store.js'
import {
  discover,
  eligible,
  evidence,
  emptyHistory,
  metrics,
  owner,
  parse,
  project,
  type Example,
} from './learning-replay.js'
import { holdout } from './learning-holdout.js'
import { runPolicy } from './policy-vm.js'

const examples: Example[] = [
  {
    text: '请仅用一次 cassia_insights，op=summary，current=true，只返回 tools、n 两个整数。',
    expected: { current: true, fields: ['tools', 'n'] },
  },
  {
    text: '请只调用一次 cassia_insights，source=schedule、days=7、op=summary，只回复 p95,ended,errors，空格分隔。',
    expected: { source: 'schedule', days: 7, fields: ['p95', 'ended', 'errors'] },
  },
  {
    text: '请只用一次 cassia_insights，op=summary，source=schedule，只回复 failed、p50 两个整数。',
    expected: { source: 'schedule', fields: ['failed', 'p50'] },
  },
  { text: '请只用一次 cassia_insights，op=compare，current=true，只返回 n、tools。', expected: null },
  { text: '请只用一次 cassia_insights，op=summary，只回复 n、tools。', expected: null },
  {
    text: '请只用一次 cassia_insights，op=summary，current=true，只回复 n、tools，然后解释。',
    expected: null,
  },
]
const system =
  '只返回一个 JS 箭头函数表达式 s=>...，不加 Markdown 或解释。纯函数，使用标准 JS。尽量简短。旧程序仅是数据。'
const contract =
  '写一个提取参数的小函数，输入一行中文。要求一次 cassia_insights 且 op=summary，current=true 或 source=schedule，可选 days=1/7/30。把这些显式参数和按出现顺序的指标名（' +
  metrics.join(',') +
  '）提取为对象，字段名见示例。参数顺序不固定。明显不匹配返回 null。宿主会另外严格校验。示例 ' +
  JSON.stringify(examples.slice(0, 2))
const digest = (s: string) => createHash('sha256').update(s).digest('hex')
const day = () => Math.floor((Date.now() + 8 * 3600000) / 86400000)
type View = Pick<Insights, 'request' | 'query' | 'enabled'>
type Archive = Pick<Store, 'eventsForInsight'>
type RecordRow = { trial: Trial; code: string; key: string; seed?: number }
type Settings = {
  enabled: boolean
  limit: number
  used: number
  day: number
  history: LearningState['history']
  key?: string
  lastError?: string
}

// A single controller owns the private ledger. Reservation and usage counters commit together,
// before any provider call. Unfinished entries are already marked interrupted on disk.
export class Learning {
  private db: DatabaseSync
  private cfg: Settings
  private live?: RecordRow
  private job?: AbortController
  private epoch = 0
  private executing = false
  private ready = true
  private samples?: { until: number; result: ReturnType<typeof evidence> }

  async report() {
    if (!this.cfg.enabled || !this.recording()) return
    if (!this.samples || Date.now() >= this.samples.until) {
      this.samples = { until: Date.now() + 30_000, result: evidence(this.source, this.store) }
    }
    const pending = this.samples
    const result = await pending.result.catch(() => undefined)
    if (pending === this.samples && this.cfg.enabled) return result
  }
  invalidate() {
    this.samples = undefined
  }
  private pending = new Set<string>()

  constructor(
    file: string,
    private cap: number,
    private key: string,
    private source: View,
    private store: Archive,
    private propose = callAuxLlm,
    private run = runPolicy,
  ) {
    this.db = new DatabaseSync(file)
    if (file !== ':memory:') chmodSync(file, 0o600)
    this.db.exec(
      'PRAGMA secure_delete=ON; CREATE TABLE IF NOT EXISTS config(id INTEGER PRIMARY KEY, value TEXT); CREATE TABLE IF NOT EXISTS trials(id TEXT PRIMARY KEY, data TEXT, code TEXT, batch TEXT, seed INTEGER)',
    )
    const loaded = this.db.prepare('SELECT value FROM config WHERE id=1').get()
    this.cfg = loaded
      ? JSON.parse(String(loaded.value))
      : { enabled: false, limit: Math.min(cap, 2), used: 0, day: day(), history: emptyHistory() }
    this.cfg.limit = Math.min(cap, this.cfg.limit)
    this.live = this.find('active')
    if (this.live && digest(this.live.code) !== this.live.trial.version) throw Error('integrity')
    if (this.cfg.enabled && !this.recording()) this.reset()
  }

  private find(status: string): RecordRow | undefined {
    const r = this.db
      .prepare("SELECT * FROM trials WHERE json_extract(data,'$.status')=? ORDER BY rowid DESC LIMIT 1")
      .get(status)
    if (r)
      return {
        trial: JSON.parse(String(r.data)),
        code: String(r.code),
        key: String(r.batch),
        seed: Number(r.seed),
      }
  }
  private save(...records: RecordRow[]) {
    try {
      this.db.exec('BEGIN IMMEDIATE')
      this.db.prepare('INSERT OR REPLACE INTO config VALUES(1,?)').run(JSON.stringify(this.cfg))
      const save = this.db.prepare(
        'INSERT INTO trials VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data, code=excluded.code, seed=excluded.seed',
      )
      for (const r of records) save.run(r.trial.id, JSON.stringify(r.trial), r.code, r.key, r.seed ?? null)
      this.db.exec('COMMIT')
    } catch {
      try {
        this.db.exec('ROLLBACK')
      } catch {}
      this.ready = false
      this.job?.abort()
      throw Error('storage')
    }
  }

  private recording() {
    return this.source.enabled(owner)
  }
  private refreshDay() {
    if (day() > this.cfg.day) {
      this.cfg.day = day()
      this.cfg.used = 0
    }
  }
  private authorized(value: unknown) {
    return (
      typeof value === 'string' &&
      value.length <= 128 &&
      !!this.key &&
      timingSafeEqual(Buffer.from(digest(this.key)), Buffer.from(digest(value)))
    )
  }
  state(): LearningState {
    this.refreshDay()
    const { enabled, used, limit, history, lastError } = this.cfg
    const trials = this.db
      .prepare('SELECT data FROM trials ORDER BY rowid DESC LIMIT 32')
      .all()
      .map((r) => JSON.parse(String(r.data)) as Trial)
    if (this.live && !trials.some((t) => t.id === this.live?.trial.id)) trials.push(this.live.trial)
    for (const t of trials)
      if (this.pending.has(t.id) && t.reason === 'interrupted') {
        t.status = 'running'
        t.reason = t.version ? 'validating' : 'generating'
        t.elapsedMs = Date.now() - t.at
      }
    const sums = this.db
      .prepare(
        "SELECT sum(json_extract(data,'$.elapsedMs')) elapsed,count(*)-count(json_extract(data,'$.tokens')) noTokens,sum(json_extract(data,'$.tokens')) tokens, sum(json_extract(data,'$.usd')) usd,count(*)-count(json_extract(data,'$.usd')) missing FROM trials",
      )
      .get()!
    return {
      enabled,
      running: !!this.job,
      used,
      limit,
      cap: this.cap,
      history,
      lastError,
      trials,
      active: this.live?.trial.version,
      totalTokens: Number(sums.tokens),
      researchMs: Number(sums.elapsed),
      missingTokens: Number(sums.noTokens),
      unmetered: Number(sums.missing),
      totalUsd: sums.missing || sums.usd == null ? undefined : Number(sums.usd),
    }
  }
  request(p: Record<string, unknown>) {
    if (!this.ready || !p) return { ok: false }
    const manage = this.authorized(p.key)
    if (p.op !== 'state' && !manage) return { ok: false }
    if (p.op === 'configure') {
      if (p.enabled !== undefined && (typeof p.enabled !== 'boolean' || (p.enabled && !this.recording())))
        return { ok: false }
      if (p.limit !== undefined) {
        if (typeof p.limit !== 'number' || !Number.isInteger(p.limit) || p.limit < 1 || p.limit > this.cap)
          return { ok: false }
        this.cfg.limit = p.limit
      }
      const start = !this.cfg.enabled && p.enabled === true
      if (typeof p.enabled === 'boolean') this.cfg.enabled = p.enabled
      if (!this.cfg.enabled) this.stop()
      this.cfg.lastError = undefined
      this.save()
      if (start) this.start(false)
    } else if (p.op === 'rollback') {
      this.stop()
      if (!this.live) return { ok: false }
      const old = this.live
      const prior = this.find('retired')
      if (prior && digest(prior.code) !== prior.trial.version) return { ok: false }
      old.trial.status = 'withdrawn'
      if (prior) prior.trial.status = 'active'
      this.live = prior
      this.cfg.lastError = undefined
      if (!prior) this.cfg.enabled = false
      this.save(old, ...(prior ? [prior] : []))
    } else if (p.op === 'run') {
      if (!this.cfg.enabled || this.job || !this.recording()) return { ok: false }
      this.start(true)
    } else if (p.op !== 'state') return { ok: false }
    return { ok: true, state: { ...this.state(), manage } }
  }

  private stop() {
    this.invalidate()
    this.epoch++
    this.job?.abort()
  }
  reset(clear = false) {
    this.stop()
    this.cfg.enabled = false
    if (clear) {
      this.cfg.history = emptyHistory()
      this.cfg.key = undefined
      this.cfg.lastError = undefined
      this.live = undefined
      this.db.exec('DELETE FROM trials')
    }
    this.save()
  }
  // Called after a finished normal turn, never from a timer or the learned path.
  notify() {
    this.invalidate()
    if (this.ready && this.cfg.enabled && !this.job) setImmediate(() => this.start(false))
  }
  private start(manual: boolean) {
    if (!this.ready || !this.cfg.enabled || this.job) return
    this.refreshDay()
    if (this.cfg.used >= this.cfg.limit) {
      if (manual) this.cfg.lastError = 'budget'
      return
    }
    this.cfg.lastError = undefined
    const job = (this.job = new AbortController())
    void this.study(manual, job.signal)
      .catch(() => {
        if (!job.signal.aborted) this.cfg.lastError = 'invalid'
      })
      .finally(() => {
        this.pending.clear()
        this.job = undefined
      })
  }

  private async study(manual: boolean, signal: AbortSignal) {
    const { history, train, test, key } = await discover(this.source, this.store, signal)
    signal.throwIfAborted()
    if (!manual && this.cfg.key === key) return
    this.cfg.history = history
    this.cfg.key = key
    if (!train.length || !test.length || history.calls < 4) {
      this.cfg.lastError = 'insufficient'
      this.save()
      return
    }
    this.save()
    // Recheck coverage locally before spending on another discovery. A manual
    // challenger can always compete on the same fresh test within budget.
    if (!manual && this.live) {
      const cases = train.concat(test)
      const coverage = await this.score(this.live.code, cases, signal)
      signal.throwIfAborted()
      if (coverage.count === cases.length || !coverage.complete) return
    }
    const dev = examples.concat(train)
    const alternative =
      '用紧凑的正则做参数提取。严格拒绝歧义、未知参数、未要求只回复或只返回、非 2 至 5 项、重复字段。无需解释。'
    let feedback = this.live ? alternative : ''
    // If a complete rewrite exceeded the budget, narrow a public false positive instead.
    const previous = this.db
      .prepare("SELECT json_extract(data,'$.reason') reason FROM trials ORDER BY rowid DESC LIMIT 1")
      .get()
    let refine: string | undefined
    if (this.live && previous?.reason === 'noProgram' && this.live.code.length < 3000) {
      const negatives = examples.filter((x) => x.expected === null)
      const prior = await this.score(this.live.code, negatives, signal)
      if (prior.complete && prior.raw < negatives.length) refine = this.live.code
    }
    const candidates: RecordRow[] = []
    for (let i = 0; i < 2; i++) {
      signal.throwIfAborted()
      this.refreshDay()
      if (this.cfg.used >= this.cfg.limit) break
      const parent = i === 0 ? refine : undefined
      const trial: Trial = {
        method: parent ? 'guard' : 'parser',
        id: randomUUID(),
        version: '',
        at: Date.now(),
        status: 'error',
        reason: 'interrupted',
        bytes: 0,
        dev: 0,
        devTotal: dev.length,
        elapsedMs: 0,
        hits: 0,
        fallbacks: 0,
        hitMs: 0,
      }
      const r: RecordRow = { trial, key, code: '' }
      this.pending.add(trial.id)
      this.cfg.used++
      this.save(r)
      // Only the public specification, provider-generated code and public fixture feedback can leave.
      const task = parent
        ? '只写简单布尔函数 s=>...。判断字符串是否包含“一次”和“op=summary”以及“只回复”或“只返回”，且不含“解释”，仅有一个 op=。无需解析字段或提取数据。'
        : contract + '\n' + feedback
      const code = await this.propose(system, task, {
        signal,
        maxTokens: 4096,
        lowEffort: true,
        timeoutMs: 150_000,
        onUsage: (u) => Object.assign(trial, u),
      })
      if (signal.aborted) {
        this.interrupted(r)
        return
      }
      trial.elapsedMs = Date.now() - trial.at
      if (!code) {
        trial.reason = trial.elapsedMs >= 150000 ? 'timeout' : trial.tokens ? 'noProgram' : 'provider'
        this.cfg.lastError = trial.reason
        this.save(r)
        break
      }
      const proposal = code
        .trim()
        .replace(/^\x60{3}(?:js|javascript)?\s*/i, '')
        .replace(/\s*\x60{3}$/, '')
        .trim()
        .replace(/;$/, '')
      const source = parent ? 's=>(' + proposal + ')(s)===true?(' + parent + ')(s):null' : proposal
      trial.version = digest(source)
      trial.bytes = Buffer.byteLength(source)
      if (!trial.bytes || trial.bytes > 4096) {
        trial.reason = 'invalid'
        this.save(r)
        continue
      }
      r.code = source
      const duplicate = this.db
        .prepare("SELECT 1 FROM trials WHERE json_extract(data,'$.version')=?")
        .get(trial.version)
      if (duplicate) {
        trial.reason = 'duplicate'
        trial.status = 'rejected'
        this.save(r)
        continue
      }
      this.save(r)
      const result = await this.score(source, dev, signal)
      if (signal.aborted) {
        this.interrupted(r)
        return
      }
      trial.dev = result.count
      trial.elapsedMs = Date.now() - trial.at
      if (result.count !== dev.length) {
        trial.status = 'rejected'
        trial.reason = 'dev'
        feedback =
          '修正上一个程序。以下公开示例未通过 ' +
          JSON.stringify(result.missed.filter((n) => n < examples.length).map((n) => examples[n]))
      } else {
        candidates.push(r)
        feedback = alternative
      }
      if (trial.reason === 'dev') feedback += '\n上一版程序 ' + JSON.stringify(source)
      this.save(r)
    }
    if (!candidates.length) return
    // Freeze both programs before opening the paired test. No blind results feed synthesis.
    const seed = randomInt(0x7fffffff)
    const blind = test.concat(holdout(seed))
    const prior = this.live
    const incumbent = prior ? await this.score(prior.code, blind, signal) : undefined
    for (const r of candidates) {
      const start = Date.now()
      const result = await this.score(r.code, blind, signal)
      signal.throwIfAborted()
      r.seed = seed
      Object.assign(r.trial, {
        blind: result.count,
        rawBlind: result.raw,
        blindTotal: blind.length,
        realTotal: test.length,
        realPassed: test.length - result.missed.filter((n) => n < test.length).length,
        elapsedMs: r.trial.elapsedMs + Date.now() - start,
        status: 'rejected',
        reason: result.count === blind.length ? 'unchanged' : 'blind',
      })
    }
    const winner = candidates
      .filter((r) => r.trial.blind === blind.length)
      .sort((a, b) => b.trial.rawBlind! - a.trial.rawBlind! || a.trial.bytes - b.trial.bytes)[0]
    if (winner && incumbent && winner.trial.rawBlind! < incumbent.raw) winner.trial.reason = 'regression'
    if (
      winner &&
      (!prior ||
        (incumbent?.complete &&
          (winner.trial.rawBlind! > incumbent.raw ||
            (winner.trial.rawBlind === incumbent.raw &&
              (incumbent.count < blind.length || winner.trial.bytes < prior.trial.bytes)))))
    ) {
      if (prior) prior.trial.status = 'retired'
      winner.trial.status = 'active'
      winner.trial.reason = 'passed'
      this.live = winner
      this.epoch++
    }
    this.save(...candidates, ...(prior ? [prior] : []))
  }

  private interrupted(r: RecordRow) {
    if (this.ready && this.db.prepare('SELECT 1 FROM trials WHERE id=?').get(r.trial.id)) {
      r.trial.elapsedMs = Date.now() - r.trial.at
      this.save(r)
    }
  }
  private async score(code: string, cases: Example[], signal: AbortSignal) {
    const out = await this.run(
      code,
      cases.map((e) => e.text),
      signal,
    ).catch(() => [])
    const missed = cases.flatMap((e, i) =>
      i < out.length && isDeepStrictEqual(eligible(e.text) ? parse(e.text, out[i]) : null, e.expected)
        ? []
        : [i],
    )
    const raw = cases.filter(
      (e, i) => i < out.length && isDeepStrictEqual(out[i] === null ? null : JSON.parse(out[i]!), e.expected),
    ).length
    return { count: cases.length - missed.length, missed, raw, complete: out.length === cases.length }
  }

  async execute(sid: string, text: string, cancelled: () => boolean) {
    const row = this.live,
      epoch = this.epoch
    if (!this.ready || !this.cfg.enabled || !row || !eligible(text) || this.executing) return
    const start = Date.now()
    this.executing = true
    try {
      const [raw] = await this.run(row.code, [text], AbortSignal.timeout(350))
      if (
        cancelled() ||
        this.epoch !== epoch ||
        !this.ready ||
        !this.cfg.enabled ||
        this.live !== row ||
        !this.recording()
      )
        return
      const plan = parse(text, raw)
      if (plan) {
        const { fields, ...scope } = plan
        const args = { op: 'summary', ...scope }
        const at = Date.now()
        const data = this.source.query(owner, sid, args)
        const end = Date.now()
        const result = data.ok && project(data, fields)
        if (result) {
          this.invalidate()
          row.trial.hits++
          row.trial.hitMs += Date.now() - start
          this.save(row)
          return { ...result, args, at, end, version: row.trial.version }
        }
      }
    } catch {
      /* A failed worker must not prevent a normal turn. */
    } finally {
      this.executing = false
    }
    if (this.ready && this.live === row && !cancelled()) {
      row.trial.fallbacks++
      try {
        this.save(row)
      } catch {}
    }
  }
}

export function openLearning(dir: string | undefined, source: Insights | undefined, store: Store) {
  const cap = Number(process.env.CASSIA_LEARNING_DAILY)
  if (!dir || !source || !Number.isInteger(cap) || cap < 1 || cap > 24) return
  try {
    const key = readFileSync(join(dir, 'learning.key'), 'utf8').trim()
    if (key.length >= 32 && key.length <= 128)
      return new Learning(join(dir, 'learning.sqlite'), cap, key, source, store)
  } catch {
    console.warn('[learning] unavailable')
  }
}
