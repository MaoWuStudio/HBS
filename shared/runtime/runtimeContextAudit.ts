// SPDX-License-Identifier: MPL-2.0
export type RuntimeContextAuditLane =
  | 'automatic-repair'
  | 'manual-location'
  | 'diagnostics-audit'
  | 'focus-target'

export interface RuntimeContextAuditExecutionHistoryRuntimeEventRef {
  eventId: string
  label?: string
}

export type RuntimeContextAuditExecutionStatus =
  | 'planned'
  | 'applied'
  | 'skipped'
  | 'blocked'
  | 'failed'
  | 'observed'

export interface RuntimeContextAuditExecutionEntry {
  id: string
  actionId: string
  auditItemId: string
  lane: RuntimeContextAuditLane
  status: RuntimeContextAuditExecutionStatus
  annotationId?: string
  ownerKey?: string
  message?: string
}

export interface RuntimeContextAuditExecutionRecord {
  id: string
  auditViewId: string
  generatedAt?: string
  runtimeEventRefs?: RuntimeContextAuditExecutionHistoryRuntimeEventRef[]
  entries: RuntimeContextAuditExecutionEntry[]
  byItemId: Record<string, RuntimeContextAuditExecutionEntry[]>
  summary: {
    totalEntries: number
    plannedEntries: number
    appliedEntries: number
    skippedEntries: number
    blockedEntries: number
    failedEntries: number
    observedEntries: number
    affectedAnnotations: number
  }
}

export type RuntimeContextAuditExecutionHistoryScopeKind =
  | 'document'
  | 'plan-document'
  | 'runtime'

export const RUNTIME_CONTEXT_AUDIT_EXECUTION_HISTORY_SCOPE_KINDS = [
  'document',
  'plan-document',
  'runtime',
] as const satisfies readonly RuntimeContextAuditExecutionHistoryScopeKind[]

export function isRuntimeContextAuditExecutionHistoryScopeKind(
  value: unknown,
): value is RuntimeContextAuditExecutionHistoryScopeKind {
  return typeof value === 'string'
    && (RUNTIME_CONTEXT_AUDIT_EXECUTION_HISTORY_SCOPE_KINDS as readonly string[]).includes(value)
}

export interface RuntimeContextAuditExecutionHistoryScope {
  kind: RuntimeContextAuditExecutionHistoryScopeKind
  workspacePath?: string | null
  documentPath?: string | null
  planId?: string | null
  sessionId?: string | null
}

export type RuntimeContextAuditExecutionHistoryScopeIdentityParts = readonly [
  RuntimeContextAuditExecutionHistoryScopeKind,
  string | null,
  string | null,
  string | null,
  string | null,
]

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function normalizeKeyPart(value: string | null | undefined): string {
  return (value ?? '').trim().replace(/\\/g, '/').replace(/\s+/g, ' ').toLowerCase()
}

export function normalizeRuntimeContextAuditExecutionHistoryScope(
  raw: unknown,
): RuntimeContextAuditExecutionHistoryScope | null {
  if (!isRecord(raw) || !isRuntimeContextAuditExecutionHistoryScopeKind(raw.kind)) {
    return null
  }
  return {
    kind: raw.kind,
    ...(optionalString(raw.workspacePath) ? { workspacePath: optionalString(raw.workspacePath) as string } : {}),
    ...(optionalString(raw.documentPath) ? { documentPath: optionalString(raw.documentPath) as string } : {}),
    ...(optionalString(raw.planId) ? { planId: optionalString(raw.planId) as string } : {}),
    ...(optionalString(raw.sessionId) ? { sessionId: optionalString(raw.sessionId) as string } : {}),
  }
}

export function requireRuntimeContextAuditExecutionHistoryScope(
  raw: unknown,
): RuntimeContextAuditExecutionHistoryScope {
  const normalized = normalizeRuntimeContextAuditExecutionHistoryScope(raw)
  if (!normalized) {
    throw new Error('Invalid runtime context audit execution history scope')
  }
  return normalized
}

export function getRuntimeContextAuditExecutionHistoryScopeIdentityParts(
  scope: RuntimeContextAuditExecutionHistoryScope,
): RuntimeContextAuditExecutionHistoryScopeIdentityParts {
  return [
    scope.kind,
    scope.workspacePath ?? null,
    scope.documentPath ?? null,
    scope.planId ?? null,
    scope.sessionId ?? null,
  ]
}

export function getRuntimeContextAuditExecutionHistoryKey(
  scope: RuntimeContextAuditExecutionHistoryScope,
): string {
  return [
    'hbs.runtimeContextAuditExecutionHistory.v1',
    ...getRuntimeContextAuditExecutionHistoryScopeIdentityParts(scope).map(normalizeKeyPart),
  ].join(':')
}

const RUNTIME_EVENT_ID_RE = /^runtime-event:[a-zA-Z0-9_.:-]+$/
const RUNTIME_CONTEXT_AUDIT_EXECUTION_LINEAGE_REF_LIMIT = 20

function readRuntimeEventString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

export function parseRuntimeContextAuditExecutionRuntimeEventRefs(
  raw: unknown,
): RuntimeContextAuditExecutionHistoryRuntimeEventRef[] {
  if (!Array.isArray(raw)) {
    return []
  }
  const refs: RuntimeContextAuditExecutionHistoryRuntimeEventRef[] = []
  const seen = new Set<string>()
  for (const value of raw) {
    if (!isRecord(value)) continue
    const eventId = readRuntimeEventString(value.eventId)
    if (!eventId || !RUNTIME_EVENT_ID_RE.test(eventId) || seen.has(eventId)) {
      continue
    }
    seen.add(eventId)
    refs.push({
      eventId,
      ...(readRuntimeEventString(value.label) ? { label: readRuntimeEventString(value.label) } : {}),
    })
    if (refs.length >= RUNTIME_CONTEXT_AUDIT_EXECUTION_LINEAGE_REF_LIMIT) {
      break
    }
  }
  return refs
}

export function parseRuntimeContextAuditExecutionRuntimeEventRefsJson(
  raw: string | null | undefined,
): RuntimeContextAuditExecutionHistoryRuntimeEventRef[] {
  if (!raw) return []
  try {
    return parseRuntimeContextAuditExecutionRuntimeEventRefs(JSON.parse(raw) as unknown)
  } catch {
    return []
  }
}

export function normalizeRuntimeContextAuditExecutionRecordRuntimeEventRefs(
  record: RuntimeContextAuditExecutionRecord,
  runtimeEventRefs: readonly RuntimeContextAuditExecutionHistoryRuntimeEventRef[],
): RuntimeContextAuditExecutionRecord {
  const { runtimeEventRefs: _ignoredRuntimeEventRefs, ...recordWithoutRuntimeEventRefs } = record
  return {
    ...recordWithoutRuntimeEventRefs,
    ...(runtimeEventRefs.length > 0 ? { runtimeEventRefs: [...runtimeEventRefs] } : {}),
  }
}
