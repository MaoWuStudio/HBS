// SPDX-License-Identifier: MPL-2.0
import { useCallback, useSyncExternalStore } from 'react'
import {
  CHAT_USER_TURN_QUOTES_METADATA_KEY,
  type ChatUserTurnDraft,
  type ChatUserTurnDraftQuote,
} from '@shared/chat/chatUserTurnDraft'
import { isVoiceDelegatedQueuedMessage, type ChatQueuedMessage, type ChatTurnControlSnapshot } from '@shared/chat/chatTurnControl'
import type { ChatAttachment, ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import type { PendingAttachment } from '@/app/workbenchStoreTypes'
import type { ComposerQuote } from '../history/useChatHistoryRewindDraft'

export type PendingUserTurnScope = 'main' | 'side'

export interface PendingUserTurnEntry {
  readonly scope: PendingUserTurnScope
  readonly sessionId: string | null
  readonly originSessionId?: string | null
  readonly message: ChatMessage
  readonly createdAt: number
  readonly replacesMessageId?: string
}

const entries = new Map<PendingUserTurnScope, Map<string, PendingUserTurnEntry>>()
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function setPendingUserTurn(scope: PendingUserTurnScope, entry: PendingUserTurnEntry): void {
  const byId = entries.get(scope) ?? new Map<string, PendingUserTurnEntry>()
  byId.set(entry.message.id, {
    ...entry,
    originSessionId: entry.originSessionId === undefined ? entry.sessionId : entry.originSessionId,
  })
  entries.set(scope, byId)
  emit()
}

export function adoptPendingUserTurnSession(
  scope: PendingUserTurnScope,
  messageId: string,
  sessionId: string,
): void {
  const byId = entries.get(scope)
  const current = byId?.get(messageId)
  if (!byId || !current || current.sessionId === sessionId) return
  byId.set(messageId, { ...current, sessionId })
  emit()
}

export function settlePendingUserTurnOrigin(
  scope: PendingUserTurnScope,
  sessionId: string,
): void {
  const byId = entries.get(scope)
  if (!byId) return
  let changed = false
  for (const [id, entry] of byId) {
    if (entry.sessionId === sessionId && entry.originSessionId !== sessionId) {
      byId.set(id, { ...entry, originSessionId: sessionId })
      changed = true
    }
  }
  if (changed) emit()
}

export function clearPendingUserTurn(scope: PendingUserTurnScope, messageId?: string): void {
  const byId = entries.get(scope)
  if (!byId) return
  if (messageId !== undefined && !byId.delete(messageId)) return
  if (messageId === undefined || !byId.size) entries.delete(scope)
  emit()
}

export function resetAllPendingUserTurns(): void {
  if (entries.size === 0) return
  entries.clear()
  emit()
}

export function readPendingUserTurn(
  scope: PendingUserTurnScope,
  sessionId: string | null,
): PendingUserTurnEntry | null {
  const byId = entries.get(scope)
  if (!byId) return null
  for (const entry of byId.values()) {
    if (entry.sessionId === sessionId || sessionId === null && entry.originSessionId === null) return entry
  }
  return null
}

export function usePendingUserTurn(
  scope: PendingUserTurnScope,
  sessionId: string | null,
): PendingUserTurnEntry | null {
  const getSnapshot = useCallback(() => readPendingUserTurn(scope, sessionId), [scope, sessionId])
  return useSyncExternalStore(subscribe, getSnapshot, () => null)
}

function projectComposerQuotesToDraftQuotes(quotes: readonly ComposerQuote[]): ChatUserTurnDraftQuote[] {
  return quotes.map((quote) => ({
    sourceRole: quote.sourceRole,
    ...(quote.sourceMessageId ? { sourceMessageId: quote.sourceMessageId } : {}),
    ...(quote.media ? { media: quote.media } : {}),
    ...(quote.sourceLabel ? { sourceLabel: quote.sourceLabel } : {}),
    ...(quote.source ? { source: quote.source } : {}),
    ...(quote.annotation ? { annotation: quote.annotation } : {}),
    scope: quote.isSelection ? 'selection' : 'message',
    text: quote.text,
  }))
}

function projectPendingAttachmentsToChatAttachments(
  attachments: readonly PendingAttachment[],
): ChatAttachment[] {
  return attachments.map((attachment) => ({
    type: attachment.type,
    name: attachment.name,
    ...(attachment.content !== undefined ? { content: attachment.content } : {}),
    ...(attachment.storedFile ? { storedFile: attachment.storedFile } : {}),
    ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}),
    ...(attachment.source ? { source: attachment.source } : {}),
    ...(attachment.annotationIds?.length ? { annotationIds: [...attachment.annotationIds] } : {}),
    ...(attachment.preview
      ? { preview: attachment.preview }
      : attachment.type === 'image' && attachment.content
        ? { preview: `data:${attachment.mimeType || 'image/png'};base64,${attachment.content}` }
        : {}),
  }))
}

export function buildOptimisticUserTurnMessage(input: {
  readonly messageId: string
  readonly displayContent: string
  readonly timestamp: number
  readonly quotes: readonly ComposerQuote[]
  readonly attachments: readonly PendingAttachment[]
}): ChatMessage {
  const draftQuotes = input.quotes.length > 0 ? projectComposerQuotesToDraftQuotes(input.quotes) : undefined
  const chatAttachments = input.attachments.length > 0
    ? projectPendingAttachmentsToChatAttachments(input.attachments)
    : undefined
  return {
    id: input.messageId,
    role: 'user',
    content: input.displayContent,
    timestamp: input.timestamp,
    isComplete: true,
    ...(chatAttachments ? { attachments: chatAttachments } : {}),
    ...(draftQuotes
      ? {
          meta: {
            [CHAT_USER_TURN_QUOTES_METADATA_KEY]: {
              schemaVersion: 1,
              quotes: draftQuotes,
            },
          },
        }
      : {}),
  }
}

export function collectInStreamProjectedQueueItems(
  snapshot: ChatTurnControlSnapshot | null | undefined,
): ChatQueuedMessage[] {
  if (!snapshot) return []
  let afterCompact = false
  return snapshot.queue.filter((item) => {
    if (isVoiceDelegatedQueuedMessage(item)) {
      return false
    }
    if (item.send.commandAction === 'compact') {
      if (item.status !== 'editing') {
        afterCompact = true
      }
      return false
    }
    if (item.delivery === 'immediate' || item.status === 'receiving') {
      return true
    }
    return Boolean(
      snapshot.active
      && item.mode === 'steer'
      && item.status === 'queued'
      && (item.force || (!afterCompact && !snapshot.pausedReason)),
    )
  })
}

export function buildQueuedImmediateUserTurnMessage(
  item: Pick<ChatQueuedMessage, 'createdAt'> & { readonly userTurn: ChatUserTurnDraft },
): ChatMessage {
  const { userTurn } = item
  const attachments: ChatAttachment[] | undefined = userTurn.attachments?.length
    ? userTurn.attachments.map((attachment) => ({
        type: attachment.type,
        name: attachment.name,
        content: attachment.content,
        ...(attachment.storedFile ? { storedFile: attachment.storedFile } : {}),
        ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}),
        ...(attachment.source ? { source: attachment.source } : {}),
        ...(attachment.annotationIds?.length ? { annotationIds: [...attachment.annotationIds] } : {}),
        ...(attachment.type === 'image' && attachment.content
          ? { preview: `data:${attachment.mimeType || 'image/png'};base64,${attachment.content}` }
          : {}),
      }))
    : undefined
  return {
    id: userTurn.messageId,
    role: 'user',
    content: userTurn.displayContent,
    timestamp: item.createdAt,
    isComplete: true,
    ...(attachments ? { attachments } : {}),
    ...(userTurn.quotes?.length
      ? {
          meta: {
            [CHAT_USER_TURN_QUOTES_METADATA_KEY]: {
              schemaVersion: 1,
              quotes: userTurn.quotes,
            },
          },
        }
      : {}),
  }
}
