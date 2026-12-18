// SPDX-License-Identifier: MPL-2.0
import type { RuntimeEventCarrierMessage } from '../runtimeEventCarrier'
import {
  RUNTIME_TRACE_SCHEMA_VERSION,
  type RuntimeTraceEvent,
  type RuntimeTraceSnapshot,
} from '../runtimeTrace'
import {
  RUNTIME_EVENT_DRAFT_SCHEMA_VERSION,
  isRuntimeEventDraft,
  type RuntimeEventDraft,
  type RuntimeEventDraftAttribution,
  type RuntimeEventDraftFacts,
  type RuntimeEventDraftSource,
  type RuntimeEventDraftType,
  type RuntimeEventRef,
  type RuntimeEventRefKind,
} from '../runtimeEventEnvelope'
import { parseRuntimeCommandExecutionEventFacts } from '../../commands/runtimeCommandExecutionEventFacts'
import { parseRuntimeCommandLifecycleFacts } from './runtimeCommandLifecycleProjection'
import { projectHbsCommandApprovalEvidence } from '../../permissions/commandApprovalEvidence'

export type RuntimeEventDraftIngestionSource =
  | 'message-meta'
  | 'runtime-capability-execution'
  | 'runtime-trace-event'
  | 'runtime-command-outbox'
  | 'runtime-durable-execution-outbox'

export interface RuntimeEventDraftRecord {
  draft: RuntimeEventDraft
  draftId: string
  messageId: string
  messageRole: RuntimeEventCarrierMessage['role']
  messageTimestamp: number
  ingestionSource: RuntimeEventDraftIngestionSource
  traceId?: string
  traceEventId?: string
}

export interface RuntimeEventDraftCarrierParityIssue {
  draftId: string
  reason: 'draft_payload_mismatch'
  sources: RuntimeEventDraftIngestionSource[]
}

interface RuntimeEventDraftCarrierCandidate {
  draft: RuntimeEventDraft
  source: RuntimeEventDraftIngestionSource
}

const runtimeEventDraftRecordCache = new WeakMap<RuntimeEventCarrierMessage[], RuntimeEventDraftRecord[]>()

const INGESTION_SOURCE_RANK: Record<RuntimeEventDraftIngestionSource, number> = {
  'message-meta': 1,
  'runtime-capability-execution': 2,
  'runtime-trace-event': 3,
  'runtime-command-outbox': 4,
  'runtime-durable-execution-outbox': 5,
}

const RUNTIME_EVENT_DRAFT_TYPES: readonly RuntimeEventDraftType[] = [
  'runtime.capability.execution',
  'runtime.command.lifecycle',
  // Legacy persisted-event compatibility only.
  'hbs.text_tool.execution',
  'browser.workbench.action',
  'code.context.build',
  'architecture.drift.detect',
  'architecture.drift.report',
]

const RUNTIME_EVENT_DRAFT_SOURCES: readonly RuntimeEventDraftSource[] = [
  'runtime-capability',
  'runtime-command',
  // Legacy persisted-event compatibility only.
  'hbs-text-tool',
  'browser-workbench',
  'code-intelligence',
  'product-self-knowledge',
  'architecture-drift',
  'synthetic',
  'unknown',
]

const RUNTIME_EVENT_REF_KINDS: readonly RuntimeEventRefKind[] = [
  'actor',
  'session',
  'turn',
  'scope',
  'action-intent',
  'host-tool-intent',
  'policy-decision',
  'tool-result',
  'recovery-policy',
  'capability',
  'object',
  'evidence',
  'artifact',
  'storage',
]

export function readRuntimeEventDraftRecordsFromMessage(message: RuntimeEventCarrierMessage): RuntimeEventDraftRecord[] {
  const recordsById = new Map<string, RuntimeEventDraftRecord>()
  if (message.role === 'system') {
    const traceSnapshot = readRuntimeTraceSnapshot(message.meta?.runtimeTraceSnapshot)
    if (traceSnapshot) {
      for (let index = traceSnapshot.events.length - 1; index >= 0; index -= 1) {
        const event = traceSnapshot.events[index]
        const draft = readRuntimeEventDraftFromTraceEvent(event)
        if (!draft) continue
        appendRuntimeEventDraftRecord(recordsById, {
          draft,
          draftId: draft.id,
          messageId: message.id,
          messageRole: message.role,
          messageTimestamp: message.timestamp,
          ingestionSource: 'runtime-trace-event',
          traceId: traceSnapshot.traceId,
          traceEventId: event.id,
        })
      }
    }

    const runtimeCapabilityRecord = readRuntimeCapabilityExecutionDraftRecordFromMessage(message)
    if (runtimeCapabilityRecord) {
      appendRuntimeEventDraftRecord(recordsById, runtimeCapabilityRecord)
    }
  }

  const metaDrafts = Array.isArray(message.meta?.runtimeEventDrafts)
    ? message.meta.runtimeEventDrafts
    : []
  for (const value of metaDrafts) {
    const draft = sanitizeRuntimeEventDraft(value)
    if (!draft) continue
    if (!canIngestMessageMetaDraft(message, draft)) continue
    appendRuntimeEventDraftRecord(recordsById, {
      draft,
      draftId: draft.id,
      messageId: message.id,
      messageRole: message.role,
      messageTimestamp: message.timestamp,
      ingestionSource: 'message-meta',
    })
  }

  return sortRuntimeEventDraftRecords([...recordsById.values()])
}

export function readRuntimeCapabilityExecutionDraftRecordFromMessage(
  message: RuntimeEventCarrierMessage,
): RuntimeEventDraftRecord | null {
  if (message.role !== 'system') {
    return null
  }
  const runtimeCapabilityExecution = readRecord(message.meta?.runtimeCapabilityExecution)
  const runtimeCapabilityDraft = sanitizeRuntimeEventDraft(runtimeCapabilityExecution?.runtimeEventDraft)
  if (!runtimeCapabilityDraft) {
    return null
  }
  return {
    draft: runtimeCapabilityDraft,
    draftId: runtimeCapabilityDraft.id,
    messageId: message.id,
    messageRole: message.role,
    messageTimestamp: message.timestamp,
    ingestionSource: 'runtime-capability-execution',
  }
}

function canIngestMessageMetaDraft(message: RuntimeEventCarrierMessage, draft: RuntimeEventDraft): boolean {
  if (message.role === 'system') {
    return true
  }

  // Historical HBS text-tool ledger rows were stored on assistant messages.
  // New runtime capability facts must come from system typed diagnostics.
  return message.role === 'assistant' && draft.type === 'hbs.text_tool.execution'
}

export function extractRuntimeEventDraftRecords(messages: RuntimeEventCarrierMessage[]): RuntimeEventDraftRecord[] {
  const cached = runtimeEventDraftRecordCache.get(messages)
  if (cached) {
    return cached
  }

  const recordsById = new Map<string, RuntimeEventDraftRecord>()
  for (const message of messages) {
    for (const record of readRuntimeEventDraftRecordsFromMessage(message)) {
      appendRuntimeEventDraftRecord(recordsById, record)
    }
  }

  const records = sortRuntimeEventDraftRecords([...recordsById.values()])
  runtimeEventDraftRecordCache.set(messages, records)
  return records
}

export function extractRuntimeEventDrafts(messages: RuntimeEventCarrierMessage[]): RuntimeEventDraft[] {
  return extractRuntimeEventDraftRecords(messages).map((record) => record.draft)
}

export function inspectRuntimeEventDraftCarrierParity(
  message: RuntimeEventCarrierMessage,
): RuntimeEventDraftCarrierParityIssue[] {
  const candidatesById = new Map<string, RuntimeEventDraftCarrierCandidate[]>()
  for (const candidate of collectRuntimeEventDraftCarrierCandidates(message)) {
    candidatesById.set(candidate.draft.id, [
      ...(candidatesById.get(candidate.draft.id) ?? []),
      candidate,
    ])
  }

  const issues: RuntimeEventDraftCarrierParityIssue[] = []
  for (const [draftId, candidates] of candidatesById) {
    if (candidates.length < 2) continue
    const fingerprints = new Set(candidates.map((candidate) => stableJson(candidate.draft)))
    if (fingerprints.size <= 1) continue
    issues.push({
      draftId,
      reason: 'draft_payload_mismatch',
      sources: [...new Set(candidates.map((candidate) => candidate.source))],
    })
  }
  return issues.sort((left, right) => left.draftId.localeCompare(right.draftId))
}

function collectRuntimeEventDraftCarrierCandidates(message: RuntimeEventCarrierMessage): RuntimeEventDraftCarrierCandidate[] {
  const candidates: RuntimeEventDraftCarrierCandidate[] = []
  if (message.role === 'system') {
    const traceSnapshot = readRuntimeTraceSnapshot(message.meta?.runtimeTraceSnapshot)
    if (traceSnapshot) {
      for (const event of traceSnapshot.events) {
        const draft = readRuntimeEventDraftFromTraceEvent(event)
        if (draft) {
          candidates.push({ draft, source: 'runtime-trace-event' })
        }
      }
    }

    const runtimeCapabilityExecution = readRecord(message.meta?.runtimeCapabilityExecution)
    const runtimeCapabilityDraft = sanitizeRuntimeEventDraft(runtimeCapabilityExecution?.runtimeEventDraft)
    if (runtimeCapabilityDraft) {
      candidates.push({ draft: runtimeCapabilityDraft, source: 'runtime-capability-execution' })
    }
  }

  const metaDrafts = Array.isArray(message.meta?.runtimeEventDrafts)
    ? message.meta.runtimeEventDrafts
    : []
  for (const value of metaDrafts) {
    const draft = sanitizeRuntimeEventDraft(value)
    if (!draft || !canIngestMessageMetaDraft(message, draft)) continue
    candidates.push({ draft, source: 'message-meta' })
  }
  return candidates.sort((left, right) => INGESTION_SOURCE_RANK[left.source] - INGESTION_SOURCE_RANK[right.source])
}

function appendRuntimeEventDraftRecord(
  recordsById: Map<string, RuntimeEventDraftRecord>,
  record: RuntimeEventDraftRecord,
) {
  const current = recordsById.get(record.draftId)
  if (!current) {
    recordsById.set(record.draftId, record)
    return
  }

  if (INGESTION_SOURCE_RANK[record.ingestionSource] > INGESTION_SOURCE_RANK[current.ingestionSource]) {
    recordsById.set(record.draftId, record)
  }
}

function sortRuntimeEventDraftRecords(records: RuntimeEventDraftRecord[]): RuntimeEventDraftRecord[] {
  return records.sort((left, right) => {
    const rightTime = readSortableTimestamp(right)
    const leftTime = readSortableTimestamp(left)
    if (rightTime !== leftTime) return rightTime - leftTime
    if (right.messageTimestamp !== left.messageTimestamp) return right.messageTimestamp - left.messageTimestamp
    if (left.draftId < right.draftId) return -1
    if (left.draftId > right.draftId) return 1
    return 0
  })
}

function readSortableTimestamp(record: RuntimeEventDraftRecord): number {
  const parsed = Date.parse(record.draft.timestamp)
  return Number.isFinite(parsed) ? parsed : record.messageTimestamp
}

function stableJson(value: unknown): string {
  return JSON.stringify(sortJsonValue(value))
}

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortJsonValue)
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, sortJsonValue(entry)]),
    )
  }
  return value
}

function readRuntimeEventDraftFromTraceEvent(event: RuntimeTraceEvent): RuntimeEventDraft | undefined {
  const data = readRecord(event.data)
  return sanitizeRuntimeEventDraft(data?.runtimeEventDraft)
}

export function sanitizeRuntimeEventDraft(value: unknown): RuntimeEventDraft | undefined {
  if (!isRuntimeEventDraft(value)) return undefined
  const type = readRuntimeEventDraftType(value.type)
  if (!type) return undefined
  const attribution = sanitizeRuntimeEventAttribution(value.attribution)
  const factsRecord = readRecord(value.facts)
  const facts = sanitizeRuntimeEventFacts(value.facts)
  const toolResultRef = readString(value.toolResultRef)
  if (type === 'runtime.command.lifecycle') {
    const factKeys = factsRecord ? Object.keys(factsRecord) : []
    if (
      attribution.source !== 'runtime-command'
      || !toolResultRef
      || !facts.commandLifecycle
      || factKeys.some((key) => key !== 'status' && key !== 'commandLifecycle')
    ) {
      return undefined
    }
  } else if (factsRecord && 'commandLifecycle' in factsRecord) {
    return undefined
  }
  return {
    schemaVersion: RUNTIME_EVENT_DRAFT_SCHEMA_VERSION,
    id: value.id,
    type,
    timestamp: normalizeTimestamp(value.timestamp),
    actorRef: readString(value.actorRef) ?? 'runtime-actor:unknown',
    ...(readString(value.sessionId) ? { sessionId: readString(value.sessionId) } : {}),
    ...(readString(value.turnId) ? { turnId: readString(value.turnId) } : {}),
    ...(readString(value.scopeId) ? { scopeId: readString(value.scopeId) } : {}),
    ...(readString(value.actionIntentRef) ? { actionIntentRef: readString(value.actionIntentRef) } : {}),
    ...(readString(value.hostToolIntentRef) ? { hostToolIntentRef: readString(value.hostToolIntentRef) } : {}),
    ...(readString(value.policyDecisionRef) ? { policyDecisionRef: readString(value.policyDecisionRef) } : {}),
    ...(toolResultRef ? { toolResultRef } : {}),
    ...(readString(value.recoveryPolicyRef) ? { recoveryPolicyRef: readString(value.recoveryPolicyRef) } : {}),
    objectRefs: sanitizeRuntimeEventRefs(value.objectRefs),
    evidenceRefs: sanitizeRuntimeEventRefs(value.evidenceRefs),
    artifactRefs: sanitizeRuntimeEventRefs(value.artifactRefs),
    storageRefs: sanitizeRuntimeEventRefs(value.storageRefs),
    attribution,
    facts,
  }
}

function sanitizeRuntimeEventRefs(value: unknown): RuntimeEventRef[] {
  if (!Array.isArray(value)) return []
  return value
    .map((item) => {
      const record = readRecord(item)
      const kind = readRuntimeEventRefKind(record?.kind)
      const id = readString(record?.id)
      if (!kind || !id) return null
      const quality = readRuntimeEventRefQuality(record?.quality)
      return {
        kind,
        id,
        ...(readString(record?.label) ? { label: readString(record?.label) } : {}),
        ...(readString(record?.source) ? { source: readString(record?.source) } : {}),
        ...(quality ? { quality } : {}),
      }
    })
    .filter((item): item is RuntimeEventRef => item !== null)
}

function sanitizeRuntimeEventAttribution(value: unknown): RuntimeEventDraftAttribution {
  const attribution = readRecord(value)
  const sourceRef = readRecord(attribution?.sourceRef)
  return {
    source: readRuntimeEventDraftSource(attribution?.source) ?? 'unknown',
    ...(readString(attribution?.capabilityId) ? { capabilityId: readString(attribution?.capabilityId) } : {}),
    ...(readString(attribution?.capabilityName) ? { capabilityName: readString(attribution?.capabilityName) } : {}),
    ...(readString(attribution?.capabilityKind) ? { capabilityKind: readString(attribution?.capabilityKind) } : {}),
    ...(sourceRef ? {
      sourceRef: {
        ...(readString(sourceRef.kind) ? { kind: readString(sourceRef.kind) } : {}),
        ...(readString(sourceRef.id) ? { id: readString(sourceRef.id) } : {}),
        ...(readString(sourceRef.name) ? { name: readString(sourceRef.name) } : {}),
        ...(readString(sourceRef.source) ? { source: readString(sourceRef.source) } : {}),
        ...(readString(sourceRef.scope) ? { scope: readString(sourceRef.scope) } : {}),
      },
    } : {}),
  }
}

function sanitizeRuntimeEventFacts(value: unknown): RuntimeEventDraftFacts {
  const facts = readRecord(value)
  const commandExecution = parseRuntimeCommandExecutionEventFacts(facts?.commandExecution)
  const commandLifecycle = parseRuntimeCommandLifecycleFacts(facts?.commandLifecycle)
  const approvalEvidence = projectHbsCommandApprovalEvidence(facts?.approvalEvidence)
  return {
    ...(readString(facts?.status) ? { status: readString(facts?.status) } : {}),
    ...(readString(facts?.sourceStatus) ? { sourceStatus: readString(facts?.sourceStatus) } : {}),
    ...(typeof facts?.executed === 'boolean' ? { executed: facts.executed } : {}),
    ...(typeof facts?.retryable === 'boolean' ? { retryable: facts.retryable } : {}),
    ...(typeof facts?.userActionRequired === 'boolean' ? { userActionRequired: facts.userActionRequired } : {}),
    ...(readString(facts?.risk) ? { risk: readString(facts?.risk) } : {}),
    ...(readString(facts?.idempotencyKey) ? { idempotencyKey: readString(facts?.idempotencyKey) } : {}),
    ...(readString(facts?.reasonCode) ? { reasonCode: readString(facts?.reasonCode) } : {}),
    ...(readRuntimeConfidence(facts?.confidence) ? { confidence: readRuntimeConfidence(facts?.confidence) } : {}),
    ...(commandExecution ? { commandExecution } : {}),
    ...(commandLifecycle ? { commandLifecycle } : {}),
    ...(approvalEvidence ? { approvalEvidence } : {}),
  }
}

function normalizeTimestamp(value: unknown): string {
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString()
  }
  return new Date(0).toISOString()
}

function readRuntimeTraceSnapshot(value: unknown): RuntimeTraceSnapshot | null {
  if (!readRecord(value)) return null
  const candidate = value as Partial<RuntimeTraceSnapshot>
  if (candidate.schemaVersion !== RUNTIME_TRACE_SCHEMA_VERSION || typeof candidate.traceId !== 'string') {
    return null
  }
  if (!Array.isArray(candidate.events)) {
    return null
  }
  return candidate as RuntimeTraceSnapshot
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function readRuntimeEventDraftType(value: unknown): RuntimeEventDraftType | undefined {
  return typeof value === 'string' && (RUNTIME_EVENT_DRAFT_TYPES as readonly string[]).includes(value)
    ? value as RuntimeEventDraftType
    : undefined
}

function readRuntimeEventDraftSource(value: unknown): RuntimeEventDraftSource | undefined {
  return typeof value === 'string' && (RUNTIME_EVENT_DRAFT_SOURCES as readonly string[]).includes(value)
    ? value as RuntimeEventDraftSource
    : undefined
}

function readRuntimeEventRefKind(value: unknown): RuntimeEventRefKind | undefined {
  return typeof value === 'string' && (RUNTIME_EVENT_REF_KINDS as readonly string[]).includes(value)
    ? value as RuntimeEventRefKind
    : undefined
}

function readRuntimeEventRefQuality(value: unknown): RuntimeEventRef['quality'] | undefined {
  return value === 'strong' || value === 'weak' || value === 'locator' || value === 'none'
    ? value
    : undefined
}

function readRuntimeConfidence(value: unknown): RuntimeEventDraftFacts['confidence'] | undefined {
  return value === 'high' || value === 'medium' || value === 'low'
    ? value
    : undefined
}
