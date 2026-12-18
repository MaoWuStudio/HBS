// SPDX-License-Identifier: MPL-2.0
import { MAX_HOST_TIMER_DELAY_MS } from '../runtime/hostTimerDelay'

/** Process-neutral limits shared by command admission and Host execution. */
export const RUNTIME_COMMAND_DEFAULT_TIMEOUT_MS = 120_000 as const
/**
 * Host timer ceiling, not a Provider/OpenCode wire restriction. This matches
 * the largest delay Node can schedule without overflow or early execution.
 */
export const RUNTIME_COMMAND_MAX_TIMEOUT_MS = MAX_HOST_TIMER_DELAY_MS
export const RUNTIME_COMMAND_DEFAULT_FOREGROUND_TIMEOUT_MS = 15_000 as const
export const RUNTIME_COMMAND_DEFAULT_STALL_WATCHDOG_MS = 45_000 as const
export const RUNTIME_COMMAND_DEFAULT_MAX_OUTPUT_PREVIEW_BYTES = 128 * 1024
export const RUNTIME_COMMAND_MAX_OUTPUT_PREVIEW_BYTES = 1024 * 1024
/** Legacy native launch/output-accounting field; it never authorizes output-driven termination. */
export const RUNTIME_COMMAND_HARD_PRODUCED_OUTPUT_BYTES = 64 * 1024 * 1024

export interface RuntimeCommandEffectiveLimits {
  timeoutMs: number
  foregroundTimeoutMs: number
  stallWatchdogMs: number
  maxOutputPreviewBytes: number
}

export function resolveRuntimeCommandEffectiveLimits(input: {
  timeoutValues?: readonly unknown[]
  foregroundTimeoutValues?: readonly unknown[]
  stallWatchdogValues?: readonly unknown[]
  maxOutputPreviewValues?: readonly unknown[]
}): Readonly<RuntimeCommandEffectiveLimits> {
  const timeoutMs = clampPositiveInteger(
    firstFiniteNumber(input.timeoutValues),
    RUNTIME_COMMAND_DEFAULT_TIMEOUT_MS,
    RUNTIME_COMMAND_MAX_TIMEOUT_MS,
  )
  const foregroundTimeoutMs = clampPositiveInteger(
    firstFiniteNumber(input.foregroundTimeoutValues),
    RUNTIME_COMMAND_DEFAULT_FOREGROUND_TIMEOUT_MS,
    timeoutMs,
  )
  const defaultStallWatchdogMs = timeoutMs <= RUNTIME_COMMAND_DEFAULT_STALL_WATCHDOG_MS
    ? Math.min(timeoutMs, Math.max(5_000, Math.floor(timeoutMs / 2)))
    : RUNTIME_COMMAND_DEFAULT_STALL_WATCHDOG_MS
  const stallWatchdogMs = clampPositiveInteger(
    firstFiniteNumber(input.stallWatchdogValues),
    defaultStallWatchdogMs,
    timeoutMs,
  )
  const maxOutputPreviewBytes = clampPositiveInteger(
    firstFiniteNumber(input.maxOutputPreviewValues),
    RUNTIME_COMMAND_DEFAULT_MAX_OUTPUT_PREVIEW_BYTES,
    RUNTIME_COMMAND_MAX_OUTPUT_PREVIEW_BYTES,
  )
  return Object.freeze({
    timeoutMs,
    foregroundTimeoutMs,
    stallWatchdogMs,
    maxOutputPreviewBytes,
  })
}

function firstFiniteNumber(values: readonly unknown[] | undefined): number | undefined {
  for (const value of values ?? []) {
    const numericValue = typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim()
        ? Number(value.trim())
        : Number.NaN
    if (Number.isFinite(numericValue)) return numericValue
  }
  return undefined
}

function clampPositiveInteger(value: number | undefined, fallback: number, maximum: number): number {
  const candidate = Number.isFinite(value) ? value! : fallback
  return Math.max(1, Math.min(maximum, Math.trunc(candidate)))
}
