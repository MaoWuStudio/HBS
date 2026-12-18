// SPDX-License-Identifier: MPL-2.0
function describeError(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message
  return typeof error === 'string' && error.trim() ? error : 'Unknown storage error.'
}

export class HarnessSessionBusyError extends Error {
  readonly code = 'session_turn_in_progress'

  constructor(readonly sessionId: string) {
    super(`Harness session already has an active turn: ${sessionId}`)
    this.name = 'HarnessSessionBusyError'
  }
}

export class HarnessSessionNotFoundError extends Error {
  readonly code = 'session_not_found'

  constructor(readonly sessionId: string) {
    super(`Harness session was not found: ${sessionId}`)
    this.name = 'HarnessSessionNotFoundError'
  }
}

export class HarnessStorageImportUnsupportedError extends Error {
  readonly code = 'storage_import_unsupported'

  constructor(
    readonly sessionId: string,
    readonly expectedSourceKind: 'absent' | 'source_revision',
  ) {
    super(
      `Harness storage does not support ${expectedSourceKind} session import: ${sessionId}`,
    )
    this.name = 'HarnessStorageImportUnsupportedError'
  }
}

export class HarnessSessionImportConflictError extends Error {
  readonly code = 'session_import_conflict'

  constructor(
    readonly sessionId: string,
    readonly reason: 'target_exists' | 'source_revision_mismatch',
  ) {
    const description = reason === 'target_exists'
      ? 'the target session already exists'
      : 'the source revision no longer matches'
    super(`Harness session import conflict for ${sessionId}: ${description}.`)
    this.name = 'HarnessSessionImportConflictError'
  }
}

export class HarnessModelProtocolError extends Error {
  readonly retryable = false

  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'HarnessModelProtocolError'
  }
}

/** Host-requested interruption with a factual system cause, distinct from user cancellation. */
export class HarnessTurnInterruptedError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'HarnessTurnInterruptedError'
  }
}

export class HarnessContextWindowError extends Error {
  constructor(
    readonly code:
      | 'context_compaction_ineffective'
      | 'context_compaction_insufficient'
      | 'context_compaction_unavailable'
      | 'context_compaction_batch_limit_exceeded'
      | 'context_window_exceeded',
    message: string,
  ) {
    super(message)
    this.name = 'HarnessContextWindowError'
  }
}

export class HarnessStorageWriteError extends Error {
  readonly code = 'storage_write_failed'

  constructor(readonly storageCause: unknown) {
    super(`Harness storage write failed: ${describeError(storageCause)}`)
    this.name = 'HarnessStorageWriteError'
  }
}

export class HarnessModelResponseError extends Error {
  readonly details: JsonObject | undefined

  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
    details?: JsonObject,
    readonly failure?: HarnessModelFailure,
    readonly retryAfterMs?: number,
  ) {
    super(message)
    this.name = 'HarnessModelResponseError'
    this.details = details === undefined
      ? undefined
      : cloneFrozenJsonValue(details) as JsonObject
  }
}
import { cloneFrozenJsonValue } from './json.js'
import type { HarnessModelFailure, JsonObject } from './types.js'
