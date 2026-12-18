// SPDX-License-Identifier: MPL-2.0
export const CHAT_USER_TURN_DRAFT_VERSION = 1 as const
/** Main-owned persisted reference envelope; Renderer cannot supply message metadata. */
export const CHAT_USER_TURN_QUOTES_METADATA_KEY = 'hbsUserTurnQuotesV1'

export type ChatUserTurnDraftAttachmentType = 'image' | 'file'
export type ChatUserTurnDraftQuoteSourceRole = 'user' | 'assistant' | 'system'
export type ChatUserTurnDraftQuoteScope = 'message' | 'selection'

export interface ChatUserTurnDraftAnnotation {
  readonly id?: string
  /** User-authored comment; the quoted source remains in quote.text. */
  readonly note: string
}

/**
 * Renderer-authored attachment data for one new user turn.
 *
 * Presentation-only values such as previews, and authority-bearing values such
 * as roles, timestamps, completion state, or metadata, are deliberately absent.
 */
export interface ChatUserTurnDraftAttachment {
  readonly type: ChatUserTurnDraftAttachmentType
  readonly name: string
  readonly mimeType?: string
  readonly content: string
  /** For Host-retained ordinary files, content is empty and this identifies the original. */
  readonly storedFile?: ChatStoredFile
  readonly source?: ChatAttachmentSource
  /** Links this one original to user annotations in the same submitted turn. */
  readonly annotationIds?: readonly string[]
}

export function readChatAttachmentAnnotationIds(value: unknown): readonly string[] | null {
  if (!Array.isArray(value)) return null
  if (Reflect.ownKeys(value).length !== value.length + 1) return null
  const descriptors = Object.getOwnPropertyDescriptors(value)
  const ids: string[] = []
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = descriptors[String(index)]
    if (!descriptor || !('value' in descriptor) || typeof descriptor.value !== 'string' || !descriptor.value.trim()) return null
    ids.push(descriptor.value)
  }
  return Object.freeze([...new Set(ids)])
}

/**
 * Renderer-authored reference data for one quoted message or selection.
 *
 * This remains structured data across IPC. Main validates it and owns the
 * provider-visible projection so quoted text cannot forge prompt framing.
 */
export interface ChatUserTurnDraftQuote {
  readonly sourceRole: ChatUserTurnDraftQuoteSourceRole
  readonly sourceMessageId?: string
  /** Versioned location of a sent attachment inside sourceMessageId. No workspace authority. */
  readonly media?: import('./chatAttachmentSource').ChatMediaLocation
  readonly sourceLabel?: string
  readonly source?: ChatReferenceSource
  readonly annotation?: ChatUserTurnDraftAnnotation
  readonly scope: ChatUserTurnDraftQuoteScope
  readonly text: string
}

/** Minimal, versioned Renderer contract for admitting a new durable user turn. */
export interface ChatUserTurnDraft {
  readonly version: typeof CHAT_USER_TURN_DRAFT_VERSION
  readonly messageId: string
  readonly displayContent: string
  readonly quotes?: readonly ChatUserTurnDraftQuote[]
  readonly attachments?: readonly ChatUserTurnDraftAttachment[]
}
import type { ChatAttachmentSource } from './chatAttachmentSource'
import type { ChatReferenceSource } from './chatReferenceSource'
import type { ChatStoredFile } from './chatStoredFile'
