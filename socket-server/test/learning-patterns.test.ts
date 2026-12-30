import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { InsightTrace, Step } from '../../shared/src/insights.js'
import { patterns } from '../src/learning-patterns.js'

function step(name: string, at: number, lane: Step['lane'] = 'tool'): Step {
  return { lane, at, end: at + 100, state: 'ok', name }
}

function makeTrace(overrides: Partial<InsightTrace> & { id: string }): InsightTrace {
  return {
    session: 'sess-main-1',
    event: 'evt-1',
    source: 'main',
    version: '0.1.0',
    model: 'anthropic/claude-sonnet-4-5',
    sandbox: 'sbx-1',
    start: 1_700_000_000_000,
    ms: 1000,
    state: 'ended',
    verdict: 'unknown',
    cohort: '',
    calls: 2,
    tools: 2,
    errors: 0,
    repeats: 0,
    retries: 0,
    steers: 0,
    handoffs: 0,
    times: { queue: 0, sandbox: 0, model: 500, tool: 500, approval: 0, agent: 0, other: 0 },
    gap: 0,
    issues: [],
    dropped: 0,
    steps: [],
    ...overrides,
  }
}

test('aggregates typical main/side traces, collapses consecutive duplicates, and sums metrics accurately', () => {
  const traces: InsightTrace[] = [
    makeTrace({
      id: 't1',
      source: 'main',
      state: 'ended',
      ms: 3200,
      calls: 3,
      retries: 1,
      usage: { input: 100, output: 50, read: 200, write: 10, usd: 0.02 },
      times: { queue: 120, sandbox: 300, model: 1000, tool: 1500, approval: 280, agent: 0, other: 0 },
      steps: [
        step('claude', 0, 'model'),
        step('read', 10),
        step('read', 20),
        step('claude', 30, 'model'),
        step('read', 40),
        step('edit', 50),
        step('bash', 60, 'approval'), // non-tool lane with tool-like name must be ignored
        step('bash', 70),
        step('bash', 80),
      ],
    }),
    makeTrace({
      id: 't2',
      source: 'side',
      state: 'failed',
      ms: 1800,
      calls: 2,
      retries: 2,
      usage: undefined, // unmetered run
      times: { queue: 50, sandbox: 0, model: 800, tool: 700, approval: 250, agent: 0, other: 0 },
      steps: [
        // Out-of-order `at` timestamps normalize to read -> edit -> bash
        step('bash', 300),
        step('read', 100),
        step('edit', 200),
      ],
    }),
    // Non-consecutive repeat stays distinct: read -> edit -> read
    makeTrace({
      id: 't3',
      ms: 900,
      calls: 4,
      usage: { input: 40, output: 10, read: 0, write: 0 },
      steps: [step('read', 10), step('edit', 20), step('read', 30)],
    }),
    makeTrace({
      id: 't4',
      ms: 1100,
      calls: 5,
      usage: { input: 60, output: 40, read: 0, write: 0 },
      steps: [step('read', 10), step('edit', 20), step('read', 30)],
    }),
  ]

  const snapshot = structuredClone(traces)
  const result = patterns(traces)

  assert.deepEqual(traces, snapshot, 'patterns must not mutate input traces')
  assert.deepEqual(result, [
    {
      tools: ['read', 'edit', 'bash'],
      runs: 2,
      ms: 5000,
      tokens: 360,
      metered: 1,
      calls: 5,
      failed: 1,
      retries: 3,
      waitMs: 700,
    },
    {
      tools: ['read', 'edit', 'read'],
      runs: 2,
      ms: 2000,
      tokens: 150,
      metered: 2,
      calls: 9,
      failed: 0,
      retries: 0,
      waitMs: 0,
    },
  ])
})

test('filters out schedule/space, non-terminal states, policy traces, truncated traces, and singletons', () => {
  const seq = [step('grep', 10), step('read', 20)]
  const traces: InsightTrace[] = [
    // Valid pair (main + side, ended + failed)
    makeTrace({ id: 'ok-1', source: 'main', state: 'ended', ms: 1000, steps: seq }),
    makeTrace({ id: 'ok-2', source: 'side', state: 'failed', ms: 1500, policy: '', steps: seq }),
    // Excluded sources
    makeTrace({ id: 'sched-1', source: 'schedule', ms: 9000, steps: seq }),
    makeTrace({ id: 'sched-2', source: 'schedule', ms: 9000, steps: [step('bash', 10)] }),
    makeTrace({ id: 'sched-3', source: 'schedule', ms: 9000, steps: [step('bash', 10)] }),
    makeTrace({ id: 'space-1', source: 'space', ms: 9000, steps: [step('space_get', 10)] }),
    makeTrace({ id: 'space-2', source: 'space', ms: 9000, steps: [step('space_get', 10)] }),
    // Excluded states
    makeTrace({ id: 'live-1', state: 'live', ms: 9000, steps: seq }),
    makeTrace({ id: 'abort-1', state: 'aborted', ms: 9000, steps: seq }),
    makeTrace({ id: 'int-1', state: 'interrupted', ms: 9000, steps: seq }),
    // Excluded policy
    makeTrace({ id: 'pol-1', policy: 'trial-42', ms: 9000, steps: seq }),
    // Excluded truncated (dropped steps & context.truncated)
    makeTrace({ id: 'drop-1', dropped: 3, ms: 9000, steps: seq }),
    makeTrace({
      id: 'ctx-cut-1',
      context: { tokens: 12000, layers: 4, truncated: 1, cached: false, ms: 15 },
      ms: 9000,
      steps: seq,
    }),
    // Valid context with truncated === 0 is allowed (singleton pattern excluded by runs < 2)
    makeTrace({
      id: 'single-1',
      context: { tokens: 2000, layers: 4, truncated: 0, cached: true, ms: 5 },
      ms: 50000,
      steps: [step('web_search', 10), step('web_fetch', 20)],
    }),
    // No tool steps at all -> excluded even if repeated
    makeTrace({ id: 'notool-1', ms: 8000, steps: [step('claude', 0, 'model')] }),
    makeTrace({ id: 'notool-2', ms: 8000, steps: [step('claude', 0, 'model')] }),
  ]

  const result = patterns(traces)
  assert.equal(result.length, 1)
  assert.deepEqual(result[0].tools, ['grep', 'read'])
  assert.equal(result[0].runs, 2)
  assert.equal(result[0].ms, 2500)
  assert.equal(result[0].failed, 1)
})

test('deduplicates repeated trace IDs so a single trace cannot create a pattern or inflate counts', () => {
  const dupOnly: InsightTrace[] = [
    makeTrace({ id: 'dup-1', ms: 4000, calls: 3, retries: 1, steps: [step('bash', 10)] }),
    makeTrace({ id: 'dup-1', ms: 4000, calls: 3, retries: 1, steps: [step('bash', 10)] }),
    makeTrace({ id: 'dup-1', ms: 4000, calls: 3, retries: 1, steps: [step('bash', 10)] }),
  ]
  assert.deepEqual(patterns(dupOnly), [])

  const mixed: InsightTrace[] = [
    // Stale live snapshot with same ID should not block later ended record
    makeTrace({ id: 'run-a', state: 'live', ms: 500, steps: [step('bash', 10)] }),
    makeTrace({ id: 'run-a', state: 'ended', ms: 1200, calls: 2, steps: [step('bash', 10)] }),
    makeTrace({ id: 'run-a', state: 'ended', ms: 1200, calls: 2, steps: [step('bash', 10)] }),
    makeTrace({ id: 'run-b', state: 'ended', ms: 1800, calls: 3, steps: [step('bash', 10)] }),
    makeTrace({ id: 'run-b', state: 'ended', ms: 1800, calls: 3, steps: [step('bash', 10)] }),
  ]
  const result = patterns(mixed)
  assert.equal(result.length, 1)
  assert.equal(result[0].runs, 2)
  assert.equal(result[0].ms, 3000)
  assert.equal(result[0].calls, 5)
})

test('drops unknown/unauthorized step names and leaks zero raw text, secrets, or IDs', () => {
  const secretPrompt = 'sk-live-SUPER_SECRET_KEY_9999 user=alice@corp.internal'
  const evilCmd = 'bash; cat /etc/passwd'
  const mcpTool = 'mcp__private_finance__wire_transfer'

  const traces: InsightTrace[] = [
    makeTrace({
      id: 'trace-secret-id-1',
      session: 'sess-private-user-42',
      event: 'evt-confidential-77',
      model: 'internal/secret-model',
      sandbox: 'sbx-tenant-xyz',
      ms: 2000,
      steps: [
        step(secretPrompt, 5),
        step('__proto__', 6),
        step('constructor', 7),
        step('read', 10),
        step(mcpTool, 20),
        step('read', 30), // collapses with previous 'read' after unknown name is discarded
        step(evilCmd, 40),
        step('edit', 50),
      ],
    }),
    makeTrace({
      id: 'trace-secret-id-2',
      session: 'sess-private-user-42',
      ms: 2500,
      steps: [step('toString', 5), step('read', 10), step('unknown_custom_tool', 20), step('edit', 30)],
    }),
    // Only unknown names -> discarded completely, never produces empty tools: []
    makeTrace({ id: 'unk-1', ms: 99_000, steps: [step(secretPrompt, 10), step(mcpTool, 20)] }),
    makeTrace({ id: 'unk-2', ms: 99_000, steps: [step(secretPrompt, 10), step(mcpTool, 20)] }),
  ]

  const result = patterns(traces)
  assert.equal(result.length, 1)
  assert.deepEqual(result[0].tools, ['read', 'edit'])
  assert.equal(result[0].runs, 2)
  assert.equal(result[0].ms, 4500)

  const serialized = JSON.stringify(result)
  for (const forbidden of [
    secretPrompt,
    'SUPER_SECRET_KEY',
    'alice@corp',
    evilCmd,
    mcpTool,
    'unknown_custom_tool',
    '__proto__',
    'constructor',
    'toString',
    'trace-secret-id',
    'sess-private-user-42',
    'evt-confidential-77',
    'secret-model',
    'sbx-tenant-xyz',
  ]) {
    assert.ok(!serialized.includes(forbidden), `output leaked forbidden token: ${forbidden}`)
  }

  assert.deepEqual(Object.keys(result[0]).sort(), [
    'calls',
    'failed',
    'metered',
    'ms',
    'retries',
    'runs',
    'tokens',
    'tools',
    'waitMs',
  ])
})

test('ranks strictly by cumulative ms descending (no invented score) and caps output at 3 groups', () => {
  const traces: InsightTrace[] = [
    // Group A: 2 runs, total 10_000 ms, 0 failures, 0 retries -> rank 1
    makeTrace({ id: 'a1', ms: 5000, steps: [step('find', 10), step('read', 20)] }),
    makeTrace({ id: 'a2', ms: 5000, steps: [step('find', 10), step('read', 20)] }),

    // Group B: 5 runs, high retries/failures/waitMs, but total only 5_000 ms -> rank 3 (proves no invented score)
    ...Array.from({ length: 5 }, (_, i) =>
      makeTrace({
        id: `b${i}`,
        state: 'failed',
        ms: 1000,
        retries: 10,
        calls: 20,
        usage: { input: 5000, output: 5000, read: 0, write: 0 },
        times: { queue: 400, sandbox: 0, model: 100, tool: 100, approval: 400, agent: 0, other: 0 },
        steps: [step('bash', 10)],
      }),
    ),

    // Group C: 2 runs, total 7_500 ms -> rank 2
    makeTrace({ id: 'c1', ms: 3500, steps: [step('web_search', 10), step('web_fetch', 20)] }),
    makeTrace({ id: 'c2', ms: 4000, steps: [step('web_search', 10), step('web_fetch', 20)] }),

    // Group D: 3 runs, total 4_500 ms -> dropped by top-3 cap
    makeTrace({ id: 'd1', ms: 1500, steps: [step('cassia_insights', 10), step('write', 20)] }),
    makeTrace({ id: 'd2', ms: 1500, steps: [step('cassia_insights', 10), step('write', 20)] }),
    makeTrace({ id: 'd3', ms: 1500, steps: [step('cassia_insights', 10), step('write', 20)] }),

    // Group E: 2 runs, total 1_000 ms -> dropped by top-3 cap
    makeTrace({ id: 'e1', ms: 500, steps: [step('ls', 10)] }),
    makeTrace({ id: 'e2', ms: 500, steps: [step('ls', 10)] }),
  ]

  const result = patterns(traces)
  assert.equal(result.length, 3)
  assert.deepEqual(
    result.map((p) => ({ tools: p.tools, ms: p.ms, runs: p.runs })),
    [
      { tools: ['find', 'read'], ms: 10_000, runs: 2 },
      { tools: ['web_search', 'web_fetch'], ms: 7_500, runs: 2 },
      { tools: ['bash'], ms: 5_000, runs: 5 },
    ],
  )
  assert.equal(result[2].failed, 5)
  assert.equal(result[2].retries, 50)
  assert.equal(result[2].waitMs, 4000)
})

test('handles empty input and breaks identical ms ties deterministically', () => {
  assert.deepEqual(patterns([]), [])

  const traces: InsightTrace[] = [
    makeTrace({ id: 'x1', ms: 1000, steps: [step('cassia_insights', 10), step('read', 20)] }),
    makeTrace({ id: 'x2', ms: 1000, steps: [step('cassia_insights', 10), step('read', 20)] }),
    makeTrace({ id: 'y1', ms: 1000, steps: [step('bash', 10)] }),
    makeTrace({ id: 'y2', ms: 1000, steps: [step('bash', 10)] }),
  ]
  const r1 = patterns(traces)
  const r2 = patterns([...traces].reverse())
  assert.deepEqual(r1, r2)
  assert.deepEqual(
    r1.map((p) => p.tools),
    [['bash'], ['cassia_insights', 'read']],
  )
})
