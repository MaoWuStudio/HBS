// SPDX-License-Identifier: MPL-2.0
import type { PendingAttachment } from '@/app/workbenchStoreTypes'

export const PASTED_TEXT_MIME_MARKER = ';hbs-origin=paste'
export const PASTED_TEXT_MIN_LINES = 15
export const PASTED_TEXT_MIN_CHARS = 1200

export function isPastedTextAttachment(
  attachment: { readonly type?: string; readonly mimeType?: string } | null | undefined,
): boolean {
  return Boolean(
    attachment
    && attachment.type === 'file'
    && typeof attachment.mimeType === 'string'
    && attachment.mimeType.toLowerCase().includes(PASTED_TEXT_MIME_MARKER),
  )
}

export function isCursorInsideCodeFenceOrSlash(textBeforeCursor: string, fullValue: string): boolean {
  if (fullValue.trimStart().startsWith('/')) return true
  const fences = textBeforeCursor.match(/```/gu)
  return Boolean(fences && fences.length % 2 === 1)
}

export function shouldInterceptLongTextPaste(input: {
  readonly text: string
  readonly currentValue: string
  readonly selectionStart: number
  readonly big: boolean
  readonly enabled: boolean
}): boolean {
  if (!input.enabled || input.big || !input.text) return false
  const normalized = input.text.replace(/\r\n?/gu, '\n')
  if (!normalized.trim()) return false
  const safeCursor = Math.max(0, Math.min(input.selectionStart, input.currentValue.length))
  if (isCursorInsideCodeFenceOrSlash(input.currentValue.slice(0, safeCursor), input.currentValue)) {
    return false
  }
  const lineCount = normalized.split('\n').length
  return lineCount >= PASTED_TEXT_MIN_LINES || normalized.length >= PASTED_TEXT_MIN_CHARS
}

export function encodeUtf8Base64(text: string): { base64: string; byteLength: number } {
  const bytes = new TextEncoder().encode(text)
  return { base64: bytes.toBase64(), byteLength: bytes.byteLength }
}

export function decodePastedTextAttachment(
  attachment: { readonly content?: string } | null | undefined,
): string | null {
  if (!attachment || typeof attachment.content !== 'string') return null
  try {
    const bytes = Uint8Array.fromBase64(attachment.content)
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
  } catch {
    return null
  }
}

export interface PastedTextSummary {
  readonly title: string
  readonly fullFirstLine: string
  readonly fileName: string
  readonly lineCount: number
  readonly isMarkdown: boolean
}

export function summarizePastedText(rawText: string): PastedTextSummary {
  const normalized = rawText.replace(/\r\n?/gu, '\n')
  const lines = normalized.split('\n')
  const firstNonEmpty = (lines.find((line) => line.trim().length > 0) ?? '').trim()
  const compactLine = firstNonEmpty.replace(/\s+/gu, ' ')
  const title = compactLine
    ? (compactLine.length > 36 ? `${compactLine.slice(0, 35)}…` : compactLine)
    : 'Pasted text'
  const isMarkdown = /(?:^#{1,6}\s|```|^\s*[-*+]\s+\S|^\s*\d+\.\s+\S|\[[^\]]+\]\([^)]+\))/mu.test(normalized)
  const ext = isMarkdown ? 'md' : 'txt'
  const cleanedStem = compactLine
    .replace(/^[#>*\-\s`]+/u, '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 32)
    .replace(/[. ]+$/u, '')
  const fileName = `${cleanedStem || 'pasted-text'}.${ext}`
  return {
    title,
    fullFirstLine: compactLine || fileName,
    fileName,
    lineCount: lines.length,
    isMarkdown,
  }
}

export function buildPastedTextAttachment(rawText: string, id: string): PendingAttachment {
  const normalized = rawText.replace(/\r\n?/gu, '\n')
  const summary = summarizePastedText(normalized)
  const { base64, byteLength } = encodeUtf8Base64(normalized)
  const baseMime = summary.isMarkdown ? 'text/markdown' : 'text/plain'
  return {
    id,
    type: 'file',
    name: summary.fileName,
    mimeType: `${baseMime}${PASTED_TEXT_MIME_MARKER}`,
    content: base64,
    size: byteLength,
  }
}

export function spliceExpandedTextIntoDraft(
  currentValue: string,
  insertedText: string,
  selection?: { readonly start: number; readonly end: number } | null,
): { nextValue: string; nextCursor: number } {
  if (
    selection
    && Number.isInteger(selection.start)
    && Number.isInteger(selection.end)
    && selection.start >= 0
    && selection.end >= selection.start
    && selection.end <= currentValue.length
  ) {
    const prefix = currentValue.slice(0, selection.start)
    const suffix = currentValue.slice(selection.end)
    const nextValue = `${prefix}${insertedText}${suffix}`
    return { nextValue, nextCursor: prefix.length + insertedText.length }
  }
  if (!currentValue) {
    return { nextValue: insertedText, nextCursor: insertedText.length }
  }
  const separator = currentValue.endsWith('\n\n')
    ? ''
    : currentValue.endsWith('\n')
      ? '\n'
      : '\n\n'
  const nextValue = `${currentValue}${separator}${insertedText}`
  return { nextValue, nextCursor: nextValue.length }
}
