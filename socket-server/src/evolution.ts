import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AgentEvent } from '@cassia/shared'

// Only the host can provide a public summary. Chat can express a preference,
// never supply code, shell arguments, a target environment or an approval.
const topics = new Map([['速度', 'speed'], ['完成率', 'completion'], ['少干预', 'intervention']])
const help = '发送 /进化 速度、/进化 完成率 或 /进化 少干预，建议下一轮优先方向。相同方向每天只计一次。发送 /进化 验收 查看已复核的运行时对照。'
const day = () => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)

// Project only measurements, never agent-authored text, raw traces or actions.
// This deliberately has no connection to the write path for learning policies.
export async function runtimeReview(dir: string) {
  try {
    const raw = await readFile(join(dir, 'runtime-review.json'), 'utf8')
    if (raw.length > 2048) return
    const record = JSON.parse(raw)
    if (record.schema !== 1 || typeof record.cohort !== 'string' ||
        !/^(continuity|rollout)-[a-f0-9]{12}$/.test(record.cohort)) return
    const { pairs, edited, staleBefore, staleAfter, failedCases, residualBeforeMs,
      residualAfterMs, callsBefore, callsAfter, tokensBefore, tokensAfter } = record
    const counts = [pairs, edited, staleBefore, staleAfter, failedCases, callsBefore, callsAfter, tokensBefore, tokensAfter]
    if (!counts.every(n => Number.isSafeInteger(n) && n >= 0) ||
        ![residualBeforeMs,residualAfterMs].every(n => Number.isFinite(n) && n >= 0 && n < 86400000) ||
        !edited || edited >= pairs || Math.max(staleBefore,staleAfter) > edited ||
        failedCases > pairs || failedCases < staleAfter) return
    const next: 'replay_failures' | 'measure_resume_overhead' | 'expand_holdout' = failedCases ? 'replay_failures' :
      residualAfterMs > residualBeforeMs ? 'measure_resume_overhead' : 'expand_holdout'
    return { cohort: record.cohort as string, pairs, edited, staleBefore, staleAfter, failedCases,
      residualBeforeMs, residualAfterMs, callsBefore, callsAfter, tokensBefore, tokensAfter,
      next, comparison: 'idle_and_steering_changed_together', authorizeRelease: false, usd: null }
  } catch { return }
}

export async function evolutionReply(dir: string, text: string): Promise<string> {
  const value = text.replace(/^\/(?:进化|evolve)\s*/u, '').trim()
  if (value === '验收' || value === 'review') {
    const r = await runtimeReview(dir)
    if (!r) return '还没有可复核的运行时对照。'
    const next = { replay_failures: '重放未通过的样本', measure_resume_overhead: '分离测量唤醒与调度开销',
      expand_holdout: '扩充独立测试题' }[r.next]
    return [
      '**库存任务对照** · ' + r.cohort + ' · ' + r.pairs + ' 对实验',
      '插话后出现旧值 ' + r.staleBefore + ' → ' + r.staleAfter + '（共 ' + r.edited + ' 题）',
      '第三轮扣除模型后的耗时中位数 ' + r.residualBeforeMs + ' → ' + r.residualAfterMs + ' ms',
      '两组同时切换空闲回收与插话修订。样本有限，无法拆分两项改动的影响。',
      '模型调用 ' + r.callsBefore + ' → ' + r.callsAfter + ' 次，价格未知。',
      '候选未通过 ' + r.failedCases + ' 题。下一轮建议' + next + '。对照证据仅供评审。',
    ].join('\n')
  }
  if (value) {
    const topic = topics.get(value)
    if (!topic) return help
    try {
      await writeFile(join(dir, day() + '-' + topic), '', { flag: 'wx', mode: 0o600 })
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return '暂时无法记录建议，请稍后重试。'
    }
    return '今日已记录「' + value + '」建议。下一轮将结合运行数据评估优先级。'
  }
  const report = await readFile(join(dir, 'public.md'), 'utf8').catch(() => '')
  return (report.trim().slice(0, 1500) || '还没有公开的迭代报告。') + '\n\n' + help
}

interface Turn {
  start: number
  running: boolean
  activity: boolean
  notice: number
}

type Measure = 'start_ms' | 'first_activity_ms' | 'tool_first_activity_ms'
const thresholds = [10, 30, 90]

// Watch silence without sending another prompt. Timers and live notices
// never touch the session DB, the model context or the latency samples.
export class TurnObserver {
  private turns = new Map<string, Turn>()

  constructor(
    private notify: (session: string, text: string) => void = () => {},
    private metric: (name: Measure, ms: number) => void = () => {},
  ) {}

  cancel(session: string): void {
    const turn = this.turns.get(session)
    if (turn?.notice) this.notify(session, '')
    this.turns.delete(session)
  }

  tick(now = performance.now()): void {
    for (const [session, turn] of this.turns) {
      if (turn.activity || turn.notice >= thresholds.length) continue
      const seconds = Math.floor((now - turn.start) / 1000)
      if (seconds < thresholds[turn.notice]) continue
      while (turn.notice < thresholds.length && thresholds[turn.notice] <= seconds) turn.notice++
      const stage = turn.running ? '任务已启动，正在等待首次响应' : '正在等待任务启动'
      this.notify(session, stage + '（' + seconds + ' 秒）。无需重复发送。')
    }
  }

  observe(session: string, e: AgentEvent, now = performance.now()): number | undefined {
    if (e.type === 'chat' && (e.origin || e.steer)) return
    if (e.type === 'chat' && e.sender === 'user') {
      this.cancel(session)
      this.turns.set(session, { start: now, running: false, activity: false, notice: 0 })
      if (this.turns.size > 1024) this.cancel(this.turns.keys().next().value!)
      return
    }
    const turn = this.turns.get(session)
    if (!turn) return
    const elapsed = Math.round(now - turn.start)
    if (e.type === 'statusUpdate') {
      if (e.agentStatus !== 'running') this.cancel(session)
      else if (!turn.running) {
        turn.running = true
        this.metric('start_ms', elapsed)
      }
      return
    }
    const text = e.type === 'chat' && e.sender === 'assistant' && !!e.content.trim()
    if (!text && e.type !== 'toolUsed' && e.type !== 'approvalUpdate' &&
        e.type !== 'explanation' && e.type !== 'planUpdate') return
    if (!turn.activity) {
      if (turn.notice) this.notify(session, '')
      turn.notice = 0
      turn.activity = true
      this.metric('first_activity_ms', elapsed)
      if (e.type === 'toolUsed') this.metric('tool_first_activity_ms', elapsed)
    }
    if (text) {
      this.turns.delete(session)
      return elapsed
    }
  }
}
