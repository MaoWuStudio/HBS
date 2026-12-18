// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'

import type { RuntimeCapabilityExecutionResult } from '@shared/runtime/runtimeCapabilityExecution'

import {
  digestCanonicalRuntimeJson,
  snapshotCanonicalRuntimeJson,
} from './canonical-runtime-json'
import { isStrictRuntimeCapabilityExecutionResult } from './runtime-capability-host-binding'

export const RUNTIME_DURABLE_EXECUTION_STORE_SCHEMA_VERSION = 1 as const

export type RuntimeDurableExecutionState =
  | 'admitted'
  | 'effect'
  | 'result'
  | 'unknown'

export type RuntimeDurableExecutionObserverOutboxState =
  | 'pending'
  | 'projected'
  | 'blocked'

export type RuntimeDurableExecutionStoreErrorCode =
  | 'runtime_durable_execution_invalid_input'
  | 'runtime_durable_execution_not_found'
  | 'runtime_durable_execution_intent_diverged'
  | 'runtime_durable_execution_replay_diverged'
  | 'runtime_durable_execution_result_replay_diverged'
  | 'runtime_durable_execution_version_conflict'
  | 'runtime_durable_execution_invalid_transition'
  | 'runtime_durable_execution_result_snapshot_invalid'
  | 'runtime_durable_execution_result_schema_invalid'
  | 'runtime_durable_execution_persistence_failed'
  | 'runtime_durable_execution_outbox_conflict'

export class RuntimeDurableExecutionStoreError extends Error {
  readonly code: RuntimeDurableExecutionStoreErrorCode

  constructor(code: RuntimeDurableExecutionStoreErrorCode) {
    super(code)
    this.name = 'RuntimeDurableExecutionStoreError'
    this.code = code
  }
}

export interface RuntimeDurableExecutionAdmissionInput {
  /** Domain-separated digest derived by the caller. Raw provider identities are forbidden. */
  readonly invocationId: string
  readonly intentDigest: string
  readonly capabilityDigest: string
  readonly workspaceDigest: string
  readonly capabilityId: string
  readonly capabilityName: string
  readonly sessionId: string
  readonly observedAt: string
}

export interface RuntimeDurableExecutionEffectInput {
  readonly invocationId: string
  readonly expectedVersion: number
  readonly reasonCode: string
  readonly evidenceDigest?: string
  readonly observedAt: string
}

export interface RuntimeDurableExecutionResultInput {
  readonly invocationId: string
  readonly expectedVersion: number
  readonly result: RuntimeCapabilityExecutionResult
  readonly observedAt: string
}

export interface RuntimeDurableExecutionUnknownInput {
  readonly invocationId: string
  readonly expectedVersion: number
  readonly reasonCode: string
  readonly evidenceDigest?: string
  readonly observedAt: string
}

export interface RuntimeDurableExecutionRecoveryInput {
  readonly reasonCode: string
  readonly evidenceDigest?: string
  readonly observedAt: string
  readonly limit?: number
}

export interface RuntimeDurableExecutionRecord {
  readonly schemaVersion: typeof RUNTIME_DURABLE_EXECUTION_STORE_SCHEMA_VERSION
  readonly invocationId: string
  readonly version: number
  readonly state: RuntimeDurableExecutionState
  readonly intentDigest: string
  readonly capabilityDigest: string
  readonly workspaceDigest: string
  readonly capabilityId: string
  readonly capabilityName: string
  readonly sessionId: string
  readonly effectReasonCode?: string
  readonly effectEvidenceDigest?: string
  readonly resultDigest?: string
  readonly unknownReasonCode?: string
  readonly unknownEvidenceDigest?: string
  readonly admittedAt: string
  readonly updatedAt: string
  readonly terminalAt?: string
  readonly lastOutboxId: string
}

export type RuntimeDurableExecutionObserverPayload = Readonly<
  | {
      schemaVersion: typeof RUNTIME_DURABLE_EXECUTION_STORE_SCHEMA_VERSION
      invocationId: string
      sequence: number
      state: 'admitted'
      intentDigest: string
      capabilityDigest: string
      workspaceDigest: string
    }
  | {
      schemaVersion: typeof RUNTIME_DURABLE_EXECUTION_STORE_SCHEMA_VERSION
      invocationId: string
      sequence: number
      state: 'effect'
      reasonCode: string
      evidenceDigest?: string
    }
  | {
      schemaVersion: typeof RUNTIME_DURABLE_EXECUTION_STORE_SCHEMA_VERSION
      invocationId: string
      sequence: number
      state: 'result'
      resultDigest: string
    }
  | {
      schemaVersion: typeof RUNTIME_DURABLE_EXECUTION_STORE_SCHEMA_VERSION
      invocationId: string
      sequence: number
      state: 'unknown'
      reasonCode: string
      evidenceDigest?: string
    }
>

export interface RuntimeDurableExecutionObserverOutboxRow {
  readonly outboxId: string
  readonly invocationId: string
  readonly sequence: number
  readonly observerState: RuntimeDurableExecutionState
  readonly payload: RuntimeDurableExecutionObserverPayload
  readonly payloadJson: string
  readonly payloadSha256: string
  readonly state: RuntimeDurableExecutionObserverOutboxState
  readonly attemptCount: number
  readonly lastError?: string
  readonly lastAttemptAt?: string
  readonly projectedAt?: string
  readonly createdAt: string
}

export interface RuntimeDurableExecutionAppendResult {
  readonly record: RuntimeDurableExecutionRecord
  readonly outbox: RuntimeDurableExecutionObserverOutboxRow
  readonly exactRetry: boolean
}

export interface RuntimeDurableExecutionStore {
  ensureSchema(): void
  admit(input: RuntimeDurableExecutionAdmissionInput): RuntimeDurableExecutionAppendResult
  markEffect(input: RuntimeDurableExecutionEffectInput): RuntimeDurableExecutionAppendResult
  settleResult(input: RuntimeDurableExecutionResultInput): RuntimeDurableExecutionAppendResult
  settleUnknown(input: RuntimeDurableExecutionUnknownInput): RuntimeDurableExecutionAppendResult
  recoverAdmittedAsUnknown(
    input: RuntimeDurableExecutionRecoveryInput,
  ): RuntimeDurableExecutionAppendResult[]
  hasAdmitted(): boolean
  get(invocationId: string): RuntimeDurableExecutionRecord | undefined
  getOutbox(outboxId: string): RuntimeDurableExecutionObserverOutboxRow | undefined
  listPendingOutbox(limit: number): RuntimeDurableExecutionObserverOutboxRow[]
  listBlockedOutbox(limit: number): RuntimeDurableExecutionObserverOutboxRow[]
  recordOutboxTransientFailure(outboxId: string, errorCode: string, attemptedAt: string): void
  markOutboxBlocked(outboxId: string, errorCode: string, attemptedAt: string): void
  markOutboxProjected(outboxId: string, projectedAt: string): void
}

type ExecutionRow = {
  invocation_id: string
  schema_version: number
  version: number
  state: string
  intent_digest: string
  capability_digest: string
  workspace_digest: string
  capability_id: string
  capability_name: string
  session_id: string
  effect_reason_code: string | null
  effect_evidence_digest: string | null
  result_digest: string | null
  unknown_reason_code: string | null
  unknown_evidence_digest: string | null
  admitted_at: string
  updated_at: string
  terminal_at: string | null
  last_outbox_id: string
}

type OutboxRow = {
  outbox_id: string
  invocation_id: string
  sequence: number
  observer_state: string
  payload_json: string
  payload_sha256: string
  state: string
  attempt_count: number
  last_error: string | null
  last_attempt_at: string | null
  projected_at: string | null
  created_at: string
}

type PreparedCanonicalValue<T> = {
  readonly value: Readonly<T>
  readonly json: string
  readonly digest: string
}

type PreparedTransition = {
  readonly invocationId: string
  readonly expectedVersion: number
  readonly observedAt: string
  readonly state: Exclude<RuntimeDurableExecutionState, 'admitted'>
  readonly reasonCode?: string
  readonly evidenceDigest?: string
  readonly resultDigest?: string
}

const DIGEST_PATTERN = /^[0-9a-f]{64}$/u
const SAFE_REASON_CODE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/u
const OUTBOX_TRANSIENT_ERROR_CODES = new Set([
  'runtime_durable_execution_outbox_projection_failed',
])
const MAX_RECOVERY_BATCH = 1_000
const MAX_IDENTIFIER_LENGTH = 1_024

const EXECUTION_TABLE_COLUMNS = [
  ['invocation_id', 'TEXT', 0, 1],
  ['schema_version', 'INTEGER', 1, 0],
  ['version', 'INTEGER', 1, 0],
  ['state', 'TEXT', 1, 0],
  ['intent_digest', 'TEXT', 1, 0],
  ['capability_digest', 'TEXT', 1, 0],
  ['workspace_digest', 'TEXT', 1, 0],
  ['capability_id', 'TEXT', 1, 0],
  ['capability_name', 'TEXT', 1, 0],
  ['session_id', 'TEXT', 1, 0],
  ['effect_reason_code', 'TEXT', 0, 0],
  ['effect_evidence_digest', 'TEXT', 0, 0],
  ['result_digest', 'TEXT', 0, 0],
  ['unknown_reason_code', 'TEXT', 0, 0],
  ['unknown_evidence_digest', 'TEXT', 0, 0],
  ['admitted_at', 'TEXT', 1, 0],
  ['updated_at', 'TEXT', 1, 0],
  ['terminal_at', 'TEXT', 0, 0],
  ['last_outbox_id', 'TEXT', 1, 0],
] as const

const OUTBOX_TABLE_COLUMNS = [
  ['outbox_id', 'TEXT', 0, 1],
  ['invocation_id', 'TEXT', 1, 0],
  ['sequence', 'INTEGER', 1, 0],
  ['observer_state', 'TEXT', 1, 0],
  ['payload_json', 'TEXT', 1, 0],
  ['payload_sha256', 'TEXT', 1, 0],
  ['state', 'TEXT', 1, 0],
  ['attempt_count', 'INTEGER', 1, 0],
  ['last_error', 'TEXT', 0, 0],
  ['last_attempt_at', 'TEXT', 0, 0],
  ['projected_at', 'TEXT', 0, 0],
  ['created_at', 'TEXT', 1, 0],
] as const

const EXPECTED_EXECUTION_TABLE_FRAGMENTS = [
  'schema_version INTEGER NOT NULL CHECK (schema_version = 1)',
  'version INTEGER NOT NULL CHECK (version > 0)',
  "state TEXT NOT NULL CHECK (state IN ('admitted', 'effect', 'result', 'unknown'))",
  'UNIQUE (invocation_id, version)',
] as const

const EXPECTED_OUTBOX_TABLE_FRAGMENTS = [
  'sequence INTEGER NOT NULL CHECK (sequence > 0)',
  `observer_state TEXT NOT NULL CHECK (
    observer_state IN ('admitted', 'effect', 'result', 'unknown')
  )`,
  "state TEXT NOT NULL CHECK (state IN ('pending', 'projected', 'blocked'))",
  'attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0)',
  'UNIQUE (invocation_id, sequence)',
] as const

const OUTBOX_INDEX_SQL = `
  CREATE INDEX runtime_durable_execution_observer_outbox_state_idx
  ON runtime_durable_execution_observer_outbox(
    state, (last_attempt_at IS NOT NULL), last_attempt_at,
    created_at, invocation_id, sequence
  )
`

const EXECUTION_RECOVERY_INDEX_SQL = `
  CREATE INDEX runtime_durable_executions_recovery_idx
  ON runtime_durable_executions(state, admitted_at, invocation_id)
`

const IDENTITY_TRIGGER_SQL = `
  CREATE TRIGGER runtime_durable_execution_identity_immutable
  BEFORE UPDATE OF
    invocation_id, schema_version, intent_digest, capability_digest,
    workspace_digest, capability_id, capability_name, session_id, admitted_at
  ON runtime_durable_executions
  BEGIN
    SELECT RAISE(ABORT, 'runtime_durable_execution_identity_immutable');
  END
`

const OUTBOX_PAYLOAD_TRIGGER_SQL = `
  CREATE TRIGGER runtime_durable_execution_observer_outbox_payload_immutable
  BEFORE UPDATE OF
    outbox_id, invocation_id, sequence, observer_state,
    payload_json, payload_sha256, created_at
  ON runtime_durable_execution_observer_outbox
  BEGIN
    SELECT RAISE(ABORT, 'runtime_durable_execution_observer_outbox_payload_immutable');
  END
`

export function ensureRuntimeDurableExecutionStoreSchema(database: Database.Database): void {
  const migrate = database.transaction(() => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS runtime_durable_executions (
        invocation_id TEXT PRIMARY KEY,
        schema_version INTEGER NOT NULL CHECK (schema_version = 1),
        version INTEGER NOT NULL CHECK (version > 0),
        state TEXT NOT NULL CHECK (state IN ('admitted', 'effect', 'result', 'unknown')),
        intent_digest TEXT NOT NULL CHECK (
          length(intent_digest) = 64
          AND intent_digest = lower(intent_digest)
          AND intent_digest NOT GLOB '*[^0-9a-f]*'
        ),
        capability_digest TEXT NOT NULL CHECK (
          length(capability_digest) = 64
          AND capability_digest = lower(capability_digest)
          AND capability_digest NOT GLOB '*[^0-9a-f]*'
        ),
        workspace_digest TEXT NOT NULL CHECK (
          length(workspace_digest) = 64
          AND workspace_digest = lower(workspace_digest)
          AND workspace_digest NOT GLOB '*[^0-9a-f]*'
        ),
        capability_id TEXT NOT NULL,
        capability_name TEXT NOT NULL,
        session_id TEXT NOT NULL,
        effect_reason_code TEXT,
        effect_evidence_digest TEXT,
        result_digest TEXT CHECK (
          result_digest IS NULL
          OR (
            length(result_digest) = 64
            AND result_digest = lower(result_digest)
            AND result_digest NOT GLOB '*[^0-9a-f]*'
          )
        ),
        unknown_reason_code TEXT,
        unknown_evidence_digest TEXT,
        admitted_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        terminal_at TEXT,
        last_outbox_id TEXT NOT NULL,
        UNIQUE (invocation_id, version),
        CHECK (
          (effect_reason_code IS NULL AND effect_evidence_digest IS NULL)
          OR effect_reason_code IS NOT NULL
        ),
        CHECK (
          (unknown_reason_code IS NULL AND unknown_evidence_digest IS NULL)
          OR unknown_reason_code IS NOT NULL
        ),
        CHECK (
          (state = 'admitted'
            AND version = 1
            AND effect_reason_code IS NULL
            AND result_digest IS NULL
            AND unknown_reason_code IS NULL
            AND terminal_at IS NULL)
          OR (state = 'effect'
            AND version = 2
            AND effect_reason_code IS NOT NULL
            AND result_digest IS NULL
            AND unknown_reason_code IS NULL
            AND terminal_at IS NULL)
          OR (state = 'result'
            AND version IN (2, 3)
            AND result_digest IS NOT NULL
            AND unknown_reason_code IS NULL
            AND terminal_at IS NOT NULL)
          OR (state = 'unknown'
            AND version = 2
            AND effect_reason_code IS NULL
            AND result_digest IS NULL
            AND unknown_reason_code IS NOT NULL
            AND terminal_at IS NOT NULL)
        )
      );

      CREATE TABLE IF NOT EXISTS runtime_durable_execution_observer_outbox (
        outbox_id TEXT PRIMARY KEY,
        invocation_id TEXT NOT NULL,
        sequence INTEGER NOT NULL CHECK (sequence > 0),
        observer_state TEXT NOT NULL CHECK (
          observer_state IN ('admitted', 'effect', 'result', 'unknown')
        ),
        payload_json TEXT NOT NULL,
        payload_sha256 TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'projected', 'blocked')),
        attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
        last_error TEXT,
        last_attempt_at TEXT,
        projected_at TEXT,
        created_at TEXT NOT NULL,
        UNIQUE (invocation_id, sequence),
        FOREIGN KEY (invocation_id) REFERENCES runtime_durable_executions(invocation_id)
      );

      CREATE INDEX IF NOT EXISTS runtime_durable_executions_recovery_idx
        ON runtime_durable_executions(state, admitted_at, invocation_id);

      CREATE INDEX IF NOT EXISTS runtime_durable_execution_observer_outbox_state_idx
        ON runtime_durable_execution_observer_outbox(
          state, (last_attempt_at IS NOT NULL), last_attempt_at,
          created_at, invocation_id, sequence
        );

      CREATE TRIGGER IF NOT EXISTS runtime_durable_execution_identity_immutable
      BEFORE UPDATE OF
        invocation_id, schema_version, intent_digest, capability_digest,
        workspace_digest, capability_id, capability_name, session_id, admitted_at
      ON runtime_durable_executions
      BEGIN
        SELECT RAISE(ABORT, 'runtime_durable_execution_identity_immutable');
      END;

      CREATE TRIGGER IF NOT EXISTS runtime_durable_execution_observer_outbox_payload_immutable
      BEFORE UPDATE OF
        outbox_id, invocation_id, sequence, observer_state,
        payload_json, payload_sha256, created_at
      ON runtime_durable_execution_observer_outbox
      BEGIN
        SELECT RAISE(ABORT, 'runtime_durable_execution_observer_outbox_payload_immutable');
      END;
    `)
    verifySchema(database)
  })

  try {
    migrate.immediate()
  } catch (error) {
    throw normalizeStoreError(error)
  }
}

export function createRuntimeDurableExecutionStore(
  database: Database.Database,
): RuntimeDurableExecutionStore {
  ensureRuntimeDurableExecutionStoreSchema(database)

  const admitTransaction = database.transaction((rawInput: RuntimeDurableExecutionAdmissionInput) => {
    const input = validateAdmissionInput(rawInput)
    const payload = createObserverPayload({
      schemaVersion: RUNTIME_DURABLE_EXECUTION_STORE_SCHEMA_VERSION,
      invocationId: input.invocationId,
      sequence: 1,
      state: 'admitted',
      intentDigest: input.intentDigest,
      capabilityDigest: input.capabilityDigest,
      workspaceDigest: input.workspaceDigest,
    })
    const existing = selectExecution(database, input.invocationId)
    if (existing) {
      if (!sameAdmission(existing, input)) {
        throw storeError('runtime_durable_execution_intent_diverged')
      }
      return exactRetry(database, existing, payload)
    }

    const outbox = createOutbox(payload, input.observedAt)
    database.prepare(`
      INSERT INTO runtime_durable_executions (
        invocation_id, schema_version, version, state,
        intent_digest, capability_digest, workspace_digest,
        capability_id, capability_name, session_id,
        effect_reason_code, effect_evidence_digest,
        result_digest,
        unknown_reason_code, unknown_evidence_digest,
        admitted_at, updated_at, terminal_at, last_outbox_id
      ) VALUES (
        ?, ?, 1, 'admitted',
        ?, ?, ?,
        ?, ?, ?,
        NULL,
        NULL, NULL,
        NULL, NULL,
        ?, ?, NULL, ?
      )
    `).run(
      input.invocationId,
      RUNTIME_DURABLE_EXECUTION_STORE_SCHEMA_VERSION,
      input.intentDigest,
      input.capabilityDigest,
      input.workspaceDigest,
      input.capabilityId,
      input.capabilityName,
      input.sessionId,
      input.observedAt,
      input.observedAt,
      outbox.outboxId,
    )
    insertOutbox(database, outbox)
    const record = requireExecution(database, input.invocationId)
    return freezeAppendResult(record, requireOutbox(database, outbox.outboxId), false)
  })

  const transitionTransaction = database.transaction((transition: PreparedTransition) => (
    appendTransition(database, transition)
  ))

  const recoveryTransaction = database.transaction((rawInput: RuntimeDurableExecutionRecoveryInput) => {
    const input = validateRecoveryInput(rawInput)
    const rows = database.prepare(`
      SELECT * FROM runtime_durable_executions
      WHERE state = 'admitted'
      ORDER BY admitted_at ASC, invocation_id ASC
      LIMIT ?
    `).all(input.limit) as ExecutionRow[]
    return rows.map((row) => {
      const record = requireExecution(database, validateStoredDigest(row.invocation_id))
      return appendTransition(database, {
        invocationId: record.invocationId,
        expectedVersion: record.version,
        state: 'unknown',
        reasonCode: input.reasonCode,
        ...(input.evidenceDigest ? { evidenceDigest: input.evidenceDigest } : {}),
        observedAt: input.observedAt,
      })
    })
  })

  const mutateOutboxTransaction = database.transaction((input: Readonly<{
    outboxId: string
    fromState: RuntimeDurableExecutionObserverOutboxState
    toState: RuntimeDurableExecutionObserverOutboxState
    errorCode?: string
    attemptedAt: string
  }>) => {
    const outboxId = validateOutboxId(input.outboxId)
    const attemptedAt = normalizeTimestamp(input.attemptedAt)
    const errorCode = input.errorCode === undefined
      ? undefined
      : validateReasonCode(input.errorCode)
    const projectedAt = input.toState === 'projected' ? attemptedAt : null
    const update = database.prepare(`
      UPDATE runtime_durable_execution_observer_outbox SET
        state = ?,
        attempt_count = attempt_count + 1,
        last_error = ?,
        last_attempt_at = ?,
        projected_at = ?
      WHERE outbox_id = ? AND state = ?
    `).run(
      input.toState,
      errorCode ?? null,
      attemptedAt,
      projectedAt,
      outboxId,
      input.fromState,
    )
    if (update.changes === 1) return
    const existing = selectOutbox(database, outboxId)
    if (!existing) throw storeError('runtime_durable_execution_not_found')
    if (
      existing.state === input.toState
      && existing.lastError === errorCode
      && existing.lastAttemptAt === attemptedAt
    ) return
    throw storeError('runtime_durable_execution_outbox_conflict')
  })

  const run = <T>(operation: () => T): T => {
    try {
      return operation()
    } catch (error) {
      throw normalizeStoreError(error)
    }
  }

  const store: RuntimeDurableExecutionStore = {
    ensureSchema() {
      ensureRuntimeDurableExecutionStoreSchema(database)
    },

    admit(input) {
      return run(() => admitTransaction.immediate(input))
    },

    markEffect(input) {
      return run(() => transitionTransaction.immediate(prepareEffectTransition(input)))
    },

    settleResult(input) {
      return run(() => {
        const validated = validateResultInput(input)
        const current = requireExecution(database, validated.invocationId)
        const resultDigest = prepareResultDigest(validated.result, current)
        return transitionTransaction.immediate({
          invocationId: validated.invocationId,
          expectedVersion: validated.expectedVersion,
          state: 'result',
          resultDigest,
          observedAt: validated.observedAt,
        })
      })
    },

    settleUnknown(input) {
      return run(() => transitionTransaction.immediate(prepareUnknownTransition(input)))
    },

    recoverAdmittedAsUnknown(input) {
      return run(() => recoveryTransaction.immediate(input))
    },

    hasAdmitted() {
      return run(() => Boolean(database.prepare(`
        SELECT 1 AS present FROM runtime_durable_executions
        WHERE state = 'admitted'
        LIMIT 1
      `).get()))
    },

    get(invocationId) {
      return run(() => selectExecution(database, validateDigest(invocationId)))
    },

    getOutbox(outboxId) {
      return run(() => selectOutbox(database, validateOutboxId(outboxId)))
    },

    listPendingOutbox(limit) {
      return run(() => listOutbox(database, 'pending', validateLimit(limit)))
    },

    listBlockedOutbox(limit) {
      return run(() => listOutbox(database, 'blocked', validateLimit(limit)))
    },

    recordOutboxTransientFailure(outboxId, errorCode, attemptedAt) {
      run(() => {
        if (!OUTBOX_TRANSIENT_ERROR_CODES.has(errorCode)) {
          throw storeError('runtime_durable_execution_invalid_input')
        }
        mutateOutboxTransaction.immediate({
          outboxId,
          fromState: 'pending',
          toState: 'pending',
          errorCode,
          attemptedAt,
        })
      })
    },

    markOutboxBlocked(outboxId, errorCode, attemptedAt) {
      run(() => mutateOutboxTransaction.immediate({
        outboxId,
        fromState: 'pending',
        toState: 'blocked',
        errorCode,
        attemptedAt,
      }))
    },

    markOutboxProjected(outboxId, projectedAt) {
      run(() => mutateOutboxTransaction.immediate({
        outboxId,
        fromState: 'pending',
        toState: 'projected',
        attemptedAt: projectedAt,
      }))
    },
  }
  return Object.freeze(store)
}

function appendTransition(
  database: Database.Database,
  transition: PreparedTransition,
): RuntimeDurableExecutionAppendResult {
  const current = requireExecution(database, transition.invocationId)
  const sequence = transition.expectedVersion + 1
  const payload = createTransitionPayload(transition, sequence)

  if (current.version !== transition.expectedVersion) {
    if (current.version >= sequence) {
      return exactRetry(database, current, payload)
    }
    throw storeError('runtime_durable_execution_version_conflict')
  }

  if (!isAllowedTransition(current.state, transition.state)) {
    throw storeError('runtime_durable_execution_invalid_transition')
  }
  const outbox = createOutbox(payload, transition.observedAt)
  const nextVersion = sequence
  let update: Database.RunResult
  switch (transition.state) {
    case 'effect':
      update = database.prepare(`
        UPDATE runtime_durable_executions SET
          version = ?, state = 'effect',
          effect_reason_code = ?, effect_evidence_digest = ?,
          updated_at = ?, last_outbox_id = ?
        WHERE invocation_id = ? AND version = ? AND state = 'admitted'
      `).run(
        nextVersion,
        transition.reasonCode,
        transition.evidenceDigest ?? null,
        transition.observedAt,
        outbox.outboxId,
        transition.invocationId,
        transition.expectedVersion,
      )
      break
    case 'result':
      if (!transition.resultDigest) throw storeError('runtime_durable_execution_invalid_input')
      update = database.prepare(`
        UPDATE runtime_durable_executions SET
          version = ?, state = 'result',
          result_digest = ?,
          updated_at = ?, terminal_at = ?, last_outbox_id = ?
        WHERE invocation_id = ? AND version = ? AND state IN ('admitted', 'effect')
      `).run(
        nextVersion,
        transition.resultDigest,
        transition.observedAt,
        transition.observedAt,
        outbox.outboxId,
        transition.invocationId,
        transition.expectedVersion,
      )
      break
    case 'unknown':
      update = database.prepare(`
        UPDATE runtime_durable_executions SET
          version = ?, state = 'unknown',
          unknown_reason_code = ?, unknown_evidence_digest = ?,
          updated_at = ?, terminal_at = ?, last_outbox_id = ?
        WHERE invocation_id = ? AND version = ? AND state = 'admitted'
      `).run(
        nextVersion,
        transition.reasonCode,
        transition.evidenceDigest ?? null,
        transition.observedAt,
        transition.observedAt,
        outbox.outboxId,
        transition.invocationId,
        transition.expectedVersion,
      )
      break
  }
  if (update.changes !== 1) {
    throw storeError('runtime_durable_execution_version_conflict')
  }
  insertOutbox(database, outbox)
  return freezeAppendResult(
    requireExecution(database, transition.invocationId),
    requireOutbox(database, outbox.outboxId),
    false,
  )
}

function prepareEffectTransition(input: RuntimeDurableExecutionEffectInput): PreparedTransition {
  assertStrictInput(input, ['invocationId', 'expectedVersion', 'reasonCode', 'evidenceDigest', 'observedAt'])
  return {
    invocationId: validateDigest(input.invocationId),
    expectedVersion: validatePositiveInteger(input.expectedVersion),
    state: 'effect',
    reasonCode: validateReasonCode(input.reasonCode),
    ...(input.evidenceDigest === undefined
      ? {}
      : { evidenceDigest: validateDigest(input.evidenceDigest) }),
    observedAt: normalizeTimestamp(input.observedAt),
  }
}

function validateResultInput(input: RuntimeDurableExecutionResultInput): RuntimeDurableExecutionResultInput {
  assertStrictInput(input, ['invocationId', 'expectedVersion', 'result', 'observedAt'])
  return {
    invocationId: validateDigest(input.invocationId),
    expectedVersion: validatePositiveInteger(input.expectedVersion),
    result: input.result,
    observedAt: normalizeTimestamp(input.observedAt),
  }
}

function prepareUnknownTransition(input: RuntimeDurableExecutionUnknownInput): PreparedTransition {
  assertStrictInput(input, ['invocationId', 'expectedVersion', 'reasonCode', 'evidenceDigest', 'observedAt'])
  return {
    invocationId: validateDigest(input.invocationId),
    expectedVersion: validatePositiveInteger(input.expectedVersion),
    state: 'unknown',
    reasonCode: validateReasonCode(input.reasonCode),
    ...(input.evidenceDigest === undefined
      ? {}
      : { evidenceDigest: validateDigest(input.evidenceDigest) }),
    observedAt: normalizeTimestamp(input.observedAt),
  }
}

function validateAdmissionInput(
  input: RuntimeDurableExecutionAdmissionInput,
): RuntimeDurableExecutionAdmissionInput {
  assertStrictInput(input, [
    'invocationId',
    'intentDigest',
    'capabilityDigest',
    'workspaceDigest',
    'capabilityId',
    'capabilityName',
    'sessionId',
    'observedAt',
  ])
  return Object.freeze({
    invocationId: validateDigest(input.invocationId),
    intentDigest: validateDigest(input.intentDigest),
    capabilityDigest: validateDigest(input.capabilityDigest),
    workspaceDigest: validateDigest(input.workspaceDigest),
    capabilityId: validateMetadataIdentifier(input.capabilityId),
    capabilityName: validateMetadataIdentifier(input.capabilityName),
    sessionId: validateMetadataIdentifier(input.sessionId),
    observedAt: normalizeTimestamp(input.observedAt),
  })
}

function validateRecoveryInput(input: RuntimeDurableExecutionRecoveryInput): Required<
  Pick<RuntimeDurableExecutionRecoveryInput, 'reasonCode' | 'observedAt' | 'limit'>
> & Pick<RuntimeDurableExecutionRecoveryInput, 'evidenceDigest'> {
  assertStrictInput(input, ['reasonCode', 'evidenceDigest', 'observedAt', 'limit'])
  return {
    reasonCode: validateReasonCode(input.reasonCode),
    ...(input.evidenceDigest === undefined
      ? {}
      : { evidenceDigest: validateDigest(input.evidenceDigest) }),
    observedAt: normalizeTimestamp(input.observedAt),
    limit: input.limit === undefined ? 100 : validateLimit(input.limit),
  }
}

function prepareResultDigest(
  value: RuntimeCapabilityExecutionResult,
  record: Pick<RuntimeDurableExecutionRecord, 'capabilityId' | 'capabilityName'>,
): string {
  const snapshot = snapshotCanonicalRuntimeJson(value)
  if (!snapshot) throw storeError('runtime_durable_execution_result_snapshot_invalid')
  if (!isStrictRuntimeCapabilityExecutionResult(snapshot, {
    id: record.capabilityId,
    name: record.capabilityName,
  })) {
    throw storeError('runtime_durable_execution_result_schema_invalid')
  }
  const digest = digestCanonicalRuntimeJson(snapshot)
  if (!digest) throw storeError('runtime_durable_execution_result_snapshot_invalid')
  return digest
}

function createTransitionPayload(
  transition: PreparedTransition,
  sequence: number,
): PreparedCanonicalValue<RuntimeDurableExecutionObserverPayload> {
  switch (transition.state) {
    case 'effect':
      return createObserverPayload({
        schemaVersion: RUNTIME_DURABLE_EXECUTION_STORE_SCHEMA_VERSION,
        invocationId: transition.invocationId,
        sequence,
        state: 'effect',
        reasonCode: transition.reasonCode!,
        ...(transition.evidenceDigest ? { evidenceDigest: transition.evidenceDigest } : {}),
      })
    case 'result':
      if (!transition.resultDigest) throw storeError('runtime_durable_execution_invalid_input')
      return createObserverPayload({
        schemaVersion: RUNTIME_DURABLE_EXECUTION_STORE_SCHEMA_VERSION,
        invocationId: transition.invocationId,
        sequence,
        state: 'result',
        resultDigest: transition.resultDigest,
      })
    case 'unknown':
      return createObserverPayload({
        schemaVersion: RUNTIME_DURABLE_EXECUTION_STORE_SCHEMA_VERSION,
        invocationId: transition.invocationId,
        sequence,
        state: 'unknown',
        reasonCode: transition.reasonCode!,
        ...(transition.evidenceDigest ? { evidenceDigest: transition.evidenceDigest } : {}),
      })
  }
}

function createObserverPayload<T extends RuntimeDurableExecutionObserverPayload>(
  payload: T,
): PreparedCanonicalValue<T> {
  const snapshot = snapshotCanonicalRuntimeJson(payload)
  const digest = snapshot
    ? digestCanonicalRuntimeJson(snapshot)
    : null
  if (!snapshot || !digest) throw storeError('runtime_durable_execution_invalid_input')
  return Object.freeze({
    value: snapshot,
    json: JSON.stringify(snapshot),
    digest,
  })
}

function createOutbox(
  payload: PreparedCanonicalValue<RuntimeDurableExecutionObserverPayload>,
  createdAt: string,
): RuntimeDurableExecutionObserverOutboxRow {
  const outboxId = outboxIdFor(payload.value.invocationId, payload.value.sequence)
  return Object.freeze({
    outboxId,
    invocationId: payload.value.invocationId,
    sequence: payload.value.sequence,
    observerState: payload.value.state,
    payload: payload.value,
    payloadJson: payload.json,
    payloadSha256: payload.digest,
    state: 'pending' as const,
    attemptCount: 0,
    createdAt,
  })
}

function exactRetry(
  database: Database.Database,
  current: RuntimeDurableExecutionRecord,
  requested: PreparedCanonicalValue<RuntimeDurableExecutionObserverPayload>,
): RuntimeDurableExecutionAppendResult {
  const existing = selectOutboxBySequence(
    database,
    requested.value.invocationId,
    requested.value.sequence,
  )
  if (!existing) throw storeError('runtime_durable_execution_persistence_failed')
  if (
    existing.observerState !== requested.value.state
    || existing.payloadSha256 !== requested.digest
    || existing.payloadJson !== requested.json
  ) {
    throw storeError(
      requested.value.state === 'result'
        ? 'runtime_durable_execution_result_replay_diverged'
        : 'runtime_durable_execution_replay_diverged',
    )
  }
  return freezeAppendResult(current, existing, true)
}

function sameAdmission(
  record: RuntimeDurableExecutionRecord,
  input: RuntimeDurableExecutionAdmissionInput,
): boolean {
  return record.intentDigest === input.intentDigest
    && record.capabilityDigest === input.capabilityDigest
    && record.workspaceDigest === input.workspaceDigest
    && record.capabilityId === input.capabilityId
    && record.capabilityName === input.capabilityName
    && record.sessionId === input.sessionId
}

function isAllowedTransition(
  current: RuntimeDurableExecutionState,
  next: Exclude<RuntimeDurableExecutionState, 'admitted'>,
): boolean {
  return current === 'admitted'
    ? next === 'effect' || next === 'result' || next === 'unknown'
    : current === 'effect' && next === 'result'
}

function insertOutbox(
  database: Database.Database,
  outbox: RuntimeDurableExecutionObserverOutboxRow,
): void {
  database.prepare(`
    INSERT INTO runtime_durable_execution_observer_outbox (
      outbox_id, invocation_id, sequence, observer_state,
      payload_json, payload_sha256, state, attempt_count,
      last_error, last_attempt_at, projected_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)
  `).run(
    outbox.outboxId,
    outbox.invocationId,
    outbox.sequence,
    outbox.observerState,
    outbox.payloadJson,
    outbox.payloadSha256,
    outbox.state,
    outbox.attemptCount,
    outbox.createdAt,
  )
}

function selectExecution(
  database: Database.Database,
  invocationId: string,
): RuntimeDurableExecutionRecord | undefined {
  const row = database.prepare(`
    SELECT * FROM runtime_durable_executions WHERE invocation_id = ?
  `).get(invocationId) as ExecutionRow | undefined
  if (!row) return undefined
  const record = mapExecutionRow(row)
  assertRecordMatchesLastOutbox(database, record)
  return record
}

function requireExecution(
  database: Database.Database,
  invocationId: string,
): RuntimeDurableExecutionRecord {
  const record = selectExecution(database, invocationId)
  if (!record) throw storeError('runtime_durable_execution_not_found')
  return record
}

function selectOutbox(
  database: Database.Database,
  outboxId: string,
): RuntimeDurableExecutionObserverOutboxRow | undefined {
  const row = database.prepare(`
    SELECT * FROM runtime_durable_execution_observer_outbox WHERE outbox_id = ?
  `).get(outboxId) as OutboxRow | undefined
  return row ? mapOutboxRow(row) : undefined
}

function requireOutbox(
  database: Database.Database,
  outboxId: string,
): RuntimeDurableExecutionObserverOutboxRow {
  const outbox = selectOutbox(database, outboxId)
  if (!outbox) throw storeError('runtime_durable_execution_persistence_failed')
  return outbox
}

function assertRecordMatchesLastOutbox(
  database: Database.Database,
  record: RuntimeDurableExecutionRecord,
): void {
  const outbox = requireOutbox(database, record.lastOutboxId)
  const payload = outbox.payload
  if (
    outbox.invocationId !== record.invocationId
    || outbox.sequence !== record.version
    || outbox.observerState !== record.state
    || payload.state !== record.state
  ) throw storeError('runtime_durable_execution_persistence_failed')
  const matches = payload.state === 'admitted'
    ? payload.intentDigest === record.intentDigest
      && payload.capabilityDigest === record.capabilityDigest
      && payload.workspaceDigest === record.workspaceDigest
    : payload.state === 'effect'
      ? payload.reasonCode === record.effectReasonCode
        && payload.evidenceDigest === record.effectEvidenceDigest
      : payload.state === 'result'
        ? payload.resultDigest === record.resultDigest
        : payload.reasonCode === record.unknownReasonCode
          && payload.evidenceDigest === record.unknownEvidenceDigest
  if (!matches) throw storeError('runtime_durable_execution_persistence_failed')
}

function selectOutboxBySequence(
  database: Database.Database,
  invocationId: string,
  sequence: number,
): RuntimeDurableExecutionObserverOutboxRow | undefined {
  const row = database.prepare(`
    SELECT * FROM runtime_durable_execution_observer_outbox
    WHERE invocation_id = ? AND sequence = ?
  `).get(invocationId, sequence) as OutboxRow | undefined
  return row ? mapOutboxRow(row) : undefined
}

function listOutbox(
  database: Database.Database,
  state: 'pending' | 'blocked',
  limit: number,
): RuntimeDurableExecutionObserverOutboxRow[] {
  const rows = database.prepare(`
    SELECT * FROM runtime_durable_execution_observer_outbox
    WHERE state = ?
    ORDER BY
      (last_attempt_at IS NOT NULL) ASC,
      last_attempt_at ASC,
      created_at ASC,
      invocation_id ASC,
      sequence ASC
    LIMIT ?
  `).all(state, limit) as OutboxRow[]
  return rows.map(mapOutboxRow)
}

function mapExecutionRow(row: ExecutionRow): RuntimeDurableExecutionRecord {
  if (
    row.schema_version !== RUNTIME_DURABLE_EXECUTION_STORE_SCHEMA_VERSION
    || !isPositiveInteger(row.version)
    || !isExecutionState(row.state)
  ) throw storeError('runtime_durable_execution_persistence_failed')

  const invocationId = validateStoredDigest(row.invocation_id)
  const expectedOutboxId = outboxIdFor(invocationId, row.version)
  if (row.last_outbox_id !== expectedOutboxId) {
    throw storeError('runtime_durable_execution_persistence_failed')
  }
  const effectPairValid = row.effect_reason_code === null
    ? row.effect_evidence_digest === null
    : isReasonCode(row.effect_reason_code)
      && (row.effect_evidence_digest === null || isDigest(row.effect_evidence_digest))
  const resultDigestValid = row.result_digest === null || isDigest(row.result_digest)
  const unknownPairValid = row.unknown_reason_code === null
    ? row.unknown_evidence_digest === null
    : isReasonCode(row.unknown_reason_code)
      && (row.unknown_evidence_digest === null || isDigest(row.unknown_evidence_digest))
  if (!effectPairValid || !resultDigestValid || !unknownPairValid) {
    throw storeError('runtime_durable_execution_persistence_failed')
  }

  const stateShapeValid = row.state === 'admitted'
    ? row.version === 1
      && row.effect_reason_code === null
      && row.result_digest === null
      && row.unknown_reason_code === null
      && row.terminal_at === null
    : row.state === 'effect'
      ? row.version === 2
        && row.effect_reason_code !== null
        && row.result_digest === null
        && row.unknown_reason_code === null
        && row.terminal_at === null
      : row.state === 'result'
        ? (row.version === 2 || row.version === 3)
          && row.result_digest !== null
          && row.unknown_reason_code === null
          && row.terminal_at !== null
          && (row.version === 3) === (row.effect_reason_code !== null)
        : row.version === 2
          && row.effect_reason_code === null
          && row.result_digest === null
          && row.unknown_reason_code !== null
          && row.terminal_at !== null
  if (!stateShapeValid) throw storeError('runtime_durable_execution_persistence_failed')

  const capabilityId = validateStoredMetadataIdentifier(row.capability_id)
  const capabilityName = validateStoredMetadataIdentifier(row.capability_name)
  return Object.freeze({
    schemaVersion: RUNTIME_DURABLE_EXECUTION_STORE_SCHEMA_VERSION,
    invocationId,
    version: row.version,
    state: row.state,
    intentDigest: validateStoredDigest(row.intent_digest),
    capabilityDigest: validateStoredDigest(row.capability_digest),
    workspaceDigest: validateStoredDigest(row.workspace_digest),
    capabilityId,
    capabilityName,
    sessionId: validateStoredMetadataIdentifier(row.session_id),
    ...(row.effect_reason_code ? { effectReasonCode: row.effect_reason_code } : {}),
    ...(row.effect_evidence_digest ? { effectEvidenceDigest: row.effect_evidence_digest } : {}),
    ...(row.result_digest ? { resultDigest: row.result_digest } : {}),
    ...(row.unknown_reason_code ? { unknownReasonCode: row.unknown_reason_code } : {}),
    ...(row.unknown_evidence_digest ? { unknownEvidenceDigest: row.unknown_evidence_digest } : {}),
    admittedAt: validateStoredTimestamp(row.admitted_at),
    updatedAt: validateStoredTimestamp(row.updated_at),
    ...(row.terminal_at ? { terminalAt: validateStoredTimestamp(row.terminal_at) } : {}),
    lastOutboxId: row.last_outbox_id,
  })
}

function mapOutboxRow(row: OutboxRow): RuntimeDurableExecutionObserverOutboxRow {
  const invocationId = validateStoredDigest(row.invocation_id)
  if (
    !isPositiveInteger(row.sequence)
    || !isExecutionState(row.observer_state)
    || !isOutboxState(row.state)
    || !Number.isSafeInteger(row.attempt_count)
    || row.attempt_count < 0
    || row.outbox_id !== outboxIdFor(invocationId, row.sequence)
    || !isDigest(row.payload_sha256)
  ) throw storeError('runtime_durable_execution_persistence_failed')
  const payload = parseStoredObserverPayload(
    row.payload_json,
    row.payload_sha256,
    invocationId,
    row.sequence,
    row.observer_state,
  )
  if (
    (row.last_error !== null && !isReasonCode(row.last_error))
    || (row.last_attempt_at !== null && !isTimestamp(row.last_attempt_at))
    || (row.projected_at !== null && !isTimestamp(row.projected_at))
    || (row.state === 'projected') !== (row.projected_at !== null)
    || (row.state === 'pending' && row.projected_at !== null)
  ) throw storeError('runtime_durable_execution_persistence_failed')
  return Object.freeze({
    outboxId: row.outbox_id,
    invocationId,
    sequence: row.sequence,
    observerState: row.observer_state,
    payload,
    payloadJson: row.payload_json,
    payloadSha256: row.payload_sha256,
    state: row.state,
    attemptCount: row.attempt_count,
    ...(row.last_error ? { lastError: row.last_error } : {}),
    ...(row.last_attempt_at ? { lastAttemptAt: row.last_attempt_at } : {}),
    ...(row.projected_at ? { projectedAt: row.projected_at } : {}),
    createdAt: validateStoredTimestamp(row.created_at),
  })
}

function parseStoredObserverPayload(
  json: string,
  expectedDigest: string,
  invocationId: string,
  sequence: number,
  state: RuntimeDurableExecutionState,
): RuntimeDurableExecutionObserverPayload {
  try {
    const parsed: unknown = JSON.parse(json)
    const snapshot = snapshotCanonicalRuntimeJson(parsed)
    const digest = snapshot
      ? digestCanonicalRuntimeJson(snapshot)
      : null
    if (
      !snapshot
      || JSON.stringify(snapshot) !== json
      || digest !== expectedDigest
      || !isObserverPayload(snapshot, invocationId, sequence, state)
    ) throw storeError('runtime_durable_execution_persistence_failed')
    return snapshot
  } catch (error) {
    if (error instanceof RuntimeDurableExecutionStoreError) throw error
    throw storeError('runtime_durable_execution_persistence_failed')
  }
}

function isObserverPayload(
  value: unknown,
  invocationId: string,
  sequence: number,
  state: RuntimeDurableExecutionState,
): value is RuntimeDurableExecutionObserverPayload {
  if (!isPlainDataRecord(value)) return false
  if (
    value.schemaVersion !== RUNTIME_DURABLE_EXECUTION_STORE_SCHEMA_VERSION
    || value.invocationId !== invocationId
    || value.sequence !== sequence
    || value.state !== state
  ) return false
  const keys = Object.keys(value)
  switch (state) {
    case 'admitted':
      return hasOnlyKeys(keys, [
        'schemaVersion', 'invocationId', 'sequence', 'state',
        'intentDigest', 'capabilityDigest', 'workspaceDigest',
      ])
        && isDigest(value.intentDigest)
        && isDigest(value.capabilityDigest)
        && isDigest(value.workspaceDigest)
    case 'effect':
    case 'unknown':
      return hasOnlyKeys(keys, [
        'schemaVersion', 'invocationId', 'sequence', 'state', 'reasonCode', 'evidenceDigest',
      ])
        && isReasonCode(value.reasonCode)
        && (value.evidenceDigest === undefined || isDigest(value.evidenceDigest))
    case 'result':
      return hasOnlyKeys(keys, [
        'schemaVersion', 'invocationId', 'sequence', 'state', 'resultDigest',
      ]) && isDigest(value.resultDigest)
  }
}

function verifySchema(database: Database.Database): void {
  requireExactColumns(database, 'runtime_durable_executions', EXECUTION_TABLE_COLUMNS)
  requireExactColumns(
    database,
    'runtime_durable_execution_observer_outbox',
    OUTBOX_TABLE_COLUMNS,
  )
  requireTableSqlFragments(
    database,
    'runtime_durable_executions',
    EXPECTED_EXECUTION_TABLE_FRAGMENTS,
  )
  requireTableSqlFragments(
    database,
    'runtime_durable_execution_observer_outbox',
    EXPECTED_OUTBOX_TABLE_FRAGMENTS,
  )
  requireExactSchemaObject(
    database,
    'index',
    'runtime_durable_executions_recovery_idx',
    EXECUTION_RECOVERY_INDEX_SQL,
  )
  requireExactSchemaObject(
    database,
    'index',
    'runtime_durable_execution_observer_outbox_state_idx',
    OUTBOX_INDEX_SQL,
  )
  requireExactSchemaObject(
    database,
    'trigger',
    'runtime_durable_execution_identity_immutable',
    IDENTITY_TRIGGER_SQL,
  )
  requireExactSchemaObject(
    database,
    'trigger',
    'runtime_durable_execution_observer_outbox_payload_immutable',
    OUTBOX_PAYLOAD_TRIGGER_SQL,
  )
}

function requireExactColumns(
  database: Database.Database,
  tableName: string,
  expected: readonly (readonly [string, string, number, number])[],
): void {
  const actual = database.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{
    name: string
    type: string
    notnull: number
    pk: number
  }>
  if (
    actual.length !== expected.length
    || actual.some((column, index) => {
      const wanted = expected[index]
      return column.name !== wanted[0]
        || column.type.toUpperCase() !== wanted[1]
        || column.notnull !== wanted[2]
        || column.pk !== wanted[3]
    })
  ) throw storeError('runtime_durable_execution_persistence_failed')
}

function requireTableSqlFragments(
  database: Database.Database,
  tableName: string,
  fragments: readonly string[],
): void {
  const object = readSchemaObject(database, 'table', tableName)
  const normalized = normalizeSchemaSql(object.sql)
  if (fragments.some((fragment) => !normalized.includes(normalizeSchemaSql(fragment)))) {
    throw storeError('runtime_durable_execution_persistence_failed')
  }
}

function requireExactSchemaObject(
  database: Database.Database,
  type: 'index' | 'trigger',
  name: string,
  expectedSql: string,
): void {
  const object = readSchemaObject(database, type, name)
  if (normalizeSchemaSql(object.sql) !== normalizeSchemaSql(expectedSql)) {
    throw storeError('runtime_durable_execution_persistence_failed')
  }
}

function readSchemaObject(
  database: Database.Database,
  type: 'table' | 'index' | 'trigger',
  name: string,
): { sql: string } {
  const object = database.prepare(`
    SELECT sql FROM sqlite_master WHERE type = ? AND name = ?
  `).get(type, name) as { sql: string | null } | undefined
  if (!object?.sql) throw storeError('runtime_durable_execution_persistence_failed')
  return { sql: object.sql }
}

function normalizeSchemaSql(sql: string): string {
  return sql.replace(/\s+/gu, ' ').trim().replace(/;$/u, '').toLowerCase()
}

function freezeAppendResult(
  record: RuntimeDurableExecutionRecord,
  outbox: RuntimeDurableExecutionObserverOutboxRow,
  exact: boolean,
): RuntimeDurableExecutionAppendResult {
  return Object.freeze({ record, outbox, exactRetry: exact })
}

function validateMetadataIdentifier(value: unknown): string {
  if (
    typeof value !== 'string'
    || value.length === 0
    || value.length > MAX_IDENTIFIER_LENGTH
    || value.trim() !== value
    || /[\u0000-\u001f\u007f]/u.test(value)
  ) throw storeError('runtime_durable_execution_invalid_input')
  return value
}

function validateStoredMetadataIdentifier(value: unknown): string {
  try {
    return validateMetadataIdentifier(value)
  } catch {
    throw storeError('runtime_durable_execution_persistence_failed')
  }
}

function validateDigest(value: unknown): string {
  if (!isDigest(value)) throw storeError('runtime_durable_execution_invalid_input')
  return value
}

function validateStoredDigest(value: unknown): string {
  if (!isDigest(value)) throw storeError('runtime_durable_execution_persistence_failed')
  return value
}

function validateReasonCode(value: unknown): string {
  if (!isReasonCode(value)) throw storeError('runtime_durable_execution_invalid_input')
  return value
}

function validatePositiveInteger(value: unknown): number {
  if (!isPositiveInteger(value)) throw storeError('runtime_durable_execution_invalid_input')
  return value
}

function validateLimit(value: unknown): number {
  if (!isPositiveInteger(value) || value > MAX_RECOVERY_BATCH) {
    throw storeError('runtime_durable_execution_invalid_input')
  }
  return value
}

function normalizeTimestamp(value: unknown): string {
  if (!isTimestamp(value)) throw storeError('runtime_durable_execution_invalid_input')
  return value
}

function validateStoredTimestamp(value: unknown): string {
  if (!isTimestamp(value)) throw storeError('runtime_durable_execution_persistence_failed')
  return value
}

function validateOutboxId(value: unknown): string {
  if (
    typeof value !== 'string'
    || !/^runtime-durable-execution:[0-9a-f]{64}:[1-9][0-9]*$/u.test(value)
  ) throw storeError('runtime_durable_execution_invalid_input')
  return value
}

function assertStrictInput(value: unknown, allowedKeys: readonly string[]): void {
  if (!isPlainDataRecord(value) || !hasOnlyKeys(Object.keys(value), allowedKeys)) {
    throw storeError('runtime_durable_execution_invalid_input')
  }
}

function isPlainDataRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return false
  const keys = Reflect.ownKeys(value)
  if (keys.some((key) => typeof key !== 'string')) return false
  return (keys as string[]).every((key) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    return Boolean(descriptor?.enumerable && 'value' in descriptor)
  })
}

function hasOnlyKeys(actual: readonly string[], allowed: readonly string[]): boolean {
  const allowedSet = new Set(allowed)
  return actual.every((key) => allowedSet.has(key))
}

function isDigest(value: unknown): value is string {
  return typeof value === 'string' && DIGEST_PATTERN.test(value)
}

function isReasonCode(value: unknown): value is string {
  return typeof value === 'string' && SAFE_REASON_CODE_PATTERN.test(value)
}

function isPositiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0
}

function isTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const milliseconds = Date.parse(value)
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value
}

function isExecutionState(value: unknown): value is RuntimeDurableExecutionState {
  return value === 'admitted' || value === 'effect' || value === 'result' || value === 'unknown'
}

function isOutboxState(value: unknown): value is RuntimeDurableExecutionObserverOutboxState {
  return value === 'pending' || value === 'projected' || value === 'blocked'
}

function outboxIdFor(invocationId: string, sequence: number): string {
  return `runtime-durable-execution:${invocationId}:${sequence}`
}

function storeError(code: RuntimeDurableExecutionStoreErrorCode): RuntimeDurableExecutionStoreError {
  return new RuntimeDurableExecutionStoreError(code)
}

function normalizeStoreError(error: unknown): RuntimeDurableExecutionStoreError {
  return error instanceof RuntimeDurableExecutionStoreError
    ? error
    : storeError('runtime_durable_execution_persistence_failed')
}
