// SPDX-License-Identifier: MPL-2.0
import { BrowserWindow, dialog, type IpcMainInvokeEvent } from 'electron'
import path from 'node:path'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import type { FileAnnotationMutation } from '@shared/workspace/fileAnnotations'
import { FILE_ANNOTATION_CHANNELS } from '@shared/workspace/fileAnnotations'
import { DOCUMENT_ANNOTATION_STORAGE_CHANNELS } from '@shared/documents/documentAnnotationStorage'
import type { WorkspaceFileOperationContext } from '@shared/workspace/workspaceFiles'
import type { WorkspaceFilesystemAuthorityPort } from '../../services/workspace/files/workspace-filesystem-authority-port'
import { getFileAnnotationAttachment, listFileAnnotations, mutateFileAnnotations, projectAnnotationAttachmentForChat, readFileAnnotation, readFileAnnotationAttachment, retainStoredAnnotationAttachments, saveAnnotationAttachmentBlob } from '../../services/workspace/file-annotation-store'
import { AnnotationDraftAttachments, readInlineAnnotationAttachment } from '../../services/persistence/annotation-draft-attachments'
import { readDocumentAnnotationsSnapshot, saveDocumentAnnotationsManifest } from '../../services/workspace/document-annotation-store'

interface Invocation { record: Record<string, unknown>; workspace: { path: string }; context: ToolExecutionContext; requestContext: WorkspaceFileOperationContext | null }
interface FileAnnotationHandlerHost {
  handle: (channel: string, listener: (event: IpcMainInvokeEvent, payload: unknown) => unknown) => unknown
  withWorkspace: <T>(payload: unknown, mode: 'read-only' | 'workspace-write', keys: readonly string[], operation: (input: Invocation) => T) => Promise<Awaited<T>>
  filesystemAuthority: WorkspaceFilesystemAuthorityPort
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('file_annotation_request_invalid')
  return value as Record<string, unknown>
}
function text(value: unknown, allowEmpty = false): string {
  if (typeof value !== 'string' || !allowEmpty && !value.trim()) throw new Error('file_annotation_request_invalid')
  return value
}
function readMutation(value: unknown): FileAnnotationMutation {
  const input = record(value)
  const action = input.action
  const allowed = action === 'create' ? ['action', 'quote', 'note', 'sourceLabel', 'selection', 'attachments', 'attachmentDraftIds']
    : action === 'update' ? ['action', 'annotationId', 'note', 'attachments', 'attachmentDraftIds', 'removeAttachmentIds']
      : action === 'reply' ? ['action', 'annotationId', 'note', 'attachments', 'attachmentDraftIds']
        : action === 'resolve' ? ['action', 'annotationId', 'resolved'] : action === 'delete' ? ['action', 'annotationId'] : null
  if (!allowed || Object.keys(input).some((key) => input[key] !== undefined && !allowed.includes(key))) throw new Error('file_annotation_request_invalid')
  if (action === 'resolve') {
    if (typeof input.resolved !== 'boolean') throw new Error('file_annotation_request_invalid')
    return { action, annotationId: text(input.annotationId), resolved: input.resolved }
  }
  if (action === 'delete') return { action, annotationId: text(input.annotationId) }
  if (input.attachments != null && !Array.isArray(input.attachments)) throw new Error('file_annotation_request_invalid')
  if (input.attachmentDraftIds != null && !Array.isArray(input.attachmentDraftIds)) throw new Error('file_annotation_request_invalid')
  const note = text(input.note, true)
  const attachments = {
    ...(Array.isArray(input.attachments) ? { attachments: input.attachments.map(readInlineAnnotationAttachment) } : {}),
    ...(Array.isArray(input.attachmentDraftIds) ? { attachmentDraftIds: input.attachmentDraftIds.map(id => text(id)) } : {}),
  }
  if (action === 'create') {
    let selection: { startLine: number; endLine: number } | undefined
    if (input.selection != null) {
      const range = record(input.selection)
      if (Object.keys(range).some((key) => range[key] !== undefined && key !== 'startLine' && key !== 'endLine') || !Number.isSafeInteger(range.startLine) || !Number.isSafeInteger(range.endLine)
        || Number(range.startLine) < 1 || Number(range.endLine) < Number(range.startLine)) throw new Error('file_annotation_selection_invalid')
      selection = { startLine: Number(range.startLine), endLine: Number(range.endLine) }
    }
    return { action, quote: text(input.quote, true), note, ...(input.sourceLabel != null ? { sourceLabel: text(input.sourceLabel, true) } : {}), ...(selection ? { selection } : {}), ...attachments }
  }
  if (action === 'reply') return { action, annotationId: text(input.annotationId), note, ...attachments }
  if (input.removeAttachmentIds != null && (!Array.isArray(input.removeAttachmentIds) || input.removeAttachmentIds.some((id) => typeof id !== 'string' || !id))) throw new Error('file_annotation_request_invalid')
  return { action: 'update', annotationId: text(input.annotationId), note, ...attachments, ...(Array.isArray(input.removeAttachmentIds) ? { removeAttachmentIds: [...input.removeAttachmentIds] as string[] } : {}) }
}

export function registerFileAnnotationHandlers(host: FileAnnotationHandlerHost) {
  const drafts = new AnnotationDraftAttachments()
  const owners = new WeakMap<IpcMainInvokeEvent['sender'], AbortController>()
  const owner = (event: IpcMainInvokeEvent): AbortSignal => {
    const sender = event.sender
    let existing = owners.get(sender)
    if (!existing) {
      const controller = new AbortController()
      const cancel = () => {
        owners.delete(sender)
        sender.removeListener('destroyed', cancel)
        sender.removeListener('render-process-gone', cancel)
        controller.abort()
      }
      sender.once('destroyed', cancel)
      sender.once('render-process-gone', cancel)
      owners.set(sender, controller)
      if (sender.isDestroyed()) cancel()
      existing = controller
    }
    existing.signal.throwIfAborted()
    return existing.signal
  }
  host.handle(DOCUMENT_ANNOTATION_STORAGE_CHANNELS.read, (_event, payload) => host.withWorkspace(
    payload, 'read-only', ['folderPath', 'context'],
    input => readDocumentAnnotationsSnapshot(input.workspace.path, input.context),
  ))
  host.handle(DOCUMENT_ANNOTATION_STORAGE_CHANNELS.write, (_event, payload) => host.withWorkspace(
    payload, 'workspace-write', ['folderPath', 'manifest', 'expectedRevision', 'context'], input => {
      saveDocumentAnnotationsManifest(input.workspace.path, input.record.manifest, input.context, text(input.record.expectedRevision))
      return readDocumentAnnotationsSnapshot(input.workspace.path, input.context)
    },
  ))
  const relativePath = (input: Invocation) => {
    const target = host.filesystemAuthority.resolvePathWithinToolExecutionContext(input.context, text(input.record.relativePath), 'read')
    if (!target.insideWorkspace) throw new Error('file_annotation_target_outside_workspace')
    return target.scopeRelativePath
  }
  const draftTarget = (input: Invocation, signal: AbortSignal, annotationId?: string) => ({
    key: JSON.stringify([input.context.workspaceId, input.context.sessionId, host.filesystemAuthority.normalizeFilesystemPathForComparison(input.workspace.path),
      process.platform === 'win32' ? relativePath(input).toLowerCase() : relativePath(input), annotationId ?? null]),
    assertCurrent: () => signal.throwIfAborted(),
  })
  const check = (input: Invocation, signal: AbortSignal) => {
    signal.throwIfAborted()
    if (!host.filesystemAuthority.isCurrentContext(input.context)) throw new Error('file_annotation_target_changed')
  }
  host.handle(FILE_ANNOTATION_CHANNELS.list, (_event, payload) => host.withWorkspace(payload, 'read-only', ['folderPath', 'relativePath', 'cursor', 'context'], (input) => listFileAnnotations(input.workspace.path, relativePath(input), input.context, host.filesystemAuthority, input.record.cursor == null ? undefined : text(input.record.cursor))))
  host.handle(FILE_ANNOTATION_CHANNELS.read, (_event, payload) => host.withWorkspace(payload, 'read-only', ['folderPath', 'relativePath', 'annotationId', 'context'], (input) => readFileAnnotation(input.workspace.path, relativePath(input), text(input.record.annotationId), input.context, host.filesystemAuthority)))
  host.handle(FILE_ANNOTATION_CHANNELS.mutate, (event, payload) => host.withWorkspace(payload, 'workspace-write', ['folderPath', 'relativePath', 'mutation', 'context'], async (input) => {
    const mutation = readMutation(input.record.mutation), relative = relativePath(input)
    const ids = 'attachmentDraftIds' in mutation ? mutation.attachmentDraftIds ?? [] : []
    if (!ids.length) return mutateFileAnnotations(input.workspace.path, relative, mutation, input.context, host.filesystemAuthority)
    const signal = owner(event)
    const target = draftTarget(input, signal, 'annotationId' in mutation ? mutation.annotationId : undefined)
    const retained = await retainStoredAnnotationAttachments(input.workspace.path, drafts.prepare(signal, target, ids), input.context, () => check(input, signal))
    check(input, signal)
    const result = mutateFileAnnotations(input.workspace.path, relative, mutation, input.context, host.filesystemAuthority, retained)
    for (const id of ids) drafts.discard(signal, id)
    return result
  }))
  host.handle(FILE_ANNOTATION_CHANNELS.attachmentDraft, (event, payload) => {
    const request = record(payload), signal = owner(event)
    if (request.action === 'begin') {
      return host.withWorkspace(payload, 'workspace-write', ['action', 'folderPath', 'relativePath', 'context', 'annotationId', 'name', 'mimeType', 'byteLength'], input =>
        drafts.begin(signal, draftTarget(input, signal, request.annotationId == null ? undefined : text(request.annotationId)), request.name, request.mimeType, request.byteLength))
    }
    const id = text(request.id)
    const keys = request.action === 'append' ? ['action', 'id', 'offset', 'bytes'] : ['action', 'id']
    if (Object.keys(request).some(key => request[key] !== undefined && !keys.includes(key))) throw new Error('file_annotation_request_invalid')
    if (request.action === 'append') { drafts.append(signal, id, request.offset, request.bytes); return null }
    if (request.action === 'finish') return drafts.finish(signal, id)
    if (request.action === 'discard') { drafts.discard(signal, id); return null }
    throw new Error('file_annotation_request_invalid')
  })
  host.handle(FILE_ANNOTATION_CHANNELS.stageAttachment, (event, payload) => host.withWorkspace(payload, 'workspace-write', ['folderPath', 'relativePath', 'context', 'annotationId', 'sourcePath'], async (input) => {
    const { annotationId, sourcePath } = input.record
    const signal = owner(event)
    if (typeof sourcePath !== 'string' || !path.isAbsolute(sourcePath)) throw new Error('file_annotation_attachment_source_invalid')
    const result = await drafts.pick(signal, draftTarget(input, signal, annotationId == null ? undefined : text(annotationId)), [sourcePath])
    const [staged] = result.drafts
    if (!staged) throw new Error(result.issues[0] ?? 'file_annotation_attachment_source_invalid')
    return staged
  }))
  host.handle(FILE_ANNOTATION_CHANNELS.attachment, (_event, payload) => host.withWorkspace(payload, 'read-only', ['folderPath', 'relativePath', 'annotationId', 'attachmentId', 'context', 'retainOriginal'], (input) => {
    if (input.record.retainOriginal != null && typeof input.record.retainOriginal !== 'boolean') throw new Error('file_annotation_request_invalid')
    const args = [input.workspace.path, relativePath(input), text(input.record.annotationId), text(input.record.attachmentId), input.context, host.filesystemAuthority] as const
    if (input.record.retainOriginal === true) return projectAnnotationAttachmentForChat(input.workspace.path, getFileAnnotationAttachment(...args), input.context)
    return readFileAnnotationAttachment(...args)
  }))
  host.handle(FILE_ANNOTATION_CHANNELS.saveAttachment, (event, payload) => host.withWorkspace(payload, 'read-only', ['folderPath', 'relativePath', 'annotationId', 'attachmentId', 'context'], async input => {
    const args = [input.workspace.path, relativePath(input), text(input.record.annotationId), text(input.record.attachmentId), input.context, host.filesystemAuthority] as const
    const attachment = getFileAnnotationAttachment(...args), signal = owner(event)
    const options = { defaultPath: path.win32.basename(attachment.name) || 'attachment' }
    const parent = BrowserWindow.fromWebContents(event.sender)
    const selected = await (parent ? dialog.showSaveDialog(parent, options) : dialog.showSaveDialog(options))
    if (selected.canceled || !selected.filePath) return null
    const assertCurrent = () => {
      check(input, signal)
      if (getFileAnnotationAttachment(...args).blobId !== attachment.blobId) throw new Error('annotation_attachment_changed')
    }
    assertCurrent()
    return saveAnnotationAttachmentBlob(input.workspace.path, attachment, input.context, selected.filePath, assertCurrent, signal)
  }))
}
