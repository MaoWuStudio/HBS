// SPDX-License-Identifier: MPL-2.0
import type { CommandRunnerKind } from './commandExecutionContract'
import {
  buildHostFullAccessSandboxAttemptTruth,
  parseCommandExecutionSandboxAttemptTruth,
  type CommandExecutionSandboxAttemptDisposition,
  type CommandExecutionSandboxAttemptTruth,
  type HostFullAccessSandboxAttemptTruth,
} from './commandExecutionSandboxAttempt'
import type {
  RuntimeCommandBackgroundedReceipt,
  RuntimeCommandExecutionLeaseBinding,
} from './runtimeCommandExecutionIdentity'

export const RUNTIME_COMMAND_FACT_SCHEMA_VERSION = 1 as const
export const RUNTIME_COMMAND_ORPHANED_UNCONFIRMED_REASON_CODE =
  'runtime_command_orphaned_unconfirmed' as const

export const RUNTIME_COMMAND_GLOBAL_FATAL_REASON_CODES = [
  'runtime_command_execution_supervisor_unavailable',
  'runtime_command_fact_spine_unavailable',
  'runtime_command_fact_persistence_failed',
  'runtime_command_outbox_projection_failed',
  'runtime_command_outbox_projection_blocked',
  'runtime_command_execution_credential_protection_unavailable',
] as const

export type RuntimeCommandGlobalFatalReasonCode =
  typeof RUNTIME_COMMAND_GLOBAL_FATAL_REASON_CODES[number]

const RUNTIME_COMMAND_GLOBAL_FATAL_REASON_CODE_SET: ReadonlySet<string> =
  new Set(RUNTIME_COMMAND_GLOBAL_FATAL_REASON_CODES)

export function isRuntimeCommandGlobalFatalReasonCode(
  value: unknown,
): value is RuntimeCommandGlobalFatalReasonCode {
  return typeof value === 'string'
    && RUNTIME_COMMAND_GLOBAL_FATAL_REASON_CODE_SET.has(value)
}

export type RuntimeCommandHostFullAccessAttemptTruth = HostFullAccessSandboxAttemptTruth
export type RuntimeCommandHostFullAccessDisposition = CommandExecutionSandboxAttemptDisposition

export function buildRuntimeCommandHostFullAccessAttemptTruth(input: {
  backendKind: HostFullAccessSandboxAttemptTruth['backendKind']
  executionDisposition: CommandExecutionSandboxAttemptDisposition
  targetProcessSpawnState: RuntimeCommandTargetProcessSpawnState
  childProcessContainment: HostFullAccessSandboxAttemptTruth['childProcessContainment']
  reasonCode?: string
}): HostFullAccessSandboxAttemptTruth {
  return buildHostFullAccessSandboxAttemptTruth(input)
}

export function deriveRuntimeCommandHostFullAccessDisposition(input: {
  targetProcessSpawnState: RuntimeCommandTargetProcessSpawnState
  reasonCode?: string
  exitCode?: number | null
}): RuntimeCommandHostFullAccessDisposition {
  if (input.targetProcessSpawnState === 'unknown') return 'unknown'
  if (input.targetProcessSpawnState === 'not_started') {
    return input.reasonCode === 'runtime_command_execution_supervisor_unavailable'
      || input.reasonCode === 'runtime_command_spawn_unavailable'
      ? 'unavailable'
      : 'failed'
  }
  if (input.reasonCode === 'runtime_command_timeout') return 'timeout'
  return (
    !input.reasonCode
    || input.reasonCode === 'runtime_command_completed'
    || input.reasonCode === 'runtime_command_execution_completed'
  ) && input.exitCode === 0
    ? 'completed'
    : 'failed'
}

export function hasRuntimeCommandHostFullAccessLifecycleConsistency(input: {
  eventType: Exclude<RuntimeCommandLifecycleEventType, 'prepared'>
  sandboxAttempt: CommandExecutionSandboxAttemptTruth | undefined
  reasonCode?: string
  exitCode?: number | null
}): boolean {
  if (input.sandboxAttempt?.attemptKind !== 'host_full_access_execution') return true
  if (input.sandboxAttempt.reasonCode !== input.reasonCode) return false

  const { executionDisposition, targetProcessSpawnState } = input.sandboxAttempt
  if (input.eventType === 'spawn_observed') return executionDisposition === 'started'
  if (input.eventType === 'backgrounded') return executionDisposition === 'backgrounded'
  if (input.eventType === 'termination_requested') {
    return executionDisposition === 'started' || executionDisposition === 'backgrounded'
  }
  if (input.eventType === 'orphaned_unconfirmed') {
    return executionDisposition === 'unknown' && targetProcessSpawnState === 'unknown'
  }
  return executionDisposition === deriveRuntimeCommandHostFullAccessDisposition({
    targetProcessSpawnState,
    ...(input.reasonCode ? { reasonCode: input.reasonCode } : {}),
    ...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}),
  })
}

type RuntimeCommandWindowsSandboxAttemptTruth = Extract<
  CommandExecutionSandboxAttemptTruth,
  { attemptKind: 'windows_command_runner_sandbox' }
>

export function deriveRuntimeCommandWindowsSandboxOrphanAttemptTruth(
  attempt: RuntimeCommandWindowsSandboxAttemptTruth,
): RuntimeCommandWindowsSandboxAttemptTruth | undefined {
  if (
    attempt.targetProcessSpawnState === 'not_started'
    || attempt.helperProcessSpawnState === 'not_started'
    || (attempt.schemaVersion !== 1
      && attempt.backendKind !== 'windows_restricted_token_job_acl'
      && attempt.backendKind !== 'windows_restricted_token_write_restricted'
      && attempt.backendKind !== 'write_restricted_capability')
  ) {
    return undefined
  }

  const candidate = attempt.schemaVersion === 1
    ? {
        ...attempt,
        executionDisposition: 'unknown' as const,
        targetProcessSpawnState: 'unknown' as const,
      }
    : attempt.schemaVersion === 2
      ? {
          ...attempt,
          filesystemIsolation: 'unknown' as const,
          childProcessContainment: 'unknown' as const,
          executionDisposition: 'unknown' as const,
          targetProcessSpawnState: 'unknown' as const,
        }
      : {
          ...attempt,
          filesystemIsolation: 'unknown' as const,
          childProcessContainment: 'unknown' as const,
          executionDisposition: 'unknown' as const,
          targetProcessSpawnState: 'unknown' as const,
          temporaryLayoutCleanup: {
            cleanupDisposition: 'cleanup_deferred' as const,
            residueDisposition: 'residue_retained' as const,
          },
        }
  const parsed = parseCommandExecutionSandboxAttemptTruth(candidate)
  return parsed?.attemptKind === 'windows_command_runner_sandbox' ? parsed : undefined
}

export function hasRuntimeCommandSandboxAttemptLifecycleConsistency(input: {
  eventType: RuntimeCommandLifecycleEventType
  targetProcessSpawnState: RuntimeCommandTargetProcessSpawnState
  finalStateKnown: boolean
  sandboxAttempt: CommandExecutionSandboxAttemptTruth | undefined
  reasonCode?: string
  exitCode?: number | null
}): boolean {
  const attempt = input.sandboxAttempt
  if (!attempt) return true
  const eventType = input.eventType
  if (eventType === 'prepared') return false
  if ('targetProcessSpawnState' in attempt && attempt.targetProcessSpawnState !== input.targetProcessSpawnState) {
    return false
  }
  if (attempt.attemptKind === 'host_full_access_execution') {
    return hasRuntimeCommandHostFullAccessLifecycleConsistency({
      eventType,
      sandboxAttempt: attempt,
      ...(input.reasonCode ? { reasonCode: input.reasonCode } : {}),
      ...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}),
    })
  }
  if (
    attempt.attemptKind !== 'windows_command_runner_sandbox'
    || (attempt.schemaVersion !== 3
      && attempt.schemaVersion !== 4
      && attempt.schemaVersion !== 5
      && attempt.schemaVersion !== 6)
  ) {
    return true
  }

  const cleanup = attempt.temporaryLayoutCleanup
  if (
    !input.finalStateKnown
    && (
      cleanup.cleanupDisposition !== 'cleanup_deferred'
      || cleanup.residueDisposition !== 'residue_retained'
    )
  ) {
    return false
  }
  if (eventType === 'spawn_observed') {
    return attempt.executionDisposition === 'started'
  }
  if (eventType === 'backgrounded') {
    return attempt.executionDisposition === 'backgrounded'
  }
  if (eventType === 'termination_requested') {
    return attempt.executionDisposition === 'started'
      || attempt.executionDisposition === 'backgrounded'
  }
  if (eventType === 'orphaned_unconfirmed') {
    return input.finalStateKnown === false
      && attempt.executionDisposition === 'unknown'
      && attempt.targetProcessSpawnState === 'unknown'
  }
  if (!input.finalStateKnown) return false
  const terminalDispositionConsistent = attempt.targetProcessSpawnState === 'not_started'
    ? attempt.executionDisposition === 'not_started'
      || attempt.executionDisposition === 'failed'
      || attempt.executionDisposition === 'unavailable'
    : attempt.executionDisposition === 'completed'
      || attempt.executionDisposition === 'failed'
      || attempt.executionDisposition === 'timeout'
      || attempt.executionDisposition === 'unavailable'
  if (!terminalDispositionConsistent) return false
  if (attempt.schemaVersion !== 4 && attempt.schemaVersion !== 6) return true

  if (attempt.reasonCode !== input.reasonCode) return false
  if (
    attempt.writebackDisposition === 'committed'
    && attempt.temporaryLayoutCleanup.cleanupDisposition === 'cleanup_deferred'
  ) {
    return false
  }
  if (
    attempt.writebackDisposition === 'unknown'
    && attempt.temporaryLayoutCleanup.cleanupDisposition !== 'cleanup_deferred'
  ) {
    return false
  }
  return true
}

export const RUNTIME_COMMAND_FACT_ERROR_CODES = [
  'runtime_command_fact_persistence_failed',
  'runtime_command_fact_spine_unavailable',
  'runtime_command_fact_not_found',
  'runtime_command_fact_version_conflict',
  'runtime_command_fact_replay_diverged',
  'runtime_command_fact_invalid_transition',
  'runtime_command_outbox_projection_failed',
  'runtime_command_outbox_projection_blocked',
  RUNTIME_COMMAND_ORPHANED_UNCONFIRMED_REASON_CODE,
] as const

export type RuntimeCommandFactErrorCode = typeof RUNTIME_COMMAND_FACT_ERROR_CODES[number]

export const RUNTIME_COMMAND_OUTBOX_BLOCKED_DIAGNOSTICS = [
  'malformed_record',
  'hash_mismatch',
  'ledger_denied',
  'ledger_skipped',
  'empty_disposition',
] as const

export type RuntimeCommandOutboxBlockedDiagnostic =
  typeof RUNTIME_COMMAND_OUTBOX_BLOCKED_DIAGNOSTICS[number]

export type RuntimeCommandAggregateState =
  | 'prepared'
  | 'spawn_observed'
  | 'backgrounded'
  | 'termination_requested'
  | 'settled'
  | 'orphaned_unconfirmed'

export type RuntimeCommandLifecycleEventType = RuntimeCommandAggregateState

export type RuntimeCommandTargetProcessSpawnState = 'not_started' | 'started' | 'unknown'

export type RuntimeCommandProcessRunnerKind = Extract<
  CommandRunnerKind,
  | 'general_run_command'
  | 'registered_workspace_command'
>

export type RuntimeCommandCapabilityName =
  | 'run_command'
  | 'run_workspace_command'

export type RuntimeCommandSafeShellMode =
  /** Legacy persisted/readback value; new prepare operations must reject it. */
  | 'host_shell_true'
  | 'exec_file_shell_false'

export type RuntimeCommandSafeCwdPolicy =
  | 'workspace_root_fixed'
  | 'host_authorized_cwd'
  | 'isolated_workspace_root_fixed'

export type RuntimeCommandSafeEnvPolicy =
  /** Legacy persisted/readback value; new prepare operations must reject it. */
  | 'host_locale_guard'
  /** Legacy Stage 1 value retained for replay only. */
  | 'host_resolved_minimal_env'
  /** Replay-only restricted baseline from before Codex ShellEnvironmentPolicy. */
  | 'host_restricted_private_environment_baseline'
  /** Replay-only full-access baseline from before Codex ShellEnvironmentPolicy. */
  | 'host_bound_sanitized_environment_baseline'
  /** Host-owned Codex ShellEnvironmentPolicy snapshot, fully bound before dispatch. */
  | 'host_codex_shell_environment_policy'
  | 'host_resolved_tool_family_minimal_env'
  | 'reduced_host_env'
  | 'verification_template_env'
  | 'workspace_registration_env'
  | 'isolated_minimal_env'

export type RuntimeCommandSafeSandboxMode =
  | 'none_unsandboxed_host'
  /** Current restricted policy intent; enforcement truth remains in the terminal attempt/receipt. */
  | 'codex_compatible_sandbox_policy'
  | 'hbs_host_sandbox'
  /** Legacy persisted/readback value; new prepares reject it. */
  | 'isolated_worktree_or_temp_copy'
  /** Legacy persisted/readback value from the retired Windows OS layer. */
  | 'windows_os_sandbox'

export interface RuntimeCommandSafeExecutionProfile {
  schemaVersion: 1
  /** Independent limit-contract generation; absent only on replay-only legacy facts. */
  outputContractVersion?: 1
  runnerKind: RuntimeCommandProcessRunnerKind
  shellMode: RuntimeCommandSafeShellMode
  cwdPolicy: RuntimeCommandSafeCwdPolicy
  envPolicy: RuntimeCommandSafeEnvPolicy
  sandboxMode: RuntimeCommandSafeSandboxMode
  timeoutMs: number
  /** Host-bound UI/model preview budget; never an execution terminator. */
  maxOutputPreviewBytes?: number
  /** Legacy native output-accounting field; it does not terminate execution. */
  maxOutputBytes: number
  foregroundTimeoutMs?: number
  stallWatchdogMs?: number
  /** Safe secret-use facts only; never names, values, or registry identifiers. */
  secretRefCount?: number
  secretPolicyHash?: string
  secretBackgroundHandoff?: 'forbidden'
  /** Host-synthesized dispatch keys; the target policy baseline is bound separately. */
  runtimeManagedEnvironmentEntryCount?: number
  /** Hash of the exact ordered key-name set; no environment values enter facts. */
  runtimeManagedEnvironmentEntryKeySetHash?: string
  /** Host-required policy; actual enforcement belongs to sandboxAttempt. */
  networkPolicy?: 'not_enforced'
  /** Hash of the fixed versioned Host policy object; never paths or secrets. */
  networkPolicyHash?: string
  /** Legacy persisted/readback value. New prepares use networkPolicy + hash. */
  networkIsolation?: 'unavailable'
  /**
   * Profile-neutral hash of executable/argv/cwd plus value-free requested env
   * names and secret revision metadata. Exact baseline values, environmentHash,
   * and other transient Host execution material are deliberately excluded.
   */
  invocationCoreHash?: string
}

export interface RuntimeCommandTransitionPayload {
  targetProcessSpawnState: RuntimeCommandTargetProcessSpawnState
  finalStateKnown: boolean
  reasonCode?: string
  exitCode?: number | null
  signal?: string | null
  sandboxAttempt?: CommandExecutionSandboxAttemptTruth
  evidenceRef?: string
  logRef?: string
}

export interface RuntimeCommandAggregate {
  commandId: string
  schemaVersion: 1
  version: number
  state: RuntimeCommandAggregateState
  capabilityId: string
  capabilityName: RuntimeCommandCapabilityName
  runnerKind: RuntimeCommandProcessRunnerKind
  sessionId?: string
  workspaceHash: string
  intentHash: string
  executionProfileHash: string
  safeExecutionProfile: RuntimeCommandSafeExecutionProfile
  targetProcessSpawnState: RuntimeCommandTargetProcessSpawnState
  finalStateKnown: boolean
  terminalReasonCode?: string
  exitCode?: number | null
  signal?: string | null
  sandboxAttempt?: CommandExecutionSandboxAttemptTruth
  evidenceRef?: string
  logRef?: string
  preparedAt: string
  updatedAt: string
  terminalAt?: string
  lastEventId: string
}

export interface RuntimeCommandJournalEvent {
  eventId: string
  commandId: string
  sequence: number
  eventType: RuntimeCommandLifecycleEventType
  payloadJson: string
  payloadSha256: string
  observedAt: string
}

export interface RuntimeCommandOutboxRow {
  /** Set by the projection query when an earlier sequence is absent. */
  missingPrefix?: boolean
  outboxId: string
  commandId: string
  sequence: number
  journalEventId: string
  ledgerDraftId: string
  ledgerDedupeKey: string
  draftRecordJson: string
  draftRecordSha256: string
  state: 'pending' | 'projected' | 'blocked'
  attemptCount: number
  lastError?: string
  lastAttemptAt?: string
  projectedAt?: string
  createdAt: string
}

export interface RuntimeCommandFactAppendResult {
  aggregate: RuntimeCommandAggregate
  journal: RuntimeCommandJournalEvent
  outbox: RuntimeCommandOutboxRow
  exactRetry: boolean
}

export interface RuntimeCommandHostDirectResultPayload {
  targetProcessSpawnState: 'not_started' | 'started' | 'unknown'
  finalStateKnown: boolean
  terminationReasonCode?: string
  reasonCode?: string
  exitCode?: number | null
  signal?: string | null
  sandboxAttempt?: RuntimeCommandTransitionPayload['sandboxAttempt']
  evidenceRef?: string
  logRef?: string
}

export const RUNTIME_COMMAND_TERMINATION_INTENT_REASON_CODES = [
  'runtime_command_timeout',
  'runtime_command_output_limit',
  'runtime_workspace_write_resource_limit_exceeded',
  'runtime_command_cancelled',
  'runtime_command_cancellation_unconfirmed',
  'runtime_command_foreground_owner_lost',
] as const

export type RuntimeCommandTerminationIntentReasonCode =
  typeof RUNTIME_COMMAND_TERMINATION_INTENT_REASON_CODES[number]

const RUNTIME_COMMAND_TERMINATION_INTENT_REASON_CODE_SET: ReadonlySet<string> =
  new Set(RUNTIME_COMMAND_TERMINATION_INTENT_REASON_CODES)

export function isRuntimeCommandTerminationIntentReasonCode(
  value: unknown,
): value is RuntimeCommandTerminationIntentReasonCode {
  return typeof value === 'string'
    && RUNTIME_COMMAND_TERMINATION_INTENT_REASON_CODE_SET.has(value)
}

export function resolveRuntimeCommandFinalStateKnown(input: {
  targetProcessSpawnState: 'not_started' | 'started' | 'unknown'
  observedFinalStateKnown: unknown
}): boolean {
  return input.observedFinalStateKnown === true
}

export function resolveRuntimeCommandTerminationIntentReasonCode(input: {
  targetTerminationReason?: string
  targetProcessFinalStateKnown?: boolean
  resultReasonCode?: string
}): string | undefined {
  if (input.targetTerminationReason === 'timeout') return 'runtime_command_timeout'
  if (input.targetTerminationReason === 'output_limit') return 'runtime_command_output_limit'
  if (input.targetTerminationReason === 'resource_limit') {
    return 'runtime_workspace_write_resource_limit_exceeded'
  }
  if (input.targetTerminationReason === 'host_cancellation') {
    return input.targetProcessFinalStateKnown === false
      ? 'runtime_command_cancellation_unconfirmed'
      : 'runtime_command_cancelled'
  }
  return input.resultReasonCode
    && isRuntimeCommandTerminationIntentReasonCode(input.resultReasonCode)
    ? input.resultReasonCode
    : undefined
}

export interface RuntimeCommandFactBinding {
  readonly commandId: string
  readonly runnerKind: Extract<
    CommandRunnerKind,
    | 'general_run_command'
        | 'registered_workspace_command'
  >
  readonly prepared: true
  readonly executionControl?: RuntimeCommandExecutionLeaseBinding
  currentVersion(): number
  commitHostDirectResult?(payload: RuntimeCommandHostDirectResultPayload): void
  spawnObserved(
    payload?: Pick<RuntimeCommandTransitionPayload, 'sandboxAttempt' | 'evidenceRef'>,
  ): void
  backgrounded(
    payload?: Pick<RuntimeCommandTransitionPayload, 'sandboxAttempt' | 'evidenceRef' | 'logRef'>,
  ): RuntimeCommandBackgroundedReceipt
  terminationRequested(
    payload: Pick<RuntimeCommandTransitionPayload, 'reasonCode' | 'sandboxAttempt' | 'evidenceRef'>,
  ): void
  orphanedUnconfirmed(
    payload?: Pick<RuntimeCommandTransitionPayload, 'sandboxAttempt' | 'evidenceRef' | 'logRef'>,
  ): void
  settled(payload: RuntimeCommandTransitionPayload): void
}

type RuntimeCommandAppendEventType = Exclude<RuntimeCommandLifecycleEventType, 'prepared'>

const APPROVED_TRANSITIONS: Readonly<
  Record<RuntimeCommandAggregateState, ReadonlySet<RuntimeCommandAppendEventType>>
> = {
  prepared: new Set(['spawn_observed', 'settled', 'orphaned_unconfirmed']),
  spawn_observed: new Set([
    'backgrounded',
    'termination_requested',
    'settled',
    'orphaned_unconfirmed',
  ]),
  backgrounded: new Set([
    'termination_requested',
    'settled',
    'orphaned_unconfirmed',
  ]),
  termination_requested: new Set(['settled', 'orphaned_unconfirmed']),
  settled: new Set(),
  // An orphan remains part of the append-only audit trail. A later authenticated
  // terminal receipt may resolve it, but the store must prove the target spawn
  // truth from the journal entry immediately preceding the orphan.
  orphaned_unconfirmed: new Set(['settled']),
}

const FORBIDDEN_SAFE_PAYLOAD_KEYS = new Set([
  'command',
  'argv',
  'stdout',
  'stderr',
  'environment',
  'env',
  'secret',
  'absolutePath',
  'providerTranscript',
])

const OMIT_CANONICAL_VALUE = Symbol('omit-runtime-command-canonical-value')

export class RuntimeCommandFactError extends Error {
  readonly code: RuntimeCommandFactErrorCode

  constructor(code: RuntimeCommandFactErrorCode, message: string = code) {
    super(message)
    this.name = 'RuntimeCommandFactError'
    this.code = code
  }
}

export function validateRuntimeCommandTransition(
  current: RuntimeCommandAggregateState,
  eventType: RuntimeCommandAppendEventType,
): { ok: true } | { ok: false; code: 'runtime_command_fact_invalid_transition' } {
  return APPROVED_TRANSITIONS[current]?.has(eventType) === true
    ? { ok: true }
    : { ok: false, code: 'runtime_command_fact_invalid_transition' }
}

export function hasRuntimeCommandLifecycleTruthSemantics(
  eventType: RuntimeCommandLifecycleEventType,
  targetProcessSpawnState: RuntimeCommandTargetProcessSpawnState,
  finalStateKnown: boolean,
): boolean {
  if (eventType === 'prepared') {
    return targetProcessSpawnState === 'not_started' && finalStateKnown === false
  }
  if (
    eventType === 'spawn_observed'
    || eventType === 'backgrounded'
    || eventType === 'termination_requested'
  ) {
    return targetProcessSpawnState === 'started' && finalStateKnown === false
  }
  if (eventType === 'settled') {
    return targetProcessSpawnState !== 'unknown' && finalStateKnown === true
  }
  return targetProcessSpawnState === 'unknown' && finalStateKnown === false
}

export function hasRuntimeCommandLifecycleOptionalFieldSemantics(
  eventType: RuntimeCommandLifecycleEventType,
  fields: Readonly<Pick<
    RuntimeCommandTransitionPayload,
    'reasonCode' | 'exitCode' | 'signal'
  >>,
): boolean {
  const hasReasonCode = Object.prototype.hasOwnProperty.call(fields, 'reasonCode')
  const hasExitCode = Object.prototype.hasOwnProperty.call(fields, 'exitCode')
  const hasSignal = Object.prototype.hasOwnProperty.call(fields, 'signal')

  if (
    eventType === 'prepared'
    || eventType === 'spawn_observed'
    || eventType === 'backgrounded'
  ) {
    return !hasReasonCode && !hasExitCode && !hasSignal
  }
  if (eventType === 'termination_requested') {
    return !hasExitCode && !hasSignal
  }
  if (eventType === 'settled') {
    return true
  }
  return hasReasonCode
    && fields.reasonCode === RUNTIME_COMMAND_ORPHANED_UNCONFIRMED_REASON_CODE
    && !hasExitCode
    && !hasSignal
}

export function reduceRuntimeCommandAggregate(
  aggregate: RuntimeCommandAggregate,
  eventType: RuntimeCommandAppendEventType,
  payload: RuntimeCommandTransitionPayload,
  eventId: string,
  observedAt: string,
): RuntimeCommandAggregate {
  const transition = validateRuntimeCommandTransition(aggregate.state, eventType)
  if (!transition.ok) {
    throw new RuntimeCommandFactError(transition.code)
  }

  const settledTargetMatchesPriorTruth = eventType !== 'settled'
    || aggregate.state === 'orphaned_unconfirmed'
    || payload.targetProcessSpawnState === (
      aggregate.state === 'prepared' ? 'not_started' : 'started'
    )
  if (
    !hasRuntimeCommandLifecycleTruthSemantics(
      eventType,
      payload.targetProcessSpawnState,
      payload.finalStateKnown,
    )
    || !settledTargetMatchesPriorTruth
  ) {
    throw new RuntimeCommandFactError('runtime_command_fact_invalid_transition')
  }

  const effectiveOptionalFields = eventType === 'orphaned_unconfirmed'
    && !Object.prototype.hasOwnProperty.call(payload, 'reasonCode')
    ? { ...payload, reasonCode: RUNTIME_COMMAND_ORPHANED_UNCONFIRMED_REASON_CODE }
    : payload
  if (!hasRuntimeCommandLifecycleOptionalFieldSemantics(eventType, effectiveOptionalFields)) {
    throw new RuntimeCommandFactError('runtime_command_fact_invalid_transition')
  }

  const reduced: RuntimeCommandAggregate = {
    ...aggregate,
    version: aggregate.version + 1,
    state: eventType,
    ...(payload.sandboxAttempt !== undefined ? { sandboxAttempt: payload.sandboxAttempt } : {}),
    ...(payload.evidenceRef !== undefined ? { evidenceRef: payload.evidenceRef } : {}),
    ...(payload.logRef !== undefined ? { logRef: payload.logRef } : {}),
    updatedAt: observedAt,
    lastEventId: eventId,
  }

  if (eventType === 'spawn_observed' || eventType === 'backgrounded') {
    reduced.targetProcessSpawnState = 'started'
    reduced.finalStateKnown = false
    delete reduced.terminalReasonCode
    delete reduced.exitCode
    delete reduced.signal
    delete reduced.terminalAt
  } else if (eventType === 'termination_requested') {
    reduced.targetProcessSpawnState = 'started'
    reduced.finalStateKnown = false
    delete reduced.terminalReasonCode
    if (payload.reasonCode !== undefined) {
      reduced.terminalReasonCode = payload.reasonCode
    }
    delete reduced.exitCode
    delete reduced.signal
    delete reduced.terminalAt
  } else if (eventType === 'settled') {
    reduced.targetProcessSpawnState = payload.targetProcessSpawnState
    reduced.finalStateKnown = true
    delete reduced.terminalReasonCode
    if (payload.reasonCode !== undefined) {
      reduced.terminalReasonCode = payload.reasonCode
    }
    delete reduced.exitCode
    if (payload.exitCode !== undefined) {
      reduced.exitCode = payload.exitCode
    }
    delete reduced.signal
    if (payload.signal !== undefined) {
      reduced.signal = payload.signal
    }
    reduced.terminalAt = observedAt
  } else {
    reduced.targetProcessSpawnState = 'unknown'
    reduced.finalStateKnown = false
    reduced.terminalReasonCode = RUNTIME_COMMAND_ORPHANED_UNCONFIRMED_REASON_CODE
    delete reduced.exitCode
    delete reduced.signal
    reduced.terminalAt = observedAt
  }

  return reduced
}

export function canonicalRuntimeCommandSafeJson(value: unknown): string {
  try {
    const canonicalValue = canonicalRuntimeCommandSafeValue(value, new Set())
    if (canonicalValue === OMIT_CANONICAL_VALUE) {
      throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
    }
    return JSON.stringify(canonicalValue)
  } catch (error) {
    if (error instanceof RuntimeCommandFactError) {
      throw error
    }
    throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
  }
}

export function runtimeCommandEventId(commandId: string, sequence: number): string {
  return `runtime-command:${commandId}:event:${sequence}`
}

export function runtimeCommandOutboxId(commandId: string, sequence: number): string {
  return `runtime-command:${commandId}:outbox:${sequence}`
}

export function runtimeCommandLedgerDraftId(commandId: string, sequence: number): string {
  return `runtime-command:${commandId}:ledger-draft:${sequence}`
}

function canonicalRuntimeCommandSafeValue(
  value: unknown,
  ancestors: Set<object>,
): unknown | typeof OMIT_CANONICAL_VALUE {
  if (value === undefined) {
    return OMIT_CANONICAL_VALUE
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
    }
    return value
  }
  if (typeof value !== 'object') {
    throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
  }
  if (ancestors.has(value)) {
    throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
  }

  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      for (const key of Object.keys(value)) {
        if (FORBIDDEN_SAFE_PAYLOAD_KEYS.has(key)) {
          throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
        }
      }
      const canonicalArray = new Array<unknown>(value.length)
      for (let index = 0; index < value.length; index += 1) {
        const canonicalEntry = canonicalRuntimeCommandSafeValue(value[index], ancestors)
        canonicalArray[index] = canonicalEntry === OMIT_CANONICAL_VALUE ? null : canonicalEntry
      }
      return canonicalArray
    }

    const record = value as Record<string, unknown>
    const entries: [string, unknown][] = []
    for (const key of Object.keys(record).sort()) {
      if (FORBIDDEN_SAFE_PAYLOAD_KEYS.has(key)) {
        throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
      }
      const canonicalEntry = canonicalRuntimeCommandSafeValue(record[key], ancestors)
      if (canonicalEntry !== OMIT_CANONICAL_VALUE) {
        entries.push([key, canonicalEntry])
      }
    }
    return Object.fromEntries(entries)
  } finally {
    ancestors.delete(value)
  }
}
