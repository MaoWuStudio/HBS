// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'crypto'
import path from 'path'
import {
  RUNTIME_COMMAND_DEFAULT_FOREGROUND_TIMEOUT_MS,
  RUNTIME_COMMAND_DEFAULT_STALL_WATCHDOG_MS,
  RUNTIME_COMMAND_DEFAULT_TIMEOUT_MS,
  RUNTIME_COMMAND_MAX_TIMEOUT_MS,
} from '@shared/commands/runtimeCommandLimits'
import type { RuntimeCommandShell } from '@shared/commands/runtimeCommandInvocation'
import type { RuntimeShellKind } from '@shared/runtime/runtimeLocaleGuard'
import { RUNTIME_COMMAND_HARD_MAX_OUTPUT_BYTES } from './runtime-command-broker-protocol'
import type { RuntimeCommandTaskStatus } from './runtime-command-task-contracts'

export function resolvedRuntimeCommandLocaleShellKind(
  shell: RuntimeCommandShell | undefined,
  executablePath: string | undefined,
): RuntimeShellKind {
  if (shell === 'cmd') return 'cmd'
  if (shell === 'git-bash') return 'posix'
  if (shell === 'powershell') {
    return /(?:^|[\\/])pwsh(?:\.exe)?$/i.test(executablePath ?? '') ? 'pwsh' : 'powershell'
  }
  return 'unknown'
}

export const DEFAULT_COMMAND_TIMEOUT_MS = RUNTIME_COMMAND_DEFAULT_TIMEOUT_MS

export const DEFAULT_FOREGROUND_TIMEOUT_MS = RUNTIME_COMMAND_DEFAULT_FOREGROUND_TIMEOUT_MS

export const DEFAULT_STALL_WATCHDOG_MS = RUNTIME_COMMAND_DEFAULT_STALL_WATCHDOG_MS

export const MAX_COMMAND_TIMEOUT_MS = RUNTIME_COMMAND_MAX_TIMEOUT_MS

export const DEFAULT_COMMAND_EXTENSION_MS = 60_000

// Durable task logs retain a bounded head. Reaching this size truncates only
// the retained projection and never terminates an otherwise healthy command.
export const DEFAULT_MAX_OUTPUT_LOG_BYTES = RUNTIME_COMMAND_HARD_MAX_OUTPUT_BYTES

export const HOST_SIGNAL_CANCELLATION_DEADLINE_MS = 1_000

export const BROKER_JOB_TERMINATION_RETRY_INTERVAL_MS = 100

export const BROKER_JOB_TERMINATION_MAX_AUTOMATIC_RETRIES = 1

export const MAX_TASK_SNAPSHOTS = 100

export const RUNTIME_COMMAND_TASK_CAPACITY_EXHAUSTED = 'runtime_command_task_capacity_exhausted' as const

export const RUNTIME_COMMAND_TASK_BRIDGE_THROTTLE_MS = 50

export const RUNTIME_COMMAND_OUTPUT_PROJECTION_THROTTLE_MS = 50

export const MIN_TIMEOUT_ATTENTION_BUDGET_MS = 30_000

export const MAX_TIMEOUT_ATTENTION_LEAD_MS = 60_000

export const MIN_TIMEOUT_ATTENTION_LEAD_MS = 5_000

export const BACKGROUND_COMMAND_WAIT_BUDGET_NOTIFICATION_KIND = 'background_command_wait_budget'

export const RUNAWAY_OUTPUT_LIMIT_MESSAGE = 'Background command killed: output file exceeded maximum task output limits.'

export const TERMINATION_REQUEST_PENDING_MESSAGE = 'Command termination requested; awaiting process-tree confirmation.'

export const TERMINATION_CONFIRMED_MESSAGE = 'Command termination confirmed.'

export function now() {
  return new Date().toISOString()
}

export function clampPositiveInt(value: number | undefined, fallback: number, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isFinite(value)) {
    return fallback
  }
  return Math.max(1, Math.min(max, Math.trunc(value!)))
}

export function optionalClampedPositiveInt(value: number | undefined, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isFinite(value)) {
    return undefined
  }
  return Math.max(1, Math.min(max, Math.trunc(value!)))
}

export function resolveStallWatchdogMs(value: number | undefined, timeoutMs: number) {
  if (Number.isFinite(value) && typeof value === 'number' && value > 0) {
    return Math.max(1, Math.min(timeoutMs, Math.trunc(value)))
  }
  if (timeoutMs <= DEFAULT_STALL_WATCHDOG_MS) {
    return Math.min(timeoutMs, Math.max(5_000, Math.floor(timeoutMs / 2)))
  }
  return Math.min(DEFAULT_STALL_WATCHDOG_MS, timeoutMs)
}

export function normalizeOptionalString(value: string | null | undefined) {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  return trimmed || undefined
}

export function normalizeWorkspacePath(value: string | null | undefined) {
  return normalizeOptionalString(value)?.replace(/\\/g, '/').replace(/[\\/]+$/g, '').toLowerCase()
}

export function hashRuntimeCommandWorkspacePath(workspacePath: string): string {
  return createHash('sha256')
    .update(path.normalize(path.resolve(workspacePath.trim())))
    .digest('hex')
}

export function isTerminalTaskStatus(status: RuntimeCommandTaskStatus) {
  return status === 'completed'
    || status === 'failed'
    || status === 'cancelled'
    || status === 'orphaned_unconfirmed'
}
