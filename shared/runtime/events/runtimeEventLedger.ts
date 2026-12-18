// SPDX-License-Identifier: MPL-2.0
import type {
  RuntimeEventDraft,
  RuntimeEventRef,
} from '../runtimeEventEnvelope'
import {
  sanitizeRuntimeEventDraft,
  type RuntimeEventDraftRecord,
  type RuntimeEventDraftIngestionSource,
} from './runtimeEventDraftIngestion'

export const RUNTIME_EVENT_SCHEMA_VERSION = '2026-06-01.runtime-event.v1' as const

export type RuntimeEventWriteDecisionReason =
  | 'accepted'
  | 'malformed_draft'
  | 'draft_id_mismatch'
  | 'draft_payload_mismatch'
  | 'forbidden_payload_field'
  | 'invalid_runtime_capability_execution_lineage'
  | 'missing_tool_result_ref'
export type RuntimeEventWriteDenyReason = Exclude<RuntimeEventWriteDecisionReason, 'accepted'>

export interface RuntimeEventLineage {
  draftId: string
  ingestionSource: RuntimeEventDraftIngestionSource
  messageId: string
  messageRole: RuntimeEventDraftRecord['messageRole']
  messageTimestamp: number
  traceId?: string
  traceEventId?: string
}

export interface RuntimeEvent {
  schemaVersion: typeof RUNTIME_EVENT_SCHEMA_VERSION
  id: string
  draftId: string
  dedupeKey: string
  type: RuntimeEventDraft['type']
  timestamp: string
  ingestedAt: string
  actorRef: string
  sessionId?: string
  turnId?: string
  scopeId?: string
  actionIntentRef?: string
  hostToolIntentRef?: string
  policyDecisionRef?: string
  toolResultRef?: string
  recoveryPolicyRef?: string
  objectRefs: RuntimeEventRef[]
  evidenceRefs: RuntimeEventRef[]
  artifactRefs: RuntimeEventRef[]
  storageRefs: RuntimeEventRef[]
  attribution: RuntimeEventDraft['attribution']
  facts: RuntimeEventDraft['facts']
  lineage: RuntimeEventLineage
}

export interface RuntimeEventWriteAccepted {
  decision: 'allow'
  reason: 'accepted'
  event: RuntimeEvent
}

export interface RuntimeEventWriteDenied {
  decision: 'deny'
  reason: RuntimeEventWriteDenyReason
  detail?: string
  draftId?: string
}

export type RuntimeEventWriteDecision = RuntimeEventWriteAccepted | RuntimeEventWriteDenied

export interface RuntimeEventAppendResult {
  events: RuntimeEvent[]
  accepted: RuntimeEvent[]
  denied: RuntimeEventWriteDenied[]
  duplicates: RuntimeEvent[]
}

const FORBIDDEN_RUNTIME_EVENT_KEYS = new Set([
  'args',
  'arguments',
  'body',
  'bytes',
  'content',
  'data',
  'html',
  'payload',
  'raw',
  'text',
])

const FORBIDDEN_RUNTIME_COMMAND_LIFECYCLE_KEYS = new Set([
  ...FORBIDDEN_RUNTIME_EVENT_KEYS,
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

export function prepareRuntimeEventWrite(
  record: RuntimeEventDraftRecord,
  options: { ingestedAt?: number | string | Date } = {},
): RuntimeEventWriteDecision {
  const draft = sanitizeRuntimeEventDraft(record.draft)
  if (!draft) {
    return denyRuntimeEventWrite('malformed_draft', undefined, 'RuntimeEventDraft failed ingestion sanitizer.')
  }
  if (draft.id !== record.draftId) {
    return denyRuntimeEventWrite('draft_id_mismatch', draft.id, 'RuntimeEventDraft id does not match ingestion record id.')
  }
  const forbiddenKeys = draft.type === 'runtime.command.lifecycle'
    ? findForbiddenRuntimeEventKeysWithSet(record.draft, FORBIDDEN_RUNTIME_COMMAND_LIFECYCLE_KEYS)
    : findForbiddenRuntimeEventKeys(record.draft)
  if (forbiddenKeys.length > 0) {
    return denyRuntimeEventWrite(
      'forbidden_payload_field',
      draft.id,
      `RuntimeEventDraft contains raw payload-shaped key(s): ${forbiddenKeys.slice(0, 8).join(', ')}`,
    )
  }
  if (!draft.toolResultRef) {
    return denyRuntimeEventWrite('missing_tool_result_ref', draft.id, 'RuntimeEvent writes require a toolResultRef.')
  }

  return {
    decision: 'allow',
    reason: 'accepted',
    event: {
      schemaVersion: RUNTIME_EVENT_SCHEMA_VERSION,
      id: draft.id,
      draftId: draft.id,
      dedupeKey: draft.id,
      type: draft.type,
      timestamp: draft.timestamp,
      ingestedAt: normalizeRuntimeEventTimestamp(options.ingestedAt),
      actorRef: draft.actorRef,
      ...(draft.sessionId ? { sessionId: draft.sessionId } : {}),
      ...(draft.turnId ? { turnId: draft.turnId } : {}),
      ...(draft.scopeId ? { scopeId: draft.scopeId } : {}),
      ...(draft.actionIntentRef ? { actionIntentRef: draft.actionIntentRef } : {}),
      ...(draft.hostToolIntentRef ? { hostToolIntentRef: draft.hostToolIntentRef } : {}),
      ...(draft.policyDecisionRef ? { policyDecisionRef: draft.policyDecisionRef } : {}),
      ...(draft.toolResultRef ? { toolResultRef: draft.toolResultRef } : {}),
      ...(draft.recoveryPolicyRef ? { recoveryPolicyRef: draft.recoveryPolicyRef } : {}),
      objectRefs: draft.objectRefs,
      evidenceRefs: draft.evidenceRefs,
      artifactRefs: draft.artifactRefs,
      storageRefs: draft.storageRefs,
      attribution: draft.attribution,
      facts: draft.facts,
      lineage: {
        draftId: draft.id,
        ingestionSource: record.ingestionSource,
        messageId: record.messageId,
        messageRole: record.messageRole,
        messageTimestamp: record.messageTimestamp,
        ...(record.traceId ? { traceId: record.traceId } : {}),
        ...(record.traceEventId ? { traceEventId: record.traceEventId } : {}),
      },
    },
  }
}

export function appendRuntimeEventRecords(
  existingEvents: readonly RuntimeEvent[],
  records: readonly RuntimeEventDraftRecord[],
  options: { ingestedAt?: number | string | Date } = {},
): RuntimeEventAppendResult {
  const eventsByKey = new Map(existingEvents.map((event) => [event.dedupeKey, event]))
  const accepted: RuntimeEvent[] = []
  const denied: RuntimeEventWriteDenied[] = []
  const duplicates: RuntimeEvent[] = []

  for (const record of records) {
    const prepared = prepareRuntimeEventWrite(record, options)
    if (prepared.decision === 'deny') {
      denied.push(prepared)
      continue
    }
    const duplicate = eventsByKey.get(prepared.event.dedupeKey)
    if (duplicate) {
      duplicates.push(duplicate)
      continue
    }
    eventsByKey.set(prepared.event.dedupeKey, prepared.event)
    accepted.push(prepared.event)
  }

  return {
    events: sortRuntimeEvents([...eventsByKey.values()]),
    accepted,
    denied,
    duplicates,
  }
}

export function sortRuntimeEvents(events: RuntimeEvent[]): RuntimeEvent[] {
  return events.sort((left, right) => {
    const rightTime = Date.parse(right.timestamp)
    const leftTime = Date.parse(left.timestamp)
    const safeRight = Number.isFinite(rightTime) ? rightTime : right.lineage.messageTimestamp
    const safeLeft = Number.isFinite(leftTime) ? leftTime : left.lineage.messageTimestamp
    if (safeRight !== safeLeft) return safeRight - safeLeft
    if (right.lineage.messageTimestamp !== left.lineage.messageTimestamp) {
      return right.lineage.messageTimestamp - left.lineage.messageTimestamp
    }
    if (left.dedupeKey < right.dedupeKey) return -1
    if (left.dedupeKey > right.dedupeKey) return 1
    return 0
  })
}

export function findForbiddenRuntimeEventKeys(value: unknown): string[] {
  return findForbiddenRuntimeEventKeysWithSet(value, FORBIDDEN_RUNTIME_EVENT_KEYS)
}

function findForbiddenRuntimeEventKeysWithSet(value: unknown, forbiddenKeys: ReadonlySet<string>): string[] {
  const found = new Set<string>()
  visitRuntimeEventValue(value, [], found, forbiddenKeys)
  return [...found].sort()
}

function visitRuntimeEventValue(
  value: unknown,
  path: string[],
  found: Set<string>,
  forbiddenKeys: ReadonlySet<string>,
) {
  if (!value || typeof value !== 'object') return
  if (Array.isArray(value)) {
    value.forEach((item, index) => visitRuntimeEventValue(item, [...path, String(index)], found, forbiddenKeys))
    return
  }
  for (const [key, child] of Object.entries(value)) {
    const nextPath = [...path, key]
    if (forbiddenKeys.has(key) || forbiddenKeys.has(key.toLowerCase())) {
      found.add(nextPath.join('.'))
    }
    visitRuntimeEventValue(child, nextPath, found, forbiddenKeys)
  }
}

function denyRuntimeEventWrite(
  reason: RuntimeEventWriteDenyReason,
  draftId?: string,
  detail?: string,
): RuntimeEventWriteDenied {
  return {
    decision: 'deny',
    reason,
    ...(detail ? { detail } : {}),
    ...(draftId ? { draftId } : {}),
  }
}

function normalizeRuntimeEventTimestamp(value?: number | string | Date): string {
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString()
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString()
  }
  return new Date().toISOString()
}
