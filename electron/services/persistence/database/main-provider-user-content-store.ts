// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'

import {
  CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE,
  requireContextCompactionSessionHistoryState,
  ensureContextCompactionSessionSchema,
  invalidateContextCompactionCheckpointsFromSequence,
  MAIN_PROVIDER_USER_CONTENT_PROJECTIONS_TABLE,
} from './context-compaction-schema'
import {
  hashMainProviderUserContent,
  MAIN_PROVIDER_USER_CONTENT_PROJECTION_KEY,
  MAIN_PROVIDER_USER_CONTENT_PROJECTION_SCHEMA_VERSION,
} from './main-provider-user-content-projection-contract'
import { assertHarnessSessionTranscriptOwnerInDatabase } from './harness-session-transcript-owner'

export {
  hashMainProviderUserContent,
  MAIN_PROVIDER_USER_CONTENT_PROJECTION_KEY,
  MAIN_PROVIDER_USER_CONTENT_PROJECTION_SCHEMA_VERSION,
} from './main-provider-user-content-projection-contract'

export type MainProviderUserContentProjectionMessage = Readonly<{
  id: string
  sessionId: string
  role: string
  content: string
  historySequence: number
}>

export type MainProviderUserContentProjectionRecord = Readonly<{
  schemaVersion: typeof MAIN_PROVIDER_USER_CONTENT_PROJECTION_SCHEMA_VERSION
  projectionKey: typeof MAIN_PROVIDER_USER_CONTENT_PROJECTION_KEY
  sessionId: string
  messageId: string
  historySequence: number
  persistedContentHash: string
  summarySafeContent: string
  summarySafeContentHash: string
  providerContent: string
  providerContentHash: string
  createdAt: number
  updatedAt: number
}>

type MainProviderUserContentProjectionCommitInput = Readonly<{
  sessionId: string
  messageId: string
  historySequence: number
  expectedHistoryRevision: number
  expectedPersistedContent: string
  summarySafeContent: string
  providerContent: string
  now?: number
}>

type MainProviderUserContentProjectionCommitResult = Readonly<{
  record: MainProviderUserContentProjectionRecord
  historyRevision: number
  changed: boolean
}>

export class MainProviderUserContentProjectionError extends Error {
  constructor(
    readonly code:
      | 'message_missing'
      | 'message_binding_mismatch'
      | 'projection_integrity_mismatch'
      | 'history_revision_update_failed',
    message: string,
  ) {
    super(message)
    this.name = 'MainProviderUserContentProjectionError'
  }
}

type StoredProjectionRow = {
  sessionId: string
  messageId: string
  historySequence: number
  schemaVersion: number
  projectionKey: string
  persistedContentHash: string
  summarySafeContent: string
  summarySafeContentHash: string
  providerContent: string
  providerContentHash: string
  createdAt: number
  updatedAt: number
}

type StoredMessageRow = {
  id: string
  sessionId: string
  role: string
  content: string
  historySequence: number
}

const PROJECTION_SELECT_COLUMNS = `
  session_id AS sessionId,
  message_id AS messageId,
  history_sequence AS historySequence,
  schema_version AS schemaVersion,
  projection_key AS projectionKey,
  persisted_content_hash AS persistedContentHash,
  summary_safe_content AS summarySafeContent,
  summary_safe_content_hash AS summarySafeContentHash,
  provider_content AS providerContent,
  provider_content_hash AS providerContentHash,
  created_at AS createdAt,
  updated_at AS updatedAt
`

function normalizedTimestamp(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : Date.now()
}

function requireIdentity(value: string, field: 'session' | 'message'): string {
  const normalized = value.trim()
  if (!normalized) {
    throw new MainProviderUserContentProjectionError(
      'message_binding_mismatch',
      `Main Provider user-content projection is missing its ${field} identity.`,
    )
  }
  return normalized
}

function sameStoredProjection(
  row: StoredProjectionRow | undefined,
  record: MainProviderUserContentProjectionRecord,
): boolean {
  return Boolean(
    row
    && row.sessionId === record.sessionId
    && row.messageId === record.messageId
    && row.historySequence === record.historySequence
    && row.schemaVersion === record.schemaVersion
    && row.projectionKey === record.projectionKey
    && row.persistedContentHash === record.persistedContentHash
    && row.summarySafeContent === record.summarySafeContent
    && row.summarySafeContentHash === record.summarySafeContentHash
    && row.providerContent === record.providerContent
    && row.providerContentHash === record.providerContentHash,
  )
}

function validateProjection(
  row: StoredProjectionRow,
  message: MainProviderUserContentProjectionMessage,
): MainProviderUserContentProjectionRecord {
  const valid = row.schemaVersion === MAIN_PROVIDER_USER_CONTENT_PROJECTION_SCHEMA_VERSION
    && row.projectionKey === MAIN_PROVIDER_USER_CONTENT_PROJECTION_KEY
    && row.sessionId === message.sessionId
    && row.messageId === message.id
    && row.historySequence === message.historySequence
    && message.role === 'user'
    && row.persistedContentHash === hashMainProviderUserContent(message.content)
    && row.summarySafeContentHash === hashMainProviderUserContent(row.summarySafeContent)
    && row.providerContentHash === hashMainProviderUserContent(row.providerContent)
    && Number.isSafeInteger(row.createdAt)
    && row.createdAt >= 0
    && Number.isSafeInteger(row.updatedAt)
    && row.updatedAt >= row.createdAt
  if (!valid) {
    throw new MainProviderUserContentProjectionError(
      'projection_integrity_mismatch',
      `Main Provider user-content projection for message "${message.id}" failed integrity validation.`,
    )
  }
  return Object.freeze({
    schemaVersion: MAIN_PROVIDER_USER_CONTENT_PROJECTION_SCHEMA_VERSION,
    projectionKey: MAIN_PROVIDER_USER_CONTENT_PROJECTION_KEY,
    sessionId: row.sessionId,
    messageId: row.messageId,
    historySequence: row.historySequence,
    persistedContentHash: row.persistedContentHash,
    summarySafeContent: row.summarySafeContent,
    summarySafeContentHash: row.summarySafeContentHash,
    providerContent: row.providerContent,
    providerContentHash: row.providerContentHash,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  })
}

function chunks<T>(values: readonly T[], size = 400): T[][] {
  const result: T[][] = []
  for (let index = 0; index < values.length; index += size) {
    result.push(values.slice(index, index + size))
  }
  return result
}

export interface MainProviderUserContentProjectionStoreLike {
  commitVerified(
    input: MainProviderUserContentProjectionCommitInput,
  ): MainProviderUserContentProjectionCommitResult
  loadVerifiedForMessages(
    messages: readonly MainProviderUserContentProjectionMessage[],
  ): ReadonlyMap<string, MainProviderUserContentProjectionRecord>
  loadVerifiedForRefs(input: Readonly<{
    sessionId: string
    refs: readonly Readonly<{ messageId: string; historySequence: number }>[]
  }>): ReadonlyMap<string, MainProviderUserContentProjectionRecord>
}

export class MainProviderUserContentProjectionStore
implements MainProviderUserContentProjectionStoreLike {
  private initialized = new WeakSet<object>()

  constructor(private readonly resolveDatabase: () => Database.Database) {}

  commitVerified(
    input: MainProviderUserContentProjectionCommitInput,
  ): MainProviderUserContentProjectionCommitResult {
    const database = this.database()
    const sessionId = requireIdentity(input.sessionId, 'session')
    const messageId = requireIdentity(input.messageId, 'message')
    return database.transaction(() => {
      assertHarnessSessionTranscriptOwnerInDatabase(database, sessionId, 'legacy')
      const message = database.prepare(`
        SELECT
          id,
          session_id AS sessionId,
          role,
          content,
          history_sequence AS historySequence
        FROM messages
        WHERE session_id = ? AND id = ?
      `).get(sessionId, messageId) as StoredMessageRow | undefined
      if (!message) {
        throw new MainProviderUserContentProjectionError(
          'message_missing',
          `Cannot persist Provider user-content projection: message "${messageId}" is not durable.`,
        )
      }
      if (
        message.role !== 'user'
        || message.content !== input.expectedPersistedContent
        || !Number.isSafeInteger(message.historySequence)
        || message.historySequence < 1
        || message.historySequence !== input.historySequence
      ) {
        throw new MainProviderUserContentProjectionError(
          'message_binding_mismatch',
          `Cannot persist Provider user-content projection: message "${messageId}" does not match the admitted user turn.`,
        )
      }

      const state = requireContextCompactionSessionHistoryState(database, sessionId)
      if (
        !Number.isSafeInteger(input.expectedHistoryRevision)
        || input.expectedHistoryRevision < 0
        || state.revision !== input.expectedHistoryRevision
      ) {
        throw new MainProviderUserContentProjectionError(
          'message_binding_mismatch',
          `Cannot persist Provider user-content projection: session "${sessionId}" history changed after admission.`,
        )
      }
      const now = normalizedTimestamp(input.now)
      const existing = database.prepare(`
        SELECT ${PROJECTION_SELECT_COLUMNS}
        FROM ${MAIN_PROVIDER_USER_CONTENT_PROJECTIONS_TABLE}
        WHERE session_id = ? AND message_id = ?
      `).get(sessionId, messageId) as StoredProjectionRow | undefined
      const candidate: MainProviderUserContentProjectionRecord = Object.freeze({
        schemaVersion: MAIN_PROVIDER_USER_CONTENT_PROJECTION_SCHEMA_VERSION,
        projectionKey: MAIN_PROVIDER_USER_CONTENT_PROJECTION_KEY,
        sessionId,
        messageId,
        historySequence: message.historySequence,
        persistedContentHash: hashMainProviderUserContent(message.content),
        summarySafeContent: input.summarySafeContent,
        summarySafeContentHash: hashMainProviderUserContent(input.summarySafeContent),
        providerContent: input.providerContent,
        providerContentHash: hashMainProviderUserContent(input.providerContent),
        createdAt: existing?.createdAt ?? now,
        updatedAt: existing?.updatedAt ?? now,
      })
      if (sameStoredProjection(existing, candidate)) {
        return { record: validateProjection(existing!, message), historyRevision: state.revision, changed: false }
      }
      if (existing) {
        throw new MainProviderUserContentProjectionError(
          'projection_integrity_mismatch',
          `Provider user-content projection for message "${messageId}" is immutable and does not match this dispatch.`,
        )
      }
      const record = candidate

      database.prepare(`
        INSERT INTO ${MAIN_PROVIDER_USER_CONTENT_PROJECTIONS_TABLE} (
          session_id,
          message_id,
          history_sequence,
          schema_version,
          projection_key,
          persisted_content_hash,
          summary_safe_content,
          summary_safe_content_hash,
          provider_content,
          provider_content_hash,
          created_at,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        record.sessionId,
        record.messageId,
        record.historySequence,
        record.schemaVersion,
        record.projectionKey,
        record.persistedContentHash,
        record.summarySafeContent,
        record.summarySafeContentHash,
        record.providerContent,
        record.providerContentHash,
        record.createdAt,
        record.updatedAt,
      )
      invalidateContextCompactionCheckpointsFromSequence(
        database,
        sessionId,
        record.historySequence,
      )
      const revisionUpdate = database.prepare(`
        UPDATE ${CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE}
        SET revision = revision + 1
        WHERE session_id = ? AND revision = ?
      `).run(sessionId, input.expectedHistoryRevision)
      if (revisionUpdate.changes !== 1) {
        throw new MainProviderUserContentProjectionError(
          'history_revision_update_failed',
          `Cannot advance Provider history revision for session "${sessionId}".`,
        )
      }
      const revisionRow = database.prepare(`
        SELECT revision
        FROM ${CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE}
        WHERE session_id = ?
      `).get(sessionId) as { revision: number } | undefined
      if (!revisionRow || !Number.isSafeInteger(revisionRow.revision)) {
        throw new MainProviderUserContentProjectionError(
          'history_revision_update_failed',
          `Cannot read Provider history revision for session "${sessionId}".`,
        )
      }
      return {
        record: validateProjection(record, message),
        historyRevision: revisionRow.revision,
        changed: true,
      }
    })()
  }

  loadVerifiedForMessages(
    messages: readonly MainProviderUserContentProjectionMessage[],
  ): ReadonlyMap<string, MainProviderUserContentProjectionRecord> {
    if (messages.length === 0) return new Map()
    const sessionIds = new Set(messages.map((message) => message.sessionId))
    if (sessionIds.size !== 1) {
      throw new MainProviderUserContentProjectionError(
        'message_binding_mismatch',
        'Provider user-content projection load crossed session boundaries.',
      )
    }
    const sessionId = [...sessionIds][0]!
    const messageById = new Map(messages.map((message) => [message.id, message] as const))
    const records = new Map<string, MainProviderUserContentProjectionRecord>()
    for (const ids of chunks([...messageById.keys()])) {
      const placeholders = ids.map(() => '?').join(', ')
      const rows = this.database().prepare(`
        SELECT ${PROJECTION_SELECT_COLUMNS}
        FROM ${MAIN_PROVIDER_USER_CONTENT_PROJECTIONS_TABLE}
        WHERE session_id = ? AND message_id IN (${placeholders})
      `).all(sessionId, ...ids) as StoredProjectionRow[]
      for (const row of rows) {
        const message = messageById.get(row.messageId)
        if (!message) {
          throw new MainProviderUserContentProjectionError(
            'projection_integrity_mismatch',
            `Provider user-content projection "${row.messageId}" has no message binding.`,
          )
        }
        records.set(row.messageId, validateProjection(row, message))
      }
    }
    return records
  }

  loadVerifiedForRefs(input: Readonly<{
    sessionId: string
    refs: readonly Readonly<{ messageId: string; historySequence: number }>[]
  }>): ReadonlyMap<string, MainProviderUserContentProjectionRecord> {
    const sessionId = requireIdentity(input.sessionId, 'session')
    const refsById = new Map(input.refs.map((ref) => [ref.messageId, ref] as const))
    if (refsById.size === 0) return new Map()
    const messages: MainProviderUserContentProjectionMessage[] = []
    for (const ids of chunks([...refsById.keys()])) {
      const placeholders = ids.map(() => '?').join(', ')
      const rows = this.database().prepare(`
        SELECT
          id,
          session_id AS sessionId,
          role,
          content,
          history_sequence AS historySequence
        FROM messages
        WHERE session_id = ? AND id IN (${placeholders})
      `).all(sessionId, ...ids) as StoredMessageRow[]
      messages.push(...rows)
    }
    if (messages.length !== refsById.size) {
      throw new MainProviderUserContentProjectionError(
        'message_missing',
        'Provider user-content summary projection references a missing durable message.',
      )
    }
    for (const message of messages) {
      const ref = refsById.get(message.id)
      if (!ref || ref.historySequence !== message.historySequence) {
        throw new MainProviderUserContentProjectionError(
          'message_binding_mismatch',
          `Provider user-content summary projection for message "${message.id}" has a stale history sequence.`,
        )
      }
    }
    return this.loadVerifiedForMessages(messages)
  }

  private database(): Database.Database {
    const database = this.resolveDatabase()
    if (!this.initialized.has(database as object)) {
      ensureContextCompactionSessionSchema(database)
      this.initialized.add(database as object)
    }
    return database
  }
}
