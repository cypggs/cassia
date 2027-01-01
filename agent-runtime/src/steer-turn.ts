import type { AgentEvent, ChatEvent } from '@cassia/shared'

// Pi acknowledges queueing before the steering message enters the model context.
// Hold only the latest snapshot of a previously invisible reply in this gap.
export class Revision {
  private waiting = new Set<{ text: string }>()
  private visible?: string
  private draft?: ChatEvent

  requested(ticket: { text: string }) {
    this.waiting.add(ticket)
  }

  consumed(message: { role?: string; content?: { text?: string }[] }) {
    if (message?.role !== 'user' || !Array.isArray(message.content)) return
    for (const ticket of this.waiting) {
      if (!message.content.some((part) => part.text === ticket.text)) continue
      this.waiting.delete(ticket)
      this.draft = undefined
      return
    }
  }

  rejected(ticket: { text: string }) {
    if (this.waiting.delete(ticket) && !this.waiting.size) return this.release()
  }

  reset() {
    this.waiting.clear()
    this.visible = this.draft = undefined
  }

  private release() {
    const prior = this.draft
    if (prior) this.visible = prior.id
    this.draft = undefined
    return prior
  }

  project(event: AgentEvent): AgentEvent[] {
    if (event.type === 'chat' && event.sender === 'assistant' && !event.origin && !event.noPersistent) {
      if (this.waiting.size && event.id !== this.visible) {
        this.draft = event
        return []
      }
      this.visible = event.id
      this.draft = undefined
    }
    if (event.type === 'toolUsed' || (event.type === 'statusUpdate' && event.agentStatus !== 'running')) {
      const prior = this.release()
      if (event.type === 'statusUpdate') this.reset()
      if (prior) return [prior, event]
    }
    return [event]
  }
}
