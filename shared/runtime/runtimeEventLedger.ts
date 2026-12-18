// SPDX-License-Identifier: MPL-2.0
import type { RuntimeEventDraftIngestionSource } from './events/runtimeEventDraftIngestion'
import {
  type RuntimeEvent,
  type RuntimeEventAppendResult,
  type RuntimeEventWriteDenyReason,
} from './events/runtimeEventLedger'
import {
  STORAGE_LINEAGE_SCHEMA_VERSION,
  type StorageLineageRecord,
  type StorageLineageSkippedRecord,
} from './governance/storageLineage'

export interface RuntimeEventLedgerSyncInput {
  sessionId: string
  limit?: number
  ingestedAt?: Date | number | string
}

export interface RuntimeEventLedgerListInput {
  sessionId?: string | null
  limit?: number
}

export interface RuntimeEventLedgerDenialListInput {
  sessionId?: string | null
  limit?: number
}

export interface RuntimeEventLedgerGetEventInput {
  eventId?: string | null
  sessionId?: string | null
}

export interface RuntimeStorageLineageListInput {
  sessionId?: string | null
  limit?: number
}

export const RUNTIME_EVENT_LEDGER_VIEW_SCHEMA_VERSION = '2026-06-01.runtime-event-ledger.view.v1' as const

export type RuntimeEventLedgerSkippedReason =
  | 'invalid_attribution_json'
  | 'missing_attribution_source'
  | 'invalid_facts_json'
  | 'invalid_lineage_json'
  | 'malformed_lineage'

export interface RuntimeEventLedgerSkippedRow {
  id: string
  draftId?: string
  reason: RuntimeEventLedgerSkippedReason
}

export interface RuntimeEventLedgerListResult {
  schemaVersion: typeof RUNTIME_EVENT_LEDGER_VIEW_SCHEMA_VERSION
  events: RuntimeEvent[]
  skipped: RuntimeEventLedgerSkippedRow[]
}

export interface RuntimeEventLedgerAppendResult extends RuntimeEventAppendResult {
  schemaVersion: typeof RUNTIME_EVENT_LEDGER_VIEW_SCHEMA_VERSION
  skipped: RuntimeEventLedgerSkippedRow[]
}

export interface RuntimeEventLedgerSyncResult extends RuntimeEventLedgerAppendResult {
  draftCount: number
}

export interface RuntimeEventLedgerDenial {
  id: string
  reason: RuntimeEventWriteDenyReason
  createdAt: string
  draftId?: string
  sessionId?: string
  ingestionSource?: RuntimeEventDraftIngestionSource
  messageId?: string
  traceId?: string
  traceEventId?: string
}

export interface RuntimeEventLedgerDenialListResult {
  schemaVersion: typeof RUNTIME_EVENT_LEDGER_VIEW_SCHEMA_VERSION
  denials: RuntimeEventLedgerDenial[]
  total: number
}

export interface RuntimeEventLedgerGetEventResult {
  schemaVersion: typeof RUNTIME_EVENT_LEDGER_VIEW_SCHEMA_VERSION
  event?: RuntimeEvent
  skipped?: RuntimeEventLedgerSkippedRow
}

export interface RuntimeStorageLineageListResult {
  schemaVersion: typeof STORAGE_LINEAGE_SCHEMA_VERSION
  records: StorageLineageRecord[]
  total: number
  sourceEventScanned: number
  sourceEventTotal: number
  sourceEventLimit: number
  sourceEventCapped: boolean
  skipped: Array<RuntimeEventLedgerSkippedRow | StorageLineageSkippedRecord>
}
