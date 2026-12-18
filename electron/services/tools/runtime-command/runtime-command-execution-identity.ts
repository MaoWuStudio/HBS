// SPDX-License-Identifier: MPL-2.0
import {
  reconcileRuntimeCommandTerminalVersion,
  type RuntimeCommandBackgroundedReceipt,
  type RuntimeCommandExecutionId,
  type RuntimeCommandExecutionLeaseBinding,
  type RuntimeCommandLeaseTokenHash,
} from '@shared/commands/runtimeCommandExecutionIdentity'

export const RUNTIME_COMMAND_EXECUTION_CONTROL_SCHEMA_VERSION = 1 as const

export const RUNTIME_COMMAND_EXECUTION_CONTROL_ERROR_CODES = [
  'runtime_command_execution_identity_invalid',
  'runtime_command_execution_lease_hash_invalid',
  'runtime_command_execution_control_record_invalid',
  'runtime_command_execution_control_record_unsafe',
  'runtime_command_execution_control_version_conflict',
  'runtime_command_execution_control_invalid_transition',
  'runtime_command_execution_background_receipt_invalid',
  'runtime_command_execution_recovery_unknown',
] as const

export type RuntimeCommandExecutionControlErrorCode =
  typeof RUNTIME_COMMAND_EXECUTION_CONTROL_ERROR_CODES[number]

export class RuntimeCommandExecutionControlError extends Error {
  readonly name = 'RuntimeCommandExecutionControlError'

  constructor(readonly code: RuntimeCommandExecutionControlErrorCode) {
    super(code)
  }
}

export type RuntimeCommandExecutionControlState =
  | 'reserved'
  | 'foreground_owned'
  | 'handoff_pending'
  | 'background_owned'
  | 'termination_requested'
  | 'settled'
  | 'unknown'

export type RuntimeCommandExecutionObservation =
  | 'alive'
  | 'unknown'
  | 'terminated_confirmed'

export interface RuntimeCommandExecutionControlRecord {
  readonly schemaVersion: typeof RUNTIME_COMMAND_EXECUTION_CONTROL_SCHEMA_VERSION
  readonly commandId: string
  readonly executionId: RuntimeCommandExecutionId
  readonly leaseTokenHash: RuntimeCommandLeaseTokenHash
  readonly leaseEpoch: number
  readonly version: number
  readonly state: RuntimeCommandExecutionControlState
  readonly observation: RuntimeCommandExecutionObservation
  readonly backgroundedReceipt?: RuntimeCommandBackgroundedReceipt
}

export interface RuntimeCommandExecutionControlTransitionInput {
  readonly expectedVersion: number
  readonly nextState: RuntimeCommandExecutionControlState
  readonly observation: RuntimeCommandExecutionObservation
  readonly backgroundedReceipt?: unknown
}

export interface RuntimeCommandExecutionRecoveryAggregate {
  readonly commandId: unknown
  readonly state: unknown
  readonly version: unknown
  readonly lastEventId: unknown
  readonly lastPayloadSha256: unknown
  readonly executionId: unknown
}

export interface RuntimeCommandExecutionBrokerSnapshot {
  readonly commandId?: unknown
  readonly executionId?: unknown
  readonly leaseTokenHash?: unknown
  readonly leaseEpoch?: unknown
  readonly controlVersion?: unknown
  readonly state?: unknown
  readonly observation?: unknown
  readonly terminal?: unknown
}

export interface RuntimeCommandExecutionTerminalObservation {
  readonly finalStateKnown: true
  readonly targetProcessSpawnState: 'not_started' | 'started' | 'unknown'
  readonly reasonCode?: string
  readonly exitCode?: number | null
  readonly signal?: string | null
}

export type RuntimeCommandExecutionRecoveryDecision =
  | {
      readonly action: 'settle'
      readonly observation: 'terminated_confirmed'
      readonly terminal: RuntimeCommandExecutionTerminalObservation
      readonly controlVersion: number
      readonly implicitTerminationRequested: boolean
      readonly reconciledLeaseEpoch?: number
      readonly nativeControlVersion?: number
    }
  | {
      readonly action: 'orphan_unknown'
      readonly observation: 'unknown'
      readonly reasonCode: 'runtime_command_execution_recovery_unknown'
    }

const EXECUTION_ID_RE = /^runtime-execution-[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const SHA256_RE = /^[0-9a-f]{64}$/
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/
const SAFE_REASON_CODE_RE = /^[a-z0-9][a-z0-9._:-]{0,199}$/

const CONTROL_STATES = new Set<RuntimeCommandExecutionControlState>([
  'reserved',
  'foreground_owned',
  'handoff_pending',
  'background_owned',
  'termination_requested',
  'settled',
  'unknown',
])

const OBSERVATIONS = new Set<RuntimeCommandExecutionObservation>([
  'alive',
  'unknown',
  'terminated_confirmed',
])

const CONTROL_RECORD_KEYS = new Set([
  'schemaVersion',
  'commandId',
  'executionId',
  'leaseTokenHash',
  'leaseEpoch',
  'version',
  'state',
  'observation',
  'backgroundedReceipt',
])

const BACKGROUNDED_RECEIPT_KEYS = new Set([
  'commandId',
  'eventId',
  'sequence',
  'aggregateVersion',
  'payloadSha256',
])

const FORBIDDEN_EXACT_KEYS = new Set([
  'command',
  'argv',
  'stdout',
  'stderr',
  'environment',
  'env',
  'path',
  'pid',
  'token',
  'handle',
  'rawcommand',
  'rawargv',
  'rawtoken',
  'leasetoken',
  'processhandle',
])

const APPROVED_TRANSITIONS: Readonly<
  Record<RuntimeCommandExecutionControlState, ReadonlySet<RuntimeCommandExecutionControlState>>
> = {
  reserved: new Set(['foreground_owned', 'termination_requested', 'settled', 'unknown']),
  foreground_owned: new Set(['handoff_pending', 'termination_requested', 'settled', 'unknown']),
  handoff_pending: new Set(['background_owned', 'termination_requested', 'settled', 'unknown']),
  background_owned: new Set(['termination_requested', 'settled', 'unknown']),
  termination_requested: new Set(['settled', 'unknown']),
  settled: new Set(),
  unknown: new Set(),
}

export function validateRuntimeCommandExecutionId(value: unknown): RuntimeCommandExecutionId {
  if (typeof value !== 'string' || !EXECUTION_ID_RE.test(value)) {
    throw controlError('runtime_command_execution_identity_invalid')
  }
  return value as RuntimeCommandExecutionId
}

export function validateRuntimeCommandLeaseTokenHash(value: unknown): RuntimeCommandLeaseTokenHash {
  if (typeof value !== 'string' || !SHA256_RE.test(value)) {
    throw controlError('runtime_command_execution_lease_hash_invalid')
  }
  return value as RuntimeCommandLeaseTokenHash
}

export function validateRuntimeCommandBackgroundedReceipt(
  value: unknown,
): RuntimeCommandBackgroundedReceipt {
  assertNoUnsafeKeys(value)
  if (!isRecord(value) || !hasOnlyKeys(value, BACKGROUNDED_RECEIPT_KEYS)) {
    throw controlError('runtime_command_execution_background_receipt_invalid')
  }
  const commandId = validateSafeCommandId(value.commandId, 'runtime_command_execution_background_receipt_invalid')
  const sequence = positiveInteger(value.sequence, 'runtime_command_execution_background_receipt_invalid')
  const aggregateVersion = positiveInteger(
    value.aggregateVersion,
    'runtime_command_execution_background_receipt_invalid',
  )
  if (
    sequence !== aggregateVersion
    || typeof value.payloadSha256 !== 'string'
    || !SHA256_RE.test(value.payloadSha256)
    || value.eventId !== `runtime-command:${commandId}:event:${sequence}`
  ) {
    throw controlError('runtime_command_execution_background_receipt_invalid')
  }
  return {
    commandId,
    eventId: value.eventId,
    sequence,
    aggregateVersion,
    payloadSha256: value.payloadSha256,
  }
}

export function validateRuntimeCommandExecutionControlRecord(
  value: unknown,
): RuntimeCommandExecutionControlRecord {
  assertNoUnsafeKeys(value)
  if (!isRecord(value) || !hasOnlyKeys(value, CONTROL_RECORD_KEYS)) {
    throw controlError('runtime_command_execution_control_record_invalid')
  }
  if (value.schemaVersion !== RUNTIME_COMMAND_EXECUTION_CONTROL_SCHEMA_VERSION) {
    throw controlError('runtime_command_execution_control_record_invalid')
  }
  const commandId = validateSafeCommandId(value.commandId, 'runtime_command_execution_control_record_invalid')
  const executionId = validateRuntimeCommandExecutionId(value.executionId)
  const leaseTokenHash = validateRuntimeCommandLeaseTokenHash(value.leaseTokenHash)
  const leaseEpoch = positiveInteger(value.leaseEpoch, 'runtime_command_execution_control_record_invalid')
  const version = positiveInteger(value.version, 'runtime_command_execution_control_record_invalid')
  if (!CONTROL_STATES.has(value.state as RuntimeCommandExecutionControlState)) {
    throw controlError('runtime_command_execution_control_record_invalid')
  }
  if (!OBSERVATIONS.has(value.observation as RuntimeCommandExecutionObservation)) {
    throw controlError('runtime_command_execution_control_record_invalid')
  }
  const state = value.state as RuntimeCommandExecutionControlState
  const observation = value.observation as RuntimeCommandExecutionObservation
  assertStateObservation(state, observation)

  let backgroundedReceipt: RuntimeCommandBackgroundedReceipt | undefined
  if (value.backgroundedReceipt !== undefined) {
    backgroundedReceipt = validateRuntimeCommandBackgroundedReceipt(value.backgroundedReceipt)
    if (backgroundedReceipt.commandId !== commandId) {
      throw controlError('runtime_command_execution_background_receipt_invalid')
    }
  }
  if (
    (state === 'handoff_pending' || state === 'background_owned')
    && !backgroundedReceipt
  ) {
    throw controlError('runtime_command_execution_background_receipt_invalid')
  }
  if (
    (state === 'reserved' || state === 'foreground_owned')
    && backgroundedReceipt
  ) {
    throw controlError('runtime_command_execution_control_record_invalid')
  }

  return {
    schemaVersion: RUNTIME_COMMAND_EXECUTION_CONTROL_SCHEMA_VERSION,
    commandId,
    executionId,
    leaseTokenHash,
    leaseEpoch,
    version,
    state,
    observation,
    ...(backgroundedReceipt ? { backgroundedReceipt } : {}),
  }
}

export function canonicalizeRuntimeCommandExecutionControlRecord(value: unknown): string {
  return JSON.stringify(sortCanonicalValue(validateRuntimeCommandExecutionControlRecord(value)))
}

export function transitionRuntimeCommandExecutionControl(
  currentValue: unknown,
  input: RuntimeCommandExecutionControlTransitionInput,
): RuntimeCommandExecutionControlRecord {
  const current = validateRuntimeCommandExecutionControlRecord(currentValue)
  if (!Number.isInteger(input.expectedVersion) || input.expectedVersion !== current.version) {
    throw controlError('runtime_command_execution_control_version_conflict')
  }
  if (
    !CONTROL_STATES.has(input.nextState)
    || !APPROVED_TRANSITIONS[current.state].has(input.nextState)
  ) {
    throw controlError('runtime_command_execution_control_invalid_transition')
  }

  let backgroundedReceipt = current.backgroundedReceipt
  if (input.backgroundedReceipt !== undefined) {
    const supplied = validateRuntimeCommandBackgroundedReceipt(input.backgroundedReceipt)
    if (supplied.commandId !== current.commandId) {
      throw controlError('runtime_command_execution_background_receipt_invalid')
    }
    if (
      backgroundedReceipt
      && canonicalReceipt(backgroundedReceipt) !== canonicalReceipt(supplied)
    ) {
      throw controlError('runtime_command_execution_background_receipt_invalid')
    }
    backgroundedReceipt = supplied
  }
  if (
    (input.nextState === 'handoff_pending' || input.nextState === 'background_owned')
    && !backgroundedReceipt
  ) {
    throw controlError('runtime_command_execution_background_receipt_invalid')
  }

  return validateRuntimeCommandExecutionControlRecord({
    ...current,
    version: current.version + 1,
    state: input.nextState,
    observation: input.observation,
    ...(backgroundedReceipt ? { backgroundedReceipt } : {}),
  })
}

export function decideRuntimeCommandExecutionRecovery(input: {
  readonly aggregate: RuntimeCommandExecutionRecoveryAggregate
  readonly control?: unknown
  readonly broker?: RuntimeCommandExecutionBrokerSnapshot | null
}): RuntimeCommandExecutionRecoveryDecision {
  const orphanUnknown = (): RuntimeCommandExecutionRecoveryDecision => ({
    action: 'orphan_unknown',
    observation: 'unknown',
    reasonCode: 'runtime_command_execution_recovery_unknown',
  })

  let control: RuntimeCommandExecutionControlRecord
  try {
    control = validateRuntimeCommandExecutionControlRecord(input.control)
  } catch {
    return orphanUnknown()
  }
  const aggregate = input.aggregate
  const broker = input.broker
  if (
    !isRecord(aggregate)
    || !broker
    || !isRecord(broker)
    || aggregate.commandId !== control.commandId
    || aggregate.executionId !== control.executionId
    || broker.commandId !== control.commandId
    || broker.executionId !== control.executionId
    || broker.leaseTokenHash !== control.leaseTokenHash
  ) {
    return orphanUnknown()
  }

  if (broker.observation === 'terminated_confirmed' && broker.state === 'settled') {
    const brokerControlVersion = positiveIntegerOrNull(broker.controlVersion)
    const terminal = validateTerminalObservationOrNull(broker.terminal)
    if (brokerControlVersion === null || !terminal || typeof broker.leaseEpoch !== 'number') return orphanUnknown()
    const reconciled = reconcileRuntimeCommandTerminalVersion(control, {
      ...terminal, controlVersion: brokerControlVersion, leaseEpoch: broker.leaseEpoch,
    })
    const delta = brokerControlVersion - control.version
    if (!reconciled && (broker.leaseEpoch !== control.leaseEpoch || (delta !== 1 && delta !== 2))) return orphanUnknown()
    return {
      action: 'settle',
      observation: 'terminated_confirmed',
      terminal,
      controlVersion: brokerControlVersion,
      implicitTerminationRequested: !reconciled && delta === 2,
      ...(reconciled?.leaseEpoch !== undefined ? { reconciledLeaseEpoch: reconciled.leaseEpoch } : {}),
      ...(reconciled ? { nativeControlVersion: brokerControlVersion } : {}),
    }
  }

  // Restart recovery is receipt-only. A live-looking snapshot cannot recreate
  // process-control authority across Host lifetimes.
  return orphanUnknown()
}

function positiveIntegerOrNull(value: unknown): number | null {
  return Number.isSafeInteger(value) && (value as number) > 0 ? value as number : null
}

export function validateTerminalObservationOrNull(
  value: unknown,
): RuntimeCommandExecutionTerminalObservation | null {
  if (!isRecord(value)) return null
  const allowed = new Set([
    'finalStateKnown',
    'targetProcessSpawnState',
    'reasonCode',
    'exitCode',
    'signal',
  ])
  if (!hasOnlyKeys(value, allowed) || value.finalStateKnown !== true) return null
  if (!['not_started', 'started', 'unknown'].includes(String(value.targetProcessSpawnState))) return null
  if (
    value.exitCode !== undefined
    && value.exitCode !== null
    && (!Number.isInteger(value.exitCode) || !Number.isSafeInteger(value.exitCode))
  ) return null
  if (
    value.signal !== undefined
    && value.signal !== null
    && (typeof value.signal !== 'string' || value.signal.length === 0 || value.signal.length > 64)
  ) return null
  if (
    value.reasonCode !== undefined
    && (typeof value.reasonCode !== 'string' || !SAFE_REASON_CODE_RE.test(value.reasonCode))
  ) return null
  return {
    finalStateKnown: true,
    targetProcessSpawnState: value.targetProcessSpawnState as RuntimeCommandExecutionTerminalObservation['targetProcessSpawnState'],
    ...(value.reasonCode !== undefined ? { reasonCode: value.reasonCode as string } : {}),
    ...(value.exitCode !== undefined ? { exitCode: value.exitCode as number | null } : {}),
    ...(value.signal !== undefined ? { signal: value.signal as string | null } : {}),
  }
}

function assertStateObservation(
  state: RuntimeCommandExecutionControlState,
  observation: RuntimeCommandExecutionObservation,
): void {
  const valid = state === 'reserved'
    ? observation === 'unknown'
    : state === 'foreground_owned' || state === 'handoff_pending' || state === 'background_owned'
      ? observation === 'alive'
      : state === 'termination_requested'
        ? observation === 'alive' || observation === 'unknown'
        : state === 'settled'
          ? observation === 'terminated_confirmed'
          : observation === 'unknown'
  if (!valid) {
    throw controlError('runtime_command_execution_control_record_invalid')
  }
}

function validateSafeCommandId(
  value: unknown,
  errorCode: RuntimeCommandExecutionControlErrorCode,
): string {
  if (typeof value !== 'string' || !SAFE_ID_RE.test(value)) {
    throw controlError(errorCode)
  }
  return value
}

function positiveInteger(
  value: unknown,
  errorCode: RuntimeCommandExecutionControlErrorCode,
): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) {
    throw controlError(errorCode)
  }
  return value as number
}

function canonicalReceipt(receipt: RuntimeCommandBackgroundedReceipt): string {
  return JSON.stringify(sortCanonicalValue(receipt))
}

function sortCanonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortCanonicalValue)
  if (!isRecord(value)) return value
  const result: Record<string, unknown> = {}
  for (const key of Object.keys(value).sort()) {
    result[key] = sortCanonicalValue(value[key])
  }
  return result
}

function assertNoUnsafeKeys(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) assertNoUnsafeKeys(item)
    return
  }
  if (!isRecord(value)) return
  for (const [key, child] of Object.entries(value)) {
    const normalized = key.toLowerCase()
    if (
      FORBIDDEN_EXACT_KEYS.has(normalized)
      || normalized.endsWith('path')
      || normalized.endsWith('pid')
      || normalized.endsWith('handle')
      || (normalized.endsWith('token') && !normalized.endsWith('tokenhash'))
    ) {
      throw controlError('runtime_command_execution_control_record_unsafe')
    }
    assertNoUnsafeKeys(child)
  }
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => allowed.has(key))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function controlError(code: RuntimeCommandExecutionControlErrorCode): RuntimeCommandExecutionControlError {
  return new RuntimeCommandExecutionControlError(code)
}
