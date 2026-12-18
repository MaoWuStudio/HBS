// SPDX-License-Identifier: MPL-2.0
import {
  parseCommandExecutionSandboxAttemptTruth,
  type CommandExecutionSandboxAttemptTruth,
} from '../../commands/commandExecutionSandboxAttempt'
import {
  RUNTIME_COMMAND_FACT_SCHEMA_VERSION,
  RuntimeCommandFactError,
  hasRuntimeCommandSandboxAttemptLifecycleConsistency,
  hasRuntimeCommandLifecycleOptionalFieldSemantics,
  hasRuntimeCommandLifecycleTruthSemantics,
  runtimeCommandLedgerDraftId,
  type RuntimeCommandAggregate,
  type RuntimeCommandAggregateState,
  type RuntimeCommandCapabilityName,
  type RuntimeCommandJournalEvent,
  type RuntimeCommandProcessRunnerKind,
  type RuntimeCommandTargetProcessSpawnState,
} from '../../commands/runtimeCommandFactSpine'
import {
  RUNTIME_EVENT_DRAFT_SCHEMA_VERSION,
  type RuntimeEventDraftFacts,
} from '../runtimeEventEnvelope'
import type { RuntimeCommandLifecycleFacts } from '../runtimeCommandLifecycleFacts'
import type { RuntimeEventDraftRecord } from './runtimeEventDraftIngestion'

const LIFECYCLE_FACT_KEYS = new Set([
  'schemaVersion',
  'commandId',
  'journalSequence',
  'aggregateVersion',
  'lifecycleEventType',
  'aggregateState',
  'capabilityName',
  'runnerKind',
  'targetProcessSpawnState',
  'finalStateKnown',
  'reasonCode',
  'exitCode',
  'signal',
  'sandboxAttempt',
])

const DEFAULT_HOST_SHELL_ATTEMPT_KEYS = new Set([
  'schemaVersion',
  'capabilityName',
  'runnerKind',
  'attemptKind',
  'sandboxRequested',
  'sandboxProfile',
  'executionDisposition',
  'canFallbackToUnsandboxed',
])

const HOST_FULL_ACCESS_EXECUTION_ATTEMPT_KEYS = new Set([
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

const FUTURE_WINDOWS_SANDBOX_ATTEMPT_KEYS = new Set([
  'schemaVersion',
  'capabilityName',
  'runnerKind',
  'attemptKind',
  'sandboxRequested',
  'sandboxProfile',
  'eligibility',
  'executionDisposition',
  'helperInvoked',
  'canFallbackToUnsandboxed',
])

const WINDOWS_SANDBOX_ATTEMPT_KEYS = new Set([
  ...FUTURE_WINDOWS_SANDBOX_ATTEMPT_KEYS,
  'reasonCode',
])

const WINDOWS_COMMAND_RUNNER_SANDBOX_ATTEMPT_KEYS = new Set([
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
])

const WINDOWS_COMMAND_RUNNER_SANDBOX_ATTEMPT_V2_KEYS = new Set([
  ...WINDOWS_COMMAND_RUNNER_SANDBOX_ATTEMPT_KEYS,
  'sharedProfile',
  'backendKind',
  'filesystemIsolation',
  'networkIsolation',
  'childProcessContainment',
  'helperIdentityRef',
])

const WINDOWS_COMMAND_RUNNER_SANDBOX_ATTEMPT_V3_KEYS = new Set([
  ...WINDOWS_COMMAND_RUNNER_SANDBOX_ATTEMPT_V2_KEYS,
  'temporaryLayoutCleanup',
  'securityRecovery',
])

const WINDOWS_COMMAND_RUNNER_SANDBOX_ATTEMPT_V4_KEYS = new Set([
  ...WINDOWS_COMMAND_RUNNER_SANDBOX_ATTEMPT_V3_KEYS,
  'attemptId',
  'writeScopeRef',
  'candidateRef',
  'authorityDisposition',
  'writebackDisposition',
  'operation',
  'nativeReceiptRef',
])

const WINDOWS_COMMAND_RUNNER_SANDBOX_ATTEMPT_V5_KEYS = new Set([
  ...WINDOWS_COMMAND_RUNNER_SANDBOX_ATTEMPT_V3_KEYS,
  'readRootSetRef',
  'enforcementDisposition',
  'securityMutationOperations',
  'securityRestore',
])

const WINDOWS_COMMAND_RUNNER_SANDBOX_ATTEMPT_V6_KEYS = new Set([
  ...WINDOWS_COMMAND_RUNNER_SANDBOX_ATTEMPT_V4_KEYS,
  'readRootSetRef',
  'enforcementDisposition',
  'securityMutationOperations',
  'securityRestore',
])

const STATES = new Set<RuntimeCommandAggregateState>([
  'prepared',
  'spawn_observed',
  'backgrounded',
  'termination_requested',
  'settled',
  'orphaned_unconfirmed',
])

const CAPABILITY_RUNNERS: Readonly<Record<RuntimeCommandCapabilityName, RuntimeCommandProcessRunnerKind>> = {
  run_command: 'general_run_command',
  run_workspace_command: 'registered_workspace_command',
}

export function parseRuntimeCommandLifecycleFacts(
  value: unknown,
): RuntimeCommandLifecycleFacts | undefined {
  if (!isRecord(value) || !hasOnlyKeys(value, LIFECYCLE_FACT_KEYS)) return undefined
  if (
    value.schemaVersion !== RUNTIME_COMMAND_FACT_SCHEMA_VERSION
    || !isSafeIdentifier(value.commandId)
    || !isPositiveInteger(value.journalSequence)
    || value.aggregateVersion !== value.journalSequence
    || !isAggregateState(value.lifecycleEventType)
    || !isAggregateState(value.aggregateState)
    || value.aggregateState !== value.lifecycleEventType
    || !isCapabilityName(value.capabilityName)
    || !isProcessRunnerKind(value.runnerKind)
    || value.runnerKind !== CAPABILITY_RUNNERS[value.capabilityName]
    || !isTargetSpawnState(value.targetProcessSpawnState)
    || typeof value.finalStateKnown !== 'boolean'
    || ('reasonCode' in value && !isSafeReasonCode(value.reasonCode))
    || ('exitCode' in value && value.exitCode !== null && !Number.isInteger(value.exitCode))
    || ('signal' in value && value.signal !== null && !isSafeIdentifier(value.signal))
  ) {
    return undefined
  }

  if (!hasRuntimeCommandLifecycleTruthSemantics(
    value.lifecycleEventType,
    value.targetProcessSpawnState,
    value.finalStateKnown,
  )) {
    return undefined
  }

  const reasonCode = 'reasonCode' in value ? value.reasonCode as string : undefined
  const exitCode = 'exitCode' in value ? value.exitCode as number | null : undefined
  const signal = 'signal' in value ? value.signal as string | null : undefined
  const optionalFields = {
    ...('reasonCode' in value ? { reasonCode } : {}),
    ...('exitCode' in value ? { exitCode } : {}),
    ...('signal' in value ? { signal } : {}),
  }
  if (!hasRuntimeCommandLifecycleOptionalFieldSemantics(value.lifecycleEventType, optionalFields)) {
    return undefined
  }

  let sandboxAttempt: CommandExecutionSandboxAttemptTruth | undefined
  if ('sandboxAttempt' in value) {
    if (!hasExactSandboxAttemptKeys(value.sandboxAttempt)) return undefined
    sandboxAttempt = parseCommandExecutionSandboxAttemptTruth(value.sandboxAttempt)
    if (
      !sandboxAttempt
      || sandboxAttempt.capabilityName !== value.capabilityName
      || sandboxAttempt.runnerKind !== value.runnerKind
      || (
        (
          sandboxAttempt.attemptKind === 'windows_command_runner_sandbox'
          || sandboxAttempt.attemptKind === 'host_full_access_execution'
        )
        && sandboxAttempt.targetProcessSpawnState !== value.targetProcessSpawnState
      )
      || !hasRuntimeCommandSandboxAttemptLifecycleConsistency({
        eventType: value.lifecycleEventType,
        targetProcessSpawnState: value.targetProcessSpawnState,
        finalStateKnown: value.finalStateKnown,
        sandboxAttempt,
        ...(reasonCode ? { reasonCode } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
      })
    ) return undefined
  }

  return {
    schemaVersion: RUNTIME_COMMAND_FACT_SCHEMA_VERSION,
    commandId: value.commandId,
    journalSequence: value.journalSequence,
    aggregateVersion: value.aggregateVersion,
    lifecycleEventType: value.lifecycleEventType,
    aggregateState: value.aggregateState,
    capabilityName: value.capabilityName,
    runnerKind: value.runnerKind,
    targetProcessSpawnState: value.targetProcessSpawnState,
    finalStateKnown: value.finalStateKnown,
    ...(reasonCode !== undefined ? { reasonCode } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(signal !== undefined ? { signal } : {}),
    ...(sandboxAttempt ? { sandboxAttempt } : {}),
  }
}

export function createRuntimeCommandLifecycleDraftRecord(input: {
  aggregate: RuntimeCommandAggregate
  journal: RuntimeCommandJournalEvent
  outboxId: string
}): RuntimeEventDraftRecord {
  assertProjectionInput(input)
  const lifecycleFacts = parseRuntimeCommandLifecycleFacts({
    schemaVersion: RUNTIME_COMMAND_FACT_SCHEMA_VERSION,
    commandId: input.aggregate.commandId,
    journalSequence: input.journal.sequence,
    aggregateVersion: input.aggregate.version,
    lifecycleEventType: input.journal.eventType,
    aggregateState: input.aggregate.state,
    capabilityName: input.aggregate.capabilityName,
    runnerKind: input.aggregate.runnerKind,
    targetProcessSpawnState: input.aggregate.targetProcessSpawnState,
    finalStateKnown: input.aggregate.finalStateKnown,
    ...(input.aggregate.terminalReasonCode
      ? { reasonCode: input.aggregate.terminalReasonCode }
      : {}),
    ...(input.aggregate.exitCode !== undefined ? { exitCode: input.aggregate.exitCode } : {}),
    ...(input.aggregate.signal !== undefined ? { signal: input.aggregate.signal } : {}),
    ...(input.aggregate.sandboxAttempt ? { sandboxAttempt: input.aggregate.sandboxAttempt } : {}),
  })
  if (!lifecycleFacts) {
    throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
  }

  const draftId = runtimeCommandLedgerDraftId(input.aggregate.commandId, input.journal.sequence)
  const messageTimestamp = Date.parse(input.journal.observedAt)
  const facts: RuntimeEventDraftFacts = {
    status: input.aggregate.state,
    commandLifecycle: lifecycleFacts,
  }
  return {
    draftId,
    messageId: input.journal.eventId,
    messageRole: 'system',
    messageTimestamp,
    ingestionSource: 'runtime-command-outbox',
    draft: {
      schemaVersion: RUNTIME_EVENT_DRAFT_SCHEMA_VERSION,
      id: draftId,
      type: 'runtime.command.lifecycle',
      timestamp: input.journal.observedAt,
      actorRef: 'runtime-actor:host',
      ...(input.aggregate.sessionId ? { sessionId: input.aggregate.sessionId } : {}),
      toolResultRef: input.journal.eventId,
      objectRefs: [{
        kind: 'object',
        id: `runtime-command:${input.aggregate.commandId}`,
        label: input.aggregate.capabilityName,
        source: 'runtime-command',
        quality: 'strong',
      }],
      evidenceRefs: [{
        kind: 'evidence',
        id: input.journal.eventId,
        label: input.journal.eventType,
        source: 'runtime-command-journal',
        quality: 'strong',
      }],
      artifactRefs: [],
      storageRefs: [
        {
          kind: 'storage',
          id: `runtime-command:${input.aggregate.commandId}:journal`,
          label: 'runtime_command_journal',
          source: 'workbench.db',
          quality: 'locator',
        },
        {
          kind: 'storage',
          id: input.outboxId,
          label: 'runtime_command_outbox',
          source: 'workbench.db',
          quality: 'locator',
        },
      ],
      attribution: {
        source: 'runtime-command',
        capabilityId: input.aggregate.capabilityId,
        capabilityName: input.aggregate.capabilityName,
        capabilityKind: 'tool',
      },
      facts,
    },
  }
}

function assertProjectionInput(input: {
  aggregate: RuntimeCommandAggregate
  journal: RuntimeCommandJournalEvent
  outboxId: string
}) {
  if (
    input.aggregate.commandId !== input.journal.commandId
    || input.aggregate.version !== input.journal.sequence
    || input.aggregate.state !== input.journal.eventType
    || input.aggregate.lastEventId !== input.journal.eventId
    || !isSafeIdentifier(input.outboxId)
    || !Number.isFinite(Date.parse(input.journal.observedAt))
  ) {
    throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
  }
}

function isAggregateState(value: unknown): value is RuntimeCommandAggregateState {
  return typeof value === 'string' && STATES.has(value as RuntimeCommandAggregateState)
}

function isCapabilityName(value: unknown): value is RuntimeCommandCapabilityName {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(CAPABILITY_RUNNERS, value)
}

function isProcessRunnerKind(value: unknown): value is RuntimeCommandProcessRunnerKind {
  return value === 'general_run_command'
    || value === 'read_only_command'
    || value === 'verification_command'
    || value === 'registered_workspace_command'
}

function isTargetSpawnState(value: unknown): value is RuntimeCommandTargetProcessSpawnState {
  return value === 'not_started' || value === 'started' || value === 'unknown'
}

function isPositiveInteger(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) > 0
}

function isSafeIdentifier(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 240
    && /^[A-Za-z0-9_.:-]+$/.test(value)
}

function isSafeReasonCode(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 160
    && /^[A-Za-z0-9_.:-]+$/.test(value)
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => allowed.has(key))
}

function hasExactSandboxAttemptKeys(value: unknown): boolean {
  if (!isRecord(value)) return false
  if (value.attemptKind === 'default_host_shell') {
    return hasOnlyKeys(value, DEFAULT_HOST_SHELL_ATTEMPT_KEYS)
  }
  if (value.attemptKind === 'host_full_access_execution') {
    return hasOnlyKeys(value, HOST_FULL_ACCESS_EXECUTION_ATTEMPT_KEYS)
  }
  if (value.attemptKind === 'windows_command_runner_sandbox') {
    const allowedKeys = value.schemaVersion === 6
      ? WINDOWS_COMMAND_RUNNER_SANDBOX_ATTEMPT_V6_KEYS
      : value.schemaVersion === 5
        ? WINDOWS_COMMAND_RUNNER_SANDBOX_ATTEMPT_V5_KEYS
      : value.schemaVersion === 4
      ? WINDOWS_COMMAND_RUNNER_SANDBOX_ATTEMPT_V4_KEYS
      : value.schemaVersion === 3
        ? WINDOWS_COMMAND_RUNNER_SANDBOX_ATTEMPT_V3_KEYS
      : value.schemaVersion === 2
        ? WINDOWS_COMMAND_RUNNER_SANDBOX_ATTEMPT_V2_KEYS
        : value.schemaVersion === 1
          ? WINDOWS_COMMAND_RUNNER_SANDBOX_ATTEMPT_KEYS
          : undefined
    if (!allowedKeys) return false
    return hasOnlyKeys(
      value,
      allowedKeys,
    )
  }
  if (
    value.attemptKind !== 'future_windows_generic_argv_sandbox'
    && value.attemptKind !== 'windows_generic_argv_sandbox'
  ) {
    return false
  }
  const attemptKeys = value.attemptKind === 'future_windows_generic_argv_sandbox'
    ? FUTURE_WINDOWS_SANDBOX_ATTEMPT_KEYS
    : WINDOWS_SANDBOX_ATTEMPT_KEYS
  if (!hasOnlyKeys(value, attemptKeys)) return false
  const eligibility = isRecord(value.eligibility) ? value.eligibility : null
  if (!eligibility) return false
  return eligibility.status === 'eligible'
    ? hasOnlyKeys(eligibility, new Set(['status']))
    : eligibility.status === 'ineligible'
      && hasOnlyKeys(eligibility, new Set(['status', 'reasonCode']))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
