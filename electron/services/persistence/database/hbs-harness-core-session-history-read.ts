// SPDX-License-Identifier: MPL-2.0
import {
  readHarnessNestedToolSource,
  type HarnessMessage,
  type HarnessSessionSnapshot,
  type HarnessTurnSnapshot,
} from '@hongbaoshu/harness-core'
import { normalizeProviderTurnOutcome } from '@shared/providers/providerActivity'
import { projectHbsApprovalReviewEvent, type HbsApprovalReviewEvent } from '@shared/permissions/approvalReview'
import type { SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import { projectRendererSessionInfo } from '../session-index-projection'
import type Database from 'better-sqlite3'
import { parseRuntimeRecoveryPolicy } from '@shared/runtime/recoveryPolicy'
import type { UnpackSessionImagesOptions } from './session-image-storage'
import { readSessionHistoryRewindStatusInDatabase } from './session-history-rewind-state'
import { INHERITED_PLAIN_MESSAGE_METADATA_KEY } from './session-branch-plain-projection'
import { STORED_TEXT_SLOTS_MANIFEST_KEY } from './session-text-storage'

import {
  getMessagePageReadFromDatabase,
  getDb,
  getMessagesByIdsFromDatabase,
  getSessionByIdFromDatabase,
  getSessionHistoryRevisionFromDatabase,
  type DbMessage,
  type DbMessagePage,
  type DbSession,
  type DbSessionHistoryMutationWithSessionResult,
} from './app-database'
import { countProductVisibleMessagesInDatabase, PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE } from './product-visible-message-count'
import {
  decodeHarnessMessageFromHbsDbMessage,
  HBS_HARNESS_CORE_MESSAGE_METADATA_KEY,
} from './hbs-harness-message-codec'
import {
  projectDecodedCoreTranscriptForRenderer,
  paginateRendererMessages,
  projectHarnessCoreContextCheckpointPageForRenderer,
  projectHarnessCoreContextCheckpointsForRenderer,
  projectHarnessCoreTranscriptForRenderer,
  projectHarnessCoreContextResetForRenderer,
} from './harness-core-message-renderer-projection'
import {
  loadHbsHarnessCoreSnapshotInDatabase,
  withVerifiedCoreSnapshot,
  readHbsHarnessCoreContextCheckpointPageProjectionsInDatabase,
  readHbsHarnessCoreContextResetInDatabase,
} from './hbs-harness-storage'
import {
  HBS_HARNESS_CORE_TURNS_TABLE,
  HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE,
} from './hbs-harness-storage-schema'
import {
  resolveHarnessSessionTranscriptOwnerInDatabase,
} from './harness-session-transcript-owner'
import {
  projectRendererReadableSessionMetadata,
} from './main-session-renderer-metadata'

export interface HbsHarnessCoreSessionHistoryReadInput {
  readonly sessionId: string
  readonly limit?: number
  readonly beforeMessageId?: string | null
  /** Select a specific turn when hydrating a known Core lifecycle event. */
  readonly turnId?: string | null
}

export interface HbsHarnessCoreSessionHistoryReadModel {
  readonly transcriptOwner: 'core_v1'
  readonly session: DbSession & Pick<SessionInfo, 'sessionKind' | 'parentSessionId'>
  readonly messages: readonly DbMessage[]
  readonly messagePage: DbMessagePage
  readonly messageCount: number
  readonly historyRevision: number
  readonly coreRevision: number | null
  readonly turnSettlement: Readonly<HarnessTurnSnapshot> | null
}

function requireIdentifier(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new TypeError(`${label} must be a non-empty string.`)
  }
  return value.trim()
}

function selectTurnSettlement(
  turns: readonly HarnessTurnSnapshot[],
  turnId: string | null | undefined,
): Readonly<HarnessTurnSnapshot> | null {
  if (turnId === null || turnId === undefined) return turns.at(-1) ?? null
  const normalizedTurnId = requireIdentifier(turnId, 'turnId')
  return turns.find((turn) => turn.id === normalizedTurnId) ?? null
}

function readJsonRecord(value: string | null | undefined): Record<string, unknown> {
  if (!value) return {}
  try {
    const parsed = JSON.parse(value) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {}
  } catch {
    return {}
  }
}

function readCoreTurnError(value: string | null): { code?: string; message: string; retryable?: boolean } {
  if (!value) throw new TypeError('hbs_harness_core_failed_turn_error_missing')
  let parsed: unknown
  try {
    parsed = JSON.parse(value) as unknown
  } catch (cause) {
    throw new TypeError('hbs_harness_core_failed_turn_error_invalid', { cause })
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new TypeError('hbs_harness_core_failed_turn_error_invalid')
  }
  const record = parsed as Record<string, unknown>
  if ((record.code !== undefined && typeof record.code !== 'string')
      || typeof record.message !== 'string'
      || (record.retryable !== undefined && typeof record.retryable !== 'boolean')) {
    throw new TypeError('hbs_harness_core_failed_turn_error_invalid')
  }
  return {
    ...(record.code === undefined ? {} : { code: record.code }),
    message: record.message,
    ...(record.retryable === undefined ? {} : { retryable: record.retryable }),
  }
}

function readProviderRecoveryPolicy(
  message: Readonly<HarnessMessage> | undefined,
): ReturnType<typeof parseRuntimeRecoveryPolicy> {
  for (let index = (message?.modelMetadata?.length ?? 0) - 1; index >= 0; index -= 1) {
    const observation = message?.modelMetadata?.[index]
    if (observation?.kind !== 'hbs_provider_error') continue
    const policy = observation.value && typeof observation.value === 'object'
      && !Array.isArray(observation.value)
      ? parseRuntimeRecoveryPolicy(
          (observation.value as Record<string, unknown>).recoveryPolicy,
        )
      : null
    if (policy) return policy
  }
  return null
}

const HAS_COMPLETED_TOOL_SQL = `EXISTS (
  SELECT 1 FROM ${HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE} step
  JOIN messages result ON result.id = step.message_id AND result.session_id = step.session_id
  WHERE step.session_id = turn.session_id AND step.turn_id = turn.turn_id AND result.role = 'tool'
    AND json_valid(result.metadata) AND json_extract(result.metadata, '$.${HBS_HARNESS_CORE_MESSAGE_METADATA_KEY}.toolResult.status') = 'completed'
)`

// Older interrupted turns could reserve an assistant id without writing that
// message. Use their last visible assistant output as the continuation target.
const TERMINAL_ASSISTANT_SQL = `COALESCE((
  SELECT candidate.id FROM ${HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE} reserved
  JOIN messages candidate ON candidate.session_id = reserved.session_id AND candidate.id = reserved.message_id
  WHERE reserved.session_id = turn.session_id AND reserved.turn_id = turn.turn_id AND reserved.message_id = turn.assistant_message_id
    AND candidate.role = 'assistant' AND ${PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE}
), (
  SELECT last.message_id FROM ${HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE} last
  JOIN messages candidate ON candidate.session_id = last.session_id AND candidate.id = last.message_id
  WHERE last.session_id = turn.session_id AND last.turn_id = turn.turn_id
    AND candidate.role = 'assistant' AND ${PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE}
  ORDER BY last.output_ordinal DESC LIMIT 1
))`

type RendererCoreTurn = Pick<
  HarnessTurnSnapshot,
  'status' | 'startedAt' | 'completedAt' | 'assistantMessageId' | 'outputMessageIds' | 'error' | 'outcome' | 'retryOf'
> & {
  readonly samplingCheckpoint?: Readonly<{ requestId: string }>
  readonly hasCompletedToolSteps?: boolean
  readonly isCurrentTurn?: boolean
}

/**
 * Core keeps Provider error envelopes in its lossless transcript. HBS exposes
 * only the Renderer error contract, reconstructed from the authoritative turn
 * and assistant outcome instead of persisting a second product transcript.
 */
export function projectHarnessCoreTurnErrorsForRenderer(
  messages: readonly DbMessage[],
  coreMessages: readonly HarnessMessage[],
  turns: readonly RendererCoreTurn[],
): DbMessage[] {
  const visibleAssistantIds = new Set(messages.filter(message => message.role === 'assistant').map(message => message.id))
  const terminalTurnsByAssistantId = new Map<string, (typeof turns)[number]>()
  for (const turn of turns) {
    if (turn.status !== 'cancelled' && !(turn.status === 'failed' && turn.error) && !turn.outcome && !turn.retryOf) continue
    const assistantMessageId = turn.assistantMessageId && visibleAssistantIds.has(turn.assistantMessageId)
      && turn.outputMessageIds.includes(turn.assistantMessageId)
      ? turn.assistantMessageId
      : turn.outputMessageIds.filter(id => visibleAssistantIds.has(id)).at(-1)
    if (assistantMessageId) terminalTurnsByAssistantId.set(assistantMessageId, turn)
  }
  if (terminalTurnsByAssistantId.size === 0) return [...messages]
  const coreMessagesById = new Map(coreMessages.map((message) => [message.id, message]))
  return messages.map((message) => {
    const turn = terminalTurnsByAssistantId.get(message.id)
    if (!turn || message.role !== 'assistant') return message
    const recoveryPolicy = readProviderRecoveryPolicy(coreMessagesById.get(message.id))
    const metadata = readJsonRecord(message.metadata)
    const current = turn.isCurrentTurn ?? turn === turns.at(-1)
    if (turn.status === 'cancelled') metadata.turnInterruption = { status: 'interrupted', reason: 'user_stopped', assistantMessageId: message.id }
    if (turn.hasCompletedToolSteps || turn.outputMessageIds.some(id => coreMessagesById.get(id)?.toolResult?.status === 'completed')) metadata.hasCompletedToolSteps = true
    if (turn.error) {
      metadata.turnError = {
        source: 'bridge',
        code: turn.error?.code ?? 'model_error',
        message: turn.error?.message ?? 'The model turn failed.',
        occurredAt: turn.completedAt ?? turn.startedAt,
        ...(recoveryPolicy ? { recoveryPolicy } : {}),
      }
      if (current && turn.error.retryable === true && turn.samplingCheckpoint) {
        metadata.retryCheckpointId = turn.samplingCheckpoint.requestId
      } else if (!turn.outcome) {
        delete metadata.retryCheckpointId
      }
    }
    if (turn.outcome) {
      metadata.turnOutcome = turn.outcome
      if (current && turn.outcome.retryable && turn.samplingCheckpoint) {
        metadata.retryCheckpointId = turn.samplingCheckpoint.requestId
      } else {
        delete metadata.retryCheckpointId
      }
    }
    if (turn.retryOf) metadata.retryOf = turn.retryOf
    return { ...message, metadata: JSON.stringify(metadata) }
  })
}

function assertCoreHistoryReadBoundary(
  database: Database.Database,
  sessionIdInput: string,
): string {
  if (!database.inTransaction) {
    throw new Error('hbs_harness_core_history_read_transaction_required')
  }
  const sessionId = requireIdentifier(sessionIdInput, 'sessionId')
  const transcriptOwner = resolveHarnessSessionTranscriptOwnerInDatabase(database, sessionId)
  if (transcriptOwner !== 'core_v1') {
    throw new Error(`harness_session_transcript_owner_mismatch:core_v1:${transcriptOwner}`)
  }
  return sessionId
}

function projectCoreHistorySession(storedSession: DbSession): HbsHarnessCoreSessionHistoryReadModel['session'] {
  // Preserve safe navigation identity before removing Main-only metadata.
  const navigation = projectRendererSessionInfo(storedSession)
  return {
    ...storedSession,
    metadata: projectRendererReadableSessionMetadata(storedSession.metadata),
    sessionKind: navigation.sessionKind,
    ...(navigation.parentSessionId === undefined ? {} : { parentSessionId: navigation.parentSessionId }),
  }
}

/** Read only the existing review sidecars, including turns outside the visible message page. */
export function readSessionApprovalReviews(sessionId: string): readonly HbsApprovalReviewEvent[] {
  const rows = getDb().prepare(`
    SELECT CASE WHEN json_valid(terminal.metadata)
      THEN json_extract(terminal.metadata, '$.${HBS_HARNESS_CORE_MESSAGE_METADATA_KEY}.metadata.hbsApprovalReviews')
      ELSE NULL END AS reviewsJson
    FROM ${HBS_HARNESS_CORE_TURNS_TABLE} turn
    JOIN messages terminal ON terminal.session_id = turn.session_id AND terminal.id = turn.assistant_message_id
    WHERE turn.session_id = ?
  `).all(sessionId) as { reviewsJson: string | null }[]
  const reviews = new Map<string, HbsApprovalReviewEvent>()
  for (const row of rows) {
    if (!row.reviewsJson) continue
    let values: unknown
    try { values = JSON.parse(row.reviewsJson) } catch { continue }
    if (!Array.isArray(values)) continue
    for (const value of values) {
      const event = projectHbsApprovalReviewEvent(value)
      if (event && (reviews.get(event.review.requestId)?.revision ?? -1) <= event.revision) reviews.set(event.review.requestId, { ...event, sessionId })
    }
  }
  return [...reviews.values()]
}

function readApprovalReviewsForRendererPage(database: Database.Database, sessionId: string, assistantMessageIds: readonly string[]): readonly HbsApprovalReviewEvent[] {
  if (assistantMessageIds.length === 0) return []
  const placeholders = assistantMessageIds.map(() => '?').join(', ')
  // Multiple visible tool calls can share a terminal message. Resolve owning
  // turns before extracting review JSON so each terminal is read only once.
  const rows = database.prepare(`
    WITH owning_turns AS (
      SELECT DISTINCT output.turn_id
      FROM ${HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE} output
      WHERE output.session_id = @sessionId AND output.message_id IN (${placeholders})
    )
    SELECT DISTINCT CASE WHEN json_valid(terminal.metadata)
      THEN json_extract(terminal.metadata, '$.${HBS_HARNESS_CORE_MESSAGE_METADATA_KEY}.metadata.hbsApprovalReviews')
      ELSE NULL END AS reviewsJson
    FROM owning_turns
    CROSS JOIN ${HBS_HARNESS_CORE_TURNS_TABLE} turn ON turn.session_id = @sessionId AND turn.turn_id = owning_turns.turn_id
    JOIN messages terminal ON terminal.session_id = turn.session_id AND terminal.id = turn.assistant_message_id
  `).all({ sessionId }, ...assistantMessageIds) as { reviewsJson: string | null }[]
  return rows.flatMap(row => {
    if (typeof row.reviewsJson !== 'string') return []
    try {
      const values: unknown = JSON.parse(row.reviewsJson)
      return Array.isArray(values) ? values.flatMap(value => {
        const event = projectHbsApprovalReviewEvent(value)
        return event ? [{ ...event, sessionId }] : []
      }) : []
    } catch { return [] }
  })
}

function readFailedCoreTurnsForRendererPage(
  database: Database.Database,
  sessionId: string,
  assistantMessageIds: readonly string[],
): RendererCoreTurn[] {
  const ids = [...new Set(assistantMessageIds)]
  if (ids.length === 0) return []
  const placeholders = ids.map(() => '?').join(', ')
  // A persisted assistant belongs to its turn's output rows. Start with the
  // page's message ids so opening a page does not scan all earlier turns.
  const isCurrentTurn = `turn.turn_ordinal = (
    SELECT MAX(latest.turn_ordinal) FROM ${HBS_HARNESS_CORE_TURNS_TABLE} latest
    WHERE latest.session_id = turn.session_id
  )`
  const rows = database.prepare(`
    SELECT
      CASE WHEN ${isCurrentTurn} THEN ${HAS_COMPLETED_TOOL_SQL} ELSE 0 END AS hasCompletedToolSteps,
      turn.started_at AS startedAt,
      turn.status AS status,
      turn.completed_at AS completedAt,
      output.message_id AS assistantMessageId,
      turn.error_json AS errorJson,
      turn.outcome_json AS outcomeJson,
      CASE WHEN ${isCurrentTurn} AND (turn.outcome_json IS NOT NULL OR turn.error_json IS NOT NULL) AND json_valid(turn.sampling_checkpoint_json)
        THEN json_extract(turn.sampling_checkpoint_json, '$.requestId')
      END AS samplingRequestId,
      turn.retry_of AS retryOf,
      ${isCurrentTurn} AS isCurrentTurn
    FROM ${HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE} output
    CROSS JOIN ${HBS_HARNESS_CORE_TURNS_TABLE} turn
      ON turn.session_id = output.session_id AND turn.turn_id = output.turn_id
    WHERE output.session_id = ?
      AND output.message_id IN (${placeholders})
      AND (turn.status IN ('failed', 'cancelled') OR turn.outcome_json IS NOT NULL OR turn.retry_of IS NOT NULL)
      AND output.message_id = ${TERMINAL_ASSISTANT_SQL}
  `).all(sessionId, ...ids) as Array<{
    startedAt: number
    hasCompletedToolSteps: number
    completedAt: number | null
    assistantMessageId: string
    errorJson: string | null
    status: HarnessTurnSnapshot['status']
    outcomeJson: string | null
    samplingRequestId: unknown
    retryOf: string | null
    isCurrentTurn: number
  }>
  return rows.flatMap((row) => {
    try {
      const error = row.status === 'failed'
        ? (() => {
            try {
              return readCoreTurnError(row.errorJson)
            } catch {
              return { code: 'turn_error_corrupted', message: 'The recorded turn error could not be decoded.' }
            }
          })()
        : undefined
      let outcome: ReturnType<typeof normalizeProviderTurnOutcome> | undefined
      if (row.outcomeJson !== null) {
        try {
          outcome = normalizeProviderTurnOutcome(JSON.parse(row.outcomeJson) as unknown)
        } catch {
          outcome = undefined
        }
      }
      const samplingCheckpoint = typeof row.samplingRequestId === 'string' && row.samplingRequestId.trim()
        ? { requestId: row.samplingRequestId } : undefined
      return [{
        status: row.status,
        hasCompletedToolSteps: Boolean(row.hasCompletedToolSteps),
        startedAt: row.startedAt,
        ...(row.completedAt === null ? {} : { completedAt: row.completedAt }),
        assistantMessageId: row.assistantMessageId,
        outputMessageIds: [row.assistantMessageId],
        ...(error === undefined ? {} : { error }),
        ...(outcome === undefined ? {} : { outcome }),
        ...(samplingCheckpoint === undefined ? {} : { samplingCheckpoint }),
        ...(row.retryOf === null ? {} : { retryOf: row.retryOf }),
        isCurrentTurn: row.isCurrentTurn === 1,
      }]
    } catch {
      return []
    }
  })
}

function decodeHarnessMessageForPageOrFallback(row: DbMessage): HarnessMessage {
  try {
    return decodeHarnessMessageFromHbsDbMessage(row)
  } catch {
    const fallbackText = row.content.trim() || '[历史消息已损坏或无法解析]'
    const createdAt = typeof row.timestamp === 'number' && Number.isFinite(row.timestamp)
      ? row.timestamp
      : 0
    if (row.role === 'tool') {
      return {
        id: row.id,
        role: 'tool',
        content: [{ type: 'text', text: fallbackText }],
        createdAt,
        toolResult: {
          callId: `corrupted-${row.id}`,
          toolName: 'corrupted_tool_result',
          status: 'failed',
          isError: true,
        },
      }
    }
    return {
      id: row.id,
      role: row.role === 'user' || row.role === 'assistant' || row.role === 'system'
        ? row.role
        : 'assistant',
      content: [{ type: 'text', text: fallbackText }],
      createdAt,
    }
  }
}

function completeSplitToolBatchesForRendererPage(
  database: Database.Database,
  sessionId: string,
  canonicalRange: readonly DbMessage[],
  coreMessages: readonly HarnessMessage[],
  hasLaterMessages: boolean,
  imageOptions: UnpackSessionImagesOptions,
): { canonicalRange: readonly DbMessage[]; coreMessages: readonly HarnessMessage[] } {
  const pendingOwners = new Map<string, string>()
  const splitMessageIds = new Set<string>()
  for (const message of coreMessages) {
    if (message.toolResult && !pendingOwners.delete(message.toolResult.callId)) {
      splitMessageIds.add(message.id)
    }
    const parentCallId = readHarnessNestedToolSource(message)?.parentCallId
    if (parentCallId !== undefined && !pendingOwners.has(parentCallId) && !message.toolResult) {
      splitMessageIds.add(message.id)
    }
    if (message.role === 'assistant' && message.toolCalls?.length) {
      for (const call of message.toolCalls) {
        pendingOwners.set(call.id, message.id)
      }
    }
  }
  if (hasLaterMessages) {
    for (const ownerId of pendingOwners.values()) splitMessageIds.add(ownerId)
  }
  if (splitMessageIds.size === 0) return { canonicalRange, coreMessages }

  const ids = [...splitMessageIds]
  const placeholders = ids.map(() => '?').join(', ')
  const turnOutputIds = database.prepare(`
    WITH split_turns AS (
      SELECT DISTINCT turn_id
      FROM ${HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE}
      WHERE session_id = ? AND message_id IN (${placeholders})
    )
    SELECT output.message_id
    FROM split_turns
    JOIN ${HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE} output
      ON output.session_id = ? AND output.turn_id = split_turns.turn_id
    ORDER BY output.turn_id ASC, output.output_ordinal ASC
  `).pluck().all(sessionId, ...ids, sessionId) as string[]
  const loadedIds = new Set(canonicalRange.map((row) => row.id))
  const missingIds = turnOutputIds.filter((id) => !loadedIds.has(id))
  if (missingIds.length === 0) return { canonicalRange, coreMessages }

  const extraRows = getMessagesByIdsFromDatabase(database, sessionId, missingIds, imageOptions)
  if (extraRows.length === 0) return { canonicalRange, coreMessages }
  const decodedById = new Map(coreMessages.map((message) => [message.id, message]))
  for (const row of extraRows) {
    decodedById.set(row.id, decodeHarnessMessageForPageOrFallback(row))
  }
  const mergedRange = [...canonicalRange, ...extraRows].sort(
    (left, right) => (left.historySequence ?? 0) - (right.historySequence ?? 0),
  )
  return {
    canonicalRange: mergedRange,
    coreMessages: mergedRange.map((row) => decodedById.get(row.id)!),
  }
}

/**
 * Hot-path Core page read. Unlike the complete lifecycle read below, this
 * never hydrates the full Harness snapshot before returning one renderer
 * window. Hidden tool rows inside the selected range are loaded only so the
 * visible assistant rows retain their settled tool-call projection.
 */
export function readHbsHarnessCoreSessionMessagePageInDatabase(
  database: Database.Database,
  input: Readonly<Pick<
    HbsHarnessCoreSessionHistoryReadInput,
    'sessionId' | 'limit' | 'beforeMessageId'
  > & { afterMessageId?: string; aroundMessageId?: string; deferLargeToolResults?: boolean; includeAssistantImageContent?: boolean }>,
  captureImage?: UnpackSessionImagesOptions['captureImage'],
): DbMessagePage {
  const sessionId = assertCoreHistoryReadBoundary(database, input.sessionId)
  const imageOptions: UnpackSessionImagesOptions = {
    degradeCorrupted: true,
    captureImage,
    ...(input.includeAssistantImageContent ? {} : { imageRead: 'references' }),
    textRead: input.deferLargeToolResults === true ? 'defer_tool_results' : 'skip_tool_calls',
  }
  const { page: canonicalPage, canonicalRange } = getMessagePageReadFromDatabase(database, {
    sessionId, limit: input.limit, beforeMessageId: input.beforeMessageId ?? null,
    afterMessageId: input.afterMessageId, aroundMessageId: input.aroundMessageId,
  }, 'with_hidden', imageOptions)
  if (!canonicalPage.messages.length) return canonicalPage
  const assistantIds = canonicalPage.messages.filter(message => message.role === 'assistant').map(message => message.id)
  const initialCoreMessages = canonicalRange.map(row => decodeHarnessMessageForPageOrFallback(row))
  const completed = completeSplitToolBatchesForRendererPage(
    database,
    sessionId,
    canonicalRange,
    initialCoreMessages,
    canonicalPage.hasNewer === true || Boolean(input.beforeMessageId),
    imageOptions,
  )
  const projected = projectDecodedCoreTranscriptForRenderer(
    sessionId, completed.coreMessages, completed.canonicalRange, readApprovalReviewsForRendererPage(database, sessionId, assistantIds),
    input.deferLargeToolResults === true,
  )
  const byId = new Map(projected.map(row => [row.id, row]))
  const visibleMessages = canonicalPage.messages.map(row => {
    const message = byId.get(row.id)
    if (!message) throw new Error('hbs_harness_core_renderer_page_projection_missing')
    return message
  })
  const messagesWithTurnErrors = projectHarnessCoreTurnErrorsForRenderer(
    visibleMessages,
    completed.coreMessages,
    readFailedCoreTurnsForRendererPage(database, sessionId, assistantIds),
  )
  return {
    ...canonicalPage,
    messages: projectHarnessCoreContextResetForRenderer(projectHarnessCoreContextCheckpointPageForRenderer(
      messagesWithTurnErrors,
      readHbsHarnessCoreContextCheckpointPageProjectionsInDatabase(
        database,
        sessionId,
        messagesWithTurnErrors
          .filter((message) => message.role === 'assistant')
          .map((message) => message.id),
      ),
    ), readHbsHarnessCoreContextResetInDatabase(database, sessionId)),
  }
}

/** Commit receipt built from the persisted session row and its newest page. */
export function readHbsHarnessCoreSessionCommitInDatabase(
  database: Database.Database,
  sessionIdInput: string,
  deferLargeToolResults = false,
): DbSessionHistoryMutationWithSessionResult {
  const sessionId = requireIdentifier(sessionIdInput, 'sessionId')
  const storedSession = getSessionByIdFromDatabase(database, sessionId)
  if (!storedSession) throw new Error('harness_session_transcript_owner_session_missing')
  if (countProductVisibleMessagesInDatabase(database, sessionId) !== storedSession.messageCount) {
    throw new Error('hbs_harness_core_session_message_count_mismatch')
  }
  const messagePage = readHbsHarnessCoreSessionMessagePageInDatabase(database, { sessionId,
    deferLargeToolResults,
  })
  return {
    sessionId,
    session: projectCoreHistorySession(storedSession),
    messageCount: storedSession.messageCount,
    historyRevision: messagePage.historyRevision,
    messagePage,
  }
}

/**
 * Reads the committed turn's admission/settlement facts and latest Renderer page
 * from one SQLite snapshot. A lifecycle notification does not need to decode the
 * complete transcript, every prior turn or their checkpoint payloads again.
 */
export function readHbsHarnessCoreTurnHistoryCommit(input: Readonly<{
  sessionId: string
  turnId: string
  inputMessageId: string
  assistantMessageId: string
  expectedStatus: HarnessTurnSnapshot['status']
}>): DbSessionHistoryMutationWithSessionResult {
  const database = getDb()
  return database.transaction(() => {
    const sessionId = assertCoreHistoryReadBoundary(database, input.sessionId)
    const turnId = requireIdentifier(input.turnId, 'turnId')
    const inputMessageId = requireIdentifier(input.inputMessageId, 'inputMessageId')
    const assistantMessageId = requireIdentifier(input.assistantMessageId, 'assistantMessageId')
    const turn = database.prepare(`
      SELECT status, input_message_id AS inputMessageId,
        assistant_message_id AS assistantMessageId,
        EXISTS (
          SELECT 1 FROM ${HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE} output
          WHERE output.session_id = turn.session_id AND output.turn_id = turn.turn_id
            AND output.message_id = ?
        ) AS ownsAssistantOutput
      FROM ${HBS_HARNESS_CORE_TURNS_TABLE} turn
      WHERE session_id = ? AND turn_id = ?
    `).get(assistantMessageId, sessionId, turnId) as {
      status: HarnessTurnSnapshot['status']
      inputMessageId: string
      assistantMessageId: string | null
      ownsAssistantOutput: number
    } | undefined
    if (!turn || turn.status !== input.expectedStatus
        || turn.inputMessageId !== inputMessageId || turn.assistantMessageId !== assistantMessageId) {
      throw new Error('hbs_harness_core_turn_settlement_mismatch')
    }
    // A large tool turn can put its input outside the latest page. Validate the
    // exact owning rows separately; never infer admission from page membership.
    const messages = projectHarnessCoreTranscriptForRenderer(sessionId, getMessagesByIdsFromDatabase(
      database, sessionId, input.expectedStatus === 'running' ? [inputMessageId] : [inputMessageId, assistantMessageId], { imageRead: 'references' },
    ))
    const userMessage = messages.find(message => message.id === inputMessageId)
    if (!userMessage || userMessage.role !== 'user' || !userMessage.isComplete) {
      throw new Error('hbs_harness_core_user_projection_missing')
    }
    if (input.expectedStatus !== 'running') {
      const assistantMessage = messages.find(message => message.id === assistantMessageId)
      if (turn.ownsAssistantOutput !== 1 || !assistantMessage
          || assistantMessage.role !== 'assistant' || !assistantMessage.isComplete) {
        throw new Error('hbs_harness_core_assistant_projection_missing')
      }
    }
    return readHbsHarnessCoreSessionCommitInDatabase(database, sessionId, true)
  })()
}

/** Read the current continuation target and its input before Core verifies and runs the retry. */
function readContinuationTarget(sessionIdInput: string, target: { assistantMessageId: string } | { inputMessageId: string }) {
  const database = getDb()
  return database.transaction(() => {
    const sessionId = 'assistantMessageId' in target
      ? assertCoreHistoryReadBoundary(database, sessionIdInput)
      : requireIdentifier(sessionIdInput, 'sessionId')
    if ('inputMessageId' in target && resolveHarnessSessionTranscriptOwnerInDatabase(database, sessionId) !== 'core_v1') return null
    const turn = database.prepare(`
      SELECT turn_id AS turnId, ${HAS_COMPLETED_TOOL_SQL} AS hasCompletedToolSteps, status, input_message_id AS inputMessageId, outcome_json AS outcomeJson, error_json AS errorJson,
        ${TERMINAL_ASSISTANT_SQL} AS assistantMessageId,
        CASE WHEN json_valid(sampling_checkpoint_json)
          THEN json_extract(sampling_checkpoint_json, '$.requestId')
        END AS requestId,
        CASE WHEN json_valid(sampling_checkpoint_json)
          THEN json_extract(sampling_checkpoint_json, '$.attempt')
        END AS samplingAttempt
      FROM ${HBS_HARNESS_CORE_TURNS_TABLE} turn
      WHERE session_id = ?
      ORDER BY turn_ordinal DESC LIMIT 1
    `).get(sessionId) as {
      status: string
      turnId: string
      hasCompletedToolSteps: number
      inputMessageId: string
      outcomeJson: string | null
      errorJson: string | null
      assistantMessageId: string | null
      requestId: unknown
      samplingAttempt: unknown
    } | undefined
    if (!turn?.assistantMessageId || (turn.status !== 'failed' && turn.status !== 'cancelled'
        && !(turn.status === 'completed' && turn.outcomeJson))) return null
    if ('assistantMessageId' in target
      ? turn.assistantMessageId !== target.assistantMessageId
      : turn.inputMessageId !== target.inputMessageId) return null
    let error: ReturnType<typeof readCoreTurnError> | undefined
    let outcome: ReturnType<typeof normalizeProviderTurnOutcome>
    try {
      if (turn.errorJson) error = readCoreTurnError(turn.errorJson)
      if (turn.outcomeJson) outcome = normalizeProviderTurnOutcome(JSON.parse(turn.outcomeJson) as unknown)
    } catch { return null }
    if (turn.status === 'failed' && !error || turn.status === 'completed' && !outcome) return null
    if (error?.code === 'terminal_assistant_metadata_failed' || error?.code === 'turn_error_corrupted'
        || outcome?.reason === 'provider_activity_interrupted' && /^terminal assistant metadata exceeds \d+ durable characters\.$/u.test(outcome.message ?? '')) return null
    const retryable = turn.status === 'failed'
      ? error?.retryable === true
      : turn.status === 'completed' && outcome?.retryable === true
    const tail = database.prepare(`
      SELECT id FROM messages WHERE session_id = ? AND ${PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE}
      ORDER BY history_sequence DESC, rowid DESC LIMIT 1
    `).pluck().get(sessionId)
    if (tail !== turn.assistantMessageId) return null
    const user = database.prepare(`
      SELECT content, CASE WHEN content = '' AND json_valid(metadata)
        THEN (
          json_type(metadata, '$.${INHERITED_PLAIN_MESSAGE_METADATA_KEY}') IS NOT NULL
          OR json_type(metadata, '$.${STORED_TEXT_SLOTS_MANIFEST_KEY}.c') IS NOT NULL
        ) ELSE 0 END AS needsHydration
      FROM messages WHERE session_id = ? AND id = ? AND role = 'user' AND is_complete = 1
    `).get(sessionId, turn.inputMessageId) as { content: string; needsHydration: number } | undefined
    if (!user) return null
    const content = user.needsHydration
      ? getMessagesByIdsFromDatabase(database, sessionId, [turn.inputMessageId], { imageRead: 'text', textRead: 'skip_tool_calls' })[0]?.content
      : user.content
    return content === undefined ? null : {
      turnId: turn.turnId,
      assistantMessageId: turn.assistantMessageId,
      retryable,
      hasCompletedToolSteps: Boolean(turn.hasCompletedToolSteps),
      requestId: retryable && typeof turn.requestId === 'string' && turn.requestId.trim() ? turn.requestId : undefined,
      samplingAttempts: typeof turn.samplingAttempt === 'number' && Number.isSafeInteger(turn.samplingAttempt) && turn.samplingAttempt > 0
        ? turn.samplingAttempt : 1,
      userMessageId: turn.inputMessageId,
      content,
    }
  })()
}

export function readHbsHarnessCoreSamplingRetry(sessionId: string, assistantMessageId: string) {
  const target = readContinuationTarget(sessionId, { assistantMessageId })
  return target?.requestId ? { requestId: target.requestId, userMessageId: target.userMessageId, content: target.content } : null
}

export function readHbsHarnessCoreInterruptedContinuation(sessionId: string, assistantMessageId: string) {
  const target = readContinuationTarget(sessionId, { assistantMessageId })
  if (!target) return null
  const { turnId, userMessageId, content, hasCompletedToolSteps } = target
  return { turnId, userMessageId, content, hasCompletedToolSteps }
}

/** Headless recovery has no Renderer selection and can only resume its own explicitly retryable turn. */
export function readHbsHarnessCoreRetryableContinuation(sessionId: string, inputMessageId: string) {
  const target = readContinuationTarget(sessionId, { inputMessageId })
  return target?.retryable ? target : null
}

/**
 * Builds the complete HBS read model for a Core-owned transcript from one
 * SQLite snapshot. Callers receive only envelope-derived messages and
 * Renderer-safe session metadata; normalized Core state stays authoritative.
 */
export function readHbsHarnessCoreSessionHistoryInDatabase(
  database: Database.Database,
  input: Readonly<HbsHarnessCoreSessionHistoryReadInput>,
): HbsHarnessCoreSessionHistoryReadModel {
  const sessionId = assertCoreHistoryReadBoundary(database, input.sessionId)
  return projectCoreSessionHistory(database, input, sessionId, loadHbsHarnessCoreSnapshotInDatabase(database, sessionId))
}

function projectCoreSessionHistory(
  database: Database.Database,
  input: Readonly<HbsHarnessCoreSessionHistoryReadInput>,
  sessionId: string,
  snapshot: HarnessSessionSnapshot | null,
): HbsHarnessCoreSessionHistoryReadModel {
  const transcriptOwner = 'core_v1' as const
  const storedSession = getSessionByIdFromDatabase(database, sessionId)
  if (!storedSession) throw new Error('harness_session_transcript_owner_session_missing')
  const coreMessages = snapshot?.messages ?? []
  const positions = database.prepare(`
    SELECT id, session_id AS sessionId, history_sequence AS historySequence, is_complete AS isComplete
    FROM messages WHERE session_id = ? ORDER BY history_sequence ASC, rowid ASC
  `).all(sessionId) as Pick<DbMessage, 'id' | 'sessionId' | 'historySequence' | 'isComplete'>[]
  const messagesWithTurnErrors = projectHarnessCoreTurnErrorsForRenderer(
    projectDecodedCoreTranscriptForRenderer(sessionId, coreMessages, positions),
    coreMessages,
    snapshot?.turns ?? [],
  )
  const messages = projectHarnessCoreContextResetForRenderer(projectHarnessCoreContextCheckpointsForRenderer(
    messagesWithTurnErrors,
    snapshot?.messages ?? [],
    snapshot?.contextCheckpoints ?? [],
  ), readHbsHarnessCoreContextResetInDatabase(database, sessionId))
  const historyRevision = getSessionHistoryRevisionFromDatabase(database, sessionId)
  if (messages.length !== storedSession.messageCount) {
    throw new Error('hbs_harness_core_session_message_count_mismatch')
  }
  const session = projectCoreHistorySession(storedSession)
  return {
    transcriptOwner,
    session,
    messages,
    messagePage: { ...paginateRendererMessages({
      messages,
      historyRevision,
      limit: input.limit,
      beforeMessageId: input.beforeMessageId ?? null,
    }), rewindStatus: readSessionHistoryRewindStatusInDatabase(database, sessionId) },
    messageCount: session.messageCount,
    historyRevision,
    coreRevision: snapshot?.revision ?? null,
    turnSettlement: selectTurnSettlement(snapshot?.turns ?? [], input.turnId),
  }
}

/** Standalone atomic read for callers that do not already own a transaction. */
export function readHbsHarnessCoreSessionHistory(
  input: Readonly<HbsHarnessCoreSessionHistoryReadInput>,
): HbsHarnessCoreSessionHistoryReadModel {
  const database = getDb()
  const id = requireIdentifier(input.sessionId, 'sessionId')
  return withVerifiedCoreSnapshot(database, id, snapshot =>
    projectCoreSessionHistory(database, input, assertCoreHistoryReadBoundary(database, id), snapshot))
}
