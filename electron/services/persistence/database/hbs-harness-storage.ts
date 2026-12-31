// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import type { CommittedToolResult } from '../renderer-tool-result-text'
import { yieldToWorkbench } from '../../session-operations/yield-to-workbench'
import { notifyWalCommit } from './wal-checkpoint-maintenance'
import {
  type PackedSessionImages,
  SessionImageVerification,
  SessionImageWriteBatch,
  linkStoredSessionImages,
  packSessionImages,
  projectPackedImageReferences,
  readProjectedImageDigests,
  projectionMayContainSessionImages,
  retainSessionImages,
  readSessionImageEnvelope,
  unpackSessionImages,
} from './session-image-storage'
import { unpackMessageRow, unpackMessageRows } from './session-message-reader'
import {
  HISTORY_TEXT_REFS_TABLE,
  type ProjectedDeferredToolResult,
  MESSAGE_TEXT_REFS_TABLE,
  SESSION_TEXT_BLOBS_TABLE,
  hasStoredTextSlots,
  linkStoredSessionTexts,
  packSessionTexts,
  retainSessionTexts,
  unpackSessionTextRows,
  unpackSessionTexts,
} from './session-text-storage'
import {
  createInheritedMessageProjectionWitness,
  encodeInheritedMessageProjectionWitness,
  encodeInheritedPlainMessageMetadata,
  hydrateInheritedPlainMessagePage,
  hydrateInheritedPlainMessageRow,
  storedMessageImageOwner,
  INHERITED_ATTACHMENTS_PROJECTION,
  INHERITED_PLAIN_MESSAGE_METADATA_KEY,
  INHERITED_TOOL_CALLS_PROJECTION,
  isInheritedPlainMessageMetadata,
} from './session-branch-plain-projection'
import { restoreArchivedSamplingCheckpoints, readStoredSamplingContext, decodeStoredSamplingCheckpoints, encodeStoredSamplingCheckpoint, readVerifiedStoredSamplingCheckpointPrefix } from './hbs-sampling-checkpoint-storage'
import {
  CHAT_CALLER_TOOL_SELECTION_METADATA_KEY,
  HBS_HARNESS_CORE_PRESENTATION_METADATA_KEY,
  HBS_HARNESS_CORE_PROVIDER_MESSAGE_METADATA_KEY,
} from './hbs-harness-core-presentation'
import { CHAT_USER_TURN_QUOTES_METADATA_KEY } from '@shared/chat/chatUserTurnDraft'
import { currentCommittedRetrySnapshot, rememberCommittedRetrySnapshot } from './committed-retry-snapshot'
import { indexPlainMessagePair, indexPlainMessageRange, readPlainTranscript, readVerifiedRecoverySuffix, type UnindexedTranscriptEntry } from './plain-transcript-read'
import { historyTextColumn, readHistoryTextRows } from './history-text-rows'
import { countProductVisibleMessagesInDatabase, isProductVisibleHarnessMessage } from './product-visible-message-count'
import {
  CORE_SESSION_CHANGED_SQL,
  advanceCoreCheckpointReadProof,
  cloneCoreCheckpointReadProofForVerifiedFork,
  createCoreCheckpointMessageShape,
  digestCoreCheckpointMessage,
  describeVerifiedCoreMessage,
  readCoreCheckpointReadProof,
  readCoreCheckpointReadProofStamp,
  recordCoreCheckpointReadProof,
  type CoreCheckpointMessageShape,
  type CoreCheckpointReadProof,
  type CoreCheckpointReadProofStamp,
} from './core-checkpoint-read-proof'

import {
  decodeHarnessSessionSnapshot,
  decodeHarnessSessionSnapshotBoundary,
  createHarnessDeferredMessage,
  decodeHarnessDeferredSessionSnapshot,
  decodeHarnessTextMessage,
  DEFAULT_HARNESS_RUNTIME_SERVICES,
  isJsonObject,
  planHarnessInterruptedSessionRecovery,
  serializeJson,
  iterateJson,
  planHarnessSessionEditAndResend,
  planHarnessSessionRegenerate,
  planHarnessSessionRevert,
  HARNESS_SESSION_SNAPSHOT_SCHEMA_VERSION,
  readHarnessNestedToolSource,
  readVerifiedHarnessSnapshotTransition,
  HarnessSessionImportConflictError,
  HarnessStorageConflictError,
  type HarnessContextCheckpoint,
  type HarnessMessage,
  type HarnessSessionSnapshot,
  type HarnessStorage,
  type HarnessStorageHistoryRewriteInput,
  type HarnessStorageImportInput,
  type HarnessTurnSnapshot,
  type JsonObject,
  type JsonValue,
} from '@hongbaoshu/harness-core'
import type Database from 'better-sqlite3'
import { CHAT_CONTEXT_RESET_METADATA_KEY, readChatContextReset, type ChatContextReset } from '@shared/chat/chatContextReset'

import type { DbMessage, DbSession } from './app-database'
import {
  CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE,
  ContextCompactionSessionHistoryIntegrityError,
  invalidateContextCompactionCheckpointsFromSequence,
  MAIN_PROVIDER_USER_CONTENT_PROJECTIONS_TABLE,
  requireContextCompactionSessionHistoryState,
} from './context-compaction-schema'
import {
  decodeHarnessMessageFromHbsDbMessage,
  decodeVerifiedHarnessMessage,
  encodeHarnessMessageToHbsDbMessage,
  projectDecodedHarnessTranscriptToHbsDbMessages,
  projectHarnessTranscriptToHbsDbMessages,
  projectHarnessMessagesForStorage,
} from './hbs-harness-message-codec'
import {
  ensureHbsHarnessCoreStorageSchema,
  inspectCoreForeignKeyFaults,
  recordCommittedCoreSave,
  readCoreDatabaseStamp,
  HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE,
  HBS_HARNESS_CORE_SESSION_STATE_TABLE,
  HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE,
  HBS_HARNESS_CORE_TURNS_TABLE,
} from './hbs-harness-storage-schema'
import {
  assertEmptyUnassignedHarnessSessionTranscriptInDatabase,
  assertHarnessSessionTranscriptOwnerInDatabase,
  claimHarnessSessionTranscriptOwnerInDatabase,
  HarnessSessionTranscriptOwnerIntegrityError,
  resolveHarnessSessionTranscriptOwnerInDatabase,
} from './harness-session-transcript-owner'
import {
  appendSessionHistoryMessageSnapshot,
  forkSessionHistoryRollout,
  getSessionHistoryLineageHead,
  materializeSessionHistoryRollout,
  readSessionHistoryMessageAtPosition,
  readSessionHistoryEntryPositions,
  readPackedSessionHistoryMessageAtPosition,
  SessionHistoryLineageIntegrityError,
  type PackedSessionHistoryEntry,
  type SessionHistoryPosition,
} from './session-history-lineage'
import { commitSessionHistoryRewindOnUserAdmission } from './session-history-rewind-state'
import { SESSION_HISTORY_MESSAGE_SNAPSHOT_ITEM_KIND, parseSessionHistoryMessageSnapshot, sessionHistoryMessagesEqual, type SessionHistoryCanonicalMessage } from './session-history-lineage-codec'
import {
  SESSION_HISTORY_ENTRIES_TABLE,
  SESSION_HISTORY_HEADS_TABLE,
  SESSION_HISTORY_ROLLOUTS_TABLE,
} from './session-history-lineage-schema'
import {
  getActiveMainSessionOperationOwner,
  type MainSessionOperationOwner,
} from '../../session-operations/main-session-operation-admission'
import { deriveFirstUserSessionTitle } from './first-user-session-title'
import { isHbsHarnessCoreSessionProfile } from './hbs-harness-core-session-profile'
import { inspectOrdinaryChatSessionAdmissibilityInDatabase } from './ordinary-chat-session-admissibility'
import { getMainSessionRuntimeAuthorityGeneration, revokeMainSessionRuntimeAuthority } from '../session-runtime-authority-lifecycle'
import { clearDurableProviderHistoryAuthorityForMutation, getMessagesByIdsFromDatabase } from './app-database'

export const HBS_HARNESS_CORE_STORAGE_OPERATION_CONFLICT_ERROR =
  'hbs_harness_core_storage_operation_conflict'
export const HBS_HARNESS_CORE_STORAGE_RUNTIME_AUTHORITY_REVOKED_ERROR =
  'hbs_harness_core_storage_runtime_authority_revoked'
export const HBS_HARNESS_CORE_STORAGE_SESSION_DECODE_ERROR =
  'hbs_harness_core_storage_session_decode_error'

type ConflictingHarnessCoreStorageOperationOwner = MainSessionOperationOwner | null

export class HbsHarnessStorageOperationConflictError extends Error {
  readonly code = HBS_HARNESS_CORE_STORAGE_OPERATION_CONFLICT_ERROR

  constructor(
    readonly sessionId: string,
    readonly activeOwner: ConflictingHarnessCoreStorageOperationOwner,
  ) {
    super(HBS_HARNESS_CORE_STORAGE_OPERATION_CONFLICT_ERROR)
    this.name = 'HbsHarnessStorageOperationConflictError'
  }
}

/** Identifies invalid durable bytes belonging to one exact Core session. */
export class HbsHarnessStorageSessionDecodeError extends TypeError {
  readonly code = HBS_HARNESS_CORE_STORAGE_SESSION_DECODE_ERROR

  constructor(
    readonly sessionId: string,
    message: string,
    options: ErrorOptions = {},
  ) {
    super(message, options)
    this.name = 'HbsHarnessStorageSessionDecodeError'
  }
}

type CoreStateRow = Readonly<{
  schemaVersion: number
  revision: number
  createdAt: number
  updatedAt: number
  modelId: string | null
  systemPrompt: string | null
  systemPromptCachePrefixLength: number | null
  metadataJson: string | null
}>

type CoreMessageRow = Omit<DbMessage, 'historySequence' | 'isComplete'> & Readonly<{
  historySequence: number
  isComplete: number
}>

type CoreTurnRow = Readonly<{
  turnId: string
  turnOrdinal: number
  status: string
  startedAt: number
  completedAt: number | null
  inputMessageId: string
  assistantMessageId: string | null
  assistantMetadataJson: string | null
  runtimeId: string | null
  modelId: string | null
  errorJson: string | null
  outcomeJson: string | null
  samplingCheckpointJson: string | null
  retryOf: string | null
  continuationOf: string | null
  pendingAssistantJson: string | null
  steeringMessageIdsJson: string | null
}>

type CoreTurnOutputRow = Readonly<{
  turnId: string
  outputOrdinal: number
  messageId: string
}>

type CoreCheckpointRow = Readonly<{
  checkpointId: string
  checkpointOrdinal: number
  createdAt: number
  sourceMessageCount: number
  sourceMessageIdsJson: string
  summaryJson: string
  estimatedTokensBefore: number
  estimatedTokensAfter: number
  metadataJson: string | null
}>

type CoreCheckpointPageProjectionRow = Readonly<{
  checkpointId: string
  checkpointOrdinal: number
  createdAt: number
  sourceMessageCount: number
  summaryJson: string
  estimatedTokensBefore: number
  estimatedTokensAfter: number
  metadataJson: string | null
  anchorMessageId: string
}>

export interface HbsHarnessCoreContextCheckpointPageProjection {
  readonly checkpoint: Pick<
    HarnessContextCheckpoint,
    | 'id'
    | 'createdAt'
    | 'sourceMessageCount'
    | 'summary'
    | 'estimatedTokensBefore'
    | 'estimatedTokensAfter'
    | 'metadata'
  >
  readonly anchorMessageId: string
}

export interface HbsHarnessStorageOptions {
  readonly resolveDatabase: () => Database.Database
  /** Optional Main incarnation captured by one active durable runtime binding. */
  readonly runtimeAuthority?: Readonly<{
    readonly sessionId: string
    readonly generation: number
  }>
  /** Controlled Core mutations may save only while owning their matching Main gate. */
  readonly saveOperationOwner?: Extract<
    MainSessionOperationOwner,
    'history_mutation' | 'manual_context_compaction'
  >
}

const messageSelectColumns = (bytes: boolean) => `
  id,
  session_id AS sessionId,
  role,
  ${historyTextColumn('content', bytes)} AS content,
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
  ${historyTextColumn('metadata', bytes)} AS metadata
`
const MESSAGE_SELECT_COLUMNS = messageSelectColumns(false)
const BULK_MESSAGE_SELECT_COLUMNS = messageSelectColumns(true)

function requireIdentifier(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new TypeError(`${label} must be a non-empty string.`)
  }
  return value
}

function requireSafeInteger(value: unknown, label: string, minimum = 0): number {
  if (!Number.isSafeInteger(value) || Number(value) < minimum) {
    throw new TypeError(`${label} must be a safe integer greater than or equal to ${minimum}.`)
  }
  return Number(value)
}

function parseJson(raw: string, label: string, sessionId: string): JsonValue {
  try {
    return JSON.parse(raw) as JsonValue
  } catch (cause) {
    throw new HbsHarnessStorageSessionDecodeError(
      sessionId,
      `${label} is not valid JSON.`,
      { cause },
    )
  }
}

function parseOptionalJsonObject(
  raw: string | null,
  label: string,
  sessionId: string,
): JsonObject | undefined {
  return raw === null ? undefined : parseJson(raw, label, sessionId) as JsonObject
}

function decodePersistedSessionValue<T>(
  sessionId: string,
  label: string,
  decode: () => T,
): T {
  try {
    return decode()
  } catch (cause) {
    if (cause instanceof HbsHarnessStorageSessionDecodeError) throw cause
    if (!(cause instanceof TypeError)) throw cause
    throw new HbsHarnessStorageSessionDecodeError(
      sessionId,
      `${label}: ${cause.message}`,
      { cause },
    )
  }
}

function isolatePersistedSessionIntegrity<T>(
  sessionId: string,
  decode: () => T,
): T {
  try {
    return decode()
  } catch (cause) {
    if (cause instanceof HbsHarnessStorageSessionDecodeError) throw cause
    if (
      !(cause instanceof ContextCompactionSessionHistoryIntegrityError)
      && !(cause instanceof HarnessSessionTranscriptOwnerIntegrityError)
      && !(cause instanceof SessionHistoryLineageIntegrityError)
    ) throw cause
    throw new HbsHarnessStorageSessionDecodeError(
      sessionId,
      `Stored Harness Core session integrity check failed: ${cause.message}`,
      { cause },
    )
  }
}

function serializeOptionalJsonObject(value: JsonObject | undefined): string | null {
  return value === undefined ? null : serializeJson(value)
}

/** Snapshots have crossed the strict Core codec; compare their JSON without a recursive native walk. */
function samePersistedJson(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  const pending: Array<readonly [unknown, unknown]> = [[left, right]]
  while (pending.length > 0) {
    const [previous, next] = pending.pop()!
    if (Object.is(previous, next)) continue
    if (!previous || !next || typeof previous !== 'object' || typeof next !== 'object'
        || Array.isArray(previous) !== Array.isArray(next)) return false
    const keys = Object.keys(previous)
    if (keys.length !== Object.keys(next).length) return false
    for (const key of keys) {
      if (!Object.hasOwn(next, key)) return false
      if (key === 'messageIds') {
        const previousPrefix = readVerifiedStoredSamplingCheckpointPrefix(previous)
        const nextPrefix = readVerifiedStoredSamplingCheckpointPrefix(next)
        if (previousPrefix && nextPrefix) {
          if (previousPrefix.count !== nextPrefix.count || previousPrefix.digest !== nextPrefix.digest) return false
          continue
        }
      }
      pending.push([(previous as Record<string, unknown>)[key], (next as Record<string, unknown>)[key]])
    }
  }
  return true
}

// Only handles installed by this storage owner carry an attested Core digest.
const deferredCoreShapes = new WeakMap<HarnessMessage, Pick<CoreCheckpointMessageShape, 'digest' | 'toolCalls'>>()

export function readCoreHistoryToolCalls(message: HarnessMessage) {
  const shape = deferredCoreShapes.get(message)
  return shape ? shape.toolCalls : message.toolCalls
}

function samePersistedMessage(previous: HarnessMessage, next: HarnessMessage): boolean {
  if (previous === next) return true
  if (previous.id !== next.id) return false
  const previousDigest = deferredCoreShapes.get(previous)?.digest
  const nextDigest = deferredCoreShapes.get(next)?.digest
  if (previousDigest !== undefined || nextDigest !== undefined) {
    if (previousDigest?.startsWith('packed:') || nextDigest?.startsWith('packed:')) {
      if (previousDigest === nextDigest) return true
      return digestCoreCheckpointMessage(previous) === digestCoreCheckpointMessage(next)
    }
    return (previousDigest ?? digestCoreCheckpointMessage(previous))
      === (nextDigest ?? digestCoreCheckpointMessage(next))
  }
  return samePersistedJson(previous, next)
}

function validateSnapshotTransition(
  previous: HarnessSessionSnapshot,
  next: HarnessSessionSnapshot,
): readonly number[] {
  const verifiedChangedTurns = readVerifiedHarnessSnapshotTransition(previous, next)
  if (verifiedChangedTurns !== undefined) return verifiedChangedTurns
  if (
    previous.id !== next.id
    || previous.createdAt !== next.createdAt
    || previous.updatedAt > next.updatedAt
    || previous.messages.length > next.messages.length
    || previous.turns.length > next.turns.length
    || previous.contextCheckpoints.length > next.contextCheckpoints.length
  ) {
    throw new TypeError('Harness session snapshot rewrites durable session identity or history.')
  }
  for (let index = 0; index < previous.messages.length; index += 1) {
    if (!samePersistedMessage(previous.messages[index]!, next.messages[index]!)) {
      throw new TypeError('Harness session messages are append-only.')
    }
  }
  for (let index = 0; index < previous.contextCheckpoints.length; index += 1) {
    if (!samePersistedJson(previous.contextCheckpoints[index], next.contextCheckpoints[index])) {
      throw new TypeError('Harness context checkpoints are append-only.')
    }
  }
  const changedTurns: number[] = []
  for (let index = 0; index < previous.turns.length; index += 1) {
    const turn = previous.turns[index]!
    const nextTurn = next.turns[index]
    if (turn === nextTurn) continue
    if (
      nextTurn === undefined
      || turn.id !== nextTurn.id
      || turn.startedAt !== nextTurn.startedAt
      || turn.inputMessageId !== nextTurn.inputMessageId
      || turn.assistantMessageId !== nextTurn.assistantMessageId
      || !samePersistedJson(turn.assistantMetadata, nextTurn.assistantMetadata)
      || turn.runtimeId !== nextTurn.runtimeId
      || turn.modelId !== nextTurn.modelId
      || turn.outputMessageIds.length > nextTurn.outputMessageIds.length
      || (turn.steeringMessageIds ?? []).some((id, steeringIndex) => id !== nextTurn.steeringMessageIds?.[steeringIndex])
      || turn.outputMessageIds.some((messageId, outputIndex) => (
        messageId !== nextTurn.outputMessageIds[outputIndex]
      ))
    ) {
      throw new TypeError('Harness turn identity and output history are immutable prefixes.')
    }
    if (turn.status !== 'running') {
      if (!samePersistedJson(turn, nextTurn)) throw new TypeError('Terminal Harness turns are immutable.')
      continue
    }
    if (!['running', 'completed', 'failed', 'cancelled'].includes(nextTurn.status)) {
      throw new TypeError('Harness turn status transition is invalid.')
    }
    if (!samePersistedJson(turn, nextTurn)) changedTurns.push(index)
  }
  for (let index = previous.turns.length; index < next.turns.length; index += 1) changedTurns.push(index)
  return changedTurns
}

function sessionExists(database: Database.Database, sessionId: string): boolean {
  return Boolean(database.prepare('SELECT 1 AS present FROM sessions WHERE id = ?').get(sessionId))
}

function requireOrdinaryChatSessionForCoreSave(
  database: Database.Database,
  sessionId: string,
): DbSession {
  const admission = inspectOrdinaryChatSessionAdmissibilityInDatabase(database, sessionId)
  if (admission.status === 'missing') {
    throw new Error('hbs_harness_core_product_session_missing')
  }
  if (admission.status === 'trashed') {
    throw new Error('hbs_harness_core_product_session_trashed')
  }
  if (admission.status === 'selection_ai_reserved') {
    throw new Error('hbs_harness_core_product_session_reserved')
  }
  return admission.session
}

function readCoreState(
  database: Database.Database,
  sessionId: string,
): CoreStateRow | undefined {
  return database.prepare(`
    SELECT
      schema_version AS schemaVersion,
      revision,
      created_at AS createdAt,
      updated_at AS updatedAt,
      model_id AS modelId,
      system_prompt AS systemPrompt,
      system_prompt_cache_prefix_length AS systemPromptCachePrefixLength,
      metadata_json AS metadataJson
    FROM ${HBS_HARNESS_CORE_SESSION_STATE_TABLE}
    WHERE session_id = ?
  `).get(sessionId) as CoreStateRow | undefined
}

function readCoreMessageRows(
  database: Database.Database,
  sessionId: string,
): readonly CoreMessageRow[] {
  const stored = readHistoryTextRows(database, ['content', 'metadata'], bytes => database.prepare(`
    SELECT ${bytes ? BULK_MESSAGE_SELECT_COLUMNS : MESSAGE_SELECT_COLUMNS}
    FROM messages
    WHERE session_id = ?
    ORDER BY history_sequence ASC, rowid ASC
  `).iterate(sessionId)) as CoreMessageRow[]
  const positionsBySequence = stored.some(row => isInheritedPlainMessageMetadata(row.metadata))
    ? new Map<number, SessionHistoryPosition>() : undefined
  const canonical = materializeSessionHistoryRollout(database, { sessionId, positionsBySequence })
  const rows = decodePersistedSessionValue(sessionId, positionsBySequence ? 'Stored inherited message is invalid' : 'Stored image is invalid', () => {
    const resolvedRows = stored.map((row, index) => {
      const position = positionsBySequence?.get(row.historySequence)
      const message = canonical[index]
      return position && message?.historySequence === row.historySequence
        ? hydrateInheritedPlainMessageRow(database, row, { position, message }) : row
    })
    return unpackMessageRows(database, resolvedRows)
  })
  const historyState = requireContextCompactionSessionHistoryState(database, sessionId)
  const session = database.prepare(`
    SELECT message_count AS messageCount
    FROM sessions
    WHERE id = ?
  `).get(sessionId) as { messageCount: number } | undefined
  const expectedNextSequence = (rows.at(-1)?.historySequence ?? 0) + 1
  const rendererVisibleMessageCount = countProductVisibleMessagesInDatabase(database, sessionId)
  if (
    !session
    || session.messageCount !== rendererVisibleMessageCount
    || canonical.length !== rows.length
    || historyState.nextSequence !== expectedNextSequence
  ) {
    throw new HbsHarnessStorageSessionDecodeError(
      sessionId,
      'Core message projection does not match its durable history state.',
    )
  }
  let previousSequence = 0
  rows.forEach((row, index) => {
    const sequence = decodePersistedSessionValue(
      sessionId,
      `messages[${index}].historySequence is invalid`,
      () => requireSafeInteger(
        row.historySequence,
        `messages[${index}].historySequence`,
        1,
      ),
    )
    if (sequence <= previousSequence || row.isComplete !== 1) {
      throw new HbsHarnessStorageSessionDecodeError(
        sessionId,
        'Core message projection order or completion state is invalid.',
      )
    }
    if (!canonical[index] || !sessionHistoryMessagesEqual(canonical[index], row)) {
      throw new HbsHarnessStorageSessionDecodeError(
        sessionId,
        'Core message projection diverges from its canonical lineage.',
      )
    }
    previousSequence = sequence
  })
  return Object.freeze(rows)
}

function readUnindexedCoreMessages(
  database: Database.Database, sessionId: string, rolloutId: string, entries: readonly UnindexedTranscriptEntry[],
): readonly HarnessMessage[] | undefined {
  const rows = getMessagesByIdsFromDatabase(database, sessionId, entries.map(entry => entry.id))
  if (rows.length !== entries.length) return
  for (let index = 0; index < entries.length; index += 1) {
    const row = rows[index]!
    const entry = entries[index]!
    if (row.id !== entry.id || row.historySequence !== entry.sequence || isInheritedPlainMessageMetadata(row.metadata)) return
  }
  const parsedCanonicals = entries.map(entry => parseSessionHistoryMessageSnapshot(entry.payload))
  const unpackedTexts = unpackSessionTextRows(
    database,
    parsedCanonicals,
    (_, index) => [rolloutId, entries[index]!.ordinal],
  )
  const messages: HarnessMessage[] = []
  for (let index = 0; index < entries.length; index += 1) {
    const row = rows[index]!
    const entry = entries[index]!
    const canonical = unpackSessionImages(database, [rolloutId, entry.ordinal], unpackedTexts[index]!)
    if (!sessionHistoryMessagesEqual({ ...canonical, sessionId }, { ...row, historySequence: entry.sequence })) return
    messages.push(decodeHarnessMessageFromHbsDbMessage(row))
  }
  // Certified plain rows cannot own a tool call or settle one. All other rows
  // stay in transcript order so settlements and forwarded attachments are verified together.
  const projected = projectDecodedHarnessTranscriptToHbsDbMessages(sessionId, messages, 'durable')
  return rows.every((row, i) => sessionHistoryMessagesEqual(
    { ...projected[i]!, historySequence: entries[i]!.sequence },
    { ...row, historySequence: entries[i]!.sequence },
  )) ? messages : undefined
}

// Raw rows and canonical lineage are always reread and verified. Recent identical
// rows can reuse their decoded envelopes while the cache survives collection.
type DecodedMessageRead = {
  sessionId: string
  orderedRows: readonly CoreMessageRow[]
  messages: readonly HarnessMessage[]
  rows: Map<string, { row: CoreMessageRow; message: HarnessMessage }>
}
const decodedMessageReads = new WeakMap<Database.Database, WeakRef<DecodedMessageRead>>()

function sameCoreMessageRow(left: CoreMessageRow, right: CoreMessageRow): boolean {
  const leftKeys = Object.keys(left) as (keyof CoreMessageRow)[]
  if (leftKeys.length !== Object.keys(right).length) return false
  for (const key of leftKeys) {
    if (left[key] !== right[key]) return false
  }
  return true
}

function readMessages(database: Database.Database, sessionId: string): readonly HarnessMessage[] {
  const rows = readCoreMessageRows(database, sessionId)
  const previous = decodedMessageReads.get(database)?.deref()
  if (
    previous?.sessionId === sessionId
    && previous.orderedRows.length === rows.length
    && rows.every((row, index) => sameCoreMessageRow(previous.orderedRows[index]!, row))
  ) {
    return previous.messages
  }
  const next = new Map<string, { row: CoreMessageRow; message: HarnessMessage }>()
  const messages = Object.freeze(rows.map((row, index) => {
    const cached = previous?.sessionId === sessionId ? previous.rows.get(row.id) : undefined
    const unchanged = cached && sameCoreMessageRow(cached.row, row)
    const message = unchanged ? cached.message : decodePersistedSessionValue(sessionId, `messages[${index}] is invalid`, () => (
      decodeHarnessMessageFromHbsDbMessage({
        ...row,
        isComplete: true,
      })
    ))
    next.set(row.id, { row, message })
    return message
  }))
  const projectedRows = projectDecodedHarnessTranscriptToHbsDbMessages(sessionId, messages, 'durable')
  rows.forEach((row, index) => {
    const projected = projectedRows[index]
    if (!projected || !sessionHistoryMessagesEqual({
      ...projected,
      historySequence: row.historySequence,
      isComplete: true,
    }, row)) {
      throw new HbsHarnessStorageSessionDecodeError(
        sessionId,
        'Core message read model diverges from its authoritative envelope.',
      )
    }
  })
  decodedMessageReads.set(database, new WeakRef({ sessionId, orderedRows: rows, messages, rows: next }))
  return messages
}

/** Cold turn without a reusable checkpoint. Verify every historical owner and byte
 * digest, then round-trip the full display projection with small, distinct image
 * values. Only the separately decoded messages/immutable handles leave this read.
 */
function readColdPackedTurnMessages(database: Database.Database, sessionId: string): readonly HarnessMessage[] | undefined {
  const verification = new SessionImageVerification(database)
  const ancestorEntries = new Map<string, SessionHistoryCanonicalMessage>()
  const canonical = materializeSessionHistoryRollout(database, { sessionId, imageVerification: verification, ancestorEntries })
  if (verification.hasUnverifiedInline) return
  const stored = database.prepare(`SELECT ${MESSAGE_SELECT_COLUMNS} FROM messages
    WHERE session_id = ? ORDER BY history_sequence`).all(sessionId) as CoreMessageRow[]
  const hydratedRows = hydrateInheritedPlainMessagePage(database, stored, { imageRead: 'text' }, { sessionId, entries: ancestorEntries })
  const rows = unpackSessionTextRows(database, hydratedRows, row => [row.sessionId, row.id])
  const history = requireContextCompactionSessionHistoryState(database, sessionId)
  const visible = database.prepare('SELECT message_count FROM sessions WHERE id = ?').pluck().get(sessionId)
  if (canonical.length !== rows.length || history.nextSequence !== rows.length + 1 || visible !== countProductVisibleMessagesInDatabase(database, sessionId)) {
    throw new HbsHarnessStorageSessionDecodeError(sessionId, 'Core message projection does not match its durable history state.')
  }
  // An inherited body belongs to its immutable entry. If it was packed after
  // the fork, no image reference could have been copied to the child's row.
  const compared = rows.map((row, index) => verification.project(database, storedMessageImageOwner(stored[index]!), row))
  if (verification.hasUnverifiedInline) return
  const messages = compared.map((row, index) => {
    if (row.isComplete !== 1 || row.historySequence !== index + 1 || !sessionHistoryMessagesEqual(canonical[index]!, row)) {
      throw new HbsHarnessStorageSessionDecodeError(sessionId, 'Core message projection diverges from its immutable history.')
    }
    return decodeHarnessMessageFromHbsDbMessage({ ...row, isComplete: true })
  })
  const projected = projectDecodedHarnessTranscriptToHbsDbMessages(sessionId, messages, 'durable')
  const position = getSessionHistoryLineageHead(database, sessionId)
  return rows.map((row, index) => {
    if (!sessionHistoryMessagesEqual({ ...projected[index]!, historySequence: index + 1, isComplete: true }, compared[index]!)) {
      throw new HbsHarnessStorageSessionDecodeError(sessionId, 'Core message projection diverges from its authoritative envelope.')
    }
    const view = projectPackedImageReferences(row)
    if (compared[index] === view) return messages[index]!
    // Even attachment-only rows must leave through the original inverse codec.
    const message = decodeHarnessMessageFromHbsDbMessage({ ...view, isComplete: true })
    const digests = readProjectedImageDigests(view)
    return digests?.size ? deferPackedImageMessage(database, sessionId, position, row, message) : message
  })
}

/** Read just the request retained by this turn. No transcript bodies are needed for its ID binding. */
export function readRetainedCoreTurnInDatabase(database: Database.Database, sessionId: string, turnId?: string, requestId?: string, sampledOnly = false) {
  if (!database.inTransaction) throw new Error('hbs_harness_core_snapshot_read_transaction_required')
  const owner = resolveHarnessSessionTranscriptOwnerInDatabase(database, sessionId)
  if (owner === 'unassigned_v1') assertEmptyUnassignedHarnessSessionTranscriptInDatabase(database, sessionId)
  if (owner !== 'core_v1') return
  const state = database.prepare(`SELECT schema_version AS version, revision FROM ${HBS_HARNESS_CORE_SESSION_STATE_TABLE} WHERE session_id = ?`)
    .get(sessionId) as { version: number; revision: number } | undefined
  if (!state) {
    assertEmptyUninitializedCoreSession(database, sessionId)
    return
  }
  if (state.version !== HARNESS_SESSION_SNAPSHOT_SCHEMA_VERSION) throw new HbsHarnessStorageSessionDecodeError(sessionId, 'Stored Harness Core session schema is unsupported.')
  const selector = requestId !== undefined ? `AND CASE WHEN json_valid(sampling_checkpoint_json)
    THEN json_extract(sampling_checkpoint_json, '$.requestId') END = ? ORDER BY turn_ordinal ASC`
    : turnId !== undefined ? 'AND turn_id = ?' : `${sampledOnly ? 'AND sampling_checkpoint_json IS NOT NULL ' : ''}ORDER BY turn_ordinal DESC`
  const key = requestId ?? turnId
  const turn = database.prepare(`SELECT turn_id AS id, input_message_id AS inputMessageId, status, assistant_message_id AS assistantMessageId, started_at AS startedAt,
    completed_at AS completedAt, sampling_checkpoint_json AS samplingJson FROM ${HBS_HARNESS_CORE_TURNS_TABLE}
    WHERE session_id = ? ${selector} LIMIT 1`).get(sessionId, ...(key === undefined ? [] : [key])) as
    { id: string; inputMessageId: string; status: string; assistantMessageId: string | null; startedAt: number; completedAt: number | null; samplingJson: string | null } | undefined
  if (!turn) return
  const raw = turn.samplingJson
  const proof = raw !== null && readCoreCheckpointReadProofStamp(database, sessionId, state.revision)
  const samplingCheckpoint = raw === null ? undefined : decodePersistedSessionValue(sessionId, 'Stored sampling checkpoint is invalid', () =>
    readStoredSamplingContext(parseJson(raw, 'turn sampling checkpoint', sessionId), Boolean(proof), count =>
      database.prepare('SELECT id FROM messages WHERE session_id = ? ORDER BY history_sequence LIMIT ?').pluck().all(sessionId, count) as string[]))
  if (!proof && samplingCheckpoint?.contextCheckpointIds.length && database.prepare(`SELECT 1 FROM json_each(?) ref
    WHERE NOT EXISTS (SELECT 1 FROM ${HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE} cp
      WHERE cp.session_id = ? AND cp.checkpoint_id = ref.value) LIMIT 1`).get(JSON.stringify(samplingCheckpoint.contextCheckpointIds), sessionId)) {
    throw new HbsHarnessStorageSessionDecodeError(sessionId, 'Stored sampling checkpoint references a missing context checkpoint.')
  }
  return { id: turn.id, inputMessageId: turn.inputMessageId, status: turn.status, assistantMessageId: turn.assistantMessageId, startedAt: turn.startedAt, completedAt: turn.completedAt, samplingCheckpoint }
}

/** An interrupted turn can reserve an assistant ID before its message exists. */
export function readRetainedCoreAssistantMetadataInDatabase(
  database: Database.Database, sessionId: string, turn: { id: string; status: string; assistantMessageId: string | null },
): JsonObject | undefined {
  const binding = database.prepare(`SELECT m.id, o.turn_id AS owner FROM messages m
    LEFT JOIN ${HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE} o ON o.session_id = m.session_id AND o.message_id = m.id
    WHERE m.session_id = @sessionId AND m.id = COALESCE(
      (SELECT id FROM messages WHERE session_id = @sessionId AND id = @assistantId),
      (SELECT msg.id FROM ${HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE} output JOIN messages msg
        ON msg.session_id = output.session_id AND msg.id = output.message_id
        WHERE output.session_id = @sessionId AND output.turn_id = @turnId AND msg.role = 'assistant'
        ORDER BY output.output_ordinal LIMIT 1))`).get({ sessionId, assistantId: turn.assistantMessageId, turnId: turn.id }) as
      { id: string; owner: string | null } | undefined
  if ((binding && binding.owner !== turn.id)
      || (turn.assistantMessageId !== null && turn.status === 'completed' && binding?.id !== turn.assistantMessageId)) {
    throw new HbsHarnessStorageSessionDecodeError(sessionId, 'Retained assistant message has an invalid turn binding.')
  }
  if (!binding) return
  const assistantId = binding.id
  const [row] = getMessagesByIdsFromDatabase(database, sessionId, [assistantId], { imageRead: 'text' })
  const archived = readPackedSessionHistoryMessageAtPosition(database, {
    sessionId, position: getSessionHistoryLineageHead(database, sessionId), messageId: assistantId,
  })
  const archivedText = archived ? unpackSessionTexts(database, archived.owner, archived.message) : null
  // Compare the packed forms when the live and immutable rows encode the same image differently.
  const live = row?.isComplete && row.role === 'assistant' && row.historySequence != null
    ? { ...row, historySequence: row.historySequence } : undefined
  if (!live || !archivedText || (!sessionHistoryMessagesEqual(archivedText, live)
    && !sessionHistoryMessagesEqual(packSessionImages(archivedText).row, packSessionImages(live).row))) {
    throw new HbsHarnessStorageSessionDecodeError(sessionId, 'Retained assistant projection diverges from its canonical lineage.')
  }
  return decodePersistedSessionValue(sessionId, 'Stored assistant message is invalid', () => decodeHarnessMessageFromHbsDbMessage(projectPackedImageReferences(live)).metadata)
}

function readTurns(database: Database.Database, sessionId: string): readonly HarnessTurnSnapshot[] {
  const rows = database.prepare(`
    SELECT
      turn_id AS turnId,
      turn_ordinal AS turnOrdinal,
      status,
      started_at AS startedAt,
      completed_at AS completedAt,
      input_message_id AS inputMessageId,
      assistant_message_id AS assistantMessageId,
      assistant_metadata_json AS assistantMetadataJson,
      runtime_id AS runtimeId,
      model_id AS modelId,
      error_json AS errorJson,
      outcome_json AS outcomeJson,
      sampling_checkpoint_json AS samplingCheckpointJson,
      retry_of AS retryOf,
      continuation_of AS continuationOf,
      pending_assistant_json AS pendingAssistantJson,
      steering_message_ids_json AS steeringMessageIdsJson
    FROM ${HBS_HARNESS_CORE_TURNS_TABLE}
    WHERE session_id = ?
    ORDER BY turn_ordinal ASC
  `).all(sessionId) as CoreTurnRow[]
  const outputRows = database.prepare(`
    SELECT
      turn_id AS turnId,
      output_ordinal AS outputOrdinal,
      message_id AS messageId
    FROM ${HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE}
    WHERE session_id = ?
    ORDER BY turn_id ASC, output_ordinal ASC
  `).all(sessionId) as CoreTurnOutputRow[]
  const turnIds = new Set(rows.map((row) => row.turnId))
  const samplingCheckpoints = decodePersistedSessionValue(sessionId, 'Stored sampling checkpoints are invalid', () =>
    decodeStoredSamplingCheckpoints(rows.map((row, index) => row.samplingCheckpointJson === null ? undefined
      : parseJson(row.samplingCheckpointJson, `turns[${index}].samplingCheckpoint`, sessionId)), count => database.prepare(`
        SELECT id FROM messages WHERE session_id = ? ORDER BY history_sequence ASC LIMIT ?
      `).pluck().all(sessionId, count) as string[]))
  const outputsByTurn = new Map<string, string[]>()
  for (const output of outputRows) {
    if (!turnIds.has(output.turnId)) {
      throw new HbsHarnessStorageSessionDecodeError(
        sessionId,
        'Harness turn output references a missing turn.',
      )
    }
    const values = outputsByTurn.get(output.turnId) ?? []
    if (output.outputOrdinal !== values.length) {
      throw new HbsHarnessStorageSessionDecodeError(
        sessionId,
        'Harness turn output ordinals are not contiguous.',
      )
    }
    values.push(decodePersistedSessionValue(
      sessionId,
      'turn output message id is invalid',
      () => requireIdentifier(output.messageId, 'turn output message id'),
    ))
    outputsByTurn.set(output.turnId, values)
  }
  return Object.freeze(rows.map((row, index) => {
    if (row.turnOrdinal !== index) {
      throw new HbsHarnessStorageSessionDecodeError(
        sessionId,
        'Harness turn ordinals are not contiguous.',
      )
    }
    const error = row.errorJson === null
      ? undefined
      : parseJson(row.errorJson, `turns[${index}].error`, sessionId)
    const assistantMetadata = parseOptionalJsonObject(
      row.assistantMetadataJson,
      `turns[${index}].assistantMetadata`,
      sessionId,
    )
    return Object.freeze({
      id: row.turnId,
      status: row.status as HarnessTurnSnapshot['status'],
      startedAt: row.startedAt,
      ...(row.completedAt === null ? {} : { completedAt: row.completedAt }),
      inputMessageId: row.inputMessageId,
      ...(row.steeringMessageIdsJson === null ? {} : {
        steeringMessageIds: parseJson(row.steeringMessageIdsJson, `turns[${index}].steeringMessageIds`, sessionId) as readonly string[],
      }),
      ...(row.assistantMessageId === null
        ? {} : { assistantMessageId: row.assistantMessageId }),
      ...(assistantMetadata === undefined ? {} : { assistantMetadata }),
      outputMessageIds: Object.freeze(outputsByTurn.get(row.turnId) ?? []),
      ...(row.runtimeId === null ? {} : { runtimeId: row.runtimeId }),
      ...(row.modelId === null ? {} : { modelId: row.modelId }),
      ...(error === undefined ? {} : { error: error as unknown as HarnessTurnSnapshot['error'] }),
      ...(row.outcomeJson === null ? {} : { outcome: parseJson(row.outcomeJson, `turns[${index}].outcome`, sessionId) as unknown as HarnessTurnSnapshot['outcome'] }),
      ...(row.samplingCheckpointJson === null ? {} : { samplingCheckpoint: samplingCheckpoints[index]! }),
      ...(row.retryOf === null ? {} : { retryOf: row.retryOf }),
      ...(row.continuationOf === null ? {} : { continuationOf: row.continuationOf }),
      ...(row.pendingAssistantJson === null ? {} : { pendingAssistant: parseJson(row.pendingAssistantJson, `turns[${index}].pendingAssistant`, sessionId) as unknown as HarnessTurnSnapshot['pendingAssistant'] }),
    })
  }))
}

export function readHbsHarnessCoreContextCheckpointsInDatabase(
  database: Database.Database,
  sessionId: string,
): readonly HarnessContextCheckpoint[] {
  const rows = database.prepare(`
    SELECT
      checkpoint_id AS checkpointId,
      checkpoint_ordinal AS checkpointOrdinal,
      created_at AS createdAt,
      source_message_count AS sourceMessageCount,
      source_message_ids_json AS sourceMessageIdsJson,
      summary_json AS summaryJson,
      estimated_tokens_before AS estimatedTokensBefore,
      estimated_tokens_after AS estimatedTokensAfter,
      metadata_json AS metadataJson
    FROM ${HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE}
    WHERE session_id = ?
    ORDER BY checkpoint_ordinal ASC
  `).all(sessionId) as CoreCheckpointRow[]
  return Object.freeze(rows.map((row, index) => {
    if (row.checkpointOrdinal !== index) {
      throw new HbsHarnessStorageSessionDecodeError(
        sessionId,
        'Harness checkpoint ordinals are not contiguous.',
      )
    }
    return Object.freeze({
      id: row.checkpointId,
      createdAt: row.createdAt,
      sourceMessageCount: row.sourceMessageCount,
      sourceMessageIds: parseJson(
        row.sourceMessageIdsJson,
        `contextCheckpoints[${index}].sourceMessageIds`,
        sessionId,
      ) as unknown as HarnessContextCheckpoint['sourceMessageIds'],
      summary: parseJson(
        row.summaryJson,
        `contextCheckpoints[${index}].summary`,
        sessionId,
      ) as unknown as HarnessContextCheckpoint['summary'],
      estimatedTokensBefore: row.estimatedTokensBefore,
      estimatedTokensAfter: row.estimatedTokensAfter,
      ...(() => {
        const metadata = parseOptionalJsonObject(
          row.metadataJson,
          `contextCheckpoints[${index}].metadata`,
          sessionId,
        )
        return metadata === undefined ? {} : { metadata }
      })(),
    })
  }))
}

/**
 * Reads checkpoint summaries at their true last covered assistant. Renderer
 * pages select visible assistants; Main accounting omits that filter when it
 * already needs the full history. Source ID arrays stay in SQLite.
 */
export function readHbsHarnessCoreContextCheckpointPageProjectionsInDatabase(
  database: Database.Database,
  sessionId: string,
  visibleAssistantMessageIds?: readonly string[],
): readonly HbsHarnessCoreContextCheckpointPageProjection[] {
  if (!database.inTransaction) {
    throw new Error('hbs_harness_core_checkpoint_page_read_transaction_required')
  }
  // Fresh and legacy sessions can be read before Core first initializes its
  // tables. Inspect that specific state without creating schema during a read
  // or treating unrelated SQL/schema failures as an empty checkpoint list.
  const checkpointTable = database.prepare(`
    SELECT 1 AS present FROM sqlite_schema WHERE type = 'table' AND name = ?
  `).get(HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE)
  if (!checkpointTable) return Object.freeze([])
  const assistantMessageIds = visibleAssistantMessageIds === undefined
    ? undefined
    : [...new Set(visibleAssistantMessageIds
        .map((messageId) => requireIdentifier(messageId, 'assistant message id')))]
  if (assistantMessageIds?.length === 0) return Object.freeze([])
  const assistantFilter = assistantMessageIds
    ? `AND message.id IN (${assistantMessageIds.map(() => '?').join(', ')})`
    : ''
  const rows = database.prepare(`
    WITH visible_assistants AS (
      SELECT
        message.id AS anchorMessageId,
        message.history_sequence AS anchorSequence,
        (
          SELECT MIN(later.history_sequence)
          FROM messages later
          WHERE later.session_id = message.session_id
            AND later.role = 'assistant'
            AND later.history_sequence > message.history_sequence
        ) AS nextAssistantSequence
      FROM messages message
      WHERE message.session_id = ?
        AND message.role = 'assistant'
        ${assistantFilter}
    ), visible_checkpoints AS (
      SELECT
        checkpoint.checkpoint_id AS checkpointId,
        checkpoint.checkpoint_ordinal AS checkpointOrdinal,
        checkpoint.created_at AS createdAt,
        checkpoint.source_message_count AS sourceMessageCount,
        checkpoint.summary_json AS summaryJson,
        checkpoint.estimated_tokens_before AS estimatedTokensBefore,
        checkpoint.estimated_tokens_after AS estimatedTokensAfter,
        checkpoint.metadata_json AS metadataJson,
        visible.anchorMessageId AS anchorMessageId,
        visible.anchorSequence AS anchorSequence
      FROM visible_assistants visible
      JOIN ${HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE} checkpoint
        ON checkpoint.session_id = ?
        AND checkpoint.source_message_count >= visible.anchorSequence
        AND (
          visible.nextAssistantSequence IS NULL
          OR checkpoint.source_message_count < visible.nextAssistantSequence
        )
    )
    SELECT
      checkpointId,
      checkpointOrdinal,
      createdAt,
      sourceMessageCount,
      summaryJson,
      estimatedTokensBefore,
      estimatedTokensAfter,
      metadataJson,
      anchorMessageId
    FROM visible_checkpoints
    ORDER BY anchorSequence DESC, checkpointOrdinal DESC
  `).all(
    sessionId,
    ...(assistantMessageIds ?? []),
    sessionId,
  ) as CoreCheckpointPageProjectionRow[]
  return Object.freeze(rows.sort((left, right) => (
    left.checkpointOrdinal - right.checkpointOrdinal
  )).map((row) => {
    const metadata = parseOptionalJsonObject(
      row.metadataJson,
      `contextCheckpoints[${row.checkpointOrdinal}].metadata`,
      sessionId,
    )
    return Object.freeze({
      checkpoint: Object.freeze({
        id: row.checkpointId,
        createdAt: row.createdAt,
        sourceMessageCount: row.sourceMessageCount,
        summary: parseJson(
          row.summaryJson,
          `contextCheckpoints[${row.checkpointOrdinal}].summary`,
          sessionId,
        ) as unknown as HarnessContextCheckpoint['summary'],
        estimatedTokensBefore: row.estimatedTokensBefore,
        estimatedTokensAfter: row.estimatedTokensAfter,
        ...(metadata === undefined ? {} : { metadata }),
      }),
      anchorMessageId: row.anchorMessageId,
    })
  }))
}

function assertEmptyUninitializedCoreSession(
  database: Database.Database,
  sessionId: string,
): void {
  const entries = readSessionHistoryEntryPositions(database, sessionId, getSessionHistoryLineageHead(database, sessionId))
  const historyState = requireContextCompactionSessionHistoryState(database, sessionId)
  const messageCount = Number((database.prepare(`
    SELECT COUNT(*) AS count FROM messages WHERE session_id = ?
  `).get(sessionId) as { count: number }).count)
  const session = database.prepare(`
    SELECT message_count AS messageCount
    FROM sessions
    WHERE id = ?
  `).get(sessionId) as { messageCount: number } | undefined
  if (
    !session
    || entries.size !== 0
    || historyState.nextSequence !== 1
    || messageCount !== 0
    || session.messageCount !== 0
  ) {
    throw new HbsHarnessStorageSessionDecodeError(
      sessionId,
      'Uninitialized Core session has non-empty durable history.',
    )
  }
}

// A read can depend on ancestor rollouts and shared image blobs owned by other sessions.
// Only a snapshot verified against durable rows can be shared between readers on this connection.
function snapshotReadStamp(database: Database.Database) {
  return { ...readCoreDatabaseStamp(database), tempSchema: database.pragma('temp.schema_version', { simple: true }) as number }
}

const verifiedReads = new WeakMap<Database.Database, {
  snapshot: WeakRef<HarnessSessionSnapshot>
  stamp: ReturnType<typeof snapshotReadStamp>
}>()

export function loadHbsHarnessCoreSnapshotInDatabase(database: Database.Database, sessionId: string): HarnessSessionSnapshot | null {
  return loadCoreSnapshot(database, sessionId, false)
}

/** Route fallback only. Context inheritance separately verifies the full source revision. */
export function readHbsHarnessCoreSessionModelId(database: Database.Database, sessionId: string): string | undefined {
  return database.transaction(() => {
    if (!sessionExists(database, sessionId)) return undefined
    return isolatePersistedSessionIntegrity(sessionId, () => {
      if (resolveHarnessSessionTranscriptOwnerInDatabase(database, sessionId) === 'unassigned_v1') {
        assertEmptyUnassignedHarnessSessionTranscriptInDatabase(database, sessionId)
        return undefined
      }
      assertHarnessSessionTranscriptOwnerInDatabase(database, sessionId, 'core_v1')
      const row = database.prepare(`SELECT schema_version AS version, model_id AS modelId
        FROM ${HBS_HARNESS_CORE_SESSION_STATE_TABLE} WHERE session_id=?`).get(sessionId) as { version: unknown; modelId: unknown } | undefined
      if (!row) {
        assertEmptyUninitializedCoreSession(database, sessionId)
        return undefined
      }
      if (row.version !== HARNESS_SESSION_SNAPSHOT_SCHEMA_VERSION || (row.modelId !== null && (typeof row.modelId !== 'string' || !row.modelId.trim()))) {
        throw new HbsHarnessStorageSessionDecodeError(sessionId, 'Stored Harness Core session routing state is unsupported.')
      }
      return row.modelId ?? undefined
    })
  })()
}

export function readVerifiedPackedCoreSnapshot(database: Database.Database, sessionId: string): HarnessSessionSnapshot | null {
  if (!database.prepare('SELECT 1 FROM message_image_refs WHERE owner = ? LIMIT 1').get(sessionId)) return null
  return loadCoreSnapshot(database, sessionId, true)
}

function loadCoreSnapshot(
  database: Database.Database,
  sessionId: string,
  forTurn: boolean,
): HarnessSessionSnapshot | null {
  if (!database.inTransaction) {
    throw new Error('hbs_harness_core_snapshot_read_transaction_required')
  }
  if (!sessionExists(database, sessionId)) return null
  // Reading the session row above pins the SQLite snapshot before sampling data_version.
  const cached = verifiedReads.get(database)
  const cachedSnapshot = cached?.snapshot.deref()
  if (!forTurn && cached && cachedSnapshot?.id === sessionId) {
    const current = snapshotReadStamp(database)
    if (current.changes === cached.stamp.changes && current.dataVersion === cached.stamp.dataVersion
        && current.schemaVersion === cached.stamp.schemaVersion && current.tempSchema === cached.stamp.tempSchema
        && current.foreignKeys === cached.stamp.foreignKeys) return cachedSnapshot
  }
  return isolatePersistedSessionIntegrity(sessionId, () => {
    const owner = resolveHarnessSessionTranscriptOwnerInDatabase(database, sessionId)
    if (owner === 'unassigned_v1') {
      assertEmptyUnassignedHarnessSessionTranscriptInDatabase(database, sessionId)
      return null
    }
    assertHarnessSessionTranscriptOwnerInDatabase(database, sessionId, 'core_v1')
    const state = readCoreState(database, sessionId)
    if (!state) {
      assertEmptyUninitializedCoreSession(database, sessionId)
      return null
    }
    if (state.schemaVersion !== HARNESS_SESSION_SNAPSHOT_SCHEMA_VERSION) {
      throw new HbsHarnessStorageSessionDecodeError(
        sessionId,
        'Stored Harness Core session schema is unsupported.',
      )
    }
    const metadata = parseOptionalJsonObject(state.metadataJson, 'session metadata', sessionId)
    const packedMessages = forTurn ? decodePersistedSessionValue(sessionId, 'Stored image transcript is invalid', () => readColdPackedTurnMessages(database, sessionId)) : undefined
    if (forTurn && !packedMessages) return null
    const snapshot = {
      schemaVersion: HARNESS_SESSION_SNAPSHOT_SCHEMA_VERSION,
      id: sessionId,
      revision: state.revision,
      createdAt: state.createdAt,
      updatedAt: state.updatedAt,
      ...(state.modelId === null ? {} : { modelId: state.modelId }),
      ...(state.systemPrompt === null ? {} : { systemPrompt: state.systemPrompt }),
      ...(state.systemPromptCachePrefixLength === null
        ? {} : { systemPromptCachePrefixLength: state.systemPromptCachePrefixLength }),
      messages: packedMessages ?? decodePersistedSessionValue(sessionId, 'Stored text transcript is invalid', () =>
        readPlainTranscript(database, sessionId, (rolloutId, entries) =>
          readUnindexedCoreMessages(database, sessionId, rolloutId, entries))) ?? readMessages(database, sessionId),
      turns: readTurns(database, sessionId),
      contextCheckpoints: readHbsHarnessCoreContextCheckpointsInDatabase(database, sessionId),
      ...(metadata === undefined ? {} : { metadata }),
    }
    return decodePersistedSessionValue(
      sessionId,
      'Stored Harness Core session snapshot is invalid',
      () => packedMessages ? decodeHarnessDeferredSessionSnapshot(snapshot) : decodeHarnessSessionSnapshot(snapshot),
    )
  })
}

/** Own the read transaction so a verified snapshot is published only after commit.
 * Projections run against the same SQLite snapshot as the envelopes they consume.
 */
export function withVerifiedCoreSnapshot<T>(
  database: Database.Database,
  sessionId: string,
  project: (snapshot: HarnessSessionSnapshot | null) => T,
): T {
  const outermost = !database.inTransaction
  const result = database.transaction(() => {
    const snapshot = loadHbsHarnessCoreSnapshotInDatabase(database, sessionId)
    const verified = outermost && snapshot
      ? { snapshot: new WeakRef(snapshot), stamp: snapshotReadStamp(database) }
      : undefined
    return { value: project(snapshot), verified }
  })()
  // A surrounding transaction can roll back without decreasing total_changes().
  if (result.verified) verifiedReads.set(database, result.verified)
  return result.value
}

/** The provider preflight only needs the part after Core's verified checkpoint. */
export function readVerifiedCoreDispatchBoundaryInDatabase(
  database: Database.Database, sessionId: string,
  retry?: { requestId: string; assistantMessageId: string; userMessageId?: string },
): number | undefined {
  const state = readCoreState(database, sessionId)
  if (!state || state.schemaVersion !== HARNESS_SESSION_SNAPSHOT_SCHEMA_VERSION) return
  const checkpoint = readCoreCheckpointReadProofStamp(database, sessionId, state.revision)
  if (checkpoint || !retry) return checkpoint?.sourceMessageCount
  // Without a compaction checkpoint, an adjacent retry can still use its
  // exact committed input. Core replays the sampling checkpoint from that
  // snapshot. Main admission for an observed Core owner checks the user only.
  const snapshot = currentCommittedRetrySnapshot(database, sessionId)
  const turn = snapshot?.turns.at(-1)
  if (!turn || turn.samplingCheckpoint?.requestId !== retry.requestId || turn.inputMessageId !== retry.userMessageId
    || (turn.assistantMessageId ?? turn.outputMessageIds.at(-1)) !== retry.assistantMessageId) return
  const sequence = database.prepare("SELECT history_sequence FROM messages WHERE session_id = ? AND id = ? AND role = 'user' AND is_complete = 1")
    .pluck().get(sessionId, turn.inputMessageId)
  return typeof sequence === 'number' && Number.isSafeInteger(sequence) && sequence > 0 ? sequence - 1 : undefined
}

/** Admission and asynchronous wake decisions only consume committed turn and message identities. */
export function readCoreWakeStateInDatabase(database: Database.Database, sessionId: string): CoreWakeState | null {
  if (!database.inTransaction) throw new Error('hbs_harness_core_snapshot_read_transaction_required')
  if (resolveHarnessSessionTranscriptOwnerInDatabase(database, sessionId) !== 'core_v1') return null
  const schema = database.prepare(`SELECT schema_version FROM ${HBS_HARNESS_CORE_SESSION_STATE_TABLE} WHERE session_id=?`).pluck().get(sessionId)
  if (schema === undefined) return null
  if (schema !== HARNESS_SESSION_SNAPSHOT_SCHEMA_VERSION) {
    throw new HbsHarnessStorageSessionDecodeError(sessionId, 'Unsupported Core session schema.')
  }
  const rows = database.prepare(`SELECT turn_id AS id, status, input_message_id AS inputMessageId,
    outcome_json IS NOT NULL AS hasOutcome, assistant_metadata_json AS metadata
    FROM ${HBS_HARNESS_CORE_TURNS_TABLE} WHERE session_id=? ORDER BY turn_ordinal`).all(sessionId) as
    { id: string; status: string; inputMessageId: string; hasOutcome: number; metadata: string | null }[]
  const outputs = database.prepare(`SELECT turn_id AS turnId, message_id AS id FROM ${HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE}
    WHERE session_id=? ORDER BY turn_id, output_ordinal`).all(sessionId) as { turnId: string; id: string }[]
  const byTurn = new Map<string, string[]>()
  for (const output of outputs) {
    const ids = byTurn.get(output.turnId)
    if (ids) ids.push(output.id)
    else byTurn.set(output.turnId, [output.id])
  }
  const turns = rows.map(row => ({ id: row.id, inputMessageId: row.inputMessageId, status: row.status,
    outcome: row.hasOutcome ? true : undefined, outputMessageIds: byTurn.get(row.id) ?? [],
    assistantMetadata: parseOptionalJsonObject(row.metadata, 'assistant metadata', sessionId) }))
  const messages = database.prepare('SELECT id, role FROM messages WHERE session_id=? AND is_complete=1 ORDER BY history_sequence')
    .all(sessionId) as Pick<HarnessMessage, 'id' | 'role'>[]
  return { turns, messages }
}

export interface CoreWakeState {
  readonly turns: readonly { id: string; inputMessageId: string; status: string; outcome?: unknown;
    assistantMetadata?: Readonly<JsonObject>; outputMessageIds: readonly string[] }[]
  readonly messages: readonly Pick<HarnessMessage, 'id' | 'role'>[]
}

/** Only read notification ancestry directly when the normalized turn table is sealed. */
export function readCoreNotificationTurnsInDatabase(database: Database.Database, sessionId: string) {
  if (readVerifiedCoreDispatchBoundaryInDatabase(database, sessionId) === undefined) {
    return currentCommittedRetrySnapshot(database, sessionId) ?? readCoreHistoryRewriteSource(database, sessionId)
  }
  const turns = database.prepare(`SELECT turn_id AS id FROM ${HBS_HARNESS_CORE_TURNS_TABLE} WHERE session_id = ?`).all(sessionId) as { id: string }[]
  return { turns }
}

/** Read only committed inputs in this branch. Compaction keeps the original
 * transcript, including the messages covered by the summary. Never hydrate
 * visual history just to check which spoken lines were already included. */
export function readCompletedCoreInputs(database: Database.Database, sessionId: string, ids: readonly string[]) {
  if (!ids.length) return []
  return database.transaction(() => {
    if (resolveHarnessSessionTranscriptOwnerInDatabase(database, sessionId) !== 'core_v1') return []
    if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(HBS_HARNESS_CORE_SESSION_STATE_TABLE)) return []
    const state = readCoreState(database, sessionId)
    if (!state || state.schemaVersion !== HARNESS_SESSION_SNAPSHOT_SCHEMA_VERSION) return []
    const rows = database.prepare(`WITH finished AS (
      SELECT input_message_id, steering_message_ids_json FROM ${HBS_HARNESS_CORE_TURNS_TABLE}
        WHERE session_id = ? AND status = 'completed' AND outcome_json IS NULL
    ) SELECT ${MESSAGE_SELECT_COLUMNS} FROM messages
      WHERE session_id = ? AND role = 'user' AND is_complete = 1
        AND id IN (SELECT value FROM json_each(?))
        AND id IN (SELECT input_message_id FROM finished UNION ALL
          SELECT value FROM finished, json_each(steering_message_ids_json))
      ORDER BY history_sequence`).all(sessionId, sessionId, JSON.stringify(ids)) as CoreMessageRow[]
    if (!rows.length) return []
    const position = readCoreCheckpointReadProofStamp(database, sessionId, state.revision)
      ? undefined : getSessionHistoryLineageHead(database, sessionId)
    return readCoreInputBodies(database, sessionId, rows, position) ?? []
  }).deferred()
}

function readCoreInputBodies(database: Database.Database, sessionId: string, rows: CoreMessageRow[],
  position: ReturnType<typeof getSessionHistoryLineageHead> | undefined) {
  const messages: HarnessMessage[] = []
  const hydrated = unpackSessionTextRows(database,
    hydrateInheritedPlainMessagePage(database, rows, { imageRead: 'text' }), row => [row.sessionId, row.id])
  for (const row of hydrated) {
    if (row.isComplete !== 1) return
    if (position) {
      const archived = readPackedSessionHistoryMessageAtPosition(database, { sessionId, position, messageId: row.id })
      const archivedText = archived && unpackSessionTexts(database, archived.owner, archived.message)
      if (!archivedText || !sessionHistoryMessagesEqual(row, archivedText)) return
    }
    messages.push(decodeHarnessMessageFromHbsDbMessage({ ...projectPackedImageReferences(row), isComplete: true }))
  }
  return messages
}

/** Hydration hints read the Core text parts, including model-only user text. */
export function readPriorCoreHydrationTexts(database: Database.Database, sessionId: string, currentId?: string): string[] | undefined {
  try {
    return database.transaction(() => {
      if (resolveHarnessSessionTranscriptOwnerInDatabase(database, sessionId) !== 'core_v1') return
      const state = readCoreState(database, sessionId)
      if (!state || state.schemaVersion !== HARNESS_SESSION_SNAPSHOT_SCHEMA_VERSION) return
      const cached = currentCommittedRetrySnapshot(database, sessionId)
      if (cached && !cached.contextCheckpoints.length && !cached.messages.some(message => message.role === 'user' && deferredCoreShapes.has(message))) return cached.messages.flatMap(message => {
        if (message.role !== 'user' || message.id === currentId) return []
        const text = message.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n')
        return text ? [text] : []
      })
      const start = database.prepare(`SELECT source_message_count FROM ${HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE}
        WHERE session_id = ? ORDER BY checkpoint_ordinal DESC LIMIT 1`).pluck().get(sessionId) ?? 0
      if (typeof start !== 'number' || !Number.isSafeInteger(start) || start < 0) return
      const rows = database.prepare(`SELECT ${MESSAGE_SELECT_COLUMNS} FROM messages
        WHERE session_id = ? AND history_sequence > ? AND role = 'user' AND id IS NOT ? ORDER BY history_sequence`)
        .all(sessionId, start, currentId ?? null) as CoreMessageRow[]
      const proof = readCoreCheckpointReadProofStamp(database, sessionId, state.revision)
      const unprovedPosition = proof ? undefined : getSessionHistoryLineageHead(database, sessionId)
      if (!proof && start) {
        const checkpoint = database.prepare(`SELECT source_message_ids_json FROM ${HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE}
          WHERE session_id = ? ORDER BY checkpoint_ordinal DESC LIMIT 1`).pluck().get(sessionId)
        const ids: unknown = typeof checkpoint === 'string' ? JSON.parse(checkpoint) : null
        if (!Array.isArray(ids) || ids.length !== start) return
        const prefix = database.prepare('SELECT id FROM messages WHERE session_id = ? ORDER BY history_sequence LIMIT ?').pluck().all(sessionId, start)
        if (prefix.length !== start || prefix.some((id, index) => id !== ids[index])) return
      }
      const texts: string[] = []
      const messages = readCoreInputBodies(database, sessionId, rows, unprovedPosition)
      if (!messages) return
      for (const message of messages) {
        const joined = message.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n')
        if (joined) texts.push(joined)
      }
      return texts
    }).deferred()
  } catch {
    return undefined
  }
}

/** Requires the verified checkpoint and these projected rows to share a read transaction. */
function readVerifiedCoreCheckpointMessagesInDatabase(
  database: Database.Database,
  sessionId: string,
  proof: CoreCheckpointReadProof,
  deferAllImages: boolean,
): readonly HarnessMessage[] {
  const sourceMessageCount = proof.sourceMessageCount
  const rows = database.prepare(`SELECT ${MESSAGE_SELECT_COLUMNS} FROM messages
    WHERE session_id = ? AND history_sequence > ? ORDER BY history_sequence
  `).all(sessionId, sourceMessageCount) as CoreMessageRow[]
  return decodePersistedSessionValue(sessionId, 'Stored checkpoint suffix is invalid', () => {
    const packedRows = unpackSessionTextRows(
      database,
      hydrateInheritedPlainMessagePage(database, rows, { imageRead: 'text' }),
      row => [row.sessionId, row.id],
    )
    // Eager hydration only. All earlier images remain available through the deferred reader.
    let remaining = 6
    const messages = new Array<HarnessMessage>(rows.length)
    for (let index = rows.length - 1; index >= 0; index--) {
      const row = rows[index]!
      if (row.historySequence !== sourceMessageCount + index + 1 || row.isComplete !== 1) {
        throw new TypeError('Stored checkpoint suffix is not contiguous.')
      }
      const packed = packedRows[index]!
      // Assistant display rows often repeat the tool result's images solely in
      // attachments. The inverse Core codec only consumes the envelope.
      const view = projectPackedImageReferences(packed)
      const projected = decodeHarnessMessageFromHbsDbMessage({ ...view, isComplete: true })
      const hasImage = projected.role === 'tool' && projected.content.some(part => part.type === 'image')
      const outsideWindow = hasImage && (projected.modelVisibility === 'history_only' || remaining-- <= 0)
      const contentDigests = readProjectedImageDigests(view)
      if (!contentDigests?.size) {
        messages[index] = projected
      } else if (deferAllImages || outsideWindow || projected.role !== 'tool') {
        messages[index] = deferPackedImageMessage(database, sessionId, proof.position, packed, projected)
      } else {
        messages[index] = row === packed
          ? decodeVerifiedHarnessMessage(row, readSessionImageEnvelope(database, [sessionId, row.id], row))
          : readVerifiedPackedImage(database, sessionId, proof.position, row.id, row.historySequence, packedCoreMessageDigest(packed))
      }
    }
    return messages
  })
}

function packedCoreMessageDigest(entry: Pick<CoreMessageRow, 'metadata' | 'timestamp' | 'id' | 'role'>): string {
  const hash = createHash('sha256').update(JSON.stringify([entry.id, entry.role, entry.timestamp]))
  return `packed:${hash.update(entry.metadata ?? '').digest('hex')}`
}

function readVerifiedPackedImage(
  database: Database.Database, sessionId: string, position: SessionHistoryPosition,
  id: string, sequence: number, digest: string,
): HarnessMessage {
  const archived = readPackedSessionHistoryMessageAtPosition(database, { sessionId, position, messageId: id })
  if (!archived?.message.isComplete || archived.message.historySequence !== sequence) {
    throw new HbsHarnessStorageSessionDecodeError(sessionId, 'Deferred image has no exact history binding.')
  }
  const row = unpackSessionTexts(database, archived.owner, archived.message)
  const packed = row.metadata?.includes('"hbsStoredImageSlotsV1":') ? row : packSessionImages(row).row
  if (packedCoreMessageDigest(packed) !== digest) {
    throw new HbsHarnessStorageSessionDecodeError(sessionId, 'Deferred image differs from its verified history.')
  }
  return decodeVerifiedHarnessMessage(row, readSessionImageEnvelope(database, archived.owner, row))
}

// Bind both the projected text and the ordered image digests to the frozen
// rollout. Explicit reads verify that witness before checking each BLOB hash.
function deferPackedImageMessage(
  database: Database.Database,
  sessionId: string,
  position: SessionHistoryPosition,
  row: CoreMessageRow,
  projected: HarnessMessage,
): HarnessMessage {
  const digest = packedCoreMessageDigest(row)
  const id = row.id
  const sequence = row.historySequence
  const shape = describeVerifiedCoreMessage(projected)
  const handle = createHarnessDeferredMessage(shape,
    () => readVerifiedPackedImage(database, sessionId, position, id, sequence, digest),
    projected.role === 'tool' ? projected.content : undefined)
  deferredCoreShapes.set(handle, { digest, toolCalls: shape.toolCalls })
  return handle
}

function loadCoreTurnWindowInDatabase(database: Database.Database, sessionId: string, allowRunning = false, deferAllImages = false): HarnessSessionSnapshot | undefined {
  const state = readCoreState(database, sessionId)
  if (!state || state.schemaVersion !== HARNESS_SESSION_SNAPSHOT_SCHEMA_VERSION
    || resolveHarnessSessionTranscriptOwnerInDatabase(database, sessionId) !== 'core_v1') return
  const proof = readCoreCheckpointReadProof(database, sessionId, state.revision)
  if (!proof) return
  return isolatePersistedSessionIntegrity(sessionId, () => {
    const contextCheckpoints = readHbsHarnessCoreContextCheckpointsInDatabase(database, sessionId)
    const turns = readTurns(database, sessionId)
    // A running turn needs the separate recovery transaction before admission.
    if (!allowRunning && turns.some(turn => turn.status === 'running')) return
    const suffix = readVerifiedCoreCheckpointMessagesInDatabase(database, sessionId, proof, deferAllImages)
    if (proof.prefix.length + suffix.length + 1 !== proof.nextSequence) return
    const metadata = parseOptionalJsonObject(state.metadataJson, 'session metadata', sessionId)
    const { position } = proof
    const prefix = proof.prefix.map(shape => {
      const { id, historySequence, digest } = shape
      const handle = createHarnessDeferredMessage(shape, () => {
        if (digest.startsWith('packed:')) return readVerifiedPackedImage(database, sessionId, position, id, historySequence, digest)
        const archived = readSessionHistoryMessageAtPosition(database, { sessionId, position, messageId: id })
        if (!archived || archived.historySequence !== historySequence) {
          throw new HbsHarnessStorageSessionDecodeError(sessionId, 'Deferred Core message has no exact history binding.')
        }
        const message = decodeHarnessMessageFromHbsDbMessage(archived)
        if (digestCoreCheckpointMessage(message) !== digest) {
          throw new HbsHarnessStorageSessionDecodeError(sessionId, 'Deferred Core message diverges from its verified history.')
        }
        return message
      })
      deferredCoreShapes.set(handle, { digest, toolCalls: shape.toolCalls })
      return handle
    })
    return decodePersistedSessionValue(sessionId, 'Stored Core turn window is invalid', () => decodeHarnessDeferredSessionSnapshot({
      schemaVersion: HARNESS_SESSION_SNAPSHOT_SCHEMA_VERSION,
      id: sessionId,
      revision: state.revision,
      createdAt: state.createdAt,
      updatedAt: state.updatedAt,
      ...(state.modelId === null ? {} : { modelId: state.modelId }),
      ...(state.systemPrompt === null ? {} : { systemPrompt: state.systemPrompt }),
      ...(state.systemPromptCachePrefixLength === null ? {} : { systemPromptCachePrefixLength: state.systemPromptCachePrefixLength }),
      messages: [...prefix, ...suffix],
      turns,
      contextCheckpoints,
      ...(metadata === undefined ? {} : { metadata }),
    }))
  })
}

function tryLoadCoreTurnWindowInDatabase(database: Database.Database, sessionId: string, allowRunning = false, deferAllImages = false): HarnessSessionSnapshot | undefined {
  try {
    return loadCoreTurnWindowInDatabase(database, sessionId, allowRunning, deferAllImages)
  } catch (error) {
    if (!(error instanceof HbsHarnessStorageSessionDecodeError)) throw error
    return undefined
  }
}

/** History planning needs message identities and tool linkage, including inside a checkpoint. */
export function readCoreHistoryRewriteSource(database: Database.Database, sessionId: string): HarnessSessionSnapshot | null {
  return readCommittedHistorySnapshot(database, sessionId)
    ?? tryLoadCoreTurnWindowInDatabase(database, sessionId, true, true)
    ?? loadCoreSnapshot(database, sessionId, true)
    ?? loadHbsHarnessCoreSnapshotInDatabase(database, sessionId)
}

const messageInsertStatements = new WeakMap<Database.Database, Database.Statement>()

function insertMessageProjectionRow(
  database: Database.Database,
  sessionId: string,
  row: Readonly<DbMessage>,
  historySequence: number,
  storedEntry?: PackedSessionHistoryEntry,
): void {
  if (row.sessionId !== sessionId || row.isComplete !== true) {
    throw new TypeError('Harness Core message projection identity is invalid.')
  }
  const imagePacked: PackedSessionImages = storedEntry ?? packSessionImages(row)
  const textPacked = storedEntry
    ? { row: storedEntry.row, blobs: storedEntry.textBlobs }
    : packSessionTexts({
        ...row,
        attachments: imagePacked.row.attachments ?? null,
        metadata: imagePacked.row.metadata ?? null,
      })
  let insert = messageInsertStatements.get(database)
  if (!insert) {
    insert = database.prepare(`
      INSERT INTO messages (
        id,
        session_id,
        role,
        content,
        backend_type,
        model_id,
        model_label,
        provider_label,
        thinking,
        timestamp,
        history_sequence,
        is_complete,
        agent_name,
        segments,
        tool_calls,
        attachments,
        metadata
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
    `)
    messageInsertStatements.set(database, insert)
  }
  const result = insert.run(
    row.id,
    sessionId,
    row.role,
    textPacked.row.content,
    row.backendType ?? null,
    row.modelId ?? null,
    row.modelLabel ?? null,
    row.providerLabel ?? null,
    textPacked.row.thinking ?? null,
    row.timestamp,
    historySequence,
    row.agentName ?? null,
    textPacked.row.segments ?? null,
    textPacked.row.toolCalls ?? null,
    imagePacked.row.attachments ?? null,
    textPacked.row.metadata ?? null,
  )
  if (result.changes !== 1) throw new Error('hbs_harness_core_message_insert_failed')
  if (storedEntry) {
    linkStoredSessionImages(database, [sessionId, row.id], imagePacked.blobs)
    linkStoredSessionTexts(database, [sessionId, row.id], textPacked.blobs)
  } else {
    retainSessionImages(database, [sessionId, row.id], imagePacked.blobs)
    retainSessionTexts(database, [sessionId, row.id], textPacked.blobs)
  }
}

function appendCoreMessages(
  database: Database.Database,
  snapshot: Pick<HarnessSessionSnapshot, 'id' | 'messages'>,
  firstIndex: number,
  firstSequence: number,
): CommittedToolResult | undefined {
  const sessionId = snapshot.id
  let receipt: CommittedToolResult | undefined
  const lastResultByOwner = new Map<number, number>()
  for (let index = firstIndex; index < snapshot.messages.length; index++) {
    const owner = findToolResultOwner(snapshot.messages, index)
    if (owner !== undefined) lastResultByOwner.set(owner, index)
  }
  const ownersAtSettlement = new Map(Array.from(lastResultByOwner, ([owner, last]) => [last, owner]))
  let plainCandidate: string | undefined
  for (let index = firstIndex; index < snapshot.messages.length; index++) {
    const message = snapshot.messages[index]!
    const historySequence = firstSequence + (index - firstIndex)
    const imageBatch = message.content.some(part => part.type === 'image') ? new SessionImageWriteBatch() : undefined
    const packed = imageBatch && projectHarnessMessagesForStorage(sessionId, [message], message.id, imageBatch)
    const row = packed?.row ?? encodeHarnessMessageToHbsDbMessage(sessionId, message)
    let deferred: ProjectedDeferredToolResult | undefined
    appendSessionHistoryMessageSnapshot(database, {
      sessionId,
      storedBlobs: packed?.blobs,
      message: {
        ...row,
        historySequence,
        isComplete: true,
      },
    }, packed => {
      insertMessageProjectionRow(database, sessionId, row, historySequence, packed)
      deferred = packed.deferred
    })
    if ((message.role === 'user' || message.role === 'assistant') && message.content.length === 1
        && message.content[0]?.type === 'text' && !row.toolCalls && !row.attachments) {
      plainCandidate = message.id
    }
    const owner = ownersAtSettlement.get(index)
    if (owner !== undefined) {
      const sequence = settleHbsToolCallProjection(database, sessionId, snapshot.messages, owner, index, imageBatch)
      // Core commits one settlement before emitting its event. Use the durable
      // assistant owner, which can differ from the live streaming message.
      if (deferred && firstIndex === snapshot.messages.length - 1 && message.toolResult?.status === 'completed'
          && !message.toolResult.isError && deferred.toolName === message.toolResult.toolName && !readHarnessNestedToolSource(message)) {
        receipt = {
          toolName: deferred.toolName, preview: deferred.preview,
          locator: { sessionId, messageId: snapshot.messages[owner]!.id, historySequence: sequence,
            toolCallId: message.toolResult.callId, resultVersion: deferred.resultReadbackVersion },
        }
      }
    }
  }
  if (plainCandidate === undefined) return receipt
  const count = snapshot.messages.length - firstIndex
  if (count === 1) indexPlainMessagePair(database, sessionId, plainCandidate)
  else indexPlainMessageRange(database, sessionId, firstSequence, firstSequence + count)
  return receipt
}

function findToolResultOwner(transcript: readonly HarnessMessage[], resultIndex: number): number | undefined {
  const resultMessage = transcript[resultIndex]!
  const result = resultMessage.toolResult
  const source = readHarnessNestedToolSource(resultMessage)
  const ownerCallId = source?.parentCallId ?? result?.callId
  if (!ownerCallId) return
  let ownerIndex = resultIndex - 1
  while (ownerIndex >= 0 && !readCoreHistoryToolCalls(transcript[ownerIndex]!)?.some((call) => (
      call.id === ownerCallId && (source !== undefined || call.name === result!.toolName)
  ))) ownerIndex--
  if (ownerIndex < 0) throw new TypeError('Harness tool result has no preceding tool call owner.')
  return ownerIndex
}

function settleHbsToolCallProjection(
  database: Database.Database, sessionId: string, transcript: readonly HarnessMessage[],
  ownerIndex: number, resultIndex: number, imageBatch?: SessionImageWriteBatch,
): number {
  const owner = transcript[ownerIndex]!
  // The snapshot codec already verified the entire transcript. Rebuild just
  // this owner's batch, its nested calls and their results. Other async results
  // may interleave here, and completed call IDs may be reused by another owner.
  const selected: HarnessMessage[] = [owner]
  const pending = new Set(owner.toolCalls!.map(call => call.id))
  for (let index = ownerIndex + 1; index <= resultIndex; index++) {
    const message = transcript[index]!
    if (message.toolResult && pending.delete(message.toolResult.callId)) {
      selected.push(message)
    } else if (message.role === 'assistant' && message.toolCalls?.length) {
      const parent = readHarnessNestedToolSource(message)?.parentCallId
      if (parent && pending.has(parent)) {
        selected.push(message)
        for (const call of message.toolCalls) pending.add(call.id)
      }
    }
  }
  const packedOwner = selected.some(message => message.content.some(part => part.type === 'image'))
    ? projectHarnessMessagesForStorage(sessionId, selected, owner.id, imageBatch ?? new SessionImageWriteBatch()) : undefined
  const projectedOwner = packedOwner?.row ?? projectDecodedHarnessTranscriptToHbsDbMessages(sessionId, selected, 'durable')
    .find((message) => message.id === owner.id)
  if (!projectedOwner || typeof projectedOwner.toolCalls !== 'string') {
    throw new TypeError('Harness tool call has no complete HBS projection.')
  }
  const stored = database.prepare(`
    SELECT ${MESSAGE_SELECT_COLUMNS}
    FROM messages
    WHERE session_id = ? AND id = ?
  `).get(sessionId, owner.id) as CoreMessageRow | undefined
  const row = stored && unpackMessageRow(database, stored)
  if (!row || typeof row.toolCalls !== 'string' || row.isComplete !== 1) {
    throw new TypeError('Harness tool call has no durable HBS projection.')
  }
  const toolCalls = projectedOwner.toolCalls
  const attachments = projectedOwner.attachments ?? null
  const segments = projectedOwner.segments ?? null
  appendSessionHistoryMessageSnapshot(database, {
    sessionId,
    storedBlobs: packedOwner?.blobs,
    message: {
      ...row,
      ...(packedOwner ? { metadata: projectedOwner.metadata } : {}),
      isComplete: true,
      toolCalls,
      attachments,
      segments,
    },
  }, packed => {
    const updated = database.prepare(`
      UPDATE messages
      SET content = ?, thinking = ?, tool_calls = ?, attachments = ?, segments = ?, metadata = ?
      WHERE session_id = ? AND id = ? AND history_sequence = ?
    `).run(
      packed.row.content,
      packed.row.thinking,
      packed.row.toolCalls,
      packed.row.attachments,
      packed.row.segments,
      packed.row.metadata,
      sessionId,
      row.id,
      row.historySequence,
    )
    if (updated.changes !== 1) throw new Error('hbs_harness_core_tool_projection_update_failed')
    linkStoredSessionImages(database, [sessionId, row.id], packed.blobs, stored !== row)
    linkStoredSessionTexts(database, [sessionId, row.id], packed.textBlobs, hasStoredTextSlots(stored.metadata))
  })
  return row.historySequence
}

const BRANCH_TURN_COLUMNS = `turn_id, turn_ordinal, status, started_at, completed_at,
  input_message_id, runtime_id, model_id, error_json, assistant_message_id, assistant_metadata_json, outcome_json,
  sampling_checkpoint_json, retry_of, pending_assistant_json, continuation_of, steering_message_ids_json`

function insertBranchTurns(
  database: Database.Database, target: HarnessSessionSnapshot, source: HarnessSessionSnapshot,
): void {
  // The source was decoded in this same transaction. A cut at a steering
  // boundary can rewrite a turn, or omit a later retry sharing its user input.
  let prefix = 0
  while (prefix < target.turns.length && samePersistedJson(target.turns[prefix], source.turns[prefix])) prefix++
  if (prefix) {
    const copied = database.prepare(`INSERT INTO ${HBS_HARNESS_CORE_TURNS_TABLE} (session_id, ${BRANCH_TURN_COLUMNS})
      SELECT ?, ${BRANCH_TURN_COLUMNS} FROM ${HBS_HARNESS_CORE_TURNS_TABLE}
      WHERE session_id = ? AND turn_ordinal < ? ORDER BY turn_ordinal`).run(target.id, source.id, prefix)
    if (copied.changes !== prefix) throw new TypeError('Harness Core branch turn prefix is incomplete.')
    database.prepare(`INSERT INTO ${HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE} (session_id, turn_id, output_ordinal, message_id)
      SELECT ?, output.turn_id, output.output_ordinal, output.message_id FROM ${HBS_HARNESS_CORE_TURNS_TABLE} turn
      JOIN ${HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE} output ON output.session_id = turn.session_id AND output.turn_id = turn.turn_id
      WHERE turn.session_id = ? AND turn.turn_ordinal < ?`).run(target.id, source.id, prefix)
  }
  if (prefix < target.turns.length) writeChangedTurns(database, target.id, target.turns.slice(prefix), [], prefix)
}

function replaceTurns(
  database: Database.Database,
  sessionId: string,
  turns: readonly HarnessTurnSnapshot[],
): void {
  database.prepare(`DELETE FROM ${HBS_HARNESS_CORE_TURNS_TABLE} WHERE session_id = ?`)
    .run(sessionId)
  writeChangedTurns(database, sessionId, turns)
}

/** Normal saves retain immutable turns and append output ownership in place. */
function writeChangedTurns(
  database: Database.Database,
  sessionId: string,
  turns: readonly HarnessTurnSnapshot[],
  previous: readonly HarnessTurnSnapshot[] = [],
  firstOrdinal = 0,
  changedOrdinals?: Iterable<number>,
): void {
  const insertTurn = database.prepare(`
    INSERT INTO ${HBS_HARNESS_CORE_TURNS_TABLE} (
      session_id,
      turn_id,
      turn_ordinal,
      status,
      started_at,
      completed_at,
      input_message_id,
      runtime_id,
      model_id,
      error_json,
      assistant_message_id,
      assistant_metadata_json,
      outcome_json,
      sampling_checkpoint_json,
      retry_of,
      pending_assistant_json,
      continuation_of,
      steering_message_ids_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (session_id, turn_id) DO UPDATE SET
      status = excluded.status,
      completed_at = excluded.completed_at,
      error_json = excluded.error_json,
      outcome_json = excluded.outcome_json,
      sampling_checkpoint_json = excluded.sampling_checkpoint_json,
      retry_of = excluded.retry_of,
      pending_assistant_json = excluded.pending_assistant_json,
      continuation_of = excluded.continuation_of,
      steering_message_ids_json = excluded.steering_message_ids_json
  `)
  const insertOutput = database.prepare(`
    INSERT INTO ${HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE} (
      session_id,
      turn_id,
      output_ordinal,
      message_id
    ) VALUES (?, ?, ?, ?)
  `)
  for (const turnOrdinal of changedOrdinals ?? turns.keys()) {
    const turn = turns[turnOrdinal]!
    const prior = previous[turnOrdinal]
    if (!changedOrdinals && prior && samePersistedJson(prior, turn)) continue
    const sampling = turn.samplingCheckpoint && encodeStoredSamplingCheckpoint(turn.samplingCheckpoint)
    insertTurn.run(
      sessionId,
      turn.id,
      firstOrdinal + turnOrdinal,
      turn.status,
      turn.startedAt,
      turn.completedAt ?? null,
      turn.inputMessageId,
      turn.runtimeId ?? null,
      turn.modelId ?? null,
      turn.error === undefined ? null : JSON.stringify(turn.error),
      turn.assistantMessageId ?? null,
      serializeOptionalJsonObject(turn.assistantMetadata),
      turn.outcome === undefined ? null : JSON.stringify(turn.outcome),
      sampling?.json ?? null,
      turn.retryOf ?? null,
      turn.pendingAssistant === undefined ? null : serializeJson(turn.pendingAssistant as unknown as JsonValue),
      turn.continuationOf ?? null,
      turn.steeringMessageIds === undefined ? null : JSON.stringify(turn.steeringMessageIds),
    )
    turn.outputMessageIds.forEach((messageId, outputOrdinal) => {
      if (outputOrdinal >= (prior?.outputMessageIds.length ?? 0)) {
        insertOutput.run(sessionId, turn.id, outputOrdinal, messageId)
      }
    })
  }
}

function replaceCheckpoints(
  database: Database.Database,
  sessionId: string,
  checkpoints: readonly HarnessContextCheckpoint[],
): void {
  database.prepare(`
    DELETE FROM ${HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE}
    WHERE session_id = ?
  `).run(sessionId)
  appendCheckpoints(database, sessionId, checkpoints)
}

function appendCheckpoints(
  database: Database.Database,
  sessionId: string,
  checkpoints: readonly HarnessContextCheckpoint[],
  firstOrdinal = 0,
): void {
  if (firstOrdinal === checkpoints.length) return
  const insert = database.prepare(`
    INSERT INTO ${HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE} (
      session_id,
      checkpoint_id,
      checkpoint_ordinal,
      created_at,
      source_message_count,
      source_message_ids_json,
      summary_json,
      estimated_tokens_before,
      estimated_tokens_after,
      metadata_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  checkpoints.slice(firstOrdinal).forEach((checkpoint, index) => {
    insert.run(
      sessionId,
      checkpoint.id,
      firstOrdinal + index,
      checkpoint.createdAt,
      checkpoint.sourceMessageCount,
      JSON.stringify(checkpoint.sourceMessageIds),
      JSON.stringify(checkpoint.summary),
      checkpoint.estimatedTokensBefore,
      checkpoint.estimatedTokensAfter,
      serializeOptionalJsonObject(checkpoint.metadata),
    )
  })
}

function insertCoreState(
  database: Database.Database,
  snapshot: HarnessSessionSnapshot,
): void {
  const inserted = database.prepare(`
    INSERT INTO ${HBS_HARNESS_CORE_SESSION_STATE_TABLE} (
      session_id,
      schema_version,
      revision,
      created_at,
      updated_at,
      model_id,
      system_prompt,
      metadata_json,
      system_prompt_cache_prefix_length
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    snapshot.id,
    snapshot.schemaVersion,
    snapshot.revision,
    snapshot.createdAt,
    snapshot.updatedAt,
    snapshot.modelId ?? null,
    snapshot.systemPrompt ?? null,
    serializeOptionalJsonObject(snapshot.metadata),
    snapshot.systemPromptCachePrefixLength ?? null,
  )
  if (inserted.changes !== 1) throw new HarnessStorageConflictError(snapshot.id)
}

function updateCoreState(
  database: Database.Database,
  snapshot: HarnessSessionSnapshot,
  expectedRevision: number,
  previous?: HarnessSessionSnapshot,
): void {
  if (
    previous
    && previous.schemaVersion === snapshot.schemaVersion
    && previous.createdAt === snapshot.createdAt
    && (previous.modelId ?? null) === (snapshot.modelId ?? null)
    && (previous.systemPrompt ?? null) === (snapshot.systemPrompt ?? null)
    && (previous.systemPromptCachePrefixLength ?? null) === (snapshot.systemPromptCachePrefixLength ?? null)
    && samePersistedJson(previous.metadata, snapshot.metadata)
  ) {
    const updated = database.prepare(`
      UPDATE ${HBS_HARNESS_CORE_SESSION_STATE_TABLE}
      SET
        revision = ?,
        updated_at = ?
      WHERE session_id = ? AND revision = ?
    `).run(
      snapshot.revision,
      snapshot.updatedAt,
      snapshot.id,
      expectedRevision,
    )
    if (updated.changes !== 1) throw new HarnessStorageConflictError(snapshot.id)
    return
  }
  const updated = database.prepare(`
    UPDATE ${HBS_HARNESS_CORE_SESSION_STATE_TABLE}
    SET
      schema_version = ?,
      revision = ?,
      created_at = ?,
      updated_at = ?,
      model_id = ?,
      system_prompt = ?,
      metadata_json = ?,
      system_prompt_cache_prefix_length = ?
    WHERE session_id = ? AND revision = ?
  `).run(
    snapshot.schemaVersion,
    snapshot.revision,
    snapshot.createdAt,
    snapshot.updatedAt,
    snapshot.modelId ?? null,
    snapshot.systemPrompt ?? null,
    serializeOptionalJsonObject(snapshot.metadata),
    snapshot.systemPromptCachePrefixLength ?? null,
    snapshot.id,
    expectedRevision,
  )
  if (updated.changes !== 1) throw new HarnessStorageConflictError(snapshot.id)
}

function advanceHbsMessageProjection(
  database: Database.Database,
  snapshot: HarnessSessionSnapshot,
  appendedMessageCount: number,
  nextSequence: number,
  visibleMessageCount = snapshot.messages.filter(isProductVisibleHarnessMessage).length,
): void {
  if (appendedMessageCount > 0) {
    const advanced = database.prepare(`
      UPDATE ${CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE}
      SET revision = revision + 1, next_sequence = ?
      WHERE session_id = ?
    `).run(nextSequence, snapshot.id)
    if (advanced.changes !== 1) {
      throw new Error('hbs_harness_core_history_projection_advance_failed')
    }
  }
  const updated = database.prepare(`
    UPDATE sessions
    SET
      updated_at = MAX(updated_at, ?),
      message_count = ?
    WHERE id = ?
  `).run(
    snapshot.updatedAt,
    visibleMessageCount,
    snapshot.id,
  )
  if (updated.changes !== 1) throw new Error('hbs_harness_core_session_projection_update_failed')
}

function isPlainInheritedBranchMessage(message: HarnessMessage, projection: DbMessage): boolean {
  if ((message.role !== 'user' && message.role !== 'assistant')
    || message.content.some(part => part.type !== 'text') || projection.metadata == null
    || projection.thinking != null || message.assistantParts?.some(part => part.type !== 'text') || projection.toolCalls != null
    || projection.attachments != null || message.providerActivities?.length || message.delivery != null) return false
  const metadata = message.metadata ?? {}
  return Object.keys(metadata).every(key => {
    if (key === HBS_HARNESS_CORE_PRESENTATION_METADATA_KEY || key === CHAT_CALLER_TOOL_SELECTION_METADATA_KEY) return true
    const value = metadata[key]
    if (key === HBS_HARNESS_CORE_PROVIDER_MESSAGE_METADATA_KEY) {
      return isJsonObject(value) && value.schemaVersion === 1 && isJsonObject(value.metadata)
    }
    return key === CHAT_USER_TURN_QUOTES_METADATA_KEY && isJsonObject(value) && value.schemaVersion === 1
      && Array.isArray(value.quotes) && value.quotes.length === 0
  })
}

/** Only a single complete, one-to-one rollout can be read as inherited rows. */
function prepareInheritedPlainBranchProjections(
  database: Database.Database,
  snapshot: HarnessSessionSnapshot,
  messages: readonly DbMessage[],
  historyBase: SessionHistoryPosition | undefined,
): string[] | undefined {
  if (!historyBase || historyBase.endOrdinalExclusive !== messages.length
    || !snapshot.messages.every((message, index) => isPlainInheritedBranchMessage(message, messages[index]!))) return
  const independentRollout = database.prepare(`
    SELECT 1 FROM ${SESSION_HISTORY_ROLLOUTS_TABLE}
    WHERE rollout_id = ? AND history_base_rollout_id IS NULL AND history_base_end_ordinal_exclusive IS NULL
  `).get(historyBase.rolloutId)
  if (!independentRollout) return
  const compatibleEntries = database.prepare(`
    SELECT count(*) FROM ${SESSION_HISTORY_ENTRIES_TABLE}
    WHERE rollout_id = ? AND entry_ordinal < ? AND history_sequence = entry_ordinal + 1 AND item_kind = ?
  `).pluck().get(historyBase.rolloutId, messages.length, SESSION_HISTORY_MESSAGE_SNAPSHOT_ITEM_KIND)
  if (compatibleEntries !== messages.length) return
  return messages.map((message, ordinal) => encodeInheritedPlainMessageMetadata(historyBase.rolloutId, ordinal, message))
}

function writeInheritedPlainBranchProjections(
  database: Database.Database,
  targetSessionId: string,
  sourceSessionId: string,
  references: readonly string[],
): void {
  const written = database.prepare(`
    INSERT INTO messages (
      id, session_id, role, content, backend_type, model_id, model_label,
      provider_label, timestamp, history_sequence, is_complete, metadata
    )
    SELECT source.id, ?, source.role, '', source.backend_type, source.model_id, source.model_label,
      source.provider_label, source.timestamp, source.history_sequence, source.is_complete, refs.value
    FROM json_each(?) refs CROSS JOIN messages source
    WHERE source.session_id = ? AND source.history_sequence = CAST(refs.key AS INTEGER) + 1
    ORDER BY source.history_sequence ASC
  `).run(targetSessionId, JSON.stringify(references), sourceSessionId)
  if (written.changes !== references.length) throw new TypeError('Harness Core branch source message projection is incomplete.')
  const path = `$.${INHERITED_PLAIN_MESSAGE_METADATA_KEY}`
  database.prepare(`
    INSERT INTO ${MESSAGE_TEXT_REFS_TABLE}(owner, slot_key, digest)
    SELECT child.session_id, child.id, inherited.digest
    FROM messages child
    JOIN ${HISTORY_TEXT_REFS_TABLE} inherited ON inherited.owner = json_extract(child.metadata, '${path}[0]')
      AND inherited.slot_key = json_extract(child.metadata, '${path}[1]')
    WHERE child.session_id = ? AND json_valid(child.metadata)
  `).run(targetSessionId)
}

function verifyBranchLineage(
  database: Database.Database,
  sessionId: string,
  projected: readonly DbMessage[],
): void {
  const canonical = materializeSessionHistoryRollout(database, { sessionId })
  if (canonical.length !== projected.length || projected.some((message, index) => !sessionHistoryMessagesEqual(
    { ...message, historySequence: index + 1, isComplete: true }, canonical[index]!,
  ))) throw new TypeError('Harness Core branch snapshot does not match its shared history prefix.')
}

function prepareInheritedBranchProjections(
  database: Database.Database,
  snapshot: HarnessSessionSnapshot,
  projected: readonly DbMessage[],
): readonly (string | null)[] | undefined {
  const head = getSessionHistoryLineageHead(database, snapshot.id)
  const bindings = readSessionHistoryEntryPositions(database, snapshot.id, head)
  const references = projected.map((row, index) => {
    const binding = bindings.get(index + 1)
    const message = snapshot.messages[index]!
    // These ownership and visibility consumers depend on indexed physical
    // projection fields. Keep their rows directly readable in the child.
    if (!binding || binding.messageId !== row.id || binding.position.rolloutId === head.rolloutId || !canInheritBranchProjection(message, row)) return null
    return encodeInheritedPlainMessageMetadata(binding.position.rolloutId, binding.position.endOrdinalExclusive - 1, row, true)
  })
  return references.some(reference => reference !== null) ? references : undefined
}

function canInheritBranchProjection(message: HarnessMessage, row: DbMessage): boolean {
  return message.modelVisibility !== 'history_only'
    && !row.toolCalls?.includes('bundleDigest') && !row.metadata?.includes('bundleDigest')
    && !row.metadata?.includes('hbsApprovalReviews') && !row.metadata?.includes('hbsLiveVoiceCallTurnV1')
}

function recordCoreBranchableCheckpointProof(
  database: Database.Database,
  snapshot: HarnessSessionSnapshot,
  previous?: CoreCheckpointReadProofStamp,
  rewritePrefix?: { proof: CoreCheckpointReadProof; firstChangedSequence: number },
): void {
  recordCoreCheckpointReadProof(database, snapshot, previous, (firstIndex, endIndex) => {
    if (firstIndex === endIndex) return []
    const bindings = readSessionHistoryEntryPositions(database, snapshot.id, getSessionHistoryLineageHead(database, snapshot.id))
    const stored = database.prepare(`SELECT ${MESSAGE_SELECT_COLUMNS} FROM messages
      WHERE session_id = ? AND history_sequence > ? AND history_sequence <= ? ORDER BY history_sequence ASC`)
      .all(snapshot.id, firstIndex, endIndex) as CoreMessageRow[]
    const rows = unpackMessageRows(database, stored, { imageRead: 'text' })
    return snapshot.messages.slice(firstIndex, endIndex).map((message, offset) => {
      const index = firstIndex + offset
      const row = rows[offset]
      const binding = bindings.get(index + 1)
      if (!row || row.id !== message.id || row.historySequence !== index + 1) throw new TypeError('Invalid checkpoint projection order.')
      const branchProjection = binding?.messageId === row.id ? {
        ...createInheritedMessageProjectionWitness(row), rolloutId: binding.position.rolloutId,
        entryOrdinal: binding.position.endOrdinalExclusive - 1,
        eligible: canInheritBranchProjection(message, { ...row, isComplete: true }), hasToolCalls: Boolean(row.toolCalls && row.toolCalls.length > 2),
      } : undefined
      const digest = deferredCoreShapes.get(message)?.digest
      if (digest?.startsWith('packed:') && digest === packedCoreMessageDigest(row)) {
        const view = decodeHarnessMessageFromHbsDbMessage({ ...projectPackedImageReferences(row), isComplete: true })
        return { ...describeVerifiedCoreMessage(view), historySequence: index + 1, digest, branchProjection }
      }
      return createCoreCheckpointMessageShape(message, index, branchProjection)
    })
  }, rewritePrefix)
}

function writeInheritedBranchProjections(
  database: Database.Database,
  targetSessionId: string,
  sourceSessionId: string,
  messages: readonly DbMessage[] | undefined,
  references: readonly (string | null)[],
  _extended = true,
  directRows?: ReadonlyMap<number, CoreMessageRow>,
): void {
  const insertReferences = database.prepare(`
    INSERT INTO messages (
      id, session_id, role, content, backend_type, model_id, model_label, provider_label,
      timestamp, history_sequence, is_complete, agent_name, tool_calls, attachments, metadata
    )
    SELECT source.id, ?, source.role, '', source.backend_type, source.model_id, source.model_label,
      source.provider_label, source.timestamp, source.history_sequence, source.is_complete, source.agent_name,
      CASE WHEN octet_length(source.tool_calls) > 2 THEN ? ELSE NULL END,
      CASE WHEN octet_length(source.attachments) > 2 THEN ? ELSE NULL END,
      refs.value
    FROM json_each(?) refs CROSS JOIN messages source
    WHERE source.session_id = ? AND source.history_sequence = CAST(refs.key AS INTEGER) + ?
    ORDER BY source.history_sequence ASC
  `)
  let startIndex = 0
  let selectEager: Database.Statement | undefined
  const writeRange = (endIndex: number) => {
    if (startIndex === endIndex) return
    const written = insertReferences.run(targetSessionId, INHERITED_TOOL_CALLS_PROJECTION, INHERITED_ATTACHMENTS_PROJECTION,
      JSON.stringify(references.slice(startIndex, endIndex)), sourceSessionId, startIndex + 1)
    if (written.changes !== endIndex - startIndex) throw new TypeError('Harness Core branch source message projection is incomplete.')
  }
  references.forEach((reference, index) => {
    if (reference !== null) return
    writeRange(index)
    if (messages) {
      insertMessageProjectionRow(database, targetSessionId, messages[index]!, index + 1)
    } else {
      // A sealed source can copy a direct-owner row without decoding its body.
      selectEager ??= database.prepare(`INSERT INTO messages (
        id, session_id, role, content, backend_type, model_id, model_label, provider_label, thinking, timestamp,
        history_sequence, is_complete, agent_name, segments, tool_calls, attachments, metadata
      ) SELECT id, ?, role, content, backend_type, model_id, model_label, provider_label, thinking, timestamp,
        history_sequence, is_complete, agent_name, segments, tool_calls, attachments, metadata
      FROM messages WHERE session_id = ? AND history_sequence = ?`)
      if (selectEager.run(targetSessionId, sourceSessionId, index + 1).changes !== 1) {
        throw new TypeError('Harness Core branch source message projection is incomplete.')
      }
    }
    const direct = directRows?.get(index)
    if (direct) {
      // A late replay is child-owned. The source row could itself have been
      // inherited from a position outside this cut; store its resolved packed fields.
      const packedDirect = packSessionTexts(direct)
      database.prepare(`UPDATE messages SET content=?, metadata=?, attachments=?, thinking=?, tool_calls=?, segments=?
        WHERE session_id=? AND history_sequence=?`).run(
        packedDirect.row.content,
        packedDirect.row.metadata,
        packedDirect.row.attachments,
        packedDirect.row.thinking,
        packedDirect.row.toolCalls,
        packedDirect.row.segments,
        targetSessionId,
        index + 1,
      )
      retainSessionTexts(database, [targetSessionId, direct.id], packedDirect.blobs, true)
    }
    startIndex = index + 1
  })
  writeRange(references.length)

  const path = `$.${INHERITED_PLAIN_MESSAGE_METADATA_KEY}`
  // Retain the exact image & text owner references; large bytes stay in CAS.
  database.prepare(`
    INSERT INTO message_image_refs(owner, slot_key, digest)
    SELECT child.session_id, child.id, inherited.digest
    FROM messages child
    JOIN history_image_refs inherited ON inherited.owner = json_extract(child.metadata, '${path}[0]')
      AND inherited.slot_key = json_extract(child.metadata, '${path}[1]')
    WHERE child.session_id = ? AND json_valid(child.metadata)
  `).run(targetSessionId)
  database.prepare(`
    INSERT OR IGNORE INTO ${MESSAGE_TEXT_REFS_TABLE}(owner, slot_key, digest)
    SELECT child.session_id, child.id, inherited.digest
    FROM messages child
    JOIN ${HISTORY_TEXT_REFS_TABLE} inherited ON inherited.owner = json_extract(child.metadata, '${path}[0]')
      AND inherited.slot_key = json_extract(child.metadata, '${path}[1]')
    WHERE child.session_id = ? AND json_valid(child.metadata)
  `).run(targetSessionId)
  if (selectEager) {
    database.prepare(`
      INSERT INTO message_image_refs(owner, slot_key, digest)
      SELECT child.session_id, child.id, source.digest FROM message_image_refs source
      JOIN messages child ON child.session_id = ? AND child.id = source.slot_key
      WHERE source.owner = ? AND (NOT json_valid(child.metadata) OR json_type(child.metadata, '${path}') IS NULL)
    `).run(targetSessionId, sourceSessionId)
    database.prepare(`
      INSERT OR IGNORE INTO ${MESSAGE_TEXT_REFS_TABLE}(owner, slot_key, digest)
      SELECT child.session_id, child.id, source.digest FROM ${MESSAGE_TEXT_REFS_TABLE} source
      JOIN messages child ON child.session_id = ? AND child.id = source.slot_key
      WHERE source.owner = ? AND (NOT json_valid(child.metadata) OR json_type(child.metadata, '${path}') IS NULL)
    `).run(targetSessionId, sourceSessionId)
  }
}

function verifyInheritedBranchSnapshot(
  database: Database.Database,
  snapshot: HarnessSessionSnapshot,
  projected: readonly DbMessage[],
  references: readonly (string | null)[],
  extended = false,
): void {
  // The verified payload belongs to the lineage already. Compare the durable
  // target rows and Core state without loading each referenced payload again.
  verifyBranchLineage(database, snapshot.id, projected)
  const rows = database.prepare(`
    SELECT ${MESSAGE_SELECT_COLUMNS} FROM messages WHERE session_id = ? ORDER BY history_sequence ASC
  `).all(snapshot.id) as CoreMessageRow[]
  const state = readCoreState(database, snapshot.id)
  const history = requireContextCompactionSessionHistoryState(database, snapshot.id)
  const rowsMatch = rows.length === projected.length && rows.every((row, index) => {
    const message = projected[index]!
    const reference = references[index]
    return sessionHistoryMessagesEqual({
      ...message,
      ...(reference == null ? {} : { content: '', metadata: reference, segments: null }),
      ...(reference != null && extended ? {
        thinking: null,
        attachments: message.attachments && message.attachments.length > 2 ? INHERITED_ATTACHMENTS_PROJECTION : null,
        toolCalls: message.toolCalls && message.toolCalls.length > 2 ? INHERITED_TOOL_CALLS_PROJECTION : null,
      } : {}),
      historySequence: index + 1, isComplete: true,
    }, reference == null ? unpackMessageRow(database, row) : row)
  })
  if (!rowsMatch || history.revision !== 1 || history.nextSequence !== projected.length + 1 || !samePersistedJson(state, {
    schemaVersion: snapshot.schemaVersion,
    revision: snapshot.revision,
    createdAt: snapshot.createdAt,
    updatedAt: snapshot.updatedAt,
    modelId: snapshot.modelId ?? null,
    systemPrompt: snapshot.systemPrompt ?? null,
    systemPromptCachePrefixLength: snapshot.systemPromptCachePrefixLength ?? null,
    metadataJson: serializeOptionalJsonObject(snapshot.metadata),
  } satisfies CoreStateRow) || !samePersistedJson(readTurns(database, snapshot.id), snapshot.turns)
    || !samePersistedJson(readHbsHarnessCoreContextCheckpointsInDatabase(database, snapshot.id), snapshot.contextCheckpoints)) {
    throw new TypeError('Committed Harness Core branch snapshot failed verification.')
  }
}

function copyBranchMessageProjections(
  database: Database.Database,
  targetSessionId: string,
  sourceSessionId: string,
  projectedMessages: readonly DbMessage[],
): void {
  const referencePrefix = `{"${INHERITED_PLAIN_MESSAGE_METADATA_KEY}":`
  const sourceReferences = new Set(database.prepare(`
    SELECT id FROM messages WHERE session_id = ? AND history_sequence <= ? AND substr(metadata, 1, ?) = ?
  `).pluck().all(sourceSessionId, projectedMessages.length, referencePrefix.length, referencePrefix))
  // Rich messages still use the normal codec. The eager compatibility path
  // also writes an ordinary row when the source itself inherited the payload.
  const copyMessageRange = database.prepare(`
    INSERT INTO messages (
      id, session_id, role, content, backend_type, model_id, model_label,
      provider_label, thinking, timestamp, history_sequence, is_complete,
      agent_name, segments, tool_calls, attachments, metadata
    )
    SELECT id, ?, role, content, backend_type, model_id, model_label,
      provider_label, thinking, timestamp, history_sequence, is_complete,
      agent_name, segments, tool_calls, attachments, metadata
    FROM messages
    WHERE session_id = ? AND history_sequence BETWEEN ? AND ?
    ORDER BY history_sequence ASC
  `)
  const copyTextRefsRange = database.prepare(`
    INSERT OR IGNORE INTO ${MESSAGE_TEXT_REFS_TABLE} (owner, slot_key, digest)
    SELECT ?, source.slot_key, source.digest
    FROM ${MESSAGE_TEXT_REFS_TABLE} source
    JOIN messages m ON m.session_id = source.owner AND m.id = source.slot_key
    WHERE source.owner = ? AND m.history_sequence BETWEEN ? AND ?
  `)
  let nextSequence = 1
  const copyThrough = (historySequence: number) => {
    if (nextSequence > historySequence) return
    const copied = copyMessageRange.run(targetSessionId, sourceSessionId, nextSequence, historySequence)
    if (copied.changes !== historySequence - nextSequence + 1) {
      throw new TypeError('Harness Core branch source message projection is incomplete.')
    }
    copyTextRefsRange.run(targetSessionId, sourceSessionId, nextSequence, historySequence)
  }
  projectedMessages.forEach((message, index) => {
    if (!sourceReferences.has(message.id) && !projectionMayContainSessionImages(message)) return
    const historySequence = index + 1
    copyThrough(historySequence - 1)
    insertMessageProjectionRow(database, targetSessionId, message, historySequence)
    nextSequence = historySequence + 1
  })
  copyThrough(projectedMessages.length)
}

interface VerifiedSparseCoreBranchSource {
  readonly state: CoreStateRow
  readonly proof: CoreCheckpointReadProof
  readonly throughMessageId: string
  readonly references?: readonly (string | null)[]
  readonly extended?: boolean
}

/** A whole-head fork can reuse the sealed reference rows without hydrating them. */
export function readVerifiedSparseCoreBranchSource(
  database: Database.Database,
  sessionId: string,
  explicitThroughMessageId?: string,
): VerifiedSparseCoreBranchSource | undefined {
  const state = readCoreState(database, sessionId)
  if (!state || state.schemaVersion !== HARNESS_SESSION_SNAPSHOT_SCHEMA_VERSION) return
  const proof = readCoreCheckpointReadProof(database, sessionId, state.revision)
  if (!proof || proof.sourceMessageCount >= proof.nextSequence) return
  if (database.prepare(`SELECT 1 FROM ${HBS_HARNESS_CORE_TURNS_TABLE}
    WHERE session_id = ? AND status = 'running' LIMIT 1`).get(sessionId)) return
  const marker = `{"${INHERITED_PLAIN_MESSAGE_METADATA_KEY}":`
  // An independent rollout has no inherited projections. Avoid visiting its
  // message bodies to distinguish reference markers from ordinary metadata.
  const mayInherit = Boolean(database.prepare(`SELECT 1 FROM ${SESSION_HISTORY_ROLLOUTS_TABLE}
    WHERE rollout_id = ? AND history_base_rollout_id IS NOT NULL`).get(proof.position.rolloutId))
  const inheritedMetadata = mayInherit
    ? 'CASE WHEN octet_length(content) = 0 AND substr(metadata, 1, ?) = ? THEN metadata END'
    : 'NULL'
  const rows = database.prepare(`
    SELECT id, role, timestamp, history_sequence AS sequence,
      is_complete AS isComplete,
      ${inheritedMetadata} AS reference
    FROM messages WHERE session_id = ? ORDER BY history_sequence ASC
  `).all(...(mayInherit ? [marker.length, marker, sessionId] : [sessionId])) as {
    id: string; role: string; timestamp: number; sequence: number; isComplete: number; reference: string | null;
  }[]
  if (rows.length !== proof.nextSequence - 1 || rows.some((row, index) => row.isComplete !== 1 || row.sequence !== index + 1)) return
  if (proof.prefix.some((message, index) => {
    const row = rows[index]!
    return row.id !== message.id || row.role !== message.role || row.timestamp !== message.createdAt
  })) return
  const throughMessageId = rows.at(-1)?.id
  if (!throughMessageId) return
  if (explicitThroughMessageId !== undefined) {
    if (explicitThroughMessageId !== throughMessageId || rows.at(-1)?.role !== 'assistant') return
    // An explicit assistant cut retains the full snapshot only at the last
    // owned output and when its before-boundary policy drops no checkpoint.
    const finalOutput = database.prepare(`SELECT 1 FROM ${HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE} selected
      WHERE selected.session_id = ? AND selected.message_id = ? AND NOT EXISTS (
        SELECT 1 FROM ${HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE} later WHERE later.session_id = selected.session_id
          AND later.turn_id = selected.turn_id AND later.output_ordinal > selected.output_ordinal
      )`).get(sessionId, throughMessageId)
    const boundaryCheckpoint = database.prepare(`SELECT 1 FROM ${HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE}
      WHERE session_id = ? AND source_message_count >= ? LIMIT 1`).get(sessionId, rows.length)
    if (!finalOutput || boundaryCheckpoint) return
  }
  if (rows.every(row => row.reference != null)) return { state, proof, throughMessageId }
  const bindings = readSessionHistoryEntryPositions(database, sessionId, proof.position)
  const suffix = unpackMessageRows(database, database.prepare(`SELECT ${MESSAGE_SELECT_COLUMNS} FROM messages
    WHERE session_id = ? AND history_sequence > ? ORDER BY history_sequence ASC`)
    .all(sessionId, proof.sourceMessageCount) as CoreMessageRow[], { imageRead: 'text' })
  const references = rows.map((row, index) => {
    if (row.reference) return row.reference
    const binding = bindings.get(row.sequence)
    if (!binding || binding.messageId !== row.id) return null
    const ordinal = binding.position.endOrdinalExclusive - 1
    const prefix = proof.prefix[index]
    if (prefix) {
      const witness = prefix.branchProjection
      if (!witness?.eligible || witness.rolloutId !== binding.position.rolloutId || witness.entryOrdinal !== ordinal) return null
      return encodeInheritedMessageProjectionWitness(witness.rolloutId, ordinal, witness)
    }
    const suffixIndex = index - proof.sourceMessageCount
    const suffixRow = suffix[suffixIndex]
    if (!suffixRow || suffixRow.id !== row.id || suffixRow.historySequence !== row.sequence) return null
    const projected = { ...suffixRow, isComplete: true }
    if (!canInheritBranchProjection(decodeHarnessMessageFromHbsDbMessage(projectPackedImageReferences(projected)), projected)) return null
    return encodeInheritedPlainMessageMetadata(binding.position.rolloutId, ordinal, projected, true)
  })
  const extended = references.some((reference, index) => reference !== null && rows[index]!.reference === null)
  if (!extended && references.every(reference => reference === null)) return { state, proof, throughMessageId }
  return { state, proof, throughMessageId, references, extended }
}

export function initializeVerifiedSparseCoreBranchInDatabase(
  database: Database.Database,
  sourceSessionId: string,
  targetSessionId: string,
  createdAt: number,
  source: VerifiedSparseCoreBranchSource,
): void {
  if (!database.inTransaction) throw new Error('hbs_harness_core_branch_snapshot_transaction_required')
  const inserted = database.prepare(`
    INSERT INTO ${HBS_HARNESS_CORE_SESSION_STATE_TABLE} (
      session_id, schema_version, revision, created_at, updated_at, model_id, system_prompt,
      system_prompt_cache_prefix_length, metadata_json
    ) SELECT ?, schema_version, 0, ?, ?, model_id, system_prompt, system_prompt_cache_prefix_length, metadata_json
      FROM ${HBS_HARNESS_CORE_SESSION_STATE_TABLE} WHERE session_id = ?
  `).run(targetSessionId, createdAt, createdAt, sourceSessionId)
  if (inserted.changes !== 1) throw new HarnessStorageConflictError(targetSessionId)

  // These columns are storage-owned schema fields. Copy and compare the small
  // projection records and normalized Core state inside the same transaction.
  const copyRows = (table: string, owner: string, columns: string, order?: string) => {
    const written = database.prepare(`INSERT INTO ${table} (${owner}, ${columns})
      SELECT ?, ${columns} FROM ${table} WHERE ${owner} = ? ${order ? `ORDER BY ${order}` : ''}`)
      .run(targetSessionId, sourceSessionId)
    const count = database.prepare(`SELECT count(*) FROM ${table} WHERE ${owner} = ?`).pluck()
    const diverges = database.prepare(`SELECT 1 FROM (
      SELECT ${columns} FROM ${table} WHERE ${owner} = ? EXCEPT SELECT ${columns} FROM ${table} WHERE ${owner} = ?
    ) LIMIT 1`).get(sourceSessionId, targetSessionId)
    if (diverges || written.changes !== count.get(sourceSessionId) || written.changes !== count.get(targetSessionId)) {
      throw new TypeError('Committed Harness Core branch snapshot failed verification.')
    }
  }
  if (source.references) {
    writeInheritedBranchProjections(database, targetSessionId, sourceSessionId, undefined, source.references, source.extended)
    const count = database.prepare(`SELECT count(*) FROM json_each(?) refs
      CROSS JOIN messages child CROSS JOIN messages source
      WHERE child.session_id = ? AND child.history_sequence = CAST(refs.key AS INTEGER) + 1
        AND source.session_id = ? AND source.history_sequence = child.history_sequence
        AND child.id = source.id AND child.role = source.role
        AND child.timestamp = source.timestamp AND child.is_complete = source.is_complete
        AND child.backend_type IS source.backend_type AND child.model_id IS source.model_id
        AND child.model_label IS source.model_label AND child.provider_label IS source.provider_label
        AND child.agent_name IS source.agent_name AND (
          (refs.type = 'null' AND child.content IS source.content AND child.metadata IS source.metadata
            AND child.thinking IS source.thinking AND child.segments IS source.segments
            AND child.attachments IS source.attachments AND child.tool_calls IS source.tool_calls)
          OR (refs.type = 'text' AND child.metadata = refs.value AND child.content = ''
            AND child.thinking IS NULL AND child.segments IS NULL
            AND child.attachments IS CASE WHEN octet_length(source.attachments) > 2 THEN ? ELSE NULL END
            AND child.tool_calls IS CASE WHEN octet_length(source.tool_calls) > 2 THEN ? ELSE NULL END)
        )`)
      .pluck().get(
        JSON.stringify(source.references),
        targetSessionId,
        sourceSessionId,
        INHERITED_ATTACHMENTS_PROJECTION,
        INHERITED_TOOL_CALLS_PROJECTION,
      )
    if (count !== source.references.length) throw new TypeError('Committed Harness Core branch snapshot failed verification.')
  } else {
    copyRows('messages', 'session_id', `id, role, content, backend_type, model_id, model_label,
      provider_label, thinking, timestamp, history_sequence, is_complete, agent_name, segments, tool_calls, attachments, metadata`, 'history_sequence ASC')
    copyRows('message_image_refs', 'owner', 'slot_key, digest')
    copyRows(MESSAGE_TEXT_REFS_TABLE, 'owner', 'slot_key, digest')
  }
  copyRows(HBS_HARNESS_CORE_TURNS_TABLE, 'session_id', BRANCH_TURN_COLUMNS)
  copyRows(HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE, 'session_id', 'turn_id, output_ordinal, message_id')
  copyRows(HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE, 'session_id', `checkpoint_id, checkpoint_ordinal, created_at,
    source_message_count, source_message_ids_json, summary_json, estimated_tokens_before, estimated_tokens_after, metadata_json`)

  const history = database.prepare(`UPDATE ${CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE}
    SET revision = 1, next_sequence = ? WHERE session_id = ? AND revision = 0 AND next_sequence = 1`)
    .run(source.proof.nextSequence, targetSessionId)
  const session = database.prepare('UPDATE sessions SET message_count = ? WHERE id = ? AND message_count = 0')
    .run(source.proof.visibleMessageCount, targetSessionId)
  const stamp = readCoreCheckpointReadProofStamp(database, sourceSessionId, source.state.revision)
  if (history.changes !== 1 || session.changes !== 1 || !stamp || stamp.historyRevision !== source.proof.historyRevision
    || !samePersistedJson(stamp.position, source.proof.position)
    || !samePersistedJson(readCoreState(database, targetSessionId), { ...source.state, revision: 0, createdAt, updatedAt: createdAt })) {
    throw new TypeError('Committed Harness Core branch snapshot failed verification.')
  }
  cloneCoreCheckpointReadProofForVerifiedFork(database, sourceSessionId, targetSessionId, source.state.revision)
}

/**
 * Initializes a create-only Core branch after its target product row and
 * branch-reference lineage have been created in the same SQLite transaction.
 * The lineage is authoritative: every projected Core message must match its
 * materialized shared prefix exactly before the transaction commits.
 */
export function initializeHbsHarnessCoreBranchSnapshotInDatabase(
  database: Database.Database,
  snapshotInput: HarnessSessionSnapshot,
  source: HarnessSessionSnapshot,
  historyBase?: SessionHistoryPosition,
): void {
  if (!database.inTransaction) {
    throw new Error('hbs_harness_core_branch_snapshot_transaction_required')
  }
  const sourceSessionId = source.id
  const snapshot = decodeHarnessSessionSnapshotBoundary(snapshotInput)
  if (snapshot.revision !== 0 || snapshot.messages.length === 0) {
    throw new TypeError('Harness Core branch snapshot must be a non-empty revision-0 snapshot.')
  }
  const productSession = requireOrdinaryChatSessionForCoreSave(database, snapshot.id)
  if (!isHbsHarnessCoreSessionProfile(productSession.metadata)) {
    throw new Error('hbs_harness_core_session_profile_required')
  }
  assertHarnessSessionTranscriptOwnerInDatabase(database, snapshot.id, 'core_v1')
  if (productSession.createdAt !== snapshot.createdAt) {
    throw new TypeError('Harness Core branch creation timestamp does not match its product session.')
  }

  const historyState = requireContextCompactionSessionHistoryState(database, snapshot.id)
  const projectedMessageCount = Number((database.prepare(`
    SELECT COUNT(*) AS count FROM messages WHERE session_id = ?
  `).get(snapshot.id) as { count: number }).count)
  const coreOwnedRowCount = Number((database.prepare(`
    SELECT
      (SELECT COUNT(*) FROM ${HBS_HARNESS_CORE_SESSION_STATE_TABLE} WHERE session_id = ?)
      + (SELECT COUNT(*) FROM ${HBS_HARNESS_CORE_TURNS_TABLE} WHERE session_id = ?)
      + (SELECT COUNT(*) FROM ${HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE} WHERE session_id = ?)
      + (SELECT COUNT(*) FROM ${HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE} WHERE session_id = ?)
      AS count
  `).get(snapshot.id, snapshot.id, snapshot.id, snapshot.id) as { count: number }).count)
  if (
    productSession.messageCount !== 0
    || projectedMessageCount !== 0
    || coreOwnedRowCount !== 0
    || historyState.revision !== 0
    || historyState.nextSequence !== 1
  ) {
    throw new HarnessStorageConflictError(snapshot.id)
  }

  if (snapshot.messages.some(message => deferredCoreShapes.get(message)?.digest?.startsWith('packed:'))) {
    const count = snapshot.messages.length
    const rows = database.prepare(`SELECT ${MESSAGE_SELECT_COLUMNS} FROM messages WHERE session_id = ?
      AND history_sequence <= ? ORDER BY history_sequence`).all(source.id, count) as CoreMessageRow[]
    const childHead = getSessionHistoryLineageHead(database, snapshot.id)
    const bindings = readSessionHistoryEntryPositions(database, snapshot.id, childHead)
    const resolved = unpackMessageRows(database, rows, { imageRead: 'text' })
    const directRows = new Map<number, CoreMessageRow>()
    const references = resolved.map((row, index) => {
      const binding = bindings.get(index + 1)
      const message = snapshot.messages[index]!
      if (row.id !== message.id || binding?.messageId !== row.id) throw new TypeError('Invalid packed branch history binding.')
      // Replayed entries live in the child's own rollout, so keep their live rows directly readable.
      if (binding.position.rolloutId === childHead.rolloutId || !canInheritBranchProjection(message, { ...row, isComplete: true })) {
        if (isInheritedPlainMessageMetadata(rows[index]!.metadata)) directRows.set(index, row)
        return null
      }
      return encodeInheritedPlainMessageMetadata(binding.position.rolloutId, binding.position.endOrdinalExclusive - 1, row, true)
    })
    insertCoreState(database, snapshot)
    writeInheritedBranchProjections(database, snapshot.id, source.id, undefined, references, true, directRows)
    insertBranchTurns(database, snapshot, source)
    replaceCheckpoints(database, snapshot.id, snapshot.contextCheckpoints)
    advanceHbsMessageProjection(database, snapshot, count, count + 1)
    const target = loadCoreSnapshot(database, snapshot.id, true)
    if (!target || target.messages.length !== count
        || !target.messages.every((message, index) => samePersistedMessage(message, snapshot.messages[index]!))
        || target.id !== snapshot.id || target.revision !== snapshot.revision || target.createdAt !== snapshot.createdAt
        || target.updatedAt !== snapshot.updatedAt || target.modelId !== snapshot.modelId || target.systemPrompt !== snapshot.systemPrompt
        || target.systemPromptCachePrefixLength !== snapshot.systemPromptCachePrefixLength || !samePersistedJson(target.metadata, snapshot.metadata)
        || !samePersistedJson(target.turns, snapshot.turns) || !samePersistedJson(target.contextCheckpoints, snapshot.contextCheckpoints)) {
      throw new TypeError('Committed Harness Core branch snapshot failed verification.')
    }
    recordCoreBranchableCheckpointProof(database, target)
    return
  }

  const projectedMessages = projectHarnessTranscriptToHbsDbMessages(
    snapshot.id,
    snapshot.messages,
  )
  const plainReferences = prepareInheritedPlainBranchProjections(database, snapshot, projectedMessages, historyBase)
  const extendedReferences = plainReferences ? undefined : prepareInheritedBranchProjections(database, snapshot, projectedMessages)
  if (!plainReferences && !extendedReferences) verifyBranchLineage(database, snapshot.id, projectedMessages)
  insertCoreState(database, snapshot)
  if (plainReferences) {
    writeInheritedPlainBranchProjections(database, snapshot.id, sourceSessionId, plainReferences)
  } else if (extendedReferences) {
    writeInheritedBranchProjections(database, snapshot.id, sourceSessionId, projectedMessages, extendedReferences)
  } else {
    copyBranchMessageProjections(database, snapshot.id, sourceSessionId, projectedMessages)
  }
  insertBranchTurns(database, snapshot, source)
  replaceCheckpoints(database, snapshot.id, snapshot.contextCheckpoints)
  advanceHbsMessageProjection(
    database,
    snapshot,
    snapshot.messages.length,
    snapshot.messages.length + 1,
  )
  const references = plainReferences ?? extendedReferences
  if (references) {
    verifyInheritedBranchSnapshot(database, snapshot, projectedMessages, references, extendedReferences !== undefined)
    recordCoreBranchableCheckpointProof(database, snapshot)
    return
  }
  const committed = loadHbsHarnessCoreSnapshotInDatabase(database, snapshot.id)
  if (!committed || !samePersistedJson(committed, snapshot)) {
    throw new TypeError('Committed Harness Core branch snapshot failed verification.')
  }
}

function updateInitialCoreSessionTitle(
  database: Database.Database,
  snapshot: HarnessSessionSnapshot,
): void {
  const visibleMessages = snapshot.messages.filter(isProductVisibleHarnessMessage)
  const first = visibleMessages[0]
  if (visibleMessages.length !== 1 || first?.role !== 'user') return
  const row = database.prepare('SELECT title FROM sessions WHERE id = ?')
    .get(snapshot.id) as { title: string } | undefined
  if (!row) throw new Error('hbs_harness_core_product_session_missing')
  const title = deriveFirstUserSessionTitle({
    currentTitle: row.title,
    messageCount: visibleMessages.length,
    userContent: encodeHarnessMessageToHbsDbMessage(snapshot.id, first).content,
  })
  if (!title) return
  const updated = database.prepare('UPDATE sessions SET title = ? WHERE id = ?')
    .run(title, snapshot.id)
  if (updated.changes !== 1) throw new Error('hbs_harness_core_session_projection_update_failed')
}

function assertHarnessCoreStorageSaveOperationAvailable(
  sessionId: string,
  allowedOwner: HbsHarnessStorageOptions['saveOperationOwner'],
): void {
  const activeOwner = getActiveMainSessionOperationOwner(sessionId)
  if (allowedOwner !== undefined) {
    if (activeOwner === allowedOwner) return
    throw new HbsHarnessStorageOperationConflictError(sessionId, activeOwner)
  }
  if (activeOwner === null || activeOwner === 'chat_dispatch') return
  throw new HbsHarnessStorageOperationConflictError(sessionId, activeOwner)
}

function assertHarnessCoreRuntimeAuthority(
  sessionId: string,
  authority: HbsHarnessStorageOptions['runtimeAuthority'],
): void {
  if (!authority) return
  if (
    authority.sessionId !== sessionId
    || getMainSessionRuntimeAuthorityGeneration(sessionId) !== authority.generation
  ) {
    throw new Error(HBS_HARNESS_CORE_STORAGE_RUNTIME_AUTHORITY_REVOKED_ERROR)
  }
}

function throwIfHistoryRewriteAborted(signal: AbortSignal): void {
  if (!signal.aborted) return
  throw signal.reason instanceof Error
    ? signal.reason
    : new Error('hbs_harness_core_history_rewrite_aborted')
}

function historyRewriteMessageStableShape(message: HarnessMessage): unknown {
  const { content: _content, createdAt: _createdAt, metadata: _metadata, ...stable } = message
  return stable
}

function assertEditedUserMessageShape(
  previous: HarnessMessage,
  replacement: HarnessMessage,
): void {
  if (
    previous.role !== 'user'
    || replacement.role !== 'user'
    || previous.id !== replacement.id
    || !samePersistedJson(
      historyRewriteMessageStableShape(previous),
      historyRewriteMessageStableShape(replacement),
    )
  ) {
    throw new TypeError('Harness edit-and-resend may replace only the target user payload.')
  }
  const previousNonText = previous.content.filter((part) => part.type !== 'text')
  const replacementNonText = replacement.content.filter((part) => part.type !== 'text')
  if (!samePersistedJson(previousNonText, replacementNonText)) {
    throw new TypeError('Harness edit-and-resend must preserve non-text user content.')
  }
}

function requireTurnOwningAssistantBoundary(
  snapshot: HarnessSessionSnapshot,
  boundaryMessageId: string,
): HarnessTurnSnapshot {
  const owners = snapshot.turns.filter((turn) => (
    turn.outputMessageIds.includes(boundaryMessageId)
  ))
  if (owners.length !== 1) {
    throw new TypeError('Harness assistant history boundary must belong to exactly one turn.')
  }
  return owners[0]!
}

function assertRetainedTurnAndCheckpointHistory(
  previous: HarnessSessionSnapshot,
  next: HarnessSessionSnapshot,
  options: Readonly<{
    droppedTurnIds: ReadonlySet<string>
    checkpointMessageCount: number
  }>,
): void {
  const retainedMessageIds = new Set(next.messages.map((message) => message.id))
  const expectedTurns: HarnessTurnSnapshot[] = []
  for (const turn of previous.turns) {
    const inputRetained = retainedMessageIds.has(turn.inputMessageId)
    const retainedOutputCount = turn.outputMessageIds.reduce(
      (count, messageId) => count + Number(retainedMessageIds.has(messageId)),
      0,
    )
    if (!inputRetained) {
      if (retainedOutputCount > 0) {
        throw new TypeError('Harness history rewrite retains output without its turn input.')
      }
      continue
    }
    if (options.droppedTurnIds.has(turn.id)) {
      if (retainedOutputCount > 0) {
        throw new TypeError('Harness history rewrite retains output from a dropped turn.')
      }
      continue
    }
    if (retainedOutputCount !== turn.outputMessageIds.length) {
      throw new TypeError('Harness history rewrite retains only part of a turn.')
    }
    expectedTurns.push(turn)
  }
  if (!samePersistedJson(next.turns, expectedTurns)) {
    throw new TypeError('Harness history rewrite must preserve the exact retained turns.')
  }
  const expectedCheckpoints = previous.contextCheckpoints.filter((checkpoint) => (
    checkpoint.sourceMessageCount <= options.checkpointMessageCount
  ))
  if (!samePersistedJson(next.contextCheckpoints, expectedCheckpoints)) {
    throw new TypeError('Harness history rewrite must preserve the exact retained checkpoints.')
  }
}

function validateHistoryRewriteTransition(
  previous: HarnessSessionSnapshot,
  next: HarnessSessionSnapshot,
  input: Readonly<HarnessStorageHistoryRewriteInput>,
): number {
  if (
    previous.id !== next.id
    || previous.createdAt !== next.createdAt
    || next.revision !== previous.revision + 1
    || next.updatedAt < previous.updatedAt
    || previous.modelId !== next.modelId
    || previous.systemPrompt !== next.systemPrompt
    || previous.systemPromptCachePrefixLength !== next.systemPromptCachePrefixLength
    || !samePersistedJson(previous.metadata, next.metadata)
    || input.expectedRevision !== previous.revision
    || input.retainedMessageCount !== next.messages.length
    || next.messages.length > previous.messages.length
  ) {
    throw new TypeError('Harness history rewrite session transition is invalid.')
  }
  if (
    previous.turns.some((turn) => turn.status === 'running')
    || next.turns.some((turn) => turn.status === 'running')
  ) {
    throw new TypeError('Harness history rewrite cannot mutate a running turn.')
  }
  const boundaryIndex = previous.messages.findIndex((message) => (
    message.id === input.boundaryMessageId
  ))
  if (boundaryIndex < 0) {
    throw new TypeError('Harness history rewrite boundary is missing.')
  }
  const boundary = previous.messages[boundaryIndex]!
  if (previous.turns.some((turn) => turn.steeringMessageIds?.length)) {
    const common = {
      snapshot: previous, boundaryMessageId: boundary.id,
      updatedAt: next.updatedAt, signal: input.signal,
    }
    const plan = input.operation === 'edit_resend'
      ? planHarnessSessionEditAndResend({ ...common, replacementMessage: next.messages[boundaryIndex] })
      : input.operation === 'regenerate' ? planHarnessSessionRegenerate(common)
        : planHarnessSessionRevert(common)
    if (!samePersistedJson(plan.snapshot, next) || plan.retainedMessageCount !== input.retainedMessageCount) {
      throw new TypeError('Harness steering history rewrite does not match its user boundary.')
    }
    if (input.operation === 'edit_resend') assertEditedUserMessageShape(boundary, next.messages[boundaryIndex]!)
    return input.operation === 'edit_resend' ? boundaryIndex : next.messages.length
  }
  let firstChangedIndex: number
  let droppedTurnIds: ReadonlySet<string>
  let checkpointMessageCount: number
  if (input.operation === 'edit_resend') {
    if (boundary.role !== 'user' || next.messages.length !== boundaryIndex + 1) {
      throw new TypeError('Harness edit-and-resend boundary is invalid.')
    }
    previous.messages.slice(0, boundaryIndex).forEach((message, index) => {
      if (!samePersistedJson(message, next.messages[index])) {
        throw new TypeError('Harness edit-and-resend rewrites history before its boundary.')
      }
    })
    assertEditedUserMessageShape(boundary, next.messages[boundaryIndex]!)
    firstChangedIndex = boundaryIndex
    droppedTurnIds = new Set(previous.turns.filter((turn) => (
      turn.inputMessageId === boundary.id
    )).map((turn) => turn.id))
    checkpointMessageCount = boundaryIndex
  } else if (input.operation === 'regenerate') {
    if (boundary.role !== 'assistant') {
      throw new TypeError('Harness regenerate boundary must be an assistant message.')
    }
    const owner = requireTurnOwningAssistantBoundary(previous, boundary.id)
    const inputIndex = previous.messages.findIndex((message) => (
      message.id === owner.inputMessageId
    ))
    if (inputIndex < 0 || next.messages.length !== inputIndex + 1) {
      throw new TypeError('Harness regenerate must retain exactly the owning user prefix.')
    }
    next.messages.forEach((message, index) => {
      if (!samePersistedJson(message, previous.messages[index])) {
        throw new TypeError('Harness regenerate rewrites its retained user prefix.')
      }
    })
    firstChangedIndex = inputIndex + 1
    droppedTurnIds = new Set(previous.turns.filter((turn) => turn.inputMessageId === owner.inputMessageId).map((turn) => turn.id))
    checkpointMessageCount = inputIndex
  } else {
    if (input.operation !== 'revert') {
      throw new TypeError('Harness history rewrite operation is unsupported.')
    }
    if (boundary.role === 'user') {
      firstChangedIndex = boundaryIndex
      droppedTurnIds = new Set()
      checkpointMessageCount = boundaryIndex
    } else if (boundary.role === 'assistant') {
      const owner = requireTurnOwningAssistantBoundary(previous, boundary.id)
      const inputIndex = previous.messages.findIndex((message) => (
        message.id === owner.inputMessageId
      ))
      if (inputIndex < 0) {
        throw new TypeError('Harness assistant revert has no owning user input.')
      }
      firstChangedIndex = inputIndex + 1
      droppedTurnIds = new Set(previous.turns.filter((turn) => turn.inputMessageId === owner.inputMessageId).map((turn) => turn.id))
      checkpointMessageCount = firstChangedIndex
    } else {
      throw new TypeError('Harness revert boundary must be a user or assistant message.')
    }
    if (next.messages.length !== firstChangedIndex) {
      throw new TypeError('Harness revert does not end on a complete turn boundary.')
    }
    next.messages.forEach((message, index) => {
      if (!samePersistedJson(message, previous.messages[index])) {
        throw new TypeError('Harness revert rewrites history before its boundary.')
      }
    })
  }
  assertRetainedTurnAndCheckpointHistory(previous, next, {
    droppedTurnIds,
    checkpointMessageCount,
  })
  return firstChangedIndex
}

function commonPrefixLength<T>(previous: readonly T[], next: readonly T[], equal: (a: T, b: T) => boolean): number {
  let index = 0
  while (index < previous.length && index < next.length && equal(previous[index]!, next[index]!)) index++
  return index
}

function removeChangedTurnSuffix(database: Database.Database, previous: HarnessSessionSnapshot, next: HarnessSessionSnapshot, firstChangedIndex: number): number {
  const removed = new Set(previous.messages.slice(firstChangedIndex).map(message => message.id))
  const first = commonPrefixLength(previous.turns, next.turns, (a, b) =>
    !removed.has(a.inputMessageId) && !a.outputMessageIds.some(id => removed.has(id)) && samePersistedJson(a, b))
  database.prepare(`DELETE FROM ${HBS_HARNESS_CORE_TURNS_TABLE} WHERE session_id = ? AND turn_ordinal >= ?`).run(next.id, first)
  return first
}

function finishHistoryRewrite(
  database: Database.Database, previous: HarnessSessionSnapshot, snapshot: HarnessSessionSnapshot,
  historyRevision: number, firstTurn: number, firstChangedSequence: number, proof: CoreCheckpointReadProof | undefined,
): void {
  writeChangedTurns(database, snapshot.id, snapshot.turns.slice(firstTurn), [], firstTurn)
  const firstCheckpoint = commonPrefixLength(previous.contextCheckpoints, snapshot.contextCheckpoints, samePersistedJson)
  database.prepare(`DELETE FROM ${HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE} WHERE session_id = ? AND checkpoint_ordinal >= ?`).run(snapshot.id, firstCheckpoint)
  appendCheckpoints(database, snapshot.id, snapshot.contextCheckpoints, firstCheckpoint)
  updateCoreState(database, snapshot, previous.revision, previous)
  const nextSequence = snapshot.messages.length + 1
  const advanced = database.prepare(`UPDATE ${CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE}
    SET revision = revision + 1, next_sequence = ? WHERE session_id = ? AND revision = ?`).run(nextSequence, snapshot.id, historyRevision)
  if (advanced.changes !== 1) throw new HarnessStorageConflictError(snapshot.id)
  advanceHbsMessageProjection(database, snapshot, 0, nextSequence)
  const boundary = database.prepare(`SELECT count(*) AS count, max(history_sequence) AS last FROM messages WHERE session_id = ?`)
    .get(snapshot.id) as { count: number; last: number | null }
  if (boundary.count !== snapshot.messages.length || (boundary.last ?? 0) + 1 !== nextSequence) {
    throw new HbsHarnessStorageSessionDecodeError(snapshot.id, 'Rewritten message projection does not match its boundary.')
  }
  recordCoreBranchableCheckpointProof(database, snapshot, undefined, proof && { proof, firstChangedSequence })
}

/** Restores Core execution metadata over the one retained immutable message lineage. */
export function restoreHbsHarnessCoreHistoryFromArchiveInDatabase(
  database: Database.Database,
  input: Readonly<{
    sessionId: string
    historyBase: SessionHistoryPosition
    sourceState: unknown
    boundaryMessageId: string
    timestamp: number
  }>,
  loadedPrevious?: HarnessSessionSnapshot,
): HarnessSessionSnapshot {
  if (!database.inTransaction) throw new Error('hbs_harness_core_rewind_restore_transaction_required')
  if (getActiveMainSessionOperationOwner(input.sessionId) !== 'history_mutation') {
    throw new HbsHarnessStorageOperationConflictError(input.sessionId, getActiveMainSessionOperationOwner(input.sessionId))
  }
  requireOrdinaryChatSessionForCoreSave(database, input.sessionId)
  assertHarnessSessionTranscriptOwnerInDatabase(database, input.sessionId, 'core_v1')
  const previous = loadedPrevious ?? readCoreHistoryRewriteSource(database, input.sessionId)
  if (previous?.id !== input.sessionId || previous.turns.some((turn) => turn.status === 'running')) {
    throw new Error('hbs_harness_core_rewind_restore_session_not_idle')
  }
  if (!input.sourceState || typeof input.sourceState !== 'object' || Array.isArray(input.sourceState) || 'messages' in input.sourceState) {
    throw new HbsHarnessStorageSessionDecodeError(input.sessionId, 'The rewind Core execution metadata is invalid.')
  }
  const sourceState = input.sourceState as Record<string, unknown>
  if (sourceState.id !== input.sessionId) throw new Error('hbs_harness_core_rewind_restore_identity_invalid')
  const currentBindings = readSessionHistoryEntryPositions(database, input.sessionId, getSessionHistoryLineageHead(database, input.sessionId))
  const archivedBindings = readSessionHistoryEntryPositions(database, input.sessionId, input.historyBase)
  let commonCount = 0
  let projectionStart = 0
  let pendingCalls = 0
  for (const message of previous.messages) {
    const sequence = commonCount + 1
    const current = currentBindings.get(sequence)
    const source = archivedBindings.get(sequence)
    if (!current || !source || current.messageId !== message.id || source.messageId !== message.id
        || current.position.rolloutId !== source.position.rolloutId
        || current.position.endOrdinalExclusive !== source.position.endOrdinalExclusive) break
    commonCount++
    pendingCalls += (readCoreHistoryToolCalls(message)?.length ?? 0) - Number(message.toolResult !== undefined)
    if (pendingCalls === 0) projectionStart = commonCount
  }
  const sourceRows = materializeSessionHistoryRollout(database, { sessionId: input.sessionId, ...input.historyBase,
    verifiedPrefix: { count: projectionStart, bindings: currentBindings } })
  const snapshot = decodeHarnessDeferredSessionSnapshot({
    ...restoreArchivedSamplingCheckpoints(sourceState, sourceRows),
    messages: [...previous.messages.slice(0, commonCount), ...sourceRows.slice(commonCount).map(row => decodeHarnessMessageFromHbsDbMessage(row))],
    revision: previous.revision + 1,
    updatedAt: Math.max(previous.updatedAt, input.timestamp),
  })
  const projected = projectDecodedHarnessTranscriptToHbsDbMessages(snapshot.id, snapshot.messages.slice(projectionStart), 'durable')
  for (const [offset, message] of projected.entries()) {
    const sequence = projectionStart + offset + 1
    const row = sourceRows[sequence - 1]!
    if (row.historySequence !== sequence || !sessionHistoryMessagesEqual({ ...message, historySequence: sequence }, row)) {
      throw new HbsHarnessStorageSessionDecodeError(snapshot.id, 'Archived Core message projection diverges from its authoritative envelope.')
    }
  }
  const proof = readCoreCheckpointReadProof(database, snapshot.id, previous.revision)
  const historyState = requireContextCompactionSessionHistoryState(database, input.sessionId)
  forkSessionHistoryRollout(database, {
    sessionId: input.sessionId,
    historyBase: input.historyBase,
    operation: 'revert',
    boundaryMessageId: input.boundaryMessageId,
    now: snapshot.updatedAt,
  })
  clearDurableProviderHistoryAuthorityForMutation(database, input.sessionId)
  const firstTurn = removeChangedTurnSuffix(database, previous, snapshot, commonCount)
  database.prepare('DELETE FROM messages WHERE session_id = ? AND history_sequence > ?').run(snapshot.id, commonCount)
  for (const row of sourceRows.slice(commonCount)) insertMessageProjectionRow(database, snapshot.id, row as DbMessage, row.historySequence)
  invalidateContextCompactionCheckpointsFromSequence(database, input.sessionId, 1)
  finishHistoryRewrite(database, previous, snapshot, historyState.revision, firstTurn, commonCount + 1, proof)
  return snapshot
}

/** Reads the current input boundary without hydrating the retained transcript. */
export function readHbsHarnessCoreContextResetInDatabase(database: Database.Database, sessionId: string): ChatContextReset | null {
  const table = database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE)
  if (!table) return null
  const rows = database.prepare(`SELECT metadata_json AS metadataJson FROM ${HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE}
    WHERE session_id = ? AND summary_json = '[]' ORDER BY source_message_count DESC, checkpoint_ordinal DESC`).all(sessionId) as { metadataJson: string | null }[]
  for (const row of rows) {
    const metadata = parseOptionalJsonObject(row.metadataJson, 'context reset metadata', sessionId)
    const reset = readChatContextReset(metadata?.[CHAT_CONTEXT_RESET_METADATA_KEY])
    if (reset) return reset
  }
  return null
}

/** Appends an empty replacement under the caller's history lease and SQLite transaction. */
export function appendHbsHarnessCoreContextResetInDatabase(database: Database.Database, input: {
  sessionId: string; requestId: string; expectedHistoryRevision: number; createdAt: number
}): { changed: boolean; contextReset: ChatContextReset | null } {
  if (!database.inTransaction) throw new Error('hbs_harness_core_context_reset_transaction_required')
  assertHarnessCoreStorageSaveOperationAvailable(input.sessionId, 'history_mutation')
  requireOrdinaryChatSessionForCoreSave(database, input.sessionId)
  const previous = loadHbsHarnessCoreSnapshotInDatabase(database, input.sessionId)
  const replay = previous?.contextCheckpoints.map((checkpoint) => readChatContextReset(checkpoint.metadata?.[CHAT_CONTEXT_RESET_METADATA_KEY])).find((reset) => reset?.requestId === input.requestId)
  if (replay) return { changed: false, contextReset: replay }
  if (requireContextCompactionSessionHistoryState(database, input.sessionId).revision !== input.expectedHistoryRevision) throw new HarnessStorageConflictError(input.sessionId)
  if (!previous) return { changed: false, contextReset: null }
  if (previous.turns.some((turn) => turn.status === 'running')) throw new Error('hbs_harness_core_context_reset_running_turn')
  const boundaryMessageId = previous.messages.at(-1)?.id ?? null
  const boundaryRow = boundaryMessageId ? database.prepare('SELECT history_sequence AS historySequence FROM messages WHERE session_id = ? AND id = ?').get(input.sessionId, boundaryMessageId) as { historySequence: number } | undefined : undefined
  if (boundaryMessageId && !boundaryRow) throw new Error('hbs_harness_core_context_reset_boundary_missing')
  const contextReset: ChatContextReset = {
    version: 1, requestId: input.requestId, checkpointId: `context-reset:${input.requestId}`, boundaryMessageId,
    anchorMessageId: previous.messages.filter(isProductVisibleHarnessMessage).at(-1)?.id ?? null,
    boundaryHistorySequence: boundaryRow?.historySequence ?? 0, sourceMessageCount: previous.messages.length,
    createdAt: Math.max(previous.updatedAt, input.createdAt),
  }
  const next = decodeHarnessSessionSnapshot({
    ...previous, revision: previous.revision + 1, updatedAt: contextReset.createdAt,
    contextCheckpoints: [...previous.contextCheckpoints, {
      id: contextReset.checkpointId, createdAt: contextReset.createdAt,
      sourceMessageCount: previous.messages.length, sourceMessageIds: previous.messages.map((message) => message.id), summary: [],
      // An empty replacement does not claim to measure or summarize the removed prefix.
      estimatedTokensBefore: 0, estimatedTokensAfter: 0, metadata: { [CHAT_CONTEXT_RESET_METADATA_KEY]: contextReset },
    }],
  })
  validateSnapshotTransition(previous, next)
  revokeMainSessionRuntimeAuthority(input.sessionId, 'context_reset')
  replaceCheckpoints(database, input.sessionId, next.contextCheckpoints)
  updateCoreState(database, next, previous.revision, previous)
  clearDurableProviderHistoryAuthorityForMutation(database, input.sessionId)
  const advanced = database.prepare(`UPDATE ${CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE} SET revision = revision + 1 WHERE session_id = ?`).run(input.sessionId)
  if (advanced.changes !== 1) throw new HarnessStorageConflictError(input.sessionId)
  advanceHbsMessageProjection(database, next, 0, previous.messages.length + 1)
  return { changed: true, contextReset }
}

const CORE_SNAPSHOT_TOUCH_FN = '_hbs_touch_core_snapshot_stamp' as const
const MAX_TRACKED_CORE_SNAPSHOT_SESSIONS = 512
const CORE_SNAPSHOT_STAMP_WATCHED_TABLES = [
  { table: 'sessions', column: 'id' },
  { table: 'messages', column: 'session_id' },
  { table: 'hbs_core_checkpoint_read_proofs', column: 'session_id' },
  { table: 'hbs_core_checkpoint_read_proof_payloads', column: 'session_id' },
  { table: 'message_image_refs', column: 'owner' },
  { table: 'history_image_refs', column: 'global' },
  { table: 'session_image_blobs', column: 'global' },
  { table: MESSAGE_TEXT_REFS_TABLE, column: 'owner' },
  { table: HISTORY_TEXT_REFS_TABLE, column: 'history_owner' },
  { table: SESSION_TEXT_BLOBS_TABLE, column: 'blob_mutate' },
  { table: HBS_HARNESS_CORE_SESSION_STATE_TABLE, column: 'session_id' },
  { table: HBS_HARNESS_CORE_TURNS_TABLE, column: 'session_id' },
  { table: HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE, column: 'session_id' },
  { table: HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE, column: 'session_id' },
  { table: CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE, column: 'session_id' },
  { table: SESSION_HISTORY_ROLLOUTS_TABLE, column: 'session_id' },
  { table: SESSION_HISTORY_ENTRIES_TABLE, column: 'rollout_lookup' },
  { table: SESSION_HISTORY_HEADS_TABLE, column: 'session_id' },
] as const

interface CoreSnapshotStampTracker {
  schemaVersion: number
  tempSchemaVersion: number
  globalSeq: number
  readonly sessionSeqs: Map<string, number>
}

const coreSnapshotStampTrackers = new WeakMap<Database.Database, CoreSnapshotStampTracker>()

function ensureCoreSnapshotStampTracker(
  database: Database.Database,
): CoreSnapshotStampTracker | undefined {
  if (database.readonly) return undefined
  const schemaVersion = database.pragma('schema_version', { simple: true }) as number
  let tracker = coreSnapshotStampTrackers.get(database)
  const tempSchemaVersion = database.pragma('temp.schema_version', { simple: true }) as number
  if (tracker && tracker.schemaVersion === schemaVersion && tracker.tempSchemaVersion === tempSchemaVersion) return tracker
  if (database.inTransaction) return undefined
  if (!tracker) {
    const created: CoreSnapshotStampTracker = {
      schemaVersion: -1,
      tempSchemaVersion: -1,
      globalSeq: 0,
      sessionSeqs: new Map(),
    }
    database.function(CORE_SNAPSHOT_TOUCH_FN, (sessionId: unknown) => {
      if (typeof sessionId === 'string' && sessionId.length > 0) {
        if (!created.sessionSeqs.has(sessionId)
          && created.sessionSeqs.size >= MAX_TRACKED_CORE_SNAPSHOT_SESSIONS) {
          created.sessionSeqs.clear()
          created.globalSeq += 1
        }
        created.sessionSeqs.set(sessionId, (created.sessionSeqs.get(sessionId) ?? 0) + 1)
      } else {
        created.globalSeq += 1
      }
      return 0
    })
    tracker = created
    coreSnapshotStampTrackers.set(database, tracker)
  }
  const tableNames = CORE_SNAPSHOT_STAMP_WATCHED_TABLES.map((entry) => entry.table)
  const presentTables = new Set(
    (database.prepare(`
      SELECT name FROM main.sqlite_schema
      WHERE type = 'table' AND name IN (${tableNames.map(() => '?').join(', ')})
    `).pluck().all(...tableNames) as string[]),
  )
  const triggerSql: string[] = []
  for (const { table, column } of CORE_SNAPSHOT_STAMP_WATCHED_TABLES) {
    if (!presentTables.has(table)) continue
    const resolveExpr = (rowRef: 'NEW' | 'OLD') => (
      column === 'global' || column === 'blob_mutate' ? 'NULL'
        : column === 'rollout_lookup'
          ? `(SELECT session_id FROM ${SESSION_HISTORY_ROLLOUTS_TABLE} WHERE rollout_id = ${rowRef}.rollout_id)`
        : column === 'history_owner'
          ? `(SELECT session_id FROM ${SESSION_HISTORY_ROLLOUTS_TABLE} WHERE rollout_id = ${rowRef}.owner)`
        : `${rowRef}.${column}`
    )
    // Mutating an immutable ancestor entry or rollout can invalidate another
    // session's inherited rows. Appends still affect the owning session only.
    const touchForkOrigin = table === SESSION_HISTORY_ROLLOUTS_TABLE
      ? `SELECT ${CORE_SNAPSHOT_TOUCH_FN}(NEW.origin_session_id) WHERE NEW.origin_session_id IS NOT NULL AND NEW.origin_session_id <> NEW.session_id;`
      : ''
    const sharedHistory = table === SESSION_HISTORY_ENTRIES_TABLE
      || table === SESSION_HISTORY_ROLLOUTS_TABLE
      || column === 'history_owner'
    const touchExisting = sharedHistory ? `${CORE_SNAPSHOT_TOUCH_FN}(NULL)` : `${CORE_SNAPSHOT_TOUCH_FN}(${resolveExpr('OLD')})`
    if (column !== 'blob_mutate') {
      triggerSql.push(
        `CREATE TEMP TRIGGER IF NOT EXISTS _hbs_core_stamp_${table}_insert
        AFTER INSERT ON main.${table}
        BEGIN
          SELECT ${CORE_SNAPSHOT_TOUCH_FN}(${resolveExpr('NEW')});
          ${touchForkOrigin}
        END;`,
      )
    }
    triggerSql.push(
      `CREATE TEMP TRIGGER IF NOT EXISTS _hbs_core_stamp_${table}_update
      AFTER UPDATE ON main.${table}
      ${table === 'sessions' ? `WHEN ${CORE_SESSION_CHANGED_SQL}` : ''}
      BEGIN
        SELECT ${touchExisting}, ${CORE_SNAPSHOT_TOUCH_FN}(${resolveExpr('NEW')});
      END;`,
      `CREATE TEMP TRIGGER IF NOT EXISTS _hbs_core_stamp_${table}_delete
      AFTER DELETE ON main.${table}
      BEGIN
        SELECT ${touchExisting};
      END;`,
    )
  }
  if (triggerSql.length > 0) database.exec(triggerSql.join('\n'))
  tracker.globalSeq += 1
  tracker.schemaVersion = database.pragma('schema_version', { simple: true }) as number
  tracker.tempSchemaVersion = database.pragma('temp.schema_version', { simple: true }) as number
  return tracker
}

type SnapshotDatabaseStamp = {
  stampMode: 'core_tables' | 'total_changes'
  changes: number
  globalSeq: number
  dataVersion: number
  schemaVersion: number
  tempSchemaVersion: number
}

function snapshotDatabaseStamp(
  database: Database.Database,
  sessionId: string,
): SnapshotDatabaseStamp {
  const dataVersion = database.pragma('data_version', { simple: true }) as number
  const schemaVersion = database.pragma('schema_version', { simple: true }) as number
  const tempSchemaVersion = database.pragma('temp.schema_version', { simple: true }) as number
  const tracker = coreSnapshotStampTrackers.get(database)
  if (tracker && tracker.schemaVersion === schemaVersion && tracker.tempSchemaVersion === tempSchemaVersion) {
    return {
      stampMode: 'core_tables',
      changes: tracker.sessionSeqs.get(sessionId) ?? 0,
      globalSeq: tracker.globalSeq,
      dataVersion,
      schemaVersion,
      tempSchemaVersion,
    }
  }
  return {
    stampMode: 'total_changes',
    changes: database.prepare('SELECT total_changes()').pluck().get() as number,
    globalSeq: 0,
    dataVersion,
    schemaVersion,
    tempSchemaVersion,
  }
}

type CommittedSnapshot = SnapshotDatabaseStamp & {
  database: Database.Database
  snapshot: HarnessSessionSnapshot
}

const lastSettledHistory = new WeakMap<Database.Database, {
  snapshot: WeakRef<HarnessSessionSnapshot>
  stamp: SnapshotDatabaseStamp
}>()

function readCommittedHistorySnapshot(database: Database.Database, sessionId: string) {
  if (!database.inTransaction) return
  const saved = lastSettledHistory.get(database)
  const snapshot = saved?.snapshot.deref()
  if (saved && snapshot?.id === sessionId && samePersistedJson(saved.stamp, snapshotDatabaseStamp(database, sessionId))) return snapshot
}

/** Capture the stamp under the writer's lock. Publish only after its outermost commit. */
export function prepareCommittedHistoryRead(database: Database.Database, snapshot: HarnessSessionSnapshot) {
  const saved = { snapshot: new WeakRef(snapshot), stamp: snapshotDatabaseStamp(database, snapshot.id) }
  return () => { lastSettledHistory.set(database, saved) }
}

// Only an optimization threshold. Eligible results keep their full durable
// bytes and have the same model/evidence representation on readback.
const MIN_DEFERRED_ACTIVE_MCP_RESULT_CHARACTERS = 64 * 1024

function createCommittedToolResultLoader(
  database: Database.Database,
  sessionId: string,
  position: SessionHistoryPosition,
  shape: ReturnType<typeof createCoreCheckpointMessageShape>,
  original: WeakRef<HarnessMessage>,
): () => HarnessMessage {
  return () => {
    const retained = original.deref()
    if (retained) return retained
    const archived = readSessionHistoryMessageAtPosition(database, { sessionId, position, messageId: shape.id })
    if (!archived || !archived.isComplete || archived.historySequence !== shape.historySequence) {
      throw new HbsHarnessStorageSessionDecodeError(sessionId, 'Deferred Core tool result has no exact history binding.')
    }
    const result = decodeHarnessMessageFromHbsDbMessage(archived)
    if (digestCoreCheckpointMessage(result) !== shape.digest) {
      throw new HbsHarnessStorageSessionDecodeError(sessionId, 'Deferred Core tool result diverges from its verified history.')
    }
    return result
  }
}

const EXACT_CORE_SNAPSHOT_KEYS = new Set([
  'schemaVersion',
  'id',
  'revision',
  'createdAt',
  'updatedAt',
  'messages',
  'turns',
  'contextCheckpoints',
  'modelId',
  'systemPrompt',
  'systemPromptCachePrefixLength',
  'metadata',
])

function assertExactCoreSnapshotKeys(value: unknown): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const record = value as Record<string, unknown>
  if (Object.keys(record).some((key) => record[key] !== undefined && !EXACT_CORE_SNAPSHOT_KEYS.has(key))) {
    throw new TypeError('snapshot has an invalid shape.')
  }
}

export class HbsHarnessStorage implements HarnessStorage {
  private readonly resolveDatabase: () => Database.Database
  private readonly runtimeAuthority: HbsHarnessStorageOptions['runtimeAuthority']
  private readonly saveOperationOwner: HbsHarnessStorageOptions['saveOperationOwner']
  // The last confirmed snapshot is a rebuildable read cache, never a second
  // persistence authority. Any other connection/write/DDL forces a fresh read.
  private committedSnapshot?: CommittedSnapshot
  private toolReceipt?: CommittedToolResult

  takeToolReceipt(sessionId: string, turnId: string, callId: string, name: string) {
    const receipt = this.toolReceipt
    this.toolReceipt = undefined
    const current = this.committedSnapshot
    if (current?.database.open && current.snapshot.turns.at(-1)?.id === turnId
        && receipt?.locator.sessionId === sessionId && receipt.locator.toolCallId === callId
        && receipt.toolName === name) return receipt
  }

  constructor(options: Readonly<HbsHarnessStorageOptions>) {
    if (!options || typeof options.resolveDatabase !== 'function') {
      throw new TypeError('HbsHarnessStorage requires a database resolver.')
    }
    this.resolveDatabase = options.resolveDatabase
    if (options.runtimeAuthority) {
      const sessionId = requireIdentifier(options.runtimeAuthority.sessionId, 'runtimeAuthority.sessionId')
      const generation = requireSafeInteger(
        options.runtimeAuthority.generation,
        'runtimeAuthority.generation',
      )
      this.runtimeAuthority = Object.freeze({ sessionId, generation })
    }
    this.saveOperationOwner = options.saveOperationOwner
  }

  async load(sessionIdInput: string): Promise<HarnessSessionSnapshot | null> {
    const sessionId = requireIdentifier(sessionIdInput, 'sessionId')
    const database = this.database(sessionId)
    const ownTransaction = !database.inTransaction
    if (ownTransaction) ensureCoreSnapshotStampTracker(database)
    const result = withVerifiedCoreSnapshot(database, sessionId, snapshot => ({
      snapshot, stamp: snapshotDatabaseStamp(database, sessionId),
    }))
    this.committedSnapshot = ownTransaction && result.snapshot
      ? { database, snapshot: result.snapshot, ...result.stamp } : undefined
    return result.snapshot
  }

  async loadForTurn(sessionIdInput: string): Promise<HarnessSessionSnapshot | null> {
    const sessionId = requireIdentifier(sessionIdInput, 'sessionId')
    const first = this.readTurnWindow(sessionId)
    if (!first) return this.load(sessionId)
    if (!first.cold) return first.snapshot
    // The transaction is closed. Let pending Host events run before admission,
    // then recheck the connection, runtime authority and durable history.
    await yieldToWorkbench()
    return this.readTurnWindow(sessionId)?.snapshot ?? this.load(sessionId)
  }

  private readTurnWindow(sessionId: string) {
    assertHarnessCoreRuntimeAuthority(sessionId, this.runtimeAuthority)
    const database = this.database(sessionId)
    if (database.inTransaction) return
    ensureCoreSnapshotStampTracker(database)
    let cold = false
    const readWindow = database.transaction(() => {
      if (!sessionExists(database, sessionId)) return
      const stamp = snapshotDatabaseStamp(database, sessionId)
      const cached = this.committedSnapshot
      if (cached?.database === database && cached.snapshot.id === sessionId
        && cached.stampMode === stamp.stampMode && cached.changes === stamp.changes
        && cached.globalSeq === stamp.globalSeq && cached.dataVersion === stamp.dataVersion
        && cached.schemaVersion === stamp.schemaVersion && cached.tempSchemaVersion === stamp.tempSchemaVersion) return cached
      const snapshot = readCommittedHistorySnapshot(database, sessionId) ?? currentCommittedRetrySnapshot(database, sessionId)
        ?? tryLoadCoreTurnWindowInDatabase(database, sessionId)
      if (snapshot) return { database, snapshot, ...stamp }
      const packed = readVerifiedPackedCoreSnapshot(database, sessionId)
      if (packed) {
        cold = true
        return { database, snapshot: packed, ...snapshotDatabaseStamp(database, sessionId) }
      }
    })
    const result = readWindow.deferred()
    if (!result) return
    this.committedSnapshot = result
    return { snapshot: result.snapshot, cold }
  }

  deferPersistedToolResult(snapshot: HarnessSessionSnapshot, messageId: string): HarnessSessionSnapshot {
    const committed = this.committedSnapshot
    const message = snapshot.messages.at(-1)
    if (!committed || committed.snapshot !== snapshot || message?.id !== messageId || message.role !== 'tool'
      || message.toolResult?.status !== 'completed' || message.toolResult.isError !== false
      || Object.getOwnPropertyDescriptor(message, 'content')?.get) return snapshot
    const mcpResult = message.metadata?.hbsMcpToolResultJson
    if (message.metadata?.handlerStarted !== true || readHarnessNestedToolSource(message) !== undefined
      || typeof mcpResult !== 'string' || mcpResult.length < MIN_DEFERRED_ACTIVE_MCP_RESULT_CHARACTERS) return snapshot
    const { database, snapshot: _snapshot, ...stamp } = committed
    if (database.inTransaction || this.resolveDatabase() !== database) return snapshot
    const compacted = database.transaction(() => {
      assertHarnessCoreRuntimeAuthority(snapshot.id, this.runtimeAuthority)
      if (!samePersistedJson(stamp, snapshotDatabaseStamp(database, snapshot.id))) return snapshot
      const position = getSessionHistoryLineageHead(database, snapshot.id)
      const row = readSessionHistoryMessageAtPosition(database, { sessionId: snapshot.id, position, messageId })
      if (!row || !row.isComplete || row.historySequence !== snapshot.messages.length) return snapshot
      const durable = decodeHarnessMessageFromHbsDbMessage(row)
      if (!samePersistedJson(durable, message)) return snapshot
      const shape = createCoreCheckpointMessageShape(message, snapshot.messages.length - 1)
      const deferred = createHarnessDeferredMessage(shape, createCommittedToolResultLoader(database, snapshot.id, position, shape, new WeakRef(message)))
      deferredCoreShapes.set(deferred, shape)
      return decodeHarnessDeferredSessionSnapshot({ ...snapshot, messages: [...snapshot.messages.slice(0, -1), deferred] }, snapshot)
    }).deferred()
    if (compacted !== snapshot) this.committedSnapshot = { ...committed, snapshot: compacted }
    return compacted
  }

  async save(
    snapshotInput: HarnessSessionSnapshot,
    expectedRevisionInput: number | null,
  ): Promise<void> {
    assertExactCoreSnapshotKeys(snapshotInput)
    this.toolReceipt = undefined
    let receipt: CommittedToolResult | undefined
    const previousHint = expectedRevisionInput !== null
      && this.committedSnapshot?.snapshot.revision === expectedRevisionInput
      && typeof snapshotInput === 'object'
      && snapshotInput !== null
      && (snapshotInput as { id?: unknown }).id === this.committedSnapshot.snapshot.id
      ? this.committedSnapshot.snapshot
      : undefined
    const snapshot = decodeHarnessSessionSnapshotBoundary(snapshotInput, previousHint)
    const expectedRevision = expectedRevisionInput === null
      ? null
      : requireSafeInteger(expectedRevisionInput, 'expectedRevision')
    if (
      (expectedRevision === null && snapshot.revision !== 0)
      || (expectedRevision !== null && snapshot.revision !== expectedRevision + 1)
    ) {
      throw new TypeError('Harness snapshot revision does not follow the expected revision.')
    }
    assertHarnessCoreStorageSaveOperationAvailable(snapshot.id, this.saveOperationOwner)
    const database = this.database(snapshot.id)
    const ownTransaction = !database.inTransaction
    if (ownTransaction) ensureCoreSnapshotStampTracker(database)
    let committed: CommittedSnapshot | undefined
    try {
      database.transaction(() => {
        // This check deliberately runs inside the same synchronous SQLite
        // transaction as the write. A revoked incarnation cannot regain write
        // authority merely because product visibility is restored later.
        assertHarnessCoreRuntimeAuthority(snapshot.id, this.runtimeAuthority)
        const productSession = requireOrdinaryChatSessionForCoreSave(database, snapshot.id)
        const owner = resolveHarnessSessionTranscriptOwnerInDatabase(database, snapshot.id)
        if (expectedRevision === null && owner === 'unassigned_v1') {
          if (!isHbsHarnessCoreSessionProfile(productSession.metadata)) {
            throw new Error('hbs_harness_core_session_profile_required')
          }
          claimHarnessSessionTranscriptOwnerInDatabase(database, snapshot.id, 'core_v1')
        } else {
          assertHarnessSessionTranscriptOwnerInDatabase(database, snapshot.id, 'core_v1')
        }
        const currentState = readCoreState(database, snapshot.id)
        if (expectedRevision === null) {
          if (currentState) throw new HarnessStorageConflictError(snapshot.id)
          assertEmptyUninitializedCoreSession(database, snapshot.id)
          const historyState = requireContextCompactionSessionHistoryState(database, snapshot.id)
          insertCoreState(database, snapshot)
          appendCoreMessages(database, snapshot, 0, historyState.nextSequence)
          const nextSequence = historyState.nextSequence + snapshot.messages.length
          replaceTurns(database, snapshot.id, snapshot.turns)
          replaceCheckpoints(database, snapshot.id, snapshot.contextCheckpoints)
          advanceHbsMessageProjection(
            database,
            snapshot,
            snapshot.messages.length,
            nextSequence,
          )
          updateInitialCoreSessionTitle(database, snapshot)
          const admittedUser = snapshot.messages.find((message) => message.role === 'user')
          if (admittedUser) commitSessionHistoryRewindOnUserAdmission(database, snapshot.id, admittedUser.id, snapshot.updatedAt)
          recordCoreBranchableCheckpointProof(database, snapshot)
          if (ownTransaction) committed = { database, snapshot, ...snapshotDatabaseStamp(database, snapshot.id) }
          return
        }
        if (!currentState || currentState.revision !== expectedRevision) {
          throw new HarnessStorageConflictError(snapshot.id)
        }
        const readProof = readCoreCheckpointReadProofStamp(database, snapshot.id, expectedRevision)
        const stamp = snapshotDatabaseStamp(database, snapshot.id)
        const cached = this.committedSnapshot
        // An unrelated write can invalidate the process stamp while SQLite still
        // attests the history prefix at the exact revision being replaced.
        const previous = ownTransaction && cached?.database === database
          && cached.snapshot.id === snapshot.id && cached.snapshot.revision === expectedRevision
          && cached.stampMode === stamp.stampMode
          && cached.changes === stamp.changes
          && cached.globalSeq === stamp.globalSeq
          && cached.dataVersion === stamp.dataVersion
          && cached.schemaVersion === stamp.schemaVersion
          && cached.tempSchemaVersion === stamp.tempSchemaVersion
          ? cached.snapshot
          : (readProof && tryLoadCoreTurnWindowInDatabase(database, snapshot.id, true))
            // A tool can initialize its tables mid-turn, invalidating both the
            // cache and the checkpoint. Reverify packed images without expanding
            // the entire live and immutable histories to base64 for one save.
            ?? readVerifiedPackedCoreSnapshot(database, snapshot.id)
            ?? loadHbsHarnessCoreSnapshotInDatabase(database, snapshot.id)
        if (!previous || previous.revision !== expectedRevision) {
          throw new HarnessStorageConflictError(snapshot.id)
        }
        const changedTurns = validateSnapshotTransition(previous, snapshot)
        const historyState = requireContextCompactionSessionHistoryState(database, snapshot.id)
        const appendedMessages = snapshot.messages.slice(previous.messages.length)
        receipt = appendCoreMessages(database, snapshot, previous.messages.length, historyState.nextSequence)
        const nextSequence = historyState.nextSequence + appendedMessages.length
        writeChangedTurns(database, snapshot.id, snapshot.turns, previous.turns, 0, changedTurns)
        appendCheckpoints(database, snapshot.id, snapshot.contextCheckpoints, previous.contextCheckpoints.length)
        updateCoreState(database, snapshot, expectedRevision, previous)
        advanceHbsMessageProjection(
          database,
          snapshot,
          appendedMessages.length,
          nextSequence,
          productSession.messageCount + appendedMessages.filter(isProductVisibleHarnessMessage).length,
        )
        const admittedUser = appendedMessages.find((message) => message.role === 'user')
        if (admittedUser) commitSessionHistoryRewindOnUserAdmission(database, snapshot.id, admittedUser.id, snapshot.updatedAt)
        recordCoreBranchableCheckpointProof(database, snapshot, readProof)
        if (ownTransaction) committed = { database, snapshot, ...snapshotDatabaseStamp(database, snapshot.id) }
      }).immediate()
    } catch (error) {
      this.committedSnapshot = undefined
      throw error
    }
    // Publish only after the outermost transaction committed. Nested callers may
    // still roll back, and a rolled-back SQLite total_changes value is not proof.
    this.committedSnapshot = committed
    if (committed) {
      this.toolReceipt = receipt
      const { database: connection, snapshot: saved, ...stamp } = committed
      if (saved.turns.at(-1)?.status !== 'running') lastSettledHistory.set(connection, { snapshot: new WeakRef(saved), stamp })
      rememberCommittedRetrySnapshot(connection, saved, (db, id) => samePersistedJson(stamp, snapshotDatabaseStamp(db, id)))
    }
    if (ownTransaction) {
      recordCommittedCoreSave(database)
      notifyWalCommit(database)
    }
  }

  async rewriteSessionHistory(
    input: Readonly<HarnessStorageHistoryRewriteInput>,
  ): Promise<void> {
    this.rewriteSessionHistoryTransaction(input)
  }

  async importSession(input: Readonly<HarnessStorageImportInput>): Promise<void> {
    assertExactCoreSnapshotKeys(input.snapshot)
    const snapshot = decodeHarnessSessionSnapshotBoundary(input.snapshot)
    if (snapshot.revision !== 0) {
      throw new TypeError('Imported Harness session snapshot revision must be zero.')
    }
    if (snapshot.turns.some((turn) => turn.status === 'running')) {
      throw new TypeError('Imported Harness session snapshot cannot contain a running turn.')
    }
    if (input.signal) throwIfHistoryRewriteAborted(input.signal)
    const database = this.database(snapshot.id)
    const ownTransaction = !database.inTransaction
    if (ownTransaction) ensureCoreSnapshotStampTracker(database)
    let committed: CommittedSnapshot | undefined
    try {
      database.transaction(() => {
        const productSession = requireOrdinaryChatSessionForCoreSave(database, snapshot.id)
        if (!isHbsHarnessCoreSessionProfile(productSession.metadata)) {
          throw new Error('hbs_harness_core_session_profile_required')
        }
        const owner = resolveHarnessSessionTranscriptOwnerInDatabase(database, snapshot.id)
        if (owner === 'unassigned_v1') {
          claimHarnessSessionTranscriptOwnerInDatabase(database, snapshot.id, 'core_v1')
        } else {
          assertHarnessSessionTranscriptOwnerInDatabase(database, snapshot.id, 'core_v1')
        }
        if (readCoreState(database, snapshot.id)) {
          throw new HarnessSessionImportConflictError(snapshot.id, 'target_exists')
        }
        const existingMessageCount = Number((database.prepare(`
          SELECT COUNT(*) AS count FROM messages WHERE session_id = ?
        `).get(snapshot.id) as { count: number }).count)
        if (existingMessageCount !== 0) {
          throw new HarnessSessionImportConflictError(snapshot.id, 'target_exists')
        }

        if (input.expectedSource.kind === 'source_revision') {
          const parsedToken = decodeHbsHarnessSourceRevisionToken(input.expectedSource.token)
          if (!parsedToken) {
            throw new HarnessSessionImportConflictError(snapshot.id, 'source_revision_mismatch')
          }
          const sourceAdmission = inspectOrdinaryChatSessionAdmissibilityInDatabase(
            database,
            parsedToken.sourceSessionId,
          )
          if (sourceAdmission.status !== 'admissible') {
            throw new HarnessSessionImportConflictError(snapshot.id, 'source_revision_mismatch')
          }
          ensureHbsHarnessCoreStorageSchema(database, parsedToken.sourceSessionId)
          const sourceSnapshot = loadHbsHarnessCoreSnapshotInDatabase(
            database,
            parsedToken.sourceSessionId,
          )
          if (
            !sourceSnapshot
            || sourceSnapshot.messages.length < parsedToken.retainedMessageCount
            || snapshot.messages.length !== parsedToken.retainedMessageCount
          ) {
            throw new HarnessSessionImportConflictError(snapshot.id, 'source_revision_mismatch')
          }
          const currentPrefixDigest = computeCoreMessagesPrefixDigest(
            sourceSnapshot.messages.slice(0, parsedToken.retainedMessageCount),
          )
          const importedDigest = computeCoreMessagesPrefixDigest(snapshot.messages)
          if (
            currentPrefixDigest !== parsedToken.prefixDigest
            || importedDigest !== parsedToken.prefixDigest
          ) {
            throw new HarnessSessionImportConflictError(snapshot.id, 'source_revision_mismatch')
          }

          if (parsedToken.retainedMessageCount > 0) {
            const boundaryId = snapshot.messages.at(-1)!.id
            const boundaryRow = database.prepare(`
              SELECT history_sequence AS historySequence
              FROM messages WHERE session_id = ? AND id = ?
            `).get(parsedToken.sourceSessionId, boundaryId) as { historySequence: number } | undefined
            if (!boundaryRow || !Number.isSafeInteger(boundaryRow.historySequence)) {
              throw new HarnessSessionImportConflictError(snapshot.id, 'source_revision_mismatch')
            }
          }
        }

        // Empty source cut or kind === 'absent': write directly as revision-0 target.
        assertEmptyUninitializedCoreSession(database, snapshot.id)
        const historyState = requireContextCompactionSessionHistoryState(database, snapshot.id)
        insertCoreState(database, snapshot)
        appendCoreMessages(database, snapshot, 0, historyState.nextSequence)
        const nextSequence = historyState.nextSequence + snapshot.messages.length
        replaceTurns(database, snapshot.id, snapshot.turns)
        replaceCheckpoints(database, snapshot.id, snapshot.contextCheckpoints)
        advanceHbsMessageProjection(database, snapshot, snapshot.messages.length, nextSequence)
        recordCoreBranchableCheckpointProof(database, snapshot)
        if (ownTransaction) committed = { database, snapshot, ...snapshotDatabaseStamp(database, snapshot.id) }
      }).immediate()
    } catch (error) {
      this.committedSnapshot = undefined
      throw error
    }
    this.committedSnapshot = committed
  }

  /** Synchronous Host entry so rewind metadata and this rewrite share one SQLite transaction. */
  rewriteSessionHistoryTransaction(input: Readonly<HarnessStorageHistoryRewriteInput>, loadedPrevious?: HarnessSessionSnapshot): void {
    assertExactCoreSnapshotKeys(input.snapshot)
    const snapshot = decodeHarnessSessionSnapshotBoundary(input.snapshot)
    const expectedRevision = requireSafeInteger(input.expectedRevision, 'expectedRevision')
    const boundaryMessageId = requireIdentifier(input.boundaryMessageId, 'boundaryMessageId')
    requireSafeInteger(input.retainedMessageCount, 'retainedMessageCount')
    if (input.signal) throwIfHistoryRewriteAborted(input.signal)
    if (this.saveOperationOwner !== 'history_mutation') {
      throw new HbsHarnessStorageOperationConflictError(
        snapshot.id,
        getActiveMainSessionOperationOwner(snapshot.id),
      )
    }
    assertHarnessCoreStorageSaveOperationAvailable(snapshot.id, this.saveOperationOwner)
    const database = this.database(snapshot.id)
    const transactionPrevious = database.inTransaction ? loadedPrevious : undefined
    database.transaction(() => {
      requireOrdinaryChatSessionForCoreSave(database, snapshot.id)
      assertHarnessSessionTranscriptOwnerInDatabase(database, snapshot.id, 'core_v1')
      const currentState = readCoreState(database, snapshot.id)
      if (!currentState || currentState.revision !== expectedRevision) {
        throw new HarnessStorageConflictError(snapshot.id)
      }
      const previous = transactionPrevious ?? readCoreHistoryRewriteSource(database, snapshot.id)
      if (!previous || previous.revision !== expectedRevision) {
        throw new HarnessStorageConflictError(snapshot.id)
      }
      const firstChangedIndex = validateHistoryRewriteTransition(previous, snapshot, {
        ...input,
        snapshot,
        expectedRevision,
        boundaryMessageId,
      })
      const firstChangedSequence = firstChangedIndex + 1
      const historyState = requireContextCompactionSessionHistoryState(
        database,
        snapshot.id,
      )
      const proof = readCoreCheckpointReadProof(database, snapshot.id, expectedRevision)
      forkSessionHistoryRollout(database, {
        sessionId: snapshot.id,
        baseHistorySequenceExclusive: firstChangedSequence,
        verifiedLastSequence: historyState.nextSequence - 1,
        operation: input.operation,
        boundaryMessageId,
        now: snapshot.updatedAt,
      })
      clearDurableProviderHistoryAuthorityForMutation(database, snapshot.id)
      database.prepare(`
        DELETE FROM ${MAIN_PROVIDER_USER_CONTENT_PROJECTIONS_TABLE}
        WHERE session_id = ?
      `).run(snapshot.id)
      const firstTurn = removeChangedTurnSuffix(database, previous, snapshot, firstChangedIndex)
      database.prepare(`
        DELETE FROM messages
        WHERE session_id = ? AND history_sequence >= ?
      `).run(snapshot.id, firstChangedSequence)
      appendCoreMessages(database, snapshot, firstChangedIndex, firstChangedIndex + 1)
      invalidateContextCompactionCheckpointsFromSequence(
        database,
        snapshot.id,
        firstChangedSequence,
      )
      finishHistoryRewrite(database, previous, snapshot, historyState.revision, firstTurn, firstChangedSequence, proof)
    }).immediate()
  }

  async delete(sessionIdInput: string, expectedRevisionInput: number): Promise<void> {
    const sessionId = requireIdentifier(sessionIdInput, 'sessionId')
    const expectedRevision = requireSafeInteger(expectedRevisionInput, 'expectedRevision')
    const database = this.database(sessionId)
    database.transaction(() => {
      assertHarnessSessionTranscriptOwnerInDatabase(database, sessionId, 'core_v1')
      const current = readCoreState(database, sessionId)
      if (!current || current.revision !== expectedRevision) {
        throw new HarnessStorageConflictError(sessionId)
      }
      const running = database.prepare(`
        SELECT 1 AS present
        FROM ${HBS_HARNESS_CORE_TURNS_TABLE}
        WHERE session_id = ? AND status = 'running'
        LIMIT 1
      `).get(sessionId)
      if (running) throw new Error('hbs_harness_core_session_has_running_turn')
    })()
    throw new Error('hbs_harness_core_product_delete_unavailable')
  }

  async list(): Promise<readonly HarnessSessionSnapshot[]> {
    const database = this.resolveDatabase()
    const faults = inspectCoreForeignKeyFaults(database)
    return database.transaction(() => {
      const rows = database.prepare(`
        SELECT id AS sessionId
        FROM sessions
      `).all() as Array<{ sessionId: string }>
      const snapshots = rows.flatMap((row) => {
        if (faults.has(row.sessionId)) {
          console.warn('[Database] Skipping session with broken Core references:', row.sessionId, faults.get(row.sessionId))
          return []
        }
        const owner = resolveHarnessSessionTranscriptOwnerInDatabase(database, row.sessionId)
        if (owner === 'legacy') return []
        const snapshot = loadHbsHarnessCoreSnapshotInDatabase(database, row.sessionId)
        return snapshot ? [snapshot] : []
      }).sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id))
      return Object.freeze(snapshots)
    })()
  }

  /** Probe the running-turn index before attempting checkpoint repair on startup or Trash restore. */
  recoverInterruptedFromCheckpoint(sessionIdInput: string): 'clean' | 'recovered' | 'fallback_needed' {
    const sessionId = requireIdentifier(sessionIdInput, 'sessionId')
    const database = this.database(sessionId)
    const probe = () => isolatePersistedSessionIntegrity(sessionId, () => {
      if (resolveHarnessSessionTranscriptOwnerInDatabase(database, sessionId) !== 'core_v1') return 'fallback_needed'
      const version = database.prepare(`SELECT schema_version FROM ${HBS_HARNESS_CORE_SESSION_STATE_TABLE}
        WHERE session_id = ?`).pluck().get(sessionId)
      if (version !== HARNESS_SESSION_SNAPSHOT_SCHEMA_VERSION) return 'fallback_needed'
      if (!database.prepare(`SELECT 1 FROM ${HBS_HARNESS_CORE_TURNS_TABLE}
        WHERE status = 'running' AND session_id = ? LIMIT 1`).get(sessionId)) return 'clean'
      return 'running' as const
    })
    // Settled sessions need no writer lock. Recheck after acquiring it if a
    // running turn was visible in the first snapshot.
    const initial = database.transaction(probe).deferred()
    if (initial !== 'running') return initial
    const recovered = database.transaction(() => isolatePersistedSessionIntegrity(sessionId, () => {
      const locked = probe()
      if (locked !== 'running') return locked
      const state = readCoreState(database, sessionId)
      if (!state || state.schemaVersion !== HARNESS_SESSION_SNAPSHOT_SCHEMA_VERSION) return 'fallback_needed'

      const candidate = decodePersistedSessionValue(sessionId, 'Stored recovery checkpoint is invalid', () => {
        const sealed = readCoreCheckpointReadProofStamp(database, sessionId, state.revision)
        const window = sealed ? loadCoreTurnWindowInDatabase(database, sessionId, true)
          : readVerifiedPackedCoreSnapshot(database, sessionId)
        if (window) {
          const previous = window
          const sourceMessageCount = sealed?.sourceMessageCount ?? 0
          const running = previous.turns.at(-1)
          if (running?.status === 'running' && !previous.turns.slice(0, -1).some(turn => turn.status === 'running')
              && previous.messages.slice(sourceMessageCount).some(message => message.id === running.inputMessageId)) {
            const next = planHarnessInterruptedSessionRecovery(previous, DEFAULT_HARNESS_RUNTIME_SERVICES)
            if (previous.messages.some((message, index) => message !== next.messages[index])) return
            validateSnapshotTransition(previous, next)
            return { previous, next, sealed, verifiedPacked: !sealed, sourceMessageCount, messageCount: previous.messages.length,
              visibleMessageCount: sealed?.visibleMessageCount ?? countProductVisibleMessagesInDatabase(database, sessionId) }
          }
        }
        const contextCheckpoints = readHbsHarnessCoreContextCheckpointsInDatabase(database, sessionId)
        const checkpoint = contextCheckpoints.reduce<HarnessContextCheckpoint | undefined>((selected, current) => (
          !selected || current.sourceMessageCount >= selected.sourceMessageCount ? current : selected
        ), undefined)
        if (!checkpoint || checkpoint.sourceProjection || checkpoint.sourceMessageCount === 0
            || !Array.isArray(checkpoint.summary) || !checkpoint.summary.length
            || !Array.isArray(checkpoint.sourceMessageIds)
            || checkpoint.sourceMessageIds.length !== checkpoint.sourceMessageCount) return

        const suffix = readVerifiedRecoverySuffix(database, sessionId, checkpoint.sourceMessageIds)
        if (!suffix) return
        const turns = readTurns(database, sessionId)
        const running = turns.at(-1)
        if (!running || running.status !== 'running'
            || turns.slice(0, -1).some(turn => turn.status === 'running')
            || !suffix.messages.some(message => message.id === running.inputMessageId)) return

        // The witness proves the omitted rows' exact identities, roles and
        // one-text-part shape. Old text cannot affect recovery of a wholly
        // retained running turn. Use its scalar shape for complete Core
        // identity/checkpoint validation without storing or exposing stubs.
        const metadata = parseOptionalJsonObject(state.metadataJson, 'session metadata', sessionId)
        const previous = decodeHarnessSessionSnapshotBoundary({
          schemaVersion: HARNESS_SESSION_SNAPSHOT_SCHEMA_VERSION,
          id: sessionId,
          revision: state.revision,
          createdAt: state.createdAt,
          updatedAt: state.updatedAt,
          ...(state.modelId === null ? {} : { modelId: state.modelId }),
          ...(state.systemPrompt === null ? {} : { systemPrompt: state.systemPrompt }),
          ...(state.systemPromptCachePrefixLength === null
            ? {} : { systemPromptCachePrefixLength: state.systemPromptCachePrefixLength }),
          messages: [
            ...suffix.prefix.map(message => decodeHarnessTextMessage(message.id, message.role, '', message.createdAt)),
            ...suffix.messages,
          ],
          turns,
          contextCheckpoints,
          ...(metadata === undefined ? {} : { metadata }),
        })
        const next = planHarnessInterruptedSessionRecovery(previous, DEFAULT_HARNESS_RUNTIME_SERVICES)
        if (previous.messages.length !== suffix.messageCount
            || previous.messages.some((message, index) => message !== next.messages[index])) return
        validateSnapshotTransition(previous, next)
        return { previous, next, sourceMessageCount: suffix.prefix.length,
          visibleMessageCount: suffix.visibleMessageCount, messageCount: suffix.messageCount, sealed: undefined, verifiedPacked: false }
      })
      if (!candidate) return 'fallback_needed'
      const { previous, next, sealed, sourceMessageCount, visibleMessageCount, messageCount } = candidate
      const historyState = requireContextCompactionSessionHistoryState(database, sessionId)
      assertHarnessCoreStorageSaveOperationAvailable(sessionId, this.saveOperationOwner)
      assertHarnessCoreRuntimeAuthority(sessionId, this.runtimeAuthority)
      requireOrdinaryChatSessionForCoreSave(database, sessionId)

      const appended = next.messages.slice(messageCount)
      const recoveredTail = { id: sessionId, messages: next.messages.slice(sourceMessageCount) }
      appendCoreMessages(database, recoveredTail, messageCount - sourceMessageCount, historyState.nextSequence)
      writeChangedTurns(database, sessionId, next.turns.slice(-1), previous.turns.slice(-1), previous.turns.length - 1)
      updateCoreState(database, next, previous.revision, previous)
      advanceHbsMessageProjection(database, next, appended.length, historyState.nextSequence + appended.length,
        visibleMessageCount + appended.filter(isProductVisibleHarnessMessage).length)
      if (sealed) advanceCoreCheckpointReadProof(database, sessionId, next.revision, sealed)
      else if (candidate.verifiedPacked) recordCoreBranchableCheckpointProof(database, next)
      return 'recovered'
    })).immediate()
    if (recovered === 'recovered' && !database.inTransaction) recordCommittedCoreSave(database)
    return recovered
  }

  /**
   * Projects only sessions that need host-restart recovery. Unlike `list()`,
   * this does not read or decode transcript messages, turn payloads, or
   * context checkpoints for already-settled sessions.
   */
  async listRunningSessionIds(): Promise<readonly string[]> {
    const database = this.resolveDatabase()
    // Return all candidates. The restart loop reports individual failures
    // when it opens each session, including dangling message references.
    inspectCoreForeignKeyFaults(database)
    return database.transaction(() => {
      const rows = database.prepare(`
        SELECT state.session_id AS sessionId
        FROM ${HBS_HARNESS_CORE_SESSION_STATE_TABLE} state
        INNER JOIN (
          SELECT DISTINCT session_id
          FROM ${HBS_HARNESS_CORE_TURNS_TABLE}
          WHERE status = 'running'
        ) running ON running.session_id = state.session_id
        ORDER BY state.created_at ASC, state.session_id ASC
      `).all() as Array<{ sessionId: string }>
      // Owner and transcript integrity are decoded by `load()` inside the
      // startup recovery loop so one unreadable session cannot hide healthy
      // interrupted sessions. This query remains infrastructure-only.
      const sessionIds = rows.map((row) => row.sessionId)
      return Object.freeze(sessionIds)
    })()
  }

  private database(sessionId: string): Database.Database {
    const database = this.resolveDatabase()
    ensureHbsHarnessCoreStorageSchema(database, sessionId)
    return database
  }
}

// Only adjacent durable bindings may share this rebuildable cache. The resolver
// may reopen SQLite; loadForTurn still checks connection identity and all stamps.
const lastRuntimeStorage = new WeakMap<HbsHarnessStorageOptions['resolveDatabase'], {
  sessionId: string; generation: number; storage: WeakRef<HbsHarnessStorage>
}>()

export function createHbsHarnessStorage(
  options: Readonly<HbsHarnessStorageOptions>,
): HarnessStorage & Pick<HbsHarnessStorage, 'takeToolReceipt'> {
  const authority = options.runtimeAuthority
  if (!authority || options.saveOperationOwner) return new HbsHarnessStorage(options)
  assertHarnessCoreRuntimeAuthority(authority.sessionId, authority)
  const last = lastRuntimeStorage.get(options.resolveDatabase)
  const cached = last?.sessionId === authority.sessionId && last.generation === authority.generation ? last.storage.deref() : undefined
  if (cached) return cached
  const storage = new HbsHarnessStorage(options)
  lastRuntimeStorage.set(options.resolveDatabase, { ...authority, storage: new WeakRef(storage) })
  return storage
}

function computeCoreMessagesPrefixDigest(messages: readonly HarnessMessage[]): string {
  const hash = createHash('sha256')
  for (const chunk of iterateJson(messages as unknown as JsonValue)) hash.update(chunk)
  return hash.digest('hex')
}

export function issueHbsHarnessSourceRevisionToken(input: Readonly<{
  sourceSessionId: string
  messages: readonly HarnessMessage[]
}>): string {
  const payload = JSON.stringify({
    v: 1,
    sourceSessionId: input.sourceSessionId,
    retainedMessageCount: input.messages.length,
    boundaryMessageId: input.messages.at(-1)?.id ?? null,
    prefixDigest: computeCoreMessagesPrefixDigest(input.messages),
  })
  return Buffer.from(payload, 'utf8').toString('base64url')
}

function decodeHbsHarnessSourceRevisionToken(token: string): {
  sourceSessionId: string
  retainedMessageCount: number
  boundaryMessageId: string | null
  prefixDigest: string
} | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'))
    if (
      !parsed
      || typeof parsed !== 'object'
      || Array.isArray(parsed)
      || (parsed as Record<string, unknown>).v !== 1
      || typeof (parsed as Record<string, unknown>).sourceSessionId !== 'string'
      || !Number.isSafeInteger((parsed as Record<string, unknown>).retainedMessageCount)
      || Number((parsed as Record<string, unknown>).retainedMessageCount) < 0
      || typeof (parsed as Record<string, unknown>).prefixDigest !== 'string'
    ) {
      return null
    }
    const row = parsed as Record<string, unknown>
    return {
      sourceSessionId: String(row.sourceSessionId),
      retainedMessageCount: Number(row.retainedMessageCount),
      boundaryMessageId: typeof row.boundaryMessageId === 'string' ? row.boundaryMessageId : null,
      prefixDigest: String(row.prefixDigest),
    }
  } catch {
    return null
  }
}
