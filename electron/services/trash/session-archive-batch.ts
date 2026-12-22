// SPDX-License-Identifier: MPL-2.0
import { revokeMainSessionRuntimeAuthority } from '../persistence/session-runtime-authority-lifecycle'
import type { SessionArchiveBatchRequest, SessionArchiveBatchResult } from '@shared/chat/workbenchProtocol'
import { compactRendererSessionIndexEntry, projectSessionIndexNavigationFields } from '@shared/chat/sessionIndexProjection'
import { AGENT_TASK_METADATA_KEY } from '@shared/agents/agentTasks'
import { hasExtensionAgentProfile } from '@shared/extensions/extensionAgentSession'
import { hasSecretaryProfile } from '@shared/secretary/secretarySession'
import { loadArchiveSettings, loadConfig } from '../config/config-store'
import { getDb, isSessionTrashedMetadata } from '../persistence/database/app-database'
import { primeTranscriptOwnerSchema } from '../persistence/database/harness-session-transcript-owner'
import { patchMainSessionMetadataFieldsInDatabase } from '../persistence/database/session-metadata-write'
import { assertRendererMutableCanonicalMetadata } from '../persistence/database/session-mutation-policy'
import { projectRendererSessionHistoryMutation } from '../persistence/renderer-message-page-read-model'
import { projectRendererSessionInfo } from '../persistence/session-index-projection'
import { yieldToWorkbench } from '../session-operations/yield-to-workbench'
import { getActiveMainSessionOperationOwner } from '../session-operations/main-session-operation-admission'
import { restoreTrashedSessionRecord } from './trash-service'

type Entry = SessionArchiveBatchRequest['entries'][number]

function readEntry(value: unknown, operation: SessionArchiveBatchRequest['operation']): Entry {
  if (!value || typeof value !== 'object' || !('sessionId' in value)
      || typeof value.sessionId !== 'string' || !value.sessionId.trim()) throw new TypeError('session_archive_entry_invalid')
  const { sessionId } = value
  if ('trashItemId' in value) {
    if (operation !== 'restore' || typeof value.trashItemId !== 'string' || !value.trashItemId.trim()
        || 'expectedArchivedAt' in value) throw new TypeError('session_archive_entry_invalid')
    return { sessionId, trashItemId: value.trashItemId }
  }
  if ('expectedArchivedAt' in value) {
    if (operation !== 'restore' || typeof value.expectedArchivedAt !== 'number'
        || !Number.isFinite(value.expectedArchivedAt)) throw new TypeError('session_archive_entry_invalid')
    return { sessionId, expectedArchivedAt: value.expectedArchivedAt }
  }
  return { sessionId }
}

const skip = Symbol('archive_precondition_changed')

function changeArchiveFields(operation: SessionArchiveBatchRequest['operation'], entry: Entry, now: number, days: number | null) {
  const database = getDb()
  const { sessionId } = entry
  let lastActivityAt: number | undefined
  database.transaction(() => {
    if (operation === 'auto') {
      if (!days || getActiveMainSessionOperationOwner(sessionId) || loadConfig(['lastSessionId']).lastSessionId === sessionId) throw skip
      const activity = database.prepare(`SELECT updated_at AS updatedAt,
        (SELECT MAX(timestamp) FROM messages WHERE session_id = sessions.id) AS lastMessageAt
        FROM sessions WHERE id = ?`).get(sessionId) as { updatedAt: number; lastMessageAt: number | null } | undefined
      if (!activity) throw new Error('session_not_found')
      lastActivityAt = Math.max(activity.updatedAt, activity.lastMessageAt ?? activity.updatedAt)
      if (!Number.isFinite(lastActivityAt) || lastActivityAt >= now - days * 86_400_000) throw skip
    }
    const updatedAt = operation === 'restore'
      ? Math.max(now, Number(database.prepare('SELECT updated_at FROM sessions WHERE id = ?').pluck().get(sessionId) ?? now)) : undefined
    patchMainSessionMetadataFieldsInDatabase(database, sessionId, operation === 'restore'
      ? { remove: ['archivedAt', 'archiveReason'], updatedAt }
      : { set: { archivedAt: now, archiveReason: operation === 'auto' ? 'auto' : 'manual' } }, {
      assertCurrentMetadata(metadata) {
        assertRendererMutableCanonicalMetadata(metadata)
        if (isSessionTrashedMetadata(metadata)) throw new Error('session_trashed')
        if (entry.expectedArchivedAt !== undefined && metadata?.archivedAt !== entry.expectedArchivedAt) throw skip
        if (operation !== 'restore' && Number(metadata?.archivedAt) > 0) throw skip
        if (operation === 'auto' && (metadata?.archiveExcluded === true
            || hasExtensionAgentProfile(metadata) || hasSecretaryProfile(metadata)
            || Object.hasOwn(metadata ?? {}, AGENT_TASK_METADATA_KEY)
            || projectSessionIndexNavigationFields(metadata).sessionKind !== 'conversation')) throw skip
      },
    })
  }).immediate()
  if (operation !== 'restore') revokeMainSessionRuntimeAuthority(sessionId, 'session_archived')
  if (operation === 'auto') console.info('[Archive] 会话达到自动归档的闲置天数', { sessionId, days, lastActivityAt, archivedAt: now })
}

export async function changeSessionArchives(input: unknown): Promise<SessionArchiveBatchResult> {
  if (!input || typeof input !== 'object' || !('operation' in input) || !('entries' in input) || !Array.isArray(input.entries)
      || (input.operation !== 'archive' && input.operation !== 'restore' && input.operation !== 'auto')) {
    throw new TypeError('session_archive_batch_invalid')
  }
  const operation = input.operation
  const entries: readonly unknown[] = input.entries
  const now = Date.now()
  const days = operation === 'auto' ? loadArchiveSettings().autoArchiveDays : null
  const result: SessionArchiveBatchResult = { changedAt: now, changedIds: [], restoredSessions: [], failures: [] }
  const recoveredHistories: NonNullable<SessionArchiveBatchResult['recoveredHistories']> = []
  if (entries.length) primeTranscriptOwnerSchema(getDb())
  const handled = new Set<string>()
  for (const raw of entries) {
    // Release the event loop and any SQLite lock between independent sessions.
    if (handled.size) await yieldToWorkbench()
    try {
      const entry = readEntry(raw, operation)
      if (handled.has(entry.sessionId)) continue
      handled.add(entry.sessionId)
      if (entry.trashItemId !== undefined) {
        const restored = await restoreTrashedSessionRecord(entry.trashItemId, { sessionId: entry.sessionId, restoredAt: now }, (session, history) => ({
          index: hasExtensionAgentProfile(session.metadata) || Object.hasOwn(session.metadata ?? {}, AGENT_TASK_METADATA_KEY)
            ? undefined : compactRendererSessionIndexEntry(projectRendererSessionInfo(session)),
          history: history ? projectRendererSessionHistoryMutation(history) : undefined,
        }))
        if (restored.history) recoveredHistories.push(restored.history)
        if (restored.index) result.restoredSessions.push(restored.index)
      } else {
        changeArchiveFields(operation, entry, now, days)
      }
      result.changedIds.push(entry.sessionId)
    } catch (error) {
      if (error === skip) continue
      const sessionId = raw && typeof raw === 'object' && 'sessionId' in raw && typeof raw.sessionId === 'string' ? raw.sessionId : ''
      result.failures.push({ sessionId, message: error instanceof Error ? error.message : String(error) })
    }
  }
  return recoveredHistories.length ? { ...result, recoveredHistories } : result
}
