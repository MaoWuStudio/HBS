// SPDX-License-Identifier: MPL-2.0
import type { DocumentAnnotationsManifest } from './documentAnnotations'
import type { WorkspaceFileOperationContext } from '../workspace/workspaceFiles'

export const DOCUMENT_ANNOTATION_STORAGE_CHANNELS = {
  read: 'workspace:document-annotations:read',
  write: 'workspace:document-annotations:write',
} as const

export interface DocumentAnnotationStorageSnapshot {
  manifest: DocumentAnnotationsManifest
  revision: string
}

export interface DocumentAnnotationStorageLocation {
  folderPath: string
  context?: WorkspaceFileOperationContext | null
}

export interface DocumentAnnotationStorageApi {
  readWorkspaceDocumentAnnotations(input: DocumentAnnotationStorageLocation): Promise<DocumentAnnotationStorageSnapshot>
  writeWorkspaceDocumentAnnotations(input: DocumentAnnotationStorageLocation & {
    manifest: unknown
    expectedRevision: string
  }): Promise<DocumentAnnotationStorageSnapshot>
}
