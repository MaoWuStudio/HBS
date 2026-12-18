// SPDX-License-Identifier: MPL-2.0
import { pendingGroupRestore } from './recovery/workspace-recovery-group-receipts'
import { runRecoveryTransfers, runRecoveryTransfersAsync, type RecoveryTransfers } from './recovery/workspace-recovery-filesystem-authority'
/** Authorized workspace file mutations and background path-operation jobs. */

import { shell, type BrowserWindow } from 'electron'
import { existsSync, mkdirSync, promises as fsPromises, renameSync, statSync } from 'fs'
import path from 'path'
import { buildWorkspaceResourceId } from './resources/resource-identity'
import type { ResolvedToolExecutionPath, ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import type {
  FileEditorPreferences,
  WorkspaceBatchOperation,
  WorkspaceBatchProcessResult,
  WorkspaceDocumentStructureResult,
  WorkspaceTextExtractionResult,
  WorkspaceTextExtractionProfile,
  WorkspaceKeyframeExtractionResult,
  WorkspaceKeyframeMode,
  WorkspaceMediaDiagnostics,
  WorkspaceMediaCompatibilityResult,
  WorkspaceFileDetectedKind,
  WorkspaceMediaTranscodeResult,
  WorkspaceTextFileWindow,
  WorkspaceTextSearchMatch,
  WorkspaceTextSearchResult,
  WorkspaceFileContent,
  WorkspaceMutationDiagnostic,
  WorkspaceFileOperationContext,
  WorkspaceFileRecoveryGroupKey,
  WorkspaceFileRecoveryGroupRestoreResult,
  WorkspaceFileRecoveryListResult,
  WorkspaceFileRecoveryRecord,
  WorkspaceFileRecoveryState,
  WorkspaceFileNode,
  WorkspacePathCollisionStrategy,
  WorkspacePathOperationJob,
  WorkspacePathOperationJobFailure,
  WorkspacePathOperationJobStartParams,
  WorkspacePathMutationAffectedEntry,
  WorkspacePathMutationKind,
  WorkspacePathMutationOptions,
  WorkspacePathMutationResult,
  WorkspaceRecentWorkListOptions,
  WorkspaceRecentWorkListResult,
} from '@shared/workspace/workspaceFiles'
import type {
  ExtractionRequestedBy,
  SourceResourceRecord,
  SourceResourceKind,
  WorkspaceResourceIndexSnapshot,
} from '@shared/workspace/workspaceResources'
import {
  RecoveryPolicyError,
  createWorkspaceSaveConflictRecoveryPolicy,
} from '@shared/runtime/recoveryPolicy'
import { createWorkspaceFileCodec } from './files/workspace-file-codec'
import {
  WorkspaceMediaOperations,
  type WorkspaceMediaAuthorizedSource,
} from './media/workspace-media-operations'
import { describePlanUsageTarget } from './plans/plan-store-operations'
import { getResourceIndexStore } from './resources/resource-index-store'
import { loadConfig } from '../config/config-store'
import { WorkspaceRecentWorkService } from './recent-work/workspace-recent-work-service'
import {
  WorkspaceExplorerService,
  type WorkspaceChangedFile,
  type WorkspaceFileDiff,
} from './explorer/workspace-explorer-service'
import {
  WorkspaceRegistryService,
  type GitInfo,
  type GitStatus,
  type WorkspaceEntry,
} from './registry/workspace-registry-service'
import type { LocalSpaceConfig, SessionWorkContext } from '@shared/workspace/workContext'
import {
  ensureWorkspaceSidecarDirectorySync,
  resolveWorkspaceSidecarMutationPath,
  resolveWorkspaceSidecarReadPath,
  revalidateWorkspaceSidecarMutationPath,
} from './sidecars/workspace-sidecar-authority'
import {
  captureWorkspaceRecoverySource,
  cleanupWorkspaceRecoverySnapshotItem,
  copyWorkspaceRecoverySource,
  pruneWorkspaceRecoveryItems,
  readWorkspaceRecoveryIndex,
  removeWorkspaceRecoveryTree,
  writePinnedWorkspaceRecoveryFile,
  writeWorkspaceRecoveryIndex,
  type WorkspaceRecoverySourceCapture,
} from './recovery/workspace-recovery-filesystem-authority'
import {
  getWorkspaceFilesystemAuthorityPort,
  type HostAuthorizedPathIdentity,
  type WorkspaceFilesystemAuthorityPort,
} from './files/workspace-filesystem-authority-port'
import {
  WorkspacePathOperationAuthorityError,
  WorkspacePathOperationCancelledError,
  sameStablePathOperationIdentity,
  type WorkspaceEntryRelocation,
  type WorkspaceExternalImportMainStartParams,
  type WorkspacePathOperationJobAuthority,
  type WorkspacePathOperationJobInternal,
  type WorkspacePathOperationMainAuthority,
  type WorkspacePathOperationRequestOwner,
} from './files/workspace-path-operation-authority'
import { WorkspaceManagerFoundation } from './workspace-manager-foundation'

function resolvePathWithinToolExecutionContext(
  ...args: Parameters<WorkspaceFilesystemAuthorityPort['resolvePathWithinToolExecutionContext']>
): ReturnType<WorkspaceFilesystemAuthorityPort['resolvePathWithinToolExecutionContext']> {
  return getWorkspaceFilesystemAuthorityPort().resolvePathWithinToolExecutionContext(...args)
}

function revalidateResolvedToolExecutionMutationPath(
  ...args: Parameters<WorkspaceFilesystemAuthorityPort['revalidateResolvedToolExecutionMutationPath']>
): ReturnType<WorkspaceFilesystemAuthorityPort['revalidateResolvedToolExecutionMutationPath']> {
  return getWorkspaceFilesystemAuthorityPort().revalidateResolvedToolExecutionMutationPath(...args)
}

function resolveHostWorkspaceWriteContext(
  ...args: Parameters<WorkspaceFilesystemAuthorityPort['resolveHostWorkspaceWriteContext']>
): ReturnType<WorkspaceFilesystemAuthorityPort['resolveHostWorkspaceWriteContext']> {
  return getWorkspaceFilesystemAuthorityPort().resolveHostWorkspaceWriteContext(...args)
}

function normalizeFilesystemPathForComparison(
  ...args: Parameters<WorkspaceFilesystemAuthorityPort['normalizeFilesystemPathForComparison']>
): ReturnType<WorkspaceFilesystemAuthorityPort['normalizeFilesystemPathForComparison']> {
  return getWorkspaceFilesystemAuthorityPort().normalizeFilesystemPathForComparison(...args)
}

function captureHostAuthorizedPathIdentity(
  ...args: Parameters<WorkspaceFilesystemAuthorityPort['captureHostAuthorizedPathIdentity']>
): ReturnType<WorkspaceFilesystemAuthorityPort['captureHostAuthorizedPathIdentity']> {
  return getWorkspaceFilesystemAuthorityPort().captureHostAuthorizedPathIdentity(...args)
}

function captureHostReadableFileIdentity(
  ...args: Parameters<WorkspaceFilesystemAuthorityPort['captureHostReadableFileIdentity']>
): ReturnType<WorkspaceFilesystemAuthorityPort['captureHostReadableFileIdentity']> {
  return getWorkspaceFilesystemAuthorityPort().captureHostReadableFileIdentity(...args)
}

function captureHostReadablePathIdentity(
  ...args: Parameters<WorkspaceFilesystemAuthorityPort['captureHostReadablePathIdentity']>
): ReturnType<WorkspaceFilesystemAuthorityPort['captureHostReadablePathIdentity']> {
  return getWorkspaceFilesystemAuthorityPort().captureHostReadablePathIdentity(...args)
}

function createHostReadableFileSnapshot(
  ...args: Parameters<WorkspaceFilesystemAuthorityPort['createHostReadableFileSnapshot']>
): ReturnType<WorkspaceFilesystemAuthorityPort['createHostReadableFileSnapshot']> {
  return getWorkspaceFilesystemAuthorityPort().createHostReadableFileSnapshot(...args)
}

function copyHostAuthorizedFile(
  ...args: Parameters<WorkspaceFilesystemAuthorityPort['copyHostAuthorizedFile']>
): ReturnType<WorkspaceFilesystemAuthorityPort['copyHostAuthorizedFile']> {
  return getWorkspaceFilesystemAuthorityPort().copyHostAuthorizedFile(...args)
}

function copyHostAuthorizedTree(
  ...args: Parameters<WorkspaceFilesystemAuthorityPort['copyHostAuthorizedTree']>
): ReturnType<WorkspaceFilesystemAuthorityPort['copyHostAuthorizedTree']> {
  return getWorkspaceFilesystemAuthorityPort().copyHostAuthorizedTree(...args)
}

function createHostAuthorizedDirectory(
  ...args: Parameters<WorkspaceFilesystemAuthorityPort['createHostAuthorizedDirectory']>
): ReturnType<WorkspaceFilesystemAuthorityPort['createHostAuthorizedDirectory']> {
  return getWorkspaceFilesystemAuthorityPort().createHostAuthorizedDirectory(...args)
}

function removeHostAuthorizedPath(
  ...args: Parameters<WorkspaceFilesystemAuthorityPort['removeHostAuthorizedPath']>
): ReturnType<WorkspaceFilesystemAuthorityPort['removeHostAuthorizedPath']> {
  return getWorkspaceFilesystemAuthorityPort().removeHostAuthorizedPath(...args)
}

function renameHostAuthorizedPath(
  ...args: Parameters<WorkspaceFilesystemAuthorityPort['renameHostAuthorizedPath']>
): ReturnType<WorkspaceFilesystemAuthorityPort['renameHostAuthorizedPath']> {
  return getWorkspaceFilesystemAuthorityPort().renameHostAuthorizedPath(...args)
}

function trashHostAuthorizedPath(
  ...args: Parameters<WorkspaceFilesystemAuthorityPort['trashHostAuthorizedPath']>
): ReturnType<WorkspaceFilesystemAuthorityPort['trashHostAuthorizedPath']> {
  return getWorkspaceFilesystemAuthorityPort().trashHostAuthorizedPath(...args)
}

function writeHostAuthorizedFile(
  ...args: Parameters<WorkspaceFilesystemAuthorityPort['writeHostAuthorizedFile']>
): ReturnType<WorkspaceFilesystemAuthorityPort['writeHostAuthorizedFile']> {
  return getWorkspaceFilesystemAuthorityPort().writeHostAuthorizedFile(...args)
}

export abstract class WorkspaceManagerFileOperations extends WorkspaceManagerFoundation {
  writeFile(...args: Parameters<WorkspaceManagerFileOperations['writeFileSteps']>): WorkspaceFileContent {
    return runRecoveryTransfers(this.writeFileSteps(...args))
  }

  writeFileAsync(...args: Parameters<WorkspaceManagerFileOperations['writeFileSteps']>): Promise<WorkspaceFileContent> {
    return runRecoveryTransfersAsync(this.writeFileSteps(...args))
  }

  private *writeFileSteps(
    folderPath: string,
    relativePath: string,
    content: string,
    expectedLastModifiedAt?: number | null,
    context?: WorkspaceFileOperationContext | null,
  ): RecoveryTransfers<WorkspaceFileContent> {
    const executionContext = this.requirePathOperationWriteContext(folderPath, context)
    const requestedAbsolutePath = this.resolveWorkspacePath(folderPath, relativePath)
    const target = this.resolveExactPathOperationPath(
      executionContext,
      requestedAbsolutePath,
      'write',
      'Workspace file write target',
    )
    const expectedIdentity = captureHostAuthorizedPathIdentity({
      context: executionContext,
      target,
      allowedKinds: ['file'],
    })
    if (expectedIdentity.kind !== 'file') {
      throw new Error('目标不是文件')
    }

    const current = this.fileCodec.readFile(folderPath, relativePath, true)
    if (current.kind !== 'text' || current.readMode === 'metadata') {
      throw new Error('Only fully readable text files can be written')
    }

    if (
      typeof expectedLastModifiedAt === 'number'
      && Number.isFinite(expectedLastModifiedAt)
      && typeof current.lastModifiedAt === 'number'
      && Math.trunc(current.lastModifiedAt) !== Math.trunc(expectedLastModifiedAt)
    ) {
      throw new RecoveryPolicyError(
        createWorkspaceSaveConflictRecoveryPolicy({
          path: relativePath,
          workspaceRoot: folderPath,
          operation: 'workspace.writeFile',
          expectedLastModifiedAt,
          currentLastModifiedAt: current.lastModifiedAt,
          source: context?.source,
        }),
        { message: 'File changed on disk; reopen it before saving' },
      )
    }

    const encoded = this.encodeWorkspaceText(content, current.encoding, current.encodingSource)
    if (!encoded) {
      throw new Error(`当前暂不支持以 ${current.encoding} 编码保存文件`)
    }

    const diagnostics: WorkspaceMutationDiagnostic[] = []
    const recoveryRecord = yield* this.createFileRecoverySnapshotSteps(
      folderPath,
      relativePath,
      'write',
      context,
      undefined,
      executionContext,
      undefined,
      diagnostics,
      false,
      expectedIdentity,
      true,
    )
    let committed: HostAuthorizedPathIdentity | undefined
    yield { write: {
      context: executionContext,
      target,
      expectedIdentity,
      content: encoded,
    }, committed: identity => { committed = identity } }
    try { yield* this.attachAfterSnapshotSteps(folderPath, recoveryRecord, relativePath, executionContext, undefined, committed) }
    catch (error) { diagnostics.push({ kind: 'file-recovery', message: error instanceof Error ? error.message : String(error) }) }
    return {
      ...this.fileCodec.readFile(folderPath, relativePath, true),
      ...(recoveryRecord?.snapshotAvailable ? { recoveryId: recoveryRecord.id } : {}),
      ...(diagnostics.length ? { diagnostics } : {}),
    }
  }

  /**
   * Commit text derived from a Host descriptor-pinned preimage. This path must
   * not re-read the mutation target by pathname: the pinned bytes back both the
   * encoding decision and recovery snapshots, while expectedIdentity binds the
   * final write descriptor to the inspected object.
   */
  writeFileFromPinnedRead(
    folderPath: string,
    relativePath: string,
    content: string,
    pinned: {
      current: WorkspaceFileContent
      rawBuffer: Buffer
      expectedIdentity: HostAuthorizedPathIdentity
    },
    context?: WorkspaceFileOperationContext | null,
  ): WorkspaceFileContent {
    const executionContext = this.requirePathOperationWriteContext(folderPath, context)
    const requestedAbsolutePath = this.resolveWorkspacePathCandidate(folderPath, relativePath)
    const target = this.resolveExactPathOperationPath(
      executionContext,
      requestedAbsolutePath,
      'write',
      'Workspace file write target',
    )
    if (
      this.normalizeAbsolutePathForCompare(pinned.current.absolutePath)
      !== this.normalizeAbsolutePathForCompare(target.absolutePath)
    ) {
      throw new Error('Pinned workspace file does not match the write target')
    }
    if (
      pinned.expectedIdentity.kind !== 'file'
      || pinned.current.kind !== 'text'
      || pinned.current.readMode === 'metadata'
      || !pinned.current.isText
    ) {
      throw new Error('Only fully readable descriptor-pinned text files can be written')
    }

    const encoded = this.encodeWorkspaceText(
      content,
      pinned.current.encoding,
      pinned.current.encodingSource,
    )
    if (!encoded) {
      throw new Error(`当前暂不支持以 ${pinned.current.encoding} 编码保存文件`)
    }

    const diagnostics: WorkspaceMutationDiagnostic[] = []
    const recoveryRecord = this.createFileRecoverySnapshot(
      folderPath,
      relativePath,
      'write',
      context,
      undefined,
      executionContext,
      pinned.rawBuffer,
      diagnostics,
      false,
      pinned.expectedIdentity,
      true,
    )
    const committed = writeHostAuthorizedFile({
      context: executionContext,
      target,
      expectedIdentity: pinned.expectedIdentity,
      content: encoded,
    })
    this.projectCommittedMutation(diagnostics, 'file-recovery', () => this.attachAfterSnapshot(
      folderPath,
      recoveryRecord,
      relativePath,
      executionContext,
      encoded,
      committed.committedIdentity,
    ))
    return {
      path: relativePath,
      absolutePath: target.absolutePath,
      kind: 'text',
      mimeType: pinned.current.mimeType,
      extension: pinned.current.extension,
      content,
      byteLength: committed.byteLength,
      encoding: pinned.current.encoding,
      encodingConfidence: pinned.current.encodingConfidence,
      encodingSource: pinned.current.encodingSource,
      isText: true,
      isPreviewable: true,
      readMode: 'full',
      maxReadableBytes: this.fileCodec.maxFileReadBytes,
      ...(recoveryRecord?.snapshotAvailable ? { recoveryId: recoveryRecord.id } : {}),
      ...(diagnostics.length ? { diagnostics } : {}),
    }
  }

  createFile(
    folderPath: string,
    relativePath: string,
    content = '',
    options?: WorkspacePathMutationOptions,
  ): WorkspacePathMutationResult {
    const normalizedPath = this.normalizeRelativeEntryPath(relativePath)
    if (!normalizedPath) {
      throw new Error('File path cannot be empty')
    }

    const executionContext = this.requirePathOperationWriteContext(folderPath, options?.context)
    const initialAbsolutePath = this.resolveWorkspacePathCandidate(folderPath, normalizedPath)
    const initialTarget = this.resolveExactPathOperationPath(
      executionContext,
      initialAbsolutePath,
      'write',
      'Workspace file create target',
    )
    const parentPath = path.dirname(initialAbsolutePath)
    if (!existsSync(parentPath) || !statSync(parentPath).isDirectory()) {
      throw new Error('Parent folder does not exist')
    }

    const collisionStrategy = options?.collisionStrategy ?? 'error'
    const initialExists = existsSync(initialAbsolutePath)
    const absolutePath = initialExists && collisionStrategy === 'dedupe'
      ? this.resolveDedupedEntryAbsolutePath(parentPath, path.basename(initialAbsolutePath))
      : initialAbsolutePath
    let target = absolutePath === initialAbsolutePath
      ? initialTarget
      : this.resolveExactPathOperationPath(
        executionContext,
        absolutePath,
        'write',
        'Workspace deduplicated file create target',
      )
    const nextPath = path.relative(path.resolve(folderPath), absolutePath).replace(/\\/g, '/')
    let affectedPaths: WorkspacePathMutationAffectedEntry[] = []
    const diagnostics: WorkspaceMutationDiagnostic[] = []

    if (initialExists && collisionStrategy !== 'dedupe') {
      if (collisionStrategy !== 'replace') {
        throw new Error('Target file already exists')
      }
      const replacedIdentity = captureHostAuthorizedPathIdentity({
        context: executionContext,
        target: initialTarget,
        allowedKinds: ['file', 'directory'],
      })
      affectedPaths = this.replaceExistingWorkspaceEntryAuthorized({
        folderPath,
        relativePath: normalizedPath,
        context: options?.context,
        executionContext,
        target: initialTarget,
        expectedIdentity: replacedIdentity,
        diagnostics,
      })
      target = this.resolveExactPathOperationPath(
        executionContext,
        absolutePath,
        'write',
        'Workspace replacement file create target',
      )
    }

    // Only an observed successful create may offer an undo-to-missing action.
    // A failed no-clobber commit can leave another writer's document here.
    writeHostAuthorizedFile({
      context: executionContext,
      target,
      expectedIdentity: null,
      content,
    })
    const recoveryRecord = this.projectCommittedMutation(diagnostics, 'file-recovery', () => this.createMissingBeforeRecoveryRecord(
      folderPath,
      nextPath,
      'file',
      'create',
      options?.context,
      {
        afterState: 'exists',
        destinationPath: nextPath,
        destinationAbsolutePath: absolutePath,
      },
      executionContext,
    ))

    this.projectCommittedMutation(diagnostics, 'file-recovery', () => this.attachAfterSnapshot(folderPath, recoveryRecord ?? null, nextPath, executionContext))
    const result: WorkspacePathMutationResult = {
      path: nextPath,
      absolutePath,
      kind: 'file',
      operation: 'create-file',
      ...(affectedPaths.length > 0 ? { affectedPaths } : {}),
      ...(recoveryRecord ? { recoveryId: recoveryRecord.id } : {}),
      ...(diagnostics.length ? { diagnostics } : {}),
    }
    this.recentWorkService.recordPathMutationRecentWork(folderPath, result, options?.context)
    return result
  }

  copyFileContentFromAbsolutePath(
    folderPath: string,
    relativePath: string,
    sourceAbsolutePath: string,
    options?: Pick<WorkspacePathMutationOptions, 'context'>,
  ): WorkspacePathMutationResult {
    const normalizedPath = this.normalizeRelativeEntryPath(relativePath)
    if (!normalizedPath) {
      throw new Error('File path cannot be empty')
    }

    const executionContext = this.requirePathOperationWriteContext(folderPath, options?.context)
    const source = this.resolveExactPathOperationPath(
      executionContext,
      path.resolve(sourceAbsolutePath),
      'read',
      'Workspace copy source',
    )
    const expectedSourceIdentity = captureHostReadableFileIdentity({
      context: executionContext,
      target: source,
    })
    const absolutePath = this.resolveWorkspacePathCandidate(folderPath, normalizedPath)
    const target = this.resolveExactPathOperationPath(
      executionContext,
      absolutePath,
      'write',
      'Workspace copy target',
    )
    const existed = existsSync(absolutePath)
    const expectedTargetIdentity = existed
      ? captureHostAuthorizedPathIdentity({
        context: executionContext,
        target,
        allowedKinds: ['file'],
      })
      : null

    const diagnostics: WorkspaceMutationDiagnostic[] = []
    let recoveryRecord = existed
      ? this.createFileRecoverySnapshot(
        folderPath,
        normalizedPath,
        'write',
        options?.context,
        undefined,
        executionContext,
        undefined,
        diagnostics,
      )
      : null

    copyHostAuthorizedFile({
      context: executionContext,
      source,
      target,
      expectedSourceIdentity,
      expectedTargetIdentity,
    })
    if (!existed) recoveryRecord = this.projectCommittedMutation(diagnostics, 'file-recovery', () => this.createMissingBeforeRecoveryRecord(
      folderPath, normalizedPath, 'file', 'create', options?.context,
      { afterState: 'exists', destinationPath: normalizedPath, destinationAbsolutePath: absolutePath }, executionContext,
    )) ?? null
    this.projectCommittedMutation(diagnostics, 'file-recovery', () => this.attachAfterSnapshot(folderPath, recoveryRecord, normalizedPath, executionContext))

    return {
      path: normalizedPath,
      absolutePath,
      kind: 'file',
      operation: existed ? 'copy' : 'create-file',
      ...(recoveryRecord ? { recoveryId: recoveryRecord.id } : {}),
      ...(diagnostics.length ? { diagnostics } : {}),
    }
  }

  createFolder(
    folderPath: string,
    relativePath: string,
    options?: WorkspacePathMutationOptions,
  ): WorkspacePathMutationResult {
    const normalizedPath = this.normalizeRelativeEntryPath(relativePath)
    if (!normalizedPath) {
      throw new Error('Folder path cannot be empty')
    }

    const executionContext = this.requirePathOperationWriteContext(folderPath, options?.context)
    const initialAbsolutePath = this.resolveWorkspacePathCandidate(folderPath, normalizedPath)
    const initialTarget = this.resolveExactPathOperationPath(
      executionContext,
      initialAbsolutePath,
      'write',
      'Workspace folder create target',
    )
    const parentPath = path.dirname(initialAbsolutePath)
    if (!existsSync(parentPath) || !statSync(parentPath).isDirectory()) {
      throw new Error('Parent folder does not exist')
    }

    const collisionStrategy = options?.collisionStrategy ?? 'error'
    const initialExists = existsSync(initialAbsolutePath)
    const absolutePath = initialExists && collisionStrategy === 'dedupe'
      ? this.resolveDedupedEntryAbsolutePath(parentPath, path.basename(initialAbsolutePath))
      : initialAbsolutePath
    let target = absolutePath === initialAbsolutePath
      ? initialTarget
      : this.resolveExactPathOperationPath(
        executionContext,
        absolutePath,
        'write',
        'Workspace deduplicated folder create target',
      )
    const nextPath = path.relative(path.resolve(folderPath), absolutePath).replace(/\\/g, '/')
    let affectedPaths: WorkspacePathMutationAffectedEntry[] = []
    const diagnostics: WorkspaceMutationDiagnostic[] = []

    if (initialExists && collisionStrategy !== 'dedupe') {
      if (collisionStrategy !== 'replace') {
        throw new Error('Target folder already exists')
      }
      const replacedIdentity = captureHostAuthorizedPathIdentity({
        context: executionContext,
        target: initialTarget,
        allowedKinds: ['file', 'directory'],
      })
      affectedPaths = this.replaceExistingWorkspaceEntryAuthorized({
        folderPath,
        relativePath: normalizedPath,
        context: options?.context,
        executionContext,
        target: initialTarget,
        expectedIdentity: replacedIdentity,
        diagnostics,
      })
      target = this.resolveExactPathOperationPath(
        executionContext,
        absolutePath,
        'write',
        'Workspace replacement folder create target',
      )
    }

    createHostAuthorizedDirectory({ context: executionContext, target })
    const result: WorkspacePathMutationResult = {
      path: nextPath,
      absolutePath,
      kind: 'folder',
      operation: 'create-folder',
      ...(affectedPaths.length > 0 ? { affectedPaths } : {}),
      ...(diagnostics.length ? { diagnostics } : {}),
    }
    this.recentWorkService.recordPathMutationRecentWork(folderPath, result, options?.context)
    return result
  }

  renameEntry(
    folderPath: string,
    relativePath: string,
    nextName: string,
    options?: WorkspacePathMutationOptions,
  ): WorkspacePathMutationResult {
    const normalizedRelativePath = this.normalizeRelativeEntryPath(relativePath)
    if (!normalizedRelativePath) {
      throw new Error('Entry path cannot be empty')
    }

    const executionContext = this.requirePathOperationWriteContext(folderPath, options?.context)
    const requestedAbsolutePath = this.resolveWorkspacePath(folderPath, normalizedRelativePath)
    const source = this.resolveExactPathOperationPath(
      executionContext,
      requestedAbsolutePath,
      'write',
      'Workspace rename source',
    )
    const expectedSourceIdentity = captureHostAuthorizedPathIdentity({
      context: executionContext,
      target: source,
      allowedKinds: ['file', 'directory'],
    })
    const absolutePath = source.absolutePath
    const entryKind = expectedSourceIdentity.kind === 'directory' ? 'folder' : 'file'
    const trimmedName = typeof nextName === 'string' ? nextName.trim() : ''
    if (!trimmedName) {
      throw new Error('Entry name cannot be empty')
    }
    if (trimmedName === '.' || trimmedName === '..' || /[\\/]/.test(trimmedName)) {
      throw new Error('Entry name is invalid')
    }

    const currentName = path.basename(absolutePath)
    if (trimmedName === currentName) {
      return {
        path: normalizedRelativePath,
        absolutePath,
        kind: entryKind,
        operation: 'rename',
        previousPath: normalizedRelativePath,
        previousAbsolutePath: absolutePath,
      }
    }

    const initialAbsoluteTargetPath = path.join(path.dirname(absolutePath), trimmedName)
    const samePathIgnoringCase = initialAbsoluteTargetPath.toLowerCase() === absolutePath.toLowerCase()
    const collisionStrategy = options?.collisionStrategy ?? 'error'
    const targetExists = existsSync(initialAbsoluteTargetPath) && !samePathIgnoringCase
    const absoluteTargetPath = targetExists && collisionStrategy === 'dedupe'
      ? this.resolveDedupedEntryAbsolutePath(path.dirname(absolutePath), trimmedName)
      : initialAbsoluteTargetPath
    let destination = this.resolveExactPathOperationPath(
      executionContext,
      absoluteTargetPath,
      'write',
      'Workspace rename target',
    )
    const diagnostics: WorkspaceMutationDiagnostic[] = []
    let replacedAffectedPaths: WorkspacePathMutationAffectedEntry[] = []

    if (targetExists && collisionStrategy !== 'dedupe') {
      if (collisionStrategy !== 'replace') {
        throw new Error('Target entry already exists')
      }
      const targetRelativePath = path.relative(path.resolve(folderPath), initialAbsoluteTargetPath).replace(/\\/g, '/')
      const replacedIdentity = captureHostAuthorizedPathIdentity({
        context: executionContext,
        target: destination,
        allowedKinds: ['file', 'directory'],
      })
      replacedAffectedPaths = this.replaceExistingWorkspaceEntryAuthorized({
        folderPath,
        relativePath: targetRelativePath,
        context: options?.context,
        executionContext,
        target: destination,
        expectedIdentity: replacedIdentity,
        diagnostics,
      })
      destination = this.resolveExactPathOperationPath(
        executionContext,
        absoluteTargetPath,
        'write',
        'Workspace replacement rename target',
      )
    }

    const nextRelativePath = path.relative(path.resolve(folderPath), absoluteTargetPath).replace(/\\/g, '/')
    const previousRelativePath = normalizedRelativePath
    const recoveryRecord = this.createFileRecoverySnapshot(
      folderPath,
      previousRelativePath,
      'rename',
      options?.context,
      {
        sourcePath: previousRelativePath,
        sourceAbsolutePath: absolutePath,
        destinationPath: nextRelativePath,
        destinationAbsolutePath: absoluteTargetPath,
        afterState: 'exists',
      },
      executionContext,
      undefined,
      diagnostics,
    )

    renameHostAuthorizedPath({
      context: executionContext,
      source,
      destination,
      expectedSourceIdentity,
    })
    this.projectCommittedMutation(diagnostics, 'file-recovery', () => this.attachAfterSnapshot(folderPath, recoveryRecord, nextRelativePath, executionContext))
    const affectedPaths = [
      ...replacedAffectedPaths,
      ...(this.projectCommittedMutation(diagnostics, 'resource-index', () => this.migrateResourceIndexForPathChange({
        folderPath,
        previousAbsolutePath: absolutePath,
        nextAbsolutePath: absoluteTargetPath,
        kind: entryKind,
      })) ?? []),
    ]

    const result: WorkspacePathMutationResult = {
      path: nextRelativePath,
      absolutePath: absoluteTargetPath,
      kind: entryKind,
      operation: 'rename',
      previousPath: previousRelativePath,
      previousAbsolutePath: absolutePath,
      ...(affectedPaths.length > 0 ? { affectedPaths } : {}),
      ...(recoveryRecord ? { recoveryId: recoveryRecord.id } : {}),
      ...(diagnostics.length ? { diagnostics } : {}),
    }
    this.recentWorkService.recordPathMutationRecentWork(folderPath, result, options?.context)
    return result
  }

  async deleteEntry(
    folderPath: string,
    relativePath: string,
    options?: { permanent?: boolean; context?: WorkspaceFileOperationContext | null },
  ): Promise<WorkspacePathMutationResult> {
    const normalizedRelativePath = this.normalizeRelativeEntryPath(relativePath)
    if (!normalizedRelativePath) {
      throw new Error('Entry path cannot be empty')
    }

    const executionContext = this.requirePathOperationWriteContext(folderPath, options?.context)
    const requestedAbsolutePath = this.resolveWorkspacePath(folderPath, normalizedRelativePath)
    const target = this.resolveExactPathOperationPath(
      executionContext,
      requestedAbsolutePath,
      'write',
      'Workspace delete target',
    )
    const expectedIdentity = captureHostAuthorizedPathIdentity({
      context: executionContext,
      target,
      allowedKinds: ['file', 'directory'],
    })
    const absolutePath = target.absolutePath
    const entryKind = expectedIdentity.kind === 'directory' ? 'folder' : 'file'
    const diagnostics: WorkspaceMutationDiagnostic[] = []
    const recoveryRecord = await runRecoveryTransfersAsync(this.createFileRecoverySnapshotSteps(
      folderPath,
      normalizedRelativePath,
      'delete',
      options?.context,
      {
        afterState: 'missing',
        afterSnapshotAvailable: false,
      },
      executionContext,
      undefined,
      options?.permanent ? undefined : diagnostics,
      !options?.permanent,
      expectedIdentity,
    ))

    if (options?.permanent) {
      await getWorkspaceFilesystemAuthorityPort().removeHostAuthorizedPathAsync({
        context: executionContext,
        target,
        expectedIdentity,
      })
    } else {
      await trashHostAuthorizedPath({
        context: executionContext,
        target,
        expectedIdentity,
        trash: (trashPath) => shell.trashItem(trashPath),
      })
    }

    const affectedPaths = this.projectCommittedMutation(diagnostics, 'resource-index', () => this.markResourceIndexPathDeleted({
      folderPath,
      absolutePath,
      kind: entryKind,
    })) ?? []

    const result: WorkspacePathMutationResult = {
      path: normalizedRelativePath,
      absolutePath,
      kind: entryKind,
      operation: 'delete',
      permanent: options?.permanent === true,
      ...(affectedPaths.length > 0 ? { affectedPaths } : {}),
      ...(recoveryRecord?.snapshotAvailable ? { recoveryId: recoveryRecord.id } : {}),
      ...(diagnostics.length ? { diagnostics } : {}),
    }
    this.recentWorkService.recordPathMutationRecentWork(folderPath, result, options?.context)
    return result
  }

  moveEntry(
    folderPath: string,
    relativePath: string,
    targetParentPath: string,
    nextName?: string,
    options?: WorkspacePathMutationOptions,
  ): WorkspacePathMutationResult {
    const executionContext = this.requirePathOperationWriteContext(folderPath, options?.context)
    const initialRelocation = this.resolveEntryRelocation(folderPath, relativePath, targetParentPath, nextName)
    const source = this.resolveExactPathOperationPath(
      executionContext,
      initialRelocation.previousAbsolutePath,
      'write',
      'Workspace move source',
    )
    const expectedSourceIdentity = captureHostAuthorizedPathIdentity({
      context: executionContext,
      target: source,
      allowedKinds: ['file', 'directory'],
    })

    if (initialRelocation.sameAbsolutePath) {
      return {
        path: initialRelocation.previousPath,
        absolutePath: initialRelocation.previousAbsolutePath,
        kind: initialRelocation.kind,
        operation: 'move',
        previousPath: initialRelocation.previousPath,
        previousAbsolutePath: initialRelocation.previousAbsolutePath,
      }
    }

    const relocation = this.resolveRelocationCollision(
      folderPath,
      initialRelocation,
      options?.collisionStrategy ?? 'error',
    )

    if (relocation.kind === 'folder' && this.isPathEqualOrDescendant(relocation.previousAbsolutePath, relocation.targetParentAbsolutePath)) {
      throw new Error('Cannot move a folder into itself')
    }

    let destination = this.resolveExactPathOperationPath(
      executionContext,
      relocation.nextAbsolutePath,
      'write',
      'Workspace move target',
    )
    const targetExists = existsSync(relocation.nextAbsolutePath)
    const diagnostics: WorkspaceMutationDiagnostic[] = []
    let replacedAffectedPaths: WorkspacePathMutationAffectedEntry[] = []
    if (targetExists && options?.collisionStrategy === 'replace') {
      const replacedIdentity = captureHostAuthorizedPathIdentity({
        context: executionContext,
        target: destination,
        allowedKinds: ['file', 'directory'],
      })
      replacedAffectedPaths = this.replaceExistingWorkspaceEntryAuthorized({
        folderPath,
        relativePath: relocation.nextPath,
        context: options?.context,
        executionContext,
        target: destination,
        expectedIdentity: replacedIdentity,
        diagnostics,
      })
      destination = this.resolveExactPathOperationPath(
        executionContext,
        relocation.nextAbsolutePath,
        'write',
        'Workspace replacement move target',
      )
    }

    const recoveryRecord = this.createFileRecoverySnapshot(
      folderPath,
      relocation.previousPath,
      'move',
      options?.context,
      {
        sourcePath: relocation.previousPath,
        sourceAbsolutePath: relocation.previousAbsolutePath,
        destinationPath: relocation.nextPath,
        destinationAbsolutePath: relocation.nextAbsolutePath,
        afterState: 'exists',
      },
      executionContext,
      undefined,
      diagnostics,
    )

    renameHostAuthorizedPath({
      context: executionContext,
      source,
      destination,
      expectedSourceIdentity,
    })
    this.projectCommittedMutation(diagnostics, 'file-recovery', () => this.attachAfterSnapshot(folderPath, recoveryRecord, relocation.nextPath, executionContext))
    const affectedPaths = [
      ...replacedAffectedPaths,
      ...(this.projectCommittedMutation(diagnostics, 'resource-index', () => this.migrateResourceIndexForPathChange({
        folderPath,
        previousAbsolutePath: relocation.previousAbsolutePath,
        nextAbsolutePath: relocation.nextAbsolutePath,
        kind: relocation.kind,
      })) ?? []),
    ]

    const result: WorkspacePathMutationResult = {
      path: relocation.nextPath,
      absolutePath: relocation.nextAbsolutePath,
      kind: relocation.kind,
      operation: 'move',
      previousPath: relocation.previousPath,
      previousAbsolutePath: relocation.previousAbsolutePath,
      ...(affectedPaths.length > 0 ? { affectedPaths } : {}),
      ...(recoveryRecord ? { recoveryId: recoveryRecord.id } : {}),
      ...(diagnostics.length ? { diagnostics } : {}),
    }
    this.recentWorkService.recordPathMutationRecentWork(folderPath, result, options?.context)
    return result
  }

  copyEntry(
    folderPath: string,
    relativePath: string,
    targetParentPath: string,
    nextName?: string,
    options?: WorkspacePathMutationOptions,
  ): WorkspacePathMutationResult {
    const executionContext = this.requirePathOperationWriteContext(folderPath, options?.context)
    const relocation = this.resolveRelocationCollision(
      folderPath,
      this.resolveEntryRelocation(folderPath, relativePath, targetParentPath, nextName),
      options?.collisionStrategy ?? 'error',
    )
    const source = this.resolveExactPathOperationPath(
      executionContext,
      relocation.previousAbsolutePath,
      'read',
      'Workspace copy source',
    )
    const expectedSourceIdentity = captureHostReadablePathIdentity({
      context: executionContext,
      target: source,
      allowedKinds: ['file', 'directory'],
    })

    if (relocation.kind === 'folder' && this.isPathEqualOrDescendant(relocation.previousAbsolutePath, relocation.nextAbsolutePath)) {
      throw new Error('Cannot copy a folder into itself')
    }

    let target = this.resolveExactPathOperationPath(
      executionContext,
      relocation.nextAbsolutePath,
      'write',
      'Workspace copy target',
    )
    const targetExists = existsSync(relocation.nextAbsolutePath)
    const targetIsSource = this.normalizeAbsolutePathForCompare(relocation.previousAbsolutePath) === this.normalizeAbsolutePathForCompare(relocation.nextAbsolutePath)

    if (targetIsSource && options?.collisionStrategy === 'replace') {
      return {
        path: relocation.nextPath,
        absolutePath: relocation.nextAbsolutePath,
        kind: relocation.kind,
        operation: 'copy',
        previousPath: relocation.previousPath,
        previousAbsolutePath: relocation.previousAbsolutePath,
      }
    }

    const diagnostics: WorkspaceMutationDiagnostic[] = []
    let replacedAffectedPaths: WorkspacePathMutationAffectedEntry[] = []
    if (targetExists && options?.collisionStrategy === 'replace') {
      const replacedIdentity = captureHostAuthorizedPathIdentity({
        context: executionContext,
        target,
        allowedKinds: ['file', 'directory'],
      })
      replacedAffectedPaths = this.replaceExistingWorkspaceEntryAuthorized({
        folderPath,
        relativePath: relocation.nextPath,
        context: options?.context,
        executionContext,
        target,
        expectedIdentity: replacedIdentity,
        diagnostics,
      })
      target = this.resolveExactPathOperationPath(
        executionContext,
        relocation.nextAbsolutePath,
        'write',
        'Workspace replacement copy target',
      )
    }

    if (relocation.kind === 'folder') {
      copyHostAuthorizedTree({
        context: executionContext,
        source,
        target,
        expectedSourceIdentity,
      })
    } else {
      copyHostAuthorizedFile({
        context: executionContext,
        source,
        target,
        expectedSourceIdentity,
        expectedTargetIdentity: null,
      })
    }

    const affectedPaths = [
      ...replacedAffectedPaths,
      ...(this.projectCommittedMutation(diagnostics, 'resource-index', () => this.copyResourceIndexForPathCopy({
        folderPath,
        previousAbsolutePath: relocation.previousAbsolutePath,
        nextAbsolutePath: relocation.nextAbsolutePath,
        kind: relocation.kind,
      })) ?? []),
    ]

    const result: WorkspacePathMutationResult = {
      path: relocation.nextPath,
      absolutePath: relocation.nextAbsolutePath,
      kind: relocation.kind,
      operation: 'copy',
      previousPath: relocation.previousPath,
      previousAbsolutePath: relocation.previousAbsolutePath,
      ...(affectedPaths.length > 0 ? { affectedPaths } : {}),
      ...(diagnostics.length ? { diagnostics } : {}),
    }
    this.recentWorkService.recordPathMutationRecentWork(folderPath, result, options?.context)
    return result
  }

  startPathOperationJob(
    params: WorkspacePathOperationJobStartParams,
    suppliedAuthority: WorkspacePathOperationMainAuthority,
  ): WorkspacePathOperationJob {
    const folderPath = path.resolve(params.folderPath)
    const normalizedRelativePath = this.normalizeRelativeEntryPath(params.relativePath)
    if (!normalizedRelativePath) {
      throw new Error('Entry path cannot be empty')
    }

    const sourceMode = params.operation === 'copy' ? 'read' as const : 'write' as const
    const sourceExecutionContext = this.snapshotPathOperationExecutionContext(
      suppliedAuthority.sourceExecutionContext,
    )
    const targetExecutionContext = this.snapshotPathOperationExecutionContext(
      suppliedAuthority.targetExecutionContext ?? suppliedAuthority.sourceExecutionContext,
    )
    const requestedSourceAbsolutePath = this.resolveWorkspacePath(folderPath, normalizedRelativePath)
    const sourceRoot = this.resolveExactPathOperationPath(
      sourceExecutionContext,
      requestedSourceAbsolutePath,
      sourceMode,
      'Workspace path operation source',
    )
    const sourceAbsolutePath = sourceRoot.absolutePath
    const sourceStats = statSync(sourceAbsolutePath)
    const kind: WorkspacePathMutationKind = sourceStats.isDirectory() ? 'folder' : 'file'
    const now = new Date().toISOString()
    const id = `path-op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    const baseJob = {
      id,
      workspacePath: folderPath,
      operation: params.operation,
      sourcePath: normalizedRelativePath,
      sourceAbsolutePath,
      kind,
      permanent: params.permanent === true,
      collisionStrategy: params.collisionStrategy ?? 'error',
      status: 'queued' as const,
      canCancel: true,
      cancelRequested: false,
      total: 0,
      completed: 0,
      failed: 0,
      progress: null,
      currentPath: null,
      message: null,
      error: null,
      result: null,
      failures: [] as WorkspacePathOperationJobFailure[],
      createdAt: now,
      updatedAt: now,
      context: params.context ?? null,
    }

    if (params.operation === 'copy' || params.operation === 'move') {
      const targetParentPath = params.targetParentPath ?? ''
      const initialRelocation = this.resolveEntryRelocation(
        folderPath,
        normalizedRelativePath,
        targetParentPath,
        params.nextName,
      )

      if (params.operation === 'move' && initialRelocation.sameAbsolutePath) {
        const targetRoot = this.resolveExactPathOperationPath(
          targetExecutionContext,
          initialRelocation.nextAbsolutePath,
          'write',
          'Workspace path operation target',
        )
        const result: WorkspacePathMutationResult = {
          path: initialRelocation.previousPath,
          absolutePath: initialRelocation.previousAbsolutePath,
          kind: initialRelocation.kind,
          operation: 'move',
          previousPath: initialRelocation.previousPath,
          previousAbsolutePath: initialRelocation.previousAbsolutePath,
        }
        const completedJob: WorkspacePathOperationJobInternal = {
          ...baseJob,
          mainAuthority: {
            sourceExecutionContext,
            targetExecutionContext,
            sourceMode,
            sourceRoot,
            targetRoot,
            mutationAnchor: targetRoot,
            owner: suppliedAuthority.owner,
            release: suppliedAuthority.release,
          },
          targetParentPath: initialRelocation.targetParentPath,
          targetPath: initialRelocation.nextPath,
          targetAbsolutePath: initialRelocation.nextAbsolutePath,
          nextName: params.nextName ?? null,
          status: 'completed',
          canCancel: false,
          total: 1,
          completed: 1,
          progress: 100,
          result,
          completedAt: now,
        }
        this.pathOperationJobs.set(id, completedJob)
        this.releasePathOperationAuthority(completedJob)
        this.trimPathOperationJobs()
        return this.toPathOperationJobSnapshot(completedJob)
      }

      const relocation = this.resolveRelocationCollision(
        folderPath,
        initialRelocation,
        params.collisionStrategy ?? 'error',
      )
      const targetRoot = this.resolveExactPathOperationPath(
        targetExecutionContext,
        relocation.nextAbsolutePath,
        'write',
        'Workspace path operation target',
      )
      const mainAuthority: WorkspacePathOperationJobAuthority = {
        sourceExecutionContext,
        targetExecutionContext,
        sourceMode,
        sourceRoot,
        targetRoot,
        mutationAnchor: targetRoot,
        owner: suppliedAuthority.owner,
        release: suppliedAuthority.release,
      }
      if (
        relocation.kind === 'folder'
        && this.isPathEqualOrDescendant(
          relocation.previousAbsolutePath,
          params.operation === 'copy' ? relocation.nextAbsolutePath : relocation.targetParentAbsolutePath,
        )
      ) {
        throw new Error(params.operation === 'copy'
          ? 'Cannot copy a folder into itself'
          : 'Cannot move a folder into itself')
      }

      const targetIsSource = this.normalizeAbsolutePathForCompare(relocation.previousAbsolutePath)
        === this.normalizeAbsolutePathForCompare(relocation.nextAbsolutePath)
      if (params.operation === 'copy' && targetIsSource && params.collisionStrategy === 'replace') {
        const result: WorkspacePathMutationResult = {
          path: relocation.nextPath,
          absolutePath: relocation.nextAbsolutePath,
          kind: relocation.kind,
          operation: 'copy',
          previousPath: relocation.previousPath,
          previousAbsolutePath: relocation.previousAbsolutePath,
        }
        const completedJob: WorkspacePathOperationJobInternal = {
          ...baseJob,
          mainAuthority,
          targetParentPath: relocation.targetParentPath,
          targetPath: relocation.nextPath,
          targetAbsolutePath: relocation.nextAbsolutePath,
          nextName: params.nextName ?? null,
          status: 'completed',
          canCancel: false,
          total: 1,
          completed: 1,
          progress: 100,
          result,
          completedAt: now,
        }
        this.pathOperationJobs.set(id, completedJob)
        this.releasePathOperationAuthority(completedJob)
        this.trimPathOperationJobs()
        return this.toPathOperationJobSnapshot(completedJob)
      }

      const job: WorkspacePathOperationJobInternal = {
        ...baseJob,
        mainAuthority,
        targetParentPath: relocation.targetParentPath,
        targetPath: relocation.nextPath,
        targetAbsolutePath: relocation.nextAbsolutePath,
        nextName: params.nextName ?? null,
      }
      this.pathOperationJobs.set(id, job)
      void this.runPathOperationJob(id)
      return this.toPathOperationJobSnapshot(job)
    }

    const job: WorkspacePathOperationJobInternal = {
      ...baseJob,
      mainAuthority: {
        sourceExecutionContext,
        targetExecutionContext,
        sourceMode,
        sourceRoot,
        mutationAnchor: sourceRoot,
        owner: suppliedAuthority.owner,
        release: suppliedAuthority.release,
      },
    }
    this.pathOperationJobs.set(id, job)
    void this.runPathOperationJob(id)
    return this.toPathOperationJobSnapshot(job)
  }

  startExternalImportJob(
    params: WorkspaceExternalImportMainStartParams,
    suppliedAuthority: WorkspacePathOperationMainAuthority,
  ): WorkspacePathOperationJob {
    const folderPath = path.resolve(params.folderPath)
    const targetExecutionContext = this.snapshotPathOperationExecutionContext(
      suppliedAuthority.targetExecutionContext ?? suppliedAuthority.sourceExecutionContext,
    )
    const sourceExecutionContext = this.snapshotPathOperationExecutionContext(
      suppliedAuthority.sourceExecutionContext,
    )
    const sourceRoot = this.resolveExactPathOperationPath(
      sourceExecutionContext,
      path.resolve(params.sourceAbsolutePath),
      'read',
      'Workspace external import source',
    )
    const sourceAbsolutePath = sourceRoot.absolutePath
    if (!existsSync(sourceAbsolutePath)) {
      throw new Error('Import source does not exist')
    }

    const sourceStats = statSync(sourceAbsolutePath)
    const kind: WorkspacePathMutationKind = sourceStats.isDirectory() ? 'folder' : 'file'
    const sourceDisplayName = path.basename(sourceAbsolutePath)
    const targetParentPath = this.normalizeRelativeEntryPath(params.targetParentPath ?? '')
    const targetParentAbsolutePath = this.resolveWorkspacePathCandidate(folderPath, targetParentPath)
    if (!existsSync(targetParentAbsolutePath) || !statSync(targetParentAbsolutePath).isDirectory()) {
      throw new Error('Target folder does not exist')
    }

    const targetName = this.normalizeEntryBaseName(params.nextName ?? path.basename(sourceAbsolutePath))
    const initialTargetAbsolutePath = path.join(targetParentAbsolutePath, targetName)
    if (kind === 'folder' && this.isPathEqualOrDescendant(sourceAbsolutePath, initialTargetAbsolutePath)) {
      throw new Error('Cannot import a folder into itself')
    }

    const collisionStrategy = params.collisionStrategy ?? 'error'
    if (existsSync(initialTargetAbsolutePath) && collisionStrategy !== 'dedupe' && collisionStrategy !== 'replace') {
      throw new Error('Target entry already exists')
    }

    const targetAbsolutePath = existsSync(initialTargetAbsolutePath) && collisionStrategy === 'dedupe'
      ? this.resolveDedupedEntryAbsolutePath(targetParentAbsolutePath, targetName)
      : initialTargetAbsolutePath
    const targetRoot = this.resolveExactPathOperationPath(
      targetExecutionContext,
      targetAbsolutePath,
      'write',
      'Workspace external import target',
    )
    const mainAuthority: WorkspacePathOperationJobAuthority = {
      sourceExecutionContext,
      targetExecutionContext,
      sourceMode: 'read',
      sourceRoot,
      targetRoot,
      mutationAnchor: targetRoot,
      owner: suppliedAuthority.owner,
      release: suppliedAuthority.release,
    }
    const targetPath = path.relative(folderPath, targetAbsolutePath).replace(/\\/g, '/')
    const now = new Date().toISOString()
    const id = `path-op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`

    if (this.normalizeAbsolutePathForCompare(sourceAbsolutePath) === this.normalizeAbsolutePathForCompare(targetAbsolutePath)) {
      const result: WorkspacePathMutationResult = {
        path: targetPath,
        absolutePath: targetAbsolutePath,
        kind,
        operation: 'copy',
        previousPath: null,
        previousAbsolutePath: null,
      }
      const completedJob: WorkspacePathOperationJobInternal = {
        id,
        workspacePath: folderPath,
        operation: 'import',
        sourcePath: sourceDisplayName,
        sourceAbsolutePath,
        targetParentPath,
        targetPath,
        targetAbsolutePath,
        nextName: targetName,
        kind,
        collisionStrategy,
        status: 'completed',
        canCancel: false,
        cancelRequested: false,
        total: 1,
        completed: 1,
        failed: 0,
        progress: 100,
        currentPath: targetPath,
        message: 'Completed',
        error: null,
        result,
        failures: [],
        createdAt: now,
        updatedAt: now,
        completedAt: now,
        context: params.context ?? null,
        mainAuthority,
      }
      this.pathOperationJobs.set(id, completedJob)
      this.releasePathOperationAuthority(completedJob)
      this.trimPathOperationJobs()
      return this.toPathOperationJobSnapshot(completedJob)
    }

    const job: WorkspacePathOperationJobInternal = {
      id,
      workspacePath: folderPath,
      operation: 'import',
      sourcePath: sourceDisplayName,
      sourceAbsolutePath,
      targetParentPath,
      targetPath,
      targetAbsolutePath,
      nextName: targetName,
      kind,
      collisionStrategy,
      status: 'queued',
      canCancel: true,
      cancelRequested: false,
      total: 0,
      completed: 0,
      failed: 0,
      progress: null,
      currentPath: null,
      message: null,
      error: null,
      result: null,
      failures: [],
      createdAt: now,
      updatedAt: now,
      context: params.context ?? null,
      mainAuthority,
    }
    this.pathOperationJobs.set(id, job)
    void this.runPathOperationJob(id)
    return this.toPathOperationJobSnapshot(job)
  }

  getPathOperationJob(
    jobId: string,
    owner: WorkspacePathOperationRequestOwner,
  ): WorkspacePathOperationJob | null {
    const job = this.pathOperationJobs.get(jobId)
    return job && this.ownsPathOperationJob(job, owner)
      ? this.toPathOperationJobSnapshot(job)
      : null
  }

  listPathOperationJobs(
    folderPath: string,
    owner: WorkspacePathOperationRequestOwner,
  ): WorkspacePathOperationJob[] {
    const normalizedFolderPath = typeof folderPath === 'string' && folderPath.trim()
      ? this.normalizeAbsolutePathForCompare(folderPath)
      : null
    return [...this.pathOperationJobs.values()]
      .filter((job) => !normalizedFolderPath || this.normalizeAbsolutePathForCompare(job.workspacePath) === normalizedFolderPath)
      .filter((job) => this.ownsPathOperationJob(job, owner))
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      .map((job) => this.toPathOperationJobSnapshot(job))
  }

  cancelPathOperationJob(
    jobId: string,
    owner: WorkspacePathOperationRequestOwner,
  ): WorkspacePathOperationJob | null {
    const job = this.pathOperationJobs.get(jobId)
    if (!job || !this.ownsPathOperationJob(job, owner)) {
      return null
    }
    if ((job.status === 'queued' || job.status === 'running') && job.canCancel) {
      this.updatePathOperationJob(job.id, {
        cancelRequested: true,
        message: 'Cancelling',
      })
    }
    return this.toPathOperationJobSnapshot(this.pathOperationJobs.get(jobId) ?? job)
  }

  createRecoverySnapshot(
    folderPath: string,
    relativePath: string,
    operation: WorkspaceFileRecoveryRecord['operation'],
    context?: WorkspaceFileOperationContext | null,
  ): WorkspaceFileRecoveryRecord | null {
    const executionContext = this.requirePathOperationWriteContext(folderPath, context)
    return this.createFileRecoverySnapshot(
      folderPath,
      relativePath,
      operation,
      context,
      undefined,
      executionContext,
    )
  }

  /** Finalize recovery for an external Git worktree mutation using the same file history owner. */
  finishGitDiscardRecovery(
    folderPath: string,
    relativePath: string,
    before: WorkspaceFileRecoveryRecord | null,
    context?: WorkspaceFileOperationContext | null,
  ): string | null {
    const executionContext = this.requirePathOperationWriteContext(folderPath, context)
    try {
      const record = before ?? this.createMissingBeforeRecoveryRecord(
        folderPath, relativePath, 'file', 'create', context,
        { afterState: 'exists', destinationPath: relativePath }, executionContext,
      )
      const completed = this.attachAfterSnapshot(folderPath, record, relativePath, executionContext)
      return completed?.snapshotAvailable || completed?.beforeState === 'missing' ? completed.id : null
    } catch (error) {
      console.warn('[Workspace] Failed to finalize Git discard recovery snapshot:', error)
      return null
    }
  }

  listFileRecoveryItems(
    folderPath: string,
    authorityContext?: ToolExecutionContext,
  ): WorkspaceFileRecoveryListResult {
    return {
      items: this.loadFileRecoveryIndex(folderPath, authorityContext)
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
        .map(row => {
          const reason = pendingGroupRestore(row)
          return reason ? { ...row, beforeState: 'unavailable', afterState: 'unavailable', unavailableReason: reason, afterUnavailableReason: reason } : row
        }),
    }
  }

}
