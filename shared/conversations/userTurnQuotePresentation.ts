// SPDX-License-Identifier: MPL-2.0
import { CHAT_USER_TURN_QUOTES_METADATA_KEY, type ChatUserTurnDraftQuote } from '../chat/chatUserTurnDraft'
import { isChatWebReferenceSource, readChatReferenceSource } from '../chat/chatReferenceSource'
import { readStoredMediaLocation } from '../chat/chatAttachmentSource'

/** Read only the Main-owned visible reference envelope, leaving other metadata private. */
export function readMessageQuotes(metadata: Record<string, unknown> | undefined): ChatUserTurnDraftQuote[] {
  const envelope = metadata?.[CHAT_USER_TURN_QUOTES_METADATA_KEY]
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return []
  const value = envelope as Record<string, unknown>
  if (value.schemaVersion !== 1 || !Array.isArray(value.quotes)) return []
  return value.quotes.flatMap((item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return []
    const quote = item as Record<string, unknown>
    if (typeof quote.text !== 'string' || (quote.scope !== 'selection' && quote.scope !== 'message')
      || (quote.sourceRole !== 'user' && quote.sourceRole !== 'assistant' && quote.sourceRole !== 'system')) return []
    const source = readChatReferenceSource(quote.source)
    const media = !source && quote.sourceRole === 'user' && quote.scope === 'selection' && typeof quote.sourceMessageId === 'string'
      ? readStoredMediaLocation(quote.media) : null
    const annotation = quote.annotation && typeof quote.annotation === 'object' && !Array.isArray(quote.annotation)
      ? quote.annotation as Record<string, unknown> : null
    return [{ text: quote.text, scope: quote.scope, sourceRole: quote.sourceRole,
      ...(annotation && typeof annotation.note === 'string' ? { annotation: { note: annotation.note, ...(typeof annotation.id === 'string' ? { id: annotation.id } : {}) } } : {}),
      ...(source ? { source } : {}),
      ...(media ? { media } : {}),
      ...(typeof quote.sourceLabel === 'string' ? { sourceLabel: quote.sourceLabel } : {}),
      ...(typeof quote.sourceMessageId === 'string' ? { sourceMessageId: quote.sourceMessageId } : {}),
    }]
  })
}

export function chatQuoteSourceLabel(quote: Pick<ChatUserTurnDraftQuote, 'source' | 'sourceLabel'>): string | undefined {
  if (quote.sourceLabel) return quote.sourceLabel
  return quote.source ? isChatWebReferenceSource(quote.source) ? quote.source.title || quote.source.url : quote.source.relativePath : undefined
}
