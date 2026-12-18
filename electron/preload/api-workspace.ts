// SPDX-License-Identifier: MPL-2.0

import type * as Electron from 'electron'
import type { PreloadBridgeContext } from './preload-ipc-cache'
import { FILE_BATCH_READ_CHANNEL, FILE_BATCH_UNDO_CHANNEL, FILE_BATCH_CHANGED_CHANNEL, type FileBatchResult } from '@shared/workspace/fileBatchOperations'
import { WORKSPACE_COLLECTION_CHANNELS, type RegisteredWorkspaceDirectory, type WorkspaceCollectionDeleteResult, type WorkspaceCollectionUpdate, type WorkspaceCollectionsSnapshot } from '@shared/workspace/workspaceCollections'
import { WORKBOOK_PREVIEW_OPEN_CHANNEL, WORKBOOK_PREVIEW_CLOSE_CHANNEL, CHAT_ATTACHMENT_OFFICE_PREVIEW_CHANNEL, WORKSPACE_OFFICE_PREVIEW_CHANNEL, WORKSPACE_OFFICE_PREVIEW_CANCEL_CHANNEL, type ChatAttachmentPreviewSource, type WorkspaceOfficePreview, type WorkspaceOfficePreviewOptions } from '@shared/workspace/officeFilePreview'
import {
  CHAT_COMPOSER_ATTACHMENT_CLIPBOARD_CHANNEL,
  CHAT_COMPOSER_ATTACHMENT_EXPORT_CHANNEL,
  CHAT_STORED_ATTACHMENT_PREVIEW_CHANNEL,
  CHAT_STORED_ATTACHMENT_SAVE_CHANNEL,
  type ChatComposerAttachmentExportItem,
  type ChatComposerAttachmentExportResult,
  type ChatComposerClipboardPayload,
  type ChatStoredAttachmentPreview,
} from '@shared/workspace/chatStoredAttachmentPreview'
import { ATTACHMENT_OFFICE_LAYOUT_CHANNEL, WORKSPACE_OFFICE_LAYOUT_CHANNEL, type OfficeLayoutPreview, type OfficeLayoutPreviewOptions } from '@shared/workspace/officeLayoutPreview'
import {
  CHAT_DIRECTORY_CAPTURE_LOCAL_CHANNEL,
  CHAT_FILE_CAPTURE_ATTACHMENT_CHANNEL,
  CHAT_FILE_CAPTURE_LOCAL_CHANNEL,
  CHAT_FILE_METADATA_CHANNEL,
  CHAT_SELECT_DIRECTORIES_CHANNEL,
  CHAT_WORKSPACE_DIRECTORY_QUOTE_CHANNEL,
  type ChatAttachmentSource,
  type ChatFileMetadata,
} from '@shared/chat/chatAttachmentSource'
import type { ChatUserTurnDraftAttachment, ChatUserTurnDraftQuote } from '@shared/chat/chatUserTurnDraft'
import { SELECT_DELIVERED_FILE_CHANNEL } from '@shared/chat/chatArtifactDelivery'
import { isWorkspaceGitNotRepositoryResult, WORKSPACE_GIT_COMMIT_CHANNEL, WORKSPACE_GIT_CREATE_BRANCH_CHANNEL, WORKSPACE_GIT_PUSH_CHANNEL, WORKSPACE_GIT_REVIEW_CHANNEL, WORKSPACE_GIT_REVIEW_MUTATE_CHANNEL, WORKSPACE_GIT_SUMMARY_CHANNEL, WORKSPACE_GIT_SYNC_CHANNEL, WORKSPACE_GIT_SYNC_STATE_CHANNEL, WORKSPACE_NOT_A_GIT_REPOSITORY, type WorkspaceGitReadChannelResult, type WorkspaceGitSyncRequest, type WorkspaceGitSyncResult, type WorkspaceGitSyncState, type WorkspaceGitBranchMutationResult, type WorkspaceGitCreateBranchRequest, type WorkspaceGitCommitRequest, type WorkspaceGitPushRequest, type WorkspaceGitReviewMutationRequest, type WorkspaceGitReviewMutationResult, type WorkspaceGitReviewRequest, type WorkspaceGitReviewSnapshot, type WorkspaceGitSummary } from '@shared/workspace/workspaceGitReview'
import { DOCUMENTS_CHANNELS, type DocumentsApi } from '@shared/documents/documentsApi'
import type { WorkspaceFileDiff } from '@shared/workspace/workspaceFileDiff'
import { FILE_ANNOTATION_CHANNELS, type FileAnnotationsApi } from '@shared/workspace/fileAnnotations'
import { DOCUMENT_ANNOTATION_STORAGE_CHANNELS, type DocumentAnnotationStorageApi } from '@shared/documents/documentAnnotationStorage'
import { WORKTREE_CHANNELS, type WorktreeManagementApi } from '@shared/workspace/worktreeManagement'
import { WORKSPACE_GIT_TRUST_CHANNELS, type WorkspaceGitTrustApi } from '@shared/workspace/workspaceGitTrust'
import { PROJECT_MEMORY_CHANNELS, type ProjectMemoryDocumentSnapshot, type ProjectMemoryDocumentWriteRequest, type ProjectMemoryEnabledRequest, type ProjectMemoryFileActionRequest, type ProjectMemorySelector, type ProjectMemoryStatus } from '@shared/workspace/projectMemory'
import { parseWorkspaceContextSummarySnapshot, WORKSPACE_CONTEXT_SUMMARY_CHANNEL, type WorkspaceContextSummaryRequest, type WorkspaceContextSummarySnapshot } from '@shared/workspace/workspaceContextSummary'
import type { WorkspaceCollectionEditApi } from '@shared/workspace/workspaceCollections'
import { CAPABILITY_CHANNELS, type CapabilityCatalogRequest, type CapabilityCatalog, type CapabilitySettings, type CapabilitySettingsEdit } from '@shared/workspace/capabilityPolicy'
import type { WorkspaceBatchOperation, WorkspaceBatchProcessResult, WorkspaceDocumentStructureResult, WorkspaceExternalImportJobStartParams, WorkspaceExternalImportSourceToken, FileEditorPreferences, WorkspaceFileChangeBatch, WorkspaceFileContent, WorkspaceDirectoryListing, WorkspaceDirectoryPage, WorkspaceFileOperationContext, WorkspaceFileRecoveryGroupKey, WorkspaceFileRecoveryGroupRestoreResult, WorkspaceFileRecoveryClearResult, WorkspaceFileRecoveryListResult, WorkspaceKeyframeExtractionResult, WorkspaceKeyframeMode, WorkspaceMediaCompatibilityResult, WorkspaceMediaDiagnostics, WorkspaceMediaTranscodeResult, WorkspacePathCollisionStrategy, WorkspacePathOperationJob, WorkspacePathOperationJobStartParams, WorkspacePathMutationResult, WorkspaceTextFileWindow, WorkspaceTextSearchResult, WorkspaceTextExtractionResult, WorkspaceFileNode } from '@shared/workspace/workspaceFiles'
import type { WorkspaceResourceIndexSnapshot } from '@shared/workspace/workspaceResources'
import { WORKSPACE_OPEN_IN_SYSTEM_CHANNEL, WORKSPACE_USER_FILE_ACTION_CHANNEL, WORKSPACE_REVEAL_IN_SYSTEM_CHANNEL, type WorkspaceSystemPathRequest, type WorkspaceSystemPathResult, type WorkspaceUserFileActionRequest, type WorkspaceUserFileActionResult } from '@shared/workspace/workspaceSystemPath'
import { quoteTerminalShellPaths } from '@shared/terminal/terminalPathQuoting'
import type { SessionWorkContext } from '@shared/workspace/workContext'

export function createWorkspacePreloadApi({ ipcRenderer, webUtils }: PreloadBridgeContext) {
  const fileAnnotationsApi: FileAnnotationsApi<File> = {
    listWorkspaceFileAnnotations: (input) => ipcRenderer.invoke(FILE_ANNOTATION_CHANNELS.list, input),
    readWorkspaceFileAnnotation: (input) => ipcRenderer.invoke(FILE_ANNOTATION_CHANNELS.read, input),
    mutateWorkspaceFileAnnotations: (input) => ipcRenderer.invoke(FILE_ANNOTATION_CHANNELS.mutate, input),
    readWorkspaceFileAnnotationAttachment: (input) => ipcRenderer.invoke(FILE_ANNOTATION_CHANNELS.attachment, input),
    stageWorkspaceFileAnnotationAttachment: async (input, file) => {
      const sourcePath = webUtils.getPathForFile(file)
      return sourcePath ? ipcRenderer.invoke(FILE_ANNOTATION_CHANNELS.stageAttachment, { ...input, sourcePath }) : null
    },
    workspaceFileAnnotationAttachmentDraft: (input) => ipcRenderer.invoke(FILE_ANNOTATION_CHANNELS.attachmentDraft, input),
    saveWorkspaceFileAnnotationAttachment: (input) => ipcRenderer.invoke(FILE_ANNOTATION_CHANNELS.saveAttachment, input),
  }

  const documentAnnotationStorageApi: DocumentAnnotationStorageApi = {
    readWorkspaceDocumentAnnotations: input => ipcRenderer.invoke(DOCUMENT_ANNOTATION_STORAGE_CHANNELS.read, input),
    writeWorkspaceDocumentAnnotations: input => ipcRenderer.invoke(DOCUMENT_ANNOTATION_STORAGE_CHANNELS.write, input),
  }

  const documentsApi: DocumentsApi = {
    documentsPrepare: input => ipcRenderer.invoke(DOCUMENTS_CHANNELS.prepare, input),
    documentsRequest: input => ipcRenderer.invoke(DOCUMENTS_CHANNELS.request, input),
    documentsRelease: input => ipcRenderer.invoke(DOCUMENTS_CHANNELS.release, input),
    onDocumentsChanged: listener => {
      const handle = (_event: Electron.IpcRendererEvent, value: Parameters<typeof listener>[0]) => listener(value)
      ipcRenderer.on(DOCUMENTS_CHANNELS.changed, handle)
      return () => ipcRenderer.removeListener(DOCUMENTS_CHANNELS.changed, handle)
    },
  }

  return {
    ...fileAnnotationsApi,
    ...documentAnnotationStorageApi,
    ...documentsApi,
    readFileBatch: (input: { changeId: string; sessionId: string }): Promise<FileBatchResult> => ipcRenderer.invoke(FILE_BATCH_READ_CHANNEL, input),
    undoFileBatch: (input: { changeId: string; sessionId: string }): Promise<FileBatchResult> => ipcRenderer.invoke(FILE_BATCH_UNDO_CHANNEL, input),
    onFileBatchChanged: (callback: (event: { changeId: string; sessionId: string; result: FileBatchResult }) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, value: { changeId: string; sessionId: string; result: FileBatchResult }) => callback(value)
    ipcRenderer.on(FILE_BATCH_CHANGED_CHANNEL, listener)
    return () => { ipcRenderer.removeListener(FILE_BATCH_CHANGED_CHANNEL, listener) }
  },
    selectFolder: (): Promise<any> =>
    ipcRenderer.invoke('workspace:select-folder'),
    selectAndRegisterWorkspace: (): Promise<RegisteredWorkspaceDirectory | null> =>
    ipcRenderer.invoke('workspace:select-and-register'),
    registerDroppedWorkspace: async (file: File): Promise<RegisteredWorkspaceDirectory | null> => {
    const localPath = typeof webUtils?.getPathForFile === 'function' ? webUtils.getPathForFile(file).trim() : ''
    if (!localPath) return null
    return await ipcRenderer.invoke('workspace:register-dropped', { path: localPath })
  },
    getWorkspaceBranches: (folderPath: string): Promise<string[]> =>
    ipcRenderer.invoke('workspace:get-branches', folderPath),
    getWorkspaceStatus: (folderPath: string): Promise<any> =>
    ipcRenderer.invoke('workspace:get-status', folderPath),
    listWorkspaceFiles: (
    folderPath: string,
    maxDepth = 12,
    context?: WorkspaceFileOperationContext | null,
  ): Promise<any[]> =>
    ipcRenderer.invoke('workspace:list-files', { folderPath, maxDepth, context }),
    readWorkspaceOfficePreview: (
    folderPath: string,
    relativePath: string,
    options: WorkspaceOfficePreviewOptions,
    context?: WorkspaceFileOperationContext | null,
  ): Promise<WorkspaceOfficePreview> => ipcRenderer.invoke(WORKSPACE_OFFICE_PREVIEW_CHANNEL, { folderPath, relativePath, options, context }),
    openWorkbookPreview: (): Promise<string> => ipcRenderer.invoke(WORKBOOK_PREVIEW_OPEN_CHANNEL),
    closeWorkbookPreview: (id: string): Promise<void> => ipcRenderer.invoke(WORKBOOK_PREVIEW_CLOSE_CHANNEL, id),
    cancelWorkspaceOfficePreview: (requestId: string): Promise<void> => ipcRenderer.invoke(WORKSPACE_OFFICE_PREVIEW_CANCEL_CHANNEL, { requestId }),
    readWorkspaceOfficeLayout: (folderPath: string, relativePath: string, options: OfficeLayoutPreviewOptions, context?: WorkspaceFileOperationContext | null): Promise<OfficeLayoutPreview> =>
    ipcRenderer.invoke(WORKSPACE_OFFICE_LAYOUT_CHANNEL, { folderPath, relativePath, options, context }),
    readChatAttachmentOfficeLayout: (source: ChatAttachmentPreviewSource, options: OfficeLayoutPreviewOptions): Promise<OfficeLayoutPreview> =>
    ipcRenderer.invoke(ATTACHMENT_OFFICE_LAYOUT_CHANNEL, { source, options }),
    readChatAttachmentOfficePreview: (source: ChatAttachmentPreviewSource, options: WorkspaceOfficePreviewOptions): Promise<WorkspaceOfficePreview> =>
    ipcRenderer.invoke(CHAT_ATTACHMENT_OFFICE_PREVIEW_CHANNEL, { source, options }),
    readChatStoredAttachmentPreview: (source: ChatAttachmentPreviewSource): Promise<ChatStoredAttachmentPreview> =>
    ipcRenderer.invoke(CHAT_STORED_ATTACHMENT_PREVIEW_CHANNEL, source),
    saveChatStoredAttachment: (source: ChatAttachmentPreviewSource): Promise<{ path: string } | null> =>
    ipcRenderer.invoke(CHAT_STORED_ATTACHMENT_SAVE_CHANNEL, source),
    exportChatAttachments: (items: readonly ChatComposerAttachmentExportItem[]): Promise<ChatComposerAttachmentExportResult | null> =>
    ipcRenderer.invoke(CHAT_COMPOSER_ATTACHMENT_EXPORT_CHANNEL, { items }),
    copyChatAttachmentsToClipboard: (payload: ChatComposerClipboardPayload): Promise<{ ok: true }> =>
    ipcRenderer.invoke(CHAT_COMPOSER_ATTACHMENT_CLIPBOARD_CHANNEL, payload),
    getWorkspaceDocumentContextPreview: (
    folderPath: string,
    context?: WorkspaceFileOperationContext | null,
  ): Promise<any> =>
    ipcRenderer.invoke('workspace:document-context-preview', { folderPath, context }),
    listWorkspaceDirectory: (
    folderPath: string,
    relativePath = '',
    context?: WorkspaceFileOperationContext | null,
  ): Promise<WorkspaceFileNode[]> =>
    ipcRenderer.invoke('workspace:list-directory', { folderPath, relativePath, context }),
    listWorkspaceDirectories: (
    folderPath: string,
    relativePaths: string[],
    context?: WorkspaceFileOperationContext | null,
  ): Promise<WorkspaceDirectoryListing[]> =>
    ipcRenderer.invoke('workspace:list-directories', { folderPath, relativePaths, context }),
    closeWorkspaceDirectoryPage: (cursor: string): Promise<void> => ipcRenderer.invoke('workspace:close-directory-page', cursor),
    listWorkspaceDirectoryPage: (
    folderPath: string,
    relativePath = '',
    cursor?: string | null,
    context?: WorkspaceFileOperationContext | null,
  ): Promise<WorkspaceDirectoryPage> =>
    ipcRenderer.invoke('workspace:list-directory-page', { folderPath, relativePath, cursor, context }),
    watchWorkspaceFiles: (
    folderPath: string,
    context?: WorkspaceFileOperationContext | null,
    watchId?: string,
  ): Promise<{ workspacePath: string; recursive: boolean; watchId?: string }> =>
    ipcRenderer.invoke('workspace:watch-files', { folderPath, context, watchId }),
    unwatchWorkspaceFiles: (
    folderPath: string,
    context?: WorkspaceFileOperationContext | null,
    watchId?: string,
  ): Promise<{ workspacePath: string; stopped: boolean }> =>
    ipcRenderer.invoke('workspace:unwatch-files', { folderPath, context, watchId }),
    onWorkspaceFileChanged: (callback: (batch: WorkspaceFileChangeBatch) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, batch: WorkspaceFileChangeBatch) => callback(batch)
    ipcRenderer.on('workspace:file-changed', handler)
    return () => { ipcRenderer.removeListener('workspace:file-changed', handler) }
  },
    getChatFileMetadata: (source: ChatAttachmentSource, context?: WorkspaceFileOperationContext): Promise<ChatFileMetadata | null> =>
    ipcRenderer.invoke(CHAT_FILE_METADATA_CHANNEL, { folderPath: source.workspacePath, relativePath: source.relativePath, context }),
     openSelectedDeliveredFile: (absolutePath: string): Promise<WorkspaceSystemPathResult> =>
     ipcRenderer.invoke(SELECT_DELIVERED_FILE_CHANNEL, { absolutePath }),
    captureChatFileAttachment: (source: ChatAttachmentSource, context?: WorkspaceFileOperationContext, retainOriginal = false): Promise<ChatUserTurnDraftAttachment> =>
    ipcRenderer.invoke(CHAT_FILE_CAPTURE_ATTACHMENT_CHANNEL, { folderPath: source.workspacePath, relativePath: source.relativePath, context, ...(retainOriginal ? { retainOriginal } : {}) }),
    captureSelectedChatFile: async (file: File): Promise<ChatUserTurnDraftAttachment | null> => {
    const sourcePath = webUtils.getPathForFile(file)
    return sourcePath ? await ipcRenderer.invoke(CHAT_FILE_CAPTURE_LOCAL_CHANNEL, { sourcePath }) : null
  },
    captureSelectedChatDirectory: async (file: File): Promise<ChatUserTurnDraftQuote | null> => {
    const sourcePath = webUtils.getPathForFile(file)
    return sourcePath ? await ipcRenderer.invoke(CHAT_DIRECTORY_CAPTURE_LOCAL_CHANNEL, { sourcePath }) : null
  },
    selectChatDirectories: (): Promise<ChatUserTurnDraftQuote[]> =>
    ipcRenderer.invoke(CHAT_SELECT_DIRECTORIES_CHANNEL),
    captureWorkspaceDirectoryQuote: (source: ChatAttachmentSource, context?: WorkspaceFileOperationContext): Promise<ChatUserTurnDraftQuote> =>
    ipcRenderer.invoke(CHAT_WORKSPACE_DIRECTORY_QUOTE_CHANNEL, { folderPath: source.workspacePath, relativePath: source.relativePath, context }),
    readWorkspaceScene: (folderPath: string, relativePath: string, context?: WorkspaceFileOperationContext | null, revision?: string):
      Promise<import('@shared/workspace/scenePreview').ScenePacket> =>
      ipcRenderer.invoke('workspace:read-scene', { folderPath, relativePath, context, revision }),
    readWorkspaceFile: (
    folderPath: string,
    relativePath: string,
    context?: WorkspaceFileOperationContext | null,
    fullText?: boolean,
     revision?: string,
  ): Promise<WorkspaceFileContent> =>
     ipcRenderer.invoke('workspace:read-file', { folderPath, relativePath, context, fullText, ...(revision ? { revision } : {}) }),
    readWorkspaceTextWindow: (
    folderPath: string,
    relativePath: string,
    options?: { startLine?: number; maxLines?: number },
    context?: WorkspaceFileOperationContext | null,
  ): Promise<WorkspaceTextFileWindow> =>
    ipcRenderer.invoke('workspace:read-text-window', {
      folderPath,
      relativePath,
      startLine: options?.startLine,
      maxLines: options?.maxLines,
      context,
    }),
    searchWorkspaceTextFile: (
    folderPath: string,
    relativePath: string,
    query: string,
    options?: { maxMatches?: number },
    context?: WorkspaceFileOperationContext | null,
  ): Promise<WorkspaceTextSearchResult> =>
    ipcRenderer.invoke('workspace:search-text-file', {
      folderPath,
      relativePath,
      query,
      maxMatches: options?.maxMatches,
      context,
    }),
    probeWorkspaceMedia: (
    folderPath: string,
    relativePath: string,
    context?: WorkspaceFileOperationContext | null,
  ): Promise<WorkspaceMediaDiagnostics | null> =>
    ipcRenderer.invoke('workspace:probe-media', { folderPath, relativePath, context }),
    transcribeWorkspaceMedia: (
    folderPath: string,
    relativePath: string,
    context?: WorkspaceFileOperationContext | null,
  ): Promise<WorkspaceTextExtractionResult> =>
    ipcRenderer.invoke('workspace:transcribe-media', { folderPath, relativePath, context }),
    extractWorkspaceOcrText: (
    folderPath: string,
    relativePath: string,
    context?: WorkspaceFileOperationContext | null,
  ): Promise<WorkspaceTextExtractionResult> =>
    ipcRenderer.invoke('workspace:extract-ocr-text', { folderPath, relativePath, context }),
    extractWorkspaceKeyframes: (
    folderPath: string,
    relativePath: string,
    mode: WorkspaceKeyframeMode = 'scene',
    intervalSeconds?: number,
    context?: WorkspaceFileOperationContext | null,
  ): Promise<WorkspaceKeyframeExtractionResult> =>
    ipcRenderer.invoke('workspace:extract-keyframes', { folderPath, relativePath, mode, intervalSeconds, context }),
    convertWorkspaceDocumentStructure: (
    folderPath: string,
    relativePath: string,
    context?: WorkspaceFileOperationContext | null,
  ): Promise<WorkspaceDocumentStructureResult> =>
    ipcRenderer.invoke('workspace:convert-document-structure', { folderPath, relativePath, context }),
    batchProcessWorkspaceFiles: (
    folderPath: string,
    relativePaths: string[],
    operation: WorkspaceBatchOperation,
    options?: {
      keyframeMode?: WorkspaceKeyframeMode
      intervalSeconds?: number
    },
    context?: WorkspaceFileOperationContext | null,
  ): Promise<WorkspaceBatchProcessResult> =>
    ipcRenderer.invoke('workspace:batch-process', {
      folderPath,
      relativePaths,
      operation,
      keyframeMode: options?.keyframeMode,
      intervalSeconds: options?.intervalSeconds,
      context,
    }),
    getWorkspaceResourceIndex: (
    folderPath: string,
    relativePath: string,
    context?: WorkspaceFileOperationContext | null,
  ): Promise<WorkspaceResourceIndexSnapshot> =>
    ipcRenderer.invoke('workspace:get-resource-index', { folderPath, relativePath, context }),
    cancelWorkspaceMediaEdit: (requestId: string): Promise<void> =>
      ipcRenderer.invoke('workspace:cancel-media-edit', { requestId }),
    editWorkspaceMediaCopy: (folderPath: string, relativePath: string, edit: import('@shared/workspace/mediaEdit').WorkspaceMediaEdit, requestId: string,
      context?: WorkspaceFileOperationContext | null): Promise<WorkspaceMediaTranscodeResult> =>
      ipcRenderer.invoke('workspace:edit-media-copy', { folderPath, relativePath, edit, requestId, context }),
    transcodeWorkspaceMediaCompatibleCopy: (
    folderPath: string,
    relativePath: string,
    context?: WorkspaceFileOperationContext | null,
  ): Promise<WorkspaceMediaTranscodeResult> =>
    ipcRenderer.invoke('workspace:transcode-media-compatible-copy', { folderPath, relativePath, context }),
    ensureWorkspaceMediaCompatible: (
    folderPath: string,
    relativePath: string,
    dryRun = false,
    context?: WorkspaceFileOperationContext | null,
  ): Promise<WorkspaceMediaCompatibilityResult> =>
    ipcRenderer.invoke('workspace:ensure-media-compatible', { folderPath, relativePath, dryRun, context }),
    writeWorkspaceFile: (
    folderPath: string,
    relativePath: string,
    content: string,
    expectedLastModifiedAt?: number | null,
    context?: WorkspaceFileOperationContext | null,
  ): Promise<WorkspaceFileContent> =>
    ipcRenderer.invoke('workspace:write-file', { folderPath, relativePath, content, expectedLastModifiedAt, context }),
    createWorkspaceFile: (
    folderPath: string,
    relativePath: string,
    content = '',
    context?: WorkspaceFileOperationContext | null,
    collisionStrategy?: WorkspacePathCollisionStrategy,
  ): Promise<WorkspacePathMutationResult> =>
    ipcRenderer.invoke('workspace:create-file', { folderPath, relativePath, content, context, collisionStrategy }),
    createWorkspaceFolder: (
    folderPath: string,
    relativePath: string,
    context?: WorkspaceFileOperationContext | null,
    collisionStrategy?: WorkspacePathCollisionStrategy,
  ): Promise<WorkspacePathMutationResult> =>
    ipcRenderer.invoke('workspace:create-folder', { folderPath, relativePath, context, collisionStrategy }),
    renameWorkspaceEntry: (
    folderPath: string,
    relativePath: string,
    nextName: string,
    context?: WorkspaceFileOperationContext | null,
    collisionStrategy?: WorkspacePathCollisionStrategy,
  ): Promise<WorkspacePathMutationResult> =>
    ipcRenderer.invoke('workspace:rename-entry', { folderPath, relativePath, nextName, context, collisionStrategy }),
    deleteWorkspaceEntry: (
    folderPath: string,
    relativePath: string,
    permanent = false,
    context?: WorkspaceFileOperationContext | null,
  ): Promise<WorkspacePathMutationResult> =>
    ipcRenderer.invoke('workspace:delete-entry', { folderPath, relativePath, permanent, context }),
    moveWorkspaceEntry: (
    folderPath: string,
    relativePath: string,
    targetParentPath: string,
    nextName?: string,
    context?: WorkspaceFileOperationContext | null,
    collisionStrategy?: WorkspacePathCollisionStrategy,
  ): Promise<WorkspacePathMutationResult> =>
    ipcRenderer.invoke('workspace:move-entry', { folderPath, relativePath, targetParentPath, nextName, context, collisionStrategy }),
    copyWorkspaceEntry: (
    folderPath: string,
    relativePath: string,
    targetParentPath: string,
    nextName?: string,
    context?: WorkspaceFileOperationContext | null,
    collisionStrategy?: WorkspacePathCollisionStrategy,
  ): Promise<WorkspacePathMutationResult> =>
    ipcRenderer.invoke('workspace:copy-entry', { folderPath, relativePath, targetParentPath, nextName, context, collisionStrategy }),
    startWorkspacePathOperationJob: (
    params: WorkspacePathOperationJobStartParams,
  ): Promise<WorkspacePathOperationJob> =>
    ipcRenderer.invoke('workspace:path-operation:start', params),
    startWorkspaceExternalImportJob: (
    params: WorkspaceExternalImportJobStartParams,
  ): Promise<WorkspacePathOperationJob> =>
    ipcRenderer.invoke('workspace:external-import:start', params),
    getWorkspacePathOperationJob: (
    jobId: string,
    folderPath: string,
    context?: WorkspaceFileOperationContext | null,
  ): Promise<WorkspacePathOperationJob | null> =>
    ipcRenderer.invoke('workspace:path-operation:get', { jobId, folderPath, context }),
    listWorkspacePathOperationJobs: (
    folderPath: string,
    context?: WorkspaceFileOperationContext | null,
  ): Promise<WorkspacePathOperationJob[]> =>
    ipcRenderer.invoke('workspace:path-operation:list', { folderPath, context }),
    cancelWorkspacePathOperationJob: (
    jobId: string,
    folderPath: string,
    context?: WorkspaceFileOperationContext | null,
  ): Promise<WorkspacePathOperationJob | null> =>
    ipcRenderer.invoke('workspace:path-operation:cancel', { jobId, folderPath, context }),
    registerDroppedFileImportSource: async (file: File): Promise<WorkspaceExternalImportSourceToken | null> => {
    const sourcePath = webUtils.getPathForFile(file)
    if (!sourcePath) return null
    return await ipcRenderer.invoke('workspace:external-import:register-drop', { sourcePath })
  },
    formatDroppedTerminalPaths: (files: readonly File[], shellId?: string | null): string => {
    const paths = files.map((file) => webUtils.getPathForFile(file)).filter((value): value is string => Boolean(value))
    return quoteTerminalShellPaths(paths, shellId)
  },
    selectWorkspaceExternalImportSource: (): Promise<WorkspaceExternalImportSourceToken | null> =>
    ipcRenderer.invoke('workspace:external-import:select-source'),
    listWorkspaceFileRecovery: (
    folderPath: string,
    context?: WorkspaceFileOperationContext | null,
  ): Promise<WorkspaceFileRecoveryListResult> =>
    ipcRenderer.invoke('workspace:file-recovery:list', { folderPath, context }),
    clearWorkspaceFileRecovery: (
    folderPath: string,
    context?: WorkspaceFileOperationContext | null,
  ): Promise<WorkspaceFileRecoveryClearResult> =>
    ipcRenderer.invoke('workspace:file-recovery:clear', { folderPath, context }),
    readWorkspaceCollections: (): Promise<WorkspaceCollectionsSnapshot> => ipcRenderer.invoke(WORKSPACE_COLLECTION_CHANNELS.read),
    readWorkspaceCapabilities: (input: CapabilityCatalogRequest): Promise<CapabilityCatalog> => ipcRenderer.invoke(CAPABILITY_CHANNELS.catalog, input),
    readCapabilitySettings: (): Promise<CapabilitySettings> => ipcRenderer.invoke(CAPABILITY_CHANNELS.read),
    saveCapabilitySettings: (input: CapabilitySettingsEdit): Promise<CapabilitySettings> => ipcRenderer.invoke(CAPABILITY_CHANNELS.save, input),
    beginWorkspaceCollectionEdit: (() => ipcRenderer.invoke(WORKSPACE_COLLECTION_CHANNELS.beginEdit)) as WorkspaceCollectionEditApi['beginWorkspaceCollectionEdit'],
    selectWorkspaceCollectionPath: ((input) => ipcRenderer.invoke(WORKSPACE_COLLECTION_CHANNELS.selectPath, input)) as WorkspaceCollectionEditApi['selectWorkspaceCollectionPath'],
    registerDroppedWorkspaceCollectionPath: (async ({ editId, file }) => {
    const localPath = typeof webUtils?.getPathForFile === 'function' ? webUtils.getPathForFile(file).trim() : ''
    if (!localPath) return null
    return await ipcRenderer.invoke(WORKSPACE_COLLECTION_CHANNELS.registerDroppedPath, { editId, path: localPath })
  }) as NonNullable<WorkspaceCollectionEditApi['registerDroppedWorkspaceCollectionPath']>,
    cancelWorkspaceCollectionEdit: ((input) => ipcRenderer.invoke(WORKSPACE_COLLECTION_CHANNELS.cancelEdit, input)) as WorkspaceCollectionEditApi['cancelWorkspaceCollectionEdit'],
    commitWorkspaceCollectionEdit: ((input) => ipcRenderer.invoke(WORKSPACE_COLLECTION_CHANNELS.commitEdit, input)) as WorkspaceCollectionEditApi['commitWorkspaceCollectionEdit'],
    readWorkspaceWorktrees: ((input) => ipcRenderer.invoke(WORKTREE_CHANNELS.read, input)) as WorktreeManagementApi['readWorkspaceWorktrees'],
    readWorkspaceGitTrust: ((input) => ipcRenderer.invoke(WORKSPACE_GIT_TRUST_CHANNELS.read, input)) as WorkspaceGitTrustApi['readWorkspaceGitTrust'],
    prepareWorkspaceGitTrust: ((input) => ipcRenderer.invoke(WORKSPACE_GIT_TRUST_CHANNELS.prepare, input)) as WorkspaceGitTrustApi['prepareWorkspaceGitTrust'],
    getWorktreePreferences: (() => ipcRenderer.invoke(WORKTREE_CHANNELS.preferences)) as WorktreeManagementApi['getWorktreePreferences'],
    openWorktreeConfiguration: (() => ipcRenderer.invoke(WORKTREE_CHANNELS.openConfiguration)) as WorktreeManagementApi['openWorktreeConfiguration'],
    setWorktreePreferences: ((input) => ipcRenderer.invoke(WORKTREE_CHANNELS.savePreferences, input)) as WorktreeManagementApi['setWorktreePreferences'],
    createWorkspaceWorktree: ((input) => ipcRenderer.invoke(WORKTREE_CHANNELS.create, input)) as WorktreeManagementApi['createWorkspaceWorktree'],
    removeWorkspaceWorktree: ((input) => ipcRenderer.invoke(WORKTREE_CHANNELS.remove, input)) as WorktreeManagementApi['removeWorkspaceWorktree'],
    restoreWorktreeSnapshot: ((input) => ipcRenderer.invoke(WORKTREE_CHANNELS.restore, input)) as WorktreeManagementApi['restoreWorktreeSnapshot'],
    onWorktreesChanged: ((callback) => { const listener = () => callback(); ipcRenderer.on(WORKTREE_CHANNELS.changed, listener); return () => { ipcRenderer.removeListener(WORKTREE_CHANNELS.changed, listener) } }) as WorktreeManagementApi['onWorktreesChanged'],
    saveWorkspaceCollection: (input: WorkspaceCollectionUpdate): Promise<WorkspaceCollectionsSnapshot> => ipcRenderer.invoke(WORKSPACE_COLLECTION_CHANNELS.save, input),
    deleteWorkspaceCollection: (input: { id: string }): Promise<WorkspaceCollectionDeleteResult> => ipcRenderer.invoke(WORKSPACE_COLLECTION_CHANNELS.delete, input),
    onWorkspaceCollectionsChanged: (callback: (snapshot: WorkspaceCollectionsSnapshot) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, snapshot: WorkspaceCollectionsSnapshot) => callback(snapshot)
    ipcRenderer.on(WORKSPACE_COLLECTION_CHANNELS.changed, listener)
    return () => ipcRenderer.removeListener(WORKSPACE_COLLECTION_CHANNELS.changed, listener)
  },
    deleteWorkspaceFileRecovery: (
    folderPath: string,
    recoveryIds: readonly string[],
    context?: WorkspaceFileOperationContext | null,
  ): Promise<WorkspaceFileRecoveryClearResult> =>
    ipcRenderer.invoke('workspace:file-recovery:delete', { folderPath, recoveryIds, context }),
    restoreWorkspaceFileRecovery: (
    folderPath: string,
    recoveryId: string,
    collisionStrategy?: WorkspacePathCollisionStrategy,
    context?: WorkspaceFileOperationContext | null,
  ): Promise<WorkspacePathMutationResult> =>
    ipcRenderer.invoke('workspace:file-recovery:restore', { folderPath, recoveryId, collisionStrategy, context }),
    redoWorkspaceFileRecovery: (
    folderPath: string,
    recoveryId: string,
    collisionStrategy?: WorkspacePathCollisionStrategy,
    context?: WorkspaceFileOperationContext | null,
  ): Promise<WorkspacePathMutationResult> =>
    ipcRenderer.invoke('workspace:file-recovery:redo', { folderPath, recoveryId, collisionStrategy, context }),
    restoreWorkspaceFileRecoveryGroup: (
    folderPath: string,
    groupId: string,
    groupKey: WorkspaceFileRecoveryGroupKey = 'toolCallId',
    collisionStrategy?: WorkspacePathCollisionStrategy,
    context?: WorkspaceFileOperationContext | null,
  ): Promise<WorkspaceFileRecoveryGroupRestoreResult> =>
    ipcRenderer.invoke('workspace:file-recovery:restore-group', { folderPath, groupId, groupKey, collisionStrategy, context }),
    getWorkspaceFileDiff: (
    folderPath: string,
    relativePath: string,
    context?: WorkspaceFileOperationContext | null,
  ): Promise<WorkspaceFileDiff> =>
    ipcRenderer.invoke('workspace:get-file-diff', { folderPath, relativePath, context }),
    getWorkspaceGitReview: async (request: WorkspaceGitReviewRequest): Promise<WorkspaceGitReviewSnapshot> => {
    const result = await ipcRenderer.invoke(WORKSPACE_GIT_REVIEW_CHANNEL, request) as WorkspaceGitReadChannelResult<WorkspaceGitReviewSnapshot>
    if (isWorkspaceGitNotRepositoryResult(result)) throw new Error(WORKSPACE_NOT_A_GIT_REPOSITORY)
    return result
  },
    getWorkspaceGitSummary: async (request: WorkspaceGitReviewRequest): Promise<WorkspaceGitSummary> => {
    const result = await ipcRenderer.invoke(WORKSPACE_GIT_SUMMARY_CHANNEL, request) as WorkspaceGitReadChannelResult<WorkspaceGitSummary>
    if (isWorkspaceGitNotRepositoryResult(result)) throw new Error(WORKSPACE_NOT_A_GIT_REPOSITORY)
    return result
  },
    mutateWorkspaceGitReview: (request: WorkspaceGitReviewMutationRequest): Promise<WorkspaceGitReviewMutationResult> => ipcRenderer.invoke(WORKSPACE_GIT_REVIEW_MUTATE_CHANNEL, request),
    commitWorkspaceGitReview: (request: WorkspaceGitCommitRequest): Promise<WorkspaceGitReviewMutationResult> => ipcRenderer.invoke(WORKSPACE_GIT_COMMIT_CHANNEL, request),
    pushWorkspaceGitReview: (request: WorkspaceGitPushRequest): Promise<WorkspaceGitReviewMutationResult> => ipcRenderer.invoke(WORKSPACE_GIT_PUSH_CHANNEL, request),
    getWorkspaceGitSyncState: async (request: WorkspaceGitReviewRequest): Promise<WorkspaceGitSyncState> => {
    const result = await ipcRenderer.invoke(WORKSPACE_GIT_SYNC_STATE_CHANNEL, request) as WorkspaceGitReadChannelResult<WorkspaceGitSyncState>
    if (isWorkspaceGitNotRepositoryResult(result)) throw new Error(WORKSPACE_NOT_A_GIT_REPOSITORY)
    return result
  },
    synchronizeWorkspaceGit: (request: WorkspaceGitSyncRequest): Promise<WorkspaceGitSyncResult> => ipcRenderer.invoke(WORKSPACE_GIT_SYNC_CHANNEL, request),
    listWorkspaceChangedFiles: (
    folderPath: string,
    context?: WorkspaceFileOperationContext | null,
  ): Promise<any[]> =>
    ipcRenderer.invoke('workspace:list-changed-files', { folderPath, context }),
    ensureSessionWorktree: (params: {
    folderPath: string
    sessionId: string
    workspaceId?: string | null
  }): Promise<any> =>
    ipcRenderer.invoke('workspace:ensure-session-worktree', params),
    switchWorkspaceBranch: (folderPath: string, branch: string): Promise<any> =>
    ipcRenderer.invoke('workspace:switch-branch', { folderPath, branch }),
    createWorkspaceBranch: (payload: WorkspaceGitCreateBranchRequest): Promise<WorkspaceGitBranchMutationResult> =>
    ipcRenderer.invoke(WORKSPACE_GIT_CREATE_BRANCH_CHANNEL, payload),
    detectWorkspace: (folderPath: string): Promise<any> =>
    ipcRenderer.invoke('workspace:detect-git', folderPath),
    loadWorkspaces: (): Promise<any[]> =>
    ipcRenderer.invoke('workspace:list'),
    readProjectMemory: (input: ProjectMemorySelector): Promise<ProjectMemoryStatus> => ipcRenderer.invoke(PROJECT_MEMORY_CHANNELS.read, input),
    setProjectMemoryEnabled: (input: ProjectMemoryEnabledRequest): Promise<ProjectMemoryStatus> => ipcRenderer.invoke(PROJECT_MEMORY_CHANNELS.setEnabled, input),
    createProjectMemory: (input: ProjectMemorySelector): Promise<ProjectMemoryStatus> => ipcRenderer.invoke(PROJECT_MEMORY_CHANNELS.create, input),
    readProjectMemoryDocument: (input: ProjectMemorySelector): Promise<ProjectMemoryDocumentSnapshot> => ipcRenderer.invoke(PROJECT_MEMORY_CHANNELS.readDocument, input),
    writeProjectMemoryDocument: (input: ProjectMemoryDocumentWriteRequest): Promise<ProjectMemoryDocumentSnapshot> => ipcRenderer.invoke(PROJECT_MEMORY_CHANNELS.writeDocument, input),
    projectMemoryFileAction: (input: ProjectMemoryFileActionRequest): Promise<WorkspaceUserFileActionResult> => ipcRenderer.invoke(PROJECT_MEMORY_CHANNELS.fileAction, input),
    readWorkspaceContextSummary: async (input: WorkspaceContextSummaryRequest): Promise<WorkspaceContextSummarySnapshot> =>
      parseWorkspaceContextSummarySnapshot(await ipcRenderer.invoke(WORKSPACE_CONTEXT_SUMMARY_CHANNEL, input) as unknown),
    activateWorkspace: (workspaceId: string | null): Promise<any> =>
    ipcRenderer.invoke('workspace:activate', { workspaceId }),
    removeWorkspace: (workspaceId: string): Promise<any[]> =>
    ipcRenderer.invoke('workspace:remove', { workspaceId }),
    ensureDefaultLocalWorkspace: (payload?: { force?: boolean }): Promise<any> =>
    ipcRenderer.invoke('workspace:ensure-default-local', payload),
    getDefaultLocalSpaceInfo: (): Promise<any> =>
    ipcRenderer.invoke('workspace:local-space:get'),
    selectDefaultLocalSpaceRoot: (): Promise<WorkspaceExternalImportSourceToken | null> =>
    ipcRenderer.invoke('workspace:local-space:select-root'),
    updateDefaultLocalSpace: (payload: {
    rootSelectorToken?: string
    rootWorkspaceId?: string
    defaultWorkspaceId?: string | null
    defaultWorkspaceHidden?: boolean
  }): Promise<any> =>
    ipcRenderer.invoke('workspace:local-space:update', payload),
    resolveWorkspaceWorkContext: (workspace: {
    id: string
    name: string
    path: string
    branch: string
  }): Promise<SessionWorkContext> =>
    ipcRenderer.invoke('workspace:resolve-work-context', workspace),
    saveWorkspaces: (workspaces: any[]): Promise<void> =>
    ipcRenderer.invoke('workspace:save', workspaces),
    getFileEditorPreferences: (): Promise<FileEditorPreferences> =>
    ipcRenderer.invoke('workspace:file-editor-preferences:get'),
    setFileEditorPreferences: (preferences: FileEditorPreferences): Promise<FileEditorPreferences> =>
    ipcRenderer.invoke('workspace:file-editor-preferences:set', preferences),
    getFileExplorerExpandedPaths: (
    folderPath: string,
    context?: WorkspaceFileOperationContext | null,
  ): Promise<string[]> =>
    ipcRenderer.invoke('workspace:file-explorer-expanded-paths:get', { folderPath, context }),
    setFileExplorerExpandedPaths: (
    folderPath: string,
    expandedPaths: string[],
    context?: WorkspaceFileOperationContext | null,
  ): Promise<string[]> =>
    ipcRenderer.invoke('workspace:file-explorer-expanded-paths:set', { folderPath, expandedPaths, context }),
    getFileExplorerPinnedPaths: (
    folderPath: string,
    context?: WorkspaceFileOperationContext | null,
  ): Promise<string[]> =>
    ipcRenderer.invoke('workspace:file-explorer-pinned-paths:get', { folderPath, context }),
    setFileExplorerPinnedPaths: (
    folderPath: string,
    pinnedPaths: string[],
    context?: WorkspaceFileOperationContext | null,
  ): Promise<string[]> =>
    ipcRenderer.invoke('workspace:file-explorer-pinned-paths:set', { folderPath, pinnedPaths, context }),
    revealPathInSystem: (request: WorkspaceSystemPathRequest): Promise<WorkspaceSystemPathResult> =>
    ipcRenderer.invoke(WORKSPACE_REVEAL_IN_SYSTEM_CHANNEL, request),
    openPathInSystem: (request: WorkspaceSystemPathRequest): Promise<WorkspaceSystemPathResult> =>
    ipcRenderer.invoke(WORKSPACE_OPEN_IN_SYSTEM_CHANNEL, request),
    workspaceUserFileAction: (request: WorkspaceUserFileActionRequest): Promise<WorkspaceUserFileActionResult> =>
    ipcRenderer.invoke(WORKSPACE_USER_FILE_ACTION_CHANNEL, request),
  }
}
