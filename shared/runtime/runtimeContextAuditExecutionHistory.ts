// SPDX-License-Identifier: MPL-2.0
import {
  getRuntimeContextAuditExecutionHistoryKey,
  normalizeRuntimeContextAuditExecutionHistoryScope,
  normalizeRuntimeContextAuditExecutionRecordRuntimeEventRefs,
  parseRuntimeContextAuditExecutionRuntimeEventRefs,
  type RuntimeContextAuditExecutionRecord,
  type RuntimeContextAuditExecutionStatus,
  type RuntimeContextAuditExecutionHistoryRuntimeEventRef,
  type RuntimeContextAuditExecutionHistoryScope,
  type RuntimeContextAuditExecutionHistoryScopeKind,
} from './runtimeContextAudit'
import {
  canRuntimeContextAuditExecutionHistoryProducerCarryRuntimeEventRefs,
  parseRuntimeContextAuditExecutionHistoryProducerIdForScope,
  type RuntimeContextAuditExecutionHistoryProducerId,
} from './runtimeContextAuditProducers'

export const RUNTIME_CONTEXT_AUDIT_EXECUTION_HISTORY_VERSION = 1
export const RUNTIME_CONTEXT_AUDIT_EXECUTION_HISTORY_LIMIT = 20
export const RUNTIME_CONTEXT_AUDIT_EXECUTION_HISTORY_MAX_LIMIT = 200

export function normalizeRuntimeContextAuditExecutionHistoryLimit(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return RUNTIME_CONTEXT_AUDIT_EXECUTION_HISTORY_LIMIT
  }
  return Math.max(1, Math.min(RUNTIME_CONTEXT_AUDIT_EXECUTION_HISTORY_MAX_LIMIT, Math.trunc(value)))
}

export function normalizeRuntimeContextAuditExecutionHistoryTimestamp(
  value: Date | number | string | undefined,
  fallback: Date | number | string = new Date(),
): string {
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'number' || typeof value === 'string') {
    const parsed = new Date(value)
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString()
  }
  if (fallback instanceof Date) return fallback.toISOString()
  const parsedFallback = new Date(fallback)
  return Number.isNaN(parsedFallback.getTime())
    ? new Date().toISOString()
    : parsedFallback.toISOString()
}

export interface RuntimeContextAuditExecutionHistoryEntry {
  id: string
  version: typeof RUNTIME_CONTEXT_AUDIT_EXECUTION_HISTORY_VERSION
  key: string
  scope: RuntimeContextAuditExecutionHistoryScope
  createdAt: string
  producerId?: RuntimeContextAuditExecutionHistoryProducerId
  runtimeEventRefs?: RuntimeContextAuditExecutionHistoryRuntimeEventRef[]
  record: RuntimeContextAuditExecutionRecord
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function readString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function resolveAppendRuntimeEventRefs(
  record: RuntimeContextAuditExecutionRecord,
  explicitRefs: RuntimeContextAuditExecutionHistoryRuntimeEventRef[] | undefined,
  producerId: RuntimeContextAuditExecutionHistoryProducerId | undefined,
): RuntimeContextAuditExecutionHistoryRuntimeEventRef[] {
  if (!producerId) {
    return []
  }
  if (!canRuntimeContextAuditExecutionHistoryProducerCarryRuntimeEventRefs(producerId)) {
    return []
  }
  return parseRuntimeContextAuditExecutionRuntimeEventRefs(
    explicitRefs !== undefined ? explicitRefs : record.runtimeEventRefs,
  )
}

export function resolveRuntimeContextAuditExecutionHistoryRuntimeEventRefs(input: {
  record: RuntimeContextAuditExecutionRecord
  explicitRefs?: RuntimeContextAuditExecutionHistoryRuntimeEventRef[]
  producerId?: unknown
  scopeKind: RuntimeContextAuditExecutionHistoryScopeKind
}): RuntimeContextAuditExecutionHistoryRuntimeEventRef[] {
  const producerId = parseRuntimeContextAuditExecutionHistoryProducerIdForScope(
    input.producerId,
    input.scopeKind,
  )
  return resolveAppendRuntimeEventRefs(
    input.record,
    input.explicitRefs,
    producerId,
  )
}

function readStatus(value: unknown): RuntimeContextAuditExecutionStatus | null {
  return value === 'planned'
    || value === 'applied'
    || value === 'skipped'
    || value === 'blocked'
    || value === 'failed'
    || value === 'observed'
    ? value
    : null
}

export function parseRuntimeContextAuditExecutionRecord(raw: unknown): RuntimeContextAuditExecutionRecord | null {
  if (!isRecord(raw)) return null
  const id = readString(raw.id)
  const auditViewId = readString(raw.auditViewId)
  if (!id || !auditViewId || !Array.isArray(raw.entries) || !isRecord(raw.summary)) {
    return null
  }
  const runtimeEventRefs = parseRuntimeContextAuditExecutionRuntimeEventRefs(raw.runtimeEventRefs)
  const entries = raw.entries.flatMap((entry): RuntimeContextAuditExecutionRecord['entries'] => {
    if (!isRecord(entry)) return []
    const entryId = readString(entry.id)
    const actionId = readString(entry.actionId)
    const auditItemId = readString(entry.auditItemId)
    const lane = readString(entry.lane) as RuntimeContextAuditExecutionRecord['entries'][number]['lane']
    const status = readStatus(entry.status)
    if (!entryId || !actionId || !auditItemId || !lane || !status) {
      return []
    }
    return [{
      id: entryId,
      actionId,
      auditItemId,
      lane,
      status,
      ...(readString(entry.annotationId) ? { annotationId: readString(entry.annotationId) } : {}),
      ...(readString(entry.ownerKey) ? { ownerKey: readString(entry.ownerKey) } : {}),
      ...(readString(entry.message) ? { message: readString(entry.message) } : {}),
    }]
  })
  const byItemId: RuntimeContextAuditExecutionRecord['byItemId'] = {}
  for (const entry of entries) {
    byItemId[entry.auditItemId] = [
      ...(byItemId[entry.auditItemId] ?? []),
      entry,
    ]
  }
  return {
    id,
    auditViewId,
    ...(readString(raw.generatedAt) ? { generatedAt: readString(raw.generatedAt) } : {}),
    ...(runtimeEventRefs.length > 0 ? { runtimeEventRefs } : {}),
    entries,
    byItemId,
    summary: {
      totalEntries: entries.length,
      plannedEntries: entries.filter((entry) => entry.status === 'planned').length,
      appliedEntries: entries.filter((entry) => entry.status === 'applied').length,
      skippedEntries: entries.filter((entry) => entry.status === 'skipped').length,
      blockedEntries: entries.filter((entry) => entry.status === 'blocked').length,
      failedEntries: entries.filter((entry) => entry.status === 'failed').length,
      observedEntries: entries.filter((entry) => entry.status === 'observed').length,
      affectedAnnotations: typeof raw.summary.affectedAnnotations === 'number' ? raw.summary.affectedAnnotations : 0,
    },
  }
}

export function parseRuntimeContextAuditExecutionRecordJson(
  raw: string | null | undefined,
): RuntimeContextAuditExecutionRecord | null {
  if (!raw) return null
  try {
    return parseRuntimeContextAuditExecutionRecord(JSON.parse(raw) as unknown)
  } catch {
    return null
  }
}

function parseHistoryEntry(raw: unknown): RuntimeContextAuditExecutionHistoryEntry | null {
  if (!isRecord(raw) || raw.version !== RUNTIME_CONTEXT_AUDIT_EXECUTION_HISTORY_VERSION) {
    return null
  }
  const id = readString(raw.id)
  const createdAt = readString(raw.createdAt)
  const record = parseRuntimeContextAuditExecutionRecord(raw.record)
  const scope = normalizeRuntimeContextAuditExecutionHistoryScope(raw.scope)
  if (!id || !createdAt || !record || !scope) {
    return null
  }
  const kind = scope.kind
  const key = getRuntimeContextAuditExecutionHistoryKey(scope)
  const producerId = parseRuntimeContextAuditExecutionHistoryProducerIdForScope(raw.producerId, kind)
  const runtimeEventRefs = resolveAppendRuntimeEventRefs(
    record,
    raw.runtimeEventRefs === undefined
      ? undefined
      : parseRuntimeContextAuditExecutionRuntimeEventRefs(raw.runtimeEventRefs),
    producerId,
  )
  const normalizedRecord = normalizeRuntimeContextAuditExecutionRecordRuntimeEventRefs(record, runtimeEventRefs)
  return {
    id,
    version: RUNTIME_CONTEXT_AUDIT_EXECUTION_HISTORY_VERSION,
    key,
    scope,
    createdAt,
    ...(producerId ? { producerId } : {}),
    ...(runtimeEventRefs.length > 0 ? { runtimeEventRefs } : {}),
    record: normalizedRecord,
  }
}

export function parseRuntimeContextAuditExecutionHistoryEntries(
  raw: unknown,
): RuntimeContextAuditExecutionHistoryEntry[] {
  if (!Array.isArray(raw)) {
    return []
  }
  return raw.map(parseHistoryEntry).filter((entry): entry is RuntimeContextAuditExecutionHistoryEntry => !!entry)
}

export function formatRuntimeContextAuditExecutionRecordSummary(
  record: RuntimeContextAuditExecutionRecord | null | undefined,
): string {
  if (!record) {
    return ''
  }
  const parts = [
    record.summary.appliedEntries > 0 ? `applied=${record.summary.appliedEntries}` : '',
    record.summary.skippedEntries > 0 ? `skipped=${record.summary.skippedEntries}` : '',
    record.summary.blockedEntries > 0 ? `blocked=${record.summary.blockedEntries}` : '',
    record.summary.failedEntries > 0 ? `failed=${record.summary.failedEntries}` : '',
    record.summary.observedEntries > 0 ? `observed=${record.summary.observedEntries}` : '',
    record.summary.plannedEntries > 0 ? `planned=${record.summary.plannedEntries}` : '',
  ].filter(Boolean)
  return parts.join(' · ')
}
