// SPDX-License-Identifier: MPL-2.0
import {
  getRuntimeEventLedgerStore,
  observeRuntimeEventLedgerAppend,
  type RuntimeCapabilityExecutionLiveAppendSource,
} from './runtime-event-ledger-store'
import { RUNTIME_EVENT_LEDGER_VIEW_SCHEMA_VERSION } from '@shared/runtime/runtimeEventLedger'
import type {
  RuntimeCapabilityExecutionRequest,
  RuntimeCapabilityExecutionResult,
} from '@shared/runtime/runtimeCapabilityExecution'
import type {
  RuntimeCapabilityExecutionBridgePayload,
} from '@shared/runtime/capabilities/runtimeCapabilityExecutionBridgePayload'
import {
  buildRuntimeCapabilityExecutionBridgePayload,
  RuntimeCapabilityExecutionProviderReferenceError,
} from './runtime-capability-execution-bridge-payload'
import {
  buildRuntimeCapabilityExecutionEventDraftRecord,
} from './runtime-capability-execution-event-record'
import type { RuntimeCapabilityRevisionRefInput } from '@shared/runtime/capabilities/runtimeCapabilityHarnessAdapter'
import {
  prepareRuntimeEventWrite,
  RUNTIME_EVENT_SCHEMA_VERSION,
  type RuntimeEvent,
} from '@shared/runtime/events/runtimeEventLedger'

export interface RuntimeCapabilityExecutionRecordInput {
  source: RuntimeCapabilityExecutionLiveAppendSource
  request: RuntimeCapabilityExecutionRequest
  result: RuntimeCapabilityExecutionResult
  providerToolCallRef?: unknown
  revisionRef?: RuntimeCapabilityRevisionRefInput
  timestamp?: number | string | Date
  /**
   * Promotes the canonical history carrier only after the runtime ledger has
   * accepted this lineage (or confirmed an exact duplicate). A failed
   * promotion can be retried from the already-durable ledger evidence.
   */
  persistLineageCarrier?: (input: Readonly<{
    payload: RuntimeCapabilityExecutionBridgePayload
    lineageMessageId: string
  }>) => void
}

export type RuntimeCapabilityExecutionAppendState =
  | 'accepted'
  | 'duplicate'
  | 'denied'
  | 'write_failed'
  | 'invalid_result'
  | 'not_applicable'

export interface RuntimeCapabilityExecutionRecordOutcome {
  payload?: RuntimeCapabilityExecutionBridgePayload
  /** Canonical message identity used by both ledger lineage and chat history. */
  lineageMessageId?: string
  append: {
    state: RuntimeCapabilityExecutionAppendState
    reasonCodes?: string[]
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function normalizeTimestampMs(value: Date | number | string | undefined): number {
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return Date.now()
}

export function runtimeCapabilityExecutionLineageMessageId(
  source: RuntimeCapabilityExecutionLiveAppendSource,
  payload: RuntimeCapabilityExecutionBridgePayload,
) {
  return `runtime-capability-execution:${source}:${payload.runtime_event_draft.id}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

const RUNTIME_EVENT_LINEAGE_KEYS = new Set([
  'draftId',
  'ingestionSource',
  'messageId',
  'messageRole',
  'messageTimestamp',
  'traceId',
  'traceEventId',
])

function isNonEmptyTrimmedString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value
}

function isValidRuntimeEventTimestamp(value: unknown): value is string {
  return isNonEmptyTrimmedString(value) && Number.isFinite(Date.parse(value))
}

function isValidRuntimeEventLineage(value: unknown, expectedDraftId: string): boolean {
  if (!isRecord(value)) return false
  if (Object.keys(value).some((key) => !RUNTIME_EVENT_LINEAGE_KEYS.has(key))) return false
  if (value.draftId !== expectedDraftId) return false
  if (
    value.ingestionSource !== 'message-meta'
    && value.ingestionSource !== 'runtime-capability-execution'
    && value.ingestionSource !== 'runtime-trace-event'
  ) {
    return false
  }
  if (
    value.messageRole !== 'user'
    && value.messageRole !== 'assistant'
    && value.messageRole !== 'system'
  ) {
    return false
  }
  if (!isNonEmptyTrimmedString(value.messageId)) return false
  if (typeof value.messageTimestamp !== 'number' || !Number.isFinite(value.messageTimestamp)) return false
  if (value.traceId !== undefined && !isNonEmptyTrimmedString(value.traceId)) return false
  if (value.traceEventId !== undefined && !isNonEmptyTrimmedString(value.traceEventId)) return false
  return true
}

function isValidAcceptedOrDuplicateRuntimeEvent(value: unknown, expected: RuntimeEvent): value is RuntimeEvent {
  if (!isRecord(value)) return false
  if (value.schemaVersion !== RUNTIME_EVENT_SCHEMA_VERSION) return false
  if (value.id !== expected.id || value.dedupeKey !== expected.dedupeKey) return false
  if (!isValidRuntimeEventTimestamp(value.timestamp)) return false
  if (!isValidRuntimeEventTimestamp(value.ingestedAt)) return false
  return isValidRuntimeEventLineage(value.lineage, expected.draftId)
}

function normalizeRuntimeCapabilityExecutionAppendResult(
  value: unknown,
  expectedEvent: RuntimeEvent,
): RuntimeCapabilityExecutionRecordOutcome['append'] {
  if (!isRecord(value)) {
    return { state: 'invalid_result' }
  }
  const { events, accepted, denied, duplicates, skipped } = value
  if (
    value.schemaVersion !== RUNTIME_EVENT_LEDGER_VIEW_SCHEMA_VERSION
    || !Array.isArray(events)
    || !Array.isArray(accepted)
    || !Array.isArray(denied)
    || !Array.isArray(duplicates)
    || !Array.isArray(skipped)
  ) {
    return { state: 'invalid_result' }
  }
  if (
    accepted.some((event) => !isValidAcceptedOrDuplicateRuntimeEvent(event, expectedEvent))
    || duplicates.some((event) => !isValidAcceptedOrDuplicateRuntimeEvent(event, expectedEvent))
  ) {
    return { state: 'invalid_result' }
  }
  const reasonCodes: string[] = []
  const seenReasonCodes = new Set<string>()
  for (const denial of denied) {
    if (
      !isRecord(denial)
      || typeof denial.reason !== 'string'
      || denial.reason.length === 0
      || denial.reason.trim() !== denial.reason
    ) {
      return { state: 'invalid_result' }
    }
    if (!seenReasonCodes.has(denial.reason)) {
      seenReasonCodes.add(denial.reason)
      reasonCodes.push(denial.reason)
    }
  }
  if (denied.length > 0) {
    return { state: 'denied', reasonCodes }
  }
  if (accepted.length > 0) {
    return { state: 'accepted' }
  }
  if (duplicates.length > 0) {
    return { state: 'duplicate' }
  }
  return { state: 'invalid_result' }
}

export function isRuntimeCapabilityExecutionAppendRenderable(
  append: RuntimeCapabilityExecutionRecordOutcome['append'],
): boolean {
  return append.state === 'accepted' || append.state === 'duplicate'
}

/**
 * Only an accepted write or exact duplicate may be promoted into canonical
 * history. Denial, malformed store output, and uncertain writes remain ledger
 * concerns and are never presented as accepted chat history.
 */
export function isRuntimeCapabilityExecutionCarrierPublishable(
  append: RuntimeCapabilityExecutionRecordOutcome['append'],
): boolean {
  return isRuntimeCapabilityExecutionAppendRenderable(append)
}

export function recordRuntimeCapabilityExecution(
  input: RuntimeCapabilityExecutionRecordInput,
): RuntimeCapabilityExecutionRecordOutcome {
  const timestamp = input.timestamp ?? input.result.completedAt
  let payload: RuntimeCapabilityExecutionBridgePayload
  try {
    payload = buildRuntimeCapabilityExecutionBridgePayload({
      request: input.request,
      result: input.result,
      ...(Object.prototype.hasOwnProperty.call(input, 'providerToolCallRef')
        ? { providerToolCallRef: input.providerToolCallRef }
        : {}),
      revisionRef: input.revisionRef,
      timestamp,
    })
  } catch (error) {
    if (error instanceof RuntimeCapabilityExecutionProviderReferenceError) {
      return {
        append: {
          state: 'invalid_result',
          reasonCodes: [error.code],
        },
      }
    }
    throw error
  }
  if (!input.request.sessionId) {
    return { payload, append: { state: 'not_applicable' } }
  }
  try {
    const lineageMessageId = runtimeCapabilityExecutionLineageMessageId(input.source, payload)
    const record = buildRuntimeCapabilityExecutionEventDraftRecord(payload, {
      messageId: lineageMessageId,
      messageTimestamp: normalizeTimestampMs(timestamp),
      traceId: `runtime-trace:${input.source}:${payload.runtime_event_draft.id}`,
      traceEventId: `runtime-trace-event:${input.source}:${payload.runtime_event_draft.id}`,
    })
    const prepared = prepareRuntimeEventWrite(record, { ingestedAt: timestamp })
    if (prepared.decision !== 'allow') {
      return {
        payload,
        lineageMessageId,
        append: {
          state: 'denied',
          reasonCodes: [prepared.reason],
        },
      }
    }
    const appendResult = getRuntimeEventLedgerStore().appendLiveRuntimeCapabilityExecution({
      source: input.source,
      payload,
      record,
      ingestedAt: timestamp,
    })
    const append = normalizeRuntimeCapabilityExecutionAppendResult(appendResult, prepared.event)
    if (isRuntimeCapabilityExecutionAppendRenderable(append)) {
      input.persistLineageCarrier?.({ payload, lineageMessageId })
    }
    return {
      payload,
      lineageMessageId,
      append,
    }
  } catch (error) {
    observeRuntimeEventLedgerAppend({
      type: 'direct_write_failed',
      source: input.source,
      draftId: payload.runtime_event_draft.id,
      ...(payload.sessionId ? { sessionId: payload.sessionId } : {}),
      error: errorMessage(error),
    })
    return {
      payload,
      lineageMessageId: runtimeCapabilityExecutionLineageMessageId(input.source, payload),
      append: { state: 'write_failed' },
    }
  }
}
