// SPDX-License-Identifier: MPL-2.0
import { RUNTIME_COMMAND_MAX_TIMEOUT_MS } from './runtimeCommandLimits'

export const SHELL_COMMAND_LIFECYCLE_SCHEMA_VERSION = 1 as const

/**
 * Canonical, serializable semantics bound to one ShellCommand dispatch.
 *
 * This describes lifecycle only. It cannot select or expand filesystem,
 * network, process, or sandbox authority.
 */
export interface ShellCommandLifecycleBinding {
  readonly schemaVersion: typeof SHELL_COMMAND_LIFECYCLE_SCHEMA_VERSION
  readonly description: string | null
  readonly runInBackground: boolean
  readonly backgroundEnabled: boolean
  /** Model-requested foreground lifetime after applying the Host timer ceiling. */
  readonly foregroundTimeoutMs: number
  /** Host automatic foreground-to-background transition, or null when inactive. */
  readonly autoBackgroundAfterMs: number | null
  /** Renewable duration granted to a background owner. */
  readonly backgroundLeaseMs: number
  /** Immutable Host safety ceiling for the real process lifetime. */
  readonly hardSafetyTimeoutMs: number
}

/**
 * Native foreground ownership ends at the earliest configured foreground or
 * automatic-handoff boundary, without ever exceeding the immutable safety
 * ceiling. Presentation code may still distinguish the model and automatic
 * deadlines from the same target-start timestamp.
 */
export function resolveShellCommandEffectiveForegroundTimeoutMs(
  binding: Readonly<ShellCommandLifecycleBinding>,
): number {
  return Math.min(
    binding.foregroundTimeoutMs,
    binding.autoBackgroundAfterMs ?? binding.foregroundTimeoutMs,
    binding.hardSafetyTimeoutMs,
  )
}

const LIFECYCLE_KEYS = Object.freeze([
  'schemaVersion',
  'description',
  'runInBackground',
  'backgroundEnabled',
  'foregroundTimeoutMs',
  'autoBackgroundAfterMs',
  'backgroundLeaseMs',
  'hardSafetyTimeoutMs',
] as const satisfies readonly (keyof ShellCommandLifecycleBinding)[])
const LIFECYCLE_KEY_SET = new Set<PropertyKey>(LIFECYCLE_KEYS)

/** Exact canonicalizer used at every dispatch trust boundary. */
export function normalizeShellCommandLifecycleBinding(
  value: unknown,
): Readonly<ShellCommandLifecycleBinding> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  let ownKeys: PropertyKey[]
  try {
    ownKeys = Reflect.ownKeys(value)
  } catch {
    return null
  }
  if (
    ownKeys.length !== LIFECYCLE_KEYS.length
    || ownKeys.some((key) => !LIFECYCLE_KEY_SET.has(key))
  ) return null

  const source = value as Record<keyof ShellCommandLifecycleBinding, unknown>
  const canonical = {} as Record<keyof ShellCommandLifecycleBinding, unknown>
  for (const key of LIFECYCLE_KEYS) {
    let descriptor: PropertyDescriptor | undefined
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, key)
    } catch {
      return null
    }
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return null
    canonical[key] = source[key]
  }

  if (
    canonical.schemaVersion !== SHELL_COMMAND_LIFECYCLE_SCHEMA_VERSION
    || (canonical.description !== null && !isShellCommandDescription(canonical.description))
    || typeof canonical.runInBackground !== 'boolean'
    || typeof canonical.backgroundEnabled !== 'boolean'
    || !positiveTimer(canonical.foregroundTimeoutMs)
    || (
      canonical.autoBackgroundAfterMs !== null
      && !positiveTimer(canonical.autoBackgroundAfterMs)
    )
    || !positiveTimer(canonical.backgroundLeaseMs)
    || !positiveTimer(canonical.hardSafetyTimeoutMs)
    || Number(canonical.backgroundLeaseMs) > Number(canonical.hardSafetyTimeoutMs)
    || Number(canonical.foregroundTimeoutMs) > Number(canonical.hardSafetyTimeoutMs)
    || (!canonical.backgroundEnabled && canonical.autoBackgroundAfterMs !== null)
    || (canonical.runInBackground && canonical.autoBackgroundAfterMs !== null)
  ) return null

  return Object.freeze({
    schemaVersion: SHELL_COMMAND_LIFECYCLE_SCHEMA_VERSION,
    description: canonical.description as string | null,
    runInBackground: canonical.runInBackground,
    backgroundEnabled: canonical.backgroundEnabled,
    foregroundTimeoutMs: canonical.foregroundTimeoutMs,
    autoBackgroundAfterMs: canonical.autoBackgroundAfterMs,
    backgroundLeaseMs: canonical.backgroundLeaseMs,
    hardSafetyTimeoutMs: canonical.hardSafetyTimeoutMs,
  } as ShellCommandLifecycleBinding)
}

/** Canonical description contract shared by admission and durable manifest reads. */
export function isShellCommandDescription(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false
  return !/[\0\r\n]/.test(value) && value === value.trim().replace(/\s+/gu, ' ')
}

function positiveTimer(value: unknown): value is number {
  return Number.isSafeInteger(value)
    && Number(value) > 0
    && Number(value) <= RUNTIME_COMMAND_MAX_TIMEOUT_MS
}
