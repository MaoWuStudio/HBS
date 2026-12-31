// SPDX-License-Identifier: MPL-2.0
/** Bounded Renderer-only cache policy for paginated conversation windows. */

import type { MessageHistoryPageState } from '@/app/workbenchStoreTypes'
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import { RENDERER_MESSAGE_CACHE_SESSION_LIMIT, RENDERER_MESSAGE_PAGE_SIZE } from '@shared/chat/rendererMessagePage'
import { readChatMessageCoalescedVoiceCallId } from '@shared/chat/transcriptVisualUnits'

export { RENDERER_MESSAGE_CACHE_SESSION_LIMIT }

type SessionMessageCacheInput = Readonly<{
  currentSessionId: string | null
  /** Open secondary conversation columns retain their reading window too. */
  viewedSessionIds?: readonly string[]
  messagesBySession: Readonly<Record<string, ChatMessage[]>>
  messageHistoryBySession: Readonly<Record<string, MessageHistoryPageState>>
  /** Ordered least-recently-used to most-recently-used. */
  recentSessionIds: readonly string[]
  /** When supplied, entries outside the authoritative session index are removed. */
  validSessionIds?: ReadonlySet<string>
  archivedSessionIds?: ReadonlySet<string>
  sessionLimit?: number
  messageWindowSize?: number
}>

export type SessionMessageCacheResult = Readonly<{
  messagesBySession: Record<string, ChatMessage[]>
  messageHistoryBySession: Record<string, MessageHistoryPageState>
  retainedSessionIds: readonly string[]
  removedSessionIds: readonly string[]
  changed: boolean
}>

function hasDurableSequence(message: ChatMessage): boolean {
  return Number.isSafeInteger(message.historySequence) && message.historySequence! > 0
}

/**
 * Renderer-only rows are the sole copy of an optimistic or in-flight projection.
 * They are exempt from settled-cache eviction until Main publishes a sequenced row.
 */
function isRendererOnlyOrActiveMessage(message: ChatMessage): boolean {
  return !hasDurableSequence(message)
    || message.isComplete === false
    || message.meta?.queued === true
    || message.toolCalls?.some((toolCall) => (
      toolCall.status === 'pending' || toolCall.status === 'running'
    )) === true
}

function withoutReconstructableAttachmentPreviews(message: ChatMessage): ChatMessage {
  if (!message.attachments?.some((attachment) => attachment.preview !== undefined)) {
    return message
  }
  return {
    ...message,
    attachments: message.attachments.map((attachment) => {
      if (attachment.preview === undefined) return attachment
      const compacted = { ...attachment }
      delete compacted.preview
      return compacted
    }),
  }
}

function compactInactiveMessageWindow(
  messages: ChatMessage[],
  windowSize: number,
): Readonly<{
  messages: ChatMessage[]
  trimmedDurableRows: boolean
  changed: boolean
}> {
  const dormantDurableIndexes: number[] = []
  let hasReconstructablePreviews = false
  messages.forEach((message, index) => {
    if (hasDurableSequence(message) && !isRendererOnlyOrActiveMessage(message)) {
      dormantDurableIndexes.push(index)
      hasReconstructablePreviews ||= message.attachments?.some(attachment => attachment.preview !== undefined) === true
    }
  })
  let cutPos = Math.max(0, dormantDurableIndexes.length - windowSize)
  while (cutPos > 0) {
    const headMsg = messages[dormantDurableIndexes[cutPos]!]!
    const prevMsg = messages[dormantDurableIndexes[cutPos - 1]!]!
    const headCallId = readChatMessageCoalescedVoiceCallId(headMsg)
    if (headCallId !== null && readChatMessageCoalescedVoiceCallId(prevMsg) === headCallId) {
      cutPos -= 1
      continue
    }
    if (headMsg.role !== 'user') {
      cutPos -= 1
      continue
    }
    break
  }
  const trimmedDurableRows = cutPos > 0
  if (!trimmedDurableRows && !hasReconstructablePreviews) {
    return { messages, trimmedDurableRows: false, changed: false }
  }
  const retainedDormantDurableIndexes = new Set(
    dormantDurableIndexes.slice(cutPos),
  )
  let changed = trimmedDurableRows
  const compacted = messages.flatMap((message, index) => {
    if (
      hasDurableSequence(message)
      && !isRendererOnlyOrActiveMessage(message)
      && !retainedDormantDurableIndexes.has(index)
    ) {
      return []
    }
    if (isRendererOnlyOrActiveMessage(message)) {
      return [message]
    }
    const nextMessage = withoutReconstructableAttachmentPreviews(message)
    if (nextMessage !== message) changed = true
    return [nextMessage]
  })
  return {
    messages: changed ? compacted : messages,
    trimmedDurableRows,
    changed,
  }
}

function compactInactiveHistory(
  history: MessageHistoryPageState,
  messages: readonly ChatMessage[],
  trimmedDurableRows: boolean,
): MessageHistoryPageState {
  const sequencedMessages = messages.filter(hasDurableSequence)
  const firstSequence = sequencedMessages[0]?.historySequence ?? null
  const lastSequence = sequencedMessages.at(-1)?.historySequence ?? null
  const oldestMessageId = sequencedMessages[0]?.id ?? messages[0]?.id ?? null
  const nextHistory: MessageHistoryPageState = {
    ...history,
    hasMore: history.hasMore || trimmedDurableRows,
    loading: false,
    oldestMessageId,
    firstHistorySequence: firstSequence,
    lastHistorySequence: lastSequence,
  }
  return history.hasMore === nextHistory.hasMore
    && history.loading === nextHistory.loading
    && history.oldestMessageId === nextHistory.oldestMessageId
    && history.firstHistorySequence === nextHistory.firstHistorySequence
    && history.lastHistorySequence === nextHistory.lastHistorySequence
    ? history
    : nextHistory
}

/**
 * Keeps a small LRU of settled transcript windows. The current session and any
 * session containing Renderer-only live rows are retained for correctness; once
 * Main publishes durable sequences, those sessions re-enter the normal bound.
 */
export function pruneSessionMessageCache(
  input: SessionMessageCacheInput,
): SessionMessageCacheResult {
  const sessionLimit = Math.max(1, Math.floor(
    input.sessionLimit ?? RENDERER_MESSAGE_CACHE_SESSION_LIMIT,
  ))
  const messageWindowSize = Math.max(1, Math.floor(
    input.messageWindowSize ?? RENDERER_MESSAGE_PAGE_SIZE,
  ))
  const cacheIds = [...new Set([
    ...Object.keys(input.messagesBySession),
    ...Object.keys(input.messageHistoryBySession),
  ])]
  const cacheIdSet = new Set(cacheIds)
  const viewedIds = new Set(input.viewedSessionIds ?? [])
  if (input.currentSessionId) viewedIds.add(input.currentSessionId)
  const hardRemoved = new Set(cacheIds.filter((sessionId) => (
    (input.validSessionIds !== undefined && !input.validSessionIds.has(sessionId))
    || (
      input.archivedSessionIds?.has(sessionId) === true
      && !viewedIds.has(sessionId)
    )
  )))
  const protectedIds = new Set<string>()
  for (const sessionId of viewedIds) if (cacheIdSet.has(sessionId) && !hardRemoved.has(sessionId)) protectedIds.add(sessionId)
  for (const sessionId of cacheIds) {
    // The active conversation is already retained above and is never compacted.
    // Avoid scanning its entire transcript on every streamed content patch.
    if (viewedIds.has(sessionId)) continue
    if (
      !hardRemoved.has(sessionId)
      && input.messagesBySession[sessionId]?.some(isRendererOnlyOrActiveMessage)
    ) {
      protectedIds.add(sessionId)
    }
  }

  const recencyRank = new Map(
    input.recentSessionIds.map((sessionId, index) => [sessionId, index]),
  )
  const fallbackRank = new Map(cacheIds.map((sessionId, index) => [sessionId, index]))
  const settledCandidates = cacheIds
    .filter((sessionId) => !hardRemoved.has(sessionId) && !protectedIds.has(sessionId))
    .sort((left, right) => (
      (recencyRank.get(right) ?? fallbackRank.get(right) ?? 0)
      - (recencyRank.get(left) ?? fallbackRank.get(left) ?? 0)
    ))
  const retainedIds = new Set(protectedIds)
  const availableSettledSlots = Math.max(0, sessionLimit - protectedIds.size)
  settledCandidates.slice(0, availableSettledSlots).forEach((sessionId) => {
    retainedIds.add(sessionId)
  })

  const nextMessagesBySession: Record<string, ChatMessage[]> = {}
  const nextHistoryBySession: Record<string, MessageHistoryPageState> = {}
  let changed = retainedIds.size !== cacheIds.length
  for (const sessionId of cacheIds) {
    if (!retainedIds.has(sessionId)) continue
    const messages = input.messagesBySession[sessionId]
    const history = input.messageHistoryBySession[sessionId]
    if (!messages) {
      if (history) {
        const nextHistory = viewedIds.has(sessionId) || !history.loading
          ? history
          : { ...history, loading: false }
        nextHistoryBySession[sessionId] = nextHistory
        changed ||= nextHistory !== history
      }
      continue
    }
    if (viewedIds.has(sessionId)) {
      nextMessagesBySession[sessionId] = messages
      if (history) nextHistoryBySession[sessionId] = history
      continue
    }
    const compacted = compactInactiveMessageWindow(messages, messageWindowSize)
    nextMessagesBySession[sessionId] = compacted.messages
    changed ||= compacted.changed
    if (history) {
      const nextHistory = compactInactiveHistory(
        history,
        compacted.messages,
        compacted.trimmedDurableRows,
      )
      nextHistoryBySession[sessionId] = nextHistory
      changed ||= nextHistory !== history
    }
  }

  return {
    messagesBySession: changed
      ? nextMessagesBySession
      : input.messagesBySession as Record<string, ChatMessage[]>,
    messageHistoryBySession: changed
      ? nextHistoryBySession
      : input.messageHistoryBySession as Record<string, MessageHistoryPageState>,
    retainedSessionIds: cacheIds.filter((sessionId) => retainedIds.has(sessionId)),
    removedSessionIds: cacheIds.filter((sessionId) => !retainedIds.has(sessionId)),
    changed,
  }
}
