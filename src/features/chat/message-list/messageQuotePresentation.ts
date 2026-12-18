// SPDX-License-Identifier: MPL-2.0
import type { ChatUserTurnDraftQuote } from '@shared/chat/chatUserTurnDraft'
export { readMessageQuotes, chatQuoteSourceLabel } from '@shared/conversations/userTurnQuotePresentation'

export function formatChatQuoteClipboard(quote: ChatUserTurnDraftQuote): string {
  return quote.annotation ? `${quote.text}\n\n批注：\n${quote.annotation.note}` : quote.text
}
