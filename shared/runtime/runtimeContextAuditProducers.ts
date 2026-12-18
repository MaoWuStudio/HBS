// SPDX-License-Identifier: MPL-2.0
import type { RuntimeContextAuditExecutionHistoryScopeKind } from './runtimeContextAudit'

export type RuntimeContextAuditExecutionHistoryProducerId =
  | 'plan-annotation-governance-ui-history'
  | 'document-annotation-governance-ui-history'
  | 'runtime-context-audit-persisted-append'

export type RuntimeContextAuditExecutionHistoryLineageAuthority =
  | 'none'
  | 'explicit-record-or-append-runtime-event-refs'

export interface RuntimeContextAuditExecutionHistoryProducerDescriptor {
  id: RuntimeContextAuditExecutionHistoryProducerId
  source: string
  historyScope: RuntimeContextAuditExecutionHistoryScopeKind
  lineageAuthority: RuntimeContextAuditExecutionHistoryLineageAuthority
  runtimeEventRefsRequireProducerAuthority: boolean
  historyAppendPath:
    | 'electron-sqlite-bridge'
    | 'record-factory-only'
    | 'electron-sqlite-store'
  mayDeriveRuntimeEventRefs: boolean
  canCreateRuntimeEvents: boolean
  modelVisible: boolean
  persistedAuthority: 'electron-sqlite' | 'caller-owned-record'
  notes: string
}

export const RUNTIME_CONTEXT_AUDIT_EXECUTION_HISTORY_PRODUCERS = [
  {
    id: 'plan-annotation-governance-ui-history',
    source: 'src/features/plan/components/PlanDocumentEditor.tsx',
    historyScope: 'plan-document',
    lineageAuthority: 'none',
    runtimeEventRefsRequireProducerAuthority: true,
    historyAppendPath: 'electron-sqlite-bridge',
    mayDeriveRuntimeEventRefs: false,
    canCreateRuntimeEvents: false,
    modelVisible: false,
    persistedAuthority: 'electron-sqlite',
    notes: 'UI governance action history. The renderer submits the record through the sqlite bridge, while main IPC derives this producer from plan-document scope. It must not infer runtime events from plan ids, annotation ids, messages, or prose.',
  },
  {
    id: 'document-annotation-governance-ui-history',
    source: 'src/features/documents/DocumentsView.tsx',
    historyScope: 'document',
    lineageAuthority: 'none',
    runtimeEventRefsRequireProducerAuthority: true,
    historyAppendPath: 'electron-sqlite-bridge',
    mayDeriveRuntimeEventRefs: false,
    canCreateRuntimeEvents: false,
    modelVisible: false,
    persistedAuthority: 'electron-sqlite',
    notes: 'UI document annotation action history. The renderer submits the record through the sqlite bridge, while main IPC derives this producer from document scope. It has no strong runtime-event source and must not infer lineage from document paths, annotation ids, messages, or prose.',
  },
  {
    id: 'runtime-context-audit-persisted-append',
    source: 'shared/runtime/runtimeContextAuditExecutionHistory.ts and electron/services/harness/runtime-events/runtime-context-audit-execution-store.ts',
    historyScope: 'runtime',
    lineageAuthority: 'explicit-record-or-append-runtime-event-refs',
    runtimeEventRefsRequireProducerAuthority: true,
    historyAppendPath: 'electron-sqlite-store',
    mayDeriveRuntimeEventRefs: false,
    canCreateRuntimeEvents: false,
    modelVisible: false,
    persistedAuthority: 'electron-sqlite',
    notes: 'Persistence path normalizes explicit record/append runtimeEventRefs into sqlite history rows. It does not append central runtime events.',
  },
] as const satisfies readonly RuntimeContextAuditExecutionHistoryProducerDescriptor[]

function readString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

export function getRuntimeContextAuditExecutionHistoryProducer(
  id: RuntimeContextAuditExecutionHistoryProducerId,
): RuntimeContextAuditExecutionHistoryProducerDescriptor {
  const producer = RUNTIME_CONTEXT_AUDIT_EXECUTION_HISTORY_PRODUCERS.find((item) => item.id === id)
  if (!producer) {
    throw new Error(`Unknown runtime context audit execution producer: ${id}`)
  }
  return producer
}

export function getRuntimeContextAuditExecutionHistorySqliteBridgeProducerForScope(
  scopeKind: RuntimeContextAuditExecutionHistoryProducerDescriptor['historyScope'],
): RuntimeContextAuditExecutionHistoryProducerDescriptor | undefined {
  return RUNTIME_CONTEXT_AUDIT_EXECUTION_HISTORY_PRODUCERS.find((producer) => (
    producer.historyAppendPath === 'electron-sqlite-bridge'
    && producer.historyScope === scopeKind
  ))
}

export function canRuntimeContextAuditExecutionHistoryProducerCarryRuntimeEventRefs(
  producerId: RuntimeContextAuditExecutionHistoryProducerId,
): boolean {
  const producer = getRuntimeContextAuditExecutionHistoryProducer(producerId)
  return producer.runtimeEventRefsRequireProducerAuthority && producer.lineageAuthority !== 'none'
}

export function parseRuntimeContextAuditExecutionHistoryProducerId(
  value: unknown,
): RuntimeContextAuditExecutionHistoryProducerId | undefined {
  const producerId = readString(value) as RuntimeContextAuditExecutionHistoryProducerId
  if (!producerId) {
    return undefined
  }
  try {
    getRuntimeContextAuditExecutionHistoryProducer(producerId)
    return producerId
  } catch {
    return undefined
  }
}

export function parseRuntimeContextAuditExecutionHistoryProducerIdForScope(
  value: unknown,
  scopeKind: RuntimeContextAuditExecutionHistoryScopeKind,
): RuntimeContextAuditExecutionHistoryProducerId | undefined {
  const producerId = parseRuntimeContextAuditExecutionHistoryProducerId(value)
  if (!producerId) {
    return undefined
  }
  const producer = getRuntimeContextAuditExecutionHistoryProducer(producerId)
  return producer.historyScope === scopeKind ? producerId : undefined
}
