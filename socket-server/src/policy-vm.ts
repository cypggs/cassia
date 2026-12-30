import { Worker } from 'node:worker_threads'

export const POLICY_MAX_CODE_BYTES = 4096
export const POLICY_MAX_INPUTS = 128
export const POLICY_MAX_INPUT_CHARS = 512
export const POLICY_MAX_OUTPUT_CHARS = 512
export const POLICY_BATCH_TIMEOUT_MS = 5_000

const WORKER_RESOURCE_LIMITS = {
  maxOldGenerationSizeMb: 64,
  maxYoungGenerationSizeMb: 16,
  codeRangeSizeMb: 16,
  stackSizeMb: 4,
} as const

type WorkerSuccessMessage = {
  ok: true
  results: (string | null)[]
}

type WorkerErrorMessage = {
  ok: false
  name?: string
  message?: string
}

type WorkerMessage = WorkerSuccessMessage | WorkerErrorMessage

function createAbortError(reason: unknown): Error {
  if (reason instanceof Error) {
    return reason
  }
  const err = new Error(typeof reason === 'string' && reason.length > 0 ? reason : 'Policy execution aborted')
  err.name = 'AbortError'
  return err
}

function reconstructWorkerError(name: string | undefined, message: string | undefined): Error {
  const text = typeof message === 'string' && message.length > 0 ? message : 'Policy execution failed'
  switch (name) {
    case 'TypeError':
      return new TypeError(text)
    case 'RangeError':
      return new RangeError(text)
    case 'SyntaxError':
      return new SyntaxError(text)
    case 'ReferenceError':
      return new ReferenceError(text)
    default: {
      const err = new Error(text)
      if (typeof name === 'string' && name.length > 0) {
        err.name = name
      }
      return err
    }
  }
}

function validateAndCloneInputs(code: string, inputs: string[]): string[] {
  if (typeof code !== 'string') {
    throw new TypeError('Policy code must be a string')
  }
  if (code.trim().length === 0) {
    throw new RangeError('Policy code must not be empty')
  }
  const codeBytes = Buffer.byteLength(code, 'utf8')
  if (codeBytes > POLICY_MAX_CODE_BYTES) {
    throw new RangeError(`Policy code exceeds ${POLICY_MAX_CODE_BYTES} UTF-8 bytes (got ${codeBytes})`)
  }
  if (!Array.isArray(inputs)) {
    throw new TypeError('Policy inputs must be an array')
  }
  if (inputs.length > POLICY_MAX_INPUTS) {
    throw new RangeError(`Policy inputs exceed maximum count of ${POLICY_MAX_INPUTS} (got ${inputs.length})`)
  }

  const cloned = new Array<string>(inputs.length)
  for (let i = 0; i < inputs.length; i++) {
    const item = inputs[i]
    if (typeof item !== 'string') {
      throw new TypeError(`Policy input at index ${i} must be a string`)
    }
    if (item.length > POLICY_MAX_INPUT_CHARS) {
      throw new RangeError(
        `Policy input at index ${i} exceeds ${POLICY_MAX_INPUT_CHARS} characters (got ${item.length})`,
      )
    }
    cloned[i] = item
  }
  return cloned
}

function validateResults(raw: unknown, expectedLength: number): (string | null)[] | null {
  if (!Array.isArray(raw) || raw.length !== expectedLength) {
    return null
  }
  const out = new Array<string | null>(expectedLength)
  for (let i = 0; i < expectedLength; i++) {
    const item = raw[i]
    if (item === null) {
      out[i] = null
      continue
    }
    if (
      typeof item !== 'string' ||
      item.length < 2 ||
      item.length > POLICY_MAX_OUTPUT_CHARS ||
      item[0] !== '{' ||
      item[item.length - 1] !== '}'
    ) {
      return null
    }
    out[i] = item
  }
  return out
}

export async function runPolicy(
  code: string,
  inputs: string[],
  signal?: AbortSignal,
): Promise<(string | null)[]> {
  if (signal?.aborted) {
    throw createAbortError(signal.reason)
  }

  const cleanInputs = validateAndCloneInputs(code, inputs)

  if (signal?.aborted) {
    throw createAbortError(signal.reason)
  }

  return await new Promise<(string | null)[]>((resolve, reject) => {
    const worker = new Worker(new URL('./policy-worker.mjs', import.meta.url), {
      env: {},
      execArgv: [],
      workerData: {
        code,
        inputs: cleanInputs,
      },
      resourceLimits: WORKER_RESOURCE_LIMITS,
    })

    let settled = false

    const onAbort = () => {
      finish({ ok: false, error: createAbortError(signal?.reason) })
    }

    const timer = setTimeout(() => {
      finish({
        ok: false,
        error: new Error(`Policy batch timed out after ${POLICY_BATCH_TIMEOUT_MS}ms`),
      })
    }, POLICY_BATCH_TIMEOUT_MS)

    const finish = (
      outcome: { ok: true; results: (string | null)[] } | { ok: false; error: Error },
    ) => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      if (signal) {
        signal.removeEventListener('abort', onAbort)
      }
      worker.removeAllListeners()
      // Ignore any error emitted during forced worker teardown.
      worker.on('error', () => {})

      const deliver = () => {
        if (outcome.ok) {
          resolve(outcome.results)
        } else {
          reject(outcome.error)
        }
      }

      void worker.terminate().then(deliver, deliver)
    }

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) {
        onAbort()
        return
      }
    }

    worker.once('message', (msg: WorkerMessage) => {
      if (msg && msg.ok === true) {
        const validated = validateResults(msg.results, cleanInputs.length)
        if (validated) {
          finish({ ok: true, results: validated })
          return
        }
        finish({ ok: false, error: new Error('Policy worker returned malformed results') })
        return
      }
      if (msg && msg.ok === false) {
        finish({ ok: false, error: reconstructWorkerError(msg.name, msg.message) })
        return
      }
      finish({ ok: false, error: new Error('Policy worker returned an invalid response') })
    })

    worker.once('error', (err) => {
      finish({ ok: false, error: err instanceof Error ? err : new Error(String(err)) })
    })

    worker.once('exit', (exitCode) => {
      if (!settled) {
        finish({
          ok: false,
          error: new Error(`Policy worker exited unexpectedly with code ${exitCode}`),
        })
      }
    })
  })
}
