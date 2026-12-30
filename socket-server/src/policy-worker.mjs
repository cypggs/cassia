import { readFile } from 'node:fs/promises'
import { parentPort, workerData } from 'node:worker_threads'
import { EvalFlags, Intrinsics, QuickJS } from 'quickjs-wasi'

const MAX_CODE_BYTES = 4096
const MAX_INPUTS = 128
const MAX_INPUT_CHARS = 512
const MAX_OUTPUT_CHARS = 512
const SAMPLE_TIMEOUT_MS = 150
const BATCH_TIMEOUT_MS = 4_900
const VM_MEMORY_LIMIT_BYTES = 4 * 1024 * 1024
const VM_MAX_STACK_SIZE_BYTES = 256 * 1024
const MAX_ERROR_MESSAGE_CHARS = 256

const ERRNO_SUCCESS = 0
const ERRNO_BADF = 8
const ERRNO_NOSYS = 52
const CLOCK_REALTIME = 0
const CLOCK_MONOTONIC = 1

// Pure ECMAScript intrinsics only; omit host-adjacent/timing/async/proxy surfaces.
const SANDBOX_INTRINSICS =
  Intrinsics.EVAL |
  Intrinsics.REGEXP |
  Intrinsics.JSON |
  Intrinsics.MAP_SET |
  Intrinsics.DATE |
  Intrinsics.TYPED_ARRAYS

// Captured before untrusted policy code executes so guest mutations cannot hijack validation or serialization.
const GUEST_CALL_HARNESS_SOURCE = `(function () {
  "use strict";
  const getPrototypeOf = Object.getPrototypeOf;
  const functionProto = Function.prototype;
  const functionToString = Function.prototype.toString;
  const classPrefixRe = /^class(?:\\s|\\{)/;

  return function __callPolicy(fn, text, invoke) {
    if (typeof fn !== "function" || getPrototypeOf(fn) !== functionProto) {
      throw new TypeError("Policy must evaluate to a synchronous JS function expression");
    }
    if (classPrefixRe.test(functionToString.call(fn))) {
      throw new TypeError("Policy must be a function expression, not a class");
    }
    if (!invoke) {
      return null;
    }
    return fn(text);
  };
})()`

const GUEST_STRINGIFY_HARNESS_SOURCE = `(function () {
  "use strict";
  const stringify = JSON.stringify;
  const getPrototypeOf = Object.getPrototypeOf;
  const objectProto = Object.prototype;

  return function __stringifyPolicyResult(out) {
    const proto = getPrototypeOf(out);
    if (proto !== objectProto && proto !== null) {
      throw new TypeError("Policy must return a plain object or null");
    }
    const json = stringify(out);
    if (
      typeof json !== "string" ||
      json.length < 2 ||
      json[0] !== "{" ||
      json[json.length - 1] !== "}"
    ) {
      throw new TypeError("Policy output must serialize to a JSON object");
    }
    if (json.length > ${MAX_OUTPUT_CHARS}) {
      throw new RangeError("Policy output exceeds ${MAX_OUTPUT_CHARS} characters");
    }
    return json;
  };
})()`

const textEncoder = new TextEncoder()

/** @type {Promise<WebAssembly.Module> | null} */
let wasmModulePromise = null

function getWasmModule() {
  if (!wasmModulePromise) {
    wasmModulePromise = (async () => {
      const wasmUrl = new URL(import.meta.resolve('quickjs-wasi/quickjs.wasm'))
      const wasmBytes = await readFile(wasmUrl)
      return await WebAssembly.compile(wasmBytes)
    })().catch((err) => {
      wasmModulePromise = null
      throw err
    })
  }
  return wasmModulePromise
}

function createLockedWasi(memory) {
  return {
    clock_time_get(clockId, _precision, resultPtr) {
      if (clockId === CLOCK_REALTIME || clockId === CLOCK_MONOTONIC) {
        const view = new DataView(memory.buffer)
        view.setBigUint64(resultPtr, BigInt(Date.now()) * 1_000_000n, true)
        return ERRNO_SUCCESS
      }
      return ERRNO_NOSYS
    },
    fd_write() {
      return ERRNO_BADF
    },
    fd_close() {
      return ERRNO_NOSYS
    },
    fd_fdstat_get() {
      return ERRNO_BADF
    },
    fd_seek() {
      return ERRNO_NOSYS
    },
    random_get(bufPtr, bufLen) {
      new Uint8Array(memory.buffer, bufPtr, bufLen).fill(0)
      return ERRNO_SUCCESS
    },
  }
}

function truncateMessage(value) {
  const str = typeof value === 'string' ? value : String(value ?? '')
  return str.length > MAX_ERROR_MESSAGE_CHARS
    ? `${str.slice(0, MAX_ERROR_MESSAGE_CHARS)}...`
    : str
}

function serializeError(err) {
  if (err && typeof err === 'object') {
    const name = typeof err.name === 'string' && err.name.length > 0 ? truncateMessage(err.name) : 'Error'
    const message =
      typeof err.message === 'string' && err.message.length > 0
        ? truncateMessage(err.message)
        : 'Policy execution failed'
    return { ok: false, name, message }
  }
  return { ok: false, name: 'Error', message: truncateMessage(err || 'Policy execution failed') }
}

function createPolicyError(name, message) {
  const err = new Error(message)
  err.name = name
  return err
}

function validatePayload(payload) {
  if (!payload || typeof payload !== 'object') {
    throw createPolicyError('TypeError', 'Invalid worker payload')
  }
  const { code, inputs } = payload
  if (typeof code !== 'string') {
    throw createPolicyError('TypeError', 'Policy code must be a string')
  }
  if (code.trim().length === 0) {
    throw createPolicyError('RangeError', 'Policy code must not be empty')
  }
  if (textEncoder.encode(code).byteLength > MAX_CODE_BYTES) {
    throw createPolicyError('RangeError', `Policy code exceeds ${MAX_CODE_BYTES} UTF-8 bytes`)
  }
  if (!Array.isArray(inputs)) {
    throw createPolicyError('TypeError', 'Policy inputs must be an array')
  }
  if (inputs.length > MAX_INPUTS) {
    throw createPolicyError('RangeError', `Policy inputs exceed maximum count of ${MAX_INPUTS}`)
  }
  for (let i = 0; i < inputs.length; i++) {
    const item = inputs[i]
    if (typeof item !== 'string') {
      throw createPolicyError('TypeError', `Policy input at index ${i} must be a string`)
    }
    if (item.length > MAX_INPUT_CHARS) {
      throw createPolicyError('RangeError', `Policy input at index ${i} exceeds ${MAX_INPUT_CHARS} characters`)
    }
  }
  return { code, inputs }
}

/**
 * Compile-only syntax check in a fresh QuickJS VM.
 * Requiring all three expression wrappers to compile prevents unmatched ), ], }
 * breakout and rejects multi-statement scripts or comma-chained function expressions.
 */
async function validateSingleExpressionSyntax(wasmModule, code, batchDeadline) {
  if (performance.now() >= batchDeadline) {
    throw createPolicyError('Error', 'Policy batch timed out')
  }
  let sampleTimedOut = false
  let batchTimedOut = false
  const sampleDeadline = Math.min(batchDeadline, performance.now() + SAMPLE_TIMEOUT_MS)

  const vm = await QuickJS.create({
    wasm: wasmModule,
    wasi: createLockedWasi,
    timezoneOffset: 0,
    intrinsics: SANDBOX_INTRINSICS,
    memoryLimit: VM_MEMORY_LIMIT_BYTES,
    maxStackSize: VM_MAX_STACK_SIZE_BYTES,
    interruptHandler: () => {
      const now = performance.now()
      if (now >= batchDeadline) {
        batchTimedOut = true
        return true
      }
      if (now >= sampleDeadline) {
        sampleTimedOut = true
        return true
      }
      return false
    },
  })

  try {
    vm.compile(`(\n${code}\n)`, '<policy-syntax>', EvalFlags.STRICT)
    vm.compile(`[\n${code}\n]`, '<policy-syntax>', EvalFlags.STRICT)
    vm.compile(`({ __policy__: \n${code}\n })`, '<policy-syntax>', EvalFlags.STRICT)
  } catch (err) {
    if (err && typeof err.dispose === 'function') {
      err.dispose()
    }
    if (batchTimedOut) {
      throw createPolicyError('Error', 'Policy batch timed out')
    }
    if (sampleTimedOut) {
      throw createPolicyError('Error', 'Policy compilation timed out')
    }
    throw createPolicyError(
      'SyntaxError',
      `Policy code must be a single valid JS function expression: ${truncateMessage(err?.message ?? err)}`,
    )
  } finally {
    vm.dispose()
  }
}

async function runSingleSample(wasmModule, code, input, invoke, sampleIndex, batchDeadline) {
  if (performance.now() >= batchDeadline) {
    throw createPolicyError('Error', 'Policy batch timed out')
  }

  let sampleTimedOut = false
  let batchTimedOut = false
  const sampleDeadline = Math.min(batchDeadline, performance.now() + SAMPLE_TIMEOUT_MS)

  const vm = await QuickJS.create({
    wasm: wasmModule,
    wasi: createLockedWasi,
    timezoneOffset: 0,
    intrinsics: SANDBOX_INTRINSICS,
    memoryLimit: VM_MEMORY_LIMIT_BYTES,
    maxStackSize: VM_MAX_STACK_SIZE_BYTES,
    interruptHandler: () => {
      const now = performance.now()
      if (now >= batchDeadline) {
        batchTimedOut = true
        return true
      }
      if (now >= sampleDeadline) {
        sampleTimedOut = true
        return true
      }
      return false
    },
  })

  let callHarnessHandle = null
  let stringifyHarnessHandle = null
  let fnHandle = null
  let inputHandle = null
  let rawOutHandle = null
  let resultHandle = null

  try {
    callHarnessHandle = vm.evalCode(GUEST_CALL_HARNESS_SOURCE, '<harness-call>', EvalFlags.STRICT)
    stringifyHarnessHandle = vm.evalCode(GUEST_STRINGIFY_HARNESS_SOURCE, '<harness-stringify>', EvalFlags.STRICT)
    fnHandle = vm.evalCode(`(\n${code}\n)`, '<policy>', EvalFlags.STRICT)
    inputHandle = invoke ? vm.newString(input) : vm.undefined
    const invokeHandle = invoke ? vm.true : vm.false

    rawOutHandle = vm.callFunction(callHarnessHandle, vm.undefined, fnHandle, inputHandle, invokeHandle)

    if (rawOutHandle.isNull) {
      return null
    }
    // Engine-level trap-free brand check rejects Promises (including dynamic import()),
    // Proxies, Arrays, Dates, RegExps, Maps, Sets, TypedArrays, boxed primitives, etc.
    if (
      !rawOutHandle.isObject ||
      rawOutHandle.isArray ||
      rawOutHandle.isFunction ||
      rawOutHandle.isPromise ||
      rawOutHandle.isProxy ||
      rawOutHandle.className !== 'Object'
    ) {
      throw createPolicyError('TypeError', 'Policy must return a plain object or null')
    }

    resultHandle = vm.callFunction(stringifyHarnessHandle, vm.undefined, rawOutHandle)
    if (resultHandle.isString) {
      const json = resultHandle.toString()
      if (
        json.length < 2 ||
        json.length > MAX_OUTPUT_CHARS ||
        json[0] !== '{' ||
        json[json.length - 1] !== '}'
      ) {
        throw createPolicyError('RangeError', `Policy output at index ${sampleIndex} is invalid or exceeds ${MAX_OUTPUT_CHARS} characters`)
      }
      return json
    }
    throw createPolicyError('TypeError', `Policy output at index ${sampleIndex} must be a JSON string or null`)
  } catch (err) {
    if (err && typeof err.dispose === 'function') {
      err.dispose()
    }
    if (batchTimedOut) {
      throw createPolicyError('Error', 'Policy batch timed out')
    }
    if (sampleTimedOut) {
      throw createPolicyError('Error', `Policy execution timed out at input index ${sampleIndex}`)
    }
    if (err instanceof Error && err.name && err.name !== 'JSException') {
      throw createPolicyError(err.name, truncateMessage(err.message))
    }
    const name = typeof err?.name === 'string' && err.name.length > 0 ? err.name : 'Error'
    const rawMsg = typeof err?.message === 'string' && err.message.length > 0 ? err.message : 'Policy threw an exception'
    throw createPolicyError(name, truncateMessage(rawMsg))
  } finally {
    resultHandle?.dispose()
    rawOutHandle?.dispose()
    inputHandle?.dispose()
    fnHandle?.dispose()
    stringifyHarnessHandle?.dispose()
    callHarnessHandle?.dispose()
    vm.dispose()
  }
}

async function runBatch(payload) {
  const batchDeadline = performance.now() + BATCH_TIMEOUT_MS
  const { code, inputs } = validatePayload(payload)
  const wasmModule = await getWasmModule()

  await validateSingleExpressionSyntax(wasmModule, code, batchDeadline)

  if (inputs.length === 0) {
    // Still instantiate a fresh QuickJS VM to confirm the expression evaluates to a valid synchronous function.
    await runSingleSample(wasmModule, code, '', false, 0, batchDeadline)
    return []
  }

  const results = new Array(inputs.length)
  for (let i = 0; i < inputs.length; i++) {
    results[i] = await runSingleSample(wasmModule, code, inputs[i], true, i, batchDeadline)
  }
  return results
}

if (parentPort) {
  runBatch(workerData)
    .then((results) => {
      parentPort.postMessage({ ok: true, results })
    })
    .catch((err) => {
      parentPort.postMessage(serializeError(err))
    })
}
