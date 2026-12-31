// SPDX-License-Identifier: MPL-2.0
import { readHarnessNestedToolSource } from '@hongbaoshu/harness-core'
import type {
  HarnessContextCheckpoint,
  HarnessMessage,
  JsonObject,
} from '@hongbaoshu/harness-core'
import { normalizeProviderMessageMetadata, type ProviderMessageMetadata } from '@shared/providers/messageMetadata'
import { projectHbsApprovalReviewEvent, type HbsApprovalReviewEvent } from '@shared/permissions/approvalReview'
import { projectToolCallDisplayJson } from '@shared/runtime/readback/toolCallDisplay'
import { normalizeProviderActivities, normalizeProviderTurnOutcome } from '@shared/providers/providerActivity'
import { readWebCitationsForContent } from '@shared/providers/providerWebCitations'
import { mergeProviderMessageMetadata } from '@shared/providers/messageMetadataMerge'
import { RENDERER_MESSAGE_PAGE_SIZE } from '@shared/chat/rendererMessagePage'
import {
  extendSliceToTurnBoundaries,
  readSerializedDbMessageCoalescedVoiceCallId,
  sliceTranscriptByVisualUnits,
} from '@shared/chat/transcriptVisualUnits'
import { CHAT_USER_TURN_QUOTES_METADATA_KEY } from '@shared/chat/chatUserTurnDraft'
import {
  LIVE_VOICE_CALL_TURN_METADATA_KEY,
  readLiveVoiceCallTurnMetadata, VOICE_DELEGATED_TURN_METADATA_KEY, readVoiceDelegatedTurnMetadata,
} from '@shared/contracts/voiceRouting'
import { projectStoredResponsesMetadata } from '../../providers/protocol/provider-hosted-activity-projection'

import {
  createHarnessCoreContextCompactionFoldFromCheckpoint,
  findHarnessCoreContextCompactionAssistantAnchor,
  type HarnessCoreContextCompactionPresentationCheckpoint,
} from '../../harness/compaction/context-compaction-projection'

import type {
  DbMessage,
  DbMessagePage,
} from './app-database'
import {
  decodeHarnessMessageFromHbsDbMessage,
  HBS_HARNESS_CORE_MESSAGE_METADATA_KEY,
  projectDecodedHarnessTranscriptToHbsDbMessages,
} from './hbs-harness-message-codec'
import {
  readHbsHarnessCoreProviderMessageMetadata,
  readHbsHarnessCorePresentation,
  type HbsHarnessCorePresentation,
} from './hbs-harness-core-presentation'

function projectMessageMetadata(
  metadata: string | null | undefined,
  parsed: Record<string, unknown> | null,
  presentation: HbsHarnessCorePresentation | undefined,
  providerMessageMetadata: ProviderMessageMetadata | undefined,
  userTurnQuotes?: unknown,
  liveVoiceCallTurn?: unknown,
): string | null | undefined {
  if (!metadata && !parsed) return metadata
  if (!parsed) return null

  const projected = { ...parsed }
  const hasReservedEnvelope = Object.prototype.hasOwnProperty.call(
    projected,
    HBS_HARNESS_CORE_MESSAGE_METADATA_KEY,
  )
  const delegated = readVoiceDelegatedTurnMetadata(parsed)
  if (delegated) projected[VOICE_DELEGATED_TURN_METADATA_KEY] = delegated
  const validLiveVoiceTurn = readLiveVoiceCallTurnMetadata(liveVoiceCallTurn)
  if (!hasReservedEnvelope && !presentation && !providerMessageMetadata && !validLiveVoiceTurn) {
    return metadata
  }
  delete projected[HBS_HARNESS_CORE_MESSAGE_METADATA_KEY]
  if (userTurnQuotes && typeof userTurnQuotes === 'object' && !Array.isArray(userTurnQuotes)
    && (userTurnQuotes as Record<string, unknown>).schemaVersion === 1
    && Array.isArray((userTurnQuotes as Record<string, unknown>).quotes)) {
    projected[CHAT_USER_TURN_QUOTES_METADATA_KEY] = userTurnQuotes
  }
  if (validLiveVoiceTurn) {
    projected[LIVE_VOICE_CALL_TURN_METADATA_KEY] = validLiveVoiceTurn
  }
  if (providerMessageMetadata) Object.assign(projected, providerMessageMetadata)
  if (presentation?.requestId !== undefined) projected.requestId = presentation.requestId
  if (presentation?.userMessageId !== undefined) {
    projected.userMessageId = presentation.userMessageId
  }
  return Object.keys(projected).length > 0 ? JSON.stringify(projected) : null
}

function parseMessageMetadata(metadata: string | null | undefined): Record<string, unknown> | null {
  if (typeof metadata !== 'string') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(metadata) as unknown
  } catch {
    return null
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : null
}

function readMessageCoreMetadata(metadata: Record<string, unknown> | null): JsonObject | undefined {
  if (!metadata
      || !Object.prototype.hasOwnProperty.call(
        metadata,
        HBS_HARNESS_CORE_MESSAGE_METADATA_KEY,
      )) return undefined
  const envelope = metadata[HBS_HARNESS_CORE_MESSAGE_METADATA_KEY]
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return undefined
  const coreMetadata = (envelope as Record<string, unknown>).metadata
  if (!coreMetadata || typeof coreMetadata !== 'object' || Array.isArray(coreMetadata)) {
    return undefined
  }
  return coreMetadata as JsonObject
}

function readAssistantProviderMetadata(message: DbMessage, parsed: Record<string, unknown> | null, coreMetadata: JsonObject | undefined): ProviderMessageMetadata | undefined {
  const metadata = { ...readHbsHarnessCoreProviderMessageMetadata(coreMetadata) }
  const reviewValues = coreMetadata?.hbsApprovalReviews
  if (Array.isArray(reviewValues)) {
    // Core branches share immutable messages. Rebind only their display routing to the view's session.
    const reviews = reviewValues.flatMap(value => { const event = projectHbsApprovalReviewEvent(value); return event ? [{ ...event, sessionId: message.sessionId }] : [] })
    if (reviews.length) metadata.hbsApprovalReviews = reviews
  }
  delete metadata.providerWebCitations
  // These are request observations. A terminal Host metadata aggregate must
  // not lend a preceding response's price/count to a response that omitted it.
  delete metadata.providerReportedUsage
  delete metadata.providerHostedActivityCounts
  const envelope = parsed?.[HBS_HARNESS_CORE_MESSAGE_METADATA_KEY]
  const observations = envelope && typeof envelope === 'object' && !Array.isArray(envelope)
    ? (envelope as Record<string, unknown>).modelMetadata : undefined
  if (Array.isArray(observations)) {
    for (const observation of observations) {
      if (!observation || typeof observation !== 'object' || Array.isArray(observation)) continue
      const record = observation as Record<string, unknown>
      const normalized = normalizeProviderMessageMetadata(
        record.kind === 'hbs_provider_metadata' ? record.value : record,
      )
      const citations = readWebCitationsForContent(normalized?.providerWebCitations, message.content)
      if (normalized) {
        delete normalized.providerWebCitations
        Object.assign(metadata, normalized)
      }
      if (citations) metadata.providerWebCitations = citations
    }
  }
  if (envelope && typeof envelope === 'object' && !Array.isArray(envelope)) {
    const native = envelope as Record<string, unknown>
    const activities = normalizeProviderActivities(native.providerActivities)
    const outcome = normalizeProviderTurnOutcome(native.outcome)
    if (activities) metadata.providerActivities = activities
    if (outcome) metadata.turnOutcome = outcome
    if (native.schemaVersion === 1) {
      const projected = projectStoredResponsesMetadata(native.providerContinuation, message.id, message.content, native.providerActivities !== undefined)
      if (projected) Object.assign(metadata, projected)
    }
  }
  return Object.keys(metadata).length ? metadata : undefined
}

/** Renderer read model: tool-result rows and Core's lossless envelope stay Main-only. */
export function projectHarnessCoreMessagesForRenderer(
  messages: readonly DbMessage[],
  relatedReviews: readonly HbsApprovalReviewEvent[] = [],
): DbMessage[] {
  return projectRendererRows(messages, relatedReviews)
}

function projectRendererRows(
  messages: readonly DbMessage[],
  relatedReviews: readonly HbsApprovalReviewEvent[],
  transcript?: readonly HarnessMessage[],
): DbMessage[] {
  const reviewsByMessage = new Map<string, Map<string, NonNullable<ReturnType<typeof projectHbsApprovalReviewEvent>>>>()
  const addReview = (event: HbsApprovalReviewEvent) => {
    if (!event.assistantMessageId) return
    const messageKey = JSON.stringify([event.sessionId, event.assistantMessageId])
    const reviews = reviewsByMessage.get(messageKey) ?? new Map()
    const prior = reviews.get(event.providerToolCallRef.toolCallId)
    if (!prior || event.revision >= prior.revision) reviews.set(event.providerToolCallRef.toolCallId, event)
    reviewsByMessage.set(messageKey, reviews)
  }
  relatedReviews.forEach(addReview)
  const reviewMetadata = new Map<DbMessage, Record<string, unknown> | null>()
  for (const [index, message] of messages.entries()) {
    const decoded = transcript?.[index]
    let saved = decoded?.metadata?.hbsApprovalReviews
    if (!decoded) {
      if (!message.metadata?.includes('"hbsApprovalReviews"')) continue
      const parsed = parseMessageMetadata(message.metadata)
      reviewMetadata.set(message, parsed)
      saved = readMessageCoreMetadata(parsed)?.hbsApprovalReviews
    }
    if (!Array.isArray(saved)) continue
    for (const value of saved) {
      const event = projectHbsApprovalReviewEvent(value)
      if (event) addReview({ ...event, sessionId: message.sessionId })
    }
  }
  return messages.flatMap((message, index) => {
    if (message.role === 'tool') return []
    // The decoded page already owns these fields. Keep its lossless content out
    // of the temporary database-shaped rows used to join tool results.
    const decoded = transcript?.[index]
    const parsedMetadata = decoded
      ? { [HBS_HARNESS_CORE_MESSAGE_METADATA_KEY]: { schemaVersion: 1, ...decoded } }
      : reviewMetadata.has(message) ? reviewMetadata.get(message)! : parseMessageMetadata(message.metadata)
    const coreMetadata = readMessageCoreMetadata(parsedMetadata)
    const sourceEnvelope = parsedMetadata?.[HBS_HARNESS_CORE_MESSAGE_METADATA_KEY]
    if (readHarnessNestedToolSource({ metadata: coreMetadata,
      modelVisibility: sourceEnvelope && typeof sourceEnvelope === 'object' && 'modelVisibility' in sourceEnvelope && sourceEnvelope.modelVisibility === 'history_only' ? 'history_only' : undefined })) return []
    let toolCalls = message.toolCalls
    const reviews = reviewsByMessage.get(JSON.stringify([message.sessionId, message.id]))
    if (parsedMetadata?.[HBS_HARNESS_CORE_MESSAGE_METADATA_KEY] && toolCalls && reviews) {
      try {
        const calls: unknown = JSON.parse(toolCalls)
        if (Array.isArray(calls)) toolCalls = JSON.stringify(calls.map((call: unknown) => {
          if (!call || typeof call !== 'object' || !('id' in call) || typeof call.id !== 'string') return call
          const event = reviews.get(call.id)
          if (!event) return call
          const existing = projectToolCallDisplayJson('displayJson' in call ? call.displayJson : undefined)
          return { ...call, displayJson: JSON.stringify({ ...(existing ? JSON.parse(existing) : {}), approvalReview: event.review }) }
        }))
      } catch { /* The existing message boundary handles malformed legacy tool JSON. */ }
    }
    const metadata = projectMessageMetadata(
      message.metadata,
      parsedMetadata,
      readHbsHarnessCorePresentation(coreMetadata),
      message.role === 'assistant'
        ? readAssistantProviderMetadata(message, parsedMetadata, coreMetadata)
        : undefined,
      message.role === 'user' ? coreMetadata?.[CHAT_USER_TURN_QUOTES_METADATA_KEY] : undefined,
      coreMetadata?.[LIVE_VOICE_CALL_TURN_METADATA_KEY],
    )
    // Older canonical messages did not record public arrival order. Rebuild a
    // deterministic display without rewriting their stored envelope or projections.
    const envelope = parsedMetadata?.[HBS_HARNESS_CORE_MESSAGE_METADATA_KEY]
    const legacyThinkingSegments = !message.segments && message.role === 'assistant'
      && message.thinking && envelope && typeof envelope === 'object' && !Array.isArray(envelope)
      ? JSON.stringify([
        { type: 'thinking', content: message.thinking },
        ...(message.content ? [{ type: 'text', content: message.content }] : []),
        ...(() => {
          const calls = (envelope as Record<string, unknown>).toolCalls
          return Array.isArray(calls) ? calls.flatMap((call: unknown) => {
            if (!call || typeof call !== 'object' || !('id' in call) || typeof call.id !== 'string') return []
            return [{ type: 'tool', toolCallId: call.id }]
          }) : []
        })(),
      ]) : undefined
    return metadata === message.metadata && legacyThinkingSegments === undefined && toolCalls === message.toolCalls
      ? [message]
      : [{ ...message, metadata, toolCalls, ...(legacyThinkingSegments === undefined ? {} : { segments: legacyThinkingSegments }) }]
  })
}

/** Rebuilds every disposable HBS field from the exact Core envelopes. */
export function projectHarnessCoreTranscriptForRenderer(
  sessionId: string,
  canonicalRows: readonly DbMessage[],
  relatedReviews: readonly HbsApprovalReviewEvent[] = [],
): DbMessage[] {
  const transcript = canonicalRows.map((row) => {
    if (row.sessionId !== sessionId) throw new Error('harness_core_renderer_projection_session_mismatch')
    return decodeHarnessMessageFromHbsDbMessage(row)
  })
  return projectDecodedCoreTranscriptForRenderer(sessionId, transcript, canonicalRows, relatedReviews)
}

/** Join the already decoded envelopes with their verified projection positions in the same read transaction. */
export function projectDecodedCoreTranscriptForRenderer(
  sessionId: string,
  transcript: readonly HarnessMessage[],
  positions: readonly Pick<DbMessage, 'id' | 'sessionId' | 'historySequence' | 'isComplete'>[],
  relatedReviews: readonly HbsApprovalReviewEvent[] = [],
  deferLargeToolResults = false,
): DbMessage[] {
  if (transcript.length !== positions.length) throw new Error('harness_core_renderer_projection_length_mismatch')
  const rebuilt = projectDecodedHarnessTranscriptToHbsDbMessages(sessionId, transcript, deferLargeToolResults ? 'display-deferred' : 'display')
  return projectRendererRows(rebuilt.map((row, index) => {
    const position = positions[index]!
    if (position.sessionId !== sessionId || row.id !== position.id) {
      throw new Error('harness_core_renderer_projection_identity_mismatch')
    }
    return {
      ...row,
      ...(position.historySequence === undefined ? {} : { historySequence: position.historySequence }),
      isComplete: position.isComplete,
    }
  }), relatedReviews, transcript)
}

/**
 * Adds durable checkpoint summaries to the disposable Renderer read model.
 * The authoritative transcript and its history sequence remain unchanged.
 */
export interface AnchoredHarnessCoreContextCheckpoint {
  readonly checkpoint: HarnessCoreContextCompactionPresentationCheckpoint
  readonly anchorMessageId: string
}

function projectAnchoredHarnessCoreContextCheckpointsForRenderer(
  messages: readonly DbMessage[],
  anchoredCheckpoints: readonly AnchoredHarnessCoreContextCheckpoint[],
): DbMessage[] {
  if (messages.length === 0 || anchoredCheckpoints.length === 0) return [...messages]
  const visibleMessageIds = new Set(messages.map((message) => message.id))
  const foldsByAnchor = new Map<string, ReturnType<
    typeof createHarnessCoreContextCompactionFoldFromCheckpoint
  >[]>()
  for (const { checkpoint, anchorMessageId } of anchoredCheckpoints) {
    if (!anchorMessageId || !visibleMessageIds.has(anchorMessageId)) continue
    const folds = foldsByAnchor.get(anchorMessageId) ?? []
    try {
      folds.push(createHarnessCoreContextCompactionFoldFromCheckpoint(checkpoint))
    } catch {
      // Presentation-unsafe summaries must not make the durable transcript unreadable.
      continue
    }
    foldsByAnchor.set(anchorMessageId, folds)
  }
  if (foldsByAnchor.size === 0) return [...messages]

  return messages.map((message) => {
    const folds = foldsByAnchor.get(message.id)
    if (!folds?.length || message.role !== 'assistant') return message
    const currentMetadata = parseMessageMetadata(message.metadata) ?? {}
    const metadata = mergeProviderMessageMetadata(currentMetadata, {
      contextCompactionFolds: folds,
    })
    return {
      ...message,
      metadata: metadata ? JSON.stringify(metadata) : null,
    }
  })
}

export function projectHarnessCoreContextCheckpointsForRenderer(
  messages: readonly DbMessage[],
  coreMessages: readonly Pick<HarnessMessage, 'id' | 'role'>[],
  checkpoints: readonly HarnessContextCheckpoint[],
): DbMessage[] {
  return projectAnchoredHarnessCoreContextCheckpointsForRenderer(
    messages,
    checkpoints.flatMap((checkpoint) => {
      const anchorMessageId = findHarnessCoreContextCompactionAssistantAnchor(
        checkpoint,
        coreMessages,
      )
      return anchorMessageId ? [{ checkpoint, anchorMessageId }] : []
    }),
  )
}

export function projectHarnessCoreContextCheckpointPageForRenderer(
  messages: readonly DbMessage[],
  checkpoints: readonly AnchoredHarnessCoreContextCheckpoint[],
): DbMessage[] {
  return projectAnchoredHarnessCoreContextCheckpointsForRenderer(messages, checkpoints)
}

/** A boundary marker is disposable metadata; the original message bytes stay untouched. */
export function projectHarnessCoreContextResetForRenderer(messages: readonly DbMessage[], reset: ChatContextReset | null): DbMessage[] {
  if (!reset) return [...messages]
  // Only the page containing the true visible boundary carries the marker.
  return messages.map((message) => message.id === reset.anchorMessageId ? { ...message, metadata: JSON.stringify({ ...parseMessageMetadata(message.metadata), [CHAT_CONTEXT_RESET_METADATA_KEY]: reset }) } : message)
}

export function paginateRendererMessages(input: Readonly<{
  messages: readonly DbMessage[]
  historyRevision: number
  limit?: number
  beforeMessageId?: string | null
}>): DbMessagePage {
  const limit = Math.max(1, Math.min(RENDERER_MESSAGE_PAGE_SIZE, Math.trunc(
    input.limit ?? RENDERER_MESSAGE_PAGE_SIZE,
  )))
  const cursorIndex = input.beforeMessageId
    ? input.messages.findIndex((message) => message.id === input.beforeMessageId)
    : input.messages.length
  if (cursorIndex < 0) {
    return {
      messages: [],
      hasMore: false,
      historyRevision: input.historyRevision,
      firstHistorySequence: null,
      lastHistorySequence: null,
    }
  }
  const preceding = input.messages.slice(0, cursorIndex)
  const coalesceTurnsAndVoice = input.limit === undefined || Math.trunc(input.limit) >= RENDERER_MESSAGE_PAGE_SIZE
  let messages: readonly DbMessage[]
  let hasMore: boolean
  if (coalesceTurnsAndVoice) {
    const sliced = sliceTranscriptByVisualUnits(preceding, limit, 'tail', readSerializedDbMessageCoalescedVoiceCallId)
    const initialStart = preceding.length - sliced.items.length
    const extended = extendSliceToTurnBoundaries(preceding, initialStart, preceding.length, {
      getRole: (row) => row.role,
      getCallId: readSerializedDbMessageCoalescedVoiceCallId,
    })
    messages = preceding.slice(extended.startIndex, extended.endIndex)
    hasMore = extended.startIndex > 0
  } else {
    messages = preceding.slice(-limit)
    hasMore = preceding.length > limit
  }
  return {
    messages: [...messages],
    hasMore,
    historyRevision: input.historyRevision,
    firstHistorySequence: messages[0]?.historySequence ?? null,
    lastHistorySequence: messages.at(-1)?.historySequence ?? null,
  }
}
import { CHAT_CONTEXT_RESET_METADATA_KEY, type ChatContextReset } from '@shared/chat/chatContextReset'
