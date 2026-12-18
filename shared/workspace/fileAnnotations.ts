// SPDX-License-Identifier: MPL-2.0
import type { DocumentAnnotationRecord, DocumentAnnotationSelection } from '../documents/documentAnnotations'
import type { ChatUserTurnDraftAttachment } from '../chat/chatUserTurnDraft'
import type { WorkspaceFileOperationContext } from './workspaceFiles'

export const FILE_ANNOTATION_CHANNELS = {
  list: 'workspace:file-annotations:list',
  read: 'workspace:file-annotations:read',
  mutate: 'workspace:file-annotations:mutate',
  attachment: 'workspace:file-annotations:attachment',
  attachmentDraft: 'workspace:file-annotations:attachment-draft',
  stageAttachment: 'workspace:file-annotations:stage-attachment',
  saveAttachment: 'workspace:file-annotations:save-attachment',
} as const
export interface FileAnnotationLocation {
  folderPath: string
  relativePath: string
  context?: WorkspaceFileOperationContext | null
}
export type FileAnnotationAttachmentTarget = FileAnnotationLocation & { annotationId?: string }
export type FileAnnotationAttachmentDraft = Pick<NonNullable<DocumentAnnotationRecord['attachments']>[number], 'id' | 'type' | 'name' | 'byteLength' | 'mimeType'>
export type FileAnnotationAttachmentDraftRequest =
  | (FileAnnotationAttachmentTarget & { action: 'begin'; name: string; mimeType?: string; byteLength: number })
  | { action: 'append'; id: string; offset: number; bytes: ArrayBuffer }
  | { action: 'finish' | 'discard'; id: string }
type FileAnnotationIncomingAttachments = { attachments?: ChatUserTurnDraftAttachment[]; attachmentDraftIds?: string[] }
export type FileAnnotationMutation =
  | ({ action: 'create'; quote: string; note: string; sourceLabel?: string; selection?: DocumentAnnotationSelection } & FileAnnotationIncomingAttachments)
  | ({ action: 'update'; annotationId: string; note: string; removeAttachmentIds?: string[] } & FileAnnotationIncomingAttachments)
  | ({ action: 'reply'; annotationId: string; note: string } & FileAnnotationIncomingAttachments)
  | { action: 'resolve'; annotationId: string; resolved: boolean }
  | { action: 'delete'; annotationId: string }
export interface FileAnnotationSummary {
  id: string
  quotePreview: string
  notePreview: string
  sourceLabelPreview?: string
  selection?: DocumentAnnotationSelection
  createdAt: string
  updatedAt: string
  resolved: boolean
  attachmentCount: number
  replyCount: number
}
export interface FileAnnotationSnapshot { items: FileAnnotationSummary[]; nextCursor: string | null; skippedEntries?: number }
export interface FileAnnotationMutationResult { annotation: DocumentAnnotationRecord | null; changedAnnotationId: string }
export interface FileAnnotationsApi<SelectedFile> {
  listWorkspaceFileAnnotations(input: FileAnnotationLocation & { cursor?: string }): Promise<FileAnnotationSnapshot>
  readWorkspaceFileAnnotation(input: FileAnnotationLocation & { annotationId: string }): Promise<DocumentAnnotationRecord>
  mutateWorkspaceFileAnnotations(input: FileAnnotationLocation & { mutation: FileAnnotationMutation }): Promise<FileAnnotationMutationResult>
  readWorkspaceFileAnnotationAttachment(input: FileAnnotationLocation & { annotationId: string; attachmentId: string; retainOriginal?: boolean }): Promise<ChatUserTurnDraftAttachment>
  stageWorkspaceFileAnnotationAttachment(input: FileAnnotationAttachmentTarget, file: SelectedFile): Promise<FileAnnotationAttachmentDraft | null>
  workspaceFileAnnotationAttachmentDraft(input: FileAnnotationAttachmentDraftRequest): Promise<FileAnnotationAttachmentDraft | null>
  saveWorkspaceFileAnnotationAttachment(input: FileAnnotationLocation & { annotationId: string; attachmentId: string }): Promise<{ path: string } | null>
}
