// SPDX-License-Identifier: MPL-2.0
/** Authorized file mutations, recovery actions, and batch-operation controller. */
import { acquireWorkspaceFileWatch } from '@/features/workspace/workspaceFileWatch'
import { useCallback, useEffect, useRef } from 'react'
import { useScopedConfirmation } from '@/components/ui/useScopedConfirmation'
import { useWorkbenchStore } from '@/store'
import type { WorkspaceBatchOperation, WorkspaceFileOpenKind, WorkspaceFileRecoveryGroupKey, WorkspacePathCollisionStrategy, WorkspacePathMutationResult } from '@shared/workspace/workspaceFiles'
export type FileExplorerExternalEntry = {
  name: string
  sourceToken: string
}
import { resolveSelectableFilePath, treeContainsPath } from './components/fileTree'
import { ensureActiveSessionWorkspace } from '@/features/sessions/sessionWorkspace'
import { canUseSessionWorktree } from '@/features/sessions/sessionWorkspaceSelectors'
import { resolveBootstrappedWorkspace, restorePersistedWorkspaces } from '@/features/workspace/workspaceBootstrap'

import * as filesViewSupport from './filesViewSupport'
import type { FilesViewWorkspaceController } from './FilesViewWorkspaceController'
const { areStringListsEqual, buildAbsoluteWorkspaceEntryPath, buildWorkspaceDraftKey, findFileTreeNode, findFirstFolderPath, formatFileRecoveryTime, getAncestorFolderPaths, getEntryBasename, getParentFolderPath, isEditableKeyboardTarget, isSameOrDescendantPath, isWritableTextEncoding, mergeDirectoryChildren, normalizeExpandedFolderPaths, normalizePinnedFilePaths, normalizeTreePath, normalizeWorkspacePathForCompare, rememberRevealedPathAttempt, remapPathForMutation, remapWorkspaceDraftRecords, removeWorkspaceDraftRecordsUnderPath, resolveWorkspaceMutationErrorMessage, terminalPathOperationJobStatuses, unwrapRemoteErrorMessage } = filesViewSupport

export function useFilesViewMutationController(workspace: FilesViewWorkspaceController, { visible = true, keyboardShortcuts = true }: { visible?: boolean; keyboardShortcuts?: boolean } = {}) {
  const { activeOpenStrategy, activeWorkspace, activeWorkspaceContext, activeWorkspacePath, activeWorkspacePathRef, addToast, availableOpenStrategies, availablePersistentRecoveryItems, batchActionItems, batchProcessing, batchTargets, commandRecoveryGroups, currentDraft, currentDraftKey, currentFileCanUndo, currentFileDirty, currentFileEditable, currentFileOperationHistory, currentFileResource, currentFileSupportsEditorSearch, currentPersistentRecoveryItems, currentSessionId, currentWorkspace, defaultWorkspaceLabel, describeFileOperationHistoryEntry, describeFileRecoveryGroup, describeFileRecoveryRecord, editMenuOpen, editMenuRef, effectivePreferredOpenKind, effectiveWorkspace, execEnvironment, expandedFolderPaths, expandedFolderPathsRef, fileBaselineContents, fileData, fileEditorPreferences, fileError, fileHistoryItems, fileLoading, fileMenuOpen, fileMenuRef, fileOpenPreference, fileOperationHistory, fileRecoveryItems, filesDraftOwnerScope, filesWorksurface, fileTree, flushWorkspaceWatchRefresh, groupedRecoveryRecordIds, handleBeforeWorkspaceChange, handleCancelPathOperationJob, handleCompatibleCopyCreated, handleConnectWorkspace, handleDraftChange, handleSaveCurrentFile, handleUndoFileEdits, handleWorkspaceFileChangeBatch, loadFileContent, loadFileEditorPreferences, loadFileExplorerExpandedPaths, loadFileExplorerPinnedPaths, loadFileRecoveryItems, loadFileTree, loadFolderChildren, loadingFolderPaths, loadingFolderPathsRef, loadPathAncestors, monacoControllerRef, navigate, notifyPathReferenceRisk, openFileInWorksurface, pathOperationJobs, persistFileExplorerExpandedPaths, persistFileExplorerPinnedPaths, pinnedBatchTargets, pinnedFilePaths, pushFileOperationHistory, readWorkspaceDirectory, recoverableFileOperationCount, refreshDirectory, revealedPathAttemptsRef, runWorkspaceExternalImportJob, runWorkspacePathOperationJob, selectedBatchTargets, selectedExplorerPaths, selectedFile, selectedFileRef, selectedSessionOpenKindKey, sessionFocus, sessionOpenKind, sessionOpenKinds, sessionRecoveryIds, setActiveView, setBatchProcessing, setCurrentWorkspace, setEditMenuOpen, setExpandedFolderPaths, setFileBaselineContents, setFileData, setFileEditorPreferences, setFileError, setFileLoading, setFileMenuOpen, setFileOperationHistory, setFileRecoveryItems, setFileTree, setFolderLoading, setLoadingFolderPaths, setPathOperationJobs, setPinnedFilePaths, setSelectedExplorerPaths, setSelectedFile, setSessionFocus, setSessionOpenKinds, setTreeError, setTreeLoading, setUndoAvailabilityByPath, setUnsavedDrafts, setWorkspaceBootstrapError, setWorkspaceBootstrapping, setWorkspaces, showFileMenu, standalonePersistentRecoveryItems, t, undoableFilePaths, undoAvailabilityByPath, unsavedDrafts, upsertPathOperationJob, useWorktree, viewerHighlightRange, viewerStatusItems, waitForPathOperationJob, workspaceBootstrapError, workspaceBootstrapping, workspaceDisplayName, workspaceFileOperationContext, workspaces, workspaceTitle, workspaceWatchPendingFullRefreshRef, workspaceWatchPendingParentsRef, workspaceWatchPendingSelectedFileRef, workspaceWatchRefreshTimerRef, worksurfaceTree } = workspace
  const canPrepareSessionWorktree = useWorkbenchStore(canUseSessionWorktree)
  const handleCreateEntry = useCallback(async (
    kind: 'file' | 'folder',
    relativePath: string,
    options?: { collisionStrategy?: WorkspacePathCollisionStrategy },
  ) => {
    const workspacePath = activeWorkspacePath
    const wb = window.workbench
    if (
      !workspacePath
      || (kind === 'file' && !wb?.createWorkspaceFile)
      || (kind === 'folder' && !wb?.createWorkspaceFolder)
    ) {
      addToast({ message: t('filesView.fileActions.unavailable'), type: 'warning' })
      return
    }

    try {
      const result = kind === 'folder'
        ? await wb.createWorkspaceFolder(
          workspacePath,
          relativePath,
          workspaceFileOperationContext,
          options?.collisionStrategy,
        )
        : await wb.createWorkspaceFile(
          workspacePath,
          relativePath,
          '',
          workspaceFileOperationContext,
          options?.collisionStrategy,
        )
      notifyPathReferenceRisk(result)
      const nextPath = typeof result?.path === 'string' && result.path.trim()
        ? result.path
        : normalizeTreePath(relativePath)
      const parentPath = getParentFolderPath(nextPath)

      await refreshDirectory(workspacePath, parentPath)
      if (kind === 'folder') {
        await loadFolderChildren(nextPath, { workspacePath, force: true })
        await persistFileExplorerExpandedPaths(workspacePath, [...expandedFolderPathsRef.current, nextPath])
      } else {
        await loadPathAncestors(workspacePath, nextPath)
        setSelectedFile(nextPath)
        setSessionFocus({ path: nextPath, source: 'files' })
        openFileInWorksurface(nextPath, 'files')
        await loadFileContent(workspacePath, nextPath)
      }

      pushFileOperationHistory({
        operation: 'create',
        path: nextPath,
        kind,
      })
    } catch (error) {
      addToast({
        message: t('filesView.fileActions.createFailed', {
          message: resolveWorkspaceMutationErrorMessage(t, error, {
            targetName: getEntryBasename(relativePath),
          }),
        }),
        type: 'error',
      })
      throw error
    }
  }, [
    activeWorkspacePath,
    addToast,
    loadFileContent,
    loadFolderChildren,
    loadPathAncestors,
    notifyPathReferenceRisk,
    openFileInWorksurface,
    persistFileExplorerExpandedPaths,
    pushFileOperationHistory,
    refreshDirectory,
    setSessionFocus,
    t,
    workspaceFileOperationContext,
  ])

  const syncRelocatedEntryState = useCallback(async (
    workspacePath: string,
    result: WorkspacePathMutationResult | null | undefined,
    fallbackPreviousPath: string,
    fallbackNextPath: string,
  ) => {
    const nextPath = typeof result?.path === 'string' && result.path.trim()
      ? result.path
      : fallbackNextPath
    const entryKind: 'file' | 'folder' = result?.kind === 'folder' ? 'folder' : 'file'
    const previousPath = normalizeTreePath(result?.previousPath ?? fallbackPreviousPath)

    if (pinnedFilePaths.some((path) => entryKind === 'folder' ? isSameOrDescendantPath(previousPath, path) : path === previousPath)) {
      await persistFileExplorerPinnedPaths(
        workspacePath,
        pinnedFilePaths.map((path) => remapPathForMutation(path, previousPath, nextPath, entryKind)),
      )
    }

    if (entryKind === 'folder') {
      await persistFileExplorerExpandedPaths(
        workspacePath,
        expandedFolderPaths.map((path) => remapPathForMutation(path, previousPath, nextPath, entryKind)),
      )
    }

    setUnsavedDrafts((current) => remapWorkspaceDraftRecords(current, filesDraftOwnerScope, previousPath, nextPath, entryKind))
    setFileBaselineContents((current) => remapWorkspaceDraftRecords(current, filesDraftOwnerScope, previousPath, nextPath, entryKind))
    setUndoAvailabilityByPath((current) => {
      let changed = false
      const next: typeof current = {}
      for (const [path, canUndo] of Object.entries(current)) {
        const nextUndoPath = remapPathForMutation(path, previousPath, nextPath, entryKind)
        next[nextUndoPath] = canUndo
        changed ||= nextUndoPath !== path
      }
      return changed ? next : current
    })
    monacoControllerRef.current?.removeResource(buildWorkspaceDraftKey(filesDraftOwnerScope, previousPath))

    await refreshDirectory(workspacePath, getParentFolderPath(previousPath))
    const nextParentPath = getParentFolderPath(nextPath)
    if (nextParentPath !== getParentFolderPath(previousPath)) {
      await refreshDirectory(workspacePath, nextParentPath)
    }

    const selectedPathAffected = entryKind === 'file'
      ? selectedFile === previousPath
      : Boolean(selectedFile && isSameOrDescendantPath(previousPath, selectedFile))
    const nextSelectedPath = selectedPathAffected
      ? entryKind === 'file'
        ? nextPath
        : selectedFile
          ? remapPathForMutation(selectedFile, previousPath, nextPath, entryKind)
          : nextPath
      : selectedFile
    if (nextSelectedPath && selectedPathAffected) {
      await loadPathAncestors(workspacePath, nextSelectedPath)
      setSelectedFile(nextSelectedPath)
      setSessionFocus({ path: nextSelectedPath, source: 'files' })
      openFileInWorksurface(nextSelectedPath, 'files')
    } else if (
      sessionFocus.path
      && (entryKind === 'folder' ? isSameOrDescendantPath(previousPath, sessionFocus.path) : sessionFocus.path === previousPath)
    ) {
      setSessionFocus({
        path: remapPathForMutation(sessionFocus.path, previousPath, nextPath, entryKind),
        source: 'files',
      })
    }

    return {
      nextPath,
      previousPath,
      entryKind,
    }
  }, [
    expandedFolderPaths,
    filesDraftOwnerScope,
    loadPathAncestors,
    openFileInWorksurface,
    persistFileExplorerExpandedPaths,
    persistFileExplorerPinnedPaths,
    pinnedFilePaths,
    refreshDirectory,
    selectedFile,
    sessionFocus.path,
    setSessionFocus,
  ])

  const handleRenameEntry = useCallback(async (
    relativePath: string,
    nextName: string,
    options?: { collisionStrategy?: WorkspacePathCollisionStrategy },
  ) => {
    const workspacePath = activeWorkspacePath
    const wb = window.workbench
    if (!workspacePath || !wb?.renameWorkspaceEntry) {
      addToast({ message: t('filesView.fileActions.unavailable'), type: 'warning' })
      return
    }

    try {
      const result = await wb.renameWorkspaceEntry(
        workspacePath,
        relativePath,
        nextName,
        workspaceFileOperationContext,
        options?.collisionStrategy,
      )
      const { nextPath } = await syncRelocatedEntryState(workspacePath, result, relativePath, relativePath)

      notifyPathReferenceRisk(result)
      pushFileOperationHistory({
        operation: 'rename',
        path: nextPath,
        previousPath: relativePath,
        kind: result?.kind === 'folder' ? 'folder' : 'file',
      })
    } catch (error) {
      addToast({
        message: t('filesView.fileActions.renameFailed', {
          message: resolveWorkspaceMutationErrorMessage(t, error, {
            targetName: nextName.trim() || getEntryBasename(relativePath),
          }),
        }),
        type: 'error',
      })
      throw error
    }
  }, [
    activeWorkspacePath,
    addToast,
    notifyPathReferenceRisk,
    pushFileOperationHistory,
    syncRelocatedEntryState,
    t,
    workspaceFileOperationContext,
  ])

  const handleMoveEntry = useCallback(async (
    relativePath: string,
    targetParentPath: string,
    nextName?: string,
    options?: { collisionStrategy?: WorkspacePathCollisionStrategy },
  ) => {
    const workspacePath = activeWorkspacePath
    const wb = window.workbench
    if (!workspacePath || !wb?.moveWorkspaceEntry) {
      addToast({ message: t('filesView.fileActions.unavailable'), type: 'warning' })
      return null
    }

    try {
      const knownEntry = findFileTreeNode(fileTree, relativePath)
      const result = knownEntry?.isFolder
        ? await runWorkspacePathOperationJob({
          operation: 'move',
          folderPath: workspacePath,
          relativePath,
          targetParentPath,
          nextName,
          collisionStrategy: options?.collisionStrategy ?? 'error',
          context: workspaceFileOperationContext,
        })
        : await wb.moveWorkspaceEntry(
          workspacePath,
          relativePath,
          targetParentPath,
          nextName,
          workspaceFileOperationContext,
          options?.collisionStrategy,
        )
      const syncResult = await syncRelocatedEntryState(
        workspacePath,
        result,
        relativePath,
        typeof result?.path === 'string' && result.path.trim() ? result.path : relativePath,
      )
      notifyPathReferenceRisk(result)
      pushFileOperationHistory({
        operation: 'move',
        path: syncResult.nextPath,
        previousPath: syncResult.previousPath,
        kind: syncResult.entryKind,
      })
      return result
    } catch (error) {
      addToast({
        message: t('filesView.fileActions.moveFailed', {
          message: resolveWorkspaceMutationErrorMessage(t, error, {
            targetName: nextName?.trim() || getEntryBasename(relativePath),
          }),
        }),
        type: 'error',
      })
      throw error
    }
  }, [
    activeWorkspacePath,
    addToast,
    fileTree,
    notifyPathReferenceRisk,
    pushFileOperationHistory,
    runWorkspacePathOperationJob,
    syncRelocatedEntryState,
    t,
    workspaceFileOperationContext,
  ])

  const handleCopyEntry = useCallback(async (
    relativePath: string,
    targetParentPath: string,
    nextName?: string,
    options?: { collisionStrategy?: WorkspacePathCollisionStrategy },
  ) => {
    const workspacePath = activeWorkspacePath
    const wb = window.workbench
    if (!workspacePath || !wb?.copyWorkspaceEntry) {
      addToast({ message: t('filesView.fileActions.unavailable'), type: 'warning' })
      return null
    }

    try {
      const knownEntry = findFileTreeNode(fileTree, relativePath)
      const result = knownEntry?.isFolder
        ? await runWorkspacePathOperationJob({
          operation: 'copy',
          folderPath: workspacePath,
          relativePath,
          targetParentPath,
          nextName,
          collisionStrategy: options?.collisionStrategy ?? 'error',
          context: workspaceFileOperationContext,
        })
        : await wb.copyWorkspaceEntry(
          workspacePath,
          relativePath,
          targetParentPath,
          nextName,
          workspaceFileOperationContext,
          options?.collisionStrategy,
        )
      notifyPathReferenceRisk(result)
      const nextPath = typeof result?.path === 'string' && result.path.trim()
        ? result.path
        : relativePath
      await refreshDirectory(workspacePath, getParentFolderPath(nextPath))
      if (result?.kind === 'folder') {
        await loadFolderChildren(nextPath, { workspacePath, force: true })
      }
      pushFileOperationHistory({
        operation: 'copy',
        path: nextPath,
        previousPath: relativePath,
        kind: result?.kind === 'folder' ? 'folder' : 'file',
      })
      return result
    } catch (error) {
      addToast({
        message: t('filesView.fileActions.copyFailed', {
          message: resolveWorkspaceMutationErrorMessage(t, error, {
            targetName: nextName?.trim() || getEntryBasename(relativePath),
          }),
        }),
        type: 'error',
      })
      throw error
    }
  }, [
    activeWorkspacePath,
    addToast,
    fileTree,
    loadFolderChildren,
    notifyPathReferenceRisk,
    pushFileOperationHistory,
    refreshDirectory,
    runWorkspacePathOperationJob,
    t,
    workspaceFileOperationContext,
  ])

  const handleImportExternalEntry = useCallback(async (
    entry: FileExplorerExternalEntry,
    targetParentPath: string,
    options?: { collisionStrategy?: WorkspacePathCollisionStrategy },
  ) => {
    const workspacePath = activeWorkspacePath
    if (!workspacePath) {
      addToast({ message: t('filesView.fileActions.unavailable'), type: 'warning' })
      return
    }

    try {
      const result = await runWorkspaceExternalImportJob({
        folderPath: workspacePath,
        sourceToken: entry.sourceToken,
        targetParentPath,
        nextName: entry.name,
        collisionStrategy: options?.collisionStrategy ?? 'dedupe',
        context: workspaceFileOperationContext,
      })
      const nextPath = typeof result?.path === 'string' && result.path.trim()
        ? result.path
        : targetParentPath
      await refreshDirectory(workspacePath, getParentFolderPath(nextPath))
      if (result?.kind === 'folder') {
        await loadFolderChildren(nextPath, { workspacePath, force: true })
      }
      pushFileOperationHistory({
        operation: 'import',
        path: nextPath,
        previousPath: null,
        kind: result?.kind === 'folder' ? 'folder' : 'file',
      })
      if (result?.kind === 'file') {
        openFileInWorksurface(nextPath, 'files')
        setSessionFocus({ path: nextPath, source: 'files' })
        await loadFileContent(workspacePath, nextPath)
      }
      addToast({
        message: t('filesView.fileActions.imported', {
          name: nextPath.split('/').pop() || entry.name,
        }),
        type: 'success',
      })
    } catch (error) {
      addToast({
        message: t('filesView.fileActions.importFailed', {
          message: resolveWorkspaceMutationErrorMessage(t, error, {
            targetName: entry.name,
          }),
        }),
        type: 'error',
      })
      throw error
    }
  }, [
    activeWorkspacePath,
    addToast,
    loadFileContent,
    loadFolderChildren,
    openFileInWorksurface,
    pushFileOperationHistory,
    refreshDirectory,
    runWorkspaceExternalImportJob,
    setSessionFocus,
    t,
    workspaceFileOperationContext,
  ])

  const handleTogglePinFile = useCallback(async (relativePath: string) => {
    const workspacePath = activeWorkspacePath
    if (!workspacePath) {
      addToast({ message: t('filesView.fileActions.unavailable'), type: 'warning' })
      return
    }

    const isPinned = pinnedFilePaths.includes(relativePath)
    const nextPinnedPaths = isPinned
      ? pinnedFilePaths.filter((path) => path !== relativePath)
      : [...pinnedFilePaths, relativePath]

    await persistFileExplorerPinnedPaths(workspacePath, nextPinnedPaths)
  }, [activeWorkspacePath, addToast, persistFileExplorerPinnedPaths, pinnedFilePaths, t])

  const handleCopyPath = useCallback(async (relativePath: string) => {
    const workspacePath = activeWorkspacePath
    if (!workspacePath || !navigator.clipboard?.writeText) {
      addToast({ message: t('filesView.fileActions.unavailable'), type: 'warning' })
      return
    }

    try {
      await navigator.clipboard.writeText(buildAbsoluteWorkspaceEntryPath(workspacePath, relativePath))
    } catch (error) {
      addToast({
        message: t('filesView.fileActions.copyPathFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
        type: 'error',
      })
    }
  }, [activeWorkspacePath, addToast, t])

  const handleCopyPaths = useCallback(async (relativePaths: string[]) => {
    const workspacePath = activeWorkspacePath
    const normalizedPaths = [...new Set(relativePaths.map(normalizeTreePath).filter(Boolean))]
    if (normalizedPaths.length === 0) {
      return
    }
    if (normalizedPaths.length === 1) {
      await handleCopyPath(normalizedPaths[0])
      return
    }
    if (!workspacePath || !navigator.clipboard?.writeText) {
      addToast({ message: t('filesView.fileActions.unavailable'), type: 'warning' })
      return
    }

    try {
      await navigator.clipboard.writeText(
        normalizedPaths.map((path) => buildAbsoluteWorkspaceEntryPath(workspacePath, path)).join('\n'),
      )
    } catch (error) {
      addToast({
        message: t('filesView.fileActions.copyPathFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
        type: 'error',
      })
    }
  }, [activeWorkspacePath, addToast, handleCopyPath, t])

  const handleOpenEntryInSystem = useCallback(async (relativePath: string) => {
    const workspacePath = activeWorkspacePath
    const wb = window.workbench
    if (!workspacePath || !wb?.openPathInSystem) {
      addToast({ message: t('filesView.fileActions.unavailable'), type: 'warning' })
      return
    }

    try {
      const result = await wb.openPathInSystem({ folderPath: workspacePath, relativePath })
      if (result && result.ok === false) {
        throw new Error(result.message || t('filesView.fileActions.unknownFailed'))
      }
    } catch (error) {
      addToast({
        message: t('filesView.fileActions.openInSystemFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
        type: 'error',
      })
    }
  }, [activeWorkspacePath, addToast, t])

  const handleRevealEntryInSystem = useCallback(async (relativePath: string) => {
    const workspacePath = activeWorkspacePath
    const wb = window.workbench
    if (!workspacePath || !wb?.revealPathInSystem) {
      addToast({ message: t('filesView.fileActions.unavailable'), type: 'warning' })
      return
    }

    try {
      const result = await wb.revealPathInSystem({ folderPath: workspacePath, relativePath })
      if (result && result.ok === false) {
        throw new Error(result.message || t('filesView.fileActions.unknownFailed'))
      }
    } catch (error) {
      addToast({
        message: t('filesView.fileActions.revealInSystemFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
        type: 'error',
      })
    }
  }, [activeWorkspacePath, addToast, t])

  const handleBatchProcessTargets = useCallback(async (operation: WorkspaceBatchOperation) => {
    const workspacePath = activeWorkspacePath
    const wb = window.workbench
    if (!workspacePath || !wb?.batchProcessWorkspaceFiles) {
      addToast({ message: t('filesView.batch.unavailable'), type: 'warning' })
      return
    }
    if (batchTargets.length === 0) {
      addToast({ message: t('filesView.batch.noTargets'), type: 'warning' })
      return
    }

    setBatchProcessing(true)
    try {
      const result = await wb.batchProcessWorkspaceFiles(workspacePath, batchTargets, operation, {
        keyframeMode: operation === 'extract-keyframes' ? 'scene' : undefined,
      }, workspaceFileOperationContext)
      addToast({
        message: t('filesView.batch.completed', {
          operation: t(`filesView.batch.operation.${operation}`),
          total: result.total,
          succeeded: result.succeeded,
          failed: result.failed,
        }),
        type: result.failed > 0 ? 'warning' : 'success',
        duration: 5200,
      })
      try {
        await loadFileTree(workspacePath)
        const firstOutput = result.items.find((item) => item.ok && item.outputRelativePath)?.outputRelativePath
        if (result.succeeded === 1 && firstOutput) {
          try { await loadPathAncestors(workspacePath, firstOutput) }
          catch (error) {
            addToast({ message: t('filesView.loadFileTreeFallback', { message: error instanceof Error ? error.message : String(error) }), type: 'warning' })
          }
          setSelectedFile(firstOutput)
          setSessionFocus({ path: firstOutput, source: 'files' })
          openFileInWorksurface(firstOutput, 'files')
          await loadFileContent(workspacePath, firstOutput)
        }
      } catch (error) {
        // Refreshing the view cannot change the completed batch's outcome.
        addToast({ message: t('filesView.loadFileTreeFallback', { message: error instanceof Error ? error.message : String(error) }), type: 'warning' })
      }
    } catch (error) {
      addToast({
        message: t('filesView.batch.failed', {
          operation: t(`filesView.batch.operation.${operation}`),
          message: error instanceof Error ? error.message : String(error),
        }),
        type: 'error',
        duration: 5200,
      })
    } finally {
      setBatchProcessing(false)
    }
  }, [activeWorkspacePath, addToast, batchTargets, loadFileContent, loadFileTree, loadPathAncestors, openFileInWorksurface, setSessionFocus, t, workspaceFileOperationContext])

  const confirmDelete = useScopedConfirmation({ workspace, visible })
  const deletingEntries = useRef(new Set<string>())
  const handleDeleteEntry = useCallback(async (
    relativePath: string,
    permanent = false,
    options?: { operationGroupId?: string | null; skipConfirm?: boolean },
  ) => {
    const workspacePath = activeWorkspacePath
    const wb = window.workbench
    if (!workspacePath || !wb?.deleteWorkspaceEntry) {
      addToast({ message: t('filesView.fileActions.unavailable'), type: 'warning' })
      return
    }

    const fileName = relativePath.split('/').pop() || relativePath
    const entryKey = JSON.stringify([filesDraftOwnerScope, normalizeTreePath(relativePath)])
    if (deletingEntries.current.has(entryKey)) return
    deletingEntries.current.add(entryKey)
    try {
      const operationContext = options?.operationGroupId
        ? { ...(workspaceFileOperationContext ?? {}), operationGroupId: options.operationGroupId }
        : workspaceFileOperationContext
      const knownEntry = findFileTreeNode(fileTree, relativePath)
      if (!options?.skipConfirm) {
        const label = t(permanent ? 'trashCenter.permanentDelete' : 'files.sourceEditor.delete')
        // A direct editor path may be outside the loaded tree. Preserve null
        // lookups while checking the selected resource and draft owner too.
        const confirmed = await confirmDelete(entryKey, {
          title: label,
          body: t(permanent ? 'filesView.fileActions.confirmPermanentDelete' : 'filesView.fileActions.confirmRecycleDelete', { name: relativePath }),
          label,
          tone: 'danger',
        }, ({ workspace: next, visible: shown }) => shown
          && next.activeWorkspacePath === workspacePath && next.filesDraftOwnerScope === filesDraftOwnerScope
          && next.workspaceFileOperationContext === workspaceFileOperationContext
          && next.selectedFile === selectedFile && next.filesWorksurface.selectedPath === filesWorksurface.selectedPath
          && next.filesWorksurface.editor === filesWorksurface.editor
          && (relativePath !== selectedFile || next.currentFileResource === currentFileResource)
          && (next.fileTree === fileTree || findFileTreeNode(next.fileTree, relativePath) === knownEntry))
        if (!confirmed) return
      }
      const result = knownEntry?.isFolder
        ? await runWorkspacePathOperationJob({
          operation: 'delete',
          folderPath: workspacePath,
          relativePath,
          permanent,
          context: operationContext,
        })
        : await wb.deleteWorkspaceEntry(workspacePath, relativePath, permanent, operationContext)
      notifyPathReferenceRisk(result)
      const entryKind = result?.kind === 'folder' ? 'folder' : 'file'
      const removedPath = normalizeTreePath(result?.path ?? relativePath)
      setUnsavedDrafts((current) => removeWorkspaceDraftRecordsUnderPath(current, filesDraftOwnerScope, removedPath, entryKind))
      setFileBaselineContents((current) => removeWorkspaceDraftRecordsUnderPath(current, filesDraftOwnerScope, removedPath, entryKind))
      setUndoAvailabilityByPath((current) => {
        let changed = false
        const next: typeof current = {}
        for (const [path, canUndo] of Object.entries(current)) {
          const shouldRemove = entryKind === 'folder'
            ? isSameOrDescendantPath(removedPath, path)
            : path === removedPath
          if (shouldRemove) {
            changed = true
            continue
          }
          next[path] = canUndo
        }
        return changed ? next : current
      })
      monacoControllerRef.current?.removeResource(buildWorkspaceDraftKey(filesDraftOwnerScope, removedPath))
      if (pinnedFilePaths.some((path) => entryKind === 'folder' ? isSameOrDescendantPath(removedPath, path) : path === removedPath)) {
        await persistFileExplorerPinnedPaths(
          workspacePath,
          pinnedFilePaths.filter((path) => !(entryKind === 'folder' ? isSameOrDescendantPath(removedPath, path) : path === removedPath)),
        )
      }
      if (entryKind === 'folder' && expandedFolderPaths.some((path) => isSameOrDescendantPath(removedPath, path))) {
        await persistFileExplorerExpandedPaths(
          workspacePath,
          expandedFolderPaths.filter((path) => !isSameOrDescendantPath(removedPath, path)),
        )
      }
      const nextTree = await refreshDirectory(workspacePath, getParentFolderPath(removedPath))
      const selectedPathRemoved = selectedFile
        ? (entryKind === 'folder' ? isSameOrDescendantPath(removedPath, selectedFile) : selectedFile === removedPath)
        : false
      if (selectedPathRemoved) {
        const nextSelection = resolveSelectableFilePath(nextTree, [
          filesWorksurface.selectedPath && isSameOrDescendantPath(removedPath, filesWorksurface.selectedPath) ? null : filesWorksurface.selectedPath,
          sessionFocus.path && isSameOrDescendantPath(removedPath, sessionFocus.path) ? null : sessionFocus.path,
        ])
        setSelectedFile(nextSelection)
        setSessionFocus(nextSelection
          ? { path: nextSelection, source: 'files' }
          : { path: null, source: 'files' })
        if (nextSelection) {
          openFileInWorksurface(nextSelection, 'files')
        } else {
          if (filesWorksurface.editor) openFileInWorksurface('', 'files')
          setFileData(null)
          setFileError(null)
        }
      } else if (sessionFocus.path && isSameOrDescendantPath(removedPath, sessionFocus.path)) {
        setSessionFocus({ path: null, source: 'files' })
      }

      addToast({
        message: permanent
          ? t('filesView.fileActions.permanentlyDeleted', { name: fileName })
          : t('filesView.fileActions.movedToRecycleBin', { name: fileName }),
        type: 'success',
      })
      pushFileOperationHistory({
        operation: 'delete',
        path: removedPath,
        kind: entryKind,
        recoveryId: result?.recoveryId ?? null,
      })
      if (typeof result?.recoveryId === 'string') {
        void loadFileRecoveryItems(workspacePath)
      }
    } catch (error) {
      addToast({
        message: permanent
          ? t('filesView.fileActions.permanentDeleteFailed', {
              message: error instanceof Error ? error.message : String(error),
            })
          : t('filesView.fileActions.recycleDeleteFailed', {
              message: error instanceof Error ? error.message : String(error),
            }),
        type: 'error',
      })
      throw error
    } finally {
      deletingEntries.current.delete(entryKey)
    }
  }, [
    activeWorkspacePath,
    addToast,
    confirmDelete,
    currentFileResource,
    expandedFolderPaths,
    fileTree,
    filesDraftOwnerScope,
    filesWorksurface.selectedPath,
    filesWorksurface.editor,
    loadFileRecoveryItems,
    notifyPathReferenceRisk,
    openFileInWorksurface,
    persistFileExplorerExpandedPaths,
    persistFileExplorerPinnedPaths,
    pinnedFilePaths,
    pushFileOperationHistory,
    refreshDirectory,
    runWorkspacePathOperationJob,
    selectedFile,
    sessionFocus.path,
    setSessionFocus,
    t,
    workspaceFileOperationContext,
  ])

  const handleUndoFileOperation = useCallback(async (entryId?: string) => {
    const workspacePath = activeWorkspacePath
    const wb = window.workbench
    const entry = entryId
      ? fileOperationHistory.find((candidate) => candidate.id === entryId)
      : fileOperationHistory[0]
    if (!workspacePath || !wb || !entry) {
      addToast({ message: t('filesView.history.empty'), type: 'warning' })
      return
    }

    const removeHistoryEntry = () => {
      setFileOperationHistory((current) => current.filter((candidate) => candidate.id !== entry.id))
    }

    try {
      if (entry.operation === 'create' || entry.operation === 'copy' || entry.operation === 'import') {
        if (!wb.deleteWorkspaceEntry) {
          throw new Error(t('filesView.fileActions.unavailable'))
        }
        const result = await wb.deleteWorkspaceEntry(workspacePath, entry.path, false, workspaceFileOperationContext)
        await refreshDirectory(workspacePath, getParentFolderPath(entry.path))
        if (selectedFile === entry.path) {
          setSelectedFile('')
          openFileInWorksurface('', 'files')
          setSessionFocus({ path: null, source: 'files' })
          setFileData(null)
          setFileError(null)
        }
        if (typeof result?.recoveryId === 'string') {
          await loadFileRecoveryItems(workspacePath)
        }
        removeHistoryEntry()
        addToast({ message: t('filesView.history.undoCompleted'), type: 'success' })
        return
      }

      if ((entry.operation === 'rename' || entry.operation === 'move') && entry.previousPath) {
        if (!wb.moveWorkspaceEntry) {
          throw new Error(t('filesView.fileActions.unavailable'))
        }
        const result = await wb.moveWorkspaceEntry(
          workspacePath,
          entry.path,
          getParentFolderPath(entry.previousPath),
          getEntryBasename(entry.previousPath),
          workspaceFileOperationContext,
          'error',
        )
        await syncRelocatedEntryState(workspacePath, result, entry.path, entry.previousPath)
        removeHistoryEntry()
        addToast({ message: t('filesView.history.undoCompleted'), type: 'success' })
        return
      }

      if ((entry.operation === 'delete' || entry.operation === 'write') && entry.recoveryId) {
        if (!wb.restoreWorkspaceFileRecovery) {
          throw new Error(t('filesView.fileActions.unavailable'))
        }
        const result = await wb.restoreWorkspaceFileRecovery(
          workspacePath,
          entry.recoveryId,
          entry.operation === 'write' ? 'replace' : 'dedupe',
          workspaceFileOperationContext,
        )
        await refreshDirectory(workspacePath, getParentFolderPath(result.path))
        if (entry.operation === 'write' && selectedFile === entry.path) {
          await loadFileContent(workspacePath, entry.path)
        }
        removeHistoryEntry()
        addToast({ message: t('filesView.history.undoCompleted'), type: 'success' })
        return
      }

      throw new Error(t('filesView.history.recoveryUnavailable'))
    } catch (error) {
      addToast({
        message: t('filesView.history.undoFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
        type: 'error',
      })
    }
  }, [
    activeWorkspacePath,
    addToast,
    fileOperationHistory,
    loadFileContent,
    loadFileRecoveryItems,
    openFileInWorksurface,
    refreshDirectory,
    selectedFile,
    setSessionFocus,
    syncRelocatedEntryState,
    t,
    workspaceFileOperationContext,
  ])

  const handleRestoreFileRecoveryRecord = useCallback(async (recoveryId: string) => {
    const workspacePath = activeWorkspacePath
    const wb = window.workbench
    const record = fileRecoveryItems.find((candidate) => candidate.id === recoveryId)
    if (!workspacePath || !wb?.restoreWorkspaceFileRecovery || !record) {
      addToast({ message: t('filesView.history.recoveryUnavailable'), type: 'warning' })
      return
    }

    try {
      const result = await wb.restoreWorkspaceFileRecovery(
        workspacePath,
        recoveryId,
        record.operation === 'write' ? 'replace' : 'dedupe',
        workspaceFileOperationContext,
      )
      await refreshDirectory(workspacePath, getParentFolderPath(result.path))
      if (selectedFile === record.path || selectedFile === result.path) {
        await loadFileContent(workspacePath, result.path)
      }
      await loadFileRecoveryItems(workspacePath)
      addToast({ message: t('filesView.history.undoCompleted'), type: 'success' })
    } catch (error) {
      addToast({
        message: t('filesView.history.undoFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
        type: 'error',
      })
    }
  }, [
    activeWorkspacePath,
    addToast,
    fileRecoveryItems,
    loadFileContent,
    loadFileRecoveryItems,
    refreshDirectory,
    selectedFile,
    t,
    workspaceFileOperationContext,
  ])

  const handleRestoreFileRecoveryGroup = useCallback(async (
    groupKey: WorkspaceFileRecoveryGroupKey,
    groupId: string,
  ) => {
    const workspacePath = activeWorkspacePath
    const wb = window.workbench
    const group = commandRecoveryGroups.find((candidate) => (
      candidate.groupKey === groupKey && candidate.id === groupId
    ))
    if (!workspacePath || !wb?.restoreWorkspaceFileRecoveryGroup || !group) {
      addToast({ message: t('filesView.history.recoveryUnavailable'), type: 'warning' })
      return
    }

    try {
      const result = await wb.restoreWorkspaceFileRecoveryGroup(
        workspacePath,
        groupId,
        groupKey,
        'replace',
        workspaceFileOperationContext,
      )
      const parentPaths = new Set([
        ...group.records.map((record) => getParentFolderPath(record.path)),
        ...result.restored.map((record) => getParentFolderPath(record.path)),
      ])
      for (const parentPath of parentPaths) {
        await refreshDirectory(workspacePath, parentPath)
      }
      if (selectedFile && group.records.some((record) => record.path === selectedFile)) {
        await loadFileContent(workspacePath, selectedFile)
      }
      await loadFileRecoveryItems(workspacePath)
      addToast({
        message: result.skipped.length > 0
          ? t('filesView.history.restoreGroupPartial', {
              count: result.restored.length,
              skipped: result.skipped.length,
            })
          : t('filesView.history.restoreGroupCompleted', { count: result.restored.length }),
        type: result.restored.length > 0 ? 'success' : 'warning',
      })
    } catch (error) {
      addToast({
        message: t('filesView.history.undoFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
        type: 'error',
      })
    }
  }, [
    activeWorkspacePath,
    addToast,
    commandRecoveryGroups,
    loadFileContent,
    loadFileRecoveryItems,
    refreshDirectory,
    selectedFile,
    t,
    workspaceFileOperationContext,
  ])

  const handleSelectOpenKind = useCallback((nextKind: WorkspaceFileOpenKind) => {
    if (!selectedSessionOpenKindKey) {
      return
    }
    setSessionOpenKinds((current) => ({
      ...current,
      [selectedSessionOpenKindKey]: nextKind,
    }))
    setFileMenuOpen(false)
  }, [selectedSessionOpenKindKey])

  useEffect(() => {
    if (!visible) return

    if (activeWorkspace !== currentWorkspace || !currentSessionId || !canPrepareSessionWorktree || !useWorktree || execEnvironment !== 'local') {
      return
    }
    void ensureActiveSessionWorkspace().catch((error) => {
      addToast({
        message: t('filesView.prepareWorktreeFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
        type: 'warning',
      })
    })
  }, [activeWorkspace, currentWorkspace, addToast, canPrepareSessionWorktree, currentSessionId, execEnvironment, t, useWorktree, visible])

  useEffect(() => {
    if (!visible) return

    if (activeWorkspace?.path) {
      return
    }

    let cancelled = false
    setWorkspaceBootstrapping(true)
    setWorkspaceBootstrapError(null)

    void resolveBootstrappedWorkspace({
      currentWorkspace,
      workspaces,
      loadPersisted: () => restorePersistedWorkspaces(window.workbench?.loadWorkspaces),
      ensureDefaultWorkspace: window.workbench?.ensureDefaultLocalWorkspace,
    })
      .then((result) => {
        if (cancelled) return
        if (result.workspaces.length > 0 && workspaces.length === 0) {
          setWorkspaces(result.workspaces)
        }
        if (result.currentWorkspace) {
          setCurrentWorkspace(result.currentWorkspace, { persistSessionPreference: false })
        }
      })
      .catch((error) => {
        if (cancelled) return
        const message = error instanceof Error ? error.message : String(error)
        setWorkspaceBootstrapError(message)
        addToast({ message: t('filesView.restoreWorkspaceFailed', { message }), type: 'warning' })
      })
      .finally(() => {
        if (!cancelled) {
          setWorkspaceBootstrapping(false)
        }
      })

    return () => {
      cancelled = true
    }
  }, [activeWorkspace, addToast, currentWorkspace, setCurrentWorkspace, setWorkspaces, t, workspaces, visible])

  useEffect(() => {
    if (!visible) return

    void loadFileEditorPreferences()
  }, [loadFileEditorPreferences, visible])

  useEffect(() => {
    if (!visible) return

    if (!activeWorkspacePath) {
      setExpandedFolderPaths([])
      return
    }
    void loadFileExplorerExpandedPaths(activeWorkspacePath)
  }, [activeWorkspacePath, loadFileExplorerExpandedPaths, visible])

  useEffect(() => {
    if (!visible) return

    if (!activeWorkspacePath) {
      setPinnedFilePaths([])
      return
    }
    void loadFileExplorerPinnedPaths(activeWorkspacePath)
  }, [activeWorkspacePath, loadFileExplorerPinnedPaths, visible])

  useEffect(() => {
    if (!visible) return

    if (!activeWorkspacePath) {
      setFileRecoveryItems([])
      return
    }
    void loadFileRecoveryItems(activeWorkspacePath)
  }, [activeWorkspacePath, loadFileRecoveryItems, visible])

  useEffect(() => {
    if (!visible) return

    const wb = window.workbench
    if (!activeWorkspacePath || !wb?.watchWorkspaceFiles || !wb?.onWorkspaceFileChanged) {
      return
    }

    const lease = acquireWorkspaceFileWatch({ bridge: wb, folderPath: activeWorkspacePath, context: workspaceFileOperationContext, onChange: handleWorkspaceFileChangeBatch })
    void lease.ready.catch((error) => {
      console.warn('[FilesView] workspace file watcher unavailable:', error)
    })

    return () => {
      lease.release()
      if (workspaceWatchRefreshTimerRef.current) {
        window.clearTimeout(workspaceWatchRefreshTimerRef.current)
        workspaceWatchRefreshTimerRef.current = null
      }
      workspaceWatchPendingParentsRef.current = new Set()
      workspaceWatchPendingFullRefreshRef.current = false
      workspaceWatchPendingSelectedFileRef.current = null
    }
  }, [activeWorkspacePath, handleWorkspaceFileChangeBatch, workspaceFileOperationContext, visible])

  useEffect(() => {
    if (!visible) return

    if (!activeWorkspacePath) {
      setExpandedFolderPaths([])
      return
    }
    void loadFileTree(activeWorkspacePath)
  }, [activeWorkspacePath, loadFileTree, visible])

  useEffect(() => {
    if (!visible) return

    if (!activeWorkspacePath || !selectedFile || treeContainsPath(fileTree, selectedFile)) {
      return
    }

    const revealKey = `${activeWorkspacePath}::${selectedFile}`
    if (!rememberRevealedPathAttempt(revealedPathAttemptsRef.current, revealKey)) {
      return
    }

    void loadPathAncestors(activeWorkspacePath, selectedFile).catch((error) => {
      setTreeError(error instanceof Error ? error.message : String(error))
    })
  }, [activeWorkspacePath, fileTree, loadPathAncestors, selectedFile, visible])

  const localAutoReadKeyRef = useRef<string | null>(null)
  const autoReadKeyRef = workspace.lastRequestedReadKeyRef ?? localAutoReadKeyRef

  useEffect(() => {
    if (!visible) return

    if (!activeWorkspacePath || !selectedFile) {
      localAutoReadKeyRef.current = null
      return
    }
    const isDirectSelection = Boolean(filesWorksurface.editor || filesWorksurface.directPath)
    if (isDirectSelection ? selectedFile !== filesWorksurface.selectedPath : !treeContainsPath(fileTree, selectedFile)) {
      return
    }
    const targetKey = `${normalizeWorkspacePathForCompare(activeWorkspacePath)}::${normalizeTreePath(selectedFile)}::${filesWorksurface.editor ? '1' : '0'}`
    if (autoReadKeyRef.current === targetKey) {
      return
    }
    autoReadKeyRef.current = targetKey
    void loadFileContent(activeWorkspacePath, selectedFile)
  }, [activeWorkspacePath, autoReadKeyRef, fileTree, filesWorksurface.directPath, filesWorksurface.editor, filesWorksurface.selectedPath, loadFileContent, selectedFile, visible])

  useEffect(() => {
    if (!visible) return

    if (!selectedFile) {
      return
    }
    if (availableOpenStrategies.length === 0) {
      return
    }

    if (!selectedSessionOpenKindKey) {
      return
    }

    const currentSessionChoice = sessionOpenKinds[selectedSessionOpenKindKey] ?? null
    if (currentSessionChoice && availableOpenStrategies.some((strategy) => strategy.kind === currentSessionChoice)) {
      return
    }

    setSessionOpenKinds((current) => {
      if (!(selectedSessionOpenKindKey in current)) {
        return current
      }
      const next = { ...current }
      delete next[selectedSessionOpenKindKey]
      return next
    })
  }, [availableOpenStrategies, selectedSessionOpenKindKey, sessionOpenKinds, visible])

  useEffect(() => {
    if (!visible) return

    // An explicit editor or OS-opened file path can be read before or outside visible directory tree rows.
    // Main still performs the same registered-workspace and file checks on the direct read.
    if ((filesWorksurface.editor || filesWorksurface.directPath) && filesWorksurface.selectedPath) {
      if (filesWorksurface.selectedPath !== selectedFile) setSelectedFile(filesWorksurface.selectedPath)
      return
    }
    if (fileTree.length === 0) {
      return
    }
    if (!filesWorksurface.selectedPath || filesWorksurface.selectedPath === selectedFile) {
      if (sessionFocus.path && sessionFocus.path !== selectedFile && treeContainsPath(fileTree, sessionFocus.path)) {
        setSelectedFile(sessionFocus.path)
      }
      return
    }
    if (treeContainsPath(fileTree, filesWorksurface.selectedPath)) {
      setSelectedFile(filesWorksurface.selectedPath)
    } else if (activeWorkspacePath && revealedPathAttemptsRef?.current) {
      const revealKey = `${activeWorkspacePath}::ws::${filesWorksurface.selectedPath}::${filesWorksurface.openedAt ?? 0}`
      if (rememberRevealedPathAttempt(revealedPathAttemptsRef.current, revealKey)) {
        void loadPathAncestors(activeWorkspacePath, filesWorksurface.selectedPath).catch((error) => {
          setTreeError(error instanceof Error ? error.message : String(error))
        })
      }
    }
  }, [activeWorkspacePath, fileTree, filesWorksurface.directPath, filesWorksurface.editor, filesWorksurface.openedAt, filesWorksurface.selectedPath, loadPathAncestors, revealedPathAttemptsRef, selectedFile, sessionFocus.path, sessionFocus.updatedAt, setSelectedFile, setTreeError, visible])

  useEffect(() => {
    if (!visible || !keyboardShortcuts) return

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== 's' || event.shiftKey || !(event.ctrlKey || event.metaKey) || event.altKey) {
        return
      }
      if (!selectedFile || !currentFileEditable) {
        return
      }

      event.preventDefault()
      void handleSaveCurrentFile()
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [currentFileEditable, handleSaveCurrentFile, selectedFile, visible, keyboardShortcuts])

  useEffect(() => {
    if (!visible || !keyboardShortcuts) return

    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== 'Delete'
        || !event.shiftKey
        || event.altKey
        || event.ctrlKey
        || event.metaKey
        || isEditableKeyboardTarget(event.target)
        || !selectedFile
        || !treeContainsPath(fileTree, selectedFile)
      ) {
        return
      }

      event.preventDefault()
      void handleDeleteEntry(selectedFile, true)
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [fileTree, handleDeleteEntry, selectedFile, visible, keyboardShortcuts])

  return { handleBatchProcessTargets, handleCopyEntry, handleCopyPath, handleCopyPaths, handleCreateEntry, handleDeleteEntry, handleImportExternalEntry, handleMoveEntry, handleOpenEntryInSystem, handleRenameEntry, handleRestoreFileRecoveryGroup, handleRestoreFileRecoveryRecord, handleRevealEntryInSystem, handleSelectOpenKind, handleTogglePinFile, handleUndoFileOperation, syncRelocatedEntryState }
}
export type FilesViewMutationController = ReturnType<typeof useFilesViewMutationController>
