// SPDX-License-Identifier: MPL-2.0
import type { HbsDocumentAnchor, HbsDocumentAttachment, HbsDocumentEdit, HbsDocumentsRequest } from '@hongbaoshu/frontend-api/experimental'
import { DocumentsError } from '../../services/workspace/documents/documents-editing-service'
import { readInlineAnnotationAttachment } from '../../services/persistence/annotation-draft-attachments'
import { normalizeReasoningTier } from '@shared/runtime/reasoningRuntime'
import type { DocumentsModelSelection } from '@shared/documents/documentsApi'

const invalid = (): never => { throw new DocumentsError('invalid_input', '文档请求的字段无效。') }
export function documentRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid()
  return value as Record<string, unknown>
}
export function documentString(value: unknown): string { if (typeof value !== 'string' || !value) return invalid(); return value }
export function decodeDocumentsModelSelection(value: unknown): DocumentsModelSelection | undefined {
  if (value === undefined) return undefined
  const raw = documentRecord(value)
  if (typeof raw.backendType !== 'string' || normalizeReasoningTier(raw.thinkingTier, 'off') !== raw.thinkingTier || raw.apiProvider !== undefined && typeof raw.apiProvider !== 'string' || raw.model !== undefined && typeof raw.model !== 'string') return invalid()
  return { backendType: raw.backendType, apiProvider: raw.apiProvider as string | undefined, model: raw.model as string | undefined, thinkingTier: normalizeReasoningTier(raw.thinkingTier) }
}
const string = (value: unknown): string => typeof value === 'string' ? value : invalid()
const number = (value: unknown): number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : invalid()
const name = (value: unknown): string => { const result = documentString(value); if (/[/\\:\u0000-\u001f]/u.test(result) || result === '.' || result === '..') return invalid(); return result }
function anchor(value: unknown): HbsDocumentAnchor { const input = documentRecord(value); return { from: number(input.from), to: number(input.to), quote: string(input.quote) } }
function attachments(value: unknown): HbsDocumentAttachment[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) return invalid()
  return value.map(item => {
    const raw = documentRecord(item)
    if (!/^[a-f\d]{64}$/u.test(string(raw.blobId)) || raw.type !== 'image' && raw.type !== 'file') return invalid()
    return { id: documentString(raw.id), blobId: string(raw.blobId), type: raw.type, name: string(raw.name), byteLength: number(raw.byteLength),
      ...(raw.mimeType === undefined ? {} : { mimeType: string(raw.mimeType) }) }
  })
}
/** Only the domain owner decodes page DTOs; unknown methods cannot invoke Host internals. */
export function decodeDocumentsRequest(value: unknown): HbsDocumentsRequest {
  const request = documentRecord(value), input = documentRecord(request.input), method = request.method
  const command = () => ({ documentId: documentString(input.documentId), expectedRevision: documentString(input.expectedRevision), commandId: documentString(input.commandId) })
  switch (method) {
    case 'attachments.import': {
      try { return { method, input: readInlineAnnotationAttachment(input) } }
      catch { return invalid() }
    }
    case 'attachments.stage': {
      const action = input.action
      if (action === 'begin') return { method, input: { action, documentId: documentString(input.documentId), name: documentString(input.name), byteLength: number(input.byteLength),
        ...(input.mimeType === undefined ? {} : { mimeType: string(input.mimeType) }) } }
      if (action === 'append' && input.bytes instanceof ArrayBuffer) return { method, input: { action, id: documentString(input.id), offset: number(input.offset), bytes: input.bytes } }
      if (action === 'finish' || action === 'discard') return { method, input: { action, id: documentString(input.id) } }
      return invalid()
    }
    case 'attachments.save': return { method, input: { documentId: documentString(input.documentId), annotationId: documentString(input.annotationId), attachmentId: documentString(input.attachmentId) } }
    case 'references.attachments': return { method, input: { referenceId: documentString(input.referenceId) } }
    case 'catalog.list': return { method, input: {} }
    case 'catalog.create': {
      if (input.kind !== 'document' && input.kind !== 'folder') return invalid()
      const entryName = name(input.name)
      if (input.kind === 'document' && !/\.(md|markdown|mdx|txt)$/iu.test(entryName)) return invalid()
      return { method, input: { name: entryName, kind: input.kind, parentId: input.parentId === null ? null : documentString(input.parentId), commandId: documentString(input.commandId) } }
    }
    case 'catalog.rename': return { method, input: { entryId: documentString(input.entryId), name: name(input.name), commandId: documentString(input.commandId) } }
    case 'catalog.move': return { method, input: { entryId: documentString(input.entryId), parentId: input.parentId === null ? null : documentString(input.parentId), commandId: documentString(input.commandId) } }
    case 'catalog.duplicate': return { method, input: { entryId: documentString(input.entryId), parentId: input.parentId === null ? null : documentString(input.parentId), name: name(input.name), commandId: documentString(input.commandId) } }
    case 'catalog.trash': case 'catalog.restore': return { method, input: { entryId: documentString(input.entryId), commandId: documentString(input.commandId) } }
    case 'editing.open': case 'editing.read': case 'editing.flush': return { method, input: { documentId: documentString(input.documentId) } }
    case 'editing.recover': return { method, input: { ...command(), recoveryId: documentString(input.recoveryId) } }
    case 'editing.checkpoint': return { method, input: { documentId: documentString(input.documentId), baseRevision: documentString(input.baseRevision), markdown: string(input.markdown), commandId: documentString(input.commandId) } }
    case 'editing.reload': case 'history.undo': case 'history.redo': return { method, input: command() }
    case 'editing.transact': {
      if (!Array.isArray(input.edits)) return invalid()
      const edits: HbsDocumentEdit[] = input.edits.map(value => { const edit = documentRecord(value); return { from: number(edit.from), to: number(edit.to), expectedText: string(edit.expectedText), insert: string(edit.insert) } })
      return { method, input: { ...command(), edits } }
    }
    case 'annotations.create': {
      if (input.attachmentDraftIds !== undefined && (!Array.isArray(input.attachmentDraftIds) || !input.attachmentDraftIds.every(id => typeof id === 'string' && /^[\da-f-]{36}$/u.test(id)))) return invalid()
      return { method, input: { ...command(), anchor: anchor(input.anchor), note: string(input.note), attachments: attachments(input.attachments),
        ...(Array.isArray(input.attachmentDraftIds) ? { attachmentDraftIds: input.attachmentDraftIds as string[] } : {}) } }
    }
    case 'annotations.update': {
      for (const key of ['resolved', 'remove']) if (input[key] !== undefined && typeof input[key] !== 'boolean') return invalid()
      return { method, input: { ...command(), annotationId: documentString(input.annotationId), ...(input.note === undefined ? {} : { note: string(input.note) }),
        ...(input.reply === undefined ? {} : { reply: string(input.reply) }), ...(input.resolved === undefined ? {} : { resolved: input.resolved as boolean }),
        ...(input.remove === undefined ? {} : { remove: input.remove as boolean }), attachments: attachments(input.attachments) } }
    }
    case 'references.capture': return { method, input: { documentId: documentString(input.documentId), expectedRevision: documentString(input.expectedRevision), anchor: anchor(input.anchor), ...(input.annotationId === undefined ? {} : { annotationId: documentString(input.annotationId) }) } }
    case 'references.read': case 'references.resolve': return { method, input: { referenceId: documentString(input.referenceId) } }
    case 'editing.propose': return { method, input: { ...command(), anchor: anchor(input.anchor), instruction: documentString(input.instruction) } }
    case 'editing.applyProposal': return { method, input: { ...command(), proposalId: documentString(input.proposalId) } }
    case 'editing.cancelProposal': return { method, input: { commandId: documentString(input.commandId) } }
    default: throw new DocumentsError('unsupported', '当前文档能力不支持此方法。')
  }
}
