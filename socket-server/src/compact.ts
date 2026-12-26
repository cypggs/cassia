import type { AgentEvent, ApprovalUpdateEvent, ToolUsedEvent } from '@cassia/shared'

/**
 * 历史压缩：会话全量加载（join 不带游标）时，把同一 actionId 的 toolUsed
 * 增量事件合并成一条，并把同一 approvalId 的 approvalUpdate 收敛为最新快照。
 *
 * 关键约定（破坏任何一个都会出 bug）：
 * - **位置取首条、id 取末条**。位置取首条保证时间线顺序不变（前端按 ts 排序）；
 *   id 取末条是为了断线游标 —— 客户端拿合并事件的 id 当 lastMessageId 续传时，
 *   服务端从该动作最后一个 delta 之后开始补，已合并的内容不会重放（终端会重影）。
 * - 终端输出合并后截尾（TERMINAL_CAP 字符/动作）。
 * - 只用于「全量加载」。游标续传（断线重连补差集）必须拿原始增量，不能合并。
 */
export function compactHistory(events: AgentEvent[]): AgentEvent[] {
  const out: AgentEvent[] = []
  /** actionId → 已并入 out 的合并事件（就地 mutate，保持首次出现的位置） */
  const merged = new Map<string, ToolUsedEvent>()
  /** approvalId → 在 out 中的下标（保持首次弹窗位置，更新到最新决议与执行结果） */
  const approvalIdx = new Map<string, number>()

  for (const e of events) {
    // 活状态（"思考中…"）和易失作业状态快照没有历史价值
    if (e.type === 'liveStatus' || e.type === 'jobUpdate') continue
    if (e.type === 'approvalUpdate') {
      const idx = approvalIdx.get(e.approvalId)
      if (idx === undefined) {
        approvalIdx.set(e.approvalId, out.length)
        out.push({ ...e })
      } else {
        const prev = out[idx] as ApprovalUpdateEvent
        out[idx] = {
          ...prev,
          ...e,
          timestamp: prev.timestamp,
        }
      }
      continue
    }
    if (e.type !== 'toolUsed') {
      out.push(e)
      continue
    }
    const prev = merged.get(e.actionId)
    if (!prev) {
      merged.set(e.actionId, e)
      out.push(e)
      continue
    }
    mergeToolInto(prev, e)
  }

  for (const e of merged.values()) capTerminal(e)
  return out
}

/** 把 next 并进 prev：状态/文案取最新，detail 按类型合并 */
function mergeToolInto(prev: ToolUsedEvent, next: ToolUsedEvent): void {
  prev.id = next.id // 游标取末条 —— 见函数头注释
  prev.status = next.status
  prev.message = next.message
  if (next.brief !== undefined) prev.brief = next.brief
  if (next.description !== undefined) prev.description = next.description
  if (next.noRender !== undefined) prev.noRender = next.noRender

  const pd = prev.detail
  const nd = next.detail
  if (!nd) return
  if (!pd) {
    prev.detail = nd
    return
  }
  if ('terminal' in pd && 'terminal' in nd) {
    pd.terminal.output = pd.terminal.output.concat(nd.terminal.output)
    pd.terminal.finished = nd.terminal.finished
  } else {
    // textEditor / browser / other：后者是全量快照语义，新的覆盖旧的
    prev.detail = nd
  }
}

/** 单个动作的终端输出截尾（按字符），保留开头标记被截过 */
const TERMINAL_CAP = 50_000

function capTerminal(e: ToolUsedEvent): void {
  const t = e.detail && 'terminal' in e.detail ? e.detail.terminal : null
  if (!t) return
  const total = t.output.reduce((s, c) => s + c.length, 0)
  if (total <= TERMINAL_CAP) return
  const joined = t.output.join('')
  const elided = joined.length - TERMINAL_CAP
  t.output = [`\x1b[2m… 早期输出已省略 ${elided} 字符 …\x1b[0m\r\n`, joined.slice(elided)]
}
