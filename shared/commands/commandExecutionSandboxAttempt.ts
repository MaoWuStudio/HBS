// SPDX-License-Identifier: MPL-2.0
import type { CommandSandboxCapabilityProfile } from './commandExecutionContract'
import {
  isCommandSandboxCapabilityProfile,
} from './commandSandboxProfile'
export type {
  CommandExecutionTemporaryLayoutCleanupTruth,
} from './commandExecutionSandboxAttemptRetired'
import {
  WINDOWS_COMMAND_RUNNER_SANDBOX_DESCRIPTORS,
  hasExactObjectKeys,
  isLegacyHostReadableFilesystemIsolation,
  isPlainDataRecordWithAllowedKeys,
  isReadOnlyReadableFilesystemIsolation,
  isRecord,
  isRuntimeCommandLegacySandboxIneligibleReasonCode,
  isSafeReasonCode,
  isWorkspaceWriteReadableFilesystemIsolation,
  isWriteRestrictedCapabilityBackend,
  normalizeHelperIdentityRef,
  normalizeReadRootSetRef,
  parseChildProcessContainment,
  parseDisposition,
  parseEligibility,
  parseFilesystemIsolation,
  parseLegacyFilesystemIsolation,
  parseProcessSpawnState,
  parseProductionWorkspaceWriteFilesystemIsolation,
  parseSecurityMutationOperations,
  parseSecurityRecoveryReceipt,
  parseSecurityRestoreReceipt,
  parseWriteRestrictedFilesystemIsolation,
  parseWindowsCommandRunnerKind,
  parseWorkspaceWriteFilesystemIsolation,
  type CommandExecutionSandboxSecurityMutationOperation,
  type CommandExecutionTemporaryLayoutCleanupTruth,
  type RuntimeCommandLegacySandboxIneligibleReasonCode,
  type WindowsCommandRunnerKind,
  type WindowsCommandSandboxCapabilityProfile,
  type WindowsGenericArgvSandboxEligibilityTruth,
  type WindowsOsSandboxSecurityRecoveryReceipt,
  type WindowsOsSandboxSecurityRestoreReceipt,
} from './commandExecutionSandboxAttemptRetired'

export type CommandExecutionSandboxAttemptDisposition =
  | 'not_started'
  | 'started'
  | 'backgrounded'
  | 'completed'
  | 'failed'
  | 'timeout'
  | 'unavailable'
  | 'unknown'

export type CommandExecutionSandboxProcessSpawnState =
  | 'not_started'
  | 'started'
  | 'unknown'

export type CommandExecutionSandboxEnforcementDisposition = 'confirmed' | 'not_proven'

type LegacyWindowsCommandRunnerSandboxAttemptTruth = {
  [RunnerKind in WindowsCommandRunnerKind]: {
    schemaVersion: 1
    capabilityName: typeof WINDOWS_COMMAND_RUNNER_SANDBOX_DESCRIPTORS[RunnerKind]['capabilityName']
    runnerKind: RunnerKind
    attemptKind: 'windows_command_runner_sandbox'
    sandboxRequested: true
    sandboxProfile: typeof WINDOWS_COMMAND_RUNNER_SANDBOX_DESCRIPTORS[RunnerKind]['sandboxProfile']
    executionDisposition: CommandExecutionSandboxAttemptDisposition
    helperProcessSpawnState: CommandExecutionSandboxProcessSpawnState
    targetProcessSpawnState: CommandExecutionSandboxProcessSpawnState
    networkPolicy: 'not_enforced'
    canFallbackToUnsandboxed: false
    reasonCode?: string
  }
}[WindowsCommandRunnerKind]

type LegacyV2WindowsCommandRunnerSandboxAttemptTruth = {
  [RunnerKind in WindowsCommandRunnerKind]: {
    schemaVersion: 2
    capabilityName: typeof WINDOWS_COMMAND_RUNNER_SANDBOX_DESCRIPTORS[RunnerKind]['capabilityName']
    runnerKind: RunnerKind
    attemptKind: 'windows_command_runner_sandbox'
    sandboxRequested: true
    sandboxProfile: typeof WINDOWS_COMMAND_RUNNER_SANDBOX_DESCRIPTORS[RunnerKind]['sandboxProfile']
    sharedProfile: WindowsCommandSandboxCapabilityProfile
    backendKind: 'windows_restricted_token_job_acl' | 'unavailable'
    filesystemIsolation: 'workspace_read_only' | 'not_started' | 'unknown' | 'unavailable'
    networkIsolation: 'unavailable'
    childProcessContainment: 'contained' | 'not_started' | 'unknown' | 'unavailable'
    executionDisposition: CommandExecutionSandboxAttemptDisposition
    helperProcessSpawnState: CommandExecutionSandboxProcessSpawnState
    targetProcessSpawnState: CommandExecutionSandboxProcessSpawnState
    networkPolicy: 'not_enforced'
    canFallbackToUnsandboxed: false
    helperIdentityRef?: string
    reasonCode?: string
  }
}[WindowsCommandRunnerKind]

type WindowsCommandRunnerSandboxAttemptTruth = {
  [RunnerKind in WindowsCommandRunnerKind]: {
    schemaVersion: 3
    capabilityName: typeof WINDOWS_COMMAND_RUNNER_SANDBOX_DESCRIPTORS[RunnerKind]['capabilityName']
    runnerKind: RunnerKind
    attemptKind: 'windows_command_runner_sandbox'
    sandboxRequested: true
    sandboxProfile: typeof WINDOWS_COMMAND_RUNNER_SANDBOX_DESCRIPTORS[RunnerKind]['sandboxProfile']
    sharedProfile: WindowsCommandSandboxCapabilityProfile
    backendKind: 'windows_restricted_token_job_acl' | 'unavailable'
    filesystemIsolation: 'host_readable_write_restricted' | 'not_started' | 'unknown' | 'unavailable'
    networkIsolation: 'unavailable'
    childProcessContainment: 'contained' | 'not_started' | 'unknown' | 'unavailable'
    executionDisposition: CommandExecutionSandboxAttemptDisposition
    helperProcessSpawnState: CommandExecutionSandboxProcessSpawnState
    targetProcessSpawnState: CommandExecutionSandboxProcessSpawnState
    networkPolicy: 'not_enforced'
    canFallbackToUnsandboxed: false
    temporaryLayoutCleanup: CommandExecutionTemporaryLayoutCleanupTruth
    helperIdentityRef?: string
    securityRecovery?: WindowsOsSandboxSecurityRecoveryReceipt
    reasonCode?: string
  }
}[WindowsCommandRunnerKind]

/** Replay-only schema-v5 truth from the retired Windows OS isolation backend. */
type WindowsWriteRestrictedCommandRunnerSandboxAttemptTruth = {
  [RunnerKind in WindowsCommandRunnerKind]: {
    schemaVersion: 5
    capabilityName: typeof WINDOWS_COMMAND_RUNNER_SANDBOX_DESCRIPTORS[RunnerKind]['capabilityName']
    runnerKind: RunnerKind
    attemptKind: 'windows_command_runner_sandbox'
    sandboxRequested: true
    sandboxProfile: typeof WINDOWS_COMMAND_RUNNER_SANDBOX_DESCRIPTORS[RunnerKind]['sandboxProfile']
    sharedProfile: WindowsCommandSandboxCapabilityProfile
    backendKind: 'windows_restricted_token_write_restricted' | 'write_restricted_capability' | 'unavailable'
    enforcementDisposition: CommandExecutionSandboxEnforcementDisposition
    filesystemIsolation:
      | 'authorized_roots_readable_write_restricted'
      | 'authorized_roots_readable_workspace_write'
      /** Legacy schema-v5 replay values. */
      | 'host_readable_write_restricted'
      | 'host_readable_workspace_write'
      | 'not_started'
      | 'unknown'
      | 'unavailable'
    networkIsolation: 'unavailable'
    childProcessContainment: 'contained' | 'not_started' | 'unknown' | 'unavailable'
    executionDisposition: CommandExecutionSandboxAttemptDisposition
    helperProcessSpawnState: CommandExecutionSandboxProcessSpawnState
    targetProcessSpawnState: CommandExecutionSandboxProcessSpawnState
    networkPolicy: 'not_enforced'
    canFallbackToUnsandboxed: false
    temporaryLayoutCleanup: CommandExecutionTemporaryLayoutCleanupTruth
    /** Opaque Host-derived digest of identity-pinned read authorities. */
    readRootSetRef?: string
    helperIdentityRef?: string
    securityMutationOperations?: CommandExecutionSandboxSecurityMutationOperation[]
    securityRestore?: WindowsOsSandboxSecurityRestoreReceipt
    securityRecovery?: WindowsOsSandboxSecurityRecoveryReceipt
    reasonCode?: string
  }
}[WindowsCommandRunnerKind]

type RetiredWindowsWriteRestrictedBackendKind =
  | 'windows_restricted_token_write_restricted'
  | 'unavailable'

export type RuntimeWorkspaceWriteAuthorityDisposition =
  | 'cancelled'
  | 'consumed'
  | 'expired'
  | 'not_issued'
  | 'rejected'

export type RuntimeWorkspaceWriteWritebackDisposition =
  | 'not_started'
  | 'rejected'
  | 'committed'
  | 'unknown'

export type RuntimeWorkspaceWriteOperation = 'create' | 'replace'

export type RuntimeWorkspaceWriteSandboxAttemptBinding = {
  attemptId: string
  writeScopeRef?: string
  candidateRef?: string
  authorityDisposition: RuntimeWorkspaceWriteAuthorityDisposition
  writebackDisposition: RuntimeWorkspaceWriteWritebackDisposition
  operation: RuntimeWorkspaceWriteOperation
  nativeReceiptRef?: string
}

/**
 * Durable public truth for the registered workspace-write pipeline. References
 * are deliberately opaque, non-secret identifiers. Tokens, paths, argv,
 * content, and unscoped content digests are not part of this schema.
 */
type RegisteredWorkspaceWriteSandboxAttemptTruth = {
  schemaVersion: 4
  capabilityName: 'run_workspace_command'
  runnerKind: 'registered_workspace_command'
  attemptKind: 'windows_command_runner_sandbox'
  sandboxRequested: true
  sandboxProfile: 'windows_os_sandbox_registered_argv'
  sharedProfile: 'workspace-write'
  backendKind: 'windows_restricted_token_job_acl'
  filesystemIsolation: 'host_readable_workspace_write' | 'not_started' | 'unknown'
  networkIsolation: 'unavailable'
  childProcessContainment: 'contained' | 'not_started' | 'unknown'
  executionDisposition: CommandExecutionSandboxAttemptDisposition
  helperProcessSpawnState: CommandExecutionSandboxProcessSpawnState
  targetProcessSpawnState: CommandExecutionSandboxProcessSpawnState
  networkPolicy: 'not_enforced'
  canFallbackToUnsandboxed: false
  temporaryLayoutCleanup: CommandExecutionTemporaryLayoutCleanupTruth
  helperIdentityRef?: string
  reasonCode?: string
} & RuntimeWorkspaceWriteSandboxAttemptBinding

/** Replay-only schema-v6 truth from the retired Windows OS isolation backend. */
type RegisteredWorkspaceWriteProductionSandboxAttemptTruth = {
  schemaVersion: 6
  capabilityName: 'run_workspace_command'
  runnerKind: 'registered_workspace_command'
  attemptKind: 'windows_command_runner_sandbox'
  sandboxRequested: true
  sandboxProfile: 'windows_os_sandbox_registered_argv'
  sharedProfile: 'workspace-write'
  backendKind: 'windows_restricted_token_write_restricted' | 'write_restricted_capability' | 'unavailable'
  enforcementDisposition: CommandExecutionSandboxEnforcementDisposition
  filesystemIsolation:
    | 'authorized_roots_readable_workspace_write'
    /** Legacy schema-v6 replay value. */
    | 'host_readable_workspace_write'
    | 'not_started'
    | 'unknown'
    | 'unavailable'
  networkIsolation: 'unavailable'
  childProcessContainment: 'contained' | 'not_started' | 'unknown' | 'unavailable'
  executionDisposition: CommandExecutionSandboxAttemptDisposition
  helperProcessSpawnState: CommandExecutionSandboxProcessSpawnState
  targetProcessSpawnState: CommandExecutionSandboxProcessSpawnState
  networkPolicy: 'not_enforced'
  canFallbackToUnsandboxed: false
  temporaryLayoutCleanup: CommandExecutionTemporaryLayoutCleanupTruth
  /** Opaque Host-derived digest; canonical paths never enter durable facts. */
  readRootSetRef?: string
  helperIdentityRef?: string
  securityMutationOperations?: CommandExecutionSandboxSecurityMutationOperation[]
  securityRestore?: WindowsOsSandboxSecurityRestoreReceipt
  securityRecovery?: WindowsOsSandboxSecurityRecoveryReceipt
  reasonCode?: string
} & RuntimeWorkspaceWriteSandboxAttemptBinding

export type HostFullAccessSandboxAttemptTruth = {
  schemaVersion: 2
  capabilityName: 'run_command'
  runnerKind: 'general_run_command'
  attemptKind: 'host_full_access_execution'
  sandboxRequested: false
  sandboxProfile: 'none_full_host_access'
  sharedProfile: 'full-access'
  backendKind: 'host_broker_unsandboxed' | 'host_direct_unsandboxed'
  filesystemIsolation: 'none_full_host_access' | 'not_started' | 'unknown'
  networkIsolation: 'unavailable'
  childProcessContainment: 'contained' | 'not_started' | 'unknown'
  executionDisposition: CommandExecutionSandboxAttemptDisposition
  targetProcessSpawnState: CommandExecutionSandboxProcessSpawnState
  networkPolicy: 'not_enforced'
  canFallbackToUnsandboxed: false
  reasonCode?: string
}

export type CommandExecutionSandboxAttemptTruth =
  | {
      schemaVersion: 1
      capabilityName: 'run_command'
      runnerKind: 'general_run_command'
      attemptKind: 'default_host_shell'
      sandboxRequested: false
      sandboxProfile: 'none_unsandboxed_host'
      executionDisposition: CommandExecutionSandboxAttemptDisposition
      canFallbackToUnsandboxed: false
    }
  | {
      schemaVersion: 1
      capabilityName: 'run_command'
      runnerKind: 'general_run_command'
      attemptKind: 'windows_generic_argv_sandbox'
      sandboxRequested: true
      sandboxProfile: 'windows_os_sandbox_generic_argv'
      eligibility:
        | { status: 'eligible' }
        | { status: 'ineligible'; reasonCode: RuntimeCommandLegacySandboxIneligibleReasonCode }
      executionDisposition: CommandExecutionSandboxAttemptDisposition
      helperInvoked: boolean
      canFallbackToUnsandboxed: false
      reasonCode?: string
    }
  | {
      schemaVersion: 1
      capabilityName: 'run_command'
      runnerKind: 'general_run_command'
      attemptKind: 'future_windows_generic_argv_sandbox'
      sandboxRequested: true
      sandboxProfile: 'windows_os_sandbox_generic_argv'
      eligibility:
        | { status: 'eligible' }
        | { status: 'ineligible'; reasonCode: RuntimeCommandLegacySandboxIneligibleReasonCode }
      executionDisposition: 'not_started'
      helperInvoked: false
      canFallbackToUnsandboxed: false
    }
  | LegacyWindowsCommandRunnerSandboxAttemptTruth
  | LegacyV2WindowsCommandRunnerSandboxAttemptTruth
  | WindowsCommandRunnerSandboxAttemptTruth
  | WindowsWriteRestrictedCommandRunnerSandboxAttemptTruth
  | RegisteredWorkspaceWriteSandboxAttemptTruth
  | RegisteredWorkspaceWriteProductionSandboxAttemptTruth
  | HostFullAccessSandboxAttemptTruth

export function buildHostFullAccessSandboxAttemptTruth(input: {
  backendKind: HostFullAccessSandboxAttemptTruth['backendKind']
  executionDisposition: CommandExecutionSandboxAttemptDisposition
  targetProcessSpawnState: CommandExecutionSandboxProcessSpawnState
  childProcessContainment: HostFullAccessSandboxAttemptTruth['childProcessContainment']
  reasonCode?: string
}): HostFullAccessSandboxAttemptTruth {
  return {
    schemaVersion: 2,
    capabilityName: 'run_command',
    runnerKind: 'general_run_command',
    attemptKind: 'host_full_access_execution',
    sandboxRequested: false,
    sandboxProfile: 'none_full_host_access',
    sharedProfile: 'full-access',
    backendKind: input.backendKind,
    filesystemIsolation: input.targetProcessSpawnState === 'not_started'
      ? 'not_started'
      : input.targetProcessSpawnState === 'unknown'
        ? 'unknown'
        : 'none_full_host_access',
    networkIsolation: 'unavailable',
    childProcessContainment: input.childProcessContainment,
    executionDisposition: input.executionDisposition,
    targetProcessSpawnState: input.targetProcessSpawnState,
    networkPolicy: 'not_enforced',
    canFallbackToUnsandboxed: false,
    ...(input.reasonCode ? { reasonCode: input.reasonCode } : {}),
  }
}

type WindowsCommandRunnerSandboxAttemptInput<RunnerKind extends WindowsCommandRunnerKind> = {
  runnerKind: RunnerKind
  executionDisposition: CommandExecutionSandboxAttemptDisposition
  helperProcessSpawnState: CommandExecutionSandboxProcessSpawnState
  targetProcessSpawnState: CommandExecutionSandboxProcessSpawnState
  sharedProfile: WindowsCommandSandboxCapabilityProfile
  filesystemIsolation?: WindowsCommandRunnerSandboxAttemptTruth['filesystemIsolation']
  childProcessContainment?: WindowsCommandRunnerSandboxAttemptTruth['childProcessContainment']
  temporaryLayoutCleanup: CommandExecutionTemporaryLayoutCleanupTruth
  helperIdentityRef?: string
  securityRecovery?: WindowsOsSandboxSecurityRecoveryReceipt
  reasonCode?: string
}

type WindowsWriteRestrictedCommandRunnerSandboxAttemptInput<RunnerKind extends WindowsCommandRunnerKind> = {
  runnerKind: RunnerKind
  sharedProfile: WindowsCommandSandboxCapabilityProfile
  backendKind: RetiredWindowsWriteRestrictedBackendKind
  enforcementDisposition: CommandExecutionSandboxEnforcementDisposition
  executionDisposition: CommandExecutionSandboxAttemptDisposition
  helperProcessSpawnState: CommandExecutionSandboxProcessSpawnState
  targetProcessSpawnState: CommandExecutionSandboxProcessSpawnState
  filesystemIsolation:
    | 'authorized_roots_readable_write_restricted'
    | 'authorized_roots_readable_workspace_write'
    | 'not_started'
    | 'unknown'
    | 'unavailable'
  childProcessContainment: WindowsWriteRestrictedCommandRunnerSandboxAttemptTruth['childProcessContainment']
  temporaryLayoutCleanup: CommandExecutionTemporaryLayoutCleanupTruth
  readRootSetRef?: string
  helperIdentityRef?: string
  securityMutationOperations?: readonly CommandExecutionSandboxSecurityMutationOperation[]
  securityRestore?: WindowsOsSandboxSecurityRestoreReceipt
  securityRecovery?: WindowsOsSandboxSecurityRecoveryReceipt
  reasonCode?: string
}

function normalizeLegacyWindowsWriteRestrictedCommandRunnerSandboxAttemptTruth<
  RunnerKind extends WindowsCommandRunnerKind,
>(
  input: Omit<WindowsWriteRestrictedCommandRunnerSandboxAttemptInput<RunnerKind>, 'backendKind' | 'filesystemIsolation'> & {
    backendKind: WindowsWriteRestrictedCommandRunnerSandboxAttemptTruth['backendKind']
    filesystemIsolation: WindowsWriteRestrictedCommandRunnerSandboxAttemptTruth['filesystemIsolation']
  },
  legacySecurityProofMissing: boolean,
  allowLegacyFilesystemIsolation: boolean,
): Extract<WindowsWriteRestrictedCommandRunnerSandboxAttemptTruth, { runnerKind: RunnerKind }> {
  const descriptor = WINDOWS_COMMAND_RUNNER_SANDBOX_DESCRIPTORS[input.runnerKind]
  const helperIdentityRef = normalizeHelperIdentityRef(input.helperIdentityRef)
  const readRootSetRef = normalizeReadRootSetRef(input.readRootSetRef)
  const temporaryLayoutCleanup = parseTemporaryLayoutCleanup(input.temporaryLayoutCleanup)
  const securityMutationOperations = input.securityMutationOperations === undefined
    ? undefined
    : parseSecurityMutationOperations(input.securityMutationOperations, input.sharedProfile)
  const securityRestore = input.securityRestore === undefined
    ? undefined
    : parseSecurityRestoreReceipt(input.securityRestore)
  const securityRecovery = input.securityRecovery === undefined
    ? undefined
    : parseSecurityRecoveryReceipt(input.securityRecovery)
  const enforcementDisposition = legacySecurityProofMissing
    ? 'not_proven' as const
    : input.enforcementDisposition
  const reasonCode = input.reasonCode === undefined
    ? undefined
    : isSafeReasonCode(input.reasonCode)
      ? input.reasonCode
      : null
  if (
    !temporaryLayoutCleanup
    || reasonCode === null
    || (isWriteRestrictedCapabilityBackend(input.backendKind) && !readRootSetRef)
    || (input.backendKind === 'unavailable' && input.readRootSetRef !== undefined)
    || (input.readRootSetRef !== undefined && !readRootSetRef)
    || (input.helperIdentityRef !== undefined && !helperIdentityRef)
    || (input.securityMutationOperations !== undefined && !securityMutationOperations)
    || (input.securityRestore !== undefined && !securityRestore)
    || (input.securityRecovery !== undefined && !securityRecovery)
    || (!allowLegacyFilesystemIsolation && input.backendKind === 'write_restricted_capability')
    || (!allowLegacyFilesystemIsolation && isLegacyHostReadableFilesystemIsolation(input.filesystemIsolation))
    || !hasWriteRestrictedEnforcementDispositionSemantics({
      ...input,
      enforcementDisposition,
    })
    || !hasWriteRestrictedAttemptStateSemantics({
      ...input,
      helperIdentityRef,
      temporaryLayoutCleanup,
    })
    || !hasWriteRestrictedSecurityMutationSemantics({
      sharedProfile: input.sharedProfile,
      backendKind: input.backendKind,
      enforcementDisposition,
      targetProcessSpawnState: input.targetProcessSpawnState,
      temporaryLayoutCleanup,
      securityMutationOperations,
      securityRestore,
      securityRecovery,
      legacySecurityProofMissing,
    })
  ) {
    throw new TypeError('runtime_write_restricted_sandbox_attempt_truth_invalid')
  }
  return {
    schemaVersion: 5,
    capabilityName: descriptor.capabilityName,
    runnerKind: input.runnerKind,
    attemptKind: 'windows_command_runner_sandbox',
    sandboxRequested: true,
    sandboxProfile: descriptor.sandboxProfile,
    sharedProfile: input.sharedProfile,
    backendKind: input.backendKind,
    enforcementDisposition,
    filesystemIsolation: input.filesystemIsolation,
    networkIsolation: 'unavailable',
    childProcessContainment: input.childProcessContainment,
    executionDisposition: input.executionDisposition,
    helperProcessSpawnState: input.helperProcessSpawnState,
    targetProcessSpawnState: input.targetProcessSpawnState,
    networkPolicy: 'not_enforced',
    canFallbackToUnsandboxed: false,
    temporaryLayoutCleanup,
    ...(readRootSetRef ? { readRootSetRef } : {}),
    ...(helperIdentityRef ? { helperIdentityRef } : {}),
    ...(securityMutationOperations ? { securityMutationOperations } : {}),
    ...(securityRestore ? { securityRestore } : {}),
    ...(securityRecovery ? { securityRecovery } : {}),
    ...(reasonCode ? { reasonCode } : {}),
  } as Extract<WindowsWriteRestrictedCommandRunnerSandboxAttemptTruth, { runnerKind: RunnerKind }>
}

type RegisteredWorkspaceWriteProductionSandboxAttemptInput = {
  backendKind: RetiredWindowsWriteRestrictedBackendKind
  enforcementDisposition: CommandExecutionSandboxEnforcementDisposition
  executionDisposition: CommandExecutionSandboxAttemptDisposition
  helperProcessSpawnState: CommandExecutionSandboxProcessSpawnState
  targetProcessSpawnState: CommandExecutionSandboxProcessSpawnState
  filesystemIsolation:
    | 'authorized_roots_readable_workspace_write'
    | 'not_started'
    | 'unknown'
    | 'unavailable'
  childProcessContainment: RegisteredWorkspaceWriteProductionSandboxAttemptTruth['childProcessContainment']
  temporaryLayoutCleanup: CommandExecutionTemporaryLayoutCleanupTruth
  readRootSetRef?: string
  helperIdentityRef?: string
  securityMutationOperations?: readonly CommandExecutionSandboxSecurityMutationOperation[]
  securityRestore?: WindowsOsSandboxSecurityRestoreReceipt
  securityRecovery?: WindowsOsSandboxSecurityRecoveryReceipt
  reasonCode?: string
  workspaceWriteTruth: RuntimeWorkspaceWriteSandboxAttemptBinding
}

function normalizeLegacyRegisteredWorkspaceWriteProductionSandboxAttemptTruth(
  input: Omit<RegisteredWorkspaceWriteProductionSandboxAttemptInput, 'backendKind' | 'filesystemIsolation'> & {
    backendKind: RegisteredWorkspaceWriteProductionSandboxAttemptTruth['backendKind']
    filesystemIsolation: RegisteredWorkspaceWriteProductionSandboxAttemptTruth['filesystemIsolation']
  },
  legacySecurityProofMissing: boolean,
  allowLegacyFilesystemIsolation: boolean,
): RegisteredWorkspaceWriteProductionSandboxAttemptTruth {
  const helperIdentityRef = normalizeHelperIdentityRef(input.helperIdentityRef)
  const readRootSetRef = normalizeReadRootSetRef(input.readRootSetRef)
  const temporaryLayoutCleanup = parseTemporaryLayoutCleanup(input.temporaryLayoutCleanup)
  const securityMutationOperations = input.securityMutationOperations === undefined
    ? undefined
    : parseSecurityMutationOperations(input.securityMutationOperations, 'workspace-write')
  const securityRestore = input.securityRestore === undefined
    ? undefined
    : parseSecurityRestoreReceipt(input.securityRestore)
  const securityRecovery = input.securityRecovery === undefined
    ? undefined
    : parseSecurityRecoveryReceipt(input.securityRecovery)
  const enforcementDisposition = legacySecurityProofMissing
    ? 'not_proven' as const
    : input.enforcementDisposition
  const reasonCode = input.reasonCode === undefined
    ? undefined
    : isSafeReasonCode(input.reasonCode)
      ? input.reasonCode
      : null
  const workspaceWriteTruth = parseRuntimeWorkspaceWriteSandboxAttemptBinding(input.workspaceWriteTruth)
  const writeRestrictedStateValid = hasWriteRestrictedAttemptStateSemantics({
    sharedProfile: 'workspace-write',
    backendKind: input.backendKind,
    executionDisposition: input.executionDisposition,
    helperProcessSpawnState: input.helperProcessSpawnState,
    targetProcessSpawnState: input.targetProcessSpawnState,
    filesystemIsolation: input.filesystemIsolation,
    childProcessContainment: input.childProcessContainment,
    temporaryLayoutCleanup: temporaryLayoutCleanup ?? input.temporaryLayoutCleanup,
    ...(helperIdentityRef ? { helperIdentityRef } : {}),
    ...(securityRecovery ? { securityRecovery } : {}),
  })
  const workspaceWriteStateValid = input.backendKind === 'unavailable'
    ? workspaceWriteTruth !== undefined
      && workspaceWriteTruth.authorityDisposition === 'not_issued'
      && workspaceWriteTruth.writebackDisposition === 'not_started'
      && workspaceWriteTruth.writeScopeRef === undefined
      && workspaceWriteTruth.candidateRef === undefined
      && workspaceWriteTruth.nativeReceiptRef === undefined
    : workspaceWriteTruth !== undefined
      && temporaryLayoutCleanup !== undefined
      && hasRegisteredWorkspaceWriteStateSemantics({
        executionDisposition: input.executionDisposition,
        helperProcessSpawnState: input.helperProcessSpawnState,
        targetProcessSpawnState: input.targetProcessSpawnState,
        filesystemIsolation: input.filesystemIsolation,
        childProcessContainment: input.childProcessContainment,
        temporaryLayoutCleanup,
        ...(helperIdentityRef ? { helperIdentityRef } : {}),
        authorityDisposition: workspaceWriteTruth.authorityDisposition,
        writebackDisposition: workspaceWriteTruth.writebackDisposition,
        writeScopeRef: workspaceWriteTruth.writeScopeRef,
        candidateRef: workspaceWriteTruth.candidateRef,
        nativeReceiptRef: workspaceWriteTruth.nativeReceiptRef,
      })
  if (
    !temporaryLayoutCleanup
    || !workspaceWriteTruth
    || reasonCode === null
    || (isWriteRestrictedCapabilityBackend(input.backendKind) && !readRootSetRef)
    || (input.backendKind === 'unavailable' && input.readRootSetRef !== undefined)
    || (input.readRootSetRef !== undefined && !readRootSetRef)
    || (input.helperIdentityRef !== undefined && !helperIdentityRef)
    || (input.securityMutationOperations !== undefined && !securityMutationOperations)
    || (input.securityRestore !== undefined && !securityRestore)
    || (input.securityRecovery !== undefined && !securityRecovery)
    || (!allowLegacyFilesystemIsolation && input.backendKind === 'write_restricted_capability')
    || (!allowLegacyFilesystemIsolation && input.filesystemIsolation === 'host_readable_workspace_write')
    || !hasWriteRestrictedEnforcementDispositionSemantics({
      ...input,
      enforcementDisposition,
    })
    || !hasWriteRestrictedSecurityMutationSemantics({
      sharedProfile: 'workspace-write',
      backendKind: input.backendKind,
      enforcementDisposition,
      targetProcessSpawnState: input.targetProcessSpawnState,
      temporaryLayoutCleanup,
      securityMutationOperations,
      securityRestore,
      securityRecovery,
      legacySecurityProofMissing,
    })
    || !writeRestrictedStateValid
    || !workspaceWriteStateValid
  ) {
    throw new TypeError('runtime_workspace_write_production_sandbox_attempt_truth_invalid')
  }
  return {
    schemaVersion: 6,
    capabilityName: 'run_workspace_command',
    runnerKind: 'registered_workspace_command',
    attemptKind: 'windows_command_runner_sandbox',
    sandboxRequested: true,
    sandboxProfile: 'windows_os_sandbox_registered_argv',
    sharedProfile: 'workspace-write',
    backendKind: input.backendKind,
    enforcementDisposition,
    filesystemIsolation: input.filesystemIsolation,
    networkIsolation: 'unavailable',
    childProcessContainment: input.childProcessContainment,
    executionDisposition: input.executionDisposition,
    helperProcessSpawnState: input.helperProcessSpawnState,
    targetProcessSpawnState: input.targetProcessSpawnState,
    networkPolicy: 'not_enforced',
    canFallbackToUnsandboxed: false,
    temporaryLayoutCleanup,
    ...(readRootSetRef ? { readRootSetRef } : {}),
    ...(helperIdentityRef ? { helperIdentityRef } : {}),
    ...(securityMutationOperations ? { securityMutationOperations } : {}),
    ...(securityRestore ? { securityRestore } : {}),
    ...(securityRecovery ? { securityRecovery } : {}),
    ...(reasonCode ? { reasonCode } : {}),
    ...workspaceWriteTruth,
  }
}

type RegisteredWorkspaceWriteSandboxAttemptInput = Omit<
  WindowsCommandRunnerSandboxAttemptInput<'registered_workspace_command'>,
  'sharedProfile' | 'filesystemIsolation'
> & {
  sharedProfile: 'workspace-write'
  filesystemIsolation?: RegisteredWorkspaceWriteSandboxAttemptTruth['filesystemIsolation']
  workspaceWriteTruth: RuntimeWorkspaceWriteSandboxAttemptBinding
}

function normalizeLegacyWindowsCommandRunnerSandboxAttemptTruth(
  input: RegisteredWorkspaceWriteSandboxAttemptInput,
): RegisteredWorkspaceWriteSandboxAttemptTruth
function normalizeLegacyWindowsCommandRunnerSandboxAttemptTruth<RunnerKind extends WindowsCommandRunnerKind>(
  input: WindowsCommandRunnerSandboxAttemptInput<RunnerKind> & { workspaceWriteTruth?: undefined },
): Extract<WindowsCommandRunnerSandboxAttemptTruth, { runnerKind: RunnerKind }>
function normalizeLegacyWindowsCommandRunnerSandboxAttemptTruth<RunnerKind extends WindowsCommandRunnerKind>(
  input: Omit<WindowsCommandRunnerSandboxAttemptInput<RunnerKind>, 'filesystemIsolation'> & {
    filesystemIsolation?: WindowsCommandRunnerSandboxAttemptTruth['filesystemIsolation']
      | RegisteredWorkspaceWriteSandboxAttemptTruth['filesystemIsolation']
    workspaceWriteTruth?: RuntimeWorkspaceWriteSandboxAttemptBinding
  },
): Extract<WindowsCommandRunnerSandboxAttemptTruth, { runnerKind: RunnerKind }>
  | RegisteredWorkspaceWriteSandboxAttemptTruth {
  const descriptor = WINDOWS_COMMAND_RUNNER_SANDBOX_DESCRIPTORS[input.runnerKind]
  const helperIdentityRef = normalizeHelperIdentityRef(input.helperIdentityRef)
  const securityRecovery = input.securityRecovery === undefined
    ? undefined
    : parseSecurityRecoveryReceipt(input.securityRecovery)
  const sharedProfile = input.sharedProfile

  if (input.workspaceWriteTruth !== undefined) {
    if (input.securityRecovery !== undefined) {
      throw new TypeError('runtime_workspace_write_sandbox_attempt_truth_invalid')
    }
    const workspaceWriteTruth = parseRuntimeWorkspaceWriteSandboxAttemptBinding(input.workspaceWriteTruth)
    const temporaryLayoutCleanup = parseTemporaryLayoutCleanup(input.temporaryLayoutCleanup)
    const reasonCode = input.reasonCode === undefined
      ? undefined
      : isSafeReasonCode(input.reasonCode)
        ? input.reasonCode
        : null
    const filesystemIsolation = input.filesystemIsolation
      ?? expectedWorkspaceWriteFilesystemIsolation(input.targetProcessSpawnState)
    const childProcessContainment = input.childProcessContainment
      ?? expectedWorkspaceWriteChildProcessContainment(input.targetProcessSpawnState)

    if (
      input.runnerKind !== 'registered_workspace_command'
      || sharedProfile !== 'workspace-write'
      || !workspaceWriteTruth
      || !temporaryLayoutCleanup
      || reasonCode === null
      || (input.helperIdentityRef !== undefined && !helperIdentityRef)
      || filesystemIsolation === 'unavailable'
      || filesystemIsolation === 'host_readable_write_restricted'
      || childProcessContainment === 'unavailable'
      || !hasRegisteredWorkspaceWriteStateSemantics({
        executionDisposition: input.executionDisposition,
        helperProcessSpawnState: input.helperProcessSpawnState,
        targetProcessSpawnState: input.targetProcessSpawnState,
        filesystemIsolation,
        childProcessContainment,
        temporaryLayoutCleanup,
        helperIdentityRef,
        authorityDisposition: workspaceWriteTruth.authorityDisposition,
        writebackDisposition: workspaceWriteTruth.writebackDisposition,
        writeScopeRef: workspaceWriteTruth.writeScopeRef,
        candidateRef: workspaceWriteTruth.candidateRef,
        nativeReceiptRef: workspaceWriteTruth.nativeReceiptRef,
      })
    ) {
      throw new TypeError('runtime_workspace_write_sandbox_attempt_truth_invalid')
    }

    return {
      schemaVersion: 4,
      capabilityName: 'run_workspace_command',
      runnerKind: 'registered_workspace_command',
      attemptKind: 'windows_command_runner_sandbox',
      sandboxRequested: true,
      sandboxProfile: 'windows_os_sandbox_registered_argv',
      sharedProfile: 'workspace-write',
      backendKind: 'windows_restricted_token_job_acl',
      filesystemIsolation,
      networkIsolation: 'unavailable',
      childProcessContainment,
      executionDisposition: input.executionDisposition,
      helperProcessSpawnState: input.helperProcessSpawnState,
      targetProcessSpawnState: input.targetProcessSpawnState,
      networkPolicy: 'not_enforced',
      canFallbackToUnsandboxed: false,
      temporaryLayoutCleanup,
      ...(helperIdentityRef ? { helperIdentityRef } : {}),
      ...(reasonCode ? { reasonCode } : {}),
      ...workspaceWriteTruth,
    }
  }

  // Schemas v3-v6 are historical truth. This normalizer is reached only from
  // persisted-fact replay and is not an execution-authority constructor.
  const backendKind = 'windows_restricted_token_job_acl' as const
  if (
    (input.securityRecovery !== undefined && !securityRecovery)
    || (securityRecovery && sharedProfile !== 'workspace-write')
  ) {
    throw new TypeError('runtime_command_sandbox_security_recovery_truth_invalid')
  }
  return {
    schemaVersion: 3,
    capabilityName: descriptor.capabilityName,
    runnerKind: input.runnerKind,
    attemptKind: 'windows_command_runner_sandbox',
    sandboxRequested: true,
    sandboxProfile: descriptor.sandboxProfile,
    sharedProfile,
    backendKind,
    filesystemIsolation: input.filesystemIsolation === 'host_readable_workspace_write'
      ? 'host_readable_write_restricted'
      : input.filesystemIsolation
      ?? (input.targetProcessSpawnState === 'not_started'
        ? 'not_started'
        : input.targetProcessSpawnState === 'unknown'
          ? 'unknown'
          : sharedProfile === 'read-only'
            ? 'host_readable_write_restricted'
            : 'host_readable_write_restricted'),
    networkIsolation: 'unavailable',
    childProcessContainment: input.childProcessContainment
      ?? (input.targetProcessSpawnState === 'not_started' ? 'not_started' : 'unknown'),
    executionDisposition: input.executionDisposition,
    helperProcessSpawnState: input.helperProcessSpawnState,
    targetProcessSpawnState: input.targetProcessSpawnState,
    networkPolicy: 'not_enforced',
    canFallbackToUnsandboxed: false,
    temporaryLayoutCleanup: input.temporaryLayoutCleanup,
    ...(backendKind === 'windows_restricted_token_job_acl' && helperIdentityRef ? { helperIdentityRef } : {}),
    ...(backendKind === 'windows_restricted_token_job_acl' && securityRecovery ? { securityRecovery } : {}),
    ...(input.reasonCode ? { reasonCode: input.reasonCode } : {}),
  } as Extract<WindowsCommandRunnerSandboxAttemptTruth, { runnerKind: RunnerKind }>
}

export function parseCommandExecutionSandboxAttemptTruth(value: unknown): CommandExecutionSandboxAttemptTruth | undefined {
  try {
    return parseCommandExecutionSandboxAttemptTruthUnchecked(value)
  } catch {
    return undefined
  }
}

function parseCommandExecutionSandboxAttemptTruthUnchecked(
  value: unknown,
): CommandExecutionSandboxAttemptTruth | undefined {
  if (
    !isRecord(value)
    || (value.schemaVersion !== 1
      && value.schemaVersion !== 2
      && value.schemaVersion !== 3
      && value.schemaVersion !== 4
      && value.schemaVersion !== 5
      && value.schemaVersion !== 6)
  ) {
    return undefined
  }
  if (value.attemptKind === 'windows_command_runner_sandbox') {
    return parseWindowsCommandRunnerSandboxAttemptTruth(value)
  }
  if (value.attemptKind === 'host_full_access_execution') {
    return parseHostFullAccessSandboxAttemptTruth(value)
  }
  if (value.schemaVersion !== 1) {
    return undefined
  }
  if (value.capabilityName !== 'run_command') {
    return undefined
  }
  if (value.runnerKind !== 'general_run_command' || value.canFallbackToUnsandboxed !== false) {
    return undefined
  }
  const executionDisposition = parseDisposition(value.executionDisposition)
  if (!executionDisposition) {
    return undefined
  }

  if (value.attemptKind === 'default_host_shell') {
    if (value.sandboxRequested !== false || value.sandboxProfile !== 'none_unsandboxed_host') {
      return undefined
    }
    return {
      schemaVersion: 1,
      capabilityName: 'run_command',
      runnerKind: 'general_run_command',
      attemptKind: 'default_host_shell',
      sandboxRequested: false,
      sandboxProfile: 'none_unsandboxed_host',
      executionDisposition,
      canFallbackToUnsandboxed: false,
    }
  }

  if (
    value.attemptKind !== 'future_windows_generic_argv_sandbox'
    && value.attemptKind !== 'windows_generic_argv_sandbox'
  ) {
    return undefined
  }
  if (value.sandboxRequested !== true || value.sandboxProfile !== 'windows_os_sandbox_generic_argv') {
    return undefined
  }
  const eligibility = parseEligibility(value.eligibility)
  if (!eligibility) {
    return undefined
  }

  if (value.attemptKind === 'future_windows_generic_argv_sandbox') {
    if (executionDisposition !== 'not_started' || value.helperInvoked !== false) {
      return undefined
    }
    return {
      schemaVersion: 1,
      capabilityName: 'run_command',
      runnerKind: 'general_run_command',
      attemptKind: 'future_windows_generic_argv_sandbox',
      sandboxRequested: true,
      sandboxProfile: 'windows_os_sandbox_generic_argv',
      eligibility,
      executionDisposition: 'not_started',
      helperInvoked: false,
      canFallbackToUnsandboxed: false,
    }
  }

  if (typeof value.helperInvoked !== 'boolean') {
    return undefined
  }
  const reasonCode = typeof value.reasonCode === 'string' && isSafeReasonCode(value.reasonCode)
    ? value.reasonCode
    : undefined
  return {
    schemaVersion: 1,
    capabilityName: 'run_command',
    runnerKind: 'general_run_command',
    attemptKind: 'windows_generic_argv_sandbox',
    sandboxRequested: true,
    sandboxProfile: 'windows_os_sandbox_generic_argv',
    eligibility,
    executionDisposition,
    helperInvoked: value.helperInvoked,
    canFallbackToUnsandboxed: false,
    ...(reasonCode ? { reasonCode } : {}),
  }
}

function parseHostFullAccessSandboxAttemptTruth(
  value: Record<string, unknown>,
): HostFullAccessSandboxAttemptTruth | undefined {
  const allowedKeys = new Set([
    'schemaVersion',
    'capabilityName',
    'runnerKind',
    'attemptKind',
    'sandboxRequested',
    'sandboxProfile',
    'sharedProfile',
    'backendKind',
    'filesystemIsolation',
    'networkIsolation',
    'childProcessContainment',
    'executionDisposition',
    'targetProcessSpawnState',
    'networkPolicy',
    'canFallbackToUnsandboxed',
    'reasonCode',
  ])
  if (
    Object.keys(value).some((key) => !allowedKeys.has(key))
    || value.schemaVersion !== 2
    || value.capabilityName !== 'run_command'
    || value.runnerKind !== 'general_run_command'
    || value.sandboxRequested !== false
    || value.sandboxProfile !== 'none_full_host_access'
    || value.sharedProfile !== 'full-access'
    || (value.backendKind !== 'host_broker_unsandboxed' && value.backendKind !== 'host_direct_unsandboxed')
    || (value.filesystemIsolation !== 'none_full_host_access'
      && value.filesystemIsolation !== 'not_started'
      && value.filesystemIsolation !== 'unknown')
    || value.networkIsolation !== 'unavailable'
    || value.networkPolicy !== 'not_enforced'
    || value.canFallbackToUnsandboxed !== false
  ) {
    return undefined
  }

  const executionDisposition = parseDisposition(value.executionDisposition)
  const targetProcessSpawnState = parseProcessSpawnState(value.targetProcessSpawnState)
  const childProcessContainment = parseChildProcessContainment(value.childProcessContainment)
  const reasonCode = value.reasonCode === undefined
    ? undefined
    : typeof value.reasonCode === 'string' && isSafeReasonCode(value.reasonCode)
      ? value.reasonCode
      : null
  if (
    !executionDisposition
    || !targetProcessSpawnState
    || !childProcessContainment
    || childProcessContainment === 'unavailable'
    || reasonCode === null
    || !hasHostFullAccessStateSemantics({
      backendKind: value.backendKind,
      executionDisposition,
      targetProcessSpawnState,
      filesystemIsolation: value.filesystemIsolation,
      childProcessContainment,
    })
  ) {
    return undefined
  }

  return buildHostFullAccessSandboxAttemptTruth({
    backendKind: value.backendKind,
    executionDisposition,
    targetProcessSpawnState,
    childProcessContainment,
    ...(reasonCode ? { reasonCode } : {}),
  })
}

function hasHostFullAccessStateSemantics(input: {
  backendKind: HostFullAccessSandboxAttemptTruth['backendKind']
  executionDisposition: CommandExecutionSandboxAttemptDisposition
  targetProcessSpawnState: CommandExecutionSandboxProcessSpawnState
  filesystemIsolation: HostFullAccessSandboxAttemptTruth['filesystemIsolation']
  childProcessContainment: HostFullAccessSandboxAttemptTruth['childProcessContainment']
}): boolean {
  if (input.targetProcessSpawnState === 'not_started') {
    return input.filesystemIsolation === 'not_started'
      && input.childProcessContainment === 'not_started'
      && (
        input.executionDisposition === 'not_started'
        || input.executionDisposition === 'failed'
        || input.executionDisposition === 'unavailable'
      )
  }
  if (input.targetProcessSpawnState === 'unknown') {
    return input.filesystemIsolation === 'unknown'
      && input.childProcessContainment === 'unknown'
      && input.executionDisposition === 'unknown'
  }
  return input.filesystemIsolation === 'none_full_host_access'
    && (input.backendKind === 'host_broker_unsandboxed'
      ? input.childProcessContainment === 'contained'
      : input.childProcessContainment === 'unknown')
    && input.executionDisposition !== 'not_started'
    && input.executionDisposition !== 'unavailable'
    && input.executionDisposition !== 'unknown'
}

function parseWindowsCommandRunnerSandboxAttemptTruth(
  value: Record<string, unknown>,
): LegacyWindowsCommandRunnerSandboxAttemptTruth
  | LegacyV2WindowsCommandRunnerSandboxAttemptTruth
  | WindowsCommandRunnerSandboxAttemptTruth
  | WindowsWriteRestrictedCommandRunnerSandboxAttemptTruth
  | RegisteredWorkspaceWriteSandboxAttemptTruth
  | RegisteredWorkspaceWriteProductionSandboxAttemptTruth
  | undefined {
  const legacyKeys = [
    'schemaVersion',
    'capabilityName',
    'runnerKind',
    'attemptKind',
    'sandboxRequested',
    'sandboxProfile',
    'executionDisposition',
    'helperProcessSpawnState',
    'targetProcessSpawnState',
    'networkPolicy',
    'canFallbackToUnsandboxed',
    'reasonCode',
  ]
  const versionTwoKeys = [
    ...legacyKeys,
    'sharedProfile',
    'backendKind',
    'filesystemIsolation',
    'networkIsolation',
    'childProcessContainment',
    'helperIdentityRef',
  ]
  const versionThreeKeys = [
    ...versionTwoKeys,
    'temporaryLayoutCleanup',
    'securityRecovery',
  ]
  const versionFourKeys = [
    ...versionThreeKeys,
    'attemptId',
    'writeScopeRef',
    'candidateRef',
    'authorityDisposition',
    'writebackDisposition',
    'operation',
    'nativeReceiptRef',
  ]
  const productionSecurityProofKeys = ['securityMutationOperations', 'securityRestore']
  const versionFiveKeys = [
    ...versionThreeKeys,
    ...productionSecurityProofKeys,
    'readRootSetRef',
    'enforcementDisposition',
  ]
  const versionSixKeys = [
    ...versionFourKeys,
    ...productionSecurityProofKeys,
    'readRootSetRef',
    'enforcementDisposition',
  ]
  const allowedKeys = new Set(
    value.schemaVersion === 6
      ? versionSixKeys
      : value.schemaVersion === 5
      ? versionFiveKeys
      : value.schemaVersion === 4
      ? versionFourKeys
      : value.schemaVersion === 3
        ? versionThreeKeys
        : value.schemaVersion === 2
          ? versionTwoKeys
          : legacyKeys,
  )
  if (
    value.schemaVersion === 4 || value.schemaVersion === 5 || value.schemaVersion === 6
      ? !isPlainDataRecordWithAllowedKeys(value, allowedKeys)
      : Object.keys(value).some((key) => !allowedKeys.has(key))
  ) {
    return undefined
  }
  if (
    value.sandboxRequested !== true
    || value.networkPolicy !== 'not_enforced'
    || value.canFallbackToUnsandboxed !== false
  ) {
    return undefined
  }
  const runnerKind = parseWindowsCommandRunnerKind(value.runnerKind)
  const executionDisposition = parseDisposition(value.executionDisposition)
  const helperProcessSpawnState = parseProcessSpawnState(value.helperProcessSpawnState)
  const targetProcessSpawnState = parseProcessSpawnState(value.targetProcessSpawnState)
  if (!runnerKind || !executionDisposition || !helperProcessSpawnState || !targetProcessSpawnState) {
    return undefined
  }
  const descriptor = WINDOWS_COMMAND_RUNNER_SANDBOX_DESCRIPTORS[runnerKind]
  if (
    value.capabilityName !== descriptor.capabilityName
    || value.sandboxProfile !== descriptor.sandboxProfile
    || (helperProcessSpawnState === 'not_started' && targetProcessSpawnState !== 'not_started')
    || (targetProcessSpawnState === 'started' && helperProcessSpawnState !== 'started')
  ) {
    return undefined
  }
  const reasonCode = value.reasonCode === undefined
    ? undefined
    : typeof value.reasonCode === 'string' && isSafeReasonCode(value.reasonCode)
      ? value.reasonCode
      : null
  if (reasonCode === null) {
    return undefined
  }
  if (value.schemaVersion === 6) {
    return parseRegisteredWorkspaceWriteProductionSandboxAttemptTruth(value, {
      runnerKind,
      executionDisposition,
      helperProcessSpawnState,
      targetProcessSpawnState,
      reasonCode,
    })
  }
  if (value.schemaVersion === 5) {
    return parseWindowsWriteRestrictedCommandRunnerSandboxAttemptTruth(value, {
      runnerKind,
      executionDisposition,
      helperProcessSpawnState,
      targetProcessSpawnState,
      reasonCode,
    })
  }
  if (value.schemaVersion === 4) {
    if (value.securityRecovery !== undefined) return undefined
    return parseRegisteredWorkspaceWriteSandboxAttemptTruth(value, {
      runnerKind,
      executionDisposition,
      helperProcessSpawnState,
      targetProcessSpawnState,
      reasonCode,
    })
  }
  if (value.schemaVersion === 1) {
    return {
      schemaVersion: 1,
      capabilityName: descriptor.capabilityName,
      runnerKind,
      attemptKind: 'windows_command_runner_sandbox',
      sandboxRequested: true,
      sandboxProfile: descriptor.sandboxProfile,
      executionDisposition,
      helperProcessSpawnState,
      targetProcessSpawnState,
      networkPolicy: 'not_enforced',
      canFallbackToUnsandboxed: false,
      ...(reasonCode ? { reasonCode } : {}),
    } as LegacyWindowsCommandRunnerSandboxAttemptTruth
  }
  const filesystemIsolation = value.schemaVersion === 2
    ? parseLegacyFilesystemIsolation(value.filesystemIsolation)
    : parseFilesystemIsolation(value.filesystemIsolation)
  const childProcessContainment = parseChildProcessContainment(value.childProcessContainment)
  const helperIdentityRef = value.helperIdentityRef === undefined
    ? undefined
    : typeof value.helperIdentityRef === 'string' && /^sha256:[a-f0-9]{64}$/.test(value.helperIdentityRef)
      ? value.helperIdentityRef
      : null
  if (
    !isCommandSandboxCapabilityProfile(value.sharedProfile)
    || value.sharedProfile === 'full-access'
    || (value.backendKind !== 'windows_restricted_token_job_acl' && value.backendKind !== 'unavailable')
    || !filesystemIsolation
    || value.networkIsolation !== 'unavailable'
    || !childProcessContainment
    || helperIdentityRef === null
    || (targetProcessSpawnState === 'not_started'
      && (executionDisposition === 'completed'
        || executionDisposition === 'timeout'
        || executionDisposition === 'backgrounded'))
    || (targetProcessSpawnState === 'not_started' && value.backendKind === 'windows_restricted_token_job_acl'
      && (filesystemIsolation !== 'not_started' || childProcessContainment !== 'not_started'))
  ) {
    return undefined
  }
  if (
    (value.schemaVersion === 2
      ? (value.sharedProfile === 'read-only'
        ? value.backendKind !== 'windows_restricted_token_job_acl'
        : value.backendKind !== 'unavailable')
      : value.backendKind !== 'windows_restricted_token_job_acl')
    || (value.backendKind === 'unavailable' && (
      helperProcessSpawnState !== 'not_started'
      || targetProcessSpawnState !== 'not_started'
      || executionDisposition !== 'unavailable'
      || filesystemIsolation !== 'unavailable'
      || (childProcessContainment !== 'not_started' && childProcessContainment !== 'unavailable')
      || helperIdentityRef !== undefined
    ))
    || (value.backendKind === 'windows_restricted_token_job_acl' && (
      (helperProcessSpawnState === 'started' && helperIdentityRef === undefined)
      || (targetProcessSpawnState === 'started' && (
        executionDisposition === 'not_started'
        || filesystemIsolation === 'not_started'
        || filesystemIsolation === 'unavailable'
        || childProcessContainment === 'not_started'
        || childProcessContainment === 'unavailable'
      ))
    ))
  ) {
    return undefined
  }

  if (value.schemaVersion === 2) {
    return {
      schemaVersion: 2,
      capabilityName: descriptor.capabilityName,
      runnerKind,
      attemptKind: 'windows_command_runner_sandbox',
      sandboxRequested: true,
      sandboxProfile: descriptor.sandboxProfile,
      sharedProfile: value.sharedProfile,
      backendKind: value.backendKind,
      filesystemIsolation,
      networkIsolation: 'unavailable',
      childProcessContainment,
      executionDisposition,
      helperProcessSpawnState,
      targetProcessSpawnState,
      networkPolicy: 'not_enforced',
      canFallbackToUnsandboxed: false,
      ...(helperIdentityRef ? { helperIdentityRef } : {}),
      ...(reasonCode ? { reasonCode } : {}),
    } as LegacyV2WindowsCommandRunnerSandboxAttemptTruth
  }

  const temporaryLayoutCleanup = parseTemporaryLayoutCleanup(value.temporaryLayoutCleanup)
  const securityRecovery = value.securityRecovery === undefined
    ? undefined
    : parseSecurityRecoveryReceipt(value.securityRecovery)
  if (
    !temporaryLayoutCleanup
    || (value.securityRecovery !== undefined && !securityRecovery)
    || (securityRecovery && value.sharedProfile !== 'workspace-write')
    || (securityRecovery && value.backendKind !== 'windows_restricted_token_job_acl')
    || (value.backendKind === 'unavailable' && temporaryLayoutCleanup.cleanupDisposition !== 'not_created')
    || (temporaryLayoutCleanup.cleanupDisposition === 'not_created' && targetProcessSpawnState !== 'not_started')
    || (
      (temporaryLayoutCleanup.cleanupDisposition === 'cleaned'
        || temporaryLayoutCleanup.cleanupDisposition === 'cleanup_failed')
      && targetProcessSpawnState !== 'not_started'
      && (executionDisposition === 'not_started'
        || executionDisposition === 'started'
        || executionDisposition === 'backgrounded'
        || executionDisposition === 'unknown')
    )
  ) {
    return undefined
  }
  const currentFilesystemIsolation = parseFilesystemIsolation(filesystemIsolation)
  if (!currentFilesystemIsolation) return undefined
  return normalizeLegacyWindowsCommandRunnerSandboxAttemptTruth({
    runnerKind,
    executionDisposition,
    helperProcessSpawnState,
    targetProcessSpawnState,
    sharedProfile: value.sharedProfile,
    filesystemIsolation: currentFilesystemIsolation,
    childProcessContainment,
    temporaryLayoutCleanup,
    ...(helperIdentityRef ? { helperIdentityRef } : {}),
    ...(securityRecovery ? { securityRecovery } : {}),
    ...(reasonCode ? { reasonCode } : {}),
  })
}

function parseWindowsWriteRestrictedCommandRunnerSandboxAttemptTruth(
  value: Record<string, unknown>,
  common: {
    runnerKind: WindowsCommandRunnerKind
    executionDisposition: CommandExecutionSandboxAttemptDisposition
    helperProcessSpawnState: CommandExecutionSandboxProcessSpawnState
    targetProcessSpawnState: CommandExecutionSandboxProcessSpawnState
    reasonCode?: string
  },
): WindowsWriteRestrictedCommandRunnerSandboxAttemptTruth | undefined {
  const filesystemIsolation = parseWriteRestrictedFilesystemIsolation(value.filesystemIsolation)
  const childProcessContainment = parseChildProcessContainment(value.childProcessContainment)
  const temporaryLayoutCleanup = parseTemporaryLayoutCleanup(value.temporaryLayoutCleanup)
  const helperIdentityRef = value.helperIdentityRef === undefined
    ? undefined
    : normalizeHelperIdentityRef(value.helperIdentityRef) ?? null
  const readRootSetRef = value.readRootSetRef === undefined
    ? undefined
    : normalizeReadRootSetRef(value.readRootSetRef) ?? null
  const securityMutationOperations = value.securityMutationOperations === undefined
    ? undefined
    : isCommandSandboxCapabilityProfile(value.sharedProfile) && value.sharedProfile !== 'full-access'
      ? parseSecurityMutationOperations(value.securityMutationOperations, value.sharedProfile) ?? null
      : null
  const securityRestore = value.securityRestore === undefined
    ? undefined
    : parseSecurityRestoreReceipt(value.securityRestore) ?? null
  const securityRecovery = value.securityRecovery === undefined
    ? undefined
    : parseSecurityRecoveryReceipt(value.securityRecovery)
  const legacySecurityProofMissing = value.securityMutationOperations === undefined
    && value.securityRestore === undefined
  if (
    !isCommandSandboxCapabilityProfile(value.sharedProfile)
    || value.sharedProfile === 'full-access'
    || (!isWriteRestrictedCapabilityBackend(value.backendKind) && value.backendKind !== 'unavailable')
    || (value.enforcementDisposition !== 'confirmed' && value.enforcementDisposition !== 'not_proven')
    || !filesystemIsolation
    || value.networkIsolation !== 'unavailable'
    || !childProcessContainment
    || !temporaryLayoutCleanup
    || helperIdentityRef === null
    || readRootSetRef === null
    || securityMutationOperations === null
    || securityRestore === null
    || (value.securityRecovery !== undefined && !securityRecovery)
  ) {
    return undefined
  }
  try {
    return normalizeLegacyWindowsWriteRestrictedCommandRunnerSandboxAttemptTruth({
      runnerKind: common.runnerKind,
      sharedProfile: value.sharedProfile,
      backendKind: value.backendKind,
      enforcementDisposition: value.enforcementDisposition,
      executionDisposition: common.executionDisposition,
      helperProcessSpawnState: common.helperProcessSpawnState,
      targetProcessSpawnState: common.targetProcessSpawnState,
      filesystemIsolation,
      childProcessContainment,
      temporaryLayoutCleanup,
      ...(helperIdentityRef ? { helperIdentityRef } : {}),
      ...(readRootSetRef ? { readRootSetRef } : {}),
      ...(securityMutationOperations ? { securityMutationOperations } : {}),
      ...(securityRestore ? { securityRestore } : {}),
      ...(securityRecovery ? { securityRecovery } : {}),
      ...(common.reasonCode ? { reasonCode: common.reasonCode } : {}),
    }, legacySecurityProofMissing, true)
  } catch {
    return undefined
  }
}

function parseRegisteredWorkspaceWriteProductionSandboxAttemptTruth(
  value: Record<string, unknown>,
  common: {
    runnerKind: WindowsCommandRunnerKind
    executionDisposition: CommandExecutionSandboxAttemptDisposition
    helperProcessSpawnState: CommandExecutionSandboxProcessSpawnState
    targetProcessSpawnState: CommandExecutionSandboxProcessSpawnState
    reasonCode?: string
  },
): RegisteredWorkspaceWriteProductionSandboxAttemptTruth | undefined {
  if (
    common.runnerKind !== 'registered_workspace_command'
    || value.capabilityName !== 'run_workspace_command'
    || value.sandboxProfile !== 'windows_os_sandbox_registered_argv'
    || value.sharedProfile !== 'workspace-write'
    || (!isWriteRestrictedCapabilityBackend(value.backendKind) && value.backendKind !== 'unavailable')
    || (value.enforcementDisposition !== 'confirmed' && value.enforcementDisposition !== 'not_proven')
    || value.networkIsolation !== 'unavailable'
  ) {
    return undefined
  }
  const filesystemIsolation = parseProductionWorkspaceWriteFilesystemIsolation(value.filesystemIsolation)
  const childProcessContainment = parseChildProcessContainment(value.childProcessContainment)
  const temporaryLayoutCleanup = parseTemporaryLayoutCleanup(value.temporaryLayoutCleanup)
  const helperIdentityRef = value.helperIdentityRef === undefined
    ? undefined
    : normalizeHelperIdentityRef(value.helperIdentityRef) ?? null
  const readRootSetRef = value.readRootSetRef === undefined
    ? undefined
    : normalizeReadRootSetRef(value.readRootSetRef) ?? null
  const securityMutationOperations = value.securityMutationOperations === undefined
    ? undefined
    : parseSecurityMutationOperations(value.securityMutationOperations, 'workspace-write') ?? null
  const securityRestore = value.securityRestore === undefined
    ? undefined
    : parseSecurityRestoreReceipt(value.securityRestore) ?? null
  const securityRecovery = value.securityRecovery === undefined
    ? undefined
    : parseSecurityRecoveryReceipt(value.securityRecovery)
  const legacySecurityProofMissing = value.securityMutationOperations === undefined
    && value.securityRestore === undefined
  const workspaceWriteTruth = parseRuntimeWorkspaceWriteSandboxAttemptBinding({
    attemptId: value.attemptId,
    writeScopeRef: value.writeScopeRef,
    candidateRef: value.candidateRef,
    authorityDisposition: value.authorityDisposition,
    writebackDisposition: value.writebackDisposition,
    operation: value.operation,
    ...(value.nativeReceiptRef === undefined ? {} : { nativeReceiptRef: value.nativeReceiptRef }),
  })
  if (
    !filesystemIsolation
    || !childProcessContainment
    || !temporaryLayoutCleanup
    || helperIdentityRef === null
    || readRootSetRef === null
    || securityMutationOperations === null
    || securityRestore === null
    || (value.securityRecovery !== undefined && !securityRecovery)
    || !workspaceWriteTruth
  ) {
    return undefined
  }
  try {
    return normalizeLegacyRegisteredWorkspaceWriteProductionSandboxAttemptTruth({
      backendKind: value.backendKind,
      enforcementDisposition: value.enforcementDisposition,
      executionDisposition: common.executionDisposition,
      helperProcessSpawnState: common.helperProcessSpawnState,
      targetProcessSpawnState: common.targetProcessSpawnState,
      filesystemIsolation,
      childProcessContainment,
      temporaryLayoutCleanup,
      ...(readRootSetRef ? { readRootSetRef } : {}),
      ...(helperIdentityRef ? { helperIdentityRef } : {}),
      ...(securityMutationOperations ? { securityMutationOperations } : {}),
      ...(securityRestore ? { securityRestore } : {}),
      ...(securityRecovery ? { securityRecovery } : {}),
      ...(common.reasonCode ? { reasonCode: common.reasonCode } : {}),
      workspaceWriteTruth,
    }, legacySecurityProofMissing, true)
  } catch {
    return undefined
  }
}

function parseRegisteredWorkspaceWriteSandboxAttemptTruth(
  value: Record<string, unknown>,
  common: {
    runnerKind: WindowsCommandRunnerKind
    executionDisposition: CommandExecutionSandboxAttemptDisposition
    helperProcessSpawnState: CommandExecutionSandboxProcessSpawnState
    targetProcessSpawnState: CommandExecutionSandboxProcessSpawnState
    reasonCode?: string
  },
): RegisteredWorkspaceWriteSandboxAttemptTruth | undefined {
  if (
    common.runnerKind !== 'registered_workspace_command'
    || value.capabilityName !== 'run_workspace_command'
    || value.sandboxProfile !== 'windows_os_sandbox_registered_argv'
    || value.sharedProfile !== 'workspace-write'
    || value.backendKind !== 'windows_restricted_token_job_acl'
    || value.networkIsolation !== 'unavailable'
  ) {
    return undefined
  }

  const filesystemIsolation = parseWorkspaceWriteFilesystemIsolation(value.filesystemIsolation)
  const childProcessContainment = parseChildProcessContainment(value.childProcessContainment)
  const temporaryLayoutCleanup = parseTemporaryLayoutCleanup(value.temporaryLayoutCleanup)
  const helperIdentityRef = value.helperIdentityRef === undefined
    ? undefined
    : normalizeHelperIdentityRef(value.helperIdentityRef) ?? null
  const workspaceWriteTruth = parseRuntimeWorkspaceWriteSandboxAttemptBinding({
    attemptId: value.attemptId,
    writeScopeRef: value.writeScopeRef,
    candidateRef: value.candidateRef,
    authorityDisposition: value.authorityDisposition,
    writebackDisposition: value.writebackDisposition,
    operation: value.operation,
    ...(value.nativeReceiptRef === undefined ? {} : { nativeReceiptRef: value.nativeReceiptRef }),
  })
  if (
    !filesystemIsolation
    || !childProcessContainment
    || childProcessContainment === 'unavailable'
    || !temporaryLayoutCleanup
    || helperIdentityRef === null
    || !workspaceWriteTruth
    || !hasRegisteredWorkspaceWriteStateSemantics({
      executionDisposition: common.executionDisposition,
      helperProcessSpawnState: common.helperProcessSpawnState,
      targetProcessSpawnState: common.targetProcessSpawnState,
      filesystemIsolation,
      childProcessContainment,
      temporaryLayoutCleanup,
      helperIdentityRef,
      authorityDisposition: workspaceWriteTruth.authorityDisposition,
      writebackDisposition: workspaceWriteTruth.writebackDisposition,
      writeScopeRef: workspaceWriteTruth.writeScopeRef,
      candidateRef: workspaceWriteTruth.candidateRef,
      nativeReceiptRef: workspaceWriteTruth.nativeReceiptRef,
    })
  ) {
    return undefined
  }

  return {
    schemaVersion: 4,
    capabilityName: 'run_workspace_command',
    runnerKind: 'registered_workspace_command',
    attemptKind: 'windows_command_runner_sandbox',
    sandboxRequested: true,
    sandboxProfile: 'windows_os_sandbox_registered_argv',
    sharedProfile: 'workspace-write',
    backendKind: 'windows_restricted_token_job_acl',
    filesystemIsolation,
    networkIsolation: 'unavailable',
    childProcessContainment,
    executionDisposition: common.executionDisposition,
    helperProcessSpawnState: common.helperProcessSpawnState,
    targetProcessSpawnState: common.targetProcessSpawnState,
    networkPolicy: 'not_enforced',
    canFallbackToUnsandboxed: false,
    temporaryLayoutCleanup,
    ...(helperIdentityRef ? { helperIdentityRef } : {}),
    ...(common.reasonCode ? { reasonCode: common.reasonCode } : {}),
    ...workspaceWriteTruth,
  }
}

function parseRuntimeWorkspaceWriteSandboxAttemptBinding(
  value: unknown,
): RuntimeWorkspaceWriteSandboxAttemptBinding | undefined {
  if (!isRecord(value)) return undefined
  const allowedKeys = new Set([
    'attemptId',
    'writeScopeRef',
    'candidateRef',
    'authorityDisposition',
    'writebackDisposition',
    'operation',
    'nativeReceiptRef',
  ])
  if (
    !isPlainDataRecordWithAllowedKeys(value, allowedKeys)
    || typeof value.attemptId !== 'string'
    || !/^runtime-attempt-[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      value.attemptId,
    )
    || (value.writeScopeRef !== undefined && !isRuntimeWorkspaceWriteScopeRef(value.writeScopeRef))
    || (value.candidateRef !== undefined && !isRuntimeWorkspaceWriteCandidateRef(value.candidateRef))
    || !isRuntimeWorkspaceWriteAuthorityDisposition(value.authorityDisposition)
    || !isRuntimeWorkspaceWriteWritebackDisposition(value.writebackDisposition)
    || (value.operation !== 'create' && value.operation !== 'replace')
    || (value.nativeReceiptRef !== undefined
      && !isRuntimeWorkspaceWriteNativeReceiptRef(value.nativeReceiptRef))
  ) {
    return undefined
  }
  return {
    attemptId: value.attemptId,
    ...(value.writeScopeRef ? { writeScopeRef: value.writeScopeRef } : {}),
    ...(value.candidateRef ? { candidateRef: value.candidateRef } : {}),
    authorityDisposition: value.authorityDisposition,
    writebackDisposition: value.writebackDisposition,
    operation: value.operation,
    ...(value.nativeReceiptRef ? { nativeReceiptRef: value.nativeReceiptRef } : {}),
  }
}

function isRuntimeWorkspaceWriteScopeRef(value: unknown): value is string {
  if (
    typeof value !== 'string'
    || !/^runtime-workspace-write-scope-sha256:[a-f0-9]{64}$/.test(value)
  ) {
    return false
  }
  return value !== `runtime-workspace-write-scope-sha256:${'0'.repeat(64)}`
}

function isRuntimeWorkspaceWriteCandidateRef(value: unknown): value is string {
  return typeof value === 'string'
    && /^workspace-candidate:sha256-[a-f0-9]{64}$/.test(value)
}

function isRuntimeWorkspaceWriteNativeReceiptRef(value: unknown): value is string {
  return typeof value === 'string'
    && /^workspace-writeback:sha256-[a-f0-9]{64}$/.test(value)
}

function expectedWorkspaceWriteFilesystemIsolation(
  targetProcessSpawnState: CommandExecutionSandboxProcessSpawnState,
): RegisteredWorkspaceWriteSandboxAttemptTruth['filesystemIsolation'] {
  return targetProcessSpawnState === 'not_started'
    ? 'not_started'
    : targetProcessSpawnState === 'unknown'
      ? 'unknown'
      : 'host_readable_workspace_write'
}

function expectedWorkspaceWriteChildProcessContainment(
  targetProcessSpawnState: CommandExecutionSandboxProcessSpawnState,
): RegisteredWorkspaceWriteSandboxAttemptTruth['childProcessContainment'] {
  return targetProcessSpawnState === 'not_started'
    ? 'not_started'
    : targetProcessSpawnState === 'unknown'
      ? 'unknown'
      : 'contained'
}

function hasRegisteredWorkspaceWriteStateSemantics(input: {
  executionDisposition: CommandExecutionSandboxAttemptDisposition
  helperProcessSpawnState: CommandExecutionSandboxProcessSpawnState
  targetProcessSpawnState: CommandExecutionSandboxProcessSpawnState
  filesystemIsolation: WindowsCommandRunnerSandboxAttemptTruth['filesystemIsolation']
    | RegisteredWorkspaceWriteSandboxAttemptTruth['filesystemIsolation']
    | RegisteredWorkspaceWriteProductionSandboxAttemptTruth['filesystemIsolation']
  childProcessContainment: WindowsCommandRunnerSandboxAttemptTruth['childProcessContainment']
    | RegisteredWorkspaceWriteProductionSandboxAttemptTruth['childProcessContainment']
  temporaryLayoutCleanup: CommandExecutionTemporaryLayoutCleanupTruth
  helperIdentityRef?: string
  authorityDisposition: RuntimeWorkspaceWriteAuthorityDisposition
  writebackDisposition: RuntimeWorkspaceWriteWritebackDisposition
  writeScopeRef?: string
  candidateRef?: string
  nativeReceiptRef?: string
}): boolean {
  const filesystemIsolationMatches = input.targetProcessSpawnState === 'started'
    ? isWorkspaceWriteReadableFilesystemIsolation(input.filesystemIsolation)
    : input.filesystemIsolation === expectedWorkspaceWriteFilesystemIsolation(input.targetProcessSpawnState)
  if (
    !filesystemIsolationMatches
    || input.childProcessContainment !== expectedWorkspaceWriteChildProcessContainment(input.targetProcessSpawnState)
    || (input.helperProcessSpawnState === 'not_started' && input.targetProcessSpawnState !== 'not_started')
    || (input.targetProcessSpawnState === 'started' && input.helperProcessSpawnState !== 'started')
    || (input.targetProcessSpawnState === 'unknown' && input.helperProcessSpawnState === 'not_started')
    || (input.helperProcessSpawnState === 'started' && input.helperIdentityRef === undefined)
    || (input.temporaryLayoutCleanup.cleanupDisposition === 'not_created'
      && input.targetProcessSpawnState !== 'not_started')
    || (input.targetProcessSpawnState === 'unknown'
      && input.temporaryLayoutCleanup.cleanupDisposition !== 'cleanup_deferred')
    || ((input.temporaryLayoutCleanup.cleanupDisposition === 'cleaned'
      || input.temporaryLayoutCleanup.cleanupDisposition === 'cleanup_failed')
      && (input.executionDisposition === 'started'
        || input.executionDisposition === 'backgrounded'
        || input.executionDisposition === 'unknown'))
  ) {
    return false
  }

  if (input.targetProcessSpawnState === 'not_started') {
    if (
      input.executionDisposition !== 'not_started'
      && input.executionDisposition !== 'failed'
      && input.executionDisposition !== 'unavailable'
    ) {
      return false
    }
  } else if (input.targetProcessSpawnState === 'unknown') {
    if (
      input.executionDisposition !== 'failed'
      && input.executionDisposition !== 'timeout'
      && input.executionDisposition !== 'unavailable'
      && input.executionDisposition !== 'unknown'
    ) {
      return false
    }
  } else if (input.executionDisposition === 'not_started') {
    return false
  }

  const isFinalPostIssueDisposition = input.executionDisposition === 'completed'
    || input.executionDisposition === 'failed'
    || input.executionDisposition === 'timeout'
    || input.executionDisposition === 'unavailable'
    || input.executionDisposition === 'unknown'
  const writeScopeRefRequired = input.authorityDisposition !== 'not_issued'
    || input.helperProcessSpawnState !== 'not_started'
    || input.targetProcessSpawnState !== 'not_started'
    || input.candidateRef !== undefined
    || input.writebackDisposition !== 'not_started'
  if (
    (writeScopeRefRequired && input.writeScopeRef === undefined)
    || (input.candidateRef !== undefined && input.executionDisposition !== 'completed')
    || ((input.writebackDisposition === 'committed' || input.writebackDisposition === 'unknown')
      && input.candidateRef === undefined)
    || (input.writebackDisposition === 'committed' && input.nativeReceiptRef === undefined)
    || (input.nativeReceiptRef !== undefined && input.authorityDisposition !== 'consumed')
  ) {
    return false
  }

  if (input.authorityDisposition === 'not_issued') {
    // The workspace-write pipeline performs native inspection before binding
    // the final Sandbox attempt. Those helper operations may therefore start
    // (or have an unknown dispatch outcome) while the registered target process
    // remains provably not started.
    return input.targetProcessSpawnState === 'not_started'
      && input.writebackDisposition === 'not_started'
      && input.candidateRef === undefined
      && input.nativeReceiptRef === undefined
  }
  if (input.authorityDisposition === 'cancelled') {
    // A typed run receipt can prove that helper setup failed before the target
    // spawned.  Authority was nevertheless issued and must be durably recorded
    // as cancelled; earlier inspection means at least one helper operation was
    // started or its outcome is unknown.
    return input.helperProcessSpawnState !== 'not_started'
      && isFinalPostIssueDisposition
      && input.writebackDisposition === 'rejected'
      && input.nativeReceiptRef === undefined
  }
  if (input.authorityDisposition === 'expired' || input.authorityDisposition === 'rejected') {
    return isFinalPostIssueDisposition
      && input.writebackDisposition === 'rejected'
      && input.nativeReceiptRef === undefined
  }
  return input.executionDisposition === 'completed'
    && input.targetProcessSpawnState === 'started'
    && input.writebackDisposition !== 'not_started'
    && input.candidateRef !== undefined
}

function isRuntimeWorkspaceWriteAuthorityDisposition(
  value: unknown,
): value is RuntimeWorkspaceWriteAuthorityDisposition {
  return value === 'cancelled'
    || value === 'consumed'
    || value === 'expired'
    || value === 'not_issued'
    || value === 'rejected'
}

function isRuntimeWorkspaceWriteWritebackDisposition(
  value: unknown,
): value is RuntimeWorkspaceWriteWritebackDisposition {
  return value === 'not_started' || value === 'rejected' || value === 'committed' || value === 'unknown'
}

function parseTemporaryLayoutCleanup(
  value: unknown,
): CommandExecutionTemporaryLayoutCleanupTruth | undefined {
  if (
    !isRecord(value)
    || Object.keys(value).some((key) => key !== 'cleanupDisposition' && key !== 'residueDisposition')
  ) {
    return undefined
  }
  if (
    (value.cleanupDisposition === 'not_created' || value.cleanupDisposition === 'cleaned')
    && value.residueDisposition === 'none'
  ) {
    return {
      cleanupDisposition: value.cleanupDisposition,
      residueDisposition: 'none',
    }
  }
  if (
    (value.cleanupDisposition === 'cleanup_deferred' || value.cleanupDisposition === 'cleanup_failed')
    && value.residueDisposition === 'residue_retained'
  ) {
    return {
      cleanupDisposition: value.cleanupDisposition,
      residueDisposition: 'residue_retained',
    }
  }
  return undefined
}

function hasWriteRestrictedAttemptStateSemantics(input: {
  sharedProfile: WindowsCommandSandboxCapabilityProfile
  backendKind: WindowsWriteRestrictedCommandRunnerSandboxAttemptTruth['backendKind']
  executionDisposition: CommandExecutionSandboxAttemptDisposition
  helperProcessSpawnState: CommandExecutionSandboxProcessSpawnState
  targetProcessSpawnState: CommandExecutionSandboxProcessSpawnState
  filesystemIsolation: WindowsWriteRestrictedCommandRunnerSandboxAttemptTruth['filesystemIsolation']
  childProcessContainment: WindowsWriteRestrictedCommandRunnerSandboxAttemptTruth['childProcessContainment']
  temporaryLayoutCleanup: CommandExecutionTemporaryLayoutCleanupTruth
  helperIdentityRef?: string
  securityRecovery?: WindowsOsSandboxSecurityRecoveryReceipt
}): boolean {
  if (input.backendKind === 'unavailable') {
    return input.helperProcessSpawnState === 'not_started'
      && input.targetProcessSpawnState === 'not_started'
      && (input.executionDisposition === 'not_started'
        || input.executionDisposition === 'failed'
        || input.executionDisposition === 'unavailable')
      && input.filesystemIsolation === 'unavailable'
      && (input.childProcessContainment === 'not_started'
        || input.childProcessContainment === 'unavailable')
      && (input.temporaryLayoutCleanup.cleanupDisposition === 'not_created'
        // Layout preparation can create private staging material and then
        // fail before a native helper/backend is selectable. Preserve that
        // residue truth instead of rewriting it as if no layout existed.
        || input.temporaryLayoutCleanup.cleanupDisposition === 'cleanup_failed')
      && input.helperIdentityRef === undefined
      && input.securityRecovery === undefined
  }

  if (
    (input.helperProcessSpawnState === 'not_started' && input.targetProcessSpawnState !== 'not_started')
    || (input.targetProcessSpawnState === 'started' && input.helperProcessSpawnState !== 'started')
    || (input.helperProcessSpawnState === 'started' && input.helperIdentityRef === undefined)
  ) {
    return false
  }

  if (input.targetProcessSpawnState === 'not_started') {
    return input.filesystemIsolation === 'not_started'
      && input.childProcessContainment === 'not_started'
      && (input.executionDisposition === 'not_started'
        || input.executionDisposition === 'failed'
        || input.executionDisposition === 'unavailable')
      && (input.temporaryLayoutCleanup.cleanupDisposition === 'not_created'
        || input.temporaryLayoutCleanup.cleanupDisposition === 'cleaned'
        || input.temporaryLayoutCleanup.cleanupDisposition === 'cleanup_failed'
        // A pre-authority native inspection can have an unknown dispatch
        // outcome while the registered target is still provably not started.
        // Its layout must remain deferred until that helper outcome converges.
        || (input.temporaryLayoutCleanup.cleanupDisposition === 'cleanup_deferred'
          && input.helperProcessSpawnState === 'unknown'))
  }

  if (input.targetProcessSpawnState === 'unknown') {
    return (input.helperProcessSpawnState === 'started' || input.helperProcessSpawnState === 'unknown')
      && input.filesystemIsolation === 'unknown'
      && input.childProcessContainment === 'unknown'
      && (input.executionDisposition === 'failed'
        || input.executionDisposition === 'timeout'
        || input.executionDisposition === 'unknown'
        || input.executionDisposition === 'unavailable')
      && input.temporaryLayoutCleanup.cleanupDisposition === 'cleanup_deferred'
  }

  const expectedFilesystemIsolationMatches = input.sharedProfile === 'workspace-write'
    ? isWorkspaceWriteReadableFilesystemIsolation(input.filesystemIsolation)
    : isReadOnlyReadableFilesystemIsolation(input.filesystemIsolation)
  if (
    !expectedFilesystemIsolationMatches
      && input.filesystemIsolation !== 'unknown'
  ) {
    return false
  }
  if (
    input.childProcessContainment !== 'contained'
      && input.childProcessContainment !== 'unknown'
  ) {
    return false
  }
  if (input.executionDisposition === 'not_started' || input.executionDisposition === 'unavailable') {
    return false
  }
  return input.executionDisposition === 'started' || input.executionDisposition === 'backgrounded'
    ? input.temporaryLayoutCleanup.cleanupDisposition === 'cleanup_deferred'
    : input.temporaryLayoutCleanup.cleanupDisposition === 'cleaned'
      || input.temporaryLayoutCleanup.cleanupDisposition === 'cleanup_failed'
      || input.temporaryLayoutCleanup.cleanupDisposition === 'cleanup_deferred'
}

function hasWriteRestrictedSecurityMutationSemantics(input: {
  sharedProfile: WindowsCommandSandboxCapabilityProfile
  backendKind: WindowsWriteRestrictedCommandRunnerSandboxAttemptTruth['backendKind']
  enforcementDisposition: CommandExecutionSandboxEnforcementDisposition
  targetProcessSpawnState: CommandExecutionSandboxProcessSpawnState
  temporaryLayoutCleanup: CommandExecutionTemporaryLayoutCleanupTruth
  securityMutationOperations?: readonly CommandExecutionSandboxSecurityMutationOperation[]
  securityRestore?: WindowsOsSandboxSecurityRestoreReceipt
  securityRecovery?: WindowsOsSandboxSecurityRecoveryReceipt
  legacySecurityProofMissing: boolean
}): boolean {
  if (input.backendKind === 'unavailable') {
    return input.securityMutationOperations === undefined
      && input.securityRestore === undefined
      && input.securityRecovery === undefined
      && input.enforcementDisposition === 'not_proven'
  }

  if (input.legacySecurityProofMissing) {
    // Schema v5/v6 existed briefly without native mutation/restore proof. Keep
    // those journal facts replayable, but never preserve a historical
    // `confirmed` disposition during parsing.
    return input.securityMutationOperations === undefined
      && input.securityRestore === undefined
      && input.enforcementDisposition === 'not_proven'
  }

  const operations = input.securityMutationOperations
  if (!operations) {
    return input.targetProcessSpawnState !== 'started'
      && input.securityRestore === undefined
      && input.enforcementDisposition === 'not_proven'
  }
  if (!parseSecurityMutationOperations(operations, input.sharedProfile)) return false
  if (input.temporaryLayoutCleanup.cleanupDisposition === 'not_created') return false

  const nativeRestoreConfirmed = input.securityRestore?.finalKnown === true
    && input.securityRestore.dacl === 'confirmed'
    && input.securityRestore.mandatoryIntegrityLabel === 'confirmed'
  const hostRecoveryConfirmed = input.securityRecovery?.disposition === 'clean'
    || input.securityRecovery?.disposition === 'recovered'
  if (input.enforcementDisposition === 'confirmed') {
    return input.targetProcessSpawnState === 'started'
      && input.temporaryLayoutCleanup.cleanupDisposition === 'cleaned'
      && nativeRestoreConfirmed
      && hostRecoveryConfirmed
  }

  if (input.temporaryLayoutCleanup.cleanupDisposition === 'cleaned') {
    // A layout is not clean merely because its directory was removed. Once
    // ACL/MIL mutation began, both the native restore receipt and the
    // Host-owned reconciliation receipt must be final and affirmative.
    return nativeRestoreConfirmed && hostRecoveryConfirmed
  }
  return input.temporaryLayoutCleanup.cleanupDisposition === 'cleanup_deferred'
    || input.temporaryLayoutCleanup.cleanupDisposition === 'cleanup_failed'
}

function hasWriteRestrictedEnforcementDispositionSemantics(input: {
  backendKind: WindowsWriteRestrictedCommandRunnerSandboxAttemptTruth['backendKind']
  enforcementDisposition: CommandExecutionSandboxEnforcementDisposition
  executionDisposition: CommandExecutionSandboxAttemptDisposition
  targetProcessSpawnState: CommandExecutionSandboxProcessSpawnState
  filesystemIsolation: WindowsWriteRestrictedCommandRunnerSandboxAttemptTruth['filesystemIsolation']
  childProcessContainment: WindowsWriteRestrictedCommandRunnerSandboxAttemptTruth['childProcessContainment']
}): boolean {
  if (input.enforcementDisposition === 'not_proven') return true
  return isWriteRestrictedCapabilityBackend(input.backendKind)
    && input.targetProcessSpawnState === 'started'
    && (isReadOnlyReadableFilesystemIsolation(input.filesystemIsolation)
      || isWorkspaceWriteReadableFilesystemIsolation(input.filesystemIsolation))
    && input.childProcessContainment === 'contained'
    && (input.executionDisposition === 'completed'
      || input.executionDisposition === 'failed'
      || input.executionDisposition === 'timeout')
}
