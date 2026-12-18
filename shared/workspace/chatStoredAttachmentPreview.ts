// SPDX-License-Identifier: MPL-2.0
import { readChatStoredFile, type ChatStoredFile } from '../chat/chatStoredFile'
import { CHAT_USER_TURN_FILE_MAX_BYTES } from '../chat/chatUserTurnAttachmentLimits'

export const CHAT_STORED_ATTACHMENT_PREVIEW_CHANNEL = 'chat:stored-attachment:preview'
export const CHAT_STORED_ATTACHMENT_SAVE_CHANNEL = 'chat:stored-attachment:save'
export const CHAT_COMPOSER_ATTACHMENT_EXPORT_CHANNEL = 'chat:composer-attachment:export'
export const CHAT_COMPOSER_ATTACHMENT_CLIPBOARD_CHANNEL = 'chat:composer-attachment:clipboard'

export interface ChatZipArchiveEntryPreview {
  readonly path: string
  readonly byteLength: number
  readonly directory: boolean
}

export type ChatStoredAttachmentPreview =
  | { kind: 'pdf'; url: string }
  | { kind: 'video'; url: string; mimeType: string; revision?: string }
  | { kind: 'audio'; url: string; mimeType: string; revision?: string }
  | { kind: 'image'; url: string; mimeType: string }
  | { kind: 'archive'; entries: readonly ChatZipArchiveEntryPreview[]; totalEntries: number; truncated: boolean }
  | { kind: 'text'; text: string; truncated: boolean }
  | { kind: 'file' }

export type ChatComposerAttachmentExportItem =
  | { readonly kind: 'stored'; readonly name: string; readonly storedFile: ChatStoredFile }
  | { readonly kind: 'base64'; readonly name: string; readonly base64Content: string }
  | { readonly kind: 'text'; readonly name: string; readonly textContent: string }

export interface ChatComposerAttachmentExportResult {
  readonly savedCount: number
  readonly targetPath: string
}

export interface ChatComposerClipboardPayload {
  readonly text?: string
  readonly html?: string
  readonly imageBase64?: string
  readonly imageStoredFile?: ChatStoredFile
}

const isRecord = (value: unknown): value is Record<string, unknown> => (
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)
)

const MAX_BASE64_CHARS = Math.ceil(CHAT_USER_TURN_FILE_MAX_BYTES / 3) * 4

export function readChatComposerAttachmentExportItems(raw: unknown): readonly ChatComposerAttachmentExportItem[] {
  if (!isRecord(raw) || !Array.isArray(raw.items) || raw.items.length === 0 || raw.items.length > 64) {
    throw new TypeError('chat_attachment_export_invalid')
  }
  return raw.items.map((entry): ChatComposerAttachmentExportItem => {
    if (!isRecord(entry) || typeof entry.name !== 'string' || !entry.name.trim() || entry.name.length > 512) {
      throw new TypeError('chat_attachment_export_invalid')
    }
    const name = entry.name.trim()
    if (entry.kind === 'stored') {
      const storedFile = readChatStoredFile(entry.storedFile)
      if (!storedFile) throw new TypeError('chat_attachment_export_invalid')
      return { kind: 'stored', name, storedFile }
    }
    if (entry.kind === 'base64') {
      if (
        typeof entry.base64Content !== 'string'
        || entry.base64Content.length > MAX_BASE64_CHARS
        || entry.base64Content.length % 4 !== 0
        || (entry.base64Content.length > 0 && !/^[A-Za-z0-9+/]*={0,2}$/u.test(entry.base64Content))
      ) {
        throw new TypeError('chat_attachment_export_invalid')
      }
      return { kind: 'base64', name, base64Content: entry.base64Content }
    }
    if (entry.kind === 'text') {
      if (typeof entry.textContent !== 'string' || entry.textContent.length > CHAT_USER_TURN_FILE_MAX_BYTES) {
        throw new TypeError('chat_attachment_export_invalid')
      }
      return { kind: 'text', name, textContent: entry.textContent }
    }
    throw new TypeError('chat_attachment_export_invalid')
  })
}

export function readChatComposerClipboardPayload(raw: unknown): ChatComposerClipboardPayload {
  if (!isRecord(raw)) throw new TypeError('chat_attachment_clipboard_invalid')
  const text = raw.text === undefined ? undefined : typeof raw.text === 'string' && raw.text.length <= CHAT_USER_TURN_FILE_MAX_BYTES ? raw.text : null
  const html = raw.html === undefined ? undefined : typeof raw.html === 'string' && raw.html.length <= MAX_BASE64_CHARS * 2 ? raw.html : null
  const imageBase64 = raw.imageBase64 === undefined
    ? undefined
    : (
        typeof raw.imageBase64 === 'string'
        && raw.imageBase64.length > 0
        && raw.imageBase64.length <= MAX_BASE64_CHARS
        && raw.imageBase64.length % 4 === 0
        && /^[A-Za-z0-9+/]*={0,2}$/u.test(raw.imageBase64)
      )
      ? raw.imageBase64
      : null
  const imageStoredFile = raw.imageStoredFile === undefined ? undefined : readChatStoredFile(raw.imageStoredFile)
  if (text === null || html === null || imageBase64 === null || imageStoredFile === null) {
    throw new TypeError('chat_attachment_clipboard_invalid')
  }
  if (text === undefined && html === undefined && imageBase64 === undefined && imageStoredFile === undefined) {
    throw new TypeError('chat_attachment_clipboard_invalid')
  }
  return {
    ...(text !== undefined ? { text } : {}),
    ...(html !== undefined ? { html } : {}),
    ...(imageBase64 !== undefined ? { imageBase64 } : {}),
    ...(imageStoredFile !== undefined ? { imageStoredFile } : {}),
  }
}
