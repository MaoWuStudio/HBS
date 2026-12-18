// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'

import {
  type AbortProvisionalSessionInput,
  type AbortProvisionalSessionResult,
  readProvisionalSessionMetadata,
  stripProvisionalSessionMetadata,
} from '@shared/chat/provisionalSessionLifecycle'
import { SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY } from '@shared/selection-ai/selectionAiPersistedRun'
import { assertRendererMutableCanonicalMetadata } from './session-mutation-policy'
import {
  PROVIDER_RUNTIME_STATE_KEY,
  PROVIDER_SESSION_STATE_KEY,
} from '@shared/providers/providerSessionStateMetadata'
import { RUNTIME_TURN_CHECKPOINT_METADATA_KEY } from '@shared/runtime/long-tasks/runtimeTurnCheckpoint'
import { revokeMainSessionRuntimeAuthority } from '../session-runtime-authority-lifecycle'
import {
  clearOrphanedSessionGroupChatsAfterDelete,
  clearSessionDerivedDataBeforeDelete,
} from './session-derived-data-lifecycle'
import {
  assertSessionHistoryLineageDeletable,
  garbageCollectUnreachableSessionHistoryRollouts,
  getSessionHistoryLineageHead,
  materializeSessionHistoryRollout,
} from './session-history-lineage'
import {
  assertHarnessSessionTranscriptOwnerAllowsGenericDeletionInDatabase,
  prepareHarnessSessionMetadataWriteInDatabase,
} from './harness-session-transcript-owner'

type SessionRow = {
  metadata: string | null
}

export interface FinalizeDraftSessionRecordInput {
  readonly sessionId: string
  readonly provisionalOwnerToken: string
  readonly title: string
  readonly updatedAt: number
  readonly taskDescription: string
}

export interface FinalizedDraftSessionRecord {
  readonly sessionId: string
  readonly title: string
  readonly updatedAt: number
  readonly taskDescription?: string
  readonly metadata: Record<string, unknown> | null
}

export interface ProvisionalSessionDeletePreTransactionContext {
  readonly database: Database.Database
  readonly sessionIds: readonly [string]
}

export interface AbortProvisionalSessionOptions {
  readonly beforeDeleteTransaction?: (
    context: Readonly<ProvisionalSessionDeletePreTransactionContext>,
  ) => unknown
}

function normalizeBoundedIdentifier(value: unknown, name: string): string {
  const normalized = typeof value === 'string' ? value.trim() : ''
  if (!normalized || normalized.length > 512 || normalized.includes('\0')) {
    throw new Error(`${name}_invalid`)
  }
  return normalized
}

function parseMetadata(value: string | null): Record<string, unknown> | null {
  if (!value) return null
  try {
    const parsed = JSON.parse(value) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  } catch {
    return null
  }
}

function hasDurableAdoptionState(metadata: Record<string, unknown> | null): boolean {
  return Boolean(metadata) && (
    Object.prototype.hasOwnProperty.call(metadata, PROVIDER_RUNTIME_STATE_KEY)
    || Object.prototype.hasOwnProperty.call(metadata, PROVIDER_SESSION_STATE_KEY)
    || Object.prototype.hasOwnProperty.call(metadata, RUNTIME_TURN_CHECKPOINT_METADATA_KEY)
    || Object.prototype.hasOwnProperty.call(
      metadata,
      SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY,
    )
    || metadata?.trashKind === 'session'
  )
}

function hasDurableSessionAdoptionState(
  database: Database.Database,
  sessionId: string,
  metadata: Record<string, unknown> | null,
): boolean {
  const messageCount = database.prepare('SELECT COUNT(*) AS count FROM messages WHERE session_id = ?')
    .get(sessionId) as { count: number }
  const canonicalHistory = materializeSessionHistoryRollout(database, { sessionId })
  return canonicalHistory.length > 0
    || messageCount.count > 0
    || hasDurableAdoptionState(metadata)
}

function inspectAbortCandidate(
  database: Database.Database,
  input: Readonly<{ sessionId: string; ownerToken: string }>,
): AbortProvisionalSessionResult | null {
  const row = database.prepare('SELECT metadata FROM sessions WHERE id = ?')
    .get(input.sessionId) as SessionRow | undefined
  if (!row) return { aborted: false, reason: 'missing' }
  assertHarnessSessionTranscriptOwnerAllowsGenericDeletionInDatabase(database, input.sessionId)

  getSessionHistoryLineageHead(database, input.sessionId)

  const metadata = parseMetadata(row.metadata)
  const provisional = readProvisionalSessionMetadata(metadata)
  if (!provisional || provisional.ownerToken !== input.ownerToken) {
    return { aborted: false, reason: 'token_mismatch' }
  }

  if (hasDurableSessionAdoptionState(database, input.sessionId, metadata)) {
    return { aborted: false, reason: 'adopted' }
  }
  return null
}

/** Read-only preflight; the delete transaction repeats these checks. */
export function preflightAbortEmptyProvisionalSession(
  database: Database.Database,
  input: AbortProvisionalSessionInput,
): AbortProvisionalSessionResult | null {
  const sessionId = normalizeBoundedIdentifier(input.sessionId, 'provisional_session_id')
  const ownerToken = normalizeBoundedIdentifier(input.ownerToken, 'provisional_session_owner_token')
  return inspectAbortCandidate(database, { sessionId, ownerToken })
}

function runPreDeleteCallback(
  database: Database.Database,
  sessionId: string,
  callback: AbortProvisionalSessionOptions['beforeDeleteTransaction'],
): void {
  if (!callback) return
  const result = callback(Object.freeze({
    database,
    sessionIds: Object.freeze([sessionId]) as readonly [string],
  }))
  if (
    result
    && (typeof result === 'object' || typeof result === 'function')
    && typeof (result as { then?: unknown }).then === 'function'
  ) {
    throw new Error('Provisional session pre-delete callback must be synchronous.')
  }
}

/**
 * Permanently removes only the exact empty provisional draft incarnation.
 * The token and empty-history checks execute in the same Main SQLite
 * transaction as deletion, so a stale Renderer cleanup cannot delete a draft
 * that has already been finalized or received a message.
 */
export function abortEmptyProvisionalSession(
  database: Database.Database,
  input: AbortProvisionalSessionInput,
  options: AbortProvisionalSessionOptions = {},
): AbortProvisionalSessionResult {
  const sessionId = normalizeBoundedIdentifier(input.sessionId, 'provisional_session_id')
  const ownerToken = normalizeBoundedIdentifier(input.ownerToken, 'provisional_session_owner_token')

  const preflight = preflightAbortEmptyProvisionalSession(database, input)
  if (preflight) return preflight

  // Match ordinary deletion: invalidate all process-local authority before any
  // external state is touched. The transaction below repeats every durable
  // owner-token and adoption check before deleting the row.
  revokeMainSessionRuntimeAuthority(sessionId, 'provisional_session_aborted')
  runPreDeleteCallback(database, sessionId, options.beforeDeleteTransaction)

  return database.transaction((): AbortProvisionalSessionResult => {
    const revalidated = inspectAbortCandidate(database, { sessionId, ownerToken })
    if (revalidated) return revalidated

    assertSessionHistoryLineageDeletable(database, [sessionId])
    const derivedData = clearSessionDerivedDataBeforeDelete(database, [sessionId])
    const deleted = database.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId).changes
    garbageCollectUnreachableSessionHistoryRollouts(database)
    clearOrphanedSessionGroupChatsAfterDelete(database, derivedData)
    return deleted === 1
      ? { aborted: true, reason: 'aborted' }
      : { aborted: false, reason: 'missing' }
  }).immediate()
}

const EMPTY_DRAFT_STARTUP_TITLES = new Set(['', 'New Chat', '新对话'])

/**
 * Lists untouched 0-message provisional draft rows left behind by a prior app
 * run. Renamed drafts or rows with any durable history/adoption state are never
 * returned so startup cleanup cannot touch user-authored sessions.
 */
export function listOrphanedEmptyProvisionalSessions(
  database: Database.Database,
): Array<Readonly<AbortProvisionalSessionInput>> {
  const rows = database.prepare(`
    SELECT id, title, metadata
    FROM sessions
    WHERE message_count = 0
  `).all() as Array<{ id: string; title: string; metadata: string | null }>

  const orphaned: Array<Readonly<AbortProvisionalSessionInput>> = []
  for (const row of rows) {
    if (!EMPTY_DRAFT_STARTUP_TITLES.has((row.title ?? '').trim())) continue
    const metadata = parseMetadata(row.metadata)
    const provisional = readProvisionalSessionMetadata(metadata)
    if (!provisional) continue
    try {
      if (hasDurableSessionAdoptionState(database, row.id, metadata)) continue
    } catch {
      continue
    }
    orphaned.push(Object.freeze({
      sessionId: row.id,
      ownerToken: provisional.ownerToken,
    }))
  }
  return orphaned
}

/**
 * Adopts only the exact still-empty provisional incarnation. Every mutable
 * precondition and the metadata merge is evaluated under the same IMMEDIATE
 * transaction as the CAS update.
 */
export function finalizeDraftSessionRecord(
  database: Database.Database,
  input: FinalizeDraftSessionRecordInput,
): FinalizedDraftSessionRecord {
  const sessionId = normalizeBoundedIdentifier(input.sessionId, 'draft_session_id')
  const provisionalOwnerToken = normalizeBoundedIdentifier(
    input.provisionalOwnerToken,
    'draft_session_owner_token',
  )
  const title = typeof input.title === 'string' ? input.title.trim() : ''
  if (!title || title.includes('\0')) {
    throw new Error('draft_session_title_invalid')
  }
  if (!Number.isSafeInteger(input.updatedAt) || input.updatedAt < 0) {
    throw new Error('draft_session_updated_at_invalid')
  }
  if (
    typeof input.taskDescription !== 'string'
    || input.taskDescription.includes('\0')
  ) {
    throw new Error('draft_session_task_description_invalid')
  }
  const taskDescription = input.taskDescription.trim()

  return database.transaction((): FinalizedDraftSessionRecord => {
    const row = database.prepare('SELECT metadata FROM sessions WHERE id = ?')
      .get(sessionId) as SessionRow | undefined
    if (!row) throw new Error('draft_session_missing')
    const currentMetadata = parseMetadata(row.metadata)
    assertRendererMutableCanonicalMetadata(currentMetadata)
    const provisional = readProvisionalSessionMetadata(currentMetadata)
    if (!provisional || provisional.ownerToken !== provisionalOwnerToken) {
      throw new Error('finalize_session_draft_owner_mismatch')
    }
    getSessionHistoryLineageHead(database, sessionId)
    if (hasDurableSessionAdoptionState(database, sessionId, currentMetadata)) {
      throw new Error('finalize_session_draft_adopted')
    }

    const withoutProvisional = stripProvisionalSessionMetadata(currentMetadata)
    const nextMetadata: Record<string, unknown> = { ...(withoutProvisional ?? {}) }
    if (taskDescription) nextMetadata.taskDescription = taskDescription
    else delete nextMetadata.taskDescription
    const prepared = prepareHarnessSessionMetadataWriteInDatabase(
      database,
      sessionId,
      Object.keys(nextMetadata).length > 0 ? nextMetadata : null,
    )
    const updated = database.prepare(`
      UPDATE sessions
      SET title = ?, updated_at = ?, metadata = ?
      WHERE id = ? AND metadata IS ?
    `).run(
      title,
      input.updatedAt,
      prepared.metadataJson,
      sessionId,
      prepared.expectedRawMetadata,
    ).changes
    if (updated !== 1) throw new Error('harness_session_metadata_write_conflict')
    const metadata = parseMetadata(prepared.metadataJson)
    return Object.freeze({
      sessionId,
      title,
      updatedAt: input.updatedAt,
      ...(taskDescription ? { taskDescription } : {}),
      metadata: metadata ? { ...metadata } : null,
    })
  }).immediate()
}
