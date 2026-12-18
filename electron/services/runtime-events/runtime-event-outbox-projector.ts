// SPDX-License-Identifier: MPL-2.0
export interface RuntimeEventOutboxDrainResult {
  attempted: number
  projected: number
  blocked: number
  pending: number
}

export interface RuntimeEventOutboxProjector {
  drainPending(limit?: number): RuntimeEventOutboxDrainResult
}

export type RuntimeEventOutboxRecordVerification<TRecord, TBlockedDiagnostic> =
  | { ok: true; record: TRecord }
  | { ok: false; diagnostic: TBlockedDiagnostic }

export type RuntimeEventOutboxProjectionDisposition<TBlockedDiagnostic> =
  | { kind: 'projected' }
  | { kind: 'blocked'; diagnostic: TBlockedDiagnostic }

export interface CreateRuntimeEventOutboxProjectorInput<
  TRow,
  TRecord,
  TBlockedDiagnostic,
  TTransientFailureCode,
> {
  listPending(limit: number): TRow[]
  verify(row: TRow): RuntimeEventOutboxRecordVerification<TRecord, TBlockedDiagnostic>
  project(
    record: TRecord,
    attemptedAt: string,
  ): RuntimeEventOutboxProjectionDisposition<TBlockedDiagnostic>
  markProjected(row: TRow, projectedAt: string): void
  markBlocked(row: TRow, diagnostic: TBlockedDiagnostic, attemptedAt: string): void
  recordTransientFailure(
    row: TRow,
    failureCode: TTransientFailureCode,
    attemptedAt: string,
  ): void
  transientFailureCode: TTransientFailureCode
  createProjectionError(): Error
  isProjectionError(error: unknown): boolean
  now?: () => string
}

const DEFAULT_OUTBOX_DRAIN_LIMIT = 100
const MAX_OUTBOX_DRAIN_LIMIT = 500

export function createRuntimeEventOutboxProjector<
  TRow,
  TRecord,
  TBlockedDiagnostic,
  TTransientFailureCode,
>(
  input: CreateRuntimeEventOutboxProjectorInput<
    TRow,
    TRecord,
    TBlockedDiagnostic,
    TTransientFailureCode
  >,
): RuntimeEventOutboxProjector & { projectRows(rows: readonly TRow[]): RuntimeEventOutboxDrainResult } {
  const now = input.now ?? (() => new Date().toISOString())

  return {
    drainPending(limit = DEFAULT_OUTBOX_DRAIN_LIMIT) {
      if (!Number.isInteger(limit) || limit <= 0 || limit > MAX_OUTBOX_DRAIN_LIMIT) {
        throw input.createProjectionError()
      }

      let rows: TRow[]
      try {
        rows = input.listPending(limit)
      } catch (error) {
        if (input.isProjectionError(error)) throw error
        throw input.createProjectionError()
      }

      return projectRows(rows)
    },
    projectRows,
  }

  function projectRows(rows: readonly TRow[]): RuntimeEventOutboxDrainResult {
    const result: RuntimeEventOutboxDrainResult = {
      attempted: rows.length,
      projected: 0,
      blocked: 0,
      pending: 0,
    }

    for (const row of rows) {
      const attemptedAt = normalizeAttemptTimestamp(now(), input.createProjectionError)
      try {
        const verified = input.verify(row)
        if (!verified.ok) {
          input.markBlocked(row, verified.diagnostic, attemptedAt)
          result.blocked += 1
          continue
        }

        const disposition = input.project(verified.record, attemptedAt)
        if (disposition.kind === 'blocked') {
          input.markBlocked(row, disposition.diagnostic, attemptedAt)
          result.blocked += 1
          continue
        }

        input.markProjected(row, attemptedAt)
        result.projected += 1
      } catch {
        try {
          input.recordTransientFailure(row, input.transientFailureCode, attemptedAt)
        } catch {
          throw input.createProjectionError()
        }
        result.pending += 1
      }
    }

    return result
  }
}

function normalizeAttemptTimestamp(
  value: string,
  createProjectionError: () => Error,
): string {
  const timestamp = Date.parse(value)
  if (!Number.isFinite(timestamp)) throw createProjectionError()
  return new Date(timestamp).toISOString()
}
