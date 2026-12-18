// SPDX-License-Identifier: MPL-2.0
import type { HarnessRuntimeServices } from './types.js'

export class HarnessAbortError extends Error {
  constructor(message = 'Harness operation was cancelled.') {
    super(message)
    this.name = 'HarnessAbortError'
  }
}

export class HarnessTimeoutError extends Error {
  constructor(readonly timeoutMs: number, readonly operation: string) {
    super(`${operation} timed out after ${timeoutMs}ms.`)
    this.name = 'HarnessTimeoutError'
  }
}

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new HarnessAbortError()
}

async function defaultSleep(milliseconds: number, signal: AbortSignal): Promise<void> {
  throwIfAborted(signal)
  // Node/browser timers overflow above a signed 32-bit delay. Preserve long
  // upstream advice without truncating it into an immediate retry.
  let remaining = milliseconds
  do {
    const delay = Math.min(remaining, 2_147_483_647)
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      }, delay)
      const onAbort = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        reject(new HarnessAbortError())
      }
      signal.addEventListener('abort', onAbort, { once: true })
    })
    remaining -= delay
    throwIfAborted(signal)
  } while (remaining > 0)
}

let nextDefaultId = 0

export const DEFAULT_HARNESS_RUNTIME_SERVICES: Readonly<HarnessRuntimeServices> = Object.freeze({
  now: () => Date.now(),
  createId: (kind: 'runtime' | 'message' | 'turn' | 'compaction') => {
    nextDefaultId += 1
    return `${kind}-${Date.now().toString(36)}-${nextDefaultId.toString(36)}-${Math.random()
      .toString(36)
      .slice(2, 10)}`
  },
  sleep: defaultSleep,
})

export function createLinkedAbortController(
  signals: readonly (AbortSignal | undefined)[],
): Readonly<{
  controller: AbortController
  dispose: () => void
}> {
  const controller = new AbortController()
  const activeSignals = signals.filter((signal): signal is AbortSignal => Boolean(signal))
  const abort = (event: Event) => controller.abort((event.target as AbortSignal).reason)
  for (const signal of activeSignals) {
    if (signal.aborted) {
      controller.abort(signal.reason)
      break
    }
    signal.addEventListener('abort', abort, { once: true })
  }
  return Object.freeze({
    controller,
    dispose: () => {
      for (const signal of activeSignals) signal.removeEventListener('abort', abort)
    },
  })
}

export async function runWithTimeout<T>(
  operation: string,
  timeoutMs: number | null,
  parentSignal: AbortSignal,
  run: (signal: AbortSignal, waitForUser: <R>(wait: () => Promise<R>) => Promise<R>) => Promise<T>,
): Promise<T> {
  throwIfAborted(parentSignal)
  const timeoutController = new AbortController()
  const linked = createLinkedAbortController([parentSignal, timeoutController.signal])
  let timer: ReturnType<typeof setTimeout> | undefined
  let removeAbortListener = () => {}
  let timeoutError: HarnessTimeoutError | undefined
  let remaining = timeoutMs ?? 0, armedAt = Date.now(), paused = 0, finished = false
  let rejectTimeout: (error: HarnessTimeoutError) => void = () => {}
  const timeout = new Promise<never>((_resolve, reject) => { rejectTimeout = reject })
  const expire = () => {
    if (timeoutMs === null) return
    timeoutError = new HarnessTimeoutError(timeoutMs, operation)
    rejectTimeout(timeoutError)
    timeoutController.abort()
  }
  const arm = () => {
    if (timeoutMs === null) return
    armedAt = Date.now(); timer = setTimeout(expire, Math.max(0, remaining))
  }
  const waitForUser = async <R>(wait: () => Promise<R>): Promise<R> => {
    throwIfAborted(linked.controller.signal)
    if (paused++ === 0 && timeoutMs !== null) {
      remaining -= Date.now() - armedAt
      if (timer !== undefined) clearTimeout(timer)
      if (remaining <= 0) { expire(); throw timeoutError }
    }
    try { return await wait() }
    finally { if (--paused === 0 && !finished && !linked.controller.signal.aborted) arm() }
  }
  arm()
  const cancelled = new Promise<never>((_resolve, reject) => {
    const onAbort = () => reject(new HarnessAbortError())
    if (parentSignal.aborted) {
      reject(new HarnessAbortError())
      return
    }
    parentSignal.addEventListener('abort', onAbort, { once: true })
    removeAbortListener = () => parentSignal.removeEventListener('abort', onAbort)
  })
  try {
    try {
      return await Promise.race([
        Promise.resolve().then(() => run(linked.controller.signal, waitForUser)),
        timeout,
        cancelled,
      ])
    } catch (error) {
      if (timeoutError) throw timeoutError
      if (parentSignal.aborted) throw new HarnessAbortError()
      throw error
    }
  } finally {
    finished = true
    if (timer !== undefined) clearTimeout(timer)
    removeAbortListener()
    linked.dispose()
  }
}
