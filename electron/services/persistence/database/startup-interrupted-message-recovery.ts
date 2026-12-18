// SPDX-License-Identifier: MPL-2.0
/** One-shot Main-owned repair for assistant rows left open by a prior host. */

import type Database from 'better-sqlite3'
import { revokeMainSessionRuntimeAuthority } from '../session-runtime-authority-lifecycle'
import {
  invalidateContextCompactionCheckpointsFromSequence,
} from './context-compaction-schema'
import {
  HarnessSessionTranscriptOwnerIntegrityError,
  assertHarnessSessionTranscriptOwnerAllowsGenericDeletionInDatabase,
  assertHarnessSessionTranscriptOwnerInDatabase,
  resolveHarnessSessionTranscriptOwnerInDatabase,
} from './harness-session-transcript-owner'
import { INTERRUPTED_ASSISTANT_MESSAGE_PREDICATE } from './message-read-indexes'
import { SessionHistoryLineageIntegrityError } from './session-history-lineage'

const INTERRUPTED_TOOL_RESULT = 'Tool execution was interrupted before completion.'

type InterruptedAssistantRow = {
  id: string
  historySequence: number
  toolCalls: string | null
  metadata: string | null
}

export function parseMetadata(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null
  try {
    return JSON.parse(raw) as Record<string, unknown>
  } catch {
    return null
  }
}

export function stringifyMetadata(metadata: Record<string, unknown> | null | undefined): string | null {
  if (!metadata) return null
  try {
    return JSON.stringify(metadata)
  } catch {
    return null
  }
}

function recoverInterruptedToolCallsJson(raw: string | null): string | null {
  if (!raw) return raw
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return raw
  }
  if (!Array.isArray(parsed)) return raw
  let changed = false
  const recovered = parsed.map((candidate) => {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return candidate
    const toolCall = candidate as Record<string, unknown>
    if (toolCall.status !== 'running' && toolCall.status !== 'pending') return candidate
    changed = true
    return {
      ...toolCall,
      status: 'failed',
      result: typeof toolCall.result === 'string' && toolCall.result
        ? toolCall.result
        : INTERRUPTED_TOOL_RESULT,
    }
  })
  return changed ? JSON.stringify(recovered) : raw
}

export function recoverInterruptedMessagesAfterHostRestartInDatabase<TResult>(
  database: Database.Database,
  ports: Readonly<{
    messageSelectColumns: string
    synchronizeCompletedProjection: (
      database: Database.Database,
      sessionId: string,
    ) => unknown
    clearDurableProviderHistoryAuthority: (database: Database.Database, sessionId: string) => void
    bumpSessionHistoryRevision: (database: Database.Database, sessionId: string) => unknown
    updateSessionMessageCount: (database: Database.Database, sessionId: string, timestamp: number) => number
    recordCompletedMessage: (
      database: Database.Database,
      sessionId: string,
      messageId: string,
    ) => unknown
    buildSessionHistoryMutationResult: (
      database: Database.Database,
      sessionId: string,
      messageCount: number,
    ) => TResult
  }>,
): TResult[] {
  const sessions = database.prepare(`
    SELECT DISTINCT messages.session_id AS sessionId, sessions.id IS NULL AS ownerMissing
    FROM messages
    LEFT JOIN sessions ON sessions.id = messages.session_id
    WHERE ${INTERRUPTED_ASSISTANT_MESSAGE_PREDICATE}
    ORDER BY session_id ASC
  `).all() as Array<{ sessionId: string; ownerMissing: number }>
  const results: TResult[] = []

  for (const { sessionId, ownerMissing } of sessions) {
    try {
      if (ownerMissing) {
        throw new HarnessSessionTranscriptOwnerIntegrityError('harness_session_transcript_owner_session_missing')
      }
      const owner = resolveHarnessSessionTranscriptOwnerInDatabase(database, sessionId)
      if (owner === 'core_v1') continue
      if (owner === 'unassigned_v1') {
        assertHarnessSessionTranscriptOwnerAllowsGenericDeletionInDatabase(database, sessionId)
        continue
      }
      revokeMainSessionRuntimeAuthority(sessionId, 'messages_cleared')
      const result = database.transaction(() => {
        assertHarnessSessionTranscriptOwnerInDatabase(database, sessionId, 'legacy')
        // The rollout is authoritative for every completed item. Repair the
        // materialized projection in that direction before treating any
        // remaining incomplete row as a live overlay that may be published.
        ports.synchronizeCompletedProjection(database, sessionId)
        const rows = database.prepare(`
          SELECT ${ports.messageSelectColumns}
          FROM messages
          WHERE session_id = ? AND ${INTERRUPTED_ASSISTANT_MESSAGE_PREDICATE}
          ORDER BY history_sequence ASC, rowid ASC
        `).all(sessionId) as InterruptedAssistantRow[]
        if (rows.length === 0) return null

        ports.clearDurableProviderHistoryAuthority(database, sessionId)
        let firstChangedSequence = Number.POSITIVE_INFINITY
        for (const row of rows) {
          const parsed = parseMetadata(row.metadata)
          if (row.metadata !== null && (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))) {
            throw new SessionHistoryLineageIntegrityError(`Interrupted assistant message "${row.id}" has unreadable metadata.`)
          }
          const metadata = parsed ?? {}
          metadata.turnInterruption = {
            status: 'interrupted',
            reason: 'host_restart',
          }
          const updated = database.prepare(`
            UPDATE messages
            SET is_complete = 1, tool_calls = ?, metadata = ?
            WHERE session_id = ? AND id = ? AND history_sequence = ? AND is_complete = 0
          `).run(
            recoverInterruptedToolCallsJson(row.toolCalls),
            JSON.stringify(metadata),
            sessionId,
            row.id,
            row.historySequence,
          )
          if (updated.changes !== 1) {
            throw new Error(`Cannot recover interrupted assistant message "${row.id}".`)
          }
          ports.recordCompletedMessage(database, sessionId, row.id)
          firstChangedSequence = Math.min(firstChangedSequence, row.historySequence)
        }
        invalidateContextCompactionCheckpointsFromSequence(
          database,
          sessionId,
          firstChangedSequence,
        )
        ports.bumpSessionHistoryRevision(database, sessionId)
        const messageCount = ports.updateSessionMessageCount(database, sessionId, Date.now())
        return ports.buildSessionHistoryMutationResult(database, sessionId, messageCount)
      })()
      if (result) results.push(result)
    } catch (error) {
      console.error(`[Main] Failed to recover interrupted legacy session "${sessionId}":`, error)
    }
  }
  return results
}
