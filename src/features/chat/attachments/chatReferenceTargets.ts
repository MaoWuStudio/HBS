// SPDX-License-Identifier: MPL-2.0
import type { ChatAttachment } from '@shared/chat/workbenchMessageProtocol'
import type { ChatUserTurnDraftQuote } from '@shared/chat/chatUserTurnDraft'
import type { ChatFileReference } from '../activity/chatRichContent'

export type ChatReferenceTarget =
  | { kind: 'file'; reference: ChatFileReference }
  | { kind: 'web'; url: string; title: string }
  | { kind: 'attachment'; attachment: ChatAttachment; readOnly?: boolean }
  | { kind: 'quote'; quote: ChatUserTurnDraftQuote; attachments?: readonly ChatAttachment[]; readOnly?: boolean }

const targets = new WeakMap<Element, ChatReferenceTarget>()

export function bindChatReferenceTarget(element: Element | null, target: ChatReferenceTarget) {
  if (element) targets.set(element, target)
}

export function findChatReferenceTarget(element: Element) {
  const anchor = element.closest<HTMLElement>('[data-hbs-file], [data-hbs-cap]')
  const target = anchor ? targets.get(anchor) : undefined
  return anchor && target ? { anchor, target } : null
}
