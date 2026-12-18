// SPDX-License-Identifier: MPL-2.0
import type { RuntimeEvent } from '../events/runtimeEventLedger'
import type { RuntimeEventRef } from '../runtimeEventEnvelope'
import { parseRuntimeUrl } from '../runtimeUrl'

export const STORAGE_LINEAGE_SCHEMA_VERSION = '2026-06-01.storage-lineage.v0' as const

export type StorageLineageSourceHost = 'runtime-event-ledger'

export type StorageLineageKind =
  | 'artifact'
  | 'storage'
  | 'screenshot'
  | 'evidence'
  | 'unknown'

export type StorageLineageRetentionClass =
  | 'ephemeral'
  | 'task_artifact'
  | 'evidence'
  | 'user_asset'

export type StorageLineageSkippedReason =
  | 'unsafe_locator'
  | 'malformed_record'

export interface StorageLineageAttribution {
  sourceHost: StorageLineageSourceHost
  sourceEventId?: string
  sourceDraftId?: string
  sourceMessageId?: string
  sourceIngestion?: string
}

export interface StorageLineageRecord {
  schemaVersion: typeof STORAGE_LINEAGE_SCHEMA_VERSION
  id: string
  sourceHost: StorageLineageSourceHost
  kind: StorageLineageKind
  retentionClass: StorageLineageRetentionClass
  createdAt: string
  refId: string
  refKind?: RuntimeEventRef['kind']
  label?: string
  source?: string
  quality?: RuntimeEventRef['quality']
  relativePath?: string
  sizeBytes?: number
  sessionId?: string
  taskId?: string
  planRef?: string
  planStepRef?: string
  workflowRunId?: string
  attribution: StorageLineageAttribution
}

export interface StorageLineageSkippedRecord {
  id: string
  reason: StorageLineageSkippedReason
  sourceHost: StorageLineageSourceHost
}

export interface StorageLineageBuildResult {
  records: StorageLineageRecord[]
  skipped: StorageLineageSkippedRecord[]
}

interface RuntimeEventRefLineageInput {
  event: RuntimeEvent
  ref: RuntimeEventRef
  refList: 'artifact' | 'storage'
  index: number
}

const FORBIDDEN_STORAGE_LINEAGE_KEYS = new Set([
  'args',
  'arguments',
  'body',
  'bytes',
  'content',
  'data',
  'html',
  'payload',
  'raw',
  'secret',
  'text',
  'token',
])

const SAFE_RELATIVE_PATH_RE = /^[^:<>|?*\x00-\x1f]+$/

export function buildStorageLineageFromRuntimeEvents(
  events: readonly RuntimeEvent[],
): StorageLineageBuildResult {
  const records: StorageLineageRecord[] = []
  const skipped: StorageLineageSkippedRecord[] = []

  for (const event of events) {
    const refs: Array<{ ref: RuntimeEventRef; refList: 'artifact' | 'storage'; index: number }> = [
      ...event.artifactRefs.map((ref, index) => ({ ref, refList: 'artifact' as const, index })),
      ...event.storageRefs.map((ref, index) => ({ ref, refList: 'storage' as const, index })),
    ]
    for (const input of refs) {
      const result = createRuntimeEventStorageLineageRecord({
        event,
        ...input,
      })
      if ('record' in result) {
        records.push(result.record)
      } else {
        skipped.push(result.skipped)
      }
    }
  }

  return {
    records: sortStorageLineageRecords(dedupeStorageLineageRecords(records)),
    skipped,
  }
}

export function sanitizeStorageLineageRecord(value: unknown): StorageLineageRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Partial<StorageLineageRecord>
  if (record.schemaVersion !== STORAGE_LINEAGE_SCHEMA_VERSION) return null
  if (record.sourceHost !== 'runtime-event-ledger') return null
  if (!isStorageLineageKind(record.kind)) return null
  if (!isStorageLineageRetentionClass(record.retentionClass)) return null
  const id = optionalString(record.id)
  const refId = optionalString(record.refId)
  const createdAt = toIsoTimestamp(record.createdAt)
  if (!id || !refId || !createdAt) return null
  if (findForbiddenStorageLineageKeys(record).length > 0) return null
  const relativePath = sanitizeRelativePath(record.relativePath)
  if (record.relativePath && !relativePath) return null
  return withoutUndefined({
    schemaVersion: STORAGE_LINEAGE_SCHEMA_VERSION,
    id,
    sourceHost: record.sourceHost,
    kind: record.kind,
    retentionClass: record.retentionClass,
    createdAt,
    refId,
    refKind: optionalString(record.refKind) as StorageLineageRecord['refKind'],
    label: sanitizeDisplayText(record.label),
    source: sanitizeDisplayText(record.source),
    quality: isRuntimeEventRefQuality(record.quality) ? record.quality : undefined,
    relativePath,
    sizeBytes: normalizeByteLength(record.sizeBytes),
    sessionId: optionalString(record.sessionId) ?? undefined,
    taskId: optionalString(record.taskId) ?? undefined,
    planRef: optionalString(record.planRef) ?? undefined,
    planStepRef: optionalString(record.planStepRef) ?? undefined,
    workflowRunId: optionalString(record.workflowRunId) ?? undefined,
    attribution: sanitizeStorageLineageAttribution(record.attribution, record.sourceHost),
  })
}

export function findForbiddenStorageLineageKeys(value: unknown): string[] {
  const found = new Set<string>()
  visitStorageLineageValue(value, [], found)
  return [...found].sort()
}

export function sortStorageLineageRecords(records: StorageLineageRecord[]): StorageLineageRecord[] {
  return records.sort((left, right) => {
    const rightTime = Date.parse(right.createdAt)
    const leftTime = Date.parse(left.createdAt)
    const safeRight = Number.isFinite(rightTime) ? rightTime : 0
    const safeLeft = Number.isFinite(leftTime) ? leftTime : 0
    if (safeRight !== safeLeft) return safeRight - safeLeft
    if (left.id < right.id) return -1
    if (left.id > right.id) return 1
    return 0
  })
}

function createRuntimeEventStorageLineageRecord(
  input: RuntimeEventRefLineageInput,
): { record: StorageLineageRecord } | { skipped: StorageLineageSkippedRecord } {
  const locator = sanitizeLineageLocator(input.ref.id)
  if (!locator) {
    return {
      skipped: {
        id: `storage-lineage:runtime-event:${stableHash64(`${input.event.id}:${input.refList}:${input.index}`)}`,
        reason: 'unsafe_locator',
        sourceHost: 'runtime-event-ledger',
      },
    }
  }
  const relativePath = sanitizeRelativePath(input.ref.id)
  const kind = inferRuntimeEventLineageKind(input.ref, input.refList)
  const record = sanitizeStorageLineageRecord({
    schemaVersion: STORAGE_LINEAGE_SCHEMA_VERSION,
    id: `storage-lineage:runtime-event:${stableHash64(`${input.event.id}:${input.refList}:${input.index}:${input.ref.id}`)}`,
    sourceHost: 'runtime-event-ledger',
    kind,
    retentionClass: inferRuntimeEventRetentionClass(input.refList, kind),
    createdAt: input.event.timestamp,
    refId: locator,
    refKind: input.ref.kind,
    label: input.ref.label,
    source: input.ref.source,
    quality: input.ref.quality,
    relativePath,
    sessionId: input.event.sessionId,
    taskId: input.event.scopeId,
    attribution: {
      sourceHost: 'runtime-event-ledger',
      sourceEventId: input.event.id,
      sourceDraftId: input.event.draftId,
      sourceMessageId: input.event.lineage.messageId,
      sourceIngestion: input.event.lineage.ingestionSource,
    },
  })
  if (!record) {
    return {
      skipped: {
        id: `storage-lineage:runtime-event:${stableHash64(`${input.event.id}:${input.refList}:${input.index}`)}`,
        reason: 'malformed_record',
        sourceHost: 'runtime-event-ledger',
      },
    }
  }
  return { record }
}

function inferRuntimeEventLineageKind(
  ref: RuntimeEventRef,
  refList: 'artifact' | 'storage',
): StorageLineageKind {
  const combined = `${ref.id} ${ref.label ?? ''} ${ref.source ?? ''}`.toLowerCase()
  if (combined.includes('screenshot')) return 'screenshot'
  if (combined.includes('evidence')) return 'evidence'
  return refList
}

function inferRuntimeEventRetentionClass(
  refList: 'artifact' | 'storage',
  kind: StorageLineageKind,
): StorageLineageRetentionClass {
  if (kind === 'screenshot' || kind === 'evidence') return 'evidence'
  if (refList === 'artifact') return 'task_artifact'
  return 'ephemeral'
}

function sanitizeLineageLocator(value: unknown): string | null {
  const raw = optionalString(value)
  if (!raw) return null
  if (isAbsoluteOrUnsafePath(raw)) return null
  if (/https?:\/\//i.test(raw)) {
    return sanitizeUrlLocator(raw)
  }
  return raw.replace(/\\/g, '/').replace(/\s+/g, ' ').slice(0, 240)
}

function sanitizeRelativePath(value: unknown): string | undefined {
  const raw = optionalString(value)
  if (!raw) return undefined
  if (isAbsoluteOrUnsafePath(raw)) return undefined
  if (/https?:\/\//i.test(raw)) return undefined
  const normalized = raw.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '')
  if (!normalized || normalized.includes('../') || normalized === '..' || !SAFE_RELATIVE_PATH_RE.test(normalized)) {
    return undefined
  }
  return normalized.slice(0, 240)
}

function sanitizeUrlLocator(value: string): string | null {
  const url = parseRuntimeUrl(value)
  return url ? `${url.protocol}//${url.host}${url.pathname}`.slice(0, 240) : null
}

function isAbsoluteOrUnsafePath(value: string): boolean {
  const normalized = value.replace(/\\/g, '/').replace(/\/+/g, '/').trim()
  return normalized === '..'
    || normalized.startsWith('../')
    || normalized.endsWith('/..')
    || normalized.includes('/../')
    || /^[a-z]:[\\/]/i.test(value)
    || /^\\\\/.test(value)
    || value.startsWith('/')
    || value.includes('\0')
    || value.includes('..\\')
}

function sanitizeDisplayText(value: unknown): string | undefined {
  const raw = optionalString(value)
  if (!raw) return undefined
  if (/[?&](token|key|secret|password|otp)=/i.test(raw)) return undefined
  if (/bearer\s+[a-z0-9._-]+/i.test(raw)) return undefined
  return raw.replace(/[\x00-\x1f]+/g, ' ').trim().slice(0, 160) || undefined
}

function sanitizeStorageLineageAttribution(
  value: unknown,
  fallbackSourceHost: StorageLineageSourceHost,
): StorageLineageAttribution {
  const attribution = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Partial<StorageLineageAttribution>
    : {}
  return withoutUndefined({
    sourceHost: attribution.sourceHost === 'runtime-event-ledger' ? attribution.sourceHost : fallbackSourceHost,
    sourceEventId: optionalString(attribution.sourceEventId) ?? undefined,
    sourceDraftId: optionalString(attribution.sourceDraftId) ?? undefined,
    sourceMessageId: optionalString(attribution.sourceMessageId) ?? undefined,
    sourceIngestion: optionalString(attribution.sourceIngestion) ?? undefined,
  })
}

function isStorageLineageKind(value: unknown): value is StorageLineageKind {
  return value === 'artifact'
    || value === 'storage'
    || value === 'screenshot'
    || value === 'evidence'
    || value === 'unknown'
}

function isStorageLineageRetentionClass(value: unknown): value is StorageLineageRetentionClass {
  return value === 'ephemeral'
    || value === 'task_artifact'
    || value === 'evidence'
    || value === 'user_asset'
}

function isRuntimeEventRefQuality(value: unknown): value is RuntimeEventRef['quality'] {
  return value === 'strong' || value === 'weak' || value === 'locator' || value === 'none'
}

function normalizeByteLength(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : undefined
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function toIsoTimestamp(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString()
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString()
  }
  return null
}

function dedupeStorageLineageRecords(records: readonly StorageLineageRecord[]): StorageLineageRecord[] {
  const byId = new Map<string, StorageLineageRecord>()
  for (const record of records) {
    byId.set(record.id, record)
  }
  return [...byId.values()]
}

function visitStorageLineageValue(value: unknown, path: string[], found: Set<string>) {
  if (!value || typeof value !== 'object') return
  if (Array.isArray(value)) {
    value.forEach((item, index) => visitStorageLineageValue(item, [...path, String(index)], found))
    return
  }
  for (const [key, child] of Object.entries(value)) {
    const nextPath = [...path, key]
    if (FORBIDDEN_STORAGE_LINEAGE_KEYS.has(key.toLowerCase())) {
      found.add(nextPath.join('.'))
    }
    visitStorageLineageValue(child, nextPath, found)
  }
}

function stableHash(value: string, seed: number) {
  let hash = seed
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(36)
}

function stableHash64(value: string) {
  return `${stableHash(value, 0x811c9dc5)}${stableHash(value, 0x9e3779b9)}`
}

function withoutUndefined<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(
    Object.entries(value).filter(([, item]) => item !== undefined),
  ) as T
}
