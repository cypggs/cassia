import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import type { AgentEvent } from '@cassia/shared'
import type { InsightTrace } from '../../shared/src/insights.js'
import { callAuxLlm } from '../src/chat-assist.js'
import { Learning } from '../src/learning.js'
import { check, eligible, evidence, metrics, project } from '../src/learning-replay.js'

const key = randomBytes(32).toString('hex')
const current =
  '请仅用一次 cassia_insights，op=summary，current=true，按顺序只回复 n、passed、tools 三个整数。'
const scheduled =
  '请只调用一次 cassia_insights，参数 op=summary，source=schedule，days=30，只返回 tools、n 两个整数。'
const configure = { op: 'configure', enabled: true, key, limit: 6 }
const cancelled = () => false
const archive = (sid: string, text: string) =>
  [
    { id: sid, type: 'chat', sender: 'user', content: text },
    {
      type: 'toolUsed',
      status: 'success',
      detail: {
        other: {
          action: 'cassia_insights',
          payload: {
            args: { op: 'summary', ...(sid === 'a' ? { current: true } : { source: 'schedule', days: 30 }) },
            output: JSON.stringify({ n: 314, tools: 421, passed: 1, recent: ['private-output'] }),
          },
        },
      },
    },
    { type: 'chat', sender: 'assistant', content: sid === 'a' ? '314 1 421' : 'wrong' },
  ] as AgentEvent[]
function harness(propose: typeof callAuxLlm, file = ':memory:') {
  const rows = ['a', 'b'].map(
    (sid) =>
      ({
        source: 'side',
        id: sid,
        event: sid,
        session: sid,
        state: 'ended',
        calls: 2,
        tools: 1,
        times: { approval: 0 },
        ms: 1080,
        steps: [{ name: 'cassia_insights', state: 'ok' }],
      }) as InsightTrace,
  )
  let calls = 0
  const l = new Learning(
    file,
    6,
    key,
    {
      request: (_, p) => ({ ok: true, enabled: true, rows, trace: rows.find((r) => r.id === p.id) }),
      query: (owner, sid, args) => {
        assert.equal(owner, 'default')
        assert.equal(sid, 'session')
        assert.deepEqual(args, { op: 'summary', current: true })
        calls++
        return { ok: true, n: 2, tools: 3, passed: 1, privateValue: 'hidden' } as any
      },
      enabled: () => true,
    },
    { eventsForInsight: async (sid) => archive(sid, sid === 'a' ? current : scheduled) },
    propose,
  )
  return { l, calls: () => calls }
}
async function idle(l: Learning) {
  for (let i = 0; i < 500 && l.state().running; i++) await wait(20)
  assert(!l.state().running)
}
// An intentionally permissive test double exercises the host's independent validation.
// This fixture is never bundled into a policy or used as a fallback.
const policy =
  's=>({...(s.includes("current=true")?{current:true}:{source:"schedule"}),...(/days=(\\d+)/.test(s)?{days:Number(s.match(/days=(\\d+)/)[1])}:{}),fields:s.match(/\\b(' +
  metrics.join('|') +
  ')\\b/g)})'

test('quota is reserved before the request, survives clear and restart, and mutations require a key', async () => {
  const path = mkdtempSync(join(tmpdir(), 'cassia-study-'))
  try {
    const file = join(path, 'ledger')
    const { l } = harness(async (_, prompt, opts) => {
      assert(!prompt.includes('private-output') && !prompt.includes(current) && !prompt.includes(scheduled))
      opts?.onUsage?.({ tokens: 782 })
      return null
    }, file)
    assert(!l.request({ ...configure, key: undefined }).ok)
    assert(!l.request({ ...configure, limit: 7 }).ok)
    assert(!l.request({ op: 'run', key }).ok)
    assert(l.request({ ...configure, limit: 1 }).ok)
    assert(!l.request({ op: 'run', key }).ok)
    await idle(l)
    assert.equal(l.state().history.matched, 2)
    assert.equal(l.state().history.correct, 1)
    assert.equal(l.state().used, 1)
    assert.equal(l.state().totalTokens, 782)
    assert.equal(l.state().totalUsd, undefined)
    assert.equal(l.state().trials[0].reason, 'noProgram')
    l.reset(true)
    const b = harness(async () => null, file).l
    assert.equal(b.state().trials.length, 0)
    assert.equal(b.state().used, 1)
    assert.equal(b.state().enabled, false)
  } finally {
    rmSync(path, { recursive: true, force: true })
  }
})

test('replay, sealed split, triggered exploration, live query, fallbacks and rollback', async () => {
  const queue = ['s=>null', policy + ' /* long version */', policy, policy]
  const { l, calls } = harness(async () => queue.shift()!)
  l.request(configure)
  await idle(l)
  const state = l.state()
  assert.deepEqual(
    state.trials.map((t) => t.reason),
    ['passed', 'dev'],
  )
  assert.equal(state.trials[0].blindTotal, 33)
  assert.equal(state.trials[0].realPassed, 1)
  assert.equal(state.used, 2)
  assert.equal(calls(), 0)
  l.notify()
  await wait(50)
  await idle(l)
  assert.equal(l.state().used, 2)
  assert(!(await l.execute('session', current + '然后发给他。', cancelled)))
  assert(!(await l.execute('session', current, () => true)))
  const result = await l.execute('session', current, cancelled)
  assert.equal(calls(), 1)
  assert.equal(result?.answer, '2 1 3')
  assert.deepEqual(result?.output, { n: 2, passed: 1, tools: 3 })
  assert(!JSON.stringify(l.request({ op: 'state' })).includes(policy))
  assert.equal(l.state().trials[0].hits, 1)
  assert(l.request({ op: 'run', key }).ok)
  await idle(l)
  assert.notEqual(l.state().active, state.active)
  assert(l.request({ op: 'rollback', key }).ok)
  assert.equal(l.state().active, state.active)
  assert(l.request({ op: 'rollback', key }).ok)
  assert(!l.state().enabled)
  assert(!(await l.execute('session', current, cancelled)))
  assert.equal(calls(), 1)
})

test('a candidate that fits public examples but fails held-out historical tasks stays inactive', async () => {
  const { l } = harness(async () => 's=>s.includes("days=30")?null:(' + policy + ')(s)')
  l.request(configure)
  await idle(l)
  assert(!l.state().active)
  const first = l.state().trials.at(-1)!
  assert.equal(first.reason, 'blind')
  assert.equal(first.realPassed, 0)
})

test('disable during exploration cannot publish, and a deleted ledger stays clear', async () => {
  let finish!: (s: string) => void
  for (const clear of [false, true]) {
    const { l } = harness(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    l.request(configure)
    while (!l.state().used) await wait(5)
    l.reset(clear)
    finish(policy)
    await idle(l)
    assert.equal(l.state().enabled, false)
    assert(!l.state().active)
    assert.equal(l.state().trials.length, clear ? 0 : 1)
    assert.equal(l.state().used, 1)
  }
})

test('the host rejects unsupported operations, ambiguous scopes and malicious projections', () => {
  const plan = { current: true, fields: ['n', 'passed', 'tools'] }
  assert(eligible(current))
  assert.deepEqual(check(current, plan), plan)
  for (const p of [
    null,
    {},
    { ...plan, days: 1 },
    { ...plan, source: 'schedule' },
    { ...plan, extra: 'ignored' },
    { ...plan, fields: ['n', 'tools', 'passed'] },
    { ...plan, fields: ['n', '__proto__'] },
  ])
    assert(!check(current, p))
  assert(!project({ n: 2, p95: null }, ['n', 'p95']))
  assert(!eligible(current + '顺便修改我的任务。'))
  assert(!eligible('不要' + current))
})

test('research reports cache-inclusive tokens and only explicit prices', async () => {
  let metered: unknown
  const text = await callAuxLlm('spec', 'examples', {
    env: { ANTHROPIC_API_KEY: 'test-fake' },
    fetchFn: async () =>
      Response.json({
        content: [{ type: 'text', text: 'source' }],
        usage: {
          input_tokens: 20,
          output_tokens: 40,
          cache_read_input_tokens: 90,
          cache_creation_input_tokens: 10,
        },
      }),
    onUsage: (u) => {
      metered = u
    },
  })
  assert.equal(text, 'source')
  assert.deepEqual(metered, { tokens: 160, usd: undefined })
})

test('the background effort setting leaves all other providers and normal auxiliary calls untouched', async () => {
  for (const [host, lowEffort, expected] of [
    ['agent-gw.kimi.com', true, 'low'],
    ['agent-gw.kimi.com', false, undefined],
    ['api.anthropic.com', true, undefined],
  ] as const) {
    let effort: unknown
    const res = await callAuxLlm('system', 'spec', {
      env: {
        ANTHROPIC_API_KEY: 'test-fake',
        ANTHROPIC_BASE_URL: 'https://' + host,
        AUX_LLM_MODEL: 'anthropic/k3.2-flash',
      },
      lowEffort,
      fetchFn: async (_, opts) => {
        effort = JSON.parse(String(opts?.body)).output_config?.effort
        return Response.json({ content: [{ type: 'text', text: 'ok' }] })
      },
    })
    assert.equal(res, 'ok')
    assert.equal(effort, expected)
  }
})

test('paired evidence requires the same release and text, never reuses a baseline, and checks tool values', async () => {
  const rows = ['z', 'y', 'x', 'b'].map(
    (sid, i) =>
      ({
        source: 'side',
        id: sid,
        event: sid,
        session: sid,
        state: 'ended',
        policy: i < 3 ? 'hash' : undefined,
        version: i === 2 ? 'another' : 'same',
        calls: i === 3 ? 2 : 0,
        tools: 1,
        times: { approval: 0 },
        ms: i === 3 ? 5000 : 170,
        steps: [{ name: 'cassia_insights', state: 'ok' }],
      }) as InsightTrace,
  )
  const r = await evidence(
    { request: (_, p) => ({ ok: true, enabled: true, rows, trace: rows.find((r) => r.id === p.id) }) },
    {
      eventsForInsight: async (sid) => {
        const events = archive(sid, scheduled)
        if (sid !== 'b') Object.assign(events.at(-1)!, { content: '421 314' })
        return events
      },
    },
  )
  assert.equal(r?.pairs, 1)
  assert.equal(r?.correct, 3)
  assert.equal(r?.pairedCorrect, 1)
  assert.equal(r?.previousCorrect, 0)
  assert.equal(r?.beforeMs, 5000)
  assert.equal(r?.afterMs, 170)
  assert.equal(r?.unmetered, 1)
  assert(!JSON.stringify(r).includes(scheduled))
})

test('after an empty rewrite, narrow a public false positive and compare with the prior version', async () => {
  const prompts: string[] = []
  const proposals = [
    policy,
    null,
    's=>s.includes("一次")&&s.includes("op=summary")&&/只回复|只返回/.test(s)&&!s.includes("解释")',
  ]
  const { l } = harness(async (_, text, opts) => {
    prompts.push(text)
    opts?.onUsage?.({ tokens: 104 })
    return proposals.shift() ?? null
  })
  l.request({ ...configure, limit: 1 })
  await idle(l)
  const first = l.state().active
  assert(first)
  for (const limit of [2, 3]) {
    l.request({ op: 'configure', limit, key })
    l.request({ op: 'run', key })
    await idle(l)
  }
  assert.equal(l.state().trials[1].reason, 'noProgram')
  assert.equal(l.state().trials[0].method, 'guard')
  assert.notEqual(l.state().active, first)
  assert(!prompts[2].includes(policy))
  assert(!prompts.some((p) => p.includes(current) || p.includes(scheduled)))
  assert(l.request({ op: 'rollback', key }).ok)
  assert.equal(l.state().active, first)
  assert.equal(l.state().used, 3)
})
