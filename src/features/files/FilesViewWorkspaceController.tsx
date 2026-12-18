// SPDX-License-Identifier: MPL-2.0
/** Workspace loading, file state, watches, drafts, and explorer preference controller. */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { GitBranch } from 'lucide-react'
import { useWorkbenchStore, type Workspace } from '@/store'
import type { SessionFocusState } from '@/app/workbenchStoreTypes'
import { useI18n } from '@/i18n/I18nProvider'
import { frontendErrorTranslationKey } from '@/features/frontend-api/frontendErrorPresentation'
import type { FileViewerMetaItem } from '@/features/files/components/FileViewerFrame'
import { buildSessionOpenKindKey, normalizeFileEditorPreferences, resolveFileOpenPreference } from '@/features/files/fileEditorPreferences'
import { createWorkspaceFileResource, listFileOpenStrategies, resolveFileOpenStrategy } from '@/features/files/fileOpenRegistry'
import type { FileEditorPreferences, WorkspaceExternalImportJobStartParams, WorkspaceFileContent, WorkspaceFileChangeBatch, WorkspaceFileOpenKind, WorkspaceFileOperationContext, WorkspaceFileRecoveryRecord, WorkspaceFileResource, WorkspacePathOperationJob, WorkspacePathOperationJobStartParams, WorkspacePathMutationResult } from '@shared/workspace/workspaceFiles'
import { buildWorkspaceFileOperationContext } from '@/lib/workspaceFileOperationContext'
import { resolveFileWorkspace } from '@/features/files/fileWorkspace'
import { resolveWorkspaceDisplayLabel, resolveWorkspaceProjectContext } from '@/features/workspace/workspaceDisplayNames'
import { useHbsWorkspaceRegistrationActionsV1 } from '@hongbaoshu/frontend-api/experimental'
import type { MonacoCodePaneController } from '@/features/files/components/MonacoCodePane'
import { deriveWorksurfaceTree, findFirstFilePath, resolveSelectableFilePath, sortFileTreeByPinnedPaths, treeContainsPath, type FileNode } from './components/fileTree'
import { selectWorkspaceAcrossSurfaces } from '@/features/workspace/workspaceSurfaceSync'
import { MAX_INCREMENTAL_WORKSPACE_WATCH_DIRECTORIES, applyWorkspaceDirectoryListings, planWorkspaceDirectoryRefresh, readWorkspaceDirectoryListings } from '@/features/workspace/workspaceTreeRefresh'
import { buildFilesDraftOwnerScope, buildOwnedWorkspaceDraftKey, applyFilesSaveOutcome, createFilesAsyncOperationCoordinator } from './filesDraftLifecycle'
import { useFilesDraftStorage } from './filesDraftStorage'
import { runFilesWorkspaceConnection } from './filesWorkspaceConnection'
import {
  buildWorkspaceImageCacheKey,
  getCachedWorkspaceImagePreview,
  invalidateWorkspaceImagePreview,
  seedWorkspaceImagePreviewCache,
} from '@/features/chat/attachments/workspaceImagePreviewCache'

import * as filesViewSupport from './filesViewSupport'
import type { FileOperationHistoryEntry, FileRecoveryGroupEntry, FilesMenuActionItem } from './filesViewSupport'
const { areStringListsEqual, buildAbsoluteWorkspaceEntryPath, findFileTreeNode, findFirstFolderPath, formatFileRecoveryTime, getAncestorFolderPaths, getEntryBasename, getParentFolderPath, isEditableKeyboardTarget, isSameOrDescendantPath, isWritableTextEncoding, mergeDirectoryChildren, normalizeExpandedFolderPaths, normalizePinnedFilePaths, normalizeTreePath, normalizeWorkspacePathForCompare, remapPathForMutation, remapWorkspaceDraftRecords, removeWorkspaceDraftRecordsUnderPath, resolveWorkspaceMutationErrorMessage, terminalPathOperationJobStatuses, unwrapRemoteErrorMessage } = filesViewSupport

const EMPTY_SESSION_FOCUS: SessionFocusState = { path: null }

export function useFilesViewWorkspaceController({ embedded = false, browseWorkspace }: { embedded?: boolean; browseWorkspace?: Workspace | null } = {}) {
  const { t } = useI18n()
  const navigate = useNavigate()
  const workspaceRegistrationActions = useHbsWorkspaceRegistrationActionsV1()
  const currentSessionId = useWorkbenchStore((s) => s.currentSessionId)
  const workspaces = useWorkbenchStore((s) => s.workspaces)
  const currentWorkspace = useWorkbenchStore((s) => s.currentWorkspace)
  const sessionWorktrees = useWorkbenchStore((s) => s.sessionWorktrees)
  const storedWorksurface = useWorkbenchStore((s) => s.filesWorksurface)
  const effectiveWorkspace = browseWorkspace !== undefined ? browseWorkspace : resolveFileWorkspace({ currentWorkspace, workspaces, sessionWorktrees, filesWorksurface: storedWorksurface }, embedded ? storedWorksurface.workspacePath : undefined)
  // A relative file path from another browsing root must never be read in this root.
  const filesWorksurface = useMemo(() => embedded && browseWorkspace !== undefined && storedWorksurface.workspacePath
    && normalizeWorkspacePathForCompare(storedWorksurface.workspacePath) !== normalizeWorkspacePathForCompare(effectiveWorkspace?.path ?? '')
    ? { ...storedWorksurface, selectedPath: '', startLine: undefined, endLine: undefined, annotationId: undefined }
    : storedWorksurface, [embedded, browseWorkspace, storedWorksurface, effectiveWorkspace?.path])
  const useWorktree = useWorkbenchStore((s) => s.useWorktree)
  const execEnvironment = useWorkbenchStore((s) => s.execEnvironment)
  const setCurrentWorkspace = useWorkbenchStore((s) => s.setCurrentWorkspace)
  const setWorkspaces = useWorkbenchStore((s) => s.setWorkspaces)
  const openStandaloneFile = useWorkbenchStore((s) => s.openFileInWorksurface)
  const openFileInWorksurface = useCallback<typeof openStandaloneFile>((path, source, focus) => {
    if (embedded) useWorkbenchStore.setState((state) => ({ filesWorksurface: { ...state.filesWorksurface, directPath: undefined, editor: undefined, workspacePath: effectiveWorkspace?.path, selectedPath: path, source, ...focus, openedAt: Date.now() } }))
    else openStandaloneFile(path, source, focus)
  }, [embedded, openStandaloneFile, effectiveWorkspace?.path])
  const sessionFocus = useWorkbenchStore((s) => !embedded && effectiveWorkspace === currentWorkspace ? s.sessionFocus : EMPTY_SESSION_FOCUS)
  const updateSessionFocus = useWorkbenchStore((s) => s.setSessionFocus)
  const setSessionFocus = useCallback<typeof updateSessionFocus>((focus) => {
    const current = useWorkbenchStore.getState().currentWorkspace
    if (effectiveWorkspace && current?.id === effectiveWorkspace.id && current.path === effectiveWorkspace.path) updateSessionFocus(focus)
  }, [effectiveWorkspace, updateSessionFocus])
  const setActiveView = useWorkbenchStore((s) => s.setActiveView)
  const addToast = useWorkbenchStore((s) => s.addToast)
  const [selectedFile, setSelectedFile] = useState<string>('')
  const [fileTree, setFileTree] = useState<FileNode[]>([])
  const [workspaceBootstrapping, setWorkspaceBootstrapping] = useState(false)
  const [workspaceBootstrapError, setWorkspaceBootstrapError] = useState<string | null>(null)
  const [, setTreeLoading] = useState(false)
  const [treeError, setTreeError] = useState<string | null>(null)
  const [fileData, setFileData] = useState<WorkspaceFileResource | null>(null)
  const [fileLoading, setFileLoading] = useState(false)
  const [fileError, setFileError] = useState<string | null>(null)
  const rootKey = normalizeWorkspacePathForCompare(effectiveWorkspace?.path ?? '')
  const [viewRootKey, setViewRootKey] = useState(rootKey)
  const lastRequestedReadKeyRef = useRef<string | null>(null)
  if (viewRootKey !== rootKey) {
    // Drop only the old root's live projection. Drafts remain in their existing owner-scoped map.
    lastRequestedReadKeyRef.current = null
    setViewRootKey(rootKey); setSelectedFile(''); setFileTree([]); setFileData(null); setFileError(null)
  }
  const { drafts: unsavedDrafts, unavailable: draftStorageUnavailable, update: setUnsavedDrafts, canLeaveDraft } = useFilesDraftStorage()
  useEffect(() => {
    if (draftStorageUnavailable) addToast({ type: 'warning', message: t('filesView.fileActions.draftStorageUnavailable') })
  }, [addToast, draftStorageUnavailable, t])
  const [fileBaselineContents, setFileBaselineContents] = useState<Record<string, string>>({})
  const [undoAvailabilityByPath, setUndoAvailabilityByPath] = useState<Record<string, boolean>>({})
  const [expandedFolderPaths, setExpandedFolderPaths] = useState<string[]>([])
  const [pinnedFilePaths, setPinnedFilePaths] = useState<string[]>([])
  const [selectedExplorerPaths, setSelectedExplorerPaths] = useState<string[]>([])
  const [fileOperationHistory, setFileOperationHistory] = useState<FileOperationHistoryEntry[]>([])
  const [fileRecoveryItems, setFileRecoveryItems] = useState<WorkspaceFileRecoveryRecord[]>([])
  const [pathOperationJobs, setPathOperationJobs] = useState<WorkspacePathOperationJob[]>([])
  const [loadingFolderPaths, setLoadingFolderPaths] = useState<string[]>([])
  const [batchProcessing, setBatchProcessing] = useState(false)
  const [editMenuOpen, setEditMenuOpen] = useState(false)
  const [fileMenuOpen, setFileMenuOpen] = useState(false)
  const [fileEditorPreferences, setFileEditorPreferences] = useState<FileEditorPreferences>({
    associations: {},
    resourceOverrides: {},
  })
  const [sessionOpenKinds, setSessionOpenKinds] = useState<Record<string, WorkspaceFileOpenKind | null>>({})
  const activeWorkspace = effectiveWorkspace
  const activeWorkspacePath = activeWorkspace?.path ?? ''
  const filesDraftOwnerScope = useMemo(() => buildFilesDraftOwnerScope({
    workspaceId: activeWorkspace?.id,
    workspacePath: activeWorkspacePath,
    sessionId: currentSessionId,
  }), [activeWorkspace?.id, activeWorkspacePath, currentSessionId])
  const activeWorkspacePathRef = useRef(activeWorkspacePath)
  const selectedFileRef = useRef(selectedFile)
  const fileTreeRef = useRef(fileTree)
  const filesWorksurfaceRef = useRef(filesWorksurface)
  const sessionFocusRef = useRef(sessionFocus)
  activeWorkspacePathRef.current = activeWorkspacePath
  selectedFileRef.current = selectedFile
  fileTreeRef.current = fileTree
  filesWorksurfaceRef.current = filesWorksurface
  sessionFocusRef.current = sessionFocus
  const workspaceWatchRefreshTimerRef = useRef<number | null>(null)
  const workspaceWatchPendingParentsRef = useRef(new Set<string>())
  const workspaceWatchPendingFullRefreshRef = useRef(false)
  const workspaceWatchPendingSelectedFileRef = useRef<string | null>(null)
  const workspaceWatchInvalidatedDirectoriesRef = useRef(new Set<string>())
  const expandedFolderPathsRef = useRef<string[]>([])
  const loadingFolderPathsRef = useRef(new Set<string>())
  const revealedPathAttemptsRef = useRef(new Set<string>())
  const editMenuRef = useRef<HTMLDivElement | null>(null)
  const fileMenuRef = useRef<HTMLDivElement | null>(null)
  const monacoControllerRef = useRef<MonacoCodePaneController | null>(null)
  const connectWorkspacePendingRef = useRef(false)
  const fileOperationsRef = useRef(createFilesAsyncOperationCoordinator())
  fileOperationsRef.current.activateOwner(filesDraftOwnerScope)
  const selectedSessionOpenKindKey = useMemo(
    () => (selectedFile ? buildSessionOpenKindKey(activeWorkspacePath, selectedFile) : ''),
    [activeWorkspacePath, selectedFile],
  )

  useEffect(() => {
    lastRequestedReadKeyRef.current = null
    setSelectedExplorerPaths([])
    setFileOperationHistory([])
    setFileRecoveryItems([])
    setPathOperationJobs([])
    workspaceWatchInvalidatedDirectoriesRef.current = new Set()
  }, [activeWorkspacePath])

  const handleConnectWorkspace = useCallback(async () => {
    const outcome = await runFilesWorkspaceConnection({
      pending: connectWorkspacePendingRef,
      pickAndRegister: workspaceRegistrationActions?.pickAndRegister ?? null,
      readWorkspaces: () => useWorkbenchStore.getState().workspaces,
      switchWorkspace: (workspace) => selectWorkspaceAcrossSurfaces(workspace, {
        persistSessionPreference: false,
      }),
    })
    if (outcome.status === 'unavailable') {
      addToast({ message: t('filesView.selectWorkspaceUnavailable'), type: 'warning' })
      return
    }
    if (outcome.status === 'pending' || outcome.status === 'cancelled') {
      return
    }
    if (outcome.status === 'failed') {
      addToast({
        message: t('filesView.connectWorkspaceFailed', {
          message: outcome.error
            ? t(frontendErrorTranslationKey(outcome.error.code))
            : t('filesView.selectWorkspaceUnavailable'),
        }),
        type: 'error',
      })
      return
    }
  }, [addToast, t, workspaceRegistrationActions])

  const worksurfaceTree = useMemo(
    () => sortFileTreeByPinnedPaths(
      deriveWorksurfaceTree((activeWorkspacePath ? fileTree : []), [
        filesWorksurface.selectedPath,
        sessionFocus.path,
        selectedFile,
      ]),
      pinnedFilePaths,
    ),
    [activeWorkspacePath, fileTree, filesWorksurface.selectedPath, pinnedFilePaths, selectedFile, sessionFocus.path],
  )
  const viewerHighlightRange = useMemo(
    () => {
      if (filesWorksurface.selectedPath === selectedFile) {
        return {
          startLine: filesWorksurface.startLine,
          endLine: filesWorksurface.endLine,
        }
      }
      if (sessionFocus.path === selectedFile && typeof sessionFocus.startLine === 'number') {
        return {
          startLine: sessionFocus.startLine,
          endLine: sessionFocus.endLine,
        }
      }
      return undefined
    },
    [filesWorksurface.endLine, filesWorksurface.selectedPath, filesWorksurface.startLine, selectedFile, sessionFocus.endLine, sessionFocus.path, sessionFocus.startLine],
  )
  const fileOpenPreference = useMemo(
    () => (fileData ? resolveFileOpenPreference({ file: fileData, preferences: fileEditorPreferences }) : null),
    [fileData, fileEditorPreferences],
  )
  const sessionOpenKind = selectedSessionOpenKindKey ? (sessionOpenKinds[selectedSessionOpenKindKey] ?? null) : null
  const effectivePreferredOpenKind = sessionOpenKind ?? fileOpenPreference?.preferredOpenKind ?? null
  const workspaceFileOperationContext = useMemo<WorkspaceFileOperationContext | null>(
    () => buildWorkspaceFileOperationContext({
      workspace: activeWorkspace,
      workspaceRoot: activeWorkspacePath,
      source: 'files-view',
      bindSession: false,
    }),
    [activeWorkspace?.id, activeWorkspace?.kind, activeWorkspace?.sessionId, activeWorkspacePath],
  )
  const resolveFilesDraftOwnerScope = useCallback((workspacePath: string) => {
    const normalizedPath = normalizeWorkspacePathForCompare(workspacePath)
    const workspace = workspaces.find((candidate) => (
      normalizeWorkspacePathForCompare(candidate.path) === normalizedPath
    ))
    return buildFilesDraftOwnerScope({
      workspaceId: workspace?.id,
      workspacePath,
      sessionId: currentSessionId,
    })
  }, [currentSessionId, workspaces])
  const upsertPathOperationJob = useCallback((job: WorkspacePathOperationJob | null | undefined) => {
    if (!job) {
      return
    }
    setPathOperationJobs((current) => {
      const withoutJob = current.filter((candidate) => candidate.id !== job.id)
      return [job, ...withoutJob]
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
        .slice(0, 8)
    })
    if (terminalPathOperationJobStatuses.has(job.status)) {
      window.setTimeout(() => {
        setPathOperationJobs((current) => current.filter((candidate) => candidate.id !== job.id))
      }, job.status === 'completed' ? 4200 : 9000)
    }
  }, [])
  const waitForPathOperationJob = useCallback(async (jobId: string): Promise<WorkspacePathOperationJob> => {
    const wb = window.workbench
    if (!wb?.getWorkspacePathOperationJob || !activeWorkspacePath) {
      throw new Error(t('filesView.fileActions.unavailable'))
    }

    while (true) {
      const job = await wb.getWorkspacePathOperationJob(
        jobId,
        activeWorkspacePath,
        workspaceFileOperationContext,
      )
      if (!job) {
        throw new Error(t('filesView.operationJobs.notFound'))
      }
      upsertPathOperationJob(job)
      if (terminalPathOperationJobStatuses.has(job.status)) {
        return job
      }
      await new Promise((resolve) => window.setTimeout(resolve, 420))
    }
  }, [activeWorkspacePath, t, upsertPathOperationJob, workspaceFileOperationContext])
  const runWorkspacePathOperationJob = useCallback(async (
    params: WorkspacePathOperationJobStartParams,
  ): Promise<WorkspacePathMutationResult> => {
    const wb = window.workbench
    if (!wb?.startWorkspacePathOperationJob) {
      throw new Error(t('filesView.fileActions.unavailable'))
    }

    const initialJob = await wb.startWorkspacePathOperationJob(params)
    upsertPathOperationJob(initialJob)
    const finalJob = terminalPathOperationJobStatuses.has(initialJob.status)
      ? initialJob
      : await waitForPathOperationJob(initialJob.id)

    if (finalJob.status === 'completed' && finalJob.result) {
      return finalJob.result
    }
    if (finalJob.status === 'cancelled') {
      throw new Error(t('filesView.operationJobs.cancelled'))
    }
    throw new Error(finalJob.error || t('filesView.operationJobs.failedGeneric'))
  }, [t, upsertPathOperationJob, waitForPathOperationJob])
  const runWorkspaceExternalImportJob = useCallback(async (
    params: WorkspaceExternalImportJobStartParams,
  ): Promise<WorkspacePathMutationResult> => {
    const wb = window.workbench
    if (!wb?.startWorkspaceExternalImportJob) {
      throw new Error(t('filesView.fileActions.unavailable'))
    }

    const initialJob = await wb.startWorkspaceExternalImportJob(params)
    upsertPathOperationJob(initialJob)
    const finalJob = terminalPathOperationJobStatuses.has(initialJob.status)
      ? initialJob
      : await waitForPathOperationJob(initialJob.id)

    if (finalJob.status === 'completed' && finalJob.result) {
      return finalJob.result
    }
    if (finalJob.status === 'cancelled') {
      throw new Error(t('filesView.operationJobs.cancelled'))
    }
    throw new Error(finalJob.error || t('filesView.operationJobs.failedGeneric'))
  }, [t, upsertPathOperationJob, waitForPathOperationJob])
  const handleCancelPathOperationJob = useCallback(async (jobId: string) => {
    const wb = window.workbench
    if (!wb?.cancelWorkspacePathOperationJob || !activeWorkspacePath) {
      return
    }
    try {
      upsertPathOperationJob(await wb.cancelWorkspacePathOperationJob(
        jobId,
        activeWorkspacePath,
        workspaceFileOperationContext,
      ))
    } catch (error) {
      addToast({
        message: t('filesView.operationJobs.cancelFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
        type: 'error',
      })
    }
  }, [activeWorkspacePath, addToast, t, upsertPathOperationJob, workspaceFileOperationContext])
  const availableOpenStrategies = useMemo(
    () => (fileData ? listFileOpenStrategies(fileData) : []),
    [fileData],
  )
  const activeOpenStrategy = useMemo(
    () => (fileData ? resolveFileOpenStrategy(fileData, { preferredOpenKind: filesWorksurface.editor && fileData.kind === 'text' && fileData.openKind !== 'markdown' ? 'text' : effectivePreferredOpenKind }) : null),
    [effectivePreferredOpenKind, fileData, filesWorksurface.editor],
  )
  const currentDraftKey = useMemo(
    () => (activeWorkspacePath && selectedFile ? buildOwnedWorkspaceDraftKey(filesDraftOwnerScope, selectedFile) : ''),
    [activeWorkspacePath, filesDraftOwnerScope, selectedFile],
  )
  const currentDraft = currentDraftKey ? (unsavedDrafts[currentDraftKey] ?? null) : null
  const currentFileCanUndo = Boolean(selectedFile && undoAvailabilityByPath[selectedFile])
  const currentFileDirty = Boolean(fileData && currentDraftKey && Object.prototype.hasOwnProperty.call(unsavedDrafts, currentDraftKey))
  const currentFileSupportsEditorSearch = activeOpenStrategy?.viewerId === 'text'
  const currentFileEditable = Boolean(
    fileData
    && activeOpenStrategy?.capabilities.editable
    && fileData.readMode !== 'metadata'
    && isWritableTextEncoding(fileData.encoding),
  )
  const currentFileResource = useMemo(
    () => (fileData && currentDraft !== null
      ? {
          ...fileData,
          content: currentDraft,
        }
      : fileData),
    [currentDraft, fileData],
  )
  const activeWorkspaceContext = useMemo(
    () => resolveWorkspaceProjectContext(activeWorkspace, workspaces),
    [activeWorkspace, workspaces],
  )
  const defaultWorkspaceLabel = t('workspaceMenu.defaultLocalWorkspace')
  const workspaceDisplayName = resolveWorkspaceDisplayLabel(activeWorkspace ?? currentWorkspace, workspaces, {
    defaultWorkspaceLabel,
    fallbackLabel: t('emptyState.selectWorkspace'),
  })
  const workspaceTitle = activeWorkspace?.path
    || activeWorkspaceContext.projectPath
    || currentWorkspace?.path
    || workspaceDisplayName
  const viewerStatusItems = useMemo<FileViewerMetaItem[]>(
    () => [
      {
        key: 'workspace',
        content: (
          <span className="files-view__viewer-status-text" title={workspaceTitle}>
            {workspaceDisplayName}
          </span>
        ),
      },
      {
        key: 'branch',
        content: (
          <span className="files-view__viewer-status-branch">
            <GitBranch size={13} />
            <span>{activeWorkspace?.isGitRepo === false ? t('filesView.branch.nonGit') : activeWorkspace?.branch || 'main'}</span>
          </span>
        ),
      },
    ],
    [activeWorkspace?.branch, activeWorkspace?.isGitRepo, t, workspaceDisplayName, workspaceTitle],
  )
  const showFileMenu = currentFileCanUndo || currentFileEditable || availableOpenStrategies.length > 1
  const pinnedBatchTargets = useMemo(
    () => pinnedFilePaths.filter((relativePath) => treeContainsPath(fileTree, relativePath)),
    [fileTree, pinnedFilePaths],
  )
  const selectedBatchTargets = useMemo(
    () => [...new Set(
      selectedExplorerPaths
        .map(normalizeTreePath)
        .filter((relativePath) => {
          const node = findFileTreeNode(fileTree, relativePath)
          return Boolean(node && !node.isFolder)
        }),
    )],
    [fileTree, selectedExplorerPaths],
  )
  const batchTargets = selectedBatchTargets.length > 0 ? selectedBatchTargets : pinnedBatchTargets
  const batchActionItems = useMemo<FilesMenuActionItem[]>(() => ([
    { id: '__group-batch', label: t('filesView.batch.title'), groupHeader: true },
    { id: 'extract-keyframes', label: t('filesView.batch.extractKeyframes') },
    { id: 'extract-ocr', label: t('filesView.batch.extractOcr') },
    { id: 'transcribe-media', label: t('filesView.batch.transcribeMedia') },
    { id: 'convert-doc-structure', label: t('filesView.batch.convertDocumentStructure') },
    { id: 'ensure-media-compatible', label: t('filesView.batch.ensureMediaCompatible') },
  ]), [t])
  const undoableFilePaths = useMemo(
    () => Object.entries(undoAvailabilityByPath)
      .filter(([, canUndo]) => canUndo)
      .map(([path]) => path)
      .sort((left, right) => left.localeCompare(right)),
    [undoAvailabilityByPath],
  )
  const pushFileOperationHistory = useCallback((entry: Omit<FileOperationHistoryEntry, 'id' | 'createdAt'>) => {
    setFileOperationHistory((current) => [
      {
        ...entry,
        id: `${entry.operation}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        createdAt: Date.now(),
      },
      ...current,
    ].slice(0, 24))
  }, [])
  const describeFileOperationHistoryEntry = useCallback((entry: FileOperationHistoryEntry) => {
    const name = entry.path.split('/').pop() || entry.path
    switch (entry.operation) {
      case 'create':
        return t('filesView.history.created', { name })
      case 'rename':
        return t('filesView.history.renamed', { name })
      case 'move':
        return t('filesView.history.moved', { name })
      case 'copy':
        return t('filesView.history.copied', { name })
      case 'import':
        return t('filesView.history.imported', { name })
      case 'delete':
        return t('filesView.history.deleted', { name })
      case 'write':
        return t('filesView.history.saved', { name })
      default:
        return name
    }
  }, [t])

  const sessionRecoveryIds = useMemo(() => new Set(
    fileOperationHistory
      .map((entry) => entry.recoveryId)
      .filter((id): id is string => typeof id === 'string' && id.length > 0),
  ), [fileOperationHistory])
  const availablePersistentRecoveryItems = useMemo(() => fileRecoveryItems
    .filter((record) => (
      record.snapshotAvailable
      && typeof record.snapshotAbsolutePath === 'string'
      && record.snapshotAbsolutePath.length > 0
      && !record.restoredAt
      && !sessionRecoveryIds.has(record.id)
    )), [fileRecoveryItems, sessionRecoveryIds])
  const currentFileOperationHistory = useMemo(() => {
    const normalizedSelectedFile = normalizeTreePath(selectedFile)
    if (!normalizedSelectedFile) {
      return []
    }
    return fileOperationHistory.filter((entry) => (
      normalizeTreePath(entry.path) === normalizedSelectedFile
      || normalizeTreePath(entry.previousPath ?? '') === normalizedSelectedFile
    ))
  }, [fileOperationHistory, selectedFile])
  const currentPersistentRecoveryItems = useMemo(() => {
    const normalizedSelectedFile = normalizeTreePath(selectedFile)
    if (!normalizedSelectedFile) {
      return []
    }
    return availablePersistentRecoveryItems.filter((record) => (
      normalizeTreePath(record.path) === normalizedSelectedFile
    ))
  }, [availablePersistentRecoveryItems, selectedFile])
  const commandRecoveryGroups = useMemo<FileRecoveryGroupEntry[]>(() => {
    const byToolCall = new Map<string, WorkspaceFileRecoveryRecord[]>()
    for (const record of currentPersistentRecoveryItems) {
      if (record.operation !== 'command' || !record.toolCallId) {
        continue
      }
      const current = byToolCall.get(record.toolCallId) ?? []
      current.push(record)
      byToolCall.set(record.toolCallId, current)
    }
    return [...byToolCall.entries()]
      .map(([toolCallId, records]) => ({
        id: toolCallId,
        groupKey: 'toolCallId' as const,
        operation: 'command' as const,
        records: records.sort((left, right) => right.createdAt.localeCompare(left.createdAt)),
        createdAt: records.reduce((latest, record) => (
          record.createdAt > latest ? record.createdAt : latest
        ), records[0]?.createdAt ?? ''),
      }))
      .filter((group) => group.records.length > 1)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .slice(0, 6)
  }, [currentPersistentRecoveryItems])
  const groupedRecoveryRecordIds = useMemo(() => new Set(
    commandRecoveryGroups.flatMap((group) => group.records.map((record) => record.id)),
  ), [commandRecoveryGroups])
  const standalonePersistentRecoveryItems = useMemo(() => currentPersistentRecoveryItems
    .filter((record) => !groupedRecoveryRecordIds.has(record.id))
    .slice(0, 12), [currentPersistentRecoveryItems, groupedRecoveryRecordIds])
  const describeFileRecoveryRecord = useCallback((record: WorkspaceFileRecoveryRecord) => {
    const name = record.path.split('/').pop() || record.path
    const time = formatFileRecoveryTime(record.createdAt)
    if (record.operation === 'write') {
      return t('filesView.history.snapshotSaved', { name, time })
    }
    if (record.operation === 'command') {
      return t('filesView.history.snapshotCommand', { name, time })
    }
    return t('filesView.history.snapshotDeleted', { name, time })
  }, [t])
  const describeFileRecoveryGroup = useCallback((group: FileRecoveryGroupEntry) => {
    const time = formatFileRecoveryTime(group.createdAt)
    if (group.operation === 'command') {
      return t('filesView.history.snapshotCommandGroup', { count: group.records.length, time })
    }
    return t('filesView.history.snapshotGroup', { count: group.records.length, time })
  }, [t])
  const recoverableFileOperationCount = currentFileOperationHistory.length
    + commandRecoveryGroups.length
    + standalonePersistentRecoveryItems.length
  const fileHistoryItems = useMemo<FilesMenuActionItem[]>(() => {
    const latest = currentFileOperationHistory[0]
    return [
      { id: '__group-history', label: t('filesView.history.currentTitle'), groupHeader: true },
      {
        id: latest ? `undo:${latest.id}` : '__empty',
        label: latest
          ? t('filesView.history.undoLatest', { action: describeFileOperationHistoryEntry(latest) })
          : t('filesView.history.currentEmpty'),
        disabled: !latest,
      },
      ...(currentFileOperationHistory.length > 1 ? [
        { id: '__separator-history', label: '', separator: true },
        ...currentFileOperationHistory.slice(1, 8).map((entry) => ({
          id: `undo:${entry.id}`,
          label: describeFileOperationHistoryEntry(entry),
        })),
      ] : []),
      ...(currentPersistentRecoveryItems.length > 0 ? [
        { id: '__separator-snapshots', label: '', separator: true },
        { id: '__group-snapshots', label: t('filesView.history.snapshotTitle'), groupHeader: true },
        ...commandRecoveryGroups.map((group) => ({
          id: `restore-group:${group.groupKey}:${encodeURIComponent(group.id)}`,
          label: describeFileRecoveryGroup(group),
        })),
        ...standalonePersistentRecoveryItems.map((record) => ({
          id: `restore:${record.id}`,
          label: describeFileRecoveryRecord(record),
        })),
      ] : []),
    ]
  }, [
    commandRecoveryGroups,
    describeFileOperationHistoryEntry,
    describeFileRecoveryGroup,
    describeFileRecoveryRecord,
    currentFileOperationHistory,
    currentPersistentRecoveryItems.length,
    standalonePersistentRecoveryItems,
    t,
  ])
  const notifyPathReferenceRisk = useCallback((result: Pick<WorkspacePathMutationResult, 'affectedPaths' | 'diagnostics'> | null | undefined) => {
    if (result?.diagnostics?.length) {
      addToast({ message: t('filesView.fileActions.auxiliaryUnavailable', { message: result.diagnostics.map(issue => issue.message).join(' · ') }), type: 'warning' })
    }
    const affectedCount = Array.isArray(result?.affectedPaths) ? result.affectedPaths.length : 0
    if (affectedCount <= 0) {
      return
    }
    addToast({
      message: t('filesView.fileActions.referenceRisk', { count: affectedCount }),
      type: 'warning',
      duration: 5200,
    })
  }, [addToast, t])

  const loadFileEditorPreferences = useCallback(async () => {
    const wb = window.workbench
    if (!wb?.getFileEditorPreferences) {
      return
    }

    try {
      const preferences = await wb.getFileEditorPreferences()
      setFileEditorPreferences(normalizeFileEditorPreferences(preferences))
    } catch (error) {
      addToast({
        message: t('filesView.loadFileEditorPreferencesFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
        type: 'warning',
      })
    }
  }, [addToast, t])

  useEffect(() => window.workbench?.onSettingsChanged?.((event) => {
    if (event.keys.some((key) => key.startsWith('fileEditorPreferences.'))) void loadFileEditorPreferences()
  }), [loadFileEditorPreferences])

  const loadFileExplorerExpandedPaths = useCallback(async (workspacePath: string) => {
    const wb = window.workbench
    if (!wb?.getFileExplorerExpandedPaths) {
      setExpandedFolderPaths([])
      return
    }

    try {
      const nextPaths = await wb.getFileExplorerExpandedPaths(workspacePath, workspaceFileOperationContext)
      setExpandedFolderPaths(normalizeExpandedFolderPaths(nextPaths))
    } catch (error) {
      setExpandedFolderPaths([])
      addToast({
        message: t('filesView.loadFileExplorerStateFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
        type: 'warning',
      })
    }
  }, [addToast, t, workspaceFileOperationContext])

  const persistFileExplorerExpandedPaths = useCallback(async (workspacePath: string, nextPaths: string[]) => {
    const wb = window.workbench
    const normalizedPaths = normalizeExpandedFolderPaths(nextPaths)
    const currentPaths = expandedFolderPathsRef.current
    if (areStringListsEqual(currentPaths, normalizedPaths)) {
      return normalizedPaths
    }

    expandedFolderPathsRef.current = normalizedPaths
    setExpandedFolderPaths(normalizedPaths)

    if (!wb?.setFileExplorerExpandedPaths) {
      return normalizedPaths
    }

    try {
      const savedPaths = await wb.setFileExplorerExpandedPaths(
        workspacePath,
        normalizedPaths,
        workspaceFileOperationContext,
      )
      const nextSavedPaths = normalizeExpandedFolderPaths(savedPaths)
      if (!areStringListsEqual(expandedFolderPathsRef.current, nextSavedPaths)) {
        expandedFolderPathsRef.current = nextSavedPaths
        setExpandedFolderPaths(nextSavedPaths)
      }
      return nextSavedPaths
    } catch (error) {
      addToast({
        message: t('filesView.saveFileExplorerStateFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
        type: 'warning',
      })
      return normalizedPaths
    }
  }, [addToast, t, workspaceFileOperationContext])

  const loadFileExplorerPinnedPaths = useCallback(async (workspacePath: string) => {
    const wb = window.workbench
    if (!wb?.getFileExplorerPinnedPaths) {
      setPinnedFilePaths([])
      return
    }

    try {
      const nextPaths = await wb.getFileExplorerPinnedPaths(workspacePath, workspaceFileOperationContext)
      setPinnedFilePaths(normalizePinnedFilePaths(nextPaths))
    } catch (error) {
      setPinnedFilePaths([])
      addToast({
        message: t('filesView.loadFilePinsFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
        type: 'warning',
      })
    }
  }, [addToast, t, workspaceFileOperationContext])

  const persistFileExplorerPinnedPaths = useCallback(async (workspacePath: string, nextPaths: string[]) => {
    const wb = window.workbench
    const normalizedPaths = normalizePinnedFilePaths(nextPaths)
    setPinnedFilePaths(normalizedPaths)

    if (!wb?.setFileExplorerPinnedPaths) {
      return normalizedPaths
    }

    try {
      const savedPaths = await wb.setFileExplorerPinnedPaths(
        workspacePath,
        normalizedPaths,
        workspaceFileOperationContext,
      )
      const nextPinnedPaths = normalizePinnedFilePaths(savedPaths)
      setPinnedFilePaths(nextPinnedPaths)
      return nextPinnedPaths
    } catch (error) {
      addToast({
        message: t('filesView.saveFilePinsFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
        type: 'warning',
      })
      return normalizedPaths
    }
  }, [addToast, t, workspaceFileOperationContext])

  const loadFileRecoveryItems = useCallback(async (workspacePath: string) => {
    const wb = window.workbench
    if (!wb?.listWorkspaceFileRecovery) {
      setFileRecoveryItems([])
      return []
    }

    try {
      const result = await wb.listWorkspaceFileRecovery(workspacePath, workspaceFileOperationContext)
      const items = Array.isArray(result?.items) ? result.items : []
      setFileRecoveryItems(items)
      return items
    } catch (error) {
      setFileRecoveryItems([])
      addToast({
        message: t('filesView.history.loadSnapshotsFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
        type: 'warning',
      })
      return []
    }
  }, [addToast, t, workspaceFileOperationContext])

  const setFolderLoading = useCallback((folderPath: string, loading: boolean) => {
    const normalizedPath = normalizeTreePath(folderPath)
    if (!normalizedPath) {
      return
    }

    const next = new Set(loadingFolderPathsRef.current)
    if (loading) {
      next.add(normalizedPath)
    } else {
      next.delete(normalizedPath)
    }
    loadingFolderPathsRef.current = next
    setLoadingFolderPaths([...next].sort((left, right) => left.localeCompare(right)))
  }, [])

  const readWorkspaceDirectory = useCallback(async (workspacePath: string, folderPath = ''): Promise<FileNode[]> => {
    const wb = window.workbench
    const normalizedFolderPath = normalizeTreePath(folderPath)
    if (wb?.listWorkspaceDirectory) {
      return await wb.listWorkspaceDirectory(workspacePath, normalizedFolderPath, workspaceFileOperationContext) as FileNode[]
    }

    if (!normalizedFolderPath && wb?.listWorkspaceFiles) {
      return await wb.listWorkspaceFiles(workspacePath, 12, workspaceFileOperationContext) as FileNode[]
    }

    throw new Error('Directory listing is unavailable')
  }, [workspaceFileOperationContext])

  const loadFolderChildren = useCallback(async (
    folderPath: string,
    options?: { workspacePath?: string; force?: boolean },
  ): Promise<FileNode[]> => {
    const workspacePath = options?.workspacePath ?? activeWorkspacePathRef.current
    const normalizedFolderPath = normalizeTreePath(folderPath)
    if (!workspacePath || !normalizedFolderPath) {
      return []
    }

    if (!options?.force && loadingFolderPathsRef.current.has(normalizedFolderPath)) {
      return []
    }

    setFolderLoading(normalizedFolderPath, true)
    try {
      const children = await readWorkspaceDirectory(workspacePath, normalizedFolderPath)
      if (
        normalizeWorkspacePathForCompare(activeWorkspacePathRef.current)
        !== normalizeWorkspacePathForCompare(workspacePath)
      ) return children
      setFileTree((current) => mergeDirectoryChildren(current, normalizedFolderPath, children))
      return children
    } catch (error) {
      addToast({
        message: t('filesView.loadFileTreeFallback', {
          message: error instanceof Error ? error.message : String(error),
        }),
        type: 'warning',
      })
      return []
    } finally {
      setFolderLoading(normalizedFolderPath, false)
    }
  }, [addToast, readWorkspaceDirectory, setFolderLoading, t])

  const refreshDirectory = useCallback(async (workspacePath: string, folderPath: string): Promise<FileNode[]> => {
    const normalizedFolderPath = normalizeTreePath(folderPath)
    if (!normalizedFolderPath) {
      const children = await readWorkspaceDirectory(workspacePath, '')
      if (
        normalizeWorkspacePathForCompare(activeWorkspacePathRef.current)
        !== normalizeWorkspacePathForCompare(workspacePath)
      ) return children
      setFileTree(children)
      return children
    }

    return await loadFolderChildren(normalizedFolderPath, { workspacePath, force: true })
  }, [loadFolderChildren, readWorkspaceDirectory])

  const loadPathAncestors = useCallback(async (workspacePath: string, relativePath: string): Promise<FileNode[]> => {
    let nextTree = fileTreeRef.current.length > 0
      ? fileTreeRef.current
      : await readWorkspaceDirectory(workspacePath, '')
    for (const ancestorPath of getAncestorFolderPaths(relativePath)) {
      const existing = findFileTreeNode(nextTree, ancestorPath)
      if (existing?.isFolder && Array.isArray(existing.children)) {
        continue
      }
      const children = await readWorkspaceDirectory(workspacePath, ancestorPath)
      nextTree = mergeDirectoryChildren(nextTree, ancestorPath, children)
    }
    if (
      normalizeWorkspacePathForCompare(activeWorkspacePathRef.current)
      === normalizeWorkspacePathForCompare(workspacePath)
    ) setFileTree(nextTree)
    return nextTree
  }, [readWorkspaceDirectory])

  const loadFileTree = useCallback(async (workspacePath: string) => {
    const ownerScope = resolveFilesDraftOwnerScope(workspacePath)
    const operation = fileOperationsRef.current.begin('tree-read', ownerScope)
    if (fileOperationsRef.current.isCurrent(operation)) {
      setTreeLoading(true)
      setTreeError(null)
    }
    try {
      const currentWorksurface = filesWorksurfaceRef.current
      const currentFocus = sessionFocusRef.current
      let nextTree = await readWorkspaceDirectory(workspacePath, '')
      const preferredPaths = [
        currentWorksurface.selectedPath,
        ...(!embedded ? [currentFocus.path, selectedFileRef.current] : []),
      ]
        .map(normalizeTreePath)
        .filter(Boolean)

      for (const preferredPath of preferredPaths) {
        try {
          for (const ancestorPath of getAncestorFolderPaths(preferredPath)) {
            const children = await readWorkspaceDirectory(workspacePath, ancestorPath)
            nextTree = mergeDirectoryChildren(nextTree, ancestorPath, children)
          }
        } catch {
          continue
        }
        if (treeContainsPath(nextTree, preferredPath)) {
          break
        }
      }

      let firstFilePath = findFirstFilePath(nextTree)
      let cursorNodes = nextTree
      let loadedDepth = 0
      while (!embedded && !firstFilePath && loadedDepth < 12) {
        if (!fileOperationsRef.current.isCurrent(operation)) return []
        const firstFolderPath = findFirstFolderPath(cursorNodes)
        if (!firstFolderPath) {
          break
        }

        const children = await readWorkspaceDirectory(workspacePath, firstFolderPath)
        nextTree = mergeDirectoryChildren(nextTree, firstFolderPath, children)
        cursorNodes = children
        firstFilePath = findFirstFilePath(nextTree)
        loadedDepth += 1
      }

      if (Array.isArray(nextTree) && nextTree.length > 0) {
        if (!fileOperationsRef.current.isCurrent(operation)) return nextTree as FileNode[]
        setFileTree(nextTree as FileNode[])
        const latestWorksurface = filesWorksurfaceRef.current
        const latestFocus = sessionFocusRef.current
        setSelectedFile((prev) => embedded ? ((latestWorksurface.editor || latestWorksurface.directPath) ? preferredPaths[0] : preferredPaths.find((path) => treeContainsPath(nextTree, path))) ?? '' : resolveSelectableFilePath(nextTree as FileNode[], [
          latestWorksurface.selectedPath,
          latestFocus.path,
          prev,
        ]))
        return nextTree as FileNode[]
      } else {
        if (!fileOperationsRef.current.isCurrent(operation)) return []
        setFileTree([])
        const hasDirectSelection = Boolean(filesWorksurfaceRef.current.editor || filesWorksurfaceRef.current.directPath)
        setSelectedFile(hasDirectSelection ? preferredPaths[0] ?? '' : '')
        if (!hasDirectSelection) {
          setFileData(null)
          setFileError(null)
        }
        return []
      }
    } catch (error) {
      if (!fileOperationsRef.current.isCurrent(operation)) return []
      const message = error instanceof Error ? error.message : String(error)
      setTreeError(message)
      setFileTree([])
      addToast({ message: t('filesView.loadFileTreeFallback', { message }), type: 'warning' })
      return []
    } finally {
      if (fileOperationsRef.current.isCurrent(operation)) setTreeLoading(false)
    }
  }, [addToast, embedded, readWorkspaceDirectory, resolveFilesDraftOwnerScope, t])

  const loadFileContent = useCallback(async (workspacePath: string, relativePath: string) => {
    const wb = window.workbench
    if (!wb?.readWorkspaceFile || !relativePath) {
      return
    }

    const currentWorksurface = filesWorksurfaceRef.current
    const isEditorRead = Boolean(currentWorksurface.editor)
    lastRequestedReadKeyRef.current = `${normalizeWorkspacePathForCompare(workspacePath)}::${normalizeTreePath(relativePath)}::${isEditorRead ? '1' : '0'}`

    const ownerScope = resolveFilesDraftOwnerScope(workspacePath)
    const operation = fileOperationsRef.current.begin('file-read', ownerScope)

    // Synchronous warm-cache fast path for pre-warmed raster images avoids IPC latency and new UUID minting.
    if (!isEditorRead && !/\.svg$/iu.test(relativePath)) {
      const cachedPreview = getCachedWorkspaceImagePreview(
        buildWorkspaceImageCacheKey(workspacePath, relativePath),
      )
      if (cachedPreview?.src && (cachedPreview.mimeType ?? '').startsWith('image/')) {
        if (fileOperationsRef.current.isCurrent(operation)) {
          const dotIdx = relativePath.lastIndexOf('.')
          const ext = dotIdx >= 0 ? relativePath.slice(dotIdx).toLowerCase() : ''
          const cachedResource = createWorkspaceFileResource({
            path: relativePath,
            absolutePath: '',
            kind: 'image',
            mimeType: cachedPreview.mimeType || 'image/png',
            extension: ext,
            content: '',
            byteLength: cachedPreview.byteLength ?? 0,
            lastModifiedAt: cachedPreview.lastModifiedAt,
            encoding: '',
            encodingConfidence: 'certain',
            encodingSource: 'empty',
            isText: false,
            isPreviewable: true,
            previewUrl: cachedPreview.src,
            readMode: 'full',
          })
          setFileError(null)
          setFileLoading(false)
          setFileData(cachedResource)
        }
        return
      }
    }

    if (fileOperationsRef.current.isCurrent(operation)) {
      setFileLoading(true)
      setFileError(null)
      setFileData((current) => (current?.path === relativePath ? current : null))
    }
    try {
      const result = (isEditorRead
        ? await wb.readWorkspaceFile(workspacePath, relativePath, workspaceFileOperationContext, true)
        : await wb.readWorkspaceFile(workspacePath, relativePath, workspaceFileOperationContext)) as WorkspaceFileContent
      if (!fileOperationsRef.current.isCurrent(operation)) return
      const resource = createWorkspaceFileResource({
        ...result,
        path: typeof result?.path === 'string' ? result.path : relativePath,
        absolutePath: typeof result?.absolutePath === 'string' ? result.absolutePath : '',
        kind: (typeof result?.kind === 'string' ? result.kind : 'text') as WorkspaceFileContent['kind'],
        mimeType: typeof result?.mimeType === 'string' ? result.mimeType : 'application/octet-stream',
        extension: typeof result?.extension === 'string' ? result.extension : '',
        content: typeof result?.content === 'string' ? result.content : '',
        byteLength: typeof result?.byteLength === 'number' ? result.byteLength : 0,
        lastModifiedAt: typeof result?.lastModifiedAt === 'number' ? result.lastModifiedAt : undefined,
        encoding: typeof result?.encoding === 'string' ? result.encoding : '',
        encodingConfidence: result?.encodingConfidence ?? 'certain',
        encodingSource: result?.encodingSource ?? 'empty',
        isText: typeof result?.isText === 'boolean' ? result.isText : false,
        isPreviewable: typeof result?.isPreviewable === 'boolean' ? result.isPreviewable : false,
        previewUrl: typeof result?.previewUrl === 'string' ? result.previewUrl : undefined,
        previewContentBase64: typeof result?.previewContentBase64 === 'string' ? result.previewContentBase64 : undefined,
        readMode: result?.readMode === 'metadata' ? 'metadata' : 'full',
        fallbackReason: result?.fallbackReason,
        maxReadableBytes: typeof result?.maxReadableBytes === 'number' ? result.maxReadableBytes : undefined,
        maxInlinePreviewBytes: typeof result?.maxInlinePreviewBytes === 'number' ? result.maxInlinePreviewBytes : undefined,
      })
      if (!isEditorRead && resource.kind === 'image' && !/\.svg$/iu.test(resource.path) && resource.previewUrl) {
        seedWorkspaceImagePreviewCache({
          workspacePath,
          relativePath: resource.path,
          src: resource.previewUrl,
          byteLength: resource.byteLength,
          mimeType: resource.mimeType,
          lastModifiedAt: resource.lastModifiedAt,

        })
      }
      setFileData(resource)
      setFileBaselineContents((current) => ({
        ...current,
        [buildOwnedWorkspaceDraftKey(ownerScope, resource.path)]: resource.content,
      }))
    } catch (error) {
      if (!fileOperationsRef.current.isCurrent(operation)) return
      const message = error instanceof Error ? error.message : String(error)
      const normalizedMessage = message.toLowerCase()
      setFileData(null)
      setFileError(message)
      if (!filesWorksurfaceRef.current.editor && (
        message.includes('\u6587\u4ef6\u4e0d\u5b58\u5728')
        || normalizedMessage.includes('file does not exist')
        || normalizedMessage.includes('file not found')
        || normalizedMessage.includes('no such file')
        || normalizedMessage.includes('enoent')
      )) {
        const fallbackPath = resolveSelectableFilePath(fileTreeRef.current, [
          filesWorksurfaceRef.current.selectedPath,
          sessionFocusRef.current.path,
        ])
        const nextPath = fallbackPath === relativePath ? '' : fallbackPath
        setSelectedFile((prev) => {
          if (prev !== relativePath) {
            return prev
          }
          return nextPath
        })
        openFileInWorksurface(nextPath, 'files')
        setSessionFocus({
          path: nextPath || null,
          source: 'files',
        })
        if (!nextPath) {
          setFileError(null)
        }
      }
    } finally {
      if (fileOperationsRef.current.isCurrent(operation)) setFileLoading(false)
    }
  }, [openFileInWorksurface, resolveFilesDraftOwnerScope, setSessionFocus, workspaceFileOperationContext])

  const flushWorkspaceWatchRefresh = useCallback(async () => {
    const workspacePath = activeWorkspacePathRef.current
    if (!workspacePath) {
      return
    }

    const parentPaths = [...workspaceWatchPendingParentsRef.current]
    const needsFullRefresh = workspaceWatchPendingFullRefreshRef.current
    const selectedPath = workspaceWatchPendingSelectedFileRef.current
    const invalidatedDirectoryPaths = [...workspaceWatchInvalidatedDirectoriesRef.current]
    workspaceWatchPendingParentsRef.current = new Set()
    workspaceWatchPendingFullRefreshRef.current = false
    workspaceWatchPendingSelectedFileRef.current = null
    workspaceWatchInvalidatedDirectoriesRef.current = new Set()
    workspaceWatchRefreshTimerRef.current = null

    const refreshPlan = planWorkspaceDirectoryRefresh(fileTreeRef.current, parentPaths)
    if (needsFullRefresh || refreshPlan.fullRefresh) {
      await loadFileTree(workspacePath)
    } else if (refreshPlan.relativePaths.length > 0) {
      try {
        const listings = await readWorkspaceDirectoryListings({
          bridge: window.workbench,
          workspacePath,
          relativePaths: refreshPlan.relativePaths,
          context: workspaceFileOperationContext,
        })
        if (
          normalizeWorkspacePathForCompare(activeWorkspacePathRef.current)
          === normalizeWorkspacePathForCompare(workspacePath)
        ) {
          setFileTree((current) => applyWorkspaceDirectoryListings(
            current,
            listings,
            invalidatedDirectoryPaths,
          ))
        }
      } catch {
        await loadFileTree(workspacePath)
      }
    }

    if (selectedPath && selectedFileRef.current === selectedPath) {
      await loadFileContent(workspacePath, selectedPath)
    }
  }, [loadFileContent, loadFileTree, workspaceFileOperationContext])

  const handleWorkspaceFileChangeBatch = useCallback((batch: WorkspaceFileChangeBatch) => {
    const workspacePath = activeWorkspacePathRef.current
    if (
      !workspacePath
      || normalizeWorkspacePathForCompare(batch.workspacePath) !== normalizeWorkspacePathForCompare(workspacePath)
      || !Array.isArray(batch.events)
      || batch.events.length === 0
    ) {
      return
    }

    const selectedPath = normalizeTreePath(selectedFileRef.current)
    let selectedPathDeleted = false
    for (const event of batch.events) {
      const eventPath = normalizeTreePath(event.path)
      if (!eventPath) {
        invalidateWorkspaceImagePreview(workspacePath)
        workspaceWatchPendingFullRefreshRef.current = true
        continue
      }
      invalidateWorkspaceImagePreview(workspacePath, eventPath)
      workspaceWatchPendingParentsRef.current.add(normalizeTreePath(event.parentPath) || getParentFolderPath(eventPath))
      if (event.kind === 'folder') {
        workspaceWatchInvalidatedDirectoriesRef.current.add(eventPath)
      }
      if (
        workspaceWatchPendingParentsRef.current.size
        > MAX_INCREMENTAL_WORKSPACE_WATCH_DIRECTORIES * 2
      ) {
        workspaceWatchPendingParentsRef.current.clear()
        workspaceWatchPendingFullRefreshRef.current = true
      }
      if (selectedPath && eventPath === selectedPath) {
        if (event.exists === false) {
          selectedPathDeleted = true
          workspaceWatchPendingSelectedFileRef.current = null
        } else {
          workspaceWatchPendingSelectedFileRef.current = selectedPath
        }
      }
    }

    if (selectedPathDeleted) {
      lastRequestedReadKeyRef.current = null
      setSelectedFile('')
      setFileData(null)
      setFileError(null)
      openFileInWorksurface('', 'files')
      setSessionFocus({
        path: null,
        source: 'files',
      })
    }

    if (workspaceWatchRefreshTimerRef.current) {
      return
    }

    workspaceWatchRefreshTimerRef.current = window.setTimeout(() => {
      void flushWorkspaceWatchRefresh()
    }, 350)
  }, [flushWorkspaceWatchRefresh, openFileInWorksurface, setSessionFocus])

  const handleCompatibleCopyCreated = useCallback(async (relativePath: string) => {
    if (!activeWorkspacePath) {
      return
    }

    setSelectedFile(relativePath)
    setSessionFocus({
      path: relativePath,
      source: 'files',
    })
    openFileInWorksurface(relativePath, 'files')
    await refreshDirectory(activeWorkspacePath, getParentFolderPath(relativePath))
    await loadFileContent(activeWorkspacePath, relativePath)
  }, [activeWorkspacePath, loadFileContent, openFileInWorksurface, refreshDirectory, setSessionFocus])

  const handleDraftChange = useCallback((payload: { resourceKey: string; filePath: string; content: string }) => {
    const workspacePath = activeWorkspacePathRef.current
    if (!workspacePath) {
      return
    }

    const draftKey = payload.resourceKey || buildOwnedWorkspaceDraftKey(filesDraftOwnerScope, payload.filePath)
    const baselineContent = fileBaselineContents[draftKey] ?? ''
    setUnsavedDrafts((current) => {
      let next: Record<string, string>
      if (payload.content === baselineContent) {
        if (!Object.prototype.hasOwnProperty.call(current, draftKey)) {
          return current
        }
        next = { ...current }
        delete next[draftKey]
      } else {
        next = {
          ...current,
          [draftKey]: payload.content,
        }
      }
      return next
    })
  }, [fileBaselineContents, filesDraftOwnerScope])

  const handleUndoFileEdits = useCallback(async (relativePath: string) => {
    const workspacePath = activeWorkspacePath
    if (!workspacePath) {
      return
    }

    await monacoControllerRef.current?.undoResource(buildOwnedWorkspaceDraftKey(filesDraftOwnerScope, relativePath))
  }, [
    activeWorkspacePath,
    filesDraftOwnerScope,
  ])

  const handleSaveCurrentFile = useCallback(async (): Promise<boolean> => {
    const workspacePath = activeWorkspacePath
    const wb = window.workbench
    if (!workspacePath || !selectedFile || !fileData || !wb?.writeWorkspaceFile || !currentFileEditable) {
      return false
    }

    const nextContent = currentDraft ?? fileData.content
    if (nextContent === fileData.content) {
      return true
    }

    const saveWorkspacePath = workspacePath
    const saveRelativePath = selectedFile
    const saveDraftKey = currentDraftKey
    const expectedLastModifiedAt = fileData.lastModifiedAt ?? null
    const operation = fileOperationsRef.current.begin('file-write', filesDraftOwnerScope)

    if (fileOperationsRef.current.isCurrent(operation)) setFileLoading(true)
    try {
      const result = await wb.writeWorkspaceFile(
        saveWorkspacePath,
        saveRelativePath,
        nextContent,
        expectedLastModifiedAt,
        workspaceFileOperationContext,
      )
      if (!fileOperationsRef.current.isCurrent(operation)) return true
      notifyPathReferenceRisk(result)
      const savedResource = createWorkspaceFileResource({
        ...result,
        path: typeof result?.path === 'string' ? result.path : saveRelativePath,
        absolutePath: typeof result?.absolutePath === 'string' ? result.absolutePath : fileData.absolutePath,
        kind: (typeof result?.kind === 'string' ? result.kind : 'text') as WorkspaceFileContent['kind'],
        mimeType: typeof result?.mimeType === 'string' ? result.mimeType : fileData.mimeType,
        extension: typeof result?.extension === 'string' ? result.extension : fileData.extension,
        content: typeof result?.content === 'string' ? result.content : nextContent,
        byteLength: typeof result?.byteLength === 'number' ? result.byteLength : fileData.byteLength,
        encoding: typeof result?.encoding === 'string' ? result.encoding : fileData.encoding,
        encodingConfidence: result?.encodingConfidence ?? fileData.encodingConfidence,
        encodingSource: result?.encodingSource ?? fileData.encodingSource,
        isText: typeof result?.isText === 'boolean' ? result.isText : fileData.isText,
        isPreviewable: typeof result?.isPreviewable === 'boolean' ? result.isPreviewable : fileData.isPreviewable,
        previewUrl: typeof result?.previewUrl === 'string' ? result.previewUrl : undefined,
        previewContentBase64: typeof result?.previewContentBase64 === 'string' ? result.previewContentBase64 : undefined,
        readMode: result?.readMode === 'metadata' ? 'metadata' : 'full',
        fallbackReason: result?.fallbackReason,
        maxReadableBytes: typeof result?.maxReadableBytes === 'number' ? result.maxReadableBytes : undefined,
        maxInlinePreviewBytes: typeof result?.maxInlinePreviewBytes === 'number' ? result.maxInlinePreviewBytes : undefined,
        lastModifiedAt: typeof result?.lastModifiedAt === 'number' ? result.lastModifiedAt : Date.now(),
      })
      if (
        activeWorkspacePathRef.current === saveWorkspacePath
        && selectedFileRef.current === saveRelativePath
      ) {
        setFileData(savedResource)
      }
      if (saveDraftKey) {
        setFileBaselineContents((current) => ({
          ...current,
          [saveDraftKey]: savedResource.content,
        }))
      }
      if (saveDraftKey) {
        setUnsavedDrafts((current) => {
          return applyFilesSaveOutcome({
            succeeded: true,
            drafts: current,
            baselines: {},
            draftKey: saveDraftKey,
            submittedContent: nextContent,
            savedContent: savedResource.content,
          }).drafts
        })
      }
      pushFileOperationHistory({
        operation: 'write',
        path: saveRelativePath,
        kind: 'file',
        recoveryId: typeof result?.recoveryId === 'string' ? result.recoveryId : null,
      })
      if (typeof result?.recoveryId === 'string') {
        void loadFileRecoveryItems(saveWorkspacePath)
      }
      return true
    } catch (error) {
      if (fileOperationsRef.current.isCurrent(operation)) {
        addToast({
          message: t('filesView.fileActions.saveFailed', {
            message: error instanceof Error ? error.message : String(error),
          }),
          type: 'error',
        })
      }
      return false
    } finally {
      if (fileOperationsRef.current.isCurrent(operation)) setFileLoading(false)
    }
  }, [
    activeWorkspacePath,
    addToast,
    currentDraft,
    currentDraftKey,
    currentFileEditable,
    notifyPathReferenceRisk,
    fileData,
    filesDraftOwnerScope,
    loadFileRecoveryItems,
    pushFileOperationHistory,
    selectedFile,
    t,
    workspaceFileOperationContext,
  ])

  const handleBeforeWorkspaceChange = useCallback(async () => {
    if (currentFileDirty && currentFileEditable) await handleSaveCurrentFile()
    // The latest edit may have arrived during the save. Check its actual
    // recovery record even if writing an older revision succeeded.
    return !currentDraftKey || await canLeaveDraft(currentDraftKey)
  }, [canLeaveDraft, currentDraftKey, currentFileDirty, currentFileEditable, handleSaveCurrentFile])

  useEffect(() => {
    activeWorkspacePathRef.current = activeWorkspacePath
  }, [activeWorkspacePath])

  useEffect(() => {
    expandedFolderPathsRef.current = expandedFolderPaths
  }, [expandedFolderPaths])

  useEffect(() => {
    setUndoAvailabilityByPath({})
    expandedFolderPathsRef.current = []
    loadingFolderPathsRef.current = new Set()
    revealedPathAttemptsRef.current = new Set()
    setLoadingFolderPaths([])
  }, [activeWorkspacePath])

  useEffect(() => {
    selectedFileRef.current = selectedFile
  }, [selectedFile])

  useEffect(() => {
    setEditMenuOpen(false)
  }, [selectedFile])

  useEffect(() => {
    setFileMenuOpen(false)
  }, [selectedFile])

  useEffect(() => {
    if (!editMenuOpen) {
      return
    }

    const handlePointerDown = (event: MouseEvent) => {
      if (editMenuRef.current?.contains(event.target as Node)) {
        return
      }
      setEditMenuOpen(false)
    }

    document.addEventListener('mousedown', handlePointerDown)
    return () => document.removeEventListener('mousedown', handlePointerDown)
  }, [editMenuOpen])

  useEffect(() => {
    if (!fileMenuOpen) {
      return
    }

    const handlePointerDown = (event: MouseEvent) => {
      if (fileMenuRef.current?.contains(event.target as Node)) {
        return
      }
      setFileMenuOpen(false)
    }

    document.addEventListener('mousedown', handlePointerDown)
    return () => document.removeEventListener('mousedown', handlePointerDown)
  }, [fileMenuOpen])

  return { treeError, activeOpenStrategy, activeWorkspace, activeWorkspaceContext, activeWorkspacePath, activeWorkspacePathRef, addToast, availableOpenStrategies, availablePersistentRecoveryItems, batchActionItems, batchProcessing, batchTargets, commandRecoveryGroups, currentDraft, currentDraftKey, currentFileCanUndo, currentFileDirty, currentFileEditable, currentFileOperationHistory, currentFileResource, currentFileSupportsEditorSearch, currentPersistentRecoveryItems, currentSessionId, currentWorkspace, defaultWorkspaceLabel, describeFileOperationHistoryEntry, describeFileRecoveryGroup, describeFileRecoveryRecord, editMenuOpen, editMenuRef, effectivePreferredOpenKind, effectiveWorkspace, execEnvironment, expandedFolderPaths, expandedFolderPathsRef, fileBaselineContents, fileData, fileEditorPreferences, fileError, fileHistoryItems, fileLoading, fileMenuOpen, fileMenuRef, fileOpenPreference, fileOperationHistory, fileRecoveryItems, filesDraftOwnerScope, filesWorksurface, fileTree, flushWorkspaceWatchRefresh, groupedRecoveryRecordIds, handleBeforeWorkspaceChange, handleCancelPathOperationJob, handleCompatibleCopyCreated, handleConnectWorkspace, handleDraftChange, handleSaveCurrentFile, handleUndoFileEdits, handleWorkspaceFileChangeBatch, lastRequestedReadKeyRef, loadFileContent, loadFileEditorPreferences, loadFileExplorerExpandedPaths, loadFileExplorerPinnedPaths, loadFileRecoveryItems, loadFileTree, loadFolderChildren, loadingFolderPaths, loadingFolderPathsRef, loadPathAncestors, monacoControllerRef, navigate, notifyPathReferenceRisk, openFileInWorksurface, pathOperationJobs, persistFileExplorerExpandedPaths, persistFileExplorerPinnedPaths, pinnedBatchTargets, pinnedFilePaths, pushFileOperationHistory, readWorkspaceDirectory, recoverableFileOperationCount, refreshDirectory, revealedPathAttemptsRef, runWorkspaceExternalImportJob, runWorkspacePathOperationJob, selectedBatchTargets, selectedExplorerPaths, selectedFile, selectedFileRef, selectedSessionOpenKindKey, sessionFocus, sessionOpenKind, sessionOpenKinds, sessionRecoveryIds, setActiveView, setBatchProcessing, setCurrentWorkspace, setEditMenuOpen, setExpandedFolderPaths, setFileBaselineContents, setFileData, setFileEditorPreferences, setFileError, setFileLoading, setFileMenuOpen, setFileOperationHistory, setFileRecoveryItems, setFileTree, setFolderLoading, setLoadingFolderPaths, setPathOperationJobs, setPinnedFilePaths, setSelectedExplorerPaths, setSelectedFile, setSessionFocus, setSessionOpenKinds, setTreeError, setTreeLoading, setUndoAvailabilityByPath, setUnsavedDrafts, setWorkspaceBootstrapError, setWorkspaceBootstrapping, setWorkspaces, showFileMenu, standalonePersistentRecoveryItems, t, undoableFilePaths, undoAvailabilityByPath, unsavedDrafts, upsertPathOperationJob, useWorktree, viewerHighlightRange, viewerStatusItems, waitForPathOperationJob, workspaceBootstrapError, workspaceBootstrapping, workspaceDisplayName, workspaceFileOperationContext, workspaces, workspaceTitle, workspaceWatchPendingFullRefreshRef, workspaceWatchPendingParentsRef, workspaceWatchPendingSelectedFileRef, workspaceWatchRefreshTimerRef, worksurfaceTree }
}
export type FilesViewWorkspaceController = ReturnType<typeof useFilesViewWorkspaceController>
