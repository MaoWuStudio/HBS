// SPDX-License-Identifier: MPL-2.0
import type { CommandSandboxCapabilityProfile } from './commandExecutionContract'
import type {
  CommandExecutionSandboxAttemptTruth,
  CommandExecutionSandboxAttemptDisposition,
  CommandExecutionSandboxEnforcementDisposition,
  CommandExecutionSandboxProcessSpawnState,
} from './commandExecutionSandboxAttempt'

/** Read-only receipt shapes retained for persisted facts from the retired Windows OS backend. */
export interface WindowsOsSandboxSecurityRestoreReceipt {
  dacl: 'not_required' | 'confirmed' | 'failed' | 'unknown'
  mandatoryIntegrityLabel: 'not_required' | 'confirmed' | 'failed' | 'unknown'
  finalKnown: boolean
}

export interface WindowsOsSandboxSecurityRecoveryReceipt {
  disposition: 'clean' | 'recovered' | 'blocked'
  receiptRef: `runtime-sandbox-security-recovery:sha256-${string}`
  receiptSha256: string
  observedCount: number
  recoveredCount: number
}

/** Replay-only eligibility taxonomy for schema-v1 generic-argv attempt facts. */
export type RuntimeCommandLegacySandboxIneligibleReasonCode =
  | 'runtime_run_command_sandbox_ineligible_empty_command'
  | 'runtime_run_command_sandbox_ineligible_shell_text'
  | 'runtime_run_command_sandbox_ineligible_shell_wrapper'
  | 'runtime_run_command_sandbox_ineligible_package_mutation'
  | 'runtime_run_command_sandbox_ineligible_package_script'
  | 'runtime_run_command_sandbox_ineligible_interpreter_script'
  | 'runtime_run_command_sandbox_ineligible_network_mutation'
  | 'runtime_run_command_sandbox_ineligible_git_deferred'
  | 'runtime_run_command_sandbox_ineligible_workspace_escape'
  | 'runtime_run_command_sandbox_ineligible_policy_blocked'
  | 'runtime_run_command_sandbox_ineligible_unresolved_executable'
  | 'runtime_run_command_sandbox_ineligible_unsupported_platform'
  | 'runtime_run_command_sandbox_ineligible_unclassified'

/** Replay-only mutation labels used by persisted facts from the retired Windows OS backend. */
export type CommandExecutionSandboxSecurityMutationOperation =
  | 'read_acl_grant'
  | 'private_scratch_write_acl_grant'
  | 'workspace_write_acl_grant'
  | 'window_station_acl_grant'
  | 'desktop_acl_grant'
  | 'mandatory_integrity_label_change'

export const READ_ONLY_SECURITY_MUTATION_OPERATIONS = [
  'read_acl_grant',
  'private_scratch_write_acl_grant',
  'window_station_acl_grant',
  'desktop_acl_grant',
  'mandatory_integrity_label_change',
] as const satisfies readonly CommandExecutionSandboxSecurityMutationOperation[]

export const WORKSPACE_WRITE_SECURITY_MUTATION_OPERATIONS = [
  'read_acl_grant',
  'private_scratch_write_acl_grant',
  'workspace_write_acl_grant',
  'window_station_acl_grant',
  'desktop_acl_grant',
  'mandatory_integrity_label_change',
] as const satisfies readonly CommandExecutionSandboxSecurityMutationOperation[]

export function getLegacyWindowsSandboxSecurityMutationOperations(
  sharedProfile: Exclude<CommandSandboxCapabilityProfile, 'full-access'>,
): CommandExecutionSandboxSecurityMutationOperation[] {
  return [...(sharedProfile === 'workspace-write'
    ? WORKSPACE_WRITE_SECURITY_MUTATION_OPERATIONS
    : READ_ONLY_SECURITY_MUTATION_OPERATIONS)]
}

export type CommandExecutionTemporaryLayoutCleanupTruth =
  | {
      cleanupDisposition: 'not_created' | 'cleaned'
      residueDisposition: 'none'
    }
  | {
      cleanupDisposition: 'cleanup_deferred' | 'cleanup_failed'
      residueDisposition: 'residue_retained'
    }

export const WINDOWS_COMMAND_RUNNER_SANDBOX_DESCRIPTORS = {
  general_run_command: {
    capabilityName: 'run_command',
    sandboxProfile: 'windows_os_sandbox_generic_argv',
  },
  registered_workspace_command: {
    capabilityName: 'run_workspace_command',
    sandboxProfile: 'windows_os_sandbox_registered_argv',
  },
} as const

export type WindowsCommandRunnerKind = keyof typeof WINDOWS_COMMAND_RUNNER_SANDBOX_DESCRIPTORS
export type WindowsCommandSandboxCapabilityProfile = Exclude<CommandSandboxCapabilityProfile, 'full-access'>

export type WindowsGenericArgvSandboxEligibilityTruth =
  | { status: 'eligible' }
  | { status: 'ineligible'; reasonCode: RuntimeCommandLegacySandboxIneligibleReasonCode }

type LegacyV2WindowsCommandRunnerSandboxAttemptTruth = Extract<
  CommandExecutionSandboxAttemptTruth,
  { schemaVersion: 2; attemptKind: 'windows_command_runner_sandbox' }
>
type WindowsCommandRunnerSandboxAttemptTruth = Extract<
  CommandExecutionSandboxAttemptTruth,
  { schemaVersion: 3; attemptKind: 'windows_command_runner_sandbox' }
>
type WindowsWriteRestrictedCommandRunnerSandboxAttemptTruth = Extract<
  CommandExecutionSandboxAttemptTruth,
  { schemaVersion: 5; attemptKind: 'windows_command_runner_sandbox' }
>
type RegisteredWorkspaceWriteSandboxAttemptTruth = Extract<
  CommandExecutionSandboxAttemptTruth,
  { schemaVersion: 4; attemptKind: 'windows_command_runner_sandbox' }
>
type RegisteredWorkspaceWriteProductionSandboxAttemptTruth = Extract<
  CommandExecutionSandboxAttemptTruth,
  { schemaVersion: 6; attemptKind: 'windows_command_runner_sandbox' }
>

export function isWriteRestrictedCapabilityBackend(
  value: unknown,
): value is Exclude<WindowsWriteRestrictedCommandRunnerSandboxAttemptTruth['backendKind'], 'unavailable'> {
  // Both labels are accepted only while validating persisted facts from the
  // retired Windows OS backend. Current execution never emits or authorizes
  // work from this predicate.
  return value === 'windows_restricted_token_write_restricted'
    || value === 'write_restricted_capability'
}

export function parseWriteRestrictedFilesystemIsolation(
  value: unknown,
): WindowsWriteRestrictedCommandRunnerSandboxAttemptTruth['filesystemIsolation'] | undefined {
  return value === 'authorized_roots_readable_write_restricted'
    || value === 'authorized_roots_readable_workspace_write'
    || value === 'host_readable_write_restricted'
    || value === 'host_readable_workspace_write'
    || value === 'not_started'
    || value === 'unknown'
    || value === 'unavailable'
    ? value
    : undefined
}

export function parseFilesystemIsolation(
  value: unknown,
): WindowsCommandRunnerSandboxAttemptTruth['filesystemIsolation'] | undefined {
  if (value === 'workspace_read_only') {
    // Durable v3 facts written before the permission-model correction used a
    // misleading label. Normalize them at the boundary instead of projecting
    // a workspace read boundary that the helper never enforced.
    return 'host_readable_write_restricted'
  }
  return value === 'host_readable_write_restricted'
    || value === 'not_started'
    || value === 'unknown'
    || value === 'unavailable'
    ? value
    : undefined
}

export function parseWorkspaceWriteFilesystemIsolation(
  value: unknown,
): RegisteredWorkspaceWriteSandboxAttemptTruth['filesystemIsolation'] | undefined {
  return value === 'host_readable_workspace_write'
    || value === 'not_started'
    || value === 'unknown'
    ? value
    : undefined
}

export function parseProductionWorkspaceWriteFilesystemIsolation(
  value: unknown,
): RegisteredWorkspaceWriteProductionSandboxAttemptTruth['filesystemIsolation'] | undefined {
  return value === 'authorized_roots_readable_workspace_write'
    || value === 'host_readable_workspace_write'
    || value === 'not_started'
    || value === 'unknown'
    || value === 'unavailable'
    ? value
    : undefined
}

export function isLegacyHostReadableFilesystemIsolation(value: unknown): boolean {
  return value === 'host_readable_write_restricted'
    || value === 'host_readable_workspace_write'
}

export function isReadOnlyReadableFilesystemIsolation(value: unknown): boolean {
  return value === 'authorized_roots_readable_write_restricted'
    || value === 'host_readable_write_restricted'
}

export function isWorkspaceWriteReadableFilesystemIsolation(value: unknown): boolean {
  return value === 'authorized_roots_readable_workspace_write'
    || value === 'host_readable_workspace_write'
}

export function parseLegacyFilesystemIsolation(
  value: unknown,
): LegacyV2WindowsCommandRunnerSandboxAttemptTruth['filesystemIsolation'] | undefined {
  return value === 'workspace_read_only'
    || value === 'not_started'
    || value === 'unknown'
    || value === 'unavailable'
    ? value
    : undefined
}

export function parseChildProcessContainment(
  value: unknown,
): WindowsCommandRunnerSandboxAttemptTruth['childProcessContainment'] | undefined {
  return value === 'contained' || value === 'not_started' || value === 'unknown' || value === 'unavailable'
    ? value
    : undefined
}

export function normalizeHelperIdentityRef(value: unknown): string | undefined {
  return typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value)
    ? value
    : undefined
}

export function normalizeReadRootSetRef(value: unknown): string | undefined {
  return typeof value === 'string'
    && /^runtime-sandbox-read-root-set:sha256-[a-f0-9]{64}$/.test(value)
    && value !== `runtime-sandbox-read-root-set:sha256-${'0'.repeat(64)}`
    ? value
    : undefined
}

export function parseSecurityMutationOperations(
  value: unknown,
  sharedProfile: WindowsCommandSandboxCapabilityProfile,
): CommandExecutionSandboxSecurityMutationOperation[] | undefined {
  if (!Array.isArray(value)) return undefined
  const expected = getLegacyWindowsSandboxSecurityMutationOperations(sharedProfile)
  if (value.length !== expected.length || new Set(value).size !== expected.length) return undefined
  const observed = new Set(value)
  return expected.every((operation) => observed.has(operation)) ? expected : undefined
}

export function parseSecurityRestoreReceipt(value: unknown): WindowsOsSandboxSecurityRestoreReceipt | undefined {
  if (
    !isRecord(value)
    || !hasExactObjectKeys(value, ['dacl', 'mandatoryIntegrityLabel', 'finalKnown'])
    || (value.dacl !== 'not_required'
      && value.dacl !== 'confirmed'
      && value.dacl !== 'failed'
      && value.dacl !== 'unknown')
    || (value.mandatoryIntegrityLabel !== 'not_required'
      && value.mandatoryIntegrityLabel !== 'confirmed'
      && value.mandatoryIntegrityLabel !== 'failed'
      && value.mandatoryIntegrityLabel !== 'unknown')
    || typeof value.finalKnown !== 'boolean'
  ) {
    return undefined
  }
  return {
    dacl: value.dacl,
    mandatoryIntegrityLabel: value.mandatoryIntegrityLabel,
    finalKnown: value.finalKnown,
  }
}

export function parseSecurityRecoveryReceipt(value: unknown): WindowsOsSandboxSecurityRecoveryReceipt | undefined {
  if (
    !isRecord(value)
    || !hasExactObjectKeys(value, [
      'disposition',
      'receiptRef',
      'receiptSha256',
      'observedCount',
      'recoveredCount',
    ])
    || (value.disposition !== 'clean' && value.disposition !== 'recovered' && value.disposition !== 'blocked')
    || typeof value.receiptSha256 !== 'string'
    || !/^[a-f0-9]{64}$/.test(value.receiptSha256)
    || value.receiptRef !== `runtime-sandbox-security-recovery:sha256-${value.receiptSha256}`
    || !isSafeNonNegativeCount(value.observedCount)
    || !isSafeNonNegativeCount(value.recoveredCount)
    || value.recoveredCount > value.observedCount
  ) {
    return undefined
  }
  return {
    disposition: value.disposition,
    receiptRef: `runtime-sandbox-security-recovery:sha256-${value.receiptSha256}`,
    receiptSha256: value.receiptSha256,
    observedCount: value.observedCount,
    recoveredCount: value.recoveredCount,
  }
}

export function isSafeNonNegativeCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function parseEligibility(value: unknown): WindowsGenericArgvSandboxEligibilityTruth | undefined {
  if (!isRecord(value)) {
    return undefined
  }
  if (value.status === 'eligible') {
    return { status: 'eligible' }
  }
  if (value.status === 'ineligible' && isRuntimeCommandLegacySandboxIneligibleReasonCode(value.reasonCode)) {
    return { status: 'ineligible', reasonCode: value.reasonCode }
  }
  return undefined
}

export function parseDisposition(value: unknown): CommandExecutionSandboxAttemptDisposition | undefined {
  return value === 'not_started'
    || value === 'started'
    || value === 'backgrounded'
    || value === 'completed'
    || value === 'failed'
    || value === 'timeout'
    || value === 'unavailable'
    || value === 'unknown'
    ? value
    : undefined
}

export function parseProcessSpawnState(value: unknown): CommandExecutionSandboxProcessSpawnState | undefined {
  return value === 'not_started' || value === 'started' || value === 'unknown'
    ? value
    : undefined
}

export function parseWindowsCommandRunnerKind(value: unknown): WindowsCommandRunnerKind | undefined {
  return value === 'general_run_command'
    || value === 'registered_workspace_command'
    ? value
    : undefined
}

export function isRuntimeCommandLegacySandboxIneligibleReasonCode(
  value: unknown,
): value is RuntimeCommandLegacySandboxIneligibleReasonCode {
  return value === 'runtime_run_command_sandbox_ineligible_empty_command'
    || value === 'runtime_run_command_sandbox_ineligible_shell_text'
    || value === 'runtime_run_command_sandbox_ineligible_shell_wrapper'
    || value === 'runtime_run_command_sandbox_ineligible_package_mutation'
    || value === 'runtime_run_command_sandbox_ineligible_package_script'
    || value === 'runtime_run_command_sandbox_ineligible_interpreter_script'
    || value === 'runtime_run_command_sandbox_ineligible_network_mutation'
    || value === 'runtime_run_command_sandbox_ineligible_git_deferred'
    || value === 'runtime_run_command_sandbox_ineligible_workspace_escape'
    || value === 'runtime_run_command_sandbox_ineligible_policy_blocked'
    || value === 'runtime_run_command_sandbox_ineligible_unresolved_executable'
    || value === 'runtime_run_command_sandbox_ineligible_unsupported_platform'
    || value === 'runtime_run_command_sandbox_ineligible_unclassified'
}

export function isSafeReasonCode(value: string): boolean {
  return /^[a-z0-9_:-]{1,160}$/i.test(value)
}

export function isPlainDataRecordWithAllowedKeys(
  value: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
): boolean {
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return false
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !allowedKeys.has(key)) return false
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return false
  }
  return true
}

export function hasExactObjectKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const expected = new Set(keys)
  return Object.keys(value).length === expected.size
    && isPlainDataRecordWithAllowedKeys(value, expected)
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}
