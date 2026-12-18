// SPDX-License-Identifier: MPL-2.0
import { readChatStoredFile, type ChatStoredFile } from '../chat/chatStoredFile'

export interface OfficeCellRange {
  startRow: number
  startColumn: number
  endRow: number
  endColumn: number
}

export interface WorkspaceOfficePreviewOptions {
  requestId: string
  workbookId?: string
  mode?: 'preview' | 'text' | 'docx'
  sheetIndex?: number
  rowOffset?: number
  rowLimit?: number
  columnOffset?: number
  columnLimit?: number
  range?: OfficeCellRange
  expectedRevision?: string
}

export interface OfficeSheetInfo {
  index: number
  name: string
  rowCount: number
  columnCount: number
}

export interface OfficeSheetCell {
  row: number
  column: number
  address: string
  text: string
  numeric: boolean
  formula?: string
}

export type OfficeDocumentTag = 'p' | 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6' | 'ul' | 'ol' | 'li' | 'strong' | 'em' | 'u' | 's' | 'table' | 'thead' | 'tbody' | 'tfoot' | 'tr' | 'td' | 'th' | 'br' | 'hr' | 'blockquote' | 'span' | 'sub' | 'sup' | 'img' | 'a'

export type OfficeDocumentNode = { type: 'text'; text: string } | {
  type: 'element'
  tag: OfficeDocumentTag
  children: OfficeDocumentNode[]
  href?: string
  src?: string
  alt?: string
  columnSpan?: number
  rowSpan?: number
}

export type WorkspaceOfficePreviewData =
  | { kind: 'docx'; content: string }
  | {
      kind: 'sheet'
      sheets: OfficeSheetInfo[]
      sheetIndex: number
      rowOffset: number
      columnOffset: number
      rowCount: number
      columnCount: number
      cells: OfficeSheetCell[]
    }
  | { kind: 'document'; nodes: OfficeDocumentNode[]; text: string; warnings: string[] }
  | { kind: 'slides'; slides: { index: number; title: string; paragraphs: string[] }[]; aspectRatio: number }
  | { kind: 'text'; text: string; selectionLabel?: string }

export type WorkspaceOfficePreview = WorkspaceOfficePreviewData & { revision: string }

export type ChatAttachmentPreviewSource =
  | {
      readonly sessionId: string
      readonly messageId: string
      readonly attachmentIndex: number
    }
  | {
      readonly draftStoredFile: ChatStoredFile
      readonly name: string
      readonly mimeType?: string
    }
  | {
      readonly draftInlineContent: string
      readonly name: string
      readonly mimeType?: string
    }

const DRAFT_INLINE_BASE64_MAX_CHARS = 70 * 1024 * 1024
const DRAFT_INLINE_BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/u

export function readChatAttachmentPreviewSource(value: unknown): ChatAttachmentPreviewSource {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('请选择当前会话中的附件。')
  const source = value as Record<string, unknown>
  if ('draftStoredFile' in source) {
    const draftStoredFile = readChatStoredFile(source.draftStoredFile)
    if (
      Object.keys(source).some(key => !['draftStoredFile', 'name', 'mimeType'].includes(key))
      || !draftStoredFile
      || typeof source.name !== 'string'
      || !source.name.trim()
      || /[\0\r\n]/u.test(source.name)
      || (source.mimeType !== undefined && (typeof source.mimeType !== 'string' || /[\0\r\n]/u.test(source.mimeType)))
    ) {
      throw new TypeError('附件预览标识无效。')
    }
    return {
      draftStoredFile,
      name: source.name,
      ...(typeof source.mimeType === 'string' && source.mimeType ? { mimeType: source.mimeType } : {}),
    }
  }
  if ('draftInlineContent' in source) {
    if (
      Object.keys(source).some(key => !['draftInlineContent', 'name', 'mimeType'].includes(key))
      || typeof source.draftInlineContent !== 'string'
      || source.draftInlineContent.length > DRAFT_INLINE_BASE64_MAX_CHARS
      || source.draftInlineContent.length % 4 !== 0
      || !DRAFT_INLINE_BASE64_PATTERN.test(source.draftInlineContent)
      || typeof source.name !== 'string'
      || !source.name.trim()
      || /[\0\r\n]/u.test(source.name)
      || (source.mimeType !== undefined && (typeof source.mimeType !== 'string' || /[\0\r\n]/u.test(source.mimeType)))
    ) {
      throw new TypeError('附件预览标识无效。')
    }
    return {
      draftInlineContent: source.draftInlineContent,
      name: source.name,
      ...(typeof source.mimeType === 'string' && source.mimeType ? { mimeType: source.mimeType } : {}),
    }
  }
  if (Object.keys(source).some(key => !['sessionId', 'messageId', 'attachmentIndex'].includes(key))
    || typeof source.sessionId !== 'string' || !source.sessionId.trim() || typeof source.messageId !== 'string' || !source.messageId.trim()
    || !Number.isSafeInteger(source.attachmentIndex) || Number(source.attachmentIndex) < 0) throw new TypeError('附件预览标识无效。')
  return { sessionId: source.sessionId, messageId: source.messageId, attachmentIndex: Number(source.attachmentIndex) }
}

export function officePreviewKind(filename: string): 'sheet' | 'document' | 'slides' | undefined {
  const extension = filename.toLowerCase().match(/\.[^./\\]+$/u)?.[0]
  return extension && ['.xlsx', '.xls', '.xlsm', '.ods', '.csv', '.tsv'].includes(extension) ? 'sheet'
    : extension === '.docx' || extension === '.docm' ? 'document' : extension === '.pptx' || extension === '.pptm' ? 'slides' : undefined
}

export const WORKSPACE_OFFICE_PREVIEW_CHANNEL = 'workspace:office-preview'
export const WORKBOOK_PREVIEW_OPEN_CHANNEL = 'workspace:office-preview:open-workbook'
export const WORKBOOK_PREVIEW_CLOSE_CHANNEL = 'workspace:office-preview:close-workbook'
export const WORKSPACE_OFFICE_PREVIEW_CANCEL_CHANNEL = 'workspace:office-preview:cancel'
export const CHAT_ATTACHMENT_OFFICE_PREVIEW_CHANNEL = 'chat:attachment-office-preview'

/** Clipboard and cell addressing use the same zero-based grid coordinates. */
export function officeColumnLabel(index: number): string {
  let label = ''
  for (let value = index + 1; value > 0; value = Math.floor((value - 1) / 26)) label = String.fromCharCode(65 + (value - 1) % 26) + label
  return label
}

export function officeRangeLabel(range: OfficeCellRange): string {
  const start = `${officeColumnLabel(range.startColumn)}${range.startRow + 1}`
  const end = `${officeColumnLabel(range.endColumn)}${range.endRow + 1}`
  return start === end ? start : `${start}:${end}`
}
