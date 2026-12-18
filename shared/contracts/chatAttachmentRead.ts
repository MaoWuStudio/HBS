// SPDX-License-Identifier: MPL-2.0
/** Retained originals are read through file_read, scoped to the current session. */
export const CHAT_ATTACHMENT_ADDRESS_ROOT = 'hongbaoshu://attachment' as const

export function createChatAttachmentReadAddress(attachmentId?: string): string {
  return attachmentId === undefined ? CHAT_ATTACHMENT_ADDRESS_ROOT
    : `${CHAT_ATTACHMENT_ADDRESS_ROOT}/${encodeURIComponent(attachmentId)}`
}

export function isChatAttachmentReadAddress(value: unknown): value is string {
  return typeof value === 'string' && /^hongbaoshu:\/\/attachment(?:\/|$)/iu.test(value)
}

export function parseChatAttachmentReadAddress(value: string): { attachmentId?: string } {
  const match = /^hongbaoshu:\/\/attachment(?:\/([^/?#]+))?\/?$/iu.exec(value)
  if (!match) throw new TypeError('Invalid session attachment address.')
  if (match[1] === undefined) return {}
  return { attachmentId: decodeURIComponent(match[1]) }
}

export function createChatAttachmentReadProperties(): Record<string, unknown> {
  return {
    format: { type: 'string', enum: ['metadata', 'text', 'bytes', 'pdf_text', 'zip_entries', 'zip_entry_text', 'zip_entry_bytes'], description: 'For session attachment addresses only. Defaults to metadata. Text, original bytes and extracted text are paged without changing the retained original. PDF text is not a visual page read; inspect its text-layer diagnostics and use the PDF skill for rendering/OCR.' },
    cursor: { type: 'string', description: 'For session attachments only: nextCursor returned for the same address, format and ZIP entry. Omit for the first page; use nextRead to continue. File line offset and limit do not apply to attachments.' },
    start: { type: 'integer', minimum: 0, description: 'For an attachment read without cursor: optional zero-based Unicode code point for text/pdf_text/zip_entry_text, byte for bytes/zip_entry_bytes, or item for attachment/ZIP listings. Defaults to zero. Use either start or cursor, never both.' },
    length: { type: 'integer', minimum: 1, description: 'Attachment page length: Unicode code points for text/pdf_text/zip_entry_text, bytes for bytes/zip_entry_bytes, or items for attachment/ZIP listings. Defaults to 25 attachments, 8000 characters, 6000 bytes, or 100 ZIP entries. Larger explicit requests remain available.' },
    entry: { type: 'string', description: 'For zip_entry_text or zip_entry_bytes: exact ZIP entry name returned by zip_entries. Entries are never extracted to the workspace.' },
  }
}
