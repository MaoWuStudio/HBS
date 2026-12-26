// SPDX-License-Identifier: MPL-2.0
import type { ChatMessage, HistoryMessage } from '@shared/chat/workbenchMessageProtocol'
import { hydrateRuntimeCapabilityChains } from '@shared/runtime/capabilities/runtimeCapabilityChatChain'
import { projectProviderVisibleHistoryFromChatMessages } from '@shared/runtime/context/providerVisibleContextAccounting'
import {
  getDb,
  getMessages,
  getMessagesAfterHistorySequence,
  getMessagesByIds,
  getMessageHistoryPosition,
  getSessionHistoryRevision,
  type DbMessage,
} from '../../persistence/database/app-database'
import {
  isContextCompactionReplacementUsable,
  type ContextCompactionMessageRef,
  type ContextCompactionSegment,
} from '../../harness/compaction/context-compaction'
import {
  isExplicitContextCompactionReplacement,
  resolveContextCompactionReplacement,
  type ContextCompactionReferencedMessage,
  type ResolvedContextCompactionReplacement,
} from '../../harness/compaction/context-compaction-replacement-checkpoint'
import { loadContextCompactionSessionSegments } from '../../harness/compaction/context-compaction-session-store'
import {
  getMainProviderUserContentProjectionStore,
  type MainProviderUserContentProjectionRecord,
} from '../../persistence/database/main-provider-user-content-projection'
import { getMainSessionRuntimeAuthorityGeneration } from '../../persistence/session-runtime-authority-lifecycle'
import { projectProviderPromptImage, ProviderPromptImageProjectionError } from '../../providers/assets/provider-prompt-image'
import type { RuntimePromptImage } from '@shared/runtime/context/runtimePromptImage'
import {
  decodeHarnessMessageFromHbsDbMessage,
  HBS_HARNESS_CORE_MESSAGE_METADATA_KEY,
} from '../../persistence/database/hbs-harness-message-codec'
import {
  readHbsHarnessCoreProviderMessageMetadata,
} from '../../persistence/database/hbs-harness-core-presentation'
import { projectHarnessCoreContextCheckpointPageForRenderer } from '../../persistence/database/harness-core-message-renderer-projection'
import { readHbsHarnessCoreContextCheckpointPageProjectionsInDatabase, readHbsHarnessCoreContextResetInDatabase, readVerifiedCoreDispatchBoundaryInDatabase } from '../../persistence/database/hbs-harness-storage'

type ProviderAccountingChatMessage = ChatMessage & Readonly<{
  role: 'user' | 'assistant' | 'system'
}>

export interface MainProviderHistoryLoadInput {
  sessionId: string
  backendType?: string
  content: string
  rawUserContent?: string
  userMessageId?: string
  /**
   * The admitted current user is owned by a pending transcript lifecycle and
   * is therefore not part of the durable history snapshot yet.
   */
  pendingCurrentUser?: boolean
  /** Main already resolved this retry against the current durable Core turn. */
  samplingRetry?: { requestId: string; assistantMessageId: string }
  /** Main resumes the original Core input after a scoped command completion. */
  runtimeTaskContinuation?: { fromTurnId: string }
  /** Main resumes the latest Core turn after delegated inbox completion. */
  inboxContinuation?: { fromTurnId: string }
  interruptedContinuation?: { fromTurnId: string; assistantMessageId: string }
  /** Main resumes a Goal from an already settled Core turn and its original input. */
  goalContinuation?: { fromTurnId?: string }
  /** Main relays a settled two-model orchestrator turn to the next phase on the same input. */
  orchestratorContinuation?: { fromTurnId?: string }
  continuation?: { messageId: string }
}

export interface MainProviderWorkingHistoryLoadInput extends MainProviderHistoryLoadInput {
  projectionKey: string
  allowAutomaticReplacement: boolean
  /**
   * Defaults to true. Compatibility/downshift rebuilds set this to false so
   * their summary source is the complete Host transcript, including when the
   * latest usable checkpoint was created explicitly by the user.
   */
  consumePersistedReplacement?: boolean
}

export interface MainProviderHistoryLoadResult {
  history: HistoryMessage[]
  /**
   * Store messages aligned 1:1 with `history`. Their Main-authored metadata is
   * retained so dispatch budgeting can anchor on real Provider usage while the
   * Provider payload itself remains the normalized `history` projection.
   */
  accountingMessages: ProviderAccountingChatMessage[]
  source: 'persisted-merged'
  historyRevision: number
  messageRefs: Array<ContextCompactionMessageRef | null>
  currentUserMessageRef?: ContextCompactionMessageRef
  currentUserImages?: RuntimePromptImage[]
  replacement?: ResolvedContextCompactionReplacement
  fullHistoryLoaded: boolean
}

interface ProjectedRows {
  history: HistoryMessage[]
  accountingMessages: ProviderAccountingChatMessage[]
  referencedMessages: ContextCompactionReferencedMessage[]
  currentUserMessageRef?: ContextCompactionMessageRef
  currentUserImages?: RuntimePromptImage[]
}

interface CachedWorkingHistory {
  segmentId: string
  revision: number
  authorityGeneration: number
  viewKey: string
  result: MainProviderHistoryLoadResult
}

interface WorkingHistoryResolutionContext {
  segments: readonly ContextCompactionSegment[]
  fullProjectionLoaded: boolean
  fullProjection: ProjectedRows | null
}

const workingHistoryCache = new Map<string, CachedWorkingHistory>()
const MAIN_PROVIDER_WORKING_HISTORY_CACHE_MAX_ENTRIES = 8
const HISTORY_SNAPSHOT_READ_ATTEMPTS = 2

function readCachedWorkingHistory(sessionId: string): CachedWorkingHistory | undefined {
  const cached = workingHistoryCache.get(sessionId)
  if (!cached) return undefined
  workingHistoryCache.delete(sessionId)
  workingHistoryCache.set(sessionId, cached)
  return cached
}

function cacheWorkingHistory(sessionId: string, cached: CachedWorkingHistory): void {
  workingHistoryCache.delete(sessionId)
  workingHistoryCache.set(sessionId, cached)
  while (workingHistoryCache.size > MAIN_PROVIDER_WORKING_HISTORY_CACHE_MAX_ENTRIES) {
    const oldestSessionId = workingHistoryCache.keys().next().value
    if (typeof oldestSessionId !== 'string') break
    workingHistoryCache.delete(oldestSessionId)
  }
}

function parsePersistedProviderHistoryJson<T>(
  raw: unknown,
  field: string,
  messageId: string,
): T | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  if (typeof raw !== 'string') {
    throw new Error(
      `Cannot build full Provider history: message "${messageId}" has non-text ${field} JSON.`,
    )
  }
  try {
    return JSON.parse(raw) as T
  } catch (error) {
    throw new Error(
      `Cannot build full Provider history: message "${messageId}" has invalid ${field} JSON.`,
      { cause: error },
    )
  }
}

function tryParsePersistedProviderHistoryJson<T>(
  raw: unknown,
  field: string,
  messageId: string,
): T | undefined {
  try {
    return parsePersistedProviderHistoryJson<T>(raw, field, messageId)
  } catch {
    console.warn(`[ChatHistory] Skipping invalid ${field} JSON on message:`, messageId)
    return undefined
  }
}

function sanitizeProviderHistoryMessageMeta(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const meta = { ...(raw as Record<string, unknown>) }
  delete meta.runtimeActivity
  delete meta.continuation
  // Renderer metadata is not a Host provenance boundary. Exact user bytes are
  // restored only from the Main-only, hash-bound projection table below.
  delete meta.modelContent
  return Object.keys(meta).length > 0 ? meta : undefined
}

function restoreProviderHistoryChatMessage(
  row: DbMessage,
  projection?: MainProviderUserContentProjectionRecord,
): ProviderAccountingChatMessage {
  const role = row.role === 'user' || row.role === 'assistant' || row.role === 'system'
    ? row.role
    : null
  if (!role) {
    throw new Error(
      `Cannot build full Provider history: message "${row.id}" has unsupported role "${row.role}".`,
    )
  }
  const rawMeta = tryParsePersistedProviderHistoryJson<Record<string, unknown>>(
    row.metadata,
    'metadata',
    row.id,
  )
  const isCoreEnvelope = Boolean(
    rawMeta
    && Object.keys(rawMeta).length === 1
    && Object.hasOwn(rawMeta, HBS_HARNESS_CORE_MESSAGE_METADATA_KEY),
  )
  const meta = isCoreEnvelope
    ? role === 'assistant'
      ? readHbsHarnessCoreProviderMessageMetadata(
          decodeHarnessMessageFromHbsDbMessage(row).metadata,
        )
      : undefined
    : sanitizeProviderHistoryMessageMeta(rawMeta)
  const images: RuntimePromptImage[] = []
  if (role === 'user' && row.attachments) {
    let attachments: unknown
    try {
      attachments = parsePersistedProviderHistoryJson<unknown>(row.attachments, 'attachments', row.id)
      if (attachments !== undefined && attachments !== null && !Array.isArray(attachments)) {
        throw new Error('Invalid retained attachment list.')
      }
    } catch {
      console.warn('[ChatHistory] Retained attachments are unavailable:', row.id, 'retained_attachment_list_invalid')
    }
    if (Array.isArray(attachments)) {
      for (const value of attachments as unknown[]) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue
        const attachment = value as Record<string, unknown>
        if (attachment.type !== 'image') continue
        try {
          images.push(projectProviderPromptImage({
            content: attachment.content, mimeType: attachment.mimeType, name: attachment.name,
          }))
        } catch (error) {
          const code = error instanceof ProviderPromptImageProjectionError ? error.code : 'retained_image_unavailable'
          console.warn('[ChatHistory] A retained image is unavailable:', row.id, code)
        }
      }
    }
  }
  return {
    id: row.id,
    role,
    content: projection?.providerContent ?? row.content ?? '',
    timestamp: typeof row.timestamp === 'number' && Number.isFinite(row.timestamp)
      ? row.timestamp
      : Date.now(),
    ...(row.historySequence === undefined ? {} : { historySequence: row.historySequence }),
    isComplete: Boolean(row.isComplete),
    ...(row.backendType ? { backendType: row.backendType as ChatMessage['backendType'] } : {}),
    ...(row.modelId ? { modelId: row.modelId } : {}),
    ...(row.modelLabel ? { modelLabel: row.modelLabel } : {}),
    ...(row.providerLabel ? { providerLabel: row.providerLabel } : {}),
    ...(row.thinking ? { thinking: row.thinking } : {}),
    ...(row.agentName ? { agentName: row.agentName } : {}),
    ...(row.segments
      ? { segments: tryParsePersistedProviderHistoryJson(row.segments, 'segments', row.id) }
      : {}),
    ...(row.toolCalls
      ? { toolCalls: tryParsePersistedProviderHistoryJson(row.toolCalls, 'toolCalls', row.id) }
      : {}),
    ...(images.length > 0 ? { images } : {}),
    ...(meta ? { meta } : {}),
  }
}

function messageRef(row: DbMessage | undefined): ContextCompactionMessageRef | undefined {
  const messageId = row?.id?.trim()
  const historySequence = row?.historySequence
  return messageId
    && Number.isSafeInteger(historySequence)
    && Number(historySequence) > 0
    ? { messageId, historySequence: Number(historySequence) }
    : undefined
}

function resolveCurrentUserMessage(input: Readonly<{
  rows: readonly DbMessage[]
  currentUserMessageId?: string
  expectedPersistedContent: string
  retainedCoreInput?: boolean
}>): Readonly<{
  index: number
  ref: ContextCompactionMessageRef
}> | undefined {
  const currentUserMessageId = input.currentUserMessageId?.trim()
  if (!currentUserMessageId) return undefined
  const matchingIndexes: number[] = []
  input.rows.forEach((candidate, index) => {
    if (candidate.id === currentUserMessageId) matchingIndexes.push(index)
  })
  if (matchingIndexes.length !== 1) {
    throw new Error(
      `Cannot build full Provider history: durable current user message "${currentUserMessageId}" is missing or ambiguous.`,
    )
  }
  const index = matchingIndexes[0]!
  const row = input.rows[index]!
  if (
    row.role !== 'user'
    || !row.isComplete
    || row.content !== input.expectedPersistedContent
  ) {
    throw new Error(
      `Cannot build full Provider history: durable current user message "${currentUserMessageId}" does not match this user turn.`,
    )
  }
  const completedProviderTurnFollows = input.rows.slice(index + 1).some((candidate) => (
    (candidate.role === 'user' || candidate.role === 'assistant')
    && candidate.isComplete
  ))
  if (completedProviderTurnFollows && !input.retainedCoreInput) {
    throw new Error(
      `Cannot build full Provider history: durable current user message "${currentUserMessageId}" is no longer the current user turn.`,
    )
  }
  const ref = messageRef(row)
  if (!ref) {
    throw new Error(
      `Cannot build full Provider history: durable current user message "${currentUserMessageId}" has no stable history sequence.`,
    )
  }
  return { index, ref }
}

function projectRows(
  rows: readonly DbMessage[],
  input: MainProviderHistoryLoadInput,
): ProjectedRows {
  const providerRows = rows.filter((row) => row.role !== 'tool')
  const projections = getMainProviderUserContentProjectionStore().loadVerifiedForMessages(
    providerRows.map((row) => ({
      id: row.id,
      sessionId: row.sessionId,
      role: row.role,
      content: row.content ?? '',
      historySequence: Number(row.historySequence),
    })),
  )
  const messages = providerRows.map((row) => restoreProviderHistoryChatMessage(
    row,
    projections.get(row.id),
  ))
  const continuationTargetIndex = input.continuation?.messageId
    ? messages.findIndex((message) => message.id === input.continuation?.messageId)
    : -1
  const currentUserMessage = !input.continuation && !input.pendingCurrentUser
    ? resolveCurrentUserMessage({
        rows: providerRows,
        currentUserMessageId: input.userMessageId,
        expectedPersistedContent: input.rawUserContent ?? input.content,
        retainedCoreInput: input.interruptedContinuation !== undefined || input.samplingRetry !== undefined || input.runtimeTaskContinuation !== undefined || input.inboxContinuation !== undefined || input.goalContinuation?.fromTurnId !== undefined || input.orchestratorContinuation?.fromTurnId !== undefined,
      })
    : undefined
  const currentUserMessageIndex = currentUserMessage?.index ?? -1
  if (input.continuation?.messageId && continuationTargetIndex < 0) {
    throw new Error('Cannot build full Provider history: the persisted continuation target is missing.')
  }
  const providerHistoryMessages = hydrateRuntimeCapabilityChains(continuationTargetIndex < 0 && currentUserMessageIndex >= 0
    ? messages.slice(0, currentUserMessageIndex)
    : messages)
  const history = projectProviderVisibleHistoryFromChatMessages(providerHistoryMessages, {
    includeStructuredToolHistory: input.backendType === 'native_agent',
    ...(continuationTargetIndex >= 0
      ? { stopAtIndex: continuationTargetIndex }
      : {
          ...(!currentUserMessage && !input.pendingCurrentUser
            ? {
                excludeLastContent: input.rawUserContent ?? input.content,
              }
            : {}),
        }),
  })
  const rowsById = new Map(providerRows.map((row) => [row.id, row] as const))
  const messagesById = new Map(providerHistoryMessages.map((message) => [message.id, message] as const))
  const referencedMessages = history.map((message) => {
    const ref = message.id ? messageRef(rowsById.get(message.id)) : undefined
    if (!ref) {
      throw new Error('Cannot build Provider history: a projected message has no stable history sequence.')
    }
    return { ref, message }
  })
  const accountingMessages = history.map((message) => {
    const accountingMessage = message.id ? messagesById.get(message.id) : undefined
    if (!accountingMessage) {
      throw new Error('Cannot build Provider history: a projected message has no accounting source.')
    }
    return accountingMessage
  })
  const currentUserImages = currentUserMessageIndex >= 0
    ? messages[currentUserMessageIndex]?.images?.map((image) => ({ ...image }))
    : undefined
  return {
    history,
    accountingMessages,
    referencedMessages,
    ...(currentUserMessage ? { currentUserMessageRef: currentUserMessage.ref } : {}),
    ...(currentUserImages?.length ? { currentUserImages } : {}),
  }
}

function fullHistoryResult(
  input: MainProviderHistoryLoadInput,
  coreDispatchWindow = false,
): MainProviderHistoryLoadResult {
  for (let attempt = 0; attempt < HISTORY_SNAPSHOT_READ_ATTEMPTS; attempt += 1) {
    const revisionBefore = getSessionHistoryRevision(input.sessionId)
    const database = getDb()
    const projected = database.transaction(() => {
      const boundary = coreDispatchWindow
        ? readVerifiedCoreDispatchBoundaryInDatabase(database, input.sessionId,
          input.samplingRetry && { ...input.samplingRetry, userMessageId: input.userMessageId }) : undefined
      if (boundary !== undefined) {
        const anchor = input.continuation?.messageId ?? (input.pendingCurrentUser ? undefined : input.userMessageId)
        const position = anchor ? getMessageHistoryPosition(input.sessionId, anchor) : null
        if (!anchor || (position && position.historySequence > boundary)) {
          return {
            ...projectRows(getMessagesAfterHistorySequence(input.sessionId, boundary, { imageRead: 'user_only' }), input),
            fullHistoryLoaded: false,
          }
        }
        // A compaction during the failed turn can cover its own input. The
        // pre-input window is empty then. Verify only that user, while keeping
        // an explicit reset fence authoritative.
        if (anchor && position && input.samplingRetry && !input.continuation
          && position.historySequence > (readHbsHarnessCoreContextResetInDatabase(database, input.sessionId)?.boundaryHistorySequence ?? 0)) {
          return {
            ...projectRows(getMessagesByIds(input.sessionId, [anchor], { imageRead: 'user_only' }), input),
            fullHistoryLoaded: false,
          }
        }
      }
      const reset = readHbsHarnessCoreContextResetInDatabase(database, input.sessionId)
      const resetBoundary = reset?.boundaryMessageId
        ? getMessageHistoryPosition(input.sessionId, reset.boundaryMessageId)
        : null
      // Resolve the persisted boundary in the same SQLite snapshot as the
      // suffix. An older checkpoint without a resolvable anchor keeps the
      // complete-read compatibility path.
      const rows = reset && resetBoundary?.historySequence === reset.boundaryHistorySequence
        ? getMessagesAfterHistorySequence(input.sessionId, reset.boundaryHistorySequence, { imageRead: 'user_only' })
        : reset ? getMessages(input.sessionId, { imageRead: 'user_only' }).filter((row) => row.historySequence! > reset.boundaryHistorySequence)
          : getMessages(input.sessionId, { imageRead: 'user_only' })
      const result = projectRows(rows, input)
      const checkpoints = readHbsHarnessCoreContextCheckpointPageProjectionsInDatabase(
        database,
        input.sessionId,
      )
      if (checkpoints.length === 0) return { ...result, fullHistoryLoaded: true }
      // Reuse the durable checkpoint's existing fold projection only for
      // accounting. Provider history and canonical row metadata stay intact.
      const checkpointMetadataById = new Map(
        projectHarnessCoreContextCheckpointPageForRenderer(
          rows.map((row) => ({ ...row, metadata: null })),
          checkpoints,
        ).filter((row) => row.metadata).map((row) => [
          row.id,
          tryParsePersistedProviderHistoryJson<Record<string, unknown>>(
            row.metadata, 'metadata', row.id,
          ),
        ]),
      )
      return {
        ...result,
        fullHistoryLoaded: true,
        accountingMessages: result.accountingMessages.map((message) => {
          const checkpointMetadata = checkpointMetadataById.get(message.id)
          return checkpointMetadata
            ? { ...message, meta: { ...message.meta, ...checkpointMetadata } }
            : message
        }),
      }
    })()
    const revisionAfter = getSessionHistoryRevision(input.sessionId)
    if (revisionBefore !== revisionAfter) continue
    return {
      history: projected.history,
      accountingMessages: projected.accountingMessages,
      source: 'persisted-merged',
      historyRevision: revisionAfter,
      messageRefs: projected.referencedMessages.map((item) => item.ref),
      ...(projected.currentUserMessageRef
        ? { currentUserMessageRef: projected.currentUserMessageRef }
        : {}),
      ...(projected.currentUserImages?.length
        ? { currentUserImages: projected.currentUserImages }
        : {}),
      fullHistoryLoaded: projected.fullHistoryLoaded,
    }
  }
  throw new Error('Cannot build Provider history: persisted history changed while it was being read.')
}

function createdAtMs(segment: ContextCompactionSegment): number {
  const timestamp = Date.parse(segment.createdAt)
  return Number.isFinite(timestamp) ? timestamp : 0
}

function checkpointCandidates(
  segments: readonly ContextCompactionSegment[],
  input: MainProviderWorkingHistoryLoadInput,
): ContextCompactionSegment[] {
  return segments.filter((segment) => {
    const checkpoint = segment.replacementCheckpoint
    return segment.sessionId === input.sessionId
      && checkpoint?.kind === 'history-replacement'
      && checkpoint.projectionKey === input.projectionKey
      && isContextCompactionReplacementUsable(segment)
      && (input.allowAutomaticReplacement || isExplicitContextCompactionReplacement(segment))
  }).sort((left, right) => (
    (right.replacementCheckpoint?.kind === 'history-replacement'
      ? right.replacementCheckpoint.prefixEndSequence
      : 0)
      - (left.replacementCheckpoint?.kind === 'history-replacement'
        ? left.replacementCheckpoint.prefixEndSequence
        : 0)
    || createdAtMs(right) - createdAtMs(left)
  ))
}

function workingHistoryViewKey(input: MainProviderWorkingHistoryLoadInput): string {
  return JSON.stringify([
    input.backendType ?? '',
    input.userMessageId ?? '',
    input.rawUserContent ?? input.content,
    input.continuation?.messageId ?? '',
    input.pendingCurrentUser === true,
    input.allowAutomaticReplacement,
    input.projectionKey,
  ])
}

function loadCanonicalFullProjection(
  input: MainProviderWorkingHistoryLoadInput,
  context: WorkingHistoryResolutionContext,
): ProjectedRows | null {
  if (context.fullProjectionLoaded) return context.fullProjection
  context.fullProjectionLoaded = true
  try {
    context.fullProjection = projectRows(getMessages(input.sessionId, { imageRead: 'user_only' }), {
      sessionId: input.sessionId,
      backendType: input.backendType,
      content: '',
    })
  } catch {
    context.fullProjection = null
  }
  return context.fullProjection
}

function resolveSourceWorkingHistoryPrefixRefs(
  input: MainProviderWorkingHistoryLoadInput,
  segment: ContextCompactionSegment,
  revision: number,
  context: WorkingHistoryResolutionContext,
  resolvingSegmentIds: ReadonlySet<string>,
): ContextCompactionMessageRef[] | null {
  const checkpoint = segment.replacementCheckpoint
  if (!checkpoint || checkpoint.kind !== 'history-replacement') return null
  const prefixCount = segment.summaryCoverage?.droppedPrefixMessageCount ?? 0
  // Complete summary coverage needs no parent state.
  if (prefixCount === 0) return []
  const parentSegmentId = checkpoint.parentSegmentId?.trim()
  if (parentSegmentId) {
    const parents = context.segments.filter((candidate) => (
      candidate.sessionId === input.sessionId && candidate.id === parentSegmentId
    ))
    if (parents.length !== 1) return null
    const parent = parents[0]!
    const parentCheckpoint = parent.replacementCheckpoint
    const parentRefs = parentCheckpoint?.kind === 'history-replacement'
      ? tryLoadCheckpointHistory(
        input,
        parent,
        revision,
        context,
        resolvingSegmentIds,
      )?.messageRefs ?? null
      : null
    if (!parentRefs) return null
    const prefix = parentRefs.slice(0, prefixCount)
    if (prefix.length !== prefixCount || prefix.some((ref) => !ref)) return null
    return prefix as ContextCompactionMessageRef[]
  }
  const fullProjection = loadCanonicalFullProjection(input, context)
  if (!fullProjection) return null
  const prefix = fullProjection.referencedMessages
    .slice(0, prefixCount)
    .map((item) => item.ref)
  if (
    prefix.length !== prefixCount
    || prefix.some((ref) => ref.historySequence > checkpoint.prefixEndSequence)
  ) return null
  return prefix
}

function tryLoadCheckpointHistory(
  input: MainProviderWorkingHistoryLoadInput,
  segment: ContextCompactionSegment,
  revision: number,
  context: WorkingHistoryResolutionContext,
  resolvingSegmentIds: ReadonlySet<string> = new Set(),
): MainProviderHistoryLoadResult | null {
  if (resolvingSegmentIds.has(segment.id)) return null
  const nextResolvingSegmentIds = new Set(resolvingSegmentIds)
  nextResolvingSegmentIds.add(segment.id)
  const checkpoint = segment.replacementCheckpoint
  if (!checkpoint || checkpoint.kind !== 'history-replacement') return null
  const anchor = getMessageHistoryPosition(input.sessionId, checkpoint.prefixEndMessageId)
  if (!anchor || anchor.historySequence !== checkpoint.prefixEndSequence) return null
  if (input.continuation?.messageId) {
    const target = getMessageHistoryPosition(input.sessionId, input.continuation.messageId)
    if (!target || target.historySequence <= checkpoint.prefixEndSequence) return null
  }

  const retainedRows = getMessagesByIds(
    input.sessionId,
    (checkpoint.retainedMessageRefs ?? []).map((ref) => ref.messageId),
    { imageRead: 'user_only' },
  )
  const tailRows = getMessagesAfterHistorySequence(
    input.sessionId,
    checkpoint.prefixEndSequence,
    { imageRead: 'user_only' },
  )
  let retained: ProjectedRows
  let tail: ProjectedRows
  try {
    retained = projectRows(retainedRows, {
      sessionId: input.sessionId,
      backendType: input.backendType,
      content: '',
    })
    tail = projectRows(tailRows, input)
  } catch {
    return null
  }
  const sourceWorkingHistoryPrefixRefs = resolveSourceWorkingHistoryPrefixRefs(
    input,
    segment,
    revision,
    context,
    nextResolvingSegmentIds,
  )
  if (!sourceWorkingHistoryPrefixRefs) return null
  const resolved = resolveContextCompactionReplacement({
    segment,
    sessionId: input.sessionId,
    sourceHistoryRevision: revision,
    projectionKey: input.projectionKey,
    sourceWorkingHistoryPrefixRefs,
    retainedMessages: retained.referencedMessages,
    tailMessages: tail.referencedMessages,
  })
  if (!resolved) return null
  const accountingMessageById = new Map([
    ...retained.accountingMessages,
    ...tail.accountingMessages,
  ].map((message) => [message.id, message] as const))
  const accountingMessages = (resolved.activeMessageRefs ?? []).map((ref, index) => {
    if (ref) return accountingMessageById.get(ref.messageId)
    const resolvedMessage = resolved.messages[index]
    return resolvedMessage
      ? {
          id: `context-compaction:${segment.id}`,
          role: resolvedMessage.role,
          content: resolvedMessage.content,
          timestamp: createdAtMs(segment),
          isComplete: true,
          // This synthetic accounting-only row is the exact point where the
          // Provider-visible prefix was rewritten. It prevents anchors from
          // the pre-compaction transcript leaking into the rebuilt context.
          meta: { contextCompaction: { segmentId: segment.id } },
        } satisfies ChatMessage
      : undefined
  })
  if (
    accountingMessages.length !== resolved.messages.length
    || accountingMessages.some((message) => !message)
  ) return null
  return {
    history: resolved.messages as HistoryMessage[],
    accountingMessages: accountingMessages as ProviderAccountingChatMessage[],
    source: 'persisted-merged',
    historyRevision: revision,
    messageRefs: resolved.activeMessageRefs ?? resolved.messages.map(() => null),
    ...(tail.currentUserMessageRef
      ? { currentUserMessageRef: tail.currentUserMessageRef }
      : {}),
    ...(tail.currentUserImages?.length
      ? { currentUserImages: tail.currentUserImages }
      : {}),
    replacement: resolved,
    fullHistoryLoaded: false,
  }
}

/**
 * Loads the Codex-style working context. A valid checkpoint reads only its
 * explicitly retained rows and the stable-sequence suffix; invalid checkpoints
 * fail closed to the complete persisted transcript.
 */
export function loadMainProviderWorkingHistoryFromDatabase(
  input: MainProviderWorkingHistoryLoadInput,
): MainProviderHistoryLoadResult {
  if (input.consumePersistedReplacement === false) {
    return fullHistoryResult(input)
  }
  const viewKey = workingHistoryViewKey(input)
  for (let attempt = 0; attempt < HISTORY_SNAPSHOT_READ_ATTEMPTS; attempt += 1) {
    const authorityGeneration = getMainSessionRuntimeAuthorityGeneration(input.sessionId)
    const revision = getSessionHistoryRevision(input.sessionId)
    const segments = loadContextCompactionSessionSegments(input.sessionId)
    const candidates = checkpointCandidates(segments, input)
    const resolutionContext: WorkingHistoryResolutionContext = {
      segments,
      fullProjectionLoaded: false,
      fullProjection: null,
    }
    let snapshotChanged = false
    for (const segment of candidates) {
      const cached = readCachedWorkingHistory(input.sessionId)
      if (
        cached
        && cached.segmentId === segment.id
        && cached.revision === revision
        && cached.authorityGeneration === authorityGeneration
        && cached.viewKey === viewKey
      ) {
        if (
          getSessionHistoryRevision(input.sessionId) === revision
          && getMainSessionRuntimeAuthorityGeneration(input.sessionId) === authorityGeneration
        ) {
          return cached.result
        }
        snapshotChanged = true
        break
      }
      const result = tryLoadCheckpointHistory(
        input,
        segment,
        revision,
        resolutionContext,
      )
      if (!result) continue
      if (
        getSessionHistoryRevision(input.sessionId) !== revision
        || getMainSessionRuntimeAuthorityGeneration(input.sessionId) !== authorityGeneration
      ) {
        snapshotChanged = true
        break
      }
      cacheWorkingHistory(input.sessionId, {
        segmentId: segment.id,
        revision,
        authorityGeneration,
        viewKey,
        result,
      })
      return result
    }
    if (!snapshotChanged) break
  }
  workingHistoryCache.delete(input.sessionId)
  return fullHistoryResult(input)
}

export function clearMainProviderWorkingHistoryCache(sessionId?: string): void {
  if (sessionId) workingHistoryCache.delete(sessionId)
  else workingHistoryCache.clear()
}

export function loadMainProviderVisibleHistoryFromDatabase(
  input: MainProviderHistoryLoadInput,
  coreDispatchWindow = false,
): MainProviderHistoryLoadResult {
  return fullHistoryResult(input, coreDispatchWindow)
}
