import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'

// Same authenticated tool channel as Spaces. No database access or controller credentials.
export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: 'cassia_insights',
    label: 'Cassia Insights',
    description:
      'Read private execution metrics in ms, never chat content. op: summary (recent IDs), trace (id, paged steps), compare (versions and A/B). Only human verdicts count as verified. Missing prices are unknown.',
    parameters: Type.Object({
      op: Type.String(),
      days: Type.Optional(Type.Number()),
      current: Type.Optional(Type.Boolean()),
      id: Type.Optional(Type.String()),
      offset: Type.Optional(Type.Number()),
      source: Type.Optional(Type.String()),
      version: Type.Optional(Type.String()),
      issue: Type.Optional(Type.String()),
    }),
    async execute(_id, args, _signal, _update, ctx) {
      const raw = await ctx.ui.input('__cassia_tool_rpc__', JSON.stringify({ tool: 'cassia_insights', args }), {
        timeout: 8000,
      })
      return { content: [{ type: 'text', text: raw || 'Insights unavailable' }], details: {} }
    },
  })
}
