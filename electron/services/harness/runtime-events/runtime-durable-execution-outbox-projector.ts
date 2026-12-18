// SPDX-License-Identifier: MPL-2.0
import {
  RUNTIME_EVENT_DRAFT_SCHEMA_VERSION,
  type RuntimeEventDraft,
  type RuntimeEventRef,
} from '@shared/runtime/runtimeEventEnvelope'
import type { RuntimeEventDraftRecord } from '@shared/runtime/events/runtimeEventDraftIngestion'
import {
  digestCanonicalRuntimeJson,
} from '../runtime-control/canonical-runtime-json'
import {
  RuntimeDurableExecutionStoreError,
  type RuntimeDurableExecutionObserverOutboxRow,
  type RuntimeDurableExecutionObserverPayload,
  type RuntimeDurableExecutionRecord,
} from '../runtime-control/runtime-durable-execution-store'
import {
  createRuntimeEventOutboxProjector,
  type RuntimeEventOutboxDrainResult,
  type RuntimeEventOutboxProjector,
} from '../../runtime-events/runtime-event-outbox-projector'

const DIGEST_PATTERN = /^[0-9a-f]{64}$/u
const SAFE_REASON_CODE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/u

export type RuntimeDurableExecutionOutboxBlockedDiagnostic =
  | 'runtime_durable_execution_outbox_hash_mismatch'
  | 'runtime_durable_execution_outbox_malformed_record'
  | 'runtime_durable_execution_outbox_aggregate_missing'
  | 'runtime_durable_execution_outbox_aggregate_mismatch'
  | 'runtime_durable_execution_outbox_ledger_denied'
  | 'runtime_durable_execution_outbox_ledger_skipped'
  | 'runtime_durable_execution_outbox_empty_disposition'

export class RuntimeDurableExecutionOutboxProjectionError extends Error {
  readonly code = 'runtime_durable_execution_outbox_projection_failed' as const

  constructor() {
    super('runtime_durable_execution_outbox_projection_failed')
    this.name = 'RuntimeDurableExecutionOutboxProjectionError'
  }
}

export interface RuntimeDurableExecutionOutboxProjectionStore {
  listPendingOutbox(limit: number): RuntimeDurableExecutionObserverOutboxRow[]
  get(invocationId: string): RuntimeDurableExecutionRecord | undefined
  markOutboxProjected(outboxId: string, projectedAt: string): void
  markOutboxBlocked(outboxId: string, errorCode: string, attemptedAt: string): void
  recordOutboxTransientFailure(outboxId: string, errorCode: string, attemptedAt: string): void
}

export interface RuntimeDurableExecutionLedgerAppender {
  appendRuntimeDurableExecutionRecord(
    record: RuntimeEventDraftRecord,
    options?: { ingestedAt?: Date | number | string },
  ): {
    accepted: readonly unknown[]
    duplicates: readonly unknown[]
    denied: readonly unknown[]
    skipped: readonly unknown[]
  }
}

export type RuntimeDurableExecutionOutboxDrainResult = RuntimeEventOutboxDrainResult

export interface RuntimeDurableExecutionOutboxProjector extends RuntimeEventOutboxProjector {
  projectPending(row: RuntimeDurableExecutionObserverOutboxRow): RuntimeDurableExecutionOutboxDrainResult
}

export function createRuntimeDurableExecutionOutboxProjector(input: {
  store: RuntimeDurableExecutionOutboxProjectionStore
  ledger: RuntimeDurableExecutionLedgerAppender
  now?: () => string
}): RuntimeDurableExecutionOutboxProjector {
  const projector = createRuntimeEventOutboxProjector<
    RuntimeDurableExecutionObserverOutboxRow,
    RuntimeEventDraftRecord,
    RuntimeDurableExecutionOutboxBlockedDiagnostic,
    string
  >({
    listPending: (limit) => input.store.listPendingOutbox(limit),
    verify: (row) => readVerifiedDraftRecord(input.store, row),
    project: (record, attemptedAt) => {
      const appended = input.ledger.appendRuntimeDurableExecutionRecord(record, {
        ingestedAt: attemptedAt,
      })
      const diagnostic = blockedDiagnosticFor(appended)
      return diagnostic
        ? { kind: 'blocked', diagnostic }
        : { kind: 'projected' }
    },
    markProjected: (row, projectedAt) => {
      input.store.markOutboxProjected(row.outboxId, projectedAt)
    },
    markBlocked: (row, diagnostic, attemptedAt) => {
      input.store.markOutboxBlocked(row.outboxId, diagnostic, attemptedAt)
    },
    recordTransientFailure: (row, failureCode, attemptedAt) => {
      input.store.recordOutboxTransientFailure(row.outboxId, failureCode, attemptedAt)
    },
    transientFailureCode: 'runtime_durable_execution_outbox_projection_failed',
    createProjectionError: () => new RuntimeDurableExecutionOutboxProjectionError(),
    isProjectionError: (error) => (
      error instanceof RuntimeDurableExecutionOutboxProjectionError
      || error instanceof RuntimeDurableExecutionStoreError
    ),
    ...(input.now ? { now: input.now } : {}),
  })
  return {
    drainPending: projector.drainPending,
    projectPending: (row) => projector.projectRows([row]),
  }
}

function readVerifiedDraftRecord(
  store: RuntimeDurableExecutionOutboxProjectionStore,
  row: RuntimeDurableExecutionObserverOutboxRow,
):
  | { ok: true; record: RuntimeEventDraftRecord }
  | { ok: false; diagnostic: RuntimeDurableExecutionOutboxBlockedDiagnostic } {
  if (typeof row.payloadJson !== 'string' || !isDigest(row.payloadSha256)) {
    return {
      ok: false,
      diagnostic: 'runtime_durable_execution_outbox_hash_mismatch',
    }
  }

  const payload = parseObserverPayload(row.payloadJson)
  const payloadDigest = payload
    ? digestCanonicalRuntimeJson(payload)
    : null
  if (
    payload
    && (
      payloadDigest !== row.payloadSha256
      || JSON.stringify(payload) !== row.payloadJson
    )
  ) {
    return {
      ok: false,
      diagnostic: 'runtime_durable_execution_outbox_hash_mismatch',
    }
  }
  const timestamp = normalizeExactTimestamp(row.createdAt)
  if (
    !payload
    || !timestamp
    || row.state !== 'pending'
    || row.invocationId !== payload.invocationId
    || row.sequence !== payload.sequence
    || row.observerState !== payload.state
    || row.outboxId !== transitionRefFor(payload.invocationId, payload.sequence)
  ) {
    return {
      ok: false,
      diagnostic: 'runtime_durable_execution_outbox_malformed_record',
    }
  }

  const aggregate = store.get(payload.invocationId)
  if (!aggregate) {
    return {
      ok: false,
      diagnostic: 'runtime_durable_execution_outbox_aggregate_missing',
    }
  }
  if (!aggregateMatchesPayload(aggregate, payload)) {
    return {
      ok: false,
      diagnostic: 'runtime_durable_execution_outbox_aggregate_mismatch',
    }
  }

  return {
    ok: true,
    record: createDraftRecord(row, payload, aggregate, timestamp),
  }
}

function createDraftRecord(
  row: RuntimeDurableExecutionObserverOutboxRow,
  payload: RuntimeDurableExecutionObserverPayload,
  aggregate: RuntimeDurableExecutionRecord,
  timestamp: string,
): RuntimeEventDraftRecord {
  const transitionRef = transitionRefFor(payload.invocationId, payload.sequence)
  const draftId = `runtime-event:${transitionRef}`
  const draft: RuntimeEventDraft = {
    schemaVersion: RUNTIME_EVENT_DRAFT_SCHEMA_VERSION,
    id: draftId,
    type: 'runtime.capability.execution',
    timestamp,
    actorRef: 'runtime-actor:hbs-backend-host',
    sessionId: aggregate.sessionId,
    hostToolIntentRef: digestRef(aggregate.intentDigest),
    toolResultRef: digestRef(row.payloadSha256),
    objectRefs: [
      createDigestRef('capability', aggregate.capabilityDigest, 'capability-digest'),
      createDigestRef('scope', aggregate.workspaceDigest, 'workspace-digest'),
    ],
    evidenceRefs: createEvidenceRefs(row.payloadSha256, payload),
    artifactRefs: [],
    storageRefs: [],
    attribution: {
      source: 'runtime-capability',
      capabilityId: aggregate.capabilityId,
      capabilityName: aggregate.capabilityName,
    },
    facts: {
      status: payload.state,
      sourceStatus: 'runtime_durable_execution_observer',
      executed: payload.state === 'effect'
        || (payload.state === 'result' && payload.sequence === 3),
      retryable: false,
      userActionRequired: payload.state === 'unknown',
      idempotencyKey: payload.invocationId,
      ...('reasonCode' in payload ? { reasonCode: payload.reasonCode } : {}),
      confidence: payload.state === 'unknown' ? 'low' : 'high',
    },
  }
  return {
    draft,
    draftId,
    messageId: transitionRef,
    messageRole: 'system',
    messageTimestamp: Date.parse(timestamp),
    ingestionSource: 'runtime-durable-execution-outbox',
  }
}

function createEvidenceRefs(
  payloadDigest: string,
  payload: RuntimeDurableExecutionObserverPayload,
): RuntimeEventRef[] {
  const refs = [
    createDigestRef('evidence', payloadDigest, 'transition-payload-digest'),
  ]
  if ('evidenceDigest' in payload && payload.evidenceDigest) {
    refs.push(createDigestRef('evidence', payload.evidenceDigest, 'effect-evidence-digest'))
  }
  if ('resultDigest' in payload) {
    refs.push(createDigestRef('tool-result', payload.resultDigest, 'result-digest'))
  }
  return refs
}

function createDigestRef(
  kind: RuntimeEventRef['kind'],
  digest: string,
  label: string,
): RuntimeEventRef {
  return {
    kind,
    id: digestRef(digest),
    label,
    source: 'runtime-durable-execution-outbox',
    quality: 'strong',
  }
}

function digestRef(digest: string): string {
  return `sha256:${digest}`
}

function parseObserverPayload(value: string): RuntimeDurableExecutionObserverPayload | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    return null
  }
  if (!isRecord(parsed) || parsed.schemaVersion !== 1) return null
  const commonValid = isDigest(parsed.invocationId)
    && Number.isSafeInteger(parsed.sequence)
    && Number(parsed.sequence) > 0
  if (!commonValid) return null

  switch (parsed.state) {
    case 'admitted':
      if (
        !hasExactKeys(parsed, [
          'schemaVersion',
          'invocationId',
          'sequence',
          'state',
          'intentDigest',
          'capabilityDigest',
          'workspaceDigest',
        ])
        || parsed.sequence !== 1
        || !isDigest(parsed.intentDigest)
        || !isDigest(parsed.capabilityDigest)
        || !isDigest(parsed.workspaceDigest)
      ) return null
      return parsed as unknown as RuntimeDurableExecutionObserverPayload
    case 'effect':
    case 'unknown':
      if (
        !hasExactKeys(
          parsed,
          ['schemaVersion', 'invocationId', 'sequence', 'state', 'reasonCode'],
          ['evidenceDigest'],
        )
        || parsed.sequence !== 2
        || !isReasonCode(parsed.reasonCode)
        || (parsed.evidenceDigest !== undefined && !isDigest(parsed.evidenceDigest))
      ) return null
      return parsed as unknown as RuntimeDurableExecutionObserverPayload
    case 'result':
      if (
        !hasExactKeys(parsed, [
          'schemaVersion',
          'invocationId',
          'sequence',
          'state',
          'resultDigest',
        ])
        || (parsed.sequence !== 2 && parsed.sequence !== 3)
        || !isDigest(parsed.resultDigest)
      ) return null
      return parsed as unknown as RuntimeDurableExecutionObserverPayload
    default:
      return null
  }
}

function aggregateMatchesPayload(
  aggregate: RuntimeDurableExecutionRecord,
  payload: RuntimeDurableExecutionObserverPayload,
): boolean {
  if (
    aggregate.invocationId !== payload.invocationId
    || aggregate.version < payload.sequence
    || !isDigest(aggregate.intentDigest)
    || !isDigest(aggregate.capabilityDigest)
    || !isDigest(aggregate.workspaceDigest)
    || !isSafeMetadataIdentifier(aggregate.capabilityId)
    || !isSafeMetadataIdentifier(aggregate.capabilityName)
    || !isSafeMetadataIdentifier(aggregate.sessionId)
  ) return false

  switch (payload.state) {
    case 'admitted':
      return payload.intentDigest === aggregate.intentDigest
        && payload.capabilityDigest === aggregate.capabilityDigest
        && payload.workspaceDigest === aggregate.workspaceDigest
    case 'effect':
      return (aggregate.state === 'effect' || aggregate.state === 'result')
        && aggregate.effectReasonCode === payload.reasonCode
        && aggregate.effectEvidenceDigest === payload.evidenceDigest
    case 'result':
      return aggregate.state === 'result'
        && aggregate.version === payload.sequence
        && aggregate.resultDigest === payload.resultDigest
    case 'unknown':
      return aggregate.state === 'unknown'
        && aggregate.version === payload.sequence
        && aggregate.unknownReasonCode === payload.reasonCode
        && aggregate.unknownEvidenceDigest === payload.evidenceDigest
  }
}

function blockedDiagnosticFor(input: {
  accepted: readonly unknown[]
  duplicates: readonly unknown[]
  denied: readonly unknown[]
  skipped: readonly unknown[]
}): RuntimeDurableExecutionOutboxBlockedDiagnostic | undefined {
  if (input.denied.length > 0) {
    return 'runtime_durable_execution_outbox_ledger_denied'
  }
  if (input.skipped.length > 0) {
    return 'runtime_durable_execution_outbox_ledger_skipped'
  }
  if (input.accepted.length === 0 && input.duplicates.length === 0) {
    return 'runtime_durable_execution_outbox_empty_disposition'
  }
  return undefined
}

function transitionRefFor(invocationId: string, sequence: number): string {
  return `runtime-durable-execution:${invocationId}:${sequence}`
}

function normalizeExactTimestamp(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) return null
  const normalized = new Date(parsed).toISOString()
  return value === normalized ? normalized : null
}

function hasExactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const keys = Object.keys(value)
  const allowed = new Set([...required, ...optional])
  return required.every((key) => Object.hasOwn(value, key))
    && keys.every((key) => allowed.has(key))
}

function isDigest(value: unknown): value is string {
  return typeof value === 'string' && DIGEST_PATTERN.test(value)
}

function isReasonCode(value: unknown): value is string {
  return typeof value === 'string' && SAFE_REASON_CODE_PATTERN.test(value)
}

function isSafeMetadataIdentifier(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 1_024
    && value.trim() === value
    && !/[\u0000-\u001f\u007f]/u.test(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
