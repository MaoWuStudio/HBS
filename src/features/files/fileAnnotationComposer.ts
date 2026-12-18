// SPDX-License-Identifier: MPL-2.0
import type { DocumentAnnotationRecord } from '@shared/documents/documentAnnotations'
import type { ChatUserTurnDraftAttachment } from '@shared/chat/chatUserTurnDraft'
import type { FileAnnotationAttachmentTarget, FileAnnotationLocation, FileAnnotationMutation } from '@shared/workspace/fileAnnotations'
import { HBS_ANNOTATION_ATTACHMENT_CHUNK_BYTES } from '@hongbaoshu/frontend-api/plugin'
import { fitsComposerAttachmentBudget } from '@/features/chat/attachments/composerAttachmentBudget'
import type { ComposerInsertion } from '@/features/chat/composer/composerInsertion'

export async function saveFileAnnotationWithOriginals(
  location: FileAnnotationLocation,
  mutation: FileAnnotationMutation,
  originals?: { files?: readonly File[]; signal?: AbortSignal },
) {
  const bridge = window.workbench
  const files = originals?.files ?? []
  const signal = originals?.signal
  if (!files.length) return bridge.mutateWorkspaceFileAnnotations({ ...location, mutation })
  if (mutation.action === 'delete' || mutation.action === 'resolve') throw new Error('file_annotation_request_invalid')
  const target: FileAnnotationAttachmentTarget = mutation.action === 'create' ? location : { ...location, annotationId: mutation.annotationId }
  const attachmentDraftIds: string[] = []
  try {
    for (const file of files) {
      signal?.throwIfAborted()
      const native = await bridge.stageWorkspaceFileAnnotationAttachment(target, file)
      if (native) {
        attachmentDraftIds.push(native.id)
        continue
      }
      signal?.throwIfAborted()
      const draft = await bridge.workspaceFileAnnotationAttachmentDraft({
        ...target, action: 'begin', name: file.name || '粘贴附件', ...(file.type ? { mimeType: file.type } : {}), byteLength: file.size,
      })
      if (!draft) throw new Error('file_annotation_attachment_draft_unavailable')
      attachmentDraftIds.push(draft.id)
      for (let offset = 0; offset < file.size; offset += HBS_ANNOTATION_ATTACHMENT_CHUNK_BYTES) {
        signal?.throwIfAborted()
        const bytes = await file.slice(offset, offset + HBS_ANNOTATION_ATTACHMENT_CHUNK_BYTES).arrayBuffer()
        signal?.throwIfAborted()
        await bridge.workspaceFileAnnotationAttachmentDraft({ action: 'append', id: draft.id, offset, bytes })
      }
      signal?.throwIfAborted()
      await bridge.workspaceFileAnnotationAttachmentDraft({ action: 'finish', id: draft.id })
    }
    signal?.throwIfAborted()
    return await bridge.mutateWorkspaceFileAnnotations({ ...location, mutation: { ...mutation, attachmentDraftIds } })
  } finally {
    for (const id of attachmentDraftIds) {
      void bridge.workspaceFileAnnotationAttachmentDraft({ action: 'discard', id }).catch(() => {})
    }
  }
}

export function buildFileAnnotationQuotes(records: readonly DocumentAnnotationRecord[], location: FileAnnotationLocation): ComposerInsertion[] {
  return records.map((record) => ({ kind: 'quote', quote: {
    sourceRole: 'user', scope: 'selection', text: record.quote,
    sourceLabel: record.sourceLabel ?? record.documentTitle ?? record.documentPath,
    source: { workspacePath: location.folderPath, relativePath: location.relativePath, ...(record.selection ?? {}) },
    annotation: { id: record.id, note: record.note + (record.replies ?? []).map((reply, index) => `\n\n回复 ${index + 1}：\n${reply.note}`).join('') },
  } }))
}

/** A known damaged record can be omitted in a bulk view. Scope and cursor failures still stop it. */
export async function collectFileAnnotationRecords(location: FileAnnotationLocation, unresolvedOnly = false): Promise<{ records: DocumentAnnotationRecord[]; omitted: number }> {
  const records: DocumentAnnotationRecord[] = [], cursors = new Set<string>()
  let omitted = 0, cursor: string | undefined
  do {
    const page = await window.workbench.listWorkspaceFileAnnotations({ ...location, ...(cursor ? { cursor } : {}) })
    omitted += page.skippedEntries ?? 0
    for (const item of page.items) {
      if (unresolvedOnly && item.resolved) continue
      try { records.push(await window.workbench.readWorkspaceFileAnnotation({ ...location, annotationId: item.id })) }
      catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        // Electron wraps remote errors but keeps the exact Host reason at the end.
        if (!/(?:^|: )file_annotation_(?:body_(?:changed|invalid|unsupported)|index_unsupported|json_invalid|not_found|path_invalid|read_resource_unavailable)$/u.test(reason)) throw error
        omitted += 1
      }
    }
    cursor = page.nextCursor ?? undefined
    if (cursor && cursors.has(cursor)) throw new Error('批注列表发生变化，请重试。')
    if (cursor) cursors.add(cursor)
  } while (cursor)
  return { records, omitted }
}

/** Project available originals independently after their quotes have been inserted. */
export async function buildFileAnnotationAttachments(records: readonly DocumentAnnotationRecord[], location: FileAnnotationLocation, readAttachment: (input: FileAnnotationLocation & { annotationId: string; attachmentId: string; retainOriginal: true }) => Promise<ChatUserTurnDraftAttachment>, existingAttachments: Parameters<typeof fitsComposerAttachmentBudget>[0] = []): Promise<{ insertions: ComposerInsertion[]; issues: string[] }> {
  const attachments = new Map<string, { value: ChatUserTurnDraftAttachment; ids: string[] }>()
  const budget = [...existingAttachments], issues: string[] = []
  for (const record of records) {
    for (const attachment of [...(record.attachments ?? []), ...(record.replies ?? []).flatMap((reply) => reply.attachments ?? [])]) {
      const key = JSON.stringify([attachment.blobId, attachment.name, attachment.type, attachment.mimeType, attachment.source])
      const existing = attachments.get(key)
      if (existing) { if (!existing.ids.includes(record.id)) existing.ids.push(record.id); continue }
      try {
        const value = await readAttachment({ ...location, annotationId: record.id, attachmentId: attachment.id, retainOriginal: true })
        const candidate = { type: value.type, size: attachment.byteLength, storedFile: value.storedFile }
        if (!fitsComposerAttachmentBudget([...budget, candidate])) {
          issues.push(`${attachment.name}：当前草稿的附件大小或图片数量已达发送限制。`)
          continue
        }
        budget.push(candidate)
        attachments.set(key, { value, ids: [record.id] })
      } catch (error) { issues.push(`${attachment.name}：${error instanceof Error ? error.message : String(error)}`) }
    }
  }
  const insertions = [...attachments.values()].map(({ value, ids }): ComposerInsertion => ({ kind: 'attachment', attachment: { ...value, annotationIds: ids,
    ...(value.type === 'image' ? { preview: `data:${value.mimeType};base64,${value.content}` } : {}) } }))
  return { insertions, issues }
}
