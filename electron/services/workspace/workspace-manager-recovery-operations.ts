// SPDX-License-Identifier: MPL-2.0
/** Recent-work and file-recovery operations layered over workspace mutations. */

import { randomUUID } from 'node:crypto'
import { setImmediate as yieldToEventLoop } from 'node:timers/promises'
import { beginGroupRestoreReceipt, pendingGroupRestore, clearGroupRestoreReceipt, commitGroupRestoreReceipt, groupRestoreToken, markGroupRestore, projectGroupRestoreReceipt, recoveryIndexVersion, unmarkGroupRestore } from './recovery/workspace-recovery-group-receipts'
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
  WorkspaceFileOperationContext,
  WorkspaceFileRecoveryGroupKey,
  WorkspaceFileRecoveryGroupRestoreResult,
  WorkspaceFileRecoveryClearResult,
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
  readWorkspaceRecoverySnapshotModes,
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
import { WorkspaceManagerFileOperations } from './workspace-manager-file-operations'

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

type RecoveryActionOptions = { collisionStrategy?: WorkspacePathCollisionStrategy; executionContext: ToolExecutionContext }
type CommittedReceipt = { token: string; identity: ReturnType<typeof commitGroupRestoreReceipt> }

export abstract class WorkspaceManagerRecoveryOperations extends WorkspaceManagerFileOperations {
  listRecentWorkItems(folderPath: string, options: WorkspaceRecentWorkListOptions = {}): WorkspaceRecentWorkListResult {
    return this.recentWorkService.listRecentWorkItems(folderPath, options)
  }

  clearFileRecoveryItems(
    folderPath: string,
    context?: WorkspaceFileOperationContext | null,
    authorityContext?: ToolExecutionContext,
  ): WorkspaceFileRecoveryClearResult {
    const executionContext = authorityContext ?? this.requirePathOperationWriteContext(folderPath, context)
    const records = this.loadFileRecoveryIndex(folderPath, executionContext)
    const result = this.deleteFileRecoveryItems(folderPath, records.map(record => record.id), context, executionContext)
    this.recentWorkService.recordFileRecoveryClearRecentWork(folderPath, result.deleted, context)
    return result
  }

  deleteFileRecoveryItems(
    folderPath: string,
    recoveryIds: readonly string[],
    context?: WorkspaceFileOperationContext | null,
    authorityContext?: ToolExecutionContext,
  ): WorkspaceFileRecoveryClearResult {
    const executionContext = authorityContext ?? this.requirePathOperationWriteContext(folderPath, context)
    const index = this.readFileRecoveryIndex(folderPath, executionContext)
    const records = index.records
    const selected = new Set(recoveryIds)
    if (!selected.size) return { deleted: 0 }
    if ([...selected].some((id) => !records.some((record) => record.id === id))) {
      throw new Error('Recovery item not found')
    }
    const deleted = new Set<string>()
    const failures: NonNullable<WorkspaceFileRecoveryClearResult['failures']> = []
    for (const record of records) {
      if (!selected.has(record.id)) continue
      try {
        this.pruneFileRecoveryItems(folderPath, [record], executionContext)
        deleted.add(record.id)
      } catch (error) {
        failures.push({ id: record.id, message: error instanceof Error ? error.message : String(error) })
      }
    }
    if (deleted.size) {
      this.saveFileRecoveryIndex(folderPath, records.filter(record => !deleted.has(record.id)), executionContext, index, deleted)
    }
    return { deleted: deleted.size, ...(failures.length ? { failures } : {}) }
  }

  private getFileRecoveryBeforeState(record: WorkspaceFileRecoveryRecord): WorkspaceFileRecoveryState {
    if (record.beforeState === 'missing' || record.beforeState === 'exists' || record.beforeState === 'unavailable') {
      return record.beforeState
    }
    return record.snapshotAvailable ? 'exists' : 'unavailable'
  }

  private getFileRecoveryAfterState(record: WorkspaceFileRecoveryRecord): WorkspaceFileRecoveryState {
    if (record.afterState === 'missing' || record.afterState === 'exists' || record.afterState === 'unavailable') {
      return record.afterState
    }
    if (record.operation === 'delete') {
      return 'missing'
    }
    return record.afterSnapshotAvailable ? 'exists' : 'unavailable'
  }

  private resolveFileRecoveryPayloadPath(
    folderPath: string,
    relativePath: string | null | undefined,
  ): string | null {
    const normalized = typeof relativePath === 'string' ? relativePath.replace(/\\/g, '/').trim() : ''
    if (!normalized.startsWith('.hongbaoshu/file-recovery/items/')) {
      return null
    }
    try {
      const authorized = resolveWorkspaceSidecarReadPath({
        workspacePath: folderPath,
        relativePath: normalized,
      })
      return authorized.identity.exists ? authorized.resolved.absolutePath : null
    } catch {
      return null
    }
  }

  protected isFileRecoveryRecordBeforeApplicable(record: WorkspaceFileRecoveryRecord): boolean {
    const beforeState = this.getFileRecoveryBeforeState(record)
    if (beforeState === 'missing') {
      return true
    }
    return Boolean(
      record.snapshotAvailable
      && this.resolveFileRecoveryPayloadPath(record.workspacePath, record.snapshotRelativePath),
    )
  }

  private isFileRecoveryRecordAfterApplicable(record: WorkspaceFileRecoveryRecord): boolean {
    const afterState = this.getFileRecoveryAfterState(record)
    if (afterState === 'missing') {
      return true
    }
    return Boolean(
      record.afterSnapshotAvailable
      && this.resolveFileRecoveryPayloadPath(record.workspacePath, record.afterSnapshotRelativePath),
    )
  }

  private resolveFileRecoveryActionTarget(
    folderPath: string,
    targetPath: string,
    collisionStrategy: WorkspacePathCollisionStrategy | undefined,
  ) {
    const normalizedTargetPath = this.normalizeRelativeEntryPath(targetPath)
    if (!normalizedTargetPath) {
      throw new Error('Recovery target path is invalid')
    }
    const initialTargetAbsolutePath = this.resolveWorkspacePathCandidate(folderPath, normalizedTargetPath)
    const targetParentAbsolutePath = path.dirname(initialTargetAbsolutePath)
    if (!existsSync(targetParentAbsolutePath) || !statSync(targetParentAbsolutePath).isDirectory()) {
      throw new Error('Parent folder does not exist')
    }

    const targetExists = existsSync(initialTargetAbsolutePath)
    const targetAbsolutePath = targetExists && collisionStrategy === 'dedupe'
      ? this.resolveDedupedEntryAbsolutePath(targetParentAbsolutePath, path.basename(initialTargetAbsolutePath))
      : initialTargetAbsolutePath
    if (targetExists && collisionStrategy !== 'dedupe' && collisionStrategy !== 'replace') {
      throw new Error('Target entry already exists')
    }
    const nextPath = path.relative(path.resolve(folderPath), targetAbsolutePath).replace(/\\/g, '/')

    return {
      targetExists,
      targetAbsolutePath,
      nextPath,
    }
  }

  private applyFileRecoveryMissingState(
    folderPath: string,
    record: WorkspaceFileRecoveryRecord,
    targetPath: string,
    operation: 'restore' | 'redo',
    executionContext: ToolExecutionContext,
  ): WorkspacePathMutationResult {
    const normalizedTargetPath = this.normalizeRelativeEntryPath(targetPath)
    if (!normalizedTargetPath) {
      throw new Error('Recovery target path is invalid')
    }
    const target = resolvePathWithinToolExecutionContext(executionContext, normalizedTargetPath, 'write')
    if (existsSync(target.absolutePath)) {
      const expectedIdentity = captureHostAuthorizedPathIdentity({
        context: executionContext,
        target,
        allowedKinds: ['file', 'directory'],
      })
      removeHostAuthorizedPath({ context: executionContext, target, expectedIdentity })
    }
    return {
      path: normalizedTargetPath,
      absolutePath: target.absolutePath,
      kind: record.kind,
      operation,
      previousPath: record.path,
      previousAbsolutePath: record.absolutePath,
      recoveryId: record.id,
    }
  }

  private applyFileRecoveryExistingState(
    folderPath: string,
    record: WorkspaceFileRecoveryRecord,
    targetPath: string,
    snapshotAbsolutePath: string | null | undefined,
    collisionStrategy: WorkspacePathCollisionStrategy | undefined,
    operation: 'restore' | 'redo',
    executionContext: ToolExecutionContext,
  ): WorkspacePathMutationResult {
    if (!snapshotAbsolutePath || !existsSync(snapshotAbsolutePath)) {
      throw new Error(operation === 'redo'
        ? record.afterUnavailableReason || 'Recovery after snapshot is unavailable'
        : record.unavailableReason || 'Recovery snapshot is unavailable')
    }

    const target = this.resolveFileRecoveryActionTarget(folderPath, targetPath, collisionStrategy)
    const source = resolvePathWithinToolExecutionContext(executionContext, snapshotAbsolutePath, 'read')
    const targetResolved = resolvePathWithinToolExecutionContext(
      executionContext,
      target.targetAbsolutePath,
      'write',
    )
    const expectedSourceIdentity = captureHostReadablePathIdentity({
      context: executionContext,
      target: source,
      allowedKinds: [record.kind === 'folder' ? 'directory' : 'file'],
    })
    const snapshotRelativePath = operation === 'redo'
      ? record.afterSnapshotRelativePath
      : record.snapshotRelativePath
    const snapshotModes = snapshotRelativePath
      ? readWorkspaceRecoverySnapshotModes({
          workspacePath: folderPath,
          snapshotRelativePath,
          context: executionContext,
        })
      : null
    if (record.kind === 'folder') {
      if (target.targetExists && collisionStrategy === 'replace') {
        const expectedTargetIdentity = captureHostAuthorizedPathIdentity({
          context: executionContext,
          target: targetResolved,
          allowedKinds: ['file', 'directory'],
        })
        removeHostAuthorizedPath({
          context: executionContext,
          target: targetResolved,
          expectedIdentity: expectedTargetIdentity,
        })
      }
      copyHostAuthorizedTree({
        context: executionContext,
        source,
        target: targetResolved,
        expectedSourceIdentity,
        resolvePreservedEntryIdentity: snapshotModes
          ? (entryRelativePath, sourceEntryIdentity) => {
              const recordedMode = snapshotModes.get(entryRelativePath.replace(/\\/gu, '/'))
              return recordedMode !== undefined
                ? { ...sourceEntryIdentity, mode: recordedMode }
                : sourceEntryIdentity
            }
          : undefined,
      })
    } else {
      let replacedFileIdentity: HostAuthorizedPathIdentity | null = null
      if (target.targetExists && collisionStrategy === 'replace') {
        const existingTargetIdentity = captureHostAuthorizedPathIdentity({
          context: executionContext,
          target: targetResolved,
          allowedKinds: ['file', 'directory'],
        })
        if (existingTargetIdentity.kind === 'file') {
          replacedFileIdentity = existingTargetIdentity
        }
        removeHostAuthorizedPath({
          context: executionContext,
          target: targetResolved,
          expectedIdentity: existingTargetIdentity,
        })
      }
      const recordedRootMode = snapshotModes?.get('')
      const preservedSourceIdentity = recordedRootMode !== undefined
        ? { ...expectedSourceIdentity, mode: recordedRootMode }
        : (replacedFileIdentity ?? expectedSourceIdentity)
      copyHostAuthorizedFile({
        context: executionContext,
        source,
        target: targetResolved,
        expectedSourceIdentity,
        expectedTargetIdentity: null,
        preservedSourceIdentity,
      })
    }

    return {
      path: target.nextPath,
      absolutePath: target.targetAbsolutePath,
      kind: record.kind,
      operation,
      previousPath: record.path,
      previousAbsolutePath: record.absolutePath,
      recoveryId: record.id,
    }
  }

  private saveFileRecoveryActionResult(
    folderPath: string,
    expected: WorkspaceFileRecoveryRecord,
    next: WorkspaceFileRecoveryRecord,
    executionContext: ToolExecutionContext,
  ): void {
    // The target mutation has completed. Rebase its receipt over unrelated
    // index edits, but reject if the exact selected version changed.
    const index = this.readFileRecoveryIndex(folderPath, executionContext)
    const current = index.records.find(record => record.id === expected.id)
    if (JSON.stringify(current) !== JSON.stringify(expected)) throw new Error('workspace_file_recovery_index_changed')
    this.saveFileRecoveryIndex(folderPath, index.records.map(record => record.id === expected.id ? next : record), executionContext, index)
  }

  restoreFileRecoveryItem(
    folderPath: string,
    recoveryId: string,
    options: {
      collisionStrategy?: WorkspacePathCollisionStrategy
      executionContext: ToolExecutionContext
    },
  ): WorkspacePathMutationResult {
    const normalizedRecoveryId = typeof recoveryId === 'string' ? recoveryId.trim() : ''
    if (!normalizedRecoveryId) {
      throw new Error('Recovery id is required')
    }

    const records = this.loadFileRecoveryIndex(folderPath, options.executionContext)
    const record = records.find((candidate) => candidate.id === normalizedRecoveryId)
    if (!record) {
      throw new Error('Recovery item not found')
    }
    return this.applyRecoveryRecord(folderPath, record, options, 'restore')
  }

  private applyRecoveryRecord(folderPath: string, record: WorkspaceFileRecoveryRecord, options: RecoveryActionOptions, action: 'restore' | 'redo',
    batch?: { verify: () => void; receipts: Map<string, CommittedReceipt> }): WorkspacePathMutationResult {
    const pendingReason = pendingGroupRestore(record)
    if (pendingReason) throw new Error(pendingReason)
    if (action === 'restore' && record.restoredAt) throw new Error('Recovery item has already been restored')
    const run = action === 'restore' ? this.restoreRecoveryRecord.bind(this) : this.redoRecoveryRecord.bind(this)
    const context = options.executionContext
    const token = groupRestoreToken(record)
    if (!token) return run(folderPath, record, options, (next) => this.saveFileRecoveryActionResult(folderPath, record, next, context))
    const verify = batch?.verify ?? (() => {
      const current = this.readFileRecoveryIndex(folderPath, context, 'before-receipt').records.find(candidate => candidate.id === record.id)
      if (JSON.stringify(current) !== JSON.stringify(record)) throw new Error('workspace_file_recovery_index_changed')
    })
    const state = action === 'restore' ? this.getFileRecoveryBeforeState(record) : this.getFileRecoveryAfterState(record)
    if (state === 'exists') this.resolveFileRecoveryActionTarget(folderPath, action === 'restore' ? record.path : record.destinationPath ?? record.path, options.collisionStrategy)
    const intent = beginGroupRestoreReceipt(folderPath, context, record, token, action)
    try { verify() }
    catch (error) {
      // No target mutation has been attempted yet. Release only this exact intent.
      clearGroupRestoreReceipt(folderPath, context, record.id, token, intent)
      throw error
    }
    const receipts = batch?.receipts ?? new Map<string, CommittedReceipt>()
    const result = run(folderPath, record, options, (next, completedAt) => {
      verify()
      const identity = commitGroupRestoreReceipt(folderPath, context, record, token, completedAt, intent, action)
      receipts.set(next.id, { token, identity })
    })
    if (!batch) this.foldRecoveryReceipts(folderPath, context, receipts)
    return result
  }

  private foldRecoveryReceipts(folderPath: string, context: ToolExecutionContext, receipts: ReadonlyMap<string, CommittedReceipt>) {
    if (!receipts.size) return
    try {
      const latest = this.readFileRecoveryIndex(folderPath, context)
      // Completed receipts already project the new unmarked row. Keep all other
      // markers: another caller may acquire their intent before this index CAS.
      this.saveFileRecoveryIndex(folderPath, latest.records, context, latest, new Set())
      const folded = new Set(latest.records.filter(row => !groupRestoreToken(row) && (row.restoredAt || row.redoneAt)).map(row => row.id))
      for (const [id, { token, identity }] of receipts) {
        if (!folded.has(id)) continue
        try { clearGroupRestoreReceipt(folderPath, context, id, token, identity) }
        catch (error) { console.warn('[Workspace] File recovery group receipt retained:', id, error) }
      }
    } catch (error) {
      console.warn('[Workspace] File recovery group receipts remain available:', error)
    }
  }

  private restoreRecoveryRecord(folderPath: string, record: WorkspaceFileRecoveryRecord, options: RecoveryActionOptions,
    commit: (next: WorkspaceFileRecoveryRecord, completedAt: string) => void): WorkspacePathMutationResult {
    const beforeState = this.getFileRecoveryBeforeState(record)
    let result: WorkspacePathMutationResult
    if (beforeState === 'missing') {
      result = this.applyFileRecoveryMissingState(
        folderPath,
        record,
        record.path,
        'restore',
        options.executionContext,
      )
    } else if (beforeState === 'exists') {
      const snapshotAbsolutePath = this.resolveFileRecoveryPayloadPath(folderPath, record.snapshotRelativePath)
      result = this.applyFileRecoveryExistingState(
        folderPath,
        record,
        record.path,
        snapshotAbsolutePath,
        options?.collisionStrategy,
        'restore',
        options.executionContext,
      )
      if (record.destinationPath && record.destinationPath !== record.path) {
        this.applyFileRecoveryMissingState(
          folderPath,
          record,
          record.destinationPath,
          'restore',
          options.executionContext,
        )
      }
    } else {
      throw new Error(record.unavailableReason || 'Recovery snapshot is unavailable')
    }

    const restoredAt = new Date().toISOString()
    commit({ ...record, restoredAt, redoneAt: null }, restoredAt)
    this.recentWorkService.recordFileRecoveryRestoreRecentWork(folderPath, record, result)
    return result
  }

  redoFileRecoveryItem(
    folderPath: string,
    recoveryId: string,
    options: {
      collisionStrategy?: WorkspacePathCollisionStrategy
      executionContext: ToolExecutionContext
    },
  ): WorkspacePathMutationResult {
    const normalizedRecoveryId = typeof recoveryId === 'string' ? recoveryId.trim() : ''
    if (!normalizedRecoveryId) {
      throw new Error('Recovery id is required')
    }

    const records = this.loadFileRecoveryIndex(folderPath, options.executionContext)
    const record = records.find((candidate) => candidate.id === normalizedRecoveryId)
    if (!record) {
      throw new Error('Recovery item not found')
    }

    return this.applyRecoveryRecord(folderPath, record, options, 'redo')
  }

  private redoRecoveryRecord(folderPath: string, record: WorkspaceFileRecoveryRecord, options: RecoveryActionOptions,
    commit: (next: WorkspaceFileRecoveryRecord, completedAt: string) => void): WorkspacePathMutationResult {
    const afterState = this.getFileRecoveryAfterState(record)
    let result: WorkspacePathMutationResult
    if (afterState === 'missing') {
      result = this.applyFileRecoveryMissingState(
        folderPath,
        record,
        record.destinationPath ?? record.path,
        'redo',
        options.executionContext,
      )
    } else if (afterState === 'exists') {
      const afterSnapshotAbsolutePath = this.resolveFileRecoveryPayloadPath(folderPath, record.afterSnapshotRelativePath)
      result = this.applyFileRecoveryExistingState(
        folderPath,
        record,
        record.destinationPath ?? record.path,
        afterSnapshotAbsolutePath,
        options?.collisionStrategy,
        'redo',
        options.executionContext,
      )
      if (record.sourcePath && record.sourcePath !== (record.destinationPath ?? record.path)) {
        this.applyFileRecoveryMissingState(
          folderPath,
          record,
          record.sourcePath,
          'redo',
          options.executionContext,
        )
      }
    } else {
      throw new Error(record.afterUnavailableReason || 'Recovery after snapshot is unavailable')
    }

    const redoneAt = new Date().toISOString()
    commit({ ...record, restoredAt: null, redoneAt }, redoneAt)
    this.recentWorkService.recordFileRecoveryRedoRecentWork(folderPath, record, result)
    return result
  }

  async restoreFileRecoveryGroup(
    folderPath: string,
    groupKey: WorkspaceFileRecoveryGroupKey,
    groupId: string,
    options: {
      collisionStrategy?: WorkspacePathCollisionStrategy
      executionContext: ToolExecutionContext
    },
  ): Promise<WorkspaceFileRecoveryGroupRestoreResult> {
    const normalizedGroupId = typeof groupId === 'string' ? groupId.trim() : ''
    if (!normalizedGroupId) {
      throw new Error('Recovery group id is required')
    }
    if (groupKey !== 'operationGroupId' && groupKey !== 'toolCallId') {
      throw new Error('Recovery group key is invalid')
    }

    const context = options.executionContext
    const original = this.readFileRecoveryIndex(folderPath, context)
    const records = original.records
    const groupRecords = records.filter((record) => record[groupKey] === normalizedGroupId)
    if (groupRecords.length === 0) {
      throw new Error('Recovery group not found')
    }

    const selectedRecords = this.selectFileRecoveryGroupRecords(groupRecords)
    const restoredAt = new Date().toISOString()
    const restored: WorkspacePathMutationResult[] = []
    const skipped: WorkspaceFileRecoveryGroupRestoreResult['skipped'] = []

    const selectedIds = new Set(selectedRecords.map(record => record.id))
    let batchToken: string | undefined
    if (selectedIds.size > 1) {
      const proposed = randomUUID()
      try {
        this.saveFileRecoveryIndex(folderPath, records.map(record => selectedIds.has(record.id) ? markGroupRestore(record, proposed) : record),
          context, original, new Set())
        batchToken = proposed
      } catch {
        // A conflicting writer can invalidate this prepared group. Each item
        // still has its ordinary isolated restore and checked whole-index CAS.
      }
    }
    if (batchToken) {
      let observedVersion: string | undefined
      let indexed = new Map<string, WorkspaceFileRecoveryRecord>()
      const currentRecord = (id: string, projectReceipt = true) => {
        const version = recoveryIndexVersion(folderPath, context)
        if (version !== observedVersion) {
          const current = this.readFileRecoveryIndex(folderPath, context, 'before-receipt')
          if (recoveryIndexVersion(folderPath, context) !== version) throw new Error('workspace_file_recovery_index_changed')
          indexed = new Map(current.records.map(item => [item.id, item]))
          observedVersion = version
        }
        const row = indexed.get(id)
        if (!row) throw new Error('Recovery item not found')
        return projectReceipt ? projectGroupRestoreReceipt(folderPath, context, row) : row
      }
      const receipts = new Map<string, CommittedReceipt>()
      for (const selected of selectedRecords) {
        try {
          const row = currentRecord(selected.id)
          const originalRow = groupRestoreToken(selected) ? unmarkGroupRestore(selected) : selected
          const observedRow = groupRestoreToken(row) ? unmarkGroupRestore(row) : row
          if (JSON.stringify(originalRow) !== JSON.stringify(observedRow)) throw new Error('workspace_file_recovery_index_changed')
          restored.push(this.applyRecoveryRecord(folderPath, row, options, 'restore', { receipts, verify: () => {
            if (JSON.stringify(currentRecord(row.id, false)) !== JSON.stringify(row)) throw new Error('workspace_file_recovery_index_changed')
          } }))
        } catch (error) {
          skipped.push({ id: selected.id, path: selected.path, reason: error instanceof Error ? error.message : String(error) })
        }
        await yieldToEventLoop()
      }
      this.foldRecoveryReceipts(folderPath, context, receipts)
    } else {
      for (const record of selectedRecords) {
        try { restored.push(this.restoreFileRecoveryItem(folderPath, record.id, options)) }
        catch (error) { skipped.push({ id: record.id, path: record.path, reason: error instanceof Error ? error.message : String(error) }) }
      }
    }

    for (const record of groupRecords) {
      if (selectedIds.has(record.id)) {
        continue
      }
      skipped.push({
        id: record.id,
        path: record.path,
        reason: record.restoredAt
          ? 'Recovery item has already been restored'
          : (
            record.snapshotAvailable
              ? 'Covered by another recovery snapshot in the same group'
              : record.unavailableReason || 'Recovery snapshot is unavailable'
          ),
      })
    }

    return {
      groupKey,
      groupId: normalizedGroupId,
      restoredAt,
      restored,
      skipped,
    }
  }

}
