// SPDX-License-Identifier: MPL-2.0
export const CHAT_SHUTDOWN_TERMINAL_DRAIN_TIMEOUT_MS = 2_000

export type ChatShutdownTerminalDrainResult = Readonly<{
  status: 'drained' | 'timed_out'
  pendingCount: number
}>

type ChatShutdownTerminalDrainInput = Readonly<{
  completions: readonly Promise<unknown>[]
  cancel(): void
  teardown(): void
  timeoutMs?: number
  onTimeout?(pendingCount: number): void
}>

export function runChatShutdownCleanup(label: string, cleanup: () => void): void {
  try { cleanup() } catch (error) { console.error(`[ChatHandler] Shutdown ${label} failed:`, error) }
}

async function waitForTerminalCompletions(
  completions: readonly Promise<unknown>[],
  timeoutMs: number,
): Promise<ChatShutdownTerminalDrainResult> {
  const pending = new Set(completions.map((_, index) => index))
  const tracked = completions.map((completion, index) => (
    Promise.resolve(completion)
      .catch(() => undefined)
      .finally(() => pending.delete(index))
  ))
  let timer: ReturnType<typeof setTimeout> | undefined
  const status = await Promise.race([
    Promise.all(tracked).then(() => 'drained' as const),
    new Promise<'timed_out'>((resolve) => {
      timer = setTimeout(() => resolve('timed_out'), timeoutMs)
    }),
  ])
  if (timer) clearTimeout(timer)
  return Object.freeze({ status, pendingCount: pending.size })
}

/**
 * Cancels active dispatches before Provider teardown, then gives their durable
 * terminal writers a bounded opportunity to settle. A timeout deliberately
 * leaves startup recovery as the final authority for any committed running turn.
 */
export async function drainChatTerminalsBeforeProviderTeardown(
  input: ChatShutdownTerminalDrainInput,
): Promise<ChatShutdownTerminalDrainResult> {
  const timeoutMs = input.timeoutMs ?? CHAT_SHUTDOWN_TERMINAL_DRAIN_TIMEOUT_MS
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError('chat_shutdown_terminal_drain_timeout_invalid')
  }

  let result: ChatShutdownTerminalDrainResult = Object.freeze({
    status: 'drained',
    pendingCount: 0,
  })
  let operationFailure: Readonly<{ error: unknown }> | undefined
  try {
    input.cancel()
    if (input.completions.length > 0) {
      result = await waitForTerminalCompletions(input.completions, timeoutMs)
      if (result.status === 'timed_out') input.onTimeout?.(result.pendingCount)
    }
  } catch (error) {
    operationFailure = { error }
  }

  let teardownFailure: Readonly<{ error: unknown }> | undefined
  try {
    input.teardown()
  } catch (error) {
    teardownFailure = { error }
  }
  if (operationFailure && teardownFailure) {
    throw new AggregateError(
      [operationFailure.error, teardownFailure.error],
      'chat_shutdown_terminal_drain_and_teardown_failed',
    )
  }
  if (operationFailure) throw operationFailure.error
  if (teardownFailure) throw teardownFailure.error
  return result
}
