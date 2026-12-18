// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'crypto'
import type Database from 'better-sqlite3'
import { reconcileRuntimeCommandTerminalVersion } from '@shared/commands/runtimeCommandExecutionIdentity'
import { RuntimeCommandFactError } from '@shared/commands/runtimeCommandFactSpine'

export const RUNTIME_COMMAND_EXECUTION_CONTROL_SCHEMA_VERSION = 1 as const

export type RuntimeCommandExecutionControlState =
  | 'reserved'
  | 'foreground_owned'
  | 'handoff_pending'
  | 'background_owned'
  | 'termination_requested'
  | 'settled'
  | 'unknown'

export type RuntimeCommandExecutionControlEventType =
  | 'reserved'
  | 'target_spawn_observed'
  | 'background_handoff_requested'
  | 'background_handoff_committed'
  | 'lease_extended'
  | 'lease_rotated'
  | 'termination_requested'
  | 'settled'
  | 'marked_unknown'

export interface RuntimeCommandExecutionControlPrepareInput {
  executionId: string
  leaseTokenSha256: string
  encryptedLeaseCredential: string
  leaseEpoch: number
  brokerEndpointRef: string
  observedAt: string
}

export interface RuntimeCommandBackgroundCommitReceipt {
  commandId: string
  eventId: string
  sequence: number
  aggregateVersion: number
  payloadSha256: string
}

export interface RuntimeCommandExecutionControlTransitionPayload {
  targetProcessSpawnState?: 'not_started' | 'started' | 'unknown'
  brokerInstanceRef?: string
  leaseEpoch?: number
  leaseTokenSha256?: string
  encryptedLeaseCredential?: string
  leaseExpiresAt?: string
  backgroundCommitReceipt?: RuntimeCommandBackgroundCommitReceipt
  finalStateKnown?: boolean
  /** Native version when a terminal superseded an outstanding control operation. */
  nativeControlVersion?: number
  reasonCode?: string
  exitCode?: number | null
  signal?: string | null
}

export interface RuntimeCommandExecutionControlAppendInput {
  executionId: string
  expectedVersion: number
  eventType: Exclude<RuntimeCommandExecutionControlEventType, 'reserved'>
  payload: RuntimeCommandExecutionControlTransitionPayload
  observedAt: string
}

export interface RuntimeCommandExecutionControlRecord {
  commandId: string
  executionId: string
  version: number
  state: RuntimeCommandExecutionControlState
  leaseTokenSha256: string
  encryptedLeaseCredential: string
  leaseEpoch: number
  brokerEndpointRef: string
  brokerInstanceRef?: string
  backgroundedReceipt?: RuntimeCommandBackgroundCommitReceipt
  targetProcessSpawnState: 'not_started' | 'started' | 'unknown'
  finalStateKnown: boolean
  leaseExpiresAt?: string
  terminalReasonCode?: string
  exitCode?: number | null
  signal?: string | null
  createdAt: string
  updatedAt: string
  terminalAt?: string
  lastEventId: string
}

export interface RuntimeCommandExecutionControlJournalEvent {
  eventId: string
  commandId: string
  executionId: string
  sequence: number
  eventType: RuntimeCommandExecutionControlEventType
  payloadJson: string
  payloadSha256: string
  observedAt: string
}

export interface RuntimeCommandExecutionControlAppendResult {
  control: RuntimeCommandExecutionControlRecord
  journal: RuntimeCommandExecutionControlJournalEvent
  exactRetry: boolean
}

export interface RuntimeCommandExecutionControlStore {
  ensureSchema(): void
  getByCommandId(commandId: string): RuntimeCommandExecutionControlRecord | undefined
  getByExecutionId(executionId: string): RuntimeCommandExecutionControlRecord | undefined
  /** Stable command-ID pagination remains valid while recovery updates each record. */
  listRecoveryCommandIds(limit: number, afterCommandId?: string): string[]
  listJournal(executionId: string): RuntimeCommandExecutionControlJournalEvent[]
  append(input: RuntimeCommandExecutionControlAppendInput): RuntimeCommandExecutionControlAppendResult
}

type ControlRow = {
  command_id: string
  execution_id: string
  schema_version: number
  version: number
  state: RuntimeCommandExecutionControlState
  lease_token_sha256: string
  encrypted_lease_credential: string
  lease_epoch: number
  broker_endpoint_ref: string
  broker_instance_ref: string | null
  backgrounded_receipt_json: string | null
  target_process_spawn_state: RuntimeCommandExecutionControlRecord['targetProcessSpawnState']
  final_state_known: number
  lease_expires_at: string | null
  terminal_reason_code: string | null
  exit_code: number | null
  signal: string | null
  created_at: string
  updated_at: string
  terminal_at: string | null
  last_event_id: string
}

type ControlJournalRow = {
  event_id: string
  command_id: string
  execution_id: string
  sequence: number
  event_type: RuntimeCommandExecutionControlEventType
  payload_json: string
  payload_sha256: string
  observed_at: string
}

const TERMINAL_STATES = new Set<RuntimeCommandExecutionControlState>(['settled', 'unknown'])
const SAFE_REASON_CODE = /^[a-z][a-z0-9_]{2,127}$/
const SHA256 = /^[a-f0-9]{64}$/
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{15,191}$/
const EXECUTION_ID = /^runtime-execution-[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const SAFE_REF = /^[a-z0-9][a-z0-9:_-]{2,95}sha256:[a-f0-9]{64}$/
const STRICT_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

export class RuntimeCommandExecutionControlError extends Error {
  readonly code: string

  constructor(code: string) {
    super(code)
    this.name = 'RuntimeCommandExecutionControlError'
    this.code = code
  }
}

export function ensureRuntimeCommandExecutionControlSchema(database: Database.Database): void {
  try {
    database.exec(`
      CREATE TABLE IF NOT EXISTS runtime_command_execution_control (
        command_id TEXT PRIMARY KEY,
        execution_id TEXT NOT NULL UNIQUE,
        schema_version INTEGER NOT NULL CHECK (schema_version = 1),
        version INTEGER NOT NULL CHECK (version > 0),
        state TEXT NOT NULL CHECK (state IN (
          'reserved', 'foreground_owned', 'handoff_pending', 'background_owned',
          'termination_requested', 'settled', 'unknown'
        )),
        lease_token_sha256 TEXT NOT NULL,
        encrypted_lease_credential TEXT NOT NULL,
        lease_epoch INTEGER NOT NULL CHECK (lease_epoch > 0),
        broker_endpoint_ref TEXT NOT NULL,
        broker_instance_ref TEXT,
        backgrounded_receipt_json TEXT,
        target_process_spawn_state TEXT NOT NULL CHECK (target_process_spawn_state IN (
          'not_started', 'started', 'unknown'
        )),
        final_state_known INTEGER NOT NULL CHECK (final_state_known IN (0, 1)),
        lease_expires_at TEXT,
        terminal_reason_code TEXT,
        exit_code INTEGER,
        signal TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        terminal_at TEXT,
        last_event_id TEXT NOT NULL,
        FOREIGN KEY (command_id) REFERENCES runtime_command_aggregates(command_id)
      );

      CREATE TABLE IF NOT EXISTS runtime_command_execution_control_journal (
        event_id TEXT PRIMARY KEY,
        command_id TEXT NOT NULL,
        execution_id TEXT NOT NULL,
        sequence INTEGER NOT NULL CHECK (sequence > 0),
        event_type TEXT NOT NULL CHECK (event_type IN (
          'reserved', 'target_spawn_observed', 'background_handoff_requested',
          'background_handoff_committed', 'lease_extended', 'lease_rotated',
          'termination_requested', 'settled', 'marked_unknown'
        )),
        payload_json TEXT NOT NULL,
        payload_sha256 TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        UNIQUE (execution_id, sequence),
        FOREIGN KEY (command_id) REFERENCES runtime_command_aggregates(command_id),
        FOREIGN KEY (execution_id) REFERENCES runtime_command_execution_control(execution_id)
      );

      CREATE TRIGGER IF NOT EXISTS runtime_command_execution_control_journal_no_update
      BEFORE UPDATE ON runtime_command_execution_control_journal
      BEGIN
        SELECT RAISE(ABORT, 'runtime_command_execution_control_journal_append_only');
      END;

      CREATE TRIGGER IF NOT EXISTS runtime_command_execution_control_journal_no_delete
      BEFORE DELETE ON runtime_command_execution_control_journal
      BEGIN
        SELECT RAISE(ABORT, 'runtime_command_execution_control_journal_append_only');
      END;

      CREATE INDEX IF NOT EXISTS runtime_command_execution_control_state_idx
      ON runtime_command_execution_control(state, updated_at, command_id);
    `)
    verifyControlSchema(database)
  } catch (error) {
    if (error instanceof RuntimeCommandFactError) throw error
    throw controlError('runtime_command_fact_persistence_failed')
  }
}

export function prepareRuntimeCommandExecutionControl(
  database: Database.Database,
  commandIdValue: string,
  inputValue: RuntimeCommandExecutionControlPrepareInput,
): RuntimeCommandExecutionControlAppendResult {
  const commandId = validateIdentifier(commandIdValue)
  const input = validatePrepareInput(inputValue)
  const eventId = executionControlEventId(input.executionId, 1)
  const payload = {
    executionId: input.executionId,
    leaseTokenSha256: input.leaseTokenSha256,
    leaseEpoch: input.leaseEpoch,
    brokerEndpointRef: input.brokerEndpointRef,
    targetProcessSpawnState: 'not_started' as const,
    finalStateKnown: false,
  }
  const payloadJson = canonicalSafeJson(payload)
  const journal: RuntimeCommandExecutionControlJournalEvent = {
    eventId,
    commandId,
    executionId: input.executionId,
    sequence: 1,
    eventType: 'reserved',
    payloadJson,
    payloadSha256: sha256(payloadJson),
    observedAt: input.observedAt,
  }
  const existing = selectJournal(database, input.executionId, 1)
  if (existing) {
    return exactRetryOrDivergence(database, journal, existing)
  }
  if (selectControlByCommandId(database, commandId) || selectControlByExecutionId(database, input.executionId)) {
    throw controlError('runtime_command_control_replay_diverged')
  }
  const control: RuntimeCommandExecutionControlRecord = {
    commandId,
    executionId: input.executionId,
    version: 1,
    state: 'reserved',
    leaseTokenSha256: input.leaseTokenSha256,
    encryptedLeaseCredential: input.encryptedLeaseCredential,
    leaseEpoch: input.leaseEpoch,
    brokerEndpointRef: input.brokerEndpointRef,
    targetProcessSpawnState: 'not_started',
    finalStateKnown: false,
    createdAt: input.observedAt,
    updatedAt: input.observedAt,
    lastEventId: eventId,
  }
  insertControl(database, control)
  insertJournal(database, journal)
  return { control, journal, exactRetry: false }
}

export function createRuntimeCommandExecutionControlStore(
  database: Database.Database,
): RuntimeCommandExecutionControlStore {
  ensureRuntimeCommandExecutionControlSchema(database)
  const appendControlRecord = (inputValue: RuntimeCommandExecutionControlAppendInput) => {
    const input = validateAppendInput(inputValue)
    const sequence = input.expectedVersion + 1
    const current = selectControlByExecutionId(database, input.executionId)
    if (!current) throw controlError('runtime_command_control_not_found')

    const payloadJson = canonicalSafeJson(input.payload)
    const requestedJournal: RuntimeCommandExecutionControlJournalEvent = {
      eventId: executionControlEventId(input.executionId, sequence),
      commandId: current.commandId,
      executionId: input.executionId,
      sequence,
      eventType: input.eventType,
      payloadJson,
      payloadSha256: sha256(payloadJson),
      observedAt: input.observedAt,
    }
    if (current.version !== input.expectedVersion) {
      const existing = selectJournal(database, input.executionId, sequence)
      if (existing && current.version >= sequence) {
        return exactRetryOrDivergence(database, requestedJournal, existing)
      }
      throw controlError('runtime_command_control_version_conflict')
    }
    const existing = selectJournal(database, input.executionId, sequence)
    if (existing) return exactRetryOrDivergence(database, requestedJournal, existing)

    const next = reduceControl(current, input.eventType, input.payload, requestedJournal.eventId, input.observedAt)
    insertJournal(database, requestedJournal)
    const result = database.prepare(`
      UPDATE runtime_command_execution_control SET
        version = @version,
        state = @state,
        lease_token_sha256 = @lease_token_sha256,
        encrypted_lease_credential = @encrypted_lease_credential,
        lease_epoch = @lease_epoch,
        broker_instance_ref = @broker_instance_ref,
        backgrounded_receipt_json = @backgrounded_receipt_json,
        target_process_spawn_state = @target_process_spawn_state,
        final_state_known = @final_state_known,
        lease_expires_at = @lease_expires_at,
        terminal_reason_code = @terminal_reason_code,
        exit_code = @exit_code,
        signal = @signal,
        updated_at = @updated_at,
        terminal_at = @terminal_at,
        last_event_id = @last_event_id
      WHERE execution_id = @execution_id AND version = @expected_version
    `).run(controlWriteParams(next, input.expectedVersion))
    if (result.changes !== 1) throw controlError('runtime_command_control_version_conflict')
    return { control: next, journal: requestedJournal, exactRetry: false }
  }
  const appendTransaction = database.transaction(appendControlRecord)

  return {
    ensureSchema() {
      ensureRuntimeCommandExecutionControlSchema(database)
    },
    getByCommandId(commandId) {
      try {
        return selectControlByCommandId(database, validateIdentifier(commandId))
      } catch (error) {
        throw normalizeControlStoreError(error)
      }
    },
    getByExecutionId(executionId) {
      try {
        return selectControlByExecutionId(database, validateExecutionId(executionId))
      } catch (error) {
        throw normalizeControlStoreError(error)
      }
    },
    listRecoveryCommandIds(limit, afterCommandId) {
      try {
        const safeLimit = validatePositiveInteger(limit)
        const after = afterCommandId === undefined ? '' : validateIdentifier(afterCommandId)
        return database.prepare(`
          SELECT control.command_id FROM runtime_command_execution_control AS control
          LEFT JOIN runtime_command_aggregates AS aggregate
            ON aggregate.command_id = control.command_id
          WHERE (control.state NOT IN ('settled', 'unknown') OR aggregate.final_state_known = 0)
            AND control.command_id > ?
          ORDER BY control.command_id ASC LIMIT ?
        `).pluck().all(after, safeLimit) as string[]
      } catch (error) {
        throw normalizeControlStoreError(error)
      }
    },
    listJournal(executionId) {
      try {
        return (database.prepare(`
          SELECT * FROM runtime_command_execution_control_journal
          WHERE execution_id = ? ORDER BY sequence ASC
        `).all(validateExecutionId(executionId)) as ControlJournalRow[]).map(mapJournalRow)
      } catch (error) {
        throw normalizeControlStoreError(error)
      }
    },
    append(input) {
      try {
        return database.inTransaction
          ? appendControlRecord(input)
          : appendTransaction.immediate(input)
      } catch (error) {
        throw normalizeControlStoreError(error)
      }
    },
  }
}

function reduceControl(
  current: RuntimeCommandExecutionControlRecord,
  eventType: Exclude<RuntimeCommandExecutionControlEventType, 'reserved'>,
  payload: RuntimeCommandExecutionControlTransitionPayload,
  eventId: string,
  observedAt: string,
): RuntimeCommandExecutionControlRecord {
  assertControlTransitionPayloadShape(eventType, payload)
  if (
    TERMINAL_STATES.has(current.state)
    && !(current.state === 'unknown' && eventType === 'settled')
  ) {
    throw controlError('runtime_command_control_invalid_transition')
  }
  let state = current.state
  switch (eventType) {
    case 'target_spawn_observed':
      if (current.state !== 'reserved' || payload.targetProcessSpawnState !== 'started') {
        throw controlError('runtime_command_control_invalid_transition')
      }
      state = 'foreground_owned'
      break
    case 'background_handoff_requested':
      if (
        current.state !== 'foreground_owned'
        || payload.targetProcessSpawnState !== 'started'
        || !payload.backgroundCommitReceipt
      ) {
        throw controlError('runtime_command_control_invalid_transition')
      }
      validateBackgroundReceipt(payload.backgroundCommitReceipt, current.commandId)
      state = 'handoff_pending'
      break
    case 'background_handoff_committed':
      if (
        current.state !== 'handoff_pending'
        || payload.targetProcessSpawnState !== 'started'
        || !payload.backgroundCommitReceipt
        || payload.leaseEpoch !== current.leaseEpoch + 1
        || !payload.leaseExpiresAt
        || !current.backgroundedReceipt
        || !sameBackgroundReceipt(payload.backgroundCommitReceipt, current.backgroundedReceipt)
      ) {
        throw controlError('runtime_command_control_invalid_transition')
      }
      validateBackgroundReceipt(payload.backgroundCommitReceipt, current.commandId)
      state = 'background_owned'
      break
    case 'lease_extended':
      if (current.state !== 'background_owned' || !payload.leaseExpiresAt) {
        throw controlError('runtime_command_control_invalid_transition')
      }
      break
    case 'lease_rotated':
      if (
        current.state !== 'background_owned'
        || payload.leaseEpoch !== current.leaseEpoch + 1
        || !payload.leaseTokenSha256
        || !payload.encryptedLeaseCredential
      ) {
        throw controlError('runtime_command_control_invalid_transition')
      }
      validateSha256(payload.leaseTokenSha256)
      validateEncryptedCredential(payload.encryptedLeaseCredential)
      break
    case 'termination_requested':
      if (
        !['foreground_owned', 'handoff_pending', 'background_owned'].includes(current.state)
        && !(current.state === 'reserved' && payload.targetProcessSpawnState === 'unknown')
      ) {
        throw controlError('runtime_command_control_invalid_transition')
      }
      if (
        !payload.reasonCode
        || (
          current.state !== 'reserved'
          && payload.targetProcessSpawnState !== current.targetProcessSpawnState
        )
      ) throw controlError('runtime_command_control_invalid_transition')
      state = 'termination_requested'
      break
    case 'settled': {
      const reconciled = payload.nativeControlVersion === undefined ? undefined : reconcileRuntimeCommandTerminalVersion(current, {
        controlVersion: payload.nativeControlVersion,
        leaseEpoch: payload.leaseEpoch ?? current.leaseEpoch,
        finalStateKnown: payload.finalStateKnown === true,
        targetProcessSpawnState: payload.targetProcessSpawnState,
        reasonCode: payload.reasonCode,
      })
      if (
        payload.finalStateKnown !== true
        || payload.leaseEpoch !== reconciled?.leaseEpoch
        || payload.nativeControlVersion !== reconciled?.nativeControlVersion
        || (
          current.state === 'unknown'
            ? payload.targetProcessSpawnState === 'unknown'
            : current.state === 'reserved'
            ? payload.targetProcessSpawnState !== 'not_started'
            : payload.targetProcessSpawnState !== 'started'
        )
        || (
          current.state === 'termination_requested'
          && current.terminalReasonCode !== payload.reasonCode
          && !reconciled
        )
      ) throw controlError('runtime_command_control_invalid_transition')
      state = 'settled'
      break
    }
    case 'marked_unknown':
      if (
        payload.finalStateKnown !== false
        || payload.targetProcessSpawnState !== 'unknown'
        || (
          payload.nativeControlVersion !== undefined
          && !(
            (current.state === 'termination_requested' || current.state === 'handoff_pending')
            && payload.nativeControlVersion === current.version
          )
        )
      ) {
        throw controlError('runtime_command_control_invalid_transition')
      }
      state = 'unknown'
      break
  }
  const terminal = state === 'settled' || state === 'unknown'
  const next: RuntimeCommandExecutionControlRecord = {
    ...current,
    version: current.version + 1,
    state,
    ...(payload.leaseTokenSha256 ? { leaseTokenSha256: payload.leaseTokenSha256 } : {}),
    ...(payload.encryptedLeaseCredential ? { encryptedLeaseCredential: payload.encryptedLeaseCredential } : {}),
    ...(payload.leaseEpoch !== undefined ? { leaseEpoch: payload.leaseEpoch } : {}),
    ...(payload.brokerInstanceRef ? { brokerInstanceRef: payload.brokerInstanceRef } : {}),
    ...(payload.backgroundCommitReceipt
      ? { backgroundedReceipt: payload.backgroundCommitReceipt }
      : {}),
    ...(payload.targetProcessSpawnState ? { targetProcessSpawnState: payload.targetProcessSpawnState } : {}),
    ...(payload.finalStateKnown !== undefined ? { finalStateKnown: payload.finalStateKnown } : {}),
    ...(payload.leaseExpiresAt ? { leaseExpiresAt: payload.leaseExpiresAt } : {}),
    ...(payload.reasonCode ? { terminalReasonCode: payload.reasonCode } : {}),
    ...(payload.exitCode !== undefined ? { exitCode: payload.exitCode } : {}),
    ...(payload.signal !== undefined ? { signal: payload.signal } : {}),
    updatedAt: observedAt,
    ...(terminal ? { terminalAt: observedAt } : {}),
    lastEventId: eventId,
  }
  assertControlRecordInvariant(next)
  return next
}

function assertControlTransitionPayloadShape(
  eventType: Exclude<RuntimeCommandExecutionControlEventType, 'reserved'>,
  payload: RuntimeCommandExecutionControlTransitionPayload,
): void {
  const shapes: Record<
    Exclude<RuntimeCommandExecutionControlEventType, 'reserved'>,
    { required: readonly string[]; allowed: readonly string[] }
  > = {
    target_spawn_observed: {
      required: ['targetProcessSpawnState'],
      allowed: ['targetProcessSpawnState', 'brokerInstanceRef', 'leaseExpiresAt'],
    },
    background_handoff_requested: {
      required: ['targetProcessSpawnState', 'backgroundCommitReceipt'],
      allowed: ['targetProcessSpawnState', 'backgroundCommitReceipt'],
    },
    background_handoff_committed: {
      required: [
        'targetProcessSpawnState',
        'backgroundCommitReceipt',
        'leaseEpoch',
        'leaseExpiresAt',
      ],
      allowed: [
        'targetProcessSpawnState',
        'backgroundCommitReceipt',
        'leaseEpoch',
        'leaseExpiresAt',
      ],
    },
    lease_extended: {
      required: ['leaseExpiresAt'],
      allowed: ['leaseExpiresAt'],
    },
    lease_rotated: {
      required: ['leaseEpoch', 'leaseTokenSha256', 'encryptedLeaseCredential'],
      allowed: ['leaseEpoch', 'leaseTokenSha256', 'encryptedLeaseCredential'],
    },
    termination_requested: {
      required: ['targetProcessSpawnState', 'reasonCode'],
      allowed: ['targetProcessSpawnState', 'reasonCode'],
    },
    settled: {
      required: ['targetProcessSpawnState', 'finalStateKnown'],
      allowed: [
        'targetProcessSpawnState',
        'finalStateKnown',
        'nativeControlVersion',
        'leaseEpoch',
        'reasonCode',
        'exitCode',
        'signal',
      ],
    },
    marked_unknown: {
      required: ['targetProcessSpawnState', 'finalStateKnown'],
      allowed: [
        'targetProcessSpawnState',
        'finalStateKnown',
        'nativeControlVersion',
        'reasonCode',
      ],
    },
  }
  const shape = shapes[eventType]
  const keys = Object.keys(payload)
  if (
    shape.required.some((key) => !keys.includes(key))
    || keys.some((key) => !shape.allowed.includes(key))
  ) throw controlError('runtime_command_control_invalid_transition')
}

function sameBackgroundReceipt(
  left: RuntimeCommandBackgroundCommitReceipt,
  right: RuntimeCommandBackgroundCommitReceipt,
): boolean {
  return left.commandId === right.commandId
    && left.eventId === right.eventId
    && left.sequence === right.sequence
    && left.aggregateVersion === right.aggregateVersion
    && left.payloadSha256 === right.payloadSha256
}

function assertControlRecordInvariant(control: RuntimeCommandExecutionControlRecord): void {
  const nonterminal = !TERMINAL_STATES.has(control.state)
  if (nonterminal && control.finalStateKnown) {
    throw controlError('runtime_command_control_invalid_transition')
  }
  if (control.state === 'settled' && (
    !control.finalStateKnown
    || control.targetProcessSpawnState === 'unknown'
  )) throw controlError('runtime_command_control_invalid_transition')
  if (control.state === 'unknown' && (
    control.finalStateKnown
    || control.targetProcessSpawnState !== 'unknown'
  )) throw controlError('runtime_command_control_invalid_transition')
  if (
    ['foreground_owned', 'handoff_pending', 'background_owned'].includes(control.state)
    && control.targetProcessSpawnState !== 'started'
  ) throw controlError('runtime_command_control_invalid_transition')
  if (
    ['handoff_pending', 'background_owned'].includes(control.state)
    && !control.backgroundedReceipt
  ) throw controlError('runtime_command_control_invalid_transition')
  if (
    ['reserved', 'foreground_owned', 'handoff_pending', 'background_owned'].includes(control.state)
    && control.terminalReasonCode !== undefined
  ) throw controlError('runtime_command_control_invalid_transition')
}

function validatePrepareInput(
  input: RuntimeCommandExecutionControlPrepareInput,
): RuntimeCommandExecutionControlPrepareInput {
  if (!input || typeof input !== 'object') throw controlError('runtime_command_fact_persistence_failed')
  const keys = Object.keys(input).sort()
  const expected = [
    'brokerEndpointRef',
    'encryptedLeaseCredential',
    'executionId',
    'leaseEpoch',
    'leaseTokenSha256',
    'observedAt',
  ].sort()
  if (keys.join('\0') !== expected.join('\0')) throw controlError('runtime_command_fact_persistence_failed')
  const executionId = validateExecutionId(input.executionId)
  const brokerEndpointRef = validateSafeRef(input.brokerEndpointRef)
  if (
    brokerEndpointRef
    !== `runtime-command-broker-endpoint-sha256:${sha256(executionId)}`
  ) throw controlError('runtime_command_fact_persistence_failed')
  return {
    executionId,
    leaseTokenSha256: validateSha256(input.leaseTokenSha256),
    encryptedLeaseCredential: validateEncryptedCredential(input.encryptedLeaseCredential),
    leaseEpoch: validatePositiveInteger(input.leaseEpoch),
    brokerEndpointRef,
    observedAt: normalizeTimestamp(input.observedAt),
  }
}

function validateAppendInput(
  input: RuntimeCommandExecutionControlAppendInput,
): RuntimeCommandExecutionControlAppendInput {
  if (!input || typeof input !== 'object') throw controlError('runtime_command_control_invalid_transition')
  const eventTypes: RuntimeCommandExecutionControlAppendInput['eventType'][] = [
    'target_spawn_observed',
    'background_handoff_requested',
    'background_handoff_committed',
    'lease_extended',
    'lease_rotated',
    'termination_requested',
    'settled',
    'marked_unknown',
  ]
  if (!eventTypes.includes(input.eventType)) throw controlError('runtime_command_control_invalid_transition')
  return {
    executionId: validateExecutionId(input.executionId),
    expectedVersion: validatePositiveInteger(input.expectedVersion),
    eventType: input.eventType,
    payload: validateTransitionPayload(input.payload),
    observedAt: normalizeTimestamp(input.observedAt),
  }
}

function validateTransitionPayload(
  value: RuntimeCommandExecutionControlTransitionPayload,
): RuntimeCommandExecutionControlTransitionPayload {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw controlError('runtime_command_control_invalid_transition')
  }
  const allowed = new Set([
    'targetProcessSpawnState', 'brokerInstanceRef', 'leaseEpoch', 'leaseTokenSha256',
    'encryptedLeaseCredential', 'leaseExpiresAt', 'backgroundCommitReceipt',
    'finalStateKnown', 'nativeControlVersion', 'reasonCode', 'exitCode', 'signal',
  ])
  if (Object.keys(value).some((key) => !allowed.has(key))) {
    throw controlError('runtime_command_control_invalid_transition')
  }
  const result: RuntimeCommandExecutionControlTransitionPayload = {}
  if (value.targetProcessSpawnState !== undefined) {
    if (!['not_started', 'started', 'unknown'].includes(value.targetProcessSpawnState)) {
      throw controlError('runtime_command_control_invalid_transition')
    }
    result.targetProcessSpawnState = value.targetProcessSpawnState
  }
  if (value.brokerInstanceRef !== undefined) result.brokerInstanceRef = validateSafeRef(value.brokerInstanceRef)
  if (value.leaseEpoch !== undefined) result.leaseEpoch = validatePositiveInteger(value.leaseEpoch)
  if (value.leaseTokenSha256 !== undefined) result.leaseTokenSha256 = validateSha256(value.leaseTokenSha256)
  if (value.encryptedLeaseCredential !== undefined) {
    result.encryptedLeaseCredential = validateEncryptedCredential(value.encryptedLeaseCredential)
  }
  if (value.leaseExpiresAt !== undefined) result.leaseExpiresAt = normalizeTimestamp(value.leaseExpiresAt)
  if (value.backgroundCommitReceipt !== undefined) {
    result.backgroundCommitReceipt = validateBackgroundReceipt(value.backgroundCommitReceipt)
  }
  if (value.finalStateKnown !== undefined) {
    if (typeof value.finalStateKnown !== 'boolean') throw controlError('runtime_command_control_invalid_transition')
    result.finalStateKnown = value.finalStateKnown
  }
  if (value.nativeControlVersion !== undefined) {
    result.nativeControlVersion = validatePositiveInteger(value.nativeControlVersion)
  }
  if (value.reasonCode !== undefined) {
    if (!SAFE_REASON_CODE.test(value.reasonCode)) throw controlError('runtime_command_control_invalid_transition')
    result.reasonCode = value.reasonCode
  }
  if (value.exitCode !== undefined) {
    if (value.exitCode !== null && (!Number.isSafeInteger(value.exitCode) || value.exitCode < -2147483648 || value.exitCode > 4294967295)) {
      throw controlError('runtime_command_control_invalid_transition')
    }
    result.exitCode = value.exitCode
  }
  if (value.signal !== undefined) {
    if (value.signal !== null && (typeof value.signal !== 'string' || !/^[A-Z0-9_]{2,32}$/.test(value.signal))) {
      throw controlError('runtime_command_control_invalid_transition')
    }
    result.signal = value.signal
  }
  return result
}

function validateBackgroundReceipt(
  value: RuntimeCommandBackgroundCommitReceipt,
  expectedCommandId?: string,
): RuntimeCommandBackgroundCommitReceipt {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw controlError('runtime_command_control_invalid_transition')
  }
  const keys = Object.keys(value).sort().join('\0')
  if (keys !== ['aggregateVersion', 'commandId', 'eventId', 'payloadSha256', 'sequence'].sort().join('\0')) {
    throw controlError('runtime_command_control_invalid_transition')
  }
  const commandId = validateIdentifier(value.commandId)
  const sequence = validatePositiveInteger(value.sequence)
  const aggregateVersion = validatePositiveInteger(value.aggregateVersion)
  if (expectedCommandId && commandId !== expectedCommandId) {
    throw controlError('runtime_command_control_invalid_transition')
  }
  if (sequence !== aggregateVersion || !value.eventId.endsWith(`:${sequence}`)) {
    throw controlError('runtime_command_control_invalid_transition')
  }
  return {
    commandId,
    eventId: validateIdentifier(value.eventId),
    sequence,
    aggregateVersion,
    payloadSha256: validateSha256(value.payloadSha256),
  }
}

function insertControl(database: Database.Database, control: RuntimeCommandExecutionControlRecord): void {
  database.prepare(`
    INSERT INTO runtime_command_execution_control (
      command_id, execution_id, schema_version, version, state,
      lease_token_sha256, encrypted_lease_credential, lease_epoch,
      broker_endpoint_ref, broker_instance_ref, backgrounded_receipt_json,
      target_process_spawn_state,
      final_state_known, lease_expires_at, terminal_reason_code, exit_code,
      signal, created_at, updated_at, terminal_at, last_event_id
    ) VALUES (
      @command_id, @execution_id, @schema_version, @version, @state,
      @lease_token_sha256, @encrypted_lease_credential, @lease_epoch,
      @broker_endpoint_ref, @broker_instance_ref, @backgrounded_receipt_json,
      @target_process_spawn_state,
      @final_state_known, @lease_expires_at, @terminal_reason_code, @exit_code,
      @signal, @created_at, @updated_at, @terminal_at, @last_event_id
    )
  `).run(controlWriteParams(control))
}

function insertJournal(database: Database.Database, journal: RuntimeCommandExecutionControlJournalEvent): void {
  database.prepare(`
    INSERT INTO runtime_command_execution_control_journal (
      event_id, command_id, execution_id, sequence, event_type,
      payload_json, payload_sha256, observed_at
    ) VALUES (
      @event_id, @command_id, @execution_id, @sequence, @event_type,
      @payload_json, @payload_sha256, @observed_at
    )
  `).run({
    event_id: journal.eventId,
    command_id: journal.commandId,
    execution_id: journal.executionId,
    sequence: journal.sequence,
    event_type: journal.eventType,
    payload_json: journal.payloadJson,
    payload_sha256: journal.payloadSha256,
    observed_at: journal.observedAt,
  })
}

function selectControlByCommandId(
  database: Database.Database,
  commandId: string,
): RuntimeCommandExecutionControlRecord | undefined {
  const row = database.prepare(`
    SELECT * FROM runtime_command_execution_control WHERE command_id = ?
  `).get(commandId) as ControlRow | undefined
  return row ? mapControlRow(row) : undefined
}

function selectControlByExecutionId(
  database: Database.Database,
  executionId: string,
): RuntimeCommandExecutionControlRecord | undefined {
  const row = database.prepare(`
    SELECT * FROM runtime_command_execution_control WHERE execution_id = ?
  `).get(executionId) as ControlRow | undefined
  return row ? mapControlRow(row) : undefined
}

function selectJournal(
  database: Database.Database,
  executionId: string,
  sequence: number,
): RuntimeCommandExecutionControlJournalEvent | undefined {
  const row = database.prepare(`
    SELECT * FROM runtime_command_execution_control_journal
    WHERE execution_id = ? AND sequence = ?
  `).get(executionId, sequence) as ControlJournalRow | undefined
  return row ? mapJournalRow(row) : undefined
}

function exactRetryOrDivergence(
  database: Database.Database,
  requested: RuntimeCommandExecutionControlJournalEvent,
  existing: RuntimeCommandExecutionControlJournalEvent,
): RuntimeCommandExecutionControlAppendResult {
  if (
    requested.eventId !== existing.eventId
    || requested.commandId !== existing.commandId
    || requested.executionId !== existing.executionId
    || requested.sequence !== existing.sequence
    || requested.eventType !== existing.eventType
    || requested.payloadSha256 !== existing.payloadSha256
  ) {
    throw controlError('runtime_command_control_replay_diverged')
  }
  const control = selectControlByExecutionId(database, requested.executionId)
  if (!control) throw controlError('runtime_command_control_not_found')
  return { control, journal: existing, exactRetry: true }
}

function mapControlRow(row: ControlRow): RuntimeCommandExecutionControlRecord {
  return {
    commandId: row.command_id,
    executionId: row.execution_id,
    version: row.version,
    state: row.state,
    leaseTokenSha256: row.lease_token_sha256,
    encryptedLeaseCredential: row.encrypted_lease_credential,
    leaseEpoch: row.lease_epoch,
    brokerEndpointRef: row.broker_endpoint_ref,
    brokerInstanceRef: row.broker_instance_ref ?? undefined,
    backgroundedReceipt: row.backgrounded_receipt_json
      ? validateBackgroundReceipt(JSON.parse(row.backgrounded_receipt_json) as RuntimeCommandBackgroundCommitReceipt)
      : undefined,
    targetProcessSpawnState: row.target_process_spawn_state,
    finalStateKnown: row.final_state_known === 1,
    leaseExpiresAt: row.lease_expires_at ?? undefined,
    terminalReasonCode: row.terminal_reason_code ?? undefined,
    ...(row.exit_code !== null ? { exitCode: row.exit_code } : {}),
    ...(row.signal !== null ? { signal: row.signal } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    terminalAt: row.terminal_at ?? undefined,
    lastEventId: row.last_event_id,
  }
}

function mapJournalRow(row: ControlJournalRow): RuntimeCommandExecutionControlJournalEvent {
  return {
    eventId: row.event_id,
    commandId: row.command_id,
    executionId: row.execution_id,
    sequence: row.sequence,
    eventType: row.event_type,
    payloadJson: row.payload_json,
    payloadSha256: row.payload_sha256,
    observedAt: row.observed_at,
  }
}

function controlWriteParams(
  control: RuntimeCommandExecutionControlRecord,
  expectedVersion?: number,
): Record<string, unknown> {
  return {
    command_id: control.commandId,
    execution_id: control.executionId,
    schema_version: RUNTIME_COMMAND_EXECUTION_CONTROL_SCHEMA_VERSION,
    version: control.version,
    state: control.state,
    lease_token_sha256: control.leaseTokenSha256,
    encrypted_lease_credential: control.encryptedLeaseCredential,
    lease_epoch: control.leaseEpoch,
    broker_endpoint_ref: control.brokerEndpointRef,
    broker_instance_ref: control.brokerInstanceRef ?? null,
    backgrounded_receipt_json: control.backgroundedReceipt
      ? canonicalSafeJson(control.backgroundedReceipt)
      : null,
    target_process_spawn_state: control.targetProcessSpawnState,
    final_state_known: control.finalStateKnown ? 1 : 0,
    lease_expires_at: control.leaseExpiresAt ?? null,
    terminal_reason_code: control.terminalReasonCode ?? null,
    exit_code: control.exitCode ?? null,
    signal: control.signal ?? null,
    created_at: control.createdAt,
    updated_at: control.updatedAt,
    terminal_at: control.terminalAt ?? null,
    last_event_id: control.lastEventId,
    ...(expectedVersion !== undefined ? { expected_version: expectedVersion } : {}),
  }
}

function verifyControlSchema(database: Database.Database): void {
  const controlTable = requireSchemaObject(database, 'table', 'runtime_command_execution_control')
  const journalTable = requireSchemaObject(database, 'table', 'runtime_command_execution_control_journal')

  requireExactColumns(database, 'runtime_command_execution_control', [
    ['command_id', 'TEXT', 0, 1],
    ['execution_id', 'TEXT', 1, 0],
    ['schema_version', 'INTEGER', 1, 0],
    ['version', 'INTEGER', 1, 0],
    ['state', 'TEXT', 1, 0],
    ['lease_token_sha256', 'TEXT', 1, 0],
    ['encrypted_lease_credential', 'TEXT', 1, 0],
    ['lease_epoch', 'INTEGER', 1, 0],
    ['broker_endpoint_ref', 'TEXT', 1, 0],
    ['broker_instance_ref', 'TEXT', 0, 0],
    ['backgrounded_receipt_json', 'TEXT', 0, 0],
    ['target_process_spawn_state', 'TEXT', 1, 0],
    ['final_state_known', 'INTEGER', 1, 0],
    ['lease_expires_at', 'TEXT', 0, 0],
    ['terminal_reason_code', 'TEXT', 0, 0],
    ['exit_code', 'INTEGER', 0, 0],
    ['signal', 'TEXT', 0, 0],
    ['created_at', 'TEXT', 1, 0],
    ['updated_at', 'TEXT', 1, 0],
    ['terminal_at', 'TEXT', 0, 0],
    ['last_event_id', 'TEXT', 1, 0],
  ])
  requireExactColumns(database, 'runtime_command_execution_control_journal', [
    ['event_id', 'TEXT', 0, 1],
    ['command_id', 'TEXT', 1, 0],
    ['execution_id', 'TEXT', 1, 0],
    ['sequence', 'INTEGER', 1, 0],
    ['event_type', 'TEXT', 1, 0],
    ['payload_json', 'TEXT', 1, 0],
    ['payload_sha256', 'TEXT', 1, 0],
    ['observed_at', 'TEXT', 1, 0],
  ])

  requireSqlFragments(controlTable, [
    'CHECK (schema_version = 1)',
    'CHECK (version > 0)',
    `CHECK (state IN (
      'reserved', 'foreground_owned', 'handoff_pending', 'background_owned',
      'termination_requested', 'settled', 'unknown'
    ))`,
    'CHECK (lease_epoch > 0)',
    `CHECK (target_process_spawn_state IN (
      'not_started', 'started', 'unknown'
    ))`,
    'CHECK (final_state_known IN (0, 1))',
  ])
  requireSqlFragments(journalTable, [
    'CHECK (sequence > 0)',
    `CHECK (event_type IN (
      'reserved', 'target_spawn_observed', 'background_handoff_requested',
      'background_handoff_committed', 'lease_extended', 'lease_rotated',
      'termination_requested', 'settled', 'marked_unknown'
    ))`,
    'UNIQUE (execution_id, sequence)',
  ])

  requireExactUniqueIndexes(database, 'runtime_command_execution_control', [
    ['pk', ['command_id']],
    ['u', ['execution_id']],
  ])
  requireExactUniqueIndexes(database, 'runtime_command_execution_control_journal', [
    ['pk', ['event_id']],
    ['u', ['execution_id', 'sequence']],
  ])
  requireExactForeignKeys(database, 'runtime_command_execution_control', [
    ['command_id', 'runtime_command_aggregates', 'command_id'],
  ])
  requireExactForeignKeys(database, 'runtime_command_execution_control_journal', [
    ['command_id', 'runtime_command_aggregates', 'command_id'],
    ['execution_id', 'runtime_command_execution_control', 'execution_id'],
  ])
  requireExactIndex(
    database,
    'runtime_command_execution_control_state_idx',
    'runtime_command_execution_control',
    ['state', 'updated_at', 'command_id'],
  )

  requireExactTrigger(
    database,
    'runtime_command_execution_control_journal_no_update',
    `CREATE TRIGGER runtime_command_execution_control_journal_no_update
      BEFORE UPDATE ON runtime_command_execution_control_journal
      BEGIN
        SELECT RAISE(ABORT, 'runtime_command_execution_control_journal_append_only');
      END`,
  )
  requireExactTrigger(
    database,
    'runtime_command_execution_control_journal_no_delete',
    `CREATE TRIGGER runtime_command_execution_control_journal_no_delete
      BEFORE DELETE ON runtime_command_execution_control_journal
      BEGIN
        SELECT RAISE(ABORT, 'runtime_command_execution_control_journal_append_only');
      END`,
  )
}

type ExpectedColumn = readonly [name: string, type: string, notNull: 0 | 1, primaryKey: 0 | 1]

type TableInfoRow = {
  cid: number
  name: string
  type: string
  notnull: number
  dflt_value: string | null
  pk: number
}

type IndexListRow = {
  name: string
  unique: number
  origin: string
  partial: number
}

type IndexInfoRow = { seqno: number; cid: number; name: string | null }

type ForeignKeyRow = {
  id: number
  seq: number
  table: string
  from: string
  to: string
  on_update: string
  on_delete: string
  match: string
}

function requireSchemaObject(
  database: Database.Database,
  type: 'table' | 'index' | 'trigger',
  name: string,
): string {
  const row = database.prepare(`
    SELECT sql FROM sqlite_master WHERE type = ? AND name = ?
  `).get(type, name) as { sql: string | null } | undefined
  if (!row?.sql) throw controlError('runtime_command_fact_persistence_failed')
  return row.sql
}

function requireExactColumns(
  database: Database.Database,
  table: string,
  expected: readonly ExpectedColumn[],
): void {
  const rows = database.prepare(`PRAGMA table_info('${table}')`).all() as TableInfoRow[]
  const actual = rows.map((row) => [
    row.name,
    row.type.toUpperCase(),
    row.notnull,
    row.pk,
    row.dflt_value,
  ])
  const wanted = expected.map(([name, type, notNull, primaryKey]) => [
    name,
    type,
    notNull,
    primaryKey,
    null,
  ])
  if (JSON.stringify(actual) !== JSON.stringify(wanted)) {
    throw controlError('runtime_command_fact_persistence_failed')
  }
}

function requireSqlFragments(sql: string, required: readonly string[]): void {
  const normalized = normalizeSchemaSql(sql)
  if (required.some((fragment) => !normalized.includes(normalizeSchemaSql(fragment)))) {
    throw controlError('runtime_command_fact_persistence_failed')
  }
}

function requireExactUniqueIndexes(
  database: Database.Database,
  table: string,
  expected: ReadonlyArray<readonly [origin: 'pk' | 'u', columns: readonly string[]]>,
): void {
  const indexes = database.prepare(`PRAGMA index_list('${table}')`).all() as IndexListRow[]
  const actual = indexes
    .filter((index) => index.unique === 1)
    .map((index) => ({
      origin: index.origin,
      partial: index.partial,
      columns: indexColumns(database, index.name),
    }))
    .sort(compareIndexSignatures)
  const wanted = expected
    .map(([origin, columns]) => ({ origin, partial: 0, columns: [...columns] }))
    .sort(compareIndexSignatures)
  if (JSON.stringify(actual) !== JSON.stringify(wanted)) {
    throw controlError('runtime_command_fact_persistence_failed')
  }
}

function requireExactIndex(
  database: Database.Database,
  name: string,
  table: string,
  columns: readonly string[],
): void {
  requireSchemaObject(database, 'index', name)
  const index = (database.prepare(`PRAGMA index_list('${table}')`).all() as IndexListRow[])
    .find((candidate) => candidate.name === name)
  if (
    !index
    || index.unique !== 0
    || index.partial !== 0
    || index.origin !== 'c'
    || JSON.stringify(indexColumns(database, name)) !== JSON.stringify(columns)
  ) {
    throw controlError('runtime_command_fact_persistence_failed')
  }
}

function indexColumns(database: Database.Database, index: string): Array<string | null> {
  return (database.prepare(`PRAGMA index_info('${index}')`).all() as IndexInfoRow[])
    .sort((left, right) => left.seqno - right.seqno)
    .map((row) => row.name)
}

function compareIndexSignatures(
  left: { origin: string; partial: number; columns: Array<string | null> },
  right: { origin: string; partial: number; columns: Array<string | null> },
): number {
  return JSON.stringify(left).localeCompare(JSON.stringify(right))
}

function requireExactForeignKeys(
  database: Database.Database,
  table: string,
  expected: ReadonlyArray<readonly [from: string, targetTable: string, to: string]>,
): void {
  const actual = (database.prepare(`PRAGMA foreign_key_list('${table}')`).all() as ForeignKeyRow[])
    .map((row) => [
      row.from,
      row.table,
      row.to,
      row.on_update,
      row.on_delete,
      row.match,
      row.seq,
    ])
    .sort((left, right) => String(left[0]).localeCompare(String(right[0])))
  const wanted = expected
    .map(([from, targetTable, to]) => [from, targetTable, to, 'NO ACTION', 'NO ACTION', 'NONE', 0])
    .sort((left, right) => String(left[0]).localeCompare(String(right[0])))
  if (JSON.stringify(actual) !== JSON.stringify(wanted)) {
    throw controlError('runtime_command_fact_persistence_failed')
  }
}

function requireExactTrigger(database: Database.Database, name: string, expectedSql: string): void {
  const actual = requireSchemaObject(database, 'trigger', name)
  if (normalizeSchemaSql(actual) !== normalizeSchemaSql(expectedSql)) {
    throw controlError('runtime_command_fact_persistence_failed')
  }
}

function normalizeSchemaSql(sql: string): string {
  return sql
    .toLowerCase()
    .replace(/\bif\s+not\s+exists\b/g, '')
    .replace(/["`\[\]]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*([(),=<>;])\s*/g, '$1')
    .replace(/;+$/g, '')
    .trim()
}

function validateIdentifier(value: string): string {
  if (typeof value !== 'string' || !SAFE_ID.test(value)) {
    throw controlError('runtime_command_fact_persistence_failed')
  }
  return value
}

function validateExecutionId(value: string): string {
  if (typeof value !== 'string' || !EXECUTION_ID.test(value)) {
    throw controlError('runtime_command_fact_persistence_failed')
  }
  return value
}

function validateSha256(value: string): string {
  if (typeof value !== 'string' || !SHA256.test(value)) {
    throw controlError('runtime_command_fact_persistence_failed')
  }
  return value
}

function validateSafeRef(value: string): string {
  if (typeof value !== 'string' || !SAFE_REF.test(value)) {
    throw controlError('runtime_command_fact_persistence_failed')
  }
  return value
}

function validateEncryptedCredential(value: string): string {
  if (
    typeof value !== 'string'
    || value.length < 16
    || value.length > 4096
    || !STRICT_BASE64.test(value)
  ) {
    throw controlError('runtime_command_fact_persistence_failed')
  }
  const bytes = Buffer.from(value, 'base64')
  if (bytes.length < 8 || bytes.toString('base64') !== value) {
    throw controlError('runtime_command_fact_persistence_failed')
  }
  return value
}

function validatePositiveInteger(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw controlError('runtime_command_fact_persistence_failed')
  }
  return value
}

function normalizeTimestamp(value: string): string {
  const timestamp = Date.parse(value)
  if (!Number.isFinite(timestamp)) throw controlError('runtime_command_fact_persistence_failed')
  return new Date(timestamp).toISOString()
}

function executionControlEventId(executionId: string, sequence: number): string {
  return `runtime-command-control-event:${executionId}:${sequence}`
}

function canonicalSafeJson(value: unknown): string {
  return JSON.stringify(canonicalSafeValue(value, new Set()))
}

function canonicalSafeValue(value: unknown, ancestors: Set<object>): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw controlError('runtime_command_fact_persistence_failed')
    return value
  }
  if (typeof value !== 'object' || ancestors.has(value)) {
    throw controlError('runtime_command_fact_persistence_failed')
  }
  ancestors.add(value)
  try {
    if (Array.isArray(value)) return value.map((item) => canonicalSafeValue(item, ancestors))
    const record = value as Record<string, unknown>
    const result: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) {
      if (record[key] !== undefined) result[key] = canonicalSafeValue(record[key], ancestors)
    }
    return result
  } finally {
    ancestors.delete(value)
  }
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function controlError(code: string): RuntimeCommandExecutionControlError {
  return new RuntimeCommandExecutionControlError(code)
}

function normalizeControlStoreError(error: unknown): Error {
  if (error instanceof RuntimeCommandExecutionControlError || error instanceof RuntimeCommandFactError) {
    return error
  }
  return controlError('runtime_command_fact_persistence_failed')
}
