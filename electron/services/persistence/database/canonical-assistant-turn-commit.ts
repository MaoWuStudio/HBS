// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'

import type Database from 'better-sqlite3'

import type { ProviderHistorySegment } from '@shared/chat/workbenchMessageProtocol'
import { RENDERER_MESSAGE_PAGE_SIZE } from '@shared/chat/rendererMessagePage'
import type { ChatMessageToolCall } from '../../ai/types'
import { assertAssistantPartialTakeoverIsMonotonic } from './assistant-partial-takeover-validation'
import {
  bumpSessionHistoryRevision,
  getDb,
  getMessagePageFromDatabase,
  getSessionById,
  isSessionTrashedMetadata,
  type DbSession,
  type DbSessionHistoryMutationResult,
} from './app-database'
import {
  invalidateContextCompactionCheckpointsFromSequence,
  requireContextCompactionSessionHistoryState,
} from './context-compaction-schema'
import {
  appendSessionHistoryMessageSnapshot,
  getSessionHistoryLineageHead,
  rebuildCompletedMessageProjectionFromCurrentRollout,
} from './session-history-lineage'
import { assertHarnessSessionTranscriptOwnerInDatabase } from './harness-session-transcript-owner'
import { updateSessionMessageCountAfterHistoryMutation } from './product-visible-message-count'

export type CanonicalAssistantTurnSettlement = 'normal' | 'error' | 'cancel'

export interface CanonicalAssistantTurnTerminalCommitInput {
  readonly sessionId: string
  readonly assistantMessageId: string
  readonly settlement: CanonicalAssistantTurnSettlement
  readonly content: string
  readonly thinking?: string | null
  readonly timestamp: number
  readonly requestId?: string
  readonly userMessageId?: string
  readonly reason?: string
  readonly backendType?: string | null
  readonly modelId?: string | null
  readonly modelLabel?: string | null
  readonly providerLabel?: string | null
  readonly agentName?: string | null
  readonly segments?: readonly ProviderHistorySegment[]
  readonly toolCalls?: readonly ChatMessageToolCall[]
  /** Main-collected normalized Provider metadata (for example finishReason). */
  readonly metadata?: Readonly<Record<string, unknown>>
  /** Required for an error settlement and persisted verbatim as JSON data. */
  readonly turnError?: Readonly<Record<string, unknown>>
}

export interface CanonicalAssistantTurnTerminalCommitResult
extends DbSessionHistoryMutationResult {
  readonly status: 'inserted' | 'completed_existing' | 'replayed'
  readonly assistantMessageId: string
  readonly settlement: CanonicalAssistantTurnSettlement
  readonly session: DbSession
}

export class CanonicalAssistantTurnCommitError extends Error {
  constructor(
    readonly code:
      | 'assistant_turn_terminal_replay_diverged'
      | 'assistant_turn_terminal_invalid_input'
      | 'assistant_turn_terminal_role_mismatch'
      | 'assistant_turn_terminal_session_missing'
      | 'assistant_turn_terminal_session_trashed',
  ) {
    super(code)
    this.name = 'CanonicalAssistantTurnCommitError'
  }
}

type PersistedAssistantRow = {
  id: string
  sessionId: string
  role: string
  content: string
  backendType: string | null
  modelId: string | null
  modelLabel: string | null
  providerLabel: string | null
  thinking: string | null
  timestamp: number
  historySequence: number
  isComplete: number
  agentName: string | null
  segments: string | null
  toolCalls: string | null
  attachments: string | null
  metadata: string | null
}

type CanonicalAssistantRow = Omit<PersistedAssistantRow, 'historySequence' | 'isComplete'> & {
  historySequence: number
  isComplete: 1
}

function normalizedIdentity(value: unknown): string {
  if (typeof value !== 'string') {
    throw new CanonicalAssistantTurnCommitError('assistant_turn_terminal_invalid_input')
  }
  const normalized = value.trim()
  if (
    !normalized
    || normalized !== value
    || Buffer.byteLength(normalized, 'utf8') > 512
    || /[\0\r\n]/u.test(normalized)
  ) {
    throw new CanonicalAssistantTurnCommitError('assistant_turn_terminal_invalid_input')
  }
  return normalized
}

function normalizedOptionalIdentity(value: unknown): string | undefined {
  if (value === undefined) return undefined
  return normalizedIdentity(value)
}

function normalizedTimestamp(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new CanonicalAssistantTurnCommitError('assistant_turn_terminal_invalid_input')
  }
  return Math.floor(value)
}

function parseMetadata(raw: string | null): Record<string, unknown> {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('metadata_not_record')
    }
    return { ...(parsed as Record<string, unknown>) }
  } catch {
    throw new CanonicalAssistantTurnCommitError('assistant_turn_terminal_replay_diverged')
  }
}

function jsonRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new CanonicalAssistantTurnCommitError('assistant_turn_terminal_invalid_input')
  }
  try {
    const serialized = JSON.stringify(value)
    const parsed = serialized ? JSON.parse(serialized) as unknown : null
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('json_record_invalid')
    }
    return parsed as Record<string, unknown>
  } catch {
    throw new CanonicalAssistantTurnCommitError('assistant_turn_terminal_invalid_input')
  }
}

function serializedArray(
  value: readonly unknown[] | undefined,
  fallback: string | null,
): string | null {
  if (value === undefined) return fallback
  try {
    return JSON.stringify(value)
  } catch {
    throw new CanonicalAssistantTurnCommitError('assistant_turn_terminal_invalid_input')
  }
}

function readAssistantRow(
  database: Database.Database,
  sessionId: string,
  messageId: string,
): PersistedAssistantRow | undefined {
  return database.prepare(`
    SELECT
      id,
      session_id AS sessionId,
      role,
      content,
      backend_type AS backendType,
      model_id AS modelId,
      model_label AS modelLabel,
      provider_label AS providerLabel,
      thinking,
      timestamp,
      history_sequence AS historySequence,
      is_complete AS isComplete,
      agent_name AS agentName,
      segments,
      tool_calls AS toolCalls,
      attachments,
      metadata
    FROM messages
    WHERE session_id = ? AND id = ?
    LIMIT 1
  `).get(sessionId, messageId) as PersistedAssistantRow | undefined
}

function requireAdmissibleSession(sessionId: string): void {
  const session = getSessionById(sessionId)
  if (!session) {
    throw new CanonicalAssistantTurnCommitError('assistant_turn_terminal_session_missing')
  }
  if (isSessionTrashedMetadata(session.metadata)) {
    throw new CanonicalAssistantTurnCommitError('assistant_turn_terminal_session_trashed')
  }
}

function buildMetadata(
  input: CanonicalAssistantTurnTerminalCommitInput,
  assistantMessageId: string,
  timestamp: number,
): string {
  const terminalMetadata = input.metadata === undefined ? {} : jsonRecord(input.metadata)
  if (
    Object.prototype.hasOwnProperty.call(terminalMetadata, 'turnSettlement')
    || Object.prototype.hasOwnProperty.call(terminalMetadata, 'turnError')
  ) {
    throw new CanonicalAssistantTurnCommitError('assistant_turn_terminal_invalid_input')
  }
  const terminalMetadataJson = JSON.stringify(terminalMetadata)
  const metadata = { ...terminalMetadata }
  const requestId = normalizedOptionalIdentity(input.requestId)
  const userMessageId = normalizedOptionalIdentity(input.userMessageId)
  const reason = input.reason?.trim()
  if (input.reason !== undefined && !reason) {
    throw new CanonicalAssistantTurnCommitError('assistant_turn_terminal_invalid_input')
  }
  metadata.turnSettlement = {
    version: 1,
    status: input.settlement,
    assistantMessageId,
    settledAt: timestamp,
    metadataDigest: `sha256:${createHash('sha256').update(terminalMetadataJson).digest('hex')}`,
    ...(requestId ? { requestId } : {}),
    ...(userMessageId ? { userMessageId } : {}),
    ...(reason ? { reason } : {}),
  }
  if (input.settlement === 'error') {
    metadata.turnError = jsonRecord(input.turnError)
  } else {
    delete metadata.turnError
  }
  try {
    return JSON.stringify(metadata)
  } catch {
    throw new CanonicalAssistantTurnCommitError('assistant_turn_terminal_invalid_input')
  }
}

function canonicalRow(
  input: CanonicalAssistantTurnTerminalCommitInput,
  existing: PersistedAssistantRow | undefined,
  sessionId: string,
  assistantMessageId: string,
  historySequence: number,
): CanonicalAssistantRow {
  if (typeof input.content !== 'string') {
    throw new CanonicalAssistantTurnCommitError('assistant_turn_terminal_invalid_input')
  }
  if (!['normal', 'error', 'cancel'].includes(input.settlement)) {
    throw new CanonicalAssistantTurnCommitError('assistant_turn_terminal_invalid_input')
  }
  const timestamp = normalizedTimestamp(input.timestamp)
  return {
    id: assistantMessageId,
    sessionId,
    role: 'assistant',
    content: input.content,
    backendType: input.backendType === undefined ? existing?.backendType ?? null : input.backendType,
    modelId: input.modelId === undefined ? existing?.modelId ?? null : input.modelId,
    modelLabel: input.modelLabel === undefined ? existing?.modelLabel ?? null : input.modelLabel,
    providerLabel: input.providerLabel === undefined ? existing?.providerLabel ?? null : input.providerLabel,
    thinking: input.thinking === undefined ? existing?.thinking ?? null : input.thinking,
    timestamp,
    historySequence,
    isComplete: 1,
    agentName: input.agentName === undefined ? existing?.agentName ?? null : input.agentName,
    segments: serializedArray(input.segments, existing?.segments ?? null),
    toolCalls: serializedArray(input.toolCalls, existing?.toolCalls ?? null),
    attachments: null,
    metadata: buildMetadata(input, assistantMessageId, timestamp),
  }
}

function isExactReplay(
  existing: PersistedAssistantRow,
  candidate: CanonicalAssistantRow,
): boolean {
  return existing.id === candidate.id
    && existing.sessionId === candidate.sessionId
    && existing.role === candidate.role
    && existing.content === candidate.content
    && existing.backendType === candidate.backendType
    && existing.modelId === candidate.modelId
    && existing.modelLabel === candidate.modelLabel
    && existing.providerLabel === candidate.providerLabel
    && existing.thinking === candidate.thinking
    && existing.timestamp === candidate.timestamp
    && existing.historySequence === candidate.historySequence
    && existing.isComplete === candidate.isComplete
    && existing.agentName === candidate.agentName
    && existing.segments === candidate.segments
    && existing.toolCalls === candidate.toolCalls
    && existing.attachments === candidate.attachments
    && existing.metadata === candidate.metadata
}

function replayDiverged(): never {
  throw new CanonicalAssistantTurnCommitError('assistant_turn_terminal_replay_diverged')
}

function buildResult(
  database: Database.Database,
  input: CanonicalAssistantTurnTerminalCommitInput,
  sessionId: string,
  assistantMessageId: string,
  status: CanonicalAssistantTurnTerminalCommitResult['status'],
  messageCount: number,
): CanonicalAssistantTurnTerminalCommitResult {
  const state = requireContextCompactionSessionHistoryState(database, sessionId)
  const session = getSessionById(sessionId)
  if (!session) {
    throw new CanonicalAssistantTurnCommitError('assistant_turn_terminal_session_missing')
  }
  return {
    status,
    assistantMessageId,
    settlement: input.settlement,
    session,
    sessionId,
    messageCount,
    historyRevision: state.revision,
    messagePage: getMessagePageFromDatabase(database, {
      sessionId,
      limit: RENDERER_MESSAGE_PAGE_SIZE,
    }),
  }
}

function insertOrCompleteRow(
  database: Database.Database,
  candidate: CanonicalAssistantRow,
  existing: PersistedAssistantRow | undefined,
): void {
  if (existing) {
    const updated = database.prepare(`
      UPDATE messages
      SET
        content = ?,
        backend_type = ?,
        model_id = ?,
        model_label = ?,
        provider_label = ?,
        thinking = ?,
        timestamp = ?,
        is_complete = 1,
        agent_name = ?,
        segments = ?,
        tool_calls = ?,
        attachments = NULL,
        metadata = ?
      WHERE session_id = ?
        AND id = ?
        AND role = 'assistant'
        AND history_sequence = ?
        AND is_complete = 0
    `).run(
      candidate.content,
      candidate.backendType,
      candidate.modelId,
      candidate.modelLabel,
      candidate.providerLabel,
      candidate.thinking,
      candidate.timestamp,
      candidate.agentName,
      candidate.segments,
      candidate.toolCalls,
      candidate.metadata,
      candidate.sessionId,
      candidate.id,
      candidate.historySequence,
    )
    if (updated.changes !== 1) {
      throw new Error('assistant_turn_terminal_update_failed')
    }
    return
  }

  const inserted = database.prepare(`
    INSERT INTO messages (
      id, session_id, role, content, backend_type, model_id, model_label,
      provider_label, thinking, timestamp, history_sequence, is_complete,
      agent_name, segments, tool_calls, attachments, metadata
    ) VALUES (?, ?, 'assistant', ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, NULL, ?)
  `).run(
    candidate.id,
    candidate.sessionId,
    candidate.content,
    candidate.backendType,
    candidate.modelId,
    candidate.modelLabel,
    candidate.providerLabel,
    candidate.thinking,
    candidate.timestamp,
    candidate.historySequence,
    candidate.agentName,
    candidate.segments,
    candidate.toolCalls,
    candidate.metadata,
  )
  if (inserted.changes !== 1) {
    throw new Error('assistant_turn_terminal_insert_failed')
  }
}

/**
 * Main-only, monotonic publication boundary for non-stop assistant terminals.
 * Stop interruption deliberately remains owned by terminalizeInterruptedAssistantTurn.
 */
export function commitCanonicalAssistantTurnTerminal(
  input: CanonicalAssistantTurnTerminalCommitInput,
): CanonicalAssistantTurnTerminalCommitResult {
  const database = getDb()
  return database.transaction(() => {
    const sessionId = normalizedIdentity(input.sessionId)
    const assistantMessageId = normalizedIdentity(input.assistantMessageId)
    requireAdmissibleSession(sessionId)
    assertHarnessSessionTranscriptOwnerInDatabase(database, sessionId, 'legacy')
    getSessionHistoryLineageHead(database, sessionId)
    rebuildCompletedMessageProjectionFromCurrentRollout(database, sessionId)
    const state = requireContextCompactionSessionHistoryState(database, sessionId)
    const existing = readAssistantRow(database, sessionId, assistantMessageId)
    if (existing && existing.role !== 'assistant') {
      throw new CanonicalAssistantTurnCommitError('assistant_turn_terminal_role_mismatch')
    }
    if (
      existing
      && (!Number.isSafeInteger(existing.historySequence) || existing.historySequence < 1)
    ) {
      throw new CanonicalAssistantTurnCommitError('assistant_turn_terminal_replay_diverged')
    }
    const historySequence = existing?.historySequence ?? state.nextSequence
    const candidate = canonicalRow(
      input,
      existing,
      sessionId,
      assistantMessageId,
      historySequence,
    )
    if (existing?.isComplete) {
      if (!isExactReplay(existing, candidate)) {
        throw new CanonicalAssistantTurnCommitError('assistant_turn_terminal_replay_diverged')
      }
      const messageCount = updateSessionMessageCountAfterHistoryMutation(
        database,
        sessionId,
        candidate.timestamp,
      )
      return buildResult(
        database,
        input,
        sessionId,
        assistantMessageId,
        'replayed',
        messageCount,
      )
    }
    if (existing) {
      assertAssistantPartialTakeoverIsMonotonic(existing, candidate, {
        ownerKeys: ['requestId', 'userMessageId'],
        existingOwnerContainers: ['runtimeActivity', 'turnSettlement'],
        candidateOwnerContainer: 'turnSettlement',
        ownerMode: 'permissive_raw',
        attachmentsMode: 'serialized_empty_array',
        diverged: replayDiverged,
      })
    }

    appendSessionHistoryMessageSnapshot(database, {
      sessionId,
      message: candidate,
    })
    insertOrCompleteRow(database, candidate, existing)
    invalidateContextCompactionCheckpointsFromSequence(
      database,
      sessionId,
      historySequence,
    )
    bumpSessionHistoryRevision(
      database,
      sessionId,
      existing ? undefined : historySequence + 1,
    )
    const messageCount = updateSessionMessageCountAfterHistoryMutation(
      database,
      sessionId,
      candidate.timestamp,
    )
    return buildResult(
      database,
      input,
      sessionId,
      assistantMessageId,
      existing ? 'completed_existing' : 'inserted',
      messageCount,
    )
  }).immediate()
}
