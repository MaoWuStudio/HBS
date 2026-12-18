// SPDX-License-Identifier: MPL-2.0
import type { CommandExecutionSourceStatus, CommandRunnerKind } from './commandExecutionContract'
import {
  classifyCommandExecutionSemantics,
  type CommandExecutionSemanticReasonCode,
  type CommandExecutionSemanticStatus,
} from './commandExecutionSemantics'
import { getCommandExecutionRunnerKindForCapabilityName } from './commandExecutionRunnerInventory'
import type { RuntimeCommandLifecycleAuditLabels } from './runtimeCommandLifecycleAudit'
import {
  parseCommandExecutionSandboxAttemptTruth,
  type CommandExecutionSandboxAttemptTruth,
} from './commandExecutionSandboxAttempt'

export const COMMAND_EXECUTION_TYPED_RUNNER_RESULT_SCHEMA_VERSION = '2026-07-13.command-execution-typed-runner-result.v1' as const
const LEGACY_COMMAND_EXECUTION_TYPED_RUNNER_RESULT_SCHEMA_VERSION =
  '2026-06-26.command-execution-typed-runner-result.v0' as const

export type RuntimeCommandResultStatus =
  | 'completed'
  | 'blocked'
  | 'failed'
  | 'backgrounded'
  | 'timeout'
  | 'timed_out'
  | 'unavailable'
  | 'orphaned_unconfirmed'

export type DirectExecCommandResultStatus =
  | 'completed'
  | 'blocked'
  | 'failed'
  | 'timeout'
  | 'unavailable'

export type CommandExecutionResultCapabilityName =
  | 'run_command'
  | 'run_read_only_command'
  | 'run_verification_command'
  | 'run_workspace_command'

export type CommandExecutionTypedRunnerStatus = RuntimeCommandResultStatus | DirectExecCommandResultStatus

export type CommandExecutionTargetProcessSpawnState = 'not_started' | 'started' | 'unknown'

export type CommandExecutionLocalEvidenceStatus = 'available' | 'failed'

export interface CommandExecutionProcessResultSummary {
  ok: boolean
  status: RuntimeCommandResultStatus
  reasonCode?: string
  targetProcessSpawnState?: CommandExecutionTargetProcessSpawnState
  targetProcessFinalStateKnown?: boolean
  exitCode?: number | null
}

export interface CommandExecutionLegacyFailureProjection {
  sourceStatus: RuntimeCommandResultStatus | DirectExecCommandResultStatus
  topLevelStatus: 'blocked' | 'failed'
}

export interface CommandExecutionTypedRunnerResultProjection {
  schemaVersion: typeof COMMAND_EXECUTION_TYPED_RUNNER_RESULT_SCHEMA_VERSION
  capabilityName: CommandExecutionResultCapabilityName
  runnerKind: CommandRunnerKind
  ok: boolean
  status: CommandExecutionTypedRunnerStatus
  targetProcessSpawnState?: CommandExecutionTargetProcessSpawnState
  targetProcessFinalStateKnown?: boolean
  reasonCode?: string
  exitCode?: number | null
  signal?: string | null
  semanticStatus?: CommandExecutionSemanticStatus
  semanticReasonCode?: CommandExecutionSemanticReasonCode
  lifecycleAuditLabels?: RuntimeCommandLifecycleAuditLabels
  sandboxDisplayLabels?: CommandExecutionSandboxDisplayLabels
  sandboxAttempt?: CommandExecutionSandboxAttemptTruth
  localEvidenceStatus?: CommandExecutionLocalEvidenceStatus
  /** Safe native process truth retained when a later local-evidence projection fails. */
  processResult?: CommandExecutionProcessResultSummary
}

export interface CommandExecutionSandboxDisplayLabels {
  profile: 'hbs-host-policy' | 'windows-os-sandbox' | 'host-full-access'
  sharedProfile?: 'read-only' | 'workspace-write' | 'full-access'
  backendKind?:
    | 'hbs_host_policy'
    | 'explicit_host_full_access'
    | 'codex_native_windows_elevated'
    | 'codex_native_windows_unelevated'
    | 'windows_restricted_token_write_restricted'
    | 'write_restricted_capability'
    | 'windows_restricted_token_job_acl'
    | 'unavailable'
    | 'host_broker_unsandboxed'
    | 'host_direct_unsandboxed'
  status?: 'ready' | 'unavailable'
  /**
   * Legacy/display classification only. Authentication provenance is never
   * serializable: native broker evidence remains Main-local.
   */
  source?: 'host_policy' | 'internal_test'
  reasonCode?: string
  canFallbackToUnsandboxed: false
  osSandbox: boolean
  networkBlocked: boolean
  networkIsolation?:
    | 'unavailable'
    | 'not_enforced'
    | 'windows_firewall_offline_account'
    | 'managed_proxy_offline_account'
    | 'online_account'
    | 'environment_offline_controls'
    | 'enabled'
  filesystemIsolation?:
    /** Legacy Host path-policy receipt; never target-process OS confinement. */
    | 'hbs_host_policy_read_only'
    | 'hbs_host_policy_workspace_write'
    /**
     * Claims reads are confined to the Host-authorized roots. No shipping
     * backend delivers that; retained only to replay facts that claimed it.
     */
    | 'authorized_roots_readable_write_restricted'
    | 'authorized_roots_readable_workspace_write'
    /** Current truth: writes confined, reads follow the Host user's access. */
    | 'host_readable_write_restricted'
    | 'host_readable_workspace_write'
    /** Current Codex-compatible elevated backend evidence. */
    | 'acl_and_write_restricted_token_read_only'
    | 'acl_and_write_restricted_token_workspace_write'
    | 'none_full_host_access'
    | 'not_started'
    | 'unknown'
    | 'unavailable'
  childProcessContainment?: 'contained' | 'not_started' | 'unknown' | 'unavailable'
  desktopIsolation?: 'private_desktop' | 'interactive_default_desktop'
  restrictedTokenAttached?: boolean
  writeRestrictedFlagSet?: boolean
  writeRestrictedSemanticsProven?: boolean
  filesystemWriteConfinedToIsolatedRoot?: boolean
  childProcessesContained?: boolean
}

/**
 * Describes the absence of Sandbox confinement for the explicit Full Access
 * route. The caller must already have validated native evidence; the returned
 * serializable labels are an informational projection, not that authority.
 */
export function buildHostFullAccessDisplayLabels(input: {
  /** Must come from authenticated native broker evidence. */
  readonly nativeJobContained: true
}): CommandExecutionSandboxDisplayLabels {
  return Object.freeze({
    profile: 'host-full-access',
    sharedProfile: 'full-access',
    backendKind: 'explicit_host_full_access',
    status: 'ready',
    canFallbackToUnsandboxed: false,
    osSandbox: false,
    networkBlocked: false,
    networkIsolation: 'not_enforced',
    filesystemIsolation: 'none_full_host_access',
    childProcessContainment: input.nativeJobContained ? 'contained' : 'unknown',
    childProcessesContained: input.nativeJobContained,
  })
}

export function buildNativeWindowsSandboxDisplayLabels(input: {
  readonly sharedProfile: 'read-only' | 'workspace-write'
  readonly networkAccess: 'restricted' | 'enabled'
  readonly managedNetworkProxy?: true
  readonly privateDesktopUsed: boolean
  readonly childProcessContainment: 'contained' | 'unknown'
  /** Must come from authenticated native broker evidence. */
  readonly nativeSandboxVerified: true
}): CommandExecutionSandboxDisplayLabels {
  const networkBlocked = input.networkAccess === 'restricted'
  return Object.freeze({
    profile: 'windows-os-sandbox',
    sharedProfile: input.sharedProfile,
    backendKind: 'codex_native_windows_elevated',
    status: 'ready',
    canFallbackToUnsandboxed: false,
    osSandbox: input.nativeSandboxVerified,
    networkBlocked,
    networkIsolation: input.managedNetworkProxy
      ? 'managed_proxy_offline_account'
      : networkBlocked
        ? 'windows_firewall_offline_account'
        : 'online_account',
    filesystemIsolation: input.sharedProfile === 'read-only'
      ? 'acl_and_write_restricted_token_read_only'
      : 'acl_and_write_restricted_token_workspace_write',
    childProcessContainment: input.childProcessContainment,
    desktopIsolation: input.privateDesktopUsed
      ? 'private_desktop'
      : 'interactive_default_desktop',
    restrictedTokenAttached: true,
    writeRestrictedFlagSet: true,
    writeRestrictedSemanticsProven: true,
    ...(input.childProcessContainment === 'contained'
      ? { childProcessesContained: true }
      : {}),
  })
}

export function buildNativeWindowsUnelevatedSandboxDisplayLabels(input: {
  readonly sharedProfile: 'read-only' | 'workspace-write'
  readonly networkAccess: 'restricted' | 'enabled'
  readonly privateDesktopUsed: boolean
  readonly childProcessContainment: 'contained' | 'unknown'
  /** Must come from authenticated native broker evidence. */
  readonly nativeSandboxVerified: true
}): CommandExecutionSandboxDisplayLabels {
  return Object.freeze({
    profile: 'windows-os-sandbox',
    sharedProfile: input.sharedProfile,
    backendKind: 'codex_native_windows_unelevated',
    status: 'ready',
    canFallbackToUnsandboxed: false,
    osSandbox: input.nativeSandboxVerified,
    // Environment controls reduce accidental egress but do not prove that the
    // Windows network stack blocked the process.
    networkBlocked: false,
    networkIsolation: input.networkAccess === 'restricted'
      ? 'environment_offline_controls'
      : 'enabled',
    filesystemIsolation: input.sharedProfile === 'read-only'
      ? 'acl_and_write_restricted_token_read_only'
      : 'acl_and_write_restricted_token_workspace_write',
    childProcessContainment: input.childProcessContainment,
    desktopIsolation: input.privateDesktopUsed
      ? 'private_desktop'
      : 'interactive_default_desktop',
    restrictedTokenAttached: true,
    writeRestrictedFlagSet: true,
    writeRestrictedSemanticsProven: true,
    ...(input.childProcessContainment === 'contained'
      ? { childProcessesContained: true }
      : {}),
  })
}

const COMMAND_FAILURE_REASON_CODES: Record<CommandExecutionResultCapabilityName, string> = {
  run_command: 'runtime_command_failed',
  run_read_only_command: 'read_only_command_failed',
  run_verification_command: 'verification_command_failed',
  run_workspace_command: 'workspace_command_failed',
}

const COMMAND_SEMANTIC_REASON_BY_STATUS: Record<
  CommandExecutionSemanticStatus,
  CommandExecutionSemanticReasonCode
> = {
  success: 'command_semantics_exit_zero',
  failure: 'command_semantics_exit_nonzero',
  timeout: 'command_semantics_timeout',
  policy_blocked: 'command_semantics_policy_blocked',
  unavailable: 'command_semantics_unavailable',
  no_matches: 'command_semantics_no_matches',
  differences_found: 'command_semantics_diff_found',
  check_failed: 'command_semantics_check_failed',
  unknown: 'command_semantics_unknown',
}

function isCommandExecutionResultCapabilityName(
  value: string,
): value is CommandExecutionResultCapabilityName {
  return Object.hasOwn(COMMAND_FAILURE_REASON_CODES, value)
}

function getCommandExecutionResultRunnerKind(
  capabilityName: CommandExecutionResultCapabilityName,
): CommandRunnerKind | null {
  return getCommandExecutionRunnerKindForCapabilityName(capabilityName)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readExitCode(value: unknown): number | null | undefined {
  return typeof value === 'number' || value === null ? value : undefined
}

function readSignal(value: unknown): string | null | undefined {
  return typeof value === 'string' || value === null ? value : undefined
}

function readTargetProcessSpawnState(value: unknown): CommandExecutionTargetProcessSpawnState | undefined {
  return value === 'not_started' || value === 'started' || value === 'unknown'
    ? value
    : undefined
}

function hasTargetFinalStateSemantics(input: {
  status: CommandExecutionTypedRunnerStatus
  targetProcessSpawnState: CommandExecutionTargetProcessSpawnState | undefined
  targetProcessFinalStateKnown: boolean | undefined
}): boolean {
  if (input.targetProcessFinalStateKnown === undefined) return true
  if (input.targetProcessSpawnState === undefined) return false
  if (input.targetProcessSpawnState === 'not_started') {
    return input.targetProcessFinalStateKnown
  }
  if (input.targetProcessSpawnState === 'unknown') {
    return !input.targetProcessFinalStateKnown
  }
  if (input.status === 'backgrounded' || input.status === 'orphaned_unconfirmed') {
    return !input.targetProcessFinalStateKnown
  }
  if (
    input.status === 'completed'
    || input.status === 'failed'
    || input.status === 'timeout'
    || input.status === 'timed_out'
    || input.status === 'blocked'
  ) {
    return input.targetProcessFinalStateKnown
  }
  // A provider/runtime can become unavailable after a target was observed.
  // The explicit final-state receipt decides whether that outcome is known.
  return true
}

function readSemanticStatus(value: unknown): CommandExecutionSemanticStatus | undefined {
  return value === 'success'
    || value === 'failure'
    || value === 'timeout'
    || value === 'policy_blocked'
    || value === 'unavailable'
    || value === 'no_matches'
    || value === 'differences_found'
    || value === 'check_failed'
    || value === 'unknown'
    ? value
    : undefined
}

function readSemanticReasonCode(value: unknown): CommandExecutionSemanticReasonCode | undefined {
  return value === 'command_semantics_exit_zero'
    || value === 'command_semantics_exit_nonzero'
    || value === 'command_semantics_timeout'
    || value === 'command_semantics_policy_blocked'
    || value === 'command_semantics_unavailable'
    || value === 'command_semantics_no_matches'
    || value === 'command_semantics_diff_found'
    || value === 'command_semantics_check_failed'
    || value === 'command_semantics_unknown'
    ? value
    : undefined
}

function readSemanticPair(input: {
  semanticStatus: unknown
  semanticReasonCode: unknown
}): Pick<CommandExecutionTypedRunnerResultProjection, 'semanticStatus' | 'semanticReasonCode'> | undefined {
  const semanticStatus = readSemanticStatus(input.semanticStatus)
  const semanticReasonCode = readSemanticReasonCode(input.semanticReasonCode)
  if (
    !semanticStatus
    || !semanticReasonCode
    || COMMAND_SEMANTIC_REASON_BY_STATUS[semanticStatus] !== semanticReasonCode
  ) {
    return undefined
  }
  return { semanticStatus, semanticReasonCode }
}

/** Strict semantic pair parser for persisted/Main-to-Renderer projections. */
export function parseCommandExecutionSemanticPair(value: unknown): Pick<
  CommandExecutionTypedRunnerResultProjection,
  'semanticStatus' | 'semanticReasonCode'
> | null {
  if (!isRecord(value)) return null
  return readSemanticPair({
    semanticStatus: value.semanticStatus,
    semanticReasonCode: value.semanticReasonCode,
  }) ?? null
}

function readLifecycleAuditLabels(value: unknown): RuntimeCommandLifecycleAuditLabels | undefined {
  if (!isRecord(value) || value.schemaVersion !== 1) return undefined
  const processStart = value.processStart === 'not_started'
    || value.processStart === 'started'
    || value.processStart === 'unknown'
    ? value.processStart
    : undefined
  const executionProfile = value.executionProfile === 'unsandboxed-host-shell'
    || value.executionProfile === 'trusted-exec-shell-false'
    || value.executionProfile === 'host-resolved-hbs-sandbox-or-explicit-full-access'
    || value.executionProfile === 'hbs-sandbox-required'
    || value.executionProfile === 'host-resolved-windows-os-sandbox-or-explicit-full-access'
    || value.executionProfile === 'windows-os-sandbox-required'
    ? value.executionProfile
    : undefined
  const shellMode = value.shellMode === 'host_shell_true'
    || value.shellMode === 'exec_file_shell_false'
    || value.shellMode === 'not_applicable'
    ? value.shellMode
    : undefined
  const sandboxProfile = value.sandboxProfile === 'unsandboxed-host-shell'
    || value.sandboxProfile === 'trusted-exec-shell-false'
    || value.sandboxProfile === 'host-resolved-hbs-sandbox-or-explicit-full-access'
    || value.sandboxProfile === 'hbs-sandbox-required'
    || value.sandboxProfile === 'host-resolved-windows-os-sandbox-or-explicit-full-access'
    || value.sandboxProfile === 'windows-os-sandbox-required'
    ? value.sandboxProfile
    : undefined
  if (
    !processStart
    || !executionProfile
    || !shellMode
    || !sandboxProfile
  ) {
    return undefined
  }
  return {
    schemaVersion: 1,
    processStart,
    executionProfile,
    shellMode,
    sandboxProfile,
  }
}

function readBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function readSafeDisplayCode(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  return /^[a-z0-9_:-]{1,160}$/i.test(value) ? value : undefined
}

function readSandboxDisplayLabels(value: unknown): CommandExecutionSandboxDisplayLabels | undefined {
  if (!isRecord(value)) return undefined
  const currentLabels = parseCommandExecutionSandboxDisplayLabels(value)
  if (currentLabels) return currentLabels
  // An explicit display profile belongs to the current parser contract. If it
  // is malformed, never reinterpret the same object through the pre-profile
  // legacy `mode` compatibility path and thereby erase the invalid fields.
  if (value.profile !== undefined) return undefined
  if (value.mode !== 'windows_os_sandbox') return undefined
  if (value.canFallbackToUnsandboxed !== false) return undefined
  const source = value.source === 'host_policy' || value.source === 'internal_test'
    ? value.source
    : undefined
  if (value.status === 'unavailable') {
    return {
      profile: 'windows-os-sandbox',
      sharedProfile: 'read-only',
      status: 'unavailable',
      ...(source ? { source } : {}),
      ...(readSafeDisplayCode(value.reasonCode) ? { reasonCode: readSafeDisplayCode(value.reasonCode) } : {}),
      canFallbackToUnsandboxed: false,
      osSandbox: false,
      networkBlocked: false,
      networkIsolation: 'unavailable',
      filesystemIsolation: 'unavailable',
      childProcessContainment: 'not_started',
    }
  }
  if (value.status !== 'ready') return undefined
  const truthLabels = isRecord(value.truthLabels) ? value.truthLabels : undefined
  if (!truthLabels || truthLabels.networkBlocked !== false) return undefined
  const productionTruth = isLegacyWindowsWriteRestrictedTruthLabels(truthLabels)
  if (!productionTruth && truthLabels.osSandbox !== false) return undefined
  return {
    profile: 'windows-os-sandbox',
    sharedProfile: 'read-only',
    status: 'ready',
    ...(source ? { source } : {}),
    canFallbackToUnsandboxed: false,
    // Backend summaries predate durable read-root binding. Even an otherwise
    // exact WRITE_RESTRICTED summary cannot become current OS Sandbox proof.
    osSandbox: false,
    networkBlocked: false,
    networkIsolation: 'unavailable',
    // Legacy backend summaries do not bind the Host-authorized read-root set.
    // Only a durable sandbox attempt may project the current read-surface label.
    filesystemIsolation: 'unknown',
    childProcessContainment: truthLabels.childProcessesContained === true
      ? 'contained'
      : 'unknown',
    ...optionalBoolean('restrictedTokenAttached', truthLabels.restrictedTokenAttached),
    ...optionalBoolean('writeRestrictedFlagSet', truthLabels.writeRestrictedFlagSet),
    ...optionalBoolean('writeRestrictedSemanticsProven', truthLabels.writeRestrictedSemanticsProven),
    ...optionalBoolean('filesystemWriteConfinedToIsolatedRoot', truthLabels.filesystemWriteConfinedToIsolatedRoot),
    ...optionalBoolean('childProcessesContained', truthLabels.childProcessesContained),
  }
}

/** Read-only compatibility for facts written by the retired Windows OS backend. */
function isLegacyWindowsWriteRestrictedTruthLabels(
  value: Record<string, unknown>,
): boolean {
  return value.schemaVersion === 3
    && value.osSandbox === true
    && value.networkBlocked === false
    && value.noUnsandboxedFallback === true
    && value.canFallbackToUnsandboxed === false
    && value.providerSelectable === false
    && typeof value.childProcessesContained === 'boolean'
}

export function parseCommandExecutionSandboxDisplayLabels(
  value: unknown,
): CommandExecutionSandboxDisplayLabels | undefined {
  if (!isRecord(value)) return undefined
  if (
    value.canFallbackToUnsandboxed !== false
    || typeof value.osSandbox !== 'boolean'
    || typeof value.networkBlocked !== 'boolean'
  ) {
    return undefined
  }
  // `native_evidence` was historically serialized into Renderer-controlled
  // message metadata. Plain JSON can never prove receipt authentication, so
  // reject that retired provenance claim instead of laundering it through a
  // structural parser.
  if (Object.hasOwn(value, 'source') && value.source === 'native_evidence') {
    return undefined
  }
  const source = value.source === 'host_policy'
    || value.source === 'internal_test'
    ? value.source
    : undefined
  if (Object.hasOwn(value, 'source') && !source) return undefined
  const status = value.status === 'ready' || value.status === 'unavailable'
    ? value.status
    : undefined
  if (value.profile === 'hbs-host-policy') {
    const sharedProfile = value.sharedProfile === 'read-only' || value.sharedProfile === 'workspace-write'
      ? value.sharedProfile
      : undefined
    const expectedFilesystemIsolation = sharedProfile === 'read-only'
      ? 'hbs_host_policy_read_only'
      : sharedProfile === 'workspace-write'
        ? 'hbs_host_policy_workspace_write'
        : undefined
    if (
      !sharedProfile
      || value.backendKind !== 'hbs_host_policy'
      || value.status !== 'ready'
      || value.osSandbox !== false
      || value.networkBlocked !== false
      || value.networkIsolation !== 'unavailable'
      || value.filesystemIsolation !== expectedFilesystemIsolation
      || value.childProcessContainment !== 'contained'
      || value.source !== 'host_policy'
    ) {
      return undefined
    }
    return {
      profile: 'hbs-host-policy',
      sharedProfile,
      backendKind: 'hbs_host_policy',
      status: 'ready',
      source: value.source,
      canFallbackToUnsandboxed: false,
      osSandbox: false,
      networkBlocked: false,
      networkIsolation: 'unavailable',
      filesystemIsolation: expectedFilesystemIsolation,
      childProcessContainment: 'contained',
    }
  }
  if (value.profile === 'host-full-access') {
    const backendKind = readHostFullAccessBackendKind(value.backendKind)
    const filesystemIsolation = readFilesystemIsolation(value.filesystemIsolation)
    const childProcessContainment = readChildProcessContainment(value.childProcessContainment)
    if (backendKind === 'explicit_host_full_access') {
      const currentNativeProjection = value.status === 'ready'
        && !Object.hasOwn(value, 'source')
        && value.networkIsolation === 'not_enforced'
        && filesystemIsolation === 'none_full_host_access'
        && childProcessContainment === 'contained'
        && value.childProcessesContained === true
      const legacyPolicyProjection = value.status === 'ready'
        && value.source === 'host_policy'
        && value.networkIsolation === 'unavailable'
        && filesystemIsolation === 'none_full_host_access'
        && childProcessContainment === 'unknown'
        && value.childProcessesContained === undefined
      if (
        value.osSandbox !== false
        || value.networkBlocked !== false
        || value.sharedProfile !== 'full-access'
        || (!currentNativeProjection && !legacyPolicyProjection)
      ) {
        return undefined
      }
      return {
        profile: 'host-full-access',
        sharedProfile: 'full-access',
        backendKind: 'explicit_host_full_access',
        status: 'ready',
        ...(currentNativeProjection ? {} : { source: 'host_policy' as const }),
        canFallbackToUnsandboxed: false,
        osSandbox: false,
        networkBlocked: false,
        networkIsolation: currentNativeProjection ? 'not_enforced' : 'unavailable',
        filesystemIsolation: 'none_full_host_access',
        childProcessContainment: currentNativeProjection ? 'contained' : 'unknown',
        ...(currentNativeProjection ? { childProcessesContained: true } : {}),
      }
    }
    if (
      value.osSandbox !== false
      || value.networkBlocked !== false
      || value.sharedProfile !== 'full-access'
      || !backendKind
      || value.networkIsolation !== 'unavailable'
      || !filesystemIsolation
      || !['none_full_host_access', 'not_started', 'unknown'].includes(filesystemIsolation)
      || !childProcessContainment
      || childProcessContainment === 'unavailable'
      || (backendKind === 'host_direct_unsandboxed' && childProcessContainment === 'contained')
    ) {
      return undefined
    }
    return {
      profile: 'host-full-access',
      sharedProfile: 'full-access',
      backendKind,
      ...(status ? { status } : {}),
      ...(source ? { source } : {}),
      ...(readSafeDisplayCode(value.reasonCode) ? { reasonCode: readSafeDisplayCode(value.reasonCode) } : {}),
      canFallbackToUnsandboxed: false,
      osSandbox: false,
      networkBlocked: false,
      networkIsolation: 'unavailable',
      filesystemIsolation,
      childProcessContainment,
    }
  }
  if (value.profile !== 'windows-os-sandbox') return undefined
  const backendKind = readWindowsSandboxBackendKind(value.backendKind)
  if (value.backendKind !== undefined && !backendKind) return undefined
  if (backendKind === 'codex_native_windows_elevated') {
    const sharedProfile = readSharedProfile(value.sharedProfile)
    const expectedFilesystemIsolation = sharedProfile === 'read-only'
      ? 'acl_and_write_restricted_token_read_only'
      : sharedProfile === 'workspace-write'
        ? 'acl_and_write_restricted_token_workspace_write'
        : undefined
    const expectedNetworkIsolation = value.networkIsolation === 'managed_proxy_offline_account'
      ? value.networkBlocked === false ? 'managed_proxy_offline_account' : undefined
      : value.networkBlocked
        ? 'windows_firewall_offline_account'
        : 'online_account'
    const desktopIsolation = readDesktopIsolation(value.desktopIsolation)
    const nativeChildProcessContainment = readNativeChildProcessContainment(value)
    if (
      !expectedFilesystemIsolation
      || !expectedNetworkIsolation
      || value.status !== 'ready'
      || Object.hasOwn(value, 'source')
      || value.osSandbox !== true
      || value.networkIsolation !== expectedNetworkIsolation
      || value.filesystemIsolation !== expectedFilesystemIsolation
      || !nativeChildProcessContainment
      || value.restrictedTokenAttached !== true
      || value.writeRestrictedFlagSet !== true
      || value.writeRestrictedSemanticsProven !== true
      || (value.desktopIsolation !== undefined && !desktopIsolation)
    ) {
      return undefined
    }
    return {
      profile: 'windows-os-sandbox',
      sharedProfile,
      backendKind: 'codex_native_windows_elevated',
      status: 'ready',
      canFallbackToUnsandboxed: false,
      osSandbox: true,
      networkBlocked: value.networkBlocked,
      networkIsolation: expectedNetworkIsolation,
      filesystemIsolation: expectedFilesystemIsolation,
      childProcessContainment: nativeChildProcessContainment,
      ...(desktopIsolation ? { desktopIsolation } : {}),
      restrictedTokenAttached: true,
      writeRestrictedFlagSet: true,
      writeRestrictedSemanticsProven: true,
      ...(nativeChildProcessContainment === 'contained'
        ? { childProcessesContained: true }
        : {}),
    }
  }
  if (backendKind === 'codex_native_windows_unelevated') {
    const sharedProfile = readSharedProfile(value.sharedProfile)
    const expectedFilesystemIsolation = sharedProfile === 'read-only'
      ? 'acl_and_write_restricted_token_read_only'
      : sharedProfile === 'workspace-write'
        ? 'acl_and_write_restricted_token_workspace_write'
        : undefined
    const expectedNetworkIsolation = value.networkIsolation === 'environment_offline_controls'
      ? 'environment_offline_controls'
      : value.networkIsolation === 'enabled' ? 'enabled' : undefined
    const desktopIsolation = readDesktopIsolation(value.desktopIsolation)
    const nativeChildProcessContainment = readNativeChildProcessContainment(value)
    if (
      !expectedFilesystemIsolation
      || !expectedNetworkIsolation
      || value.status !== 'ready'
      || Object.hasOwn(value, 'source')
      || value.osSandbox !== true
      || value.networkBlocked !== false
      || value.filesystemIsolation !== expectedFilesystemIsolation
      || !nativeChildProcessContainment
      || value.restrictedTokenAttached !== true
      || value.writeRestrictedFlagSet !== true
      || value.writeRestrictedSemanticsProven !== true
      || (value.desktopIsolation !== undefined && !desktopIsolation)
    ) return undefined
    return {
      profile: 'windows-os-sandbox',
      sharedProfile,
      backendKind: 'codex_native_windows_unelevated',
      status: 'ready',
      canFallbackToUnsandboxed: false,
      osSandbox: true,
      networkBlocked: false,
      networkIsolation: expectedNetworkIsolation,
      filesystemIsolation: expectedFilesystemIsolation,
      childProcessContainment: nativeChildProcessContainment,
      ...(desktopIsolation ? { desktopIsolation } : {}),
      restrictedTokenAttached: true,
      writeRestrictedFlagSet: true,
      writeRestrictedSemanticsProven: true,
      ...(nativeChildProcessContainment === 'contained'
        ? { childProcessesContained: true }
        : {}),
    }
  }
  const filesystemIsolation = downgradeLegacyFilesystemIsolation(
    backendKind,
    readFilesystemIsolation(value.filesystemIsolation),
  )
  if (filesystemIsolation && !isWindowsSandboxFilesystemIsolation(filesystemIsolation)) {
    return undefined
  }
  const childProcessContainment = readChildProcessContainment(value.childProcessContainment)
  // Replay-only legacy write confinement and child containment are what this
  // historical `osSandbox` tuple asserted. Current native projections returned
  // above do not enter this compatibility branch.
  const osSandbox = isRetiredConfirmedOsSandboxBackendKind(backendKind)
    && value.status === 'ready'
    && isConfinedWriteFilesystemIsolation(filesystemIsolation)
    && childProcessContainment === 'contained'
  if (
    value.networkBlocked !== false
    || value.osSandbox !== osSandbox
    || (osSandbox && value.networkIsolation !== 'unavailable')
  ) {
    return undefined
  }
  return {
    profile: 'windows-os-sandbox',
    ...(readSharedProfile(value.sharedProfile) ? { sharedProfile: readSharedProfile(value.sharedProfile) } : {}),
    ...(backendKind ? { backendKind } : {}),
    ...(backendKind === 'write_restricted_capability'
      ? { status: 'unavailable' as const }
      : status ? { status } : {}),
    ...(source ? { source } : {}),
    ...(readSafeDisplayCode(value.reasonCode) ? { reasonCode: readSafeDisplayCode(value.reasonCode) } : {}),
    canFallbackToUnsandboxed: false,
    osSandbox,
    networkBlocked: false,
    ...(value.networkIsolation === 'unavailable' ? { networkIsolation: 'unavailable' as const } : {}),
    ...(filesystemIsolation
      ? { filesystemIsolation }
      : {}),
    ...(childProcessContainment
      ? { childProcessContainment }
      : {}),
    ...optionalBoolean('restrictedTokenAttached', value.restrictedTokenAttached),
    ...optionalBoolean('writeRestrictedFlagSet', value.writeRestrictedFlagSet),
    ...optionalBoolean('writeRestrictedSemanticsProven', value.writeRestrictedSemanticsProven),
    ...optionalBoolean('filesystemWriteConfinedToIsolatedRoot', value.filesystemWriteConfinedToIsolatedRoot),
    ...optionalBoolean('childProcessesContained', value.childProcessesContained),
  }
}

function readLocalEvidenceStatus(value: unknown): CommandExecutionLocalEvidenceStatus | undefined {
  return value === 'available' || value === 'failed' ? value : undefined
}

function readCommandExecutionProcessResult(
  value: unknown,
): CommandExecutionProcessResultSummary | undefined {
  if (!isRecord(value) || typeof value.ok !== 'boolean') return undefined
  const reasonCode = readSafeDisplayCode(value.reasonCode)
  const status = normalizeRuntimeCommandResultStatus(value.status, reasonCode)
  if (!status) return undefined
  const targetProcessSpawnState = readTargetProcessSpawnState(value.targetProcessSpawnState)
  const targetProcessFinalStateKnown = typeof value.targetProcessFinalStateKnown === 'boolean'
    ? value.targetProcessFinalStateKnown
    : undefined
  if (!hasTargetFinalStateSemantics({
    status,
    targetProcessSpawnState,
    targetProcessFinalStateKnown,
  })) {
    return undefined
  }
  const exitCode = readExitCode(value.exitCode)
  return {
    ok: value.ok,
    status,
    ...(reasonCode ? { reasonCode } : {}),
    ...(targetProcessSpawnState ? { targetProcessSpawnState } : {}),
    ...(targetProcessFinalStateKnown !== undefined ? { targetProcessFinalStateKnown } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
  }
}

function readSandboxDisplayLabelsFromAttempt(
  attempt: CommandExecutionSandboxAttemptTruth | undefined,
): CommandExecutionSandboxDisplayLabels | undefined {
  if (!attempt || (attempt.schemaVersion !== 2
    && attempt.schemaVersion !== 3
    && attempt.schemaVersion !== 4
    && attempt.schemaVersion !== 5
    && attempt.schemaVersion !== 6)) {
    return undefined
  }
  const attemptRecord = attempt as CommandExecutionSandboxAttemptTruth & Record<string, unknown>
  if (attemptRecord.attemptKind === 'host_full_access_execution') {
    const backendKind = readHostFullAccessBackendKind(attemptRecord.backendKind)
    const filesystemIsolation = readFilesystemIsolation(attemptRecord.filesystemIsolation)
    const childProcessContainment = readChildProcessContainment(attemptRecord.childProcessContainment)
    if (
      attemptRecord.sharedProfile !== 'full-access'
      || !backendKind
      || backendKind === 'explicit_host_full_access'
      || attemptRecord.networkIsolation !== 'unavailable'
      || !filesystemIsolation
      || !['none_full_host_access', 'not_started', 'unknown'].includes(filesystemIsolation)
      || !childProcessContainment
      || childProcessContainment === 'unavailable'
      || (backendKind === 'host_direct_unsandboxed' && childProcessContainment === 'contained')
    ) {
      return undefined
    }
    return {
      profile: 'host-full-access',
      sharedProfile: 'full-access',
      backendKind,
      ...(attemptRecord.executionDisposition === 'unavailable'
        ? { status: 'unavailable' as const }
        : attemptRecord.targetProcessSpawnState === 'started'
          ? { status: 'ready' as const }
          : {}),
      ...(readSafeDisplayCode(attemptRecord.reasonCode)
        ? { reasonCode: readSafeDisplayCode(attemptRecord.reasonCode) }
        : {}),
      canFallbackToUnsandboxed: false,
      osSandbox: false,
      networkBlocked: false,
      networkIsolation: 'unavailable',
      filesystemIsolation,
      childProcessContainment,
    }
  }
  if (attempt.attemptKind !== 'windows_command_runner_sandbox') return undefined
  const filesystemIsolation = downgradeLegacyFilesystemIsolation(
    attempt.backendKind,
    readFilesystemIsolation(attempt.filesystemIsolation),
  )
  if (!filesystemIsolation || !isWindowsSandboxFilesystemIsolation(filesystemIsolation)) {
    return undefined
  }
  const osSandbox = (attempt.schemaVersion === 5 || attempt.schemaVersion === 6)
    && isRetiredConfirmedOsSandboxBackendKind(attempt.backendKind)
    && attempt.enforcementDisposition === 'confirmed'
    && attempt.targetProcessSpawnState === 'started'
    && attempt.networkIsolation === 'unavailable'
    && isConfinedWriteFilesystemIsolation(filesystemIsolation)
    && attempt.childProcessContainment === 'contained'
  return {
    profile: 'windows-os-sandbox',
    sharedProfile: attempt.sharedProfile,
    backendKind: attempt.backendKind,
    ...(attempt.schemaVersion === 5 || attempt.schemaVersion === 6
      ? attempt.enforcementDisposition === 'not_proven'
        && (attempt.executionDisposition === 'started' || attempt.executionDisposition === 'backgrounded')
        ? {}
        : { status: osSandbox ? 'ready' as const : 'unavailable' as const }
      : {
          status: attempt.executionDisposition === 'unavailable'
            || attempt.targetProcessSpawnState === 'not_started'
            ? 'unavailable' as const
            : 'ready' as const,
        }),
    ...(attempt.reasonCode ? { reasonCode: attempt.reasonCode } : {}),
    canFallbackToUnsandboxed: false,
    osSandbox,
    networkBlocked: false,
    networkIsolation: attempt.networkIsolation,
    filesystemIsolation,
    childProcessContainment: attempt.childProcessContainment,
    ...(filesystemIsolation === 'authorized_roots_readable_write_restricted'
      ? { filesystemWriteConfinedToIsolatedRoot: true }
      : {}),
    ...(attempt.childProcessContainment === 'contained'
      ? { childProcessesContained: true }
      : {}),
  }
}

function readHostFullAccessBackendKind(
  value: unknown,
): CommandExecutionSandboxDisplayLabels['backendKind'] | undefined {
  return value === 'host_broker_unsandboxed'
    || value === 'host_direct_unsandboxed'
    || value === 'explicit_host_full_access'
    ? value
    : undefined
}

function readWindowsSandboxBackendKind(
  value: unknown,
): CommandExecutionSandboxDisplayLabels['backendKind'] | undefined {
  return value === 'codex_native_windows_elevated'
    || value === 'codex_native_windows_unelevated'
    || value === 'windows_restricted_token_write_restricted'
    || value === 'write_restricted_capability'
    || value === 'windows_restricted_token_job_acl'
    || value === 'unavailable'
    ? value
    : undefined
}

function isRetiredConfirmedOsSandboxBackendKind(
  value: unknown,
): value is 'windows_restricted_token_write_restricted' {
  return value === 'windows_restricted_token_write_restricted'
}

/**
 * The `authorized_roots_readable_*` labels claim reads are confined to the
 * Host-authorized roots. No backend HBS currently ships delivers that.
 *
 * `WRITE_RESTRICTED` applies the restricting SID check to write access only,
 * and the token is derived from the Host user's own token, so the target reads
 * whatever that user can read. The native smoke's escape-negative gate asserts
 * exactly this: a junction read out of the workspace succeeds while the write
 * beside it is denied. Explicit deny ACEs cover the Host-pinned protected
 * paths and nothing beyond them, so credentials outside the workspace -- SSH
 * keys, cloud tokens -- stay readable.
 *
 * Write confinement is real and is what these labels may claim.
 */
/**
 * True when the label asserts confined writes, whatever it says about reads.
 * `osSandbox` is a claim about the confinement the kernel actually enforces,
 * so it must not be gated on a read-confinement label no backend can earn.
 */
function isConfinedWriteFilesystemIsolation(
  value: CommandExecutionSandboxDisplayLabels['filesystemIsolation'] | undefined,
): boolean {
  return value === 'authorized_roots_readable_write_restricted'
    || value === 'authorized_roots_readable_workspace_write'
    || value === 'host_readable_write_restricted'
    || value === 'host_readable_workspace_write'
    || value === 'acl_and_write_restricted_token_read_only'
    || value === 'acl_and_write_restricted_token_workspace_write'
}

function isWindowsSandboxFilesystemIsolation(
  value: CommandExecutionSandboxDisplayLabels['filesystemIsolation'],
): boolean {
  return value === 'authorized_roots_readable_write_restricted'
    || value === 'authorized_roots_readable_workspace_write'
    || value === 'host_readable_write_restricted'
    || value === 'host_readable_workspace_write'
    || value === 'acl_and_write_restricted_token_read_only'
    || value === 'acl_and_write_restricted_token_workspace_write'
    || value === 'not_started'
    || value === 'unknown'
    || value === 'unavailable'
}

function downgradeLegacyFilesystemIsolation(
  backendKind: CommandExecutionSandboxDisplayLabels['backendKind'] | undefined,
  filesystemIsolation: CommandExecutionSandboxDisplayLabels['filesystemIsolation'] | undefined,
): CommandExecutionSandboxDisplayLabels['filesystemIsolation'] | undefined {
  if (backendKind !== 'write_restricted_capability'
    && backendKind !== 'windows_restricted_token_write_restricted') {
    return filesystemIsolation
  }
  if (filesystemIsolation === 'authorized_roots_readable_write_restricted') {
    return 'host_readable_write_restricted'
  }
  if (filesystemIsolation === 'authorized_roots_readable_workspace_write') {
    return 'host_readable_workspace_write'
  }
  return filesystemIsolation
}

function readSharedProfile(value: unknown): CommandExecutionSandboxDisplayLabels['sharedProfile'] | undefined {
  return value === 'read-only' || value === 'workspace-write' || value === 'full-access'
    ? value
    : undefined
}

function readFilesystemIsolation(value: unknown): CommandExecutionSandboxDisplayLabels['filesystemIsolation'] | undefined {
  // Historical v1/v2 display labels are replayed as historical labels. They
  // are deliberately not upgraded to the current authorized-root proof.
  if (value === 'workspace_read_only') return 'host_readable_write_restricted'
  if (value === 'workspace_write') return 'host_readable_workspace_write'
  return value === 'hbs_host_policy_read_only'
    || value === 'hbs_host_policy_workspace_write'
    || value === 'authorized_roots_readable_write_restricted'
    || value === 'authorized_roots_readable_workspace_write'
    || value === 'host_readable_write_restricted'
    || value === 'host_readable_workspace_write'
    || value === 'acl_and_write_restricted_token_read_only'
    || value === 'acl_and_write_restricted_token_workspace_write'
    || value === 'none_full_host_access'
    || value === 'not_started'
    || value === 'unknown'
    || value === 'unavailable'
    ? value
    : undefined
}

function readChildProcessContainment(value: unknown): CommandExecutionSandboxDisplayLabels['childProcessContainment'] | undefined {
  return value === 'contained' || value === 'not_started' || value === 'unknown' || value === 'unavailable'
    ? value
    : undefined
}

function readNativeChildProcessContainment(
  value: Readonly<Record<string, unknown>>,
): 'contained' | 'unknown' | undefined {
  if (
    value.childProcessContainment === 'contained'
    && value.childProcessesContained === true
  ) return 'contained'
  if (
    value.childProcessContainment === 'unknown'
    && value.childProcessesContained === undefined
  ) return 'unknown'
  return undefined
}

function readDesktopIsolation(value: unknown): CommandExecutionSandboxDisplayLabels['desktopIsolation'] | undefined {
  return value === 'private_desktop' || value === 'interactive_default_desktop'
    ? value
    : undefined
}

function optionalBoolean<K extends keyof CommandExecutionSandboxDisplayLabels>(
  key: K,
  value: unknown,
): Partial<Pick<CommandExecutionSandboxDisplayLabels, K>> {
  const bool = readBoolean(value)
  return bool === undefined ? {} : { [key]: bool } as Partial<Pick<CommandExecutionSandboxDisplayLabels, K>>
}

function normalizeCommandExecutionResultStatus(
  capabilityName: CommandExecutionResultCapabilityName,
  status: unknown,
  reasonCode?: unknown,
): CommandExecutionTypedRunnerStatus | null {
  return capabilityName === 'run_command'
    ? normalizeRuntimeCommandResultStatus(status, reasonCode)
    : normalizeDirectExecCommandResultStatus(status)
}

export function normalizeRuntimeCommandResultStatus(
  status: unknown,
  reasonCode?: unknown,
): RuntimeCommandResultStatus | null {
  if (
    status === 'completed'
    || status === 'blocked'
    || status === 'failed'
    || status === 'backgrounded'
    || status === 'unavailable'
    || status === 'orphaned_unconfirmed'
  ) {
    return status
  }
  if (status === 'timeout' || status === 'timed_out' || reasonCode === 'runtime_command_timeout') {
    return 'timeout'
  }
  return null
}

export function normalizeDirectExecCommandResultStatus(
  status: unknown,
): DirectExecCommandResultStatus | null {
  if (
    status === 'completed'
    || status === 'blocked'
    || status === 'failed'
    || status === 'timeout'
    || status === 'unavailable'
  ) {
    return status
  }
  return null
}

export function commandExecutionSourceStatusFromRuntimeStatus(
  status: RuntimeCommandResultStatus,
): CommandExecutionSourceStatus {
  switch (status) {
    case 'completed':
      return 'completed'
    case 'failed':
      return 'failed'
    case 'blocked':
      return 'policy_blocked'
    case 'backgrounded':
      return 'backgrounded'
    case 'timeout':
    case 'timed_out':
      return 'timeout'
    case 'unavailable':
      return 'unavailable'
    case 'orphaned_unconfirmed':
      return 'orphaned_unconfirmed'
  }
}

export function commandExecutionSourceStatusFromDirectExecStatus(
  status: DirectExecCommandResultStatus,
): CommandExecutionSourceStatus {
  switch (status) {
    case 'completed':
      return 'completed'
    case 'failed':
      return 'failed'
    case 'blocked':
      return 'policy_blocked'
    case 'timeout':
      return 'timeout'
    case 'unavailable':
      return 'unavailable'
  }
}

export function getCommandExecutionDefaultFailureReasonCode(
  capabilityName: string,
): string | null {
  return isCommandExecutionResultCapabilityName(capabilityName)
    ? COMMAND_FAILURE_REASON_CODES[capabilityName]
    : null
}

export function resolveCommandExecutionLegacyFailureProjection(input: {
  capabilityName: string
  status: unknown
  reasonCode?: unknown
}): CommandExecutionLegacyFailureProjection | null {
  if (!isCommandExecutionResultCapabilityName(input.capabilityName)) {
    return null
  }
  const sourceStatus = input.capabilityName === 'run_command'
    ? normalizeRuntimeCommandResultStatus(input.status, input.reasonCode)
    : normalizeDirectExecCommandResultStatus(input.status)
  if (!sourceStatus) {
    return null
  }
  return {
    sourceStatus,
    topLevelStatus: sourceStatus === 'blocked' ? 'blocked' : 'failed',
  }
}

export function buildCommandExecutionTypedRunnerResultProjection(input: {
  capabilityName: string
  result: unknown
}): CommandExecutionTypedRunnerResultProjection | null {
  if (!isCommandExecutionResultCapabilityName(input.capabilityName) || !isRecord(input.result)) {
    return null
  }
  if (typeof input.result.ok !== 'boolean') {
    return null
  }
  const reasonCode = typeof input.result.reasonCode === 'string'
    ? input.result.reasonCode
    : undefined
  const status = normalizeCommandExecutionResultStatus(
    input.capabilityName,
    input.result.status,
    reasonCode,
  )
  if (!status) {
    return null
  }
  const runnerKind = getCommandExecutionResultRunnerKind(input.capabilityName)
  if (!runnerKind) {
    return null
  }
  const exitCode = readExitCode(input.result.exitCode)
  const signal = readSignal(input.result.signal)
  const targetProcessSpawnState = readTargetProcessSpawnState(input.result.targetProcessSpawnState)
  const targetProcessFinalStateKnown = typeof input.result.targetProcessFinalStateKnown === 'boolean'
    ? input.result.targetProcessFinalStateKnown
    : undefined
  if (!hasTargetFinalStateSemantics({
    status,
    targetProcessSpawnState,
    targetProcessFinalStateKnown,
  })) {
    return null
  }
  const semantics = classifyCommandExecutionSemantics({
    capabilityName: input.capabilityName,
    status: input.result.status,
    ok: input.result.ok,
    exitCode,
    reasonCode,
    normalizedArgv: input.result.normalizedArgv,
    normalizedCommand: input.result.normalizedCommand,
    templateId: input.result.templateId,
  })
  const lifecycleAuditLabels = readLifecycleAuditLabels(input.result.lifecycleAuditLabels)
  const parsedSandboxAttempt = parseCommandExecutionSandboxAttemptTruth(input.result.sandboxAttempt)
  const sandboxAttempt = parsedSandboxAttempt
    && parsedSandboxAttempt.capabilityName === input.capabilityName
    && parsedSandboxAttempt.runnerKind === runnerKind
    && sandboxAttemptMatchesTargetState(parsedSandboxAttempt, targetProcessSpawnState)
    ? parsedSandboxAttempt
    : undefined
  const sandboxDisplayLabels = readSandboxDisplayLabelsFromAttempt(sandboxAttempt)
    ?? readSandboxDisplayLabels(input.result.sandbox)
  const localEvidenceStatus = readLocalEvidenceStatus(input.result.localEvidenceStatus)
  const processResult = readCommandExecutionProcessResult(input.result.processResult)
  if (
    (input.result.localEvidenceStatus !== undefined && !localEvidenceStatus)
    || (localEvidenceStatus === 'failed' && !processResult)
    || (localEvidenceStatus !== 'failed' && input.result.processResult !== undefined)
  ) {
    return null
  }
  return {
    schemaVersion: COMMAND_EXECUTION_TYPED_RUNNER_RESULT_SCHEMA_VERSION,
    capabilityName: input.capabilityName,
    runnerKind,
    ok: input.result.ok,
    status,
    ...(targetProcessSpawnState ? { targetProcessSpawnState } : {}),
    ...(targetProcessFinalStateKnown !== undefined ? { targetProcessFinalStateKnown } : {}),
    ...(reasonCode !== undefined ? { reasonCode } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(signal !== undefined ? { signal } : {}),
    semanticStatus: semantics.semanticStatus,
    semanticReasonCode: semantics.semanticReasonCode,
    ...(lifecycleAuditLabels ? { lifecycleAuditLabels } : {}),
    ...(sandboxDisplayLabels ? { sandboxDisplayLabels } : {}),
    ...(sandboxAttempt ? { sandboxAttempt } : {}),
    ...(localEvidenceStatus ? { localEvidenceStatus } : {}),
    ...(processResult ? { processResult } : {}),
  }
}

export function parseCommandExecutionTypedRunnerResultProjection(input: {
  capabilityName: string
  value: unknown
}): CommandExecutionTypedRunnerResultProjection | null {
  if (!isCommandExecutionResultCapabilityName(input.capabilityName) || !isRecord(input.value)) {
    return null
  }
  if (
    (input.value.schemaVersion !== COMMAND_EXECUTION_TYPED_RUNNER_RESULT_SCHEMA_VERSION
      && input.value.schemaVersion !== LEGACY_COMMAND_EXECUTION_TYPED_RUNNER_RESULT_SCHEMA_VERSION)
    || input.value.capabilityName !== input.capabilityName
    || typeof input.value.ok !== 'boolean'
  ) {
    return null
  }
  const runnerKind = getCommandExecutionResultRunnerKind(input.capabilityName)
  if (!runnerKind || input.value.runnerKind !== runnerKind) {
    return null
  }
  const reasonCode = typeof input.value.reasonCode === 'string'
    ? input.value.reasonCode
    : undefined
  const status = normalizeCommandExecutionResultStatus(input.capabilityName, input.value.status, reasonCode)
  if (!status) {
    return null
  }
  if (
    input.value.targetProcessSpawnState !== undefined
    && !readTargetProcessSpawnState(input.value.targetProcessSpawnState)
  ) {
    return null
  }
  if (
    input.value.targetProcessFinalStateKnown !== undefined
    && typeof input.value.targetProcessFinalStateKnown !== 'boolean'
  ) {
    return null
  }
  const exitCode = readExitCode(input.value.exitCode)
  const signal = readSignal(input.value.signal)
  const targetProcessSpawnState = readTargetProcessSpawnState(input.value.targetProcessSpawnState)
  const targetProcessFinalStateKnown = typeof input.value.targetProcessFinalStateKnown === 'boolean'
    ? input.value.targetProcessFinalStateKnown
    : undefined
  if (!hasTargetFinalStateSemantics({
    status,
    targetProcessSpawnState,
    targetProcessFinalStateKnown,
  })) {
    return null
  }
  const semanticPair = readSemanticPair({
    semanticStatus: input.value.semanticStatus,
    semanticReasonCode: input.value.semanticReasonCode,
  })
  const lifecycleAuditLabels = readLifecycleAuditLabels(input.value.lifecycleAuditLabels)
  const sandboxDisplayLabels = parseCommandExecutionSandboxDisplayLabels(input.value.sandboxDisplayLabels)
  const sandboxAttempt = parseCommandExecutionSandboxAttemptTruth(input.value.sandboxAttempt)
  const localEvidenceStatus = readLocalEvidenceStatus(input.value.localEvidenceStatus)
  const processResult = readCommandExecutionProcessResult(input.value.processResult)
  if (
    'sandboxAttempt' in input.value
    && (
      !sandboxAttempt
      || sandboxAttempt.capabilityName !== input.capabilityName
      || sandboxAttempt.runnerKind !== runnerKind
      || !sandboxAttemptMatchesTargetState(sandboxAttempt, targetProcessSpawnState)
    )
  ) {
    return null
  }
  if (
    (input.value.localEvidenceStatus !== undefined && !localEvidenceStatus)
    || (localEvidenceStatus === 'failed' && !processResult)
    || (localEvidenceStatus !== 'failed' && input.value.processResult !== undefined)
  ) {
    return null
  }
  return {
    schemaVersion: COMMAND_EXECUTION_TYPED_RUNNER_RESULT_SCHEMA_VERSION,
    capabilityName: input.capabilityName,
    runnerKind,
    ok: input.value.ok,
    status,
    ...(targetProcessSpawnState ? { targetProcessSpawnState } : {}),
    ...(targetProcessFinalStateKnown !== undefined ? { targetProcessFinalStateKnown } : {}),
    ...(reasonCode !== undefined ? { reasonCode } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(signal !== undefined ? { signal } : {}),
    ...(semanticPair ?? {}),
    ...(lifecycleAuditLabels ? { lifecycleAuditLabels } : {}),
    ...(sandboxDisplayLabels ? { sandboxDisplayLabels } : {}),
    ...(sandboxAttempt ? { sandboxAttempt } : {}),
    ...(localEvidenceStatus ? { localEvidenceStatus } : {}),
    ...(processResult ? { processResult } : {}),
  }
}

function sandboxAttemptMatchesTargetState(
  attempt: CommandExecutionSandboxAttemptTruth,
  targetProcessSpawnState: CommandExecutionTargetProcessSpawnState | undefined,
): boolean {
  const attemptRecord = attempt as CommandExecutionSandboxAttemptTruth & Record<string, unknown>
  return (
    attemptRecord.attemptKind !== 'windows_command_runner_sandbox'
    && attemptRecord.attemptKind !== 'host_full_access_execution'
  ) || attemptRecord.targetProcessSpawnState === targetProcessSpawnState
}
