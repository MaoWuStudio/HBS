// SPDX-License-Identifier: MPL-2.0
import { ensureHbsHarnessCoreStorageSchema, recordCommittedCoreSave } from './hbs-harness-storage-schema'
import { encodeStoredSamplingCheckpoint, restoreArchivedSamplingCheckpoints } from './hbs-sampling-checkpoint-storage'
import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { decodeHarnessSessionSnapshotBoundary, planHarnessSessionRevert, type HarnessSessionSnapshot } from '@hongbaoshu/harness-core'
import type {
  BeginSessionHistoryRewindRequest,
  DeleteSessionHistoryRewindArchiveRequest,
  SessionHistoryRewindArchivePage,
  SessionHistoryRewindArchivePageRequest,
  SessionHistoryRewindMutationResult,
  SessionHistoryRewindReadResult,
  UndoSessionHistoryRewindRequest,
} from '@shared/chat/chatHistoryRewind'
import { RENDERER_MESSAGE_PAGE_SIZE } from '@shared/chat/rendererMessagePage'
import {
  bumpSessionHistoryRevision,
  clearDurableProviderHistoryAuthorityForMutation,
  getDb,
  getMessagePageFromDatabase,
  getSessionByIdFromDatabase,
  truncateSessionMessagesFrom,
  type DbMessage,
} from './app-database'
import { requireContextCompactionSessionHistoryState, invalidateContextCompactionCheckpointsFromSequence } from './context-compaction-schema'
import { resolveHarnessSessionTranscriptOwnerInDatabase } from './harness-session-transcript-owner'
import { inspectOrdinaryChatSessionAdmissibilityInDatabase } from './ordinary-chat-session-admissibility'
import { updateSessionMessageCountAfterHistoryMutation } from './product-visible-message-count'
import { HbsHarnessStorage, prepareCommittedHistoryRead, readCoreHistoryRewriteSource, readCoreHistoryToolCalls, restoreHbsHarnessCoreHistoryFromArchiveInDatabase } from './hbs-harness-storage'
import { decodeHarnessMessageFromHbsDbMessage } from './hbs-harness-message-codec'
import { projectHarnessCoreTurnErrorsForRenderer, readHbsHarnessCoreSessionCommitInDatabase } from './hbs-harness-core-session-history-read'
import { paginateRendererMessages, projectHarnessCoreContextCheckpointsForRenderer, projectHarnessCoreTranscriptForRenderer } from './harness-core-message-renderer-projection'
import { projectRendererMessagePage, projectRendererSessionHistoryMutationWithSession } from '../renderer-message-page-read-model'
import { tryAcquireMainSessionOperation } from '../../session-operations/main-session-operation-admission'
import { revokeMainSessionRuntimeAuthority } from '../session-runtime-authority-lifecycle'
import {
  forkSessionHistoryRollout,
  getSessionHistoryLineageHead,
  materializeSessionHistoryRollout,
  pruneUnreferencedSessionHistory,
  rebuildCompletedMessageProjectionFromCurrentRollout,
} from './session-history-lineage'
import { ensureSessionHistoryLineageSchema, RECOVERABLE_REWIND_PREDICATE, SESSION_HISTORY_REWINDS_TABLE } from './session-history-lineage-schema'
import {
  readPendingSessionHistoryRewind,
  readSessionHistoryRewindRecord,
  readSessionHistoryRewindRequest,
  readSessionHistoryRewindStatusInDatabase,
  SessionHistoryRewindError,
  type SessionHistoryRewindRecord,
} from './session-history-rewind-state'
import { captureLegacyHistoryRewindAuxiliary, restoreLegacyHistoryRewindAuxiliary } from './session-history-rewind-legacy-auxiliary'
import { clearAgentExecutionSourceRevocationIfRestored } from './session-async-state-store'

function requireOrdinarySession(database: Database.Database, sessionId: string): void {
  const admission = inspectOrdinaryChatSessionAdmissibilityInDatabase(database, sessionId)
  if (admission.status === 'missing' || admission.status === 'trashed') throw new SessionHistoryRewindError('not_found', 'The session is unavailable.')
  if (admission.status !== 'admissible') throw new SessionHistoryRewindError('not_editable', 'This session is owned by another workflow.')
}

function withHistoryMutation<T>(sessionId: string, work: (
  database: Database.Database, retain: (snapshot: HarnessSessionSnapshot) => void,
) => T): T {
  const admission = tryAcquireMainSessionOperation({ sessionId, owner: 'history_mutation' })
  if (!admission.ok) throw new SessionHistoryRewindError('busy', 'Wait for the current session operation to finish before editing its history.')
  try {
    const database = getDb()
    const outermost = !database.inTransaction
    let checkedCore = false
    let publish: (() => void) | undefined
    const result = database.transaction(() => {
      requireOrdinarySession(database, sessionId)
      ensureSessionHistoryLineageSchema(database)
      checkedCore = resolveHarnessSessionTranscriptOwnerInDatabase(database, sessionId) === 'core_v1'
      if (checkedCore) ensureHbsHarnessCoreStorageSchema(database, sessionId)
      return work(database, snapshot => {
        if (outermost) publish = prepareCommittedHistoryRead(database, snapshot)
      })
    }).immediate()
    if (outermost && checkedCore) recordCommittedCoreSave(database)
    publish?.()
    return result
  } finally {
    admission.lease.release()
  }
}

function requireRevision(database: Database.Database, sessionId: string, expected: number): void {
  if (requireContextCompactionSessionHistoryState(database, sessionId).revision !== expected) {
    throw new SessionHistoryRewindError('conflict', 'The session history changed. Reload it before editing.')
  }
}

function requirePendingHead(database: Database.Database, record: SessionHistoryRewindRecord): void {
  if (getSessionHistoryLineageHead(database, record.sessionId).rolloutId !== record.rewoundRolloutId) {
    throw new SessionHistoryRewindError('conflict', 'Another history operation replaced this edit rewind. Its archived history has been retained.')
  }
}

function requireIdleHistory(database: Database.Database, sessionId: string): void {
  if (database.prepare('SELECT 1 FROM messages WHERE session_id = ? AND COALESCE(is_complete, 0) = 0 LIMIT 1').get(sessionId)) {
    throw new SessionHistoryRewindError('busy', 'The session still has an unfinished message.')
  }
  if (resolveHarnessSessionTranscriptOwnerInDatabase(database, sessionId) === 'core_v1') {
    if (database.prepare("SELECT 1 FROM hbs_harness_core_turns WHERE session_id = ? AND status = 'running' LIMIT 1").get(sessionId)) {
      throw new SessionHistoryRewindError('busy', 'The session still has a running turn.')
    }
  }
}

function mutation(database: Database.Database, sessionId: string): SessionHistoryRewindMutationResult {
  const owner = resolveHarnessSessionTranscriptOwnerInDatabase(database, sessionId)
  if (owner === 'core_v1') {
    const commit = readHbsHarnessCoreSessionCommitInDatabase(database, sessionId)
    return { ...projectRendererSessionHistoryMutationWithSession(commit),
      rewindStatus: commit.messagePage.rewindStatus ?? readSessionHistoryRewindStatusInDatabase(database, sessionId) }
  }
  const session = getSessionByIdFromDatabase(database, sessionId)
  if (!session) throw new SessionHistoryRewindError('not_found', 'The session is unavailable.')
  const messagePage = getMessagePageFromDatabase(database, { sessionId, limit: RENDERER_MESSAGE_PAGE_SIZE })
  return {
    ...projectRendererSessionHistoryMutationWithSession({ sessionId, session, messagePage, messageCount: session.messageCount, historyRevision: messagePage.historyRevision }),
    rewindStatus: readSessionHistoryRewindStatusInDatabase(database, sessionId),
  }
}

function originalRewindId(database: Database.Database, record: SessionHistoryRewindRecord): string {
  if (!record.originalRewindId) return record.rewindId
  const original = readSessionHistoryRewindRecord(database, record.sessionId, record.originalRewindId)
  if (!original) throw new SessionHistoryRewindError('unavailable', 'The original rewind recovery metadata is unavailable.')
  return original.rewindId
}

function readAuxiliary(database: Database.Database, record: SessionHistoryRewindRecord): { coreState?: unknown; legacyState?: unknown } {
  const json = database.prepare(`SELECT auxiliary_json FROM ${SESSION_HISTORY_REWINDS_TABLE}
    WHERE session_id = ? AND rewind_id = ?`).pluck().get(record.sessionId, originalRewindId(database, record))
  if (typeof json !== 'string') throw new SessionHistoryRewindError('unavailable', 'The original rewind recovery metadata is unavailable.')
  const parsed: unknown = JSON.parse(json)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !('schemaVersion' in parsed) || parsed.schemaVersion !== 1) {
    throw new SessionHistoryRewindError('unavailable', 'Rewind recovery metadata uses an unsupported format. History has been retained.')
  }
  return parsed as { coreState?: unknown; legacyState?: unknown }
}

type HistoryMessageBoundary = Pick<DbMessage, 'id' | 'role'> & { historySequence: number }

/**
 * Moves `target` and everything after it out of the current history into a
 * pending archive. `scope: 'turns'` is the W18 edit-and-send replacement: only
 * work started by the archived Core turns is retired, earlier turns' work keeps running.
 */
function archiveFromUserMessage(database: Database.Database, input: Readonly<{
  sessionId: string
  requestId: string
  userMessageId: string
  pending: SessionHistoryRewindRecord | null
  sourceHistoryRevision: number
  scope: 'session' | 'turns'
}>, retain: (snapshot: HarnessSessionSnapshot) => void): void {
  const { sessionId, pending } = input
  const owner = resolveHarnessSessionTranscriptOwnerInDatabase(database, sessionId)
  const legacyMessages = owner === 'legacy' ? materializeSessionHistoryRollout(database, { sessionId }) : undefined
  if (legacyMessages) rebuildCompletedMessageProjectionFromCurrentRollout(database, sessionId, legacyMessages)
  const latest = input.scope === 'turns'
  const target = database.prepare(`SELECT id, role, history_sequence AS historySequence FROM messages WHERE session_id = ?
    AND ${latest ? "role = 'user' ORDER BY history_sequence DESC LIMIT 1" : 'id = ?'}`)
    .get(sessionId, ...(latest ? [] : [input.userMessageId])) as HistoryMessageBoundary | undefined
  if (target?.role !== 'user' || target.id !== input.userMessageId) {
    throw new SessionHistoryRewindError('not_editable', input.scope === 'turns'
      ? 'Only the latest user message can be edited.' : 'Only a user message in the current history can be edited.')
  }
  const head = getSessionHistoryLineageHead(database, sessionId)
  const sourcePosition = pending
    ? { rolloutId: pending.sourceRolloutId, endOrdinalExclusive: pending.sourceEndOrdinalExclusive }
    : { rolloutId: head.rolloutId, endOrdinalExclusive: head.endOrdinalExclusive }
  const removedUsers = database.prepare("SELECT count(*) FROM messages WHERE session_id = ? AND role = 'user' AND history_sequence >= ?")
    .pluck().get(sessionId, target.historySequence) as number
  const archivedTurnCount = (pending?.archivedTurnCount ?? 0) + removedUsers
  const prefixAnchorMessageId = database.prepare("SELECT id FROM messages WHERE session_id = ? AND role <> 'tool' AND history_sequence < ? ORDER BY history_sequence DESC LIMIT 1")
    .pluck().get(sessionId, target.historySequence) ?? null
  const sourceCore = owner === 'core_v1' ? readCoreHistoryRewriteSource(database, sessionId) : null
  const timestamp = Math.max(Date.now(), sourceCore?.updatedAt ?? 0)
  let auxiliaryJson: string | null = null
  if (!pending && sourceCore) {
    const { messages: _messages, ...coreState } = sourceCore
    // Messages stay solely in immutable lineage. Only Core's execution graph
    // and checkpoint/header metadata need a rewind recovery reference.
    const turns = coreState.turns.map(turn => turn.samplingCheckpoint
      ? { ...turn, samplingCheckpoint: JSON.parse(encodeStoredSamplingCheckpoint(turn.samplingCheckpoint).json) as unknown }
      : turn)
    auxiliaryJson = JSON.stringify({ schemaVersion: 1, coreState: { ...coreState, turns } })
  } else if (!pending && legacyMessages) {
    auxiliaryJson = JSON.stringify({ schemaVersion: 1, legacyState: captureLegacyHistoryRewindAuxiliary(database, { sessionId, messages: legacyMessages as DbMessage[] }) })
  }
  if (pending) {
    // Retain the original undo destination without copying its execution graph into JS.
    const available = database.prepare(`SELECT 1 FROM ${SESSION_HISTORY_REWINDS_TABLE}
      INDEXED BY idx_session_history_rewinds_recoverable WHERE session_id=? AND rewind_id=? AND ${RECOVERABLE_REWIND_PREDICATE}`)
      .pluck().get(sessionId, originalRewindId(database, pending))
    if (available !== 1) throw new SessionHistoryRewindError('unavailable', 'The original rewind recovery metadata is unavailable.')
    database.prepare(`UPDATE ${SESSION_HISTORY_REWINDS_TABLE} SET status = 'superseded' WHERE rewind_id = ? AND status = 'pending'`).run(pending.rewindId)
  }
  if (owner === 'legacy') {
    truncateSessionMessagesFrom({ sessionId, messageId: target.id, timestamp }, legacyMessages?.at(-1)?.historySequence)
  } else if (owner === 'core_v1' && sourceCore) {
    const plan = planHarnessSessionRevert({ snapshot: sourceCore, boundaryMessageId: target.id, updatedAt: timestamp, signal: new AbortController().signal })
    if (input.scope === 'turns') {
      const keptTurns = new Set(plan.snapshot.turns.map((turn) => turn.id))
      const keptMessages = new Set(plan.snapshot.messages.map((message) => message.id))
      const archivedMessages = sourceCore.messages.filter((message) => !keptMessages.has(message.id))
      const archivedToolCallIds = [...new Set(archivedMessages.flatMap((message) => [
        ...(readCoreHistoryToolCalls(message)?.map((call) => call.id) ?? []),
        ...(message.toolResult ? [message.toolResult.callId] : []),
      ]))]
      revokeMainSessionRuntimeAuthority(sessionId, 'history_rewound', {
        archivedTurnIds: sourceCore.turns.filter((turn) => !keptTurns.has(turn.id)).map((turn) => turn.id),
        archivedMessageIds: archivedMessages.map((message) => message.id),
        archivedToolCallIds,
      })
    } else {
      revokeMainSessionRuntimeAuthority(sessionId, 'messages_cleared')
    }
    new HbsHarnessStorage({ resolveDatabase: getDb, saveOperationOwner: 'history_mutation' }).rewriteSessionHistoryTransaction(plan, sourceCore)
    retain(plan.snapshot)
  } else {
    throw new SessionHistoryRewindError('not_editable', 'This session does not have an initialized user transcript.')
  }
  const rewound = getSessionHistoryLineageHead(database, sessionId)
  database.prepare(`
    INSERT INTO ${SESSION_HISTORY_REWINDS_TABLE} (
      rewind_id, session_id, request_id, schema_version, status, original_rewind_id,
      source_rollout_id, source_end_ordinal_exclusive, source_history_revision,
      rewound_rollout_id, boundary_message_id, boundary_history_sequence,
      prefix_anchor_message_id, archived_turn_count, created_at, auxiliary_json
    ) VALUES (?, ?, ?, 1, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(randomUUID(), sessionId, input.requestId, pending ? pending.originalRewindId ?? pending.rewindId : null,
    sourcePosition.rolloutId, sourcePosition.endOrdinalExclusive, input.sourceHistoryRevision,
    rewound.rolloutId, target.id, target.historySequence, prefixAnchorMessageId, archivedTurnCount, timestamp, auxiliaryJson)
}

/** Puts a pending archive back as the current history. */
function undoRewind(database: Database.Database, record: SessionHistoryRewindRecord, scope: 'session' | 'turns'): void {
  const auxiliary = readAuxiliary(database, record)
  const timestamp = Date.now()
  const historyBase = { rolloutId: record.sourceRolloutId, endOrdinalExclusive: record.sourceEndOrdinalExclusive }
  // Restoring a never-admitted replacement retires nothing further: its own turns stopped when it was archived.
  if (scope === 'turns') revokeMainSessionRuntimeAuthority(record.sessionId, 'history_rewound', [])
  else revokeMainSessionRuntimeAuthority(record.sessionId, 'messages_cleared')
  if (resolveHarnessSessionTranscriptOwnerInDatabase(database, record.sessionId) === 'core_v1') {
    const restored = restoreHbsHarnessCoreHistoryFromArchiveInDatabase(database, { sessionId: record.sessionId, historyBase, sourceState: auxiliary.coreState, boundaryMessageId: record.boundaryMessageId, timestamp })
    clearAgentExecutionSourceRevocationIfRestored(
      database,
      record.sessionId,
      new Set(restored.turns.map(turn => turn.id)),
      new Set(restored.messages.map(message => message.id)),
    )
  } else {
    forkSessionHistoryRollout(database, { sessionId: record.sessionId, historyBase, operation: 'revert', boundaryMessageId: record.boundaryMessageId, now: timestamp })
    clearDurableProviderHistoryAuthorityForMutation(database, record.sessionId)
    rebuildCompletedMessageProjectionFromCurrentRollout(database, record.sessionId)
    invalidateContextCompactionCheckpointsFromSequence(database, record.sessionId, 1)
    bumpSessionHistoryRevision(database, record.sessionId)
    updateSessionMessageCountAfterHistoryMutation(database, record.sessionId, timestamp)
    if (auxiliary.legacyState !== undefined) restoreLegacyHistoryRewindAuxiliary(database, { sessionId: record.sessionId, state: auxiliary.legacyState })
  }
  database.prepare(`UPDATE ${SESSION_HISTORY_REWINDS_TABLE} SET status = 'undone' WHERE session_id = ? AND rewind_id = ?`).run(record.sessionId, record.rewindId)
}

/** Expanding an existing rewind retains the first complete branch as the sole undo destination. */
export function beginSessionHistoryRewind(input: BeginSessionHistoryRewindRequest): SessionHistoryRewindMutationResult {
  return withHistoryMutation(input.sessionId, (database, retain) => {
    const replay = readSessionHistoryRewindRequest(database, input.sessionId, input.requestId)
    if (replay) {
      if (replay.boundaryMessageId !== input.userMessageId) throw new SessionHistoryRewindError('conflict', 'This rewind request id was already used for another message.')
      return mutation(database, input.sessionId)
    }
    requireRevision(database, input.sessionId, input.expectedHistoryRevision)
    requireIdleHistory(database, input.sessionId)
    const pending = readPendingSessionHistoryRewind(database, input.sessionId)
    if (pending) requirePendingHead(database, pending)
    archiveFromUserMessage(database, { sessionId: input.sessionId, requestId: input.requestId, userMessageId: input.userMessageId, pending,
      sourceHistoryRevision: pending?.sourceHistoryRevision ?? input.expectedHistoryRevision, scope: 'session' }, retain)
    return mutation(database, input.sessionId)
  })
}

/**
 * W18 edit-and-send. The pending-message owner calls this right before it
 * dispatches the replacement; admitting that replacement commits the archive.
 * Only the latest user turn can be replaced.
 */
export function replaceLatestSessionUserTurn(input: Readonly<{ sessionId: string; userMessageId: string }>): SessionHistoryRewindMutationResult {
  return withHistoryMutation(input.sessionId, (database, retain) => {
    const pending = readPendingSessionHistoryRewind(database, input.sessionId)
    if (pending) {
      // A restart between archiving and admission leaves this same replacement pending.
      if (pending.boundaryMessageId !== input.userMessageId) throw new SessionHistoryRewindError('conflict', 'Another edit of this session has not been sent yet.')
      requirePendingHead(database, pending)
      return mutation(database, input.sessionId)
    }
    requireIdleHistory(database, input.sessionId)
    archiveFromUserMessage(database, { sessionId: input.sessionId, requestId: `replace:${randomUUID()}`, userMessageId: input.userMessageId, pending: null,
      sourceHistoryRevision: requireContextCompactionSessionHistoryState(database, input.sessionId).revision, scope: 'turns' }, retain)
    return mutation(database, input.sessionId)
  })
}

/** Puts back a replaced turn whose replacement was never admitted; null when nothing is pending for it. */
export function restoreReplacedSessionUserTurn(input: Readonly<{ sessionId: string; userMessageId: string }>): SessionHistoryRewindMutationResult | null {
  return withHistoryMutation(input.sessionId, (database) => {
    const pending = readPendingSessionHistoryRewind(database, input.sessionId)
    if (!pending || pending.boundaryMessageId !== input.userMessageId) return null
    requirePendingHead(database, pending)
    requireIdleHistory(database, input.sessionId)
    undoRewind(database, pending, 'turns')
    return mutation(database, input.sessionId)
  })
}

export function undoSessionHistoryRewind(input: UndoSessionHistoryRewindRequest): SessionHistoryRewindMutationResult {
  return withHistoryMutation(input.sessionId, (database) => {
    const record = readSessionHistoryRewindRecord(database, input.sessionId, input.rewindId)
    if (!record) throw new SessionHistoryRewindError('not_found', 'This edit rewind was not found.')
    if (record.status === 'undone') return mutation(database, input.sessionId)
    if (record.status !== 'pending') throw new SessionHistoryRewindError('conflict', 'This edit rewind can no longer be undone.')
    requireRevision(database, input.sessionId, input.expectedHistoryRevision)
    requirePendingHead(database, record)
    requireIdleHistory(database, input.sessionId)
    undoRewind(database, record, 'session')
    return mutation(database, input.sessionId)
  })
}

/**
 * W19: deletes one replaced version for good. Only the archived tail goes; the
 * prefix it shares with the current history, and anything a branch borrowed, stays.
 */
export function deleteSessionHistoryRewindArchive(input: DeleteSessionHistoryRewindArchiveRequest): SessionHistoryRewindReadResult {
  return withHistoryMutation(input.sessionId, (database) => {
    const record = readSessionHistoryRewindRecord(database, input.sessionId, input.rewindId)
    if (!record) throw new SessionHistoryRewindError('not_found', 'This version was not found.')
    if (record.status !== 'committed') throw new SessionHistoryRewindError('conflict', 'Only a replaced version can be deleted.')
    // Earlier versions stay listed under the message that now stands where this one was replaced.
    if (record.committedMessageId) {
      database.prepare(`
        UPDATE ${SESSION_HISTORY_REWINDS_TABLE} SET committed_message_id = ?
        WHERE session_id = ? AND status = 'committed' AND committed_message_id = ?
      `).run(record.committedMessageId, input.sessionId, record.boundaryMessageId)
    }
    // A superseded record shares this version's source and would otherwise keep it alive.
    database.prepare(`
      DELETE FROM ${SESSION_HISTORY_REWINDS_TABLE}
      WHERE session_id = ? AND (rewind_id = ? OR (status = 'superseded' AND source_rollout_id = ? AND source_end_ordinal_exclusive = ?))
    `).run(input.sessionId, record.rewindId, record.sourceRolloutId, record.sourceEndOrdinalExclusive)
    pruneUnreferencedSessionHistory(database, input.sessionId)
    return {
      sessionId: input.sessionId,
      historyRevision: requireContextCompactionSessionHistoryState(database, input.sessionId).revision,
      rewindStatus: readSessionHistoryRewindStatusInDatabase(database, input.sessionId),
    }
  })
}

export function getSessionHistoryRewindStatus(sessionId: string): SessionHistoryRewindReadResult {
  const database = getDb()
  return database.transaction(() => {
    requireOrdinarySession(database, sessionId)
    return { sessionId, historyRevision: requireContextCompactionSessionHistoryState(database, sessionId).revision, rewindStatus: readSessionHistoryRewindStatusInDatabase(database, sessionId) }
  })()
}

export function loadSessionHistoryRewindArchivePage(input: SessionHistoryRewindArchivePageRequest): SessionHistoryRewindArchivePage {
  const database = getDb()
  return database.transaction(() => {
    requireOrdinarySession(database, input.sessionId)
    const record = readSessionHistoryRewindRecord(database, input.sessionId, input.rewindId)
    if (!record) throw new SessionHistoryRewindError('not_found', 'The archived rewind history was not found.')
    const rows = materializeSessionHistoryRollout(database, { sessionId: input.sessionId, rolloutId: record.sourceRolloutId, endOrdinalExclusive: record.sourceEndOrdinalExclusive }) as DbMessage[]
    const auxiliary = readAuxiliary(database, record)
    let visibleRows = rows
    if (auxiliary.coreState) {
      const snapshot = decodeHarnessSessionSnapshotBoundary({
        ...restoreArchivedSamplingCheckpoints(auxiliary.coreState, rows),
        messages: rows.map((row) => decodeHarnessMessageFromHbsDbMessage(row)),
      })
      visibleRows = projectHarnessCoreContextCheckpointsForRenderer(
        projectHarnessCoreTurnErrorsForRenderer(projectHarnessCoreTranscriptForRenderer(input.sessionId, rows), snapshot.messages, snapshot.turns),
        snapshot.messages, snapshot.contextCheckpoints,
      )
    }
    const archived = visibleRows.filter((message) => message.historySequence! >= record.boundaryHistorySequence)
    const messagePage = paginateRendererMessages({ messages: archived, historyRevision: record.sourceHistoryRevision, limit: RENDERER_MESSAGE_PAGE_SIZE, beforeMessageId: input.beforeMessageId ?? null })
    return { sessionId: input.sessionId, rewindId: input.rewindId, messagePage: projectRendererMessagePage(input.sessionId, messagePage) }
  })()
}
