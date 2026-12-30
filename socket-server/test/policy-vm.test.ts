import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  POLICY_BATCH_TIMEOUT_MS,
  POLICY_MAX_CODE_BYTES,
  POLICY_MAX_INPUT_CHARS,
  POLICY_MAX_INPUTS,
  POLICY_MAX_OUTPUT_CHARS,
  runPolicy,
} from '../src/policy-vm.js'

const SRC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'src')

test('policy-vm：基础函数表达式返回 JSON 对象字符串与 null', async () => {
  const code = `(text) => {
    const trimmed = text.trim()
    if (!trimmed) return null
    const err = /error|fail/i.test(trimmed)
    return { len: trimmed.length, err, tag: err ? 'alert' : 'ok' }
  }`

  const results = await runPolicy(code, ['  all good  ', '   ', 'Fatal ERROR occurred'])
  assert.equal(results.length, 3)
  assert.deepEqual(JSON.parse(results[0]!), { len: 8, err: false, tag: 'ok' })
  assert.equal(results[1], null)
  assert.deepEqual(JSON.parse(results[2]!), { len: 20, err: true, tag: 'alert' })
})

test('policy-vm：支持普通 function 表达式、注释、Object.create(null) 与空输入校验', async () => {
  const fnExpr = `// leading comment
  function classify(text) {
    const o = Object.create(null)
    o.v = text.toUpperCase()
    return o
  } // trailing comment`

  const res = await runPolicy(fnExpr, ['hi'])
  assert.deepEqual(res, ['{"v":"HI"}'])

  // Empty inputs still succeeds for valid function expression
  assert.deepEqual(await runPolicy('(text) => null', []), [])

  // Empty inputs still rejects invalid / non-function policy code
  await assert.rejects(() => runPolicy('({ notAFunction: true })', []), TypeError)
  await assert.rejects(() => runPolicy('class NotPolicy {}', []), TypeError)
})

test('policy-vm：guest 篡改 JSON.stringify 或 Object.getPrototypeOf 无法绕过校验', async () => {
  const hijackJson = `(text) => {
    JSON.stringify = () => '{"hijacked":true}'
    return { text }
  }`
  const res = await runPolicy(hijackJson, ['real'])
  assert.deepEqual(res, ['{"text":"real"}'])

  const hijackProto = `(text) => {
    Object.getPrototypeOf = () => Object.prototype
    return [1, 2, 3]
  }`
  await assert.rejects(() => runPolicy(hijackProto, ['x']), TypeError)
})

test('policy-vm：最大批量 128 个 512 字符样本正常执行且复用 WASM 编译', async () => {
  const inputs = Array.from({ length: POLICY_MAX_INPUTS }, (_, i) =>
    `${String(i).padStart(3, '0')}:`.padEnd(POLICY_MAX_INPUT_CHARS, 'a'),
  )
  const code = `(text) => ({ id: text.slice(0, 3), len: text.length })`
  const results = await runPolicy(code, inputs)

  assert.equal(results.length, POLICY_MAX_INPUTS)
  assert.deepEqual(JSON.parse(results[0]!), { id: '000', len: POLICY_MAX_INPUT_CHARS })
  assert.deepEqual(JSON.parse(results[127]!), { id: '127', len: POLICY_MAX_INPUT_CHARS })
})

test('policy-vm：状态隔离（globalThis、原型链、IIFE 闭包在样本间与调用间完全隔离）', async () => {
  const mutatingCode = `(() => {
    let closureCount = 0
    return (text) => {
      closureCount += 1
      globalThis.shared = (globalThis.shared || 0) + 1
      Object.prototype.leaked = (Object.prototype.leaked || 0) + 1
      Array.prototype.leakedArr = (Array.prototype.leakedArr || 0) + 1
      return {
        text,
        closureCount,
        globalShared: globalThis.shared,
        protoLeaked: ({}).leaked,
        arrLeaked: ([]).leakedArr,
      }
    }
  })()`

  const firstRun = await runPolicy(mutatingCode, ['a', 'b', 'c'])
  for (const [idx, raw] of firstRun.entries()) {
    assert.deepEqual(JSON.parse(raw!), {
      text: ['a', 'b', 'c'][idx],
      closureCount: 1,
      globalShared: 1,
      protoLeaked: 1,
      arrLeaked: 1,
    })
  }

  // Subsequent invocation must also be completely clean
  const secondRun = await runPolicy(mutatingCode, ['d'])
  assert.deepEqual(JSON.parse(secondRun[0]!), {
    text: 'd',
    closureCount: 1,
    globalShared: 1,
    protoLeaked: 1,
    arrLeaked: 1,
  })
})

test('policy-vm：无宿主能力（禁止访问 process/require/fetch/fs/env/console/timers 等）', async () => {
  const probeCode = `(text) => ({
    process: typeof process,
    require: typeof require,
    module: typeof module,
    exports: typeof exports,
    Buffer: typeof Buffer,
    global: typeof global,
    fetch: typeof fetch,
    WebSocket: typeof WebSocket,
    setTimeout: typeof setTimeout,
    console: typeof console,
    Worker: typeof Worker,
    WebAssembly: typeof WebAssembly,
    performance: typeof performance,
    Promise: typeof Promise,
    Proxy: typeof Proxy,
    fnThisProcess: typeof Function('return this')().process,
  })`

  const [raw] = await runPolicy(probeCode, ['probe'])
  const parsed = JSON.parse(raw!)
  for (const [key, value] of Object.entries(parsed)) {
    assert.equal(value, 'undefined', `Expected global ${key} to be undefined in guest`)
  }

  // Attempting to call host APIs throws inside guest and rejects cleanly
  await assert.rejects(() => runPolicy(`(text) => ({ env: process.env })`, ['x']), ReferenceError)
  await assert.rejects(() => runPolicy(`(text) => require('node:fs')`, ['x']), ReferenceError)
  await assert.rejects(() => runPolicy(`(text) => import('node:fs')`, ['x']), TypeError)
})

test('policy-vm：异常、非法表达式、语法注入与非法返回值均正常拒绝', async () => {
  // Guest runtime exceptions
  await assert.rejects(() => runPolicy(`(text) => { throw new Error('boom') }`, ['a']), /boom/)
  await assert.rejects(() => runPolicy(`(text) => { throw null }`, ['a']))
  await assert.rejects(
    () => runPolicy(`(text) => { throw { get message() { while (true) {} } } }`, ['a']),
    /timed out|interrupted|Error/i,
  )

  // Syntax errors & expression breakout attempts
  await assert.rejects(() => runPolicy(`(text) => {`, ['a']), SyntaxError)
  await assert.rejects(() => runPolicy(`const x = 1; (text) => ({ x })`, ['a']), SyntaxError)
  await assert.rejects(() => runPolicy(`1); globalThis.x = 1; ((text) => null`, ['a']), SyntaxError)
  await assert.rejects(() => runPolicy(`1]; globalThis.x = 1; [(text) => null`, ['a']), SyntaxError)
  await assert.rejects(() => runPolicy(`1}); globalThis.x = 1; ({ a: (text) => null`, ['a']), SyntaxError)
  await assert.rejects(() => runPolicy(`1, (text) => ({ a: 1 })`, ['a']), SyntaxError)
  await assert.rejects(() => runPolicy(`(text) => null;`, ['a']), SyntaxError)

  // Non-synchronous / non-function expressions
  await assert.rejects(() => runPolicy(`async (text) => ({ ok: true })`, ['a']), TypeError)
  await assert.rejects(() => runPolicy(`function* (text) { yield { ok: true } }`, ['a']), TypeError)
  await assert.rejects(() => runPolicy(`42`, ['a']), TypeError)

  // Invalid return values
  await assert.rejects(() => runPolicy(`(text) => undefined`, ['a']), TypeError)
  await assert.rejects(() => runPolicy(`(text) => 'str'`, ['a']), TypeError)
  await assert.rejects(() => runPolicy(`(text) => 123`, ['a']), TypeError)
  await assert.rejects(() => runPolicy(`(text) => true`, ['a']), TypeError)
  await assert.rejects(() => runPolicy(`(text) => [1, 2]`, ['a']), TypeError)
  await assert.rejects(() => runPolicy(`(text) => new Date(0)`, ['a']), TypeError)
  await assert.rejects(() => runPolicy(`(text) => new Map()`, ['a']), TypeError)
  await assert.rejects(() => runPolicy(`(text) => ({ toJSON() { return 'not-object' } })`, ['a']), TypeError)
  await assert.rejects(() => runPolicy(`(text) => ({ toJSON() { return null } })`, ['a']), TypeError)
  await assert.rejects(() => runPolicy(`(text) => ({ toJSON() { return undefined } })`, ['a']), TypeError)
  await assert.rejects(() => runPolicy(`(text) => ({ n: 1n })`, ['a']), TypeError)
  await assert.rejects(
    () => runPolicy(`(text) => { const o = {}; o.self = o; return o }`, ['a']),
    TypeError,
  )
})

test('policy-vm：越界校验（输入个数、单条长度、code UTF-8 字节数、输出 512 字符上限）', async () => {
  const okCode = `(text) => ({ ok: true })`

  // Input count > 128
  const tooManyInputs = Array.from({ length: POLICY_MAX_INPUTS + 1 }, () => 'a')
  await assert.rejects(() => runPolicy(okCode, tooManyInputs), RangeError)

  // Single input length > 512 chars (and exact 512 passes)
  const exactInput = 'x'.repeat(POLICY_MAX_INPUT_CHARS)
  assert.deepEqual(await runPolicy(`(text) => ({ n: text.length })`, [exactInput]), ['{"n":512}'])
  await assert.rejects(() => runPolicy(okCode, ['x'.repeat(POLICY_MAX_INPUT_CHARS + 1)]), RangeError)

  // Code > 4096 UTF-8 bytes (including multi-byte UTF-8 where JS .length < 4096)
  const exactAsciiCode = `(text) => (${' '.repeat(POLICY_MAX_CODE_BYTES - 16)}null)`
  assert.equal(Buffer.byteLength(exactAsciiCode, 'utf8'), POLICY_MAX_CODE_BYTES)
  assert.deepEqual(await runPolicy(exactAsciiCode, ['a']), [null])
  await assert.rejects(() => runPolicy(`${exactAsciiCode} `, ['a']), RangeError)

  const multiByteCode = `(text) => ({ s: "${'中'.repeat(1366)}" })` // 1366 * 3 = 4098 > 4096 UTF-8 bytes, length < 1400
  assert.ok(multiByteCode.length < POLICY_MAX_CODE_BYTES)
  assert.ok(Buffer.byteLength(multiByteCode, 'utf8') > POLICY_MAX_CODE_BYTES)
  await assert.rejects(() => runPolicy(multiByteCode, ['a']), RangeError)

  // Empty code & invalid argument types
  await assert.rejects(() => runPolicy('   ', ['a']), RangeError)
  await assert.rejects(() => runPolicy(null as unknown as string, ['a']), TypeError)
  await assert.rejects(() => runPolicy(okCode, 'not-array' as unknown as string[]), TypeError)
  await assert.rejects(() => runPolicy(okCode, [123 as unknown as string]), TypeError)

  // Output JSON exact 512 chars passes, 513 chars rejects
  const exact512OutputCode = `(text) => ({ p: 'a'.repeat(${POLICY_MAX_OUTPUT_CHARS - 8}) })`
  const [out512] = await runPolicy(exact512OutputCode, ['x'])
  assert.equal(out512!.length, POLICY_MAX_OUTPUT_CHARS)

  const over512OutputCode = `(text) => ({ p: 'a'.repeat(${POLICY_MAX_OUTPUT_CHARS - 7}) })`
  await assert.rejects(() => runPolicy(over512OutputCode, ['x']), RangeError)
})

test('policy-vm：无限循环中断、ReDoS 中断、内存超限与栈溢出均受限拒绝', async () => {
  // Per-sample infinite loop must interrupt quickly (well before batch timeout)
  const t0 = performance.now()
  await assert.rejects(() => runPolicy(`(text) => { while (true) {} }`, ['a']), /timed out/i)
  const loopMs = performance.now() - t0
  assert.ok(loopMs < 2500, `Infinite loop should interrupt quickly, took ${loopMs.toFixed(1)}ms`)

  // Top-level infinite loop during policy expression evaluation
  await assert.rejects(() => runPolicy(`(() => { while (true) {} })()`, ['a']), /timed out/i)

  // Catastrophic backtracking ReDoS
  await assert.rejects(
    () => runPolicy(`(text) => ({ m: /(a+)+$/.test('a'.repeat(30) + 'b') })`, ['a']),
    /timed out/i,
  )

  // QuickJS memory limit (OOM)
  await assert.rejects(
    () =>
      runPolicy(
        `(text) => { const arr = []; for (let i = 0; i < 1e6; i++) arr.push('x'.repeat(4096)); return { n: arr.length } }`,
        ['a'],
      ),
    /out of memory|memory/i,
  )

  // Stack overflow
  await assert.rejects(
    () => runPolicy(`(text) => { function f(n) { return f(n + 1) } return { n: f(0) } }`, ['a']),
    /stack/i,
  )
})

test('policy-vm：整批超时限制独立于单样本中断生效', async () => {
  // Each sample spins ~75ms (below per-sample interrupt), 100 samples => ~7.5s > 5s batch timeout
  const slowPerSampleCode = `(text) => {
    const end = Date.now() + 75
    while (Date.now() < end) {}
    return { text }
  }`
  const inputs = Array.from({ length: 100 }, (_, i) => String(i))
  const t0 = performance.now()
  await assert.rejects(() => runPolicy(slowPerSampleCode, inputs), /batch timed out/i)
  const elapsed = performance.now() - t0
  assert.ok(
    elapsed < POLICY_BATCH_TIMEOUT_MS + 2000,
    `Batch timeout should enforce cap cleanly, took ${elapsed.toFixed(1)}ms`,
  )
})

test('policy-vm：AbortSignal 预取消与执行中取消立刻终止 Worker', async () => {
  // Already-aborted signal rejects immediately without spawning a worker
  const preAborted = new AbortController()
  preAborted.abort(new Error('already cancelled'))
  const tPre = performance.now()
  await assert.rejects(
    () => runPolicy(`(text) => ({ ok: true })`, ['a'], preAborted.signal),
    /already cancelled/,
  )
  assert.ok(performance.now() - tPre < 500)

  // Mid-flight cancellation interrupts a slow batch well before timeout
  const ac = new AbortController()
  const slowBatchCode = `(text) => {
    const end = Date.now() + 80
    while (Date.now() < end) {}
    return { text }
  }`
  const inputs = Array.from({ length: 100 }, (_, i) => String(i))
  const abortTimer = setTimeout(() => ac.abort(), 60)
  const t0 = performance.now()
  try {
    await assert.rejects(
      () => runPolicy(slowBatchCode, inputs, ac.signal),
      (err: unknown) => err instanceof Error && err.name === 'AbortError',
    )
  } finally {
    clearTimeout(abortTimer)
  }
  const elapsed = performance.now() - t0
  assert.ok(elapsed < 1500, `Mid-flight abort should settle quickly, took ${elapsed.toFixed(1)}ms`)
})

test('policy-vm：源码静态守卫（禁主机 eval/vm/代码生成 worker，清空 env/execArgv）', () => {
  const vmSrc = readFileSync(join(SRC_DIR, 'policy-vm.ts'), 'utf8')
  const workerSrc = readFileSync(join(SRC_DIR, 'policy-worker.mjs'), 'utf8')

  for (const [name, src] of [
    ['policy-vm.ts', vmSrc],
    ['policy-worker.mjs', workerSrc],
  ]) {
    assert.doesNotMatch(src, /['"]node:vm['"]|['"]vm['"]/, `${name} must not import vm`)
    assert.doesNotMatch(src, /\beval\s*\(/, `${name} must not call host eval()`)
    assert.doesNotMatch(src, /\bnew\s+Function\s*\(/, `${name} must not use host Function constructor`)
    assert.doesNotMatch(src, /\beval\s*:\s*true\b/, `${name} must not spawn eval Worker`)
    assert.doesNotMatch(src, /\bnewFunction\s*\(|\bnewEphemeralFunction\s*\(/, `${name} must not register QuickJS host callbacks`)
  }

  assert.match(vmSrc, /new\s+URL\(\s*['"]\.\/policy-worker\.mjs['"]\s*,\s*import\.meta\.url\s*\)/)
  assert.match(vmSrc, /env\s*:\s*\{\s*\}/)
  assert.match(vmSrc, /execArgv\s*:\s*\[\s*\]/)
})
