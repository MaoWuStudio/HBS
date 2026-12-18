// SPDX-License-Identifier: MPL-2.0
import { isValidHostTimerDelayMs } from '../runtime/hostTimerDelay'
import type { ModelSpeedTier } from './modelSpeedTier'

/** Google and OpenAI recommend >= 600s-900s client wait windows for Flex queue latency. */
export const FLEX_STREAM_IDLE_TIMEOUT_MIN_MS = 900_000

export interface ProviderStreamIdleTimers {
  setTimeout(callback: () => void, timeoutMs: number): unknown
  clearTimeout(timer: unknown): void
}

interface StreamTimerRuntime extends ProviderStreamIdleTimers {
  queueMicrotask(callback: () => void): void
}

export class ProviderStreamIdleTimeoutError extends Error {
  constructor() {
    super('Provider stream produced no data before the idle timeout.')
    this.name = 'ProviderStreamIdleTimeoutError'
  }
}

export function resolveProviderStreamIdleTimeoutMs(
  config: Readonly<{ streamIdleTimeoutMs?: number }>,
  options?: Readonly<{ speedTier?: ModelSpeedTier }>,
) {
  const configured = config.streamIdleTimeoutMs
  if (!isValidHostTimerDelayMs(configured)) return undefined
  return options?.speedTier === 'flex'
    ? Math.max(configured, FLEX_STREAM_IDLE_TIMEOUT_MIN_MS)
    : configured
}

export async function* withProviderStreamIdleTimeout<T>(
  stream: AsyncIterable<T>,
  options: Readonly<{
    timeoutMs?: number
    onTimeout: () => void
    timers?: ProviderStreamIdleTimers
    signal?: {
      readonly aborted: boolean
      readonly reason: unknown
      addEventListener(type: 'abort', listener: () => void): void
      removeEventListener(type: 'abort', listener: () => void): void
    }
  }>,
): AsyncGenerator<T> {
  const iterator = stream[Symbol.asyncIterator]()
  // Use the current runtime timers without importing browser or Node ambient types.
  const timers = globalThis as typeof globalThis & StreamTimerRuntime
  const idleTimers = options.timers ?? timers
  const { timeoutMs, signal } = options
  let cancel: (() => void) | undefined
  const onAbort = () => cancel?.()
  signal?.addEventListener('abort', onAbort)
  try {
    while (true) {
      let timer: unknown
      let result: IteratorResult<T>
      try {
        if (signal?.aborted) throw signal.reason
        if (!signal && timeoutMs === undefined) result = await iterator.next()
        else {
          const interrupted = new Promise<never>((_resolve, reject) => {
            cancel = () => reject(signal?.reason)
            if (timeoutMs !== undefined) timer = idleTimers.setTimeout(() => {
              reject(new ProviderStreamIdleTimeoutError())
              timers.queueMicrotask(options.onTimeout)
            }, timeoutMs)
          })
          result = await Promise.race([interrupted, iterator.next()])
        }
      } finally {
        cancel = undefined
        if (timer !== undefined) idleTimers.clearTimeout(timer)
      }
      if (result.done) return
      yield result.value
    }
  } finally {
    signal?.removeEventListener('abort', onAbort)
    if (iterator.return) {
      void Promise.resolve(iterator.return()).catch(() => undefined)
    }
  }
}
