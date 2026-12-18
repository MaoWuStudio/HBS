// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'crypto'
import type { RuntimeEventDraftRecord } from '@shared/runtime/events/runtimeEventDraftIngestion'
import {
  RuntimeCommandFactError,
  type RuntimeCommandOutboxBlockedDiagnostic,
  type RuntimeCommandOutboxRow,
} from '@shared/commands/runtimeCommandFactSpine'
import {
  createRuntimeEventOutboxProjector,
  type RuntimeEventOutboxDrainResult,
  type RuntimeEventOutboxProjector,
} from '../../runtime-events/runtime-event-outbox-projector'

export interface RuntimeCommandOutboxProjectionStore {
  listPendingOutbox(limit: number): RuntimeCommandOutboxRow[]
  markOutboxProjected(outboxId: string, projectedAt: string): void
  markOutboxBlocked(
    outboxId: string,
    errorCode: RuntimeCommandOutboxBlockedDiagnostic,
    attemptedAt: string,
  ): void
  recordOutboxTransientFailure(outboxId: string, errorCode: string, attemptedAt: string): void
}

export interface RuntimeCommandLifecycleLedgerAppender {
  appendRuntimeCommandLifecycleRecord(
    record: RuntimeEventDraftRecord,
    options?: { ingestedAt?: Date | number | string },
  ): {
    accepted: readonly unknown[]
    duplicates: readonly unknown[]
    denied: readonly unknown[]
    skipped: readonly unknown[]
  }
}

export type RuntimeCommandOutboxDrainResult = RuntimeEventOutboxDrainResult

export type RuntimeCommandOutboxProjector = RuntimeEventOutboxProjector

export function createRuntimeCommandOutboxProjector(input: {
  store: RuntimeCommandOutboxProjectionStore
  ledger: RuntimeCommandLifecycleLedgerAppender
  now?: () => string
}): RuntimeCommandOutboxProjector {
  return createRuntimeEventOutboxProjector<
    RuntimeCommandOutboxRow,
    RuntimeEventDraftRecord,
    RuntimeCommandOutboxBlockedDiagnostic,
    string
  >({
    listPending: (limit) => input.store.listPendingOutbox(limit),
    verify: readVerifiedDraftRecord,
    project: (record, attemptedAt) => {
      const appended = input.ledger.appendRuntimeCommandLifecycleRecord(record, {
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
      try {
        input.store.recordOutboxTransientFailure(row.outboxId, failureCode, attemptedAt)
      } catch {
        console.warn('[Command] Outbox retry pending', row.commandId, row.sequence, failureCode)
      }
    },
    transientFailureCode: 'runtime_command_outbox_projection_failed',
    createProjectionError: () => new RuntimeCommandFactError(
      'runtime_command_outbox_projection_failed',
    ),
    isProjectionError: (error) => error instanceof RuntimeCommandFactError,
    ...(input.now ? { now: input.now } : {}),
  })
}

function readVerifiedDraftRecord(row: RuntimeCommandOutboxRow):
  | { ok: true; record: RuntimeEventDraftRecord }
  | { ok: false; diagnostic: 'malformed_record' | 'hash_mismatch' } {
  if (row.missingPrefix || typeof row.draftRecordJson !== 'string') {
    return { ok: false, diagnostic: 'malformed_record' }
  }
  if (sha256(row.draftRecordJson) !== row.draftRecordSha256) {
    return { ok: false, diagnostic: 'hash_mismatch' }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(row.draftRecordJson)
  } catch {
    return { ok: false, diagnostic: 'malformed_record' }
  }
  if (!isRecord(parsed) || !isRecord(parsed.draft)) {
    return { ok: false, diagnostic: 'malformed_record' }
  }
  const draft = parsed.draft
  if (
    parsed.draftId !== row.ledgerDraftId
    || draft.id !== row.ledgerDraftId
    || row.ledgerDedupeKey !== row.ledgerDraftId
    || parsed.messageId !== row.journalEventId
    || parsed.messageRole !== 'system'
    || parsed.ingestionSource !== 'runtime-command-outbox'
    || !Number.isFinite(parsed.messageTimestamp)
    || draft.type !== 'runtime.command.lifecycle'
    || !isRecord(draft.attribution)
    || draft.attribution.source !== 'runtime-command'
    || !isRecord(draft.facts)
    || !isRecord(draft.facts.commandLifecycle)
    || draft.facts.commandLifecycle.commandId !== row.commandId
    || draft.facts.commandLifecycle.journalSequence !== row.sequence
    || draft.facts.commandLifecycle.aggregateVersion !== row.sequence
  ) {
    return { ok: false, diagnostic: 'malformed_record' }
  }
  return { ok: true, record: parsed as unknown as RuntimeEventDraftRecord }
}

function blockedDiagnosticFor(input: {
  accepted: readonly unknown[]
  duplicates: readonly unknown[]
  denied: readonly unknown[]
  skipped: readonly unknown[]
}): RuntimeCommandOutboxBlockedDiagnostic | undefined {
  if (input.denied.length > 0) return 'ledger_denied'
  if (input.skipped.length > 0) return 'ledger_skipped'
  if (input.accepted.length === 0 && input.duplicates.length === 0) return 'empty_disposition'
  return undefined
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
