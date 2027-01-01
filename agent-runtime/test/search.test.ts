import { test } from 'node:test'
import assert from 'node:assert/strict'
import register from '../pi-extension/search.js'

test('web_search accepts only keywords and propagates cancellation', async () => {
  let tool: any
  register({ registerTool: (t: unknown) => { if ((t as any).name === "web_search") tool = t } } as any)
  assert.equal(tool.name, 'web_search')
  assert.deepEqual(Object.keys(tool.parameters.properties), ['query'])
  assert.equal(tool.parameters.additionalProperties, false)
  await assert.rejects(tool.execute('empty', { query: '  ' }), /Expected/)
  const controller = new AbortController()
  const pending = tool.execute('cancel', { query: 'test' }, controller.signal)
  controller.abort()
  await assert.rejects(pending, error => error === controller.signal.reason)
  await assert.rejects(tool.execute('cancelled', { query: 'test' }, controller.signal),
    error => error === controller.signal.reason)
})
