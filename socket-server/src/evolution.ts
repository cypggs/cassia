import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AgentEvent } from '@cassia/shared'

// Only the host can provide a public summary. Chat can express a preference,
// never supply code, shell arguments, a target environment or an approval.
const topics = new Map([['速度', 'speed'], ['完成率', 'completion'], ['少干预', 'intervention']])
const help = '发送 /进化 速度、/进化 完成率 或 /进化 少干预，建议下一轮优先方向。相同方向每天只计一次。'
const day = () => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)

export async function evolutionReply(dir: string, text: string): Promise<string> {
  const value = text.replace(/^\/(?:进化|evolve)\s*/u, '').trim()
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

// Log numeric observations only. Measure to the first nonempty assistant
// text received by the controller, excluding proactive reports and steers.
export class TurnObserver {
  private starts = new Map<string, number>()
  observe(session: string, e: AgentEvent, now = performance.now()): number | undefined {
    if (e.type === 'statusUpdate' && e.agentStatus !== 'running') this.starts.delete(session)
    if (e.type !== 'chat' || e.origin || e.steer) return
    if (e.sender === 'user') {
      this.starts.set(session, now)
      if (this.starts.size > 1024) this.starts.delete(this.starts.keys().next().value!)
      return
    }
    const start = this.starts.get(session)
    if (start === undefined || !e.content.trim()) return
    this.starts.delete(session)
    return Math.round(now - start)
  }
}
