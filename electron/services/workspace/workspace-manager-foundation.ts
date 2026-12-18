// SPDX-License-Identifier: MPL-2.0
import { workspacePlatform } from '../host/platform-composition'
/** Shared filesystem authority, recovery, and path-job foundation for WorkspaceManager. */

import { projectGroupRestoreReceipt } from './recovery/workspace-recovery-group-receipts'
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
import { runWorkspaceGit } from './registry/workspace-git-process'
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
  captureWorkspaceRecoverySourceSteps,
  captureWorkspaceRecoveryTreeIdentity,
  cleanupWorkspaceRecoverySnapshotItem,
  copyWorkspaceRecoverySource,
  pruneWorkspaceRecoveryItems,
  readWorkspaceRecoveryIndex,
  removeWorkspaceRecoveryTree,
  resolveRecoveryModeManifestRelativePath,
  writePinnedWorkspaceRecoveryFile,
  writeWorkspaceRecoveryIndex,
  runRecoveryTransfers,
  requireSameStableIdentity,
  type RecoveryTransfers,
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

function resolvePathWithinToolExecutionContext(
  ...args: Parameters<WorkspaceFilesystemAuthorityPort['resolvePathWithinToolExecutionContext']>
): ReturnType<WorkspaceFilesystemAuthorityPort['resolvePathWithinToolExecutionContext']> {
  return getWorkspaceFilesystemAuthorityPort().resolvePathWithinToolExecutionContext(...args)
}

class WorkspaceRecoveryIndexUnavailableError extends Error {
  constructor(cause: unknown) {
    super('workspace_file_recovery_index_unavailable', { cause })
  }
}

interface WorkspaceRecoveryIndex {
  readonly raw: string | null
  readonly records: WorkspaceFileRecoveryRecord[]
  readonly unreadable: string[]
  readonly retired: RetiredWorkspaceRecoveryRecord[]
}

interface RetiredWorkspaceRecoveryRecord {
  readonly retiredFileRecoveryV1: WorkspaceFileRecoveryRecord
  readonly payloadIdentity: string
}

/** JSON.parse has validated the array. Copy unknown entries by source span. */
function unreadableRecoveryIndexEntries(raw: string, unreadable: ReadonlySet<number>): string[] {
  let depth = 0
  let index = 0
  let entryStart = 0
  let quoted = false
  const entries: string[] = []
  for (let position = 0; position < raw.length; position += 1) {
    const token = raw[position]
    if (quoted) {
      if (token === '\\') position += 1
      else if (token === '"') quoted = false
      continue
    }
    if (token === '"') {
      quoted = true
      continue
    }
    if (depth === 1 && (token === ',' || token === ']')) {
      if (unreadable.has(index)) entries.push(raw.slice(entryStart, position).trim())
      index += 1
      entryStart = position + 1
    }
    if (token === '[' || token === '{') {
      if (depth === 0) entryStart = position + 1
      depth += 1
    } else if (token === ']' || token === '}') {
      depth -= 1
    }
  }
  return entries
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

export abstract class WorkspaceManagerFoundation {
  protected projectCommittedMutation<T>(diagnostics: WorkspaceMutationDiagnostic[], kind: WorkspaceMutationDiagnostic['kind'], operation: () => T): T | undefined {
    try { return operation() }
    catch (error) {
      diagnostics.push({ kind, message: error instanceof Error ? error.message : String(error) })
      return undefined
    }
  }

  protected readonly fileCodec = createWorkspaceFileCodec({
    resolveWorkspacePath: (rootPath, relativePath) => (
      // Let the descriptor open preserve ENOENT, access denial, and I/O errors.
      // existsSync would turn all of those failures into an apparent absence.
      this.resolveWorkspacePathCandidate(rootPath, relativePath)
    ),
  })
  protected readonly registryService = new WorkspaceRegistryService({
    normalizeFilesystemPathForComparison,
  })
  protected readonly explorerService = new WorkspaceExplorerService({
    git: {
      getStatus: (folderPath) => this.registryService.getStatus(folderPath),
      git: (cwd, args, fullOutput) => fullOutput
        ? runWorkspaceGit(cwd, args, { fullOutput, timeoutMs: 0 })
        : this.registryService.git(cwd, args),
    },
    codec: {
      readFile: (folderPath, relativePath) => this.fileCodec.readFile(folderPath, relativePath),
    },
    paths: {
      resolveWorkspacePath: (rootPath, relativePath) => (
        this.resolveWorkspacePath(rootPath, relativePath)
      ),
    },
  })
  protected readonly mediaOperations = new WorkspaceMediaOperations({
    codec: {
      readFileSample: (absolutePath, maxBytes) => this.fileCodec.readFileSample(absolutePath, maxBytes),
      detectMimeType: (relativePath, sample) => this.fileCodec.detectMimeType(relativePath, sample),
      inferFileKind: (mimeType) => this.fileCodec.inferFileKind(mimeType),
    },
    paths: {
      resolveWorkspacePath: (rootPath, relativePath) => (
        this.resolveWorkspacePath(rootPath, relativePath)
      ),
      normalizeAbsolutePathForCompare: (absolutePath) => (
        this.normalizeAbsolutePathForCompare(absolutePath)
      ),
      isPathEqualOrDescendant: (parentPath, candidatePath) => (
        this.isPathEqualOrDescendant(parentPath, candidatePath)
      ),
    },
    resources: {
      upsertWorkspaceSourceResource: (
        folderPath,
        relativePath,
        absolutePath,
        mimeType,
        kind,
        byteLength,
      ) => this.upsertWorkspaceSourceResource(
        folderPath,
        relativePath,
        absolutePath,
        mimeType,
        kind,
        byteLength,
      ),
      getResourceIndexStore,
    },
    authority: {
      ensureWorkspaceSidecarDirectorySync,
      resolveWorkspaceSidecarMutationPath,
      revalidateWorkspaceSidecarMutationPath,
      resolveHostWorkspaceWriteContext,
      resolvePathWithinToolExecutionContext,
      revalidateResolvedToolExecutionMutationPath,
      captureHostReadableFileIdentity,
      createHostReadableFileSnapshot,
    },
  })
  protected readonly recentWorkService = new WorkspaceRecentWorkService({
    normalizeRelativeEntryPath: (relativePath) => this.normalizeRelativeEntryPath(relativePath),
    isFileRecoveryRecordBeforeApplicable: (record) =>
      this.isFileRecoveryRecordBeforeApplicable(record),
  })
  protected readonly pathOperationJobs = new Map<string, WorkspacePathOperationJobInternal>()


  protected toSourceResourceKind(
    kind: WorkspaceFileDetectedKind,
    mimeType?: string | null,
    extension?: string | null,
  ): SourceResourceKind {
    const normalizedMimeType = (mimeType ?? '').toLowerCase()
    const normalizedExtension = (extension ?? '').toLowerCase()
    switch (kind) {
      case 'image':
        return 'image'
      case 'video':
        return 'video'
      case 'audio':
        return 'audio'
      case 'pdf':
        return 'pdf'
      case 'text':
        return 'document'
      case 'binary':
        if (
          normalizedMimeType.includes('presentation')
          || normalizedExtension === '.ppt'
          || normalizedExtension === '.pptx'
        ) {
          return 'presentation'
        }
        if (
          normalizedMimeType.includes('word')
          || normalizedMimeType.includes('document')
          || normalizedExtension === '.doc'
          || normalizedExtension === '.docx'
        ) {
          return 'document'
        }
        if (
          normalizedExtension === '.zip'
          || normalizedExtension === '.gz'
          || normalizedExtension === '.7z'
          || normalizedExtension === '.rar'
          || normalizedExtension === '.tar'
        ) {
          return 'archive'
        }
        return 'binary'
      default:
        return 'unknown'
    }
  }

  protected upsertWorkspaceSourceResource(
    folderPath: string,
    relativePath: string,
    absolutePath: string,
    mimeType: string,
    kind: WorkspaceFileDetectedKind,
    byteLength: number,
  ) {
    const projectPath = path.resolve(folderPath)
    const normalizedRelativePath = relativePath.replace(/\\/g, '/')
    const resourceIndexStore = getResourceIndexStore()
    const existing = resourceIndexStore.findSourceResourceByAbsolutePath(absolutePath)
    const timestamp = new Date().toISOString()
    const resourceId = existing?.resourceId ?? buildWorkspaceResourceId({
      projectPath,
      relativePath: normalizedRelativePath,
      absolutePath,
      origin: 'workspace',
    })

    resourceIndexStore.upsertSourceResource({
      resourceId,
      workspaceId: existing?.workspaceId ?? this.registryService.findWorkspaceIdByPath(projectPath),
      projectPath: existing?.projectPath ?? projectPath,
      relativePath: existing?.relativePath ?? normalizedRelativePath,
      absolutePath,
      kind: this.toSourceResourceKind(kind, mimeType, path.extname(absolutePath).toLowerCase() || null),
      mimeType,
      extension: path.extname(absolutePath).toLowerCase() || null,
      byteLength,
      contentHash: existing?.contentHash ?? null,
      origin: existing?.origin ?? 'workspace',
      sourceOfTruth: existing?.sourceOfTruth ?? 'workspace-file',
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
      lastSeenAt: timestamp,
      deletedAt: null,
      metadata: existing?.metadata ?? null,
    })

    return resourceId
  }

  abstract readFile(folderPath: string, relativePath: string): WorkspaceFileContent
  protected abstract isFileRecoveryRecordBeforeApplicable(record: WorkspaceFileRecoveryRecord): boolean

  protected snapshotPathOperationExecutionContext(context: ToolExecutionContext): ToolExecutionContext {
    // Exact object identity is the Main-owned authority boundary. Cloning this
    // object drops its WeakMap authority and must never be used as a snapshot.
    return context
  }

  protected releasePathOperationAuthority(job: WorkspacePathOperationJobInternal): void {
    const release = job.mainAuthority.release
    if (!release) return
    job.mainAuthority.release = undefined
    release()
  }

  protected ownsPathOperationJob(
    job: WorkspacePathOperationJobInternal,
    owner: WorkspacePathOperationRequestOwner,
  ): boolean {
    return job.mainAuthority.owner.workspaceId === owner.workspaceId
      && job.mainAuthority.owner.rendererId === owner.rendererId
      && (job.mainAuthority.owner.sessionId ?? '') === (owner.sessionId ?? '')
  }

  protected requirePathOperationWriteContext(
    folderPath: string,
    context?: WorkspaceFileOperationContext | null,
  ): ToolExecutionContext {
    const resolved = resolveHostWorkspaceWriteContext({
      folderPath,
      ...(context?.sessionId ? { sessionId: context.sessionId } : {}),
      ...(context?.workspaceId ? { workspaceId: context.workspaceId } : {}),
      ...(context?.workspaceRoot ? { workspaceRoot: context.workspaceRoot } : {}),
    })
    if (!resolved) {
      throw new WorkspacePathOperationAuthorityError(
        'Workspace path operation requires the replacement Host permission binding',
      )
    }
    return resolved
  }

  protected resolveExactPathOperationPath(
    context: ToolExecutionContext,
    requestedAbsolutePath: string,
    mode: 'read' | 'write',
    label: string,
  ): ResolvedToolExecutionPath {
    const expectedAbsolutePath = path.resolve(requestedAbsolutePath)
    try {
      const resolved = resolvePathWithinToolExecutionContext(context, expectedAbsolutePath, mode)
      if (
        this.normalizeAbsolutePathForCompare(resolved.absolutePath)
        !== this.normalizeAbsolutePathForCompare(expectedAbsolutePath)
      ) {
        throw new Error(`${label} traverses a symbolic link or junction`)
      }
      return resolved
    } catch (error) {
      throw new WorkspacePathOperationAuthorityError(
        `${label} no longer matches its Host-resolved canonical path`,
        { cause: error },
      )
    }
  }
  // ─── Helpers ───

  protected normalizeRelativeEntryPath(relativePath: string): string {
    return (typeof relativePath === 'string' ? relativePath : '')
      .replace(/\\/g, '/')
      .replace(/^\/+/g, '')
      .trim()
  }

  protected normalizeEntryBaseName(entryName: string): string {
    const trimmedName = typeof entryName === 'string' ? entryName.trim() : ''
    if (!trimmedName) {
      throw new Error('Entry name cannot be empty')
    }
    if (trimmedName === '.' || trimmedName === '..' || /[\\/]/.test(trimmedName)) {
      throw new Error('Entry name is invalid')
    }
    return trimmedName
  }

  protected resolveEntryRelocation(
    folderPath: string,
    relativePath: string,
    targetParentPath: string,
    nextName?: string,
  ): WorkspaceEntryRelocation {
    const previousPath = this.normalizeRelativeEntryPath(relativePath)
    if (!previousPath) {
      throw new Error('Entry path cannot be empty')
    }

    const previousAbsolutePath = this.resolveWorkspacePath(folderPath, previousPath)
    const previousStats = statSync(previousAbsolutePath)
    const kind = previousStats.isDirectory() ? 'folder' : 'file'
    const normalizedTargetParentPath = this.normalizeRelativeEntryPath(targetParentPath)
    const targetParentAbsolutePath = this.resolveWorkspacePathCandidate(folderPath, normalizedTargetParentPath)
    if (!existsSync(targetParentAbsolutePath) || !statSync(targetParentAbsolutePath).isDirectory()) {
      throw new Error('Target folder does not exist')
    }

    const targetName = this.normalizeEntryBaseName(nextName ?? path.basename(previousAbsolutePath))
    const nextAbsolutePath = path.join(targetParentAbsolutePath, targetName)
    const nextPath = path.relative(path.resolve(folderPath), nextAbsolutePath).replace(/\\/g, '/')

    return {
      kind,
      previousPath,
      previousAbsolutePath,
      targetParentPath: normalizedTargetParentPath,
      targetParentAbsolutePath,
      nextPath,
      nextAbsolutePath,
      sameAbsolutePath: this.normalizeAbsolutePathForCompare(previousAbsolutePath) === this.normalizeAbsolutePathForCompare(nextAbsolutePath),
    }
  }

  protected getFileRecoveryRoot(folderPath: string): string {
    return path.join(path.resolve(folderPath), '.hongbaoshu', 'file-recovery')
  }

  protected loadFileRecoveryIndex(
    folderPath: string,
    authorityContext?: ToolExecutionContext,
  ): WorkspaceFileRecoveryRecord[] {
    return this.readFileRecoveryIndex(folderPath, authorityContext).records
  }

  protected readFileRecoveryIndex(
    folderPath: string,
    authorityContext?: ToolExecutionContext,
    receiptProjection: 'current' | 'before-receipt' = 'current',
  ): WorkspaceRecoveryIndex {
    try {
      const raw = readWorkspaceRecoveryIndex({
        workspacePath: folderPath,
        context: authorityContext,
      })
      const result: WorkspaceRecoveryIndex = { raw, records: [], unreadable: [], retired: [] }
      if (raw === null) return result
      const parsed = JSON.parse(raw) as unknown
      if (!Array.isArray(parsed)) throw new Error('workspace_file_recovery_index_invalid')
      const valid = (candidate: unknown): candidate is WorkspaceFileRecoveryRecord => {
        if (!candidate || typeof candidate !== 'object') return false
        const record = candidate as WorkspaceFileRecoveryRecord
        if (
          typeof record.id !== 'string'
          || !record.id || record.id === '.' || record.id === '..' || /[\\/:\u0000]/u.test(record.id)
          || typeof record.path !== 'string'
          || typeof record.workspacePath !== 'string'
          || typeof record.absolutePath !== 'string'
          || typeof record.createdAt !== 'string'
        ) return false
        const normalizedPath = this.normalizeRelativeEntryPath(record.path)
        if (!normalizedPath) return false
        try {
          return this.normalizeAbsolutePathForCompare(record.workspacePath)
              === this.normalizeAbsolutePathForCompare(folderPath)
            && this.normalizeAbsolutePathForCompare(record.absolutePath)
              === this.normalizeAbsolutePathForCompare(
                this.resolveWorkspacePathCandidate(folderPath, normalizedPath),
              )
        } catch { return false }
      }
      const entries = parsed.map((raw: unknown) => {
        const marker = raw && typeof raw === 'object' && 'retiredFileRecoveryV1' in raw ? raw : undefined
        const candidate: unknown = marker ? marker.retiredFileRecoveryV1 : raw
        const id = candidate && typeof candidate === 'object' && 'id' in candidate && typeof candidate.id === 'string'
          ? candidate.id : undefined
        return { marker, candidate, id }
      })
      const counts = new Map<string, number>()
      for (const { id } of entries) {
        if (id) counts.set(id, (counts.get(id) ?? 0) + 1)
      }
      const unreadable = new Set<number>()
      for (const [index, { marker, candidate, id }] of entries.entries()) {
        if (!id || counts.get(id) !== 1 || !valid(candidate)) unreadable.add(index)
        else if (marker) {
          if (Object.keys(marker).length === 2 && 'payloadIdentity' in marker && typeof marker.payloadIdentity === 'string') {
            result.retired.push({ retiredFileRecoveryV1: candidate, payloadIdentity: marker.payloadIdentity })
          } else unreadable.add(index)
        }
        else {
          const retainRecord = (record: WorkspaceFileRecoveryRecord) => {
            try { result.records.push(receiptProjection === 'current' ? projectGroupRestoreReceipt(folderPath, authorityContext, record) : record) }
            catch { unreadable.add(index) } // Preserve the exact row when its committed receipt cannot be interpreted.
          }
          // A write indexes its recoverable before-state before publishing the edited file.
          // The atomically published after-file is its completion receipt, including after restart.
          if (candidate.afterState == null && 'afterFileReceiptV1' in candidate && candidate.afterFileReceiptV1 === true) {
            const after = `.hongbaoshu/file-recovery/items/${id}/payload-after/${path.basename(candidate.path)}`
            try {
              const target = resolveWorkspaceSidecarReadPath({ workspacePath: folderPath, relativePath: after, context: authorityContext })
              if (target.identity.isFile) {
                const { afterFileReceiptV1: _receipt, ...complete } = candidate
                retainRecord({ ...complete, afterState: 'exists', afterSnapshotAvailable: true,
                  afterSnapshotRelativePath: after, afterSnapshotAbsolutePath: target.resolved.absolutePath, afterUnavailableReason: null })
                continue
              }
            } catch { /* The indexed before-state remains available independently. */ }
          }
          retainRecord(candidate)
        }
      }
      if (unreadable.size) {
        console.warn('[Workspace] Unreadable file recovery records retained:', folderPath, unreadable.size)
        return { ...result, unreadable: unreadableRecoveryIndexEntries(raw, unreadable) }
      }
      return result
    } catch (error) {
      throw new WorkspaceRecoveryIndexUnavailableError(error)
    }
  }

  protected saveFileRecoveryIndex(...args: Parameters<WorkspaceManagerFoundation['saveFileRecoveryIndexSteps']>): void {
    return runRecoveryTransfers(this.saveFileRecoveryIndexSteps(...args))
  }

  protected *saveFileRecoveryIndexSteps(
    folderPath: string,
    records: WorkspaceFileRecoveryRecord[],
    executionContext: ToolExecutionContext,
    previous: WorkspaceRecoveryIndex,
    deletedIds?: ReadonlySet<string>,
  ): RecoveryTransfers<void> {
    const retainedRecords = deletedIds ? [...records] : records.slice(0, this.getMaxRecoveryRecords())
    const retainedIds = new Set(retainedRecords.map(record => record.id))
    const retired = [...previous.retired]
    for (const record of previous.records) {
      if (retainedIds.has(record.id) || deletedIds?.has(record.id)) continue
      try {
        const payloadIdentity = captureWorkspaceRecoveryTreeIdentity({
          workspacePath: folderPath, context: executionContext,
          relativePath: `.hongbaoshu/file-recovery/items/${record.id}`,
        })
        if (payloadIdentity !== null) retired.push({ retiredFileRecoveryV1: record, payloadIdentity })
      } catch (error) {
        retainedRecords.push(record)
        console.warn('[Workspace] File recovery retirement could not be verified:', record.id, error)
      }
    }
    const serialize = (pending: readonly RetiredWorkspaceRecoveryRecord[]) => {
      const known = [...retainedRecords, ...pending]
      if (!previous.unreadable.length) return JSON.stringify(known, null, 2)
      const entries = [...known.map(record => JSON.stringify(record)), ...previous.unreadable]
      return `[\n${entries.join(',\n')}\n]`
    }
    const committedContent = serialize(retired)
    yield* writeWorkspaceRecoveryIndex({
      workspacePath: folderPath, context: executionContext, content: committedContent, expectedContent: previous.raw,
    })
    if (!retired.length) return

    // The live index has committed. Retire each payload independently and
    // leave failed work in the index so a later authorized write can retry.
    const pending = retired.filter(({ retiredFileRecoveryV1: record, payloadIdentity }) => {
      try {
        removeWorkspaceRecoveryTree({
          workspacePath: folderPath, context: executionContext,
          relativePath: `.hongbaoshu/file-recovery/items/${record.id}`, expectedToken: payloadIdentity,
        })
        return false
      } catch (error) {
        console.warn('[Workspace] File recovery cleanup pending:', record.id, error)
        return true
      }
    })
    if (pending.length === retired.length) return
    try {
      yield* writeWorkspaceRecoveryIndex({
        workspacePath: folderPath, context: executionContext, content: serialize(pending), expectedContent: committedContent,
      })
    } catch (error) {
      console.warn('[Workspace] File recovery cleanup receipt could not be saved:', error)
    }
  }

  protected getMaxRecoveryRecords(): number {
    const raw = loadConfig().trashSettings?.fileRecoveryMaxRecords
    const value = typeof raw === 'number' ? raw : Number(raw)
    if (!Number.isFinite(value) || value <= 0) {
      return 200
    }
    return Math.min(1000, Math.max(20, Math.round(value)))
  }

  protected pruneFileRecoveryItems(
    folderPath: string,
    records: WorkspaceFileRecoveryRecord[],
    authorityContext?: ToolExecutionContext,
  ) {
    const executionContext = authorityContext ?? this.requirePathOperationWriteContext(folderPath)
    pruneWorkspaceRecoveryItems({
      workspacePath: folderPath,
      removedIds: new Set(records.map((record) => record.id)),
      context: executionContext,
    })
  }

  protected isSameOrDescendantRecoveryPath(parentPath: string, targetPath: string): boolean {
    const parent = this.normalizeRelativeEntryPath(parentPath)
    const target = this.normalizeRelativeEntryPath(targetPath)
    if (!parent || !target) {
      return false
    }
    return target === parent || target.startsWith(`${parent}/`)
  }

  protected selectFileRecoveryGroupRecords(records: WorkspaceFileRecoveryRecord[]): WorkspaceFileRecoveryRecord[] {
    const availableRecords = records.filter((record) => (
      this.isFileRecoveryRecordBeforeApplicable(record)
      && !record.restoredAt
    ))
    const folderPaths = new Set(availableRecords.filter(record => record.kind === 'folder')
      .map(record => this.normalizeRelativeEntryPath(record.path)).filter(Boolean))

    const earliestByPath = new Map<string, WorkspaceFileRecoveryRecord>()
    for (const record of availableRecords) {
      const normalizedPath = this.normalizeRelativeEntryPath(record.path)
      if (!normalizedPath) {
        continue
      }
      let coveredByFolder = false
      for (let slash = normalizedPath.indexOf('/'); slash >= 0; slash = normalizedPath.indexOf('/', slash + 1)) {
        if (folderPaths.has(normalizedPath.slice(0, slash))) { coveredByFolder = true; break }
      }
      if (coveredByFolder) {
        continue
      }
      const previous = earliestByPath.get(normalizedPath)
      if (!previous || record.createdAt < previous.createdAt) {
        earliestByPath.set(normalizedPath, record)
      }
    }

    return [...earliestByPath.values()].sort((left, right) => {
      const leftDepth = this.normalizeRelativeEntryPath(left.path).split('/').filter(Boolean).length
      const rightDepth = this.normalizeRelativeEntryPath(right.path).split('/').filter(Boolean).length
      if (leftDepth !== rightDepth) {
        return leftDepth - rightDepth
      }
      return left.createdAt.localeCompare(right.createdAt)
    })
  }

  protected createMissingBeforeRecoveryRecord(
    folderPath: string,
    relativePath: string,
    kind: WorkspacePathMutationKind,
    operation: WorkspaceFileRecoveryRecord['operation'],
    context?: WorkspaceFileOperationContext | null,
    extra?: Partial<Pick<WorkspaceFileRecoveryRecord,
      'sourcePath'
      | 'sourceAbsolutePath'
      | 'destinationPath'
      | 'destinationAbsolutePath'
      | 'afterState'
      | 'afterSnapshotAvailable'
    >>,
    authorityContext?: ToolExecutionContext,
  ): WorkspaceFileRecoveryRecord | null {
    const executionContext = authorityContext ?? this.requirePathOperationWriteContext(folderPath, context)
    if (this.normalizeAbsolutePathForCompare(executionContext.workspaceRoot ?? '')
      !== this.normalizeAbsolutePathForCompare(folderPath)) {
      throw new Error('workspace_recovery_context_mismatch')
    }
    const normalizedPath = this.normalizeRelativeEntryPath(relativePath)
    if (!normalizedPath) {
      return null
    }

    const absolutePath = this.resolveWorkspacePathCandidate(folderPath, normalizedPath)
    const createdAt = new Date().toISOString()
    const id = `${operation}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    const record: WorkspaceFileRecoveryRecord = {
      id,
      workspacePath: path.resolve(folderPath),
      path: normalizedPath,
      absolutePath,
      kind,
      operation,
      createdAt,
      ...(context?.actor ? { actor: context.actor } : {}),
      ...(context?.source ? { source: context.source } : {}),
      ...(context?.sessionId ? { sessionId: context.sessionId } : {}),
      ...(context?.workspaceId ? { workspaceId: context.workspaceId } : {}),
      ...(context?.operationGroupId ? { operationGroupId: context.operationGroupId } : {}),
      ...(context?.toolCallId ? { toolCallId: context.toolCallId } : {}),
      beforeState: 'missing',
      afterState: extra?.afterState ?? null,
      snapshotAvailable: false,
      snapshotRelativePath: null,
      snapshotAbsolutePath: null,
      afterSnapshotAvailable: extra?.afterSnapshotAvailable ?? false,
      ...(extra?.sourcePath ? { sourcePath: extra.sourcePath } : {}),
      ...(extra?.sourceAbsolutePath ? { sourceAbsolutePath: extra.sourceAbsolutePath } : {}),
      ...(extra?.destinationPath ? { destinationPath: extra.destinationPath } : {}),
      ...(extra?.destinationAbsolutePath ? { destinationAbsolutePath: extra.destinationAbsolutePath } : {}),
    }

    const index = this.readFileRecoveryIndex(folderPath, executionContext)
    this.saveFileRecoveryIndex(
      folderPath,
      [record, ...index.records],
      executionContext,
      index,
    )
    this.recentWorkService.recordFileRecoverySnapshotRecentWork(folderPath, record)
    return record
  }

  protected createFileRecoverySnapshot(...args: Parameters<WorkspaceManagerFoundation['createFileRecoverySnapshotSteps']>): WorkspaceFileRecoveryRecord | null {
    return runRecoveryTransfers(this.createFileRecoverySnapshotSteps(...args))
  }

  protected *createFileRecoverySnapshotSteps(
    folderPath: string,
    relativePath: string,
    operation: WorkspaceFileRecoveryRecord['operation'],
    context?: WorkspaceFileOperationContext | null,
    extra?: Partial<Pick<WorkspaceFileRecoveryRecord,
      'sourcePath'
      | 'sourceAbsolutePath'
      | 'destinationPath'
      | 'destinationAbsolutePath'
      | 'afterState'
      | 'afterSnapshotAvailable'
    >>,
    authorityContext?: ToolExecutionContext,
    pinnedFileBuffer?: Buffer,
    optionalRecoveryIndex?: WorkspaceMutationDiagnostic[],
    hasSystemTrashFallback = false,
    pinnedSourceIdentity?: HostAuthorizedPathIdentity | null,
    useAfterFileReceipt = false,
  ): RecoveryTransfers<WorkspaceFileRecoveryRecord | null> {
    const executionContext = authorityContext ?? this.requirePathOperationWriteContext(folderPath, context)
    if (this.normalizeAbsolutePathForCompare(executionContext.workspaceRoot ?? '')
      !== this.normalizeAbsolutePathForCompare(folderPath)) {
      throw new Error('workspace_recovery_context_mismatch')
    }
    const normalizedPath = this.normalizeRelativeEntryPath(relativePath)
    if (!normalizedPath) {
      return null
    }

    let index: WorkspaceRecoveryIndex
    try { index = this.readFileRecoveryIndex(folderPath, executionContext) } catch (error) {
      if (optionalRecoveryIndex && error instanceof WorkspaceRecoveryIndexUnavailableError) {
        optionalRecoveryIndex.push({ kind: 'file-recovery', message: error.message })
        return null
      }
      throw error
    }

    const requestedAbsolutePath = this.resolveWorkspacePathCandidate(folderPath, normalizedPath)
    const sourceCapture: WorkspaceRecoverySourceCapture | null = pinnedFileBuffer
      ? null
      : yield* captureWorkspaceRecoverySourceSteps({
          context: executionContext,
          sourceAbsolutePath: requestedAbsolutePath,
        })
    if (sourceCapture && pinnedSourceIdentity) {
      requireSameStableIdentity(pinnedSourceIdentity, sourceCapture.identity, 'workspace_recovery_source_changed')
    }
    const absolutePath = sourceCapture?.source.absolutePath ?? requestedAbsolutePath
    const kind = sourceCapture?.kind ?? 'file'
    const createdAt = new Date().toISOString()
    const id = `${operation}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    const recoveryRoot = this.getFileRecoveryRoot(folderPath)
    const itemRoot = path.join(recoveryRoot, 'items', id)
    const payloadRoot = path.join(itemRoot, 'payload')
    const snapshotAbsolutePath = path.join(payloadRoot, path.basename(absolutePath))
    const snapshotRelativePath = path.relative(path.resolve(folderPath), snapshotAbsolutePath).replace(/\\/g, '/')
    const baseRecord: WorkspaceFileRecoveryRecord = {
      ...(useAfterFileReceipt ? { afterFileReceiptV1: true } : {}),
      id,
      workspacePath: path.resolve(folderPath),
      path: normalizedPath,
      absolutePath,
      kind,
      operation,
      createdAt,
      ...(context?.actor ? { actor: context.actor } : {}),
      ...(context?.source ? { source: context.source } : {}),
      ...(context?.sessionId ? { sessionId: context.sessionId } : {}),
      ...(context?.workspaceId ? { workspaceId: context.workspaceId } : {}),
      ...(context?.operationGroupId ? { operationGroupId: context.operationGroupId } : {}),
      ...(context?.toolCallId ? { toolCallId: context.toolCallId } : {}),
      beforeState: 'exists',
      afterState: extra?.afterState ?? (operation === 'delete' ? 'missing' : null),
      snapshotAvailable: true,
      byteLength: pinnedFileBuffer?.byteLength ?? sourceCapture!.byteLength,
      fileCount: sourceCapture?.fileCount ?? 1,
      afterSnapshotAvailable: extra?.afterSnapshotAvailable ?? false,
      ...(extra?.sourcePath ? { sourcePath: extra.sourcePath } : {}),
      ...(extra?.sourceAbsolutePath ? { sourceAbsolutePath: extra.sourceAbsolutePath } : {}),
      ...(extra?.destinationPath ? { destinationPath: extra.destinationPath } : {}),
      ...(extra?.destinationAbsolutePath ? { destinationAbsolutePath: extra.destinationAbsolutePath } : {}),
      snapshotRelativePath,
      snapshotAbsolutePath,
    }

    try {
      if (pinnedFileBuffer) {
        yield* writePinnedWorkspaceRecoveryFile({
          workspacePath: folderPath,
          snapshotRelativePath,
          context: executionContext,
          content: pinnedFileBuffer,
          preservedSourceIdentity: pinnedSourceIdentity,
        })
      } else {
        yield* copyWorkspaceRecoverySource({
          workspacePath: folderPath,
          snapshotRelativePath,
          context: executionContext,
          capture: sourceCapture!,
        })
      }
      yield* this.saveFileRecoveryIndexSteps(
        folderPath,
        [baseRecord, ...index.records],
        executionContext,
        index,
      )
      this.recentWorkService.recordFileRecoverySnapshotRecentWork(folderPath, baseRecord)
      return baseRecord
    } catch (error) {
      cleanupWorkspaceRecoverySnapshotItem({
        workspacePath: folderPath,
        snapshotRelativePath,
        context: executionContext,
      })
      const code = (error as NodeJS.ErrnoException | null)?.code
        ?? (error instanceof Error ? (error.cause as NodeJS.ErrnoException | null)?.code : undefined)
      if (optionalRecoveryIndex && (error instanceof WorkspaceRecoveryIndexUnavailableError
        || (hasSystemTrashFallback && (code === 'ENOSPC' || code === 'EDQUOT')))) {
        optionalRecoveryIndex.push({ kind: 'file-recovery', message: error instanceof Error ? error.message : String(error) })
        return null
      }
      throw error
    }
  }

  protected attachAfterSnapshot(...args: Parameters<WorkspaceManagerFoundation['attachAfterSnapshotSteps']>): WorkspaceFileRecoveryRecord | null {
    return runRecoveryTransfers(this.attachAfterSnapshotSteps(...args))
  }

  protected *attachAfterSnapshotSteps(
    folderPath: string,
    record: WorkspaceFileRecoveryRecord | null,
    relativePath: string,
    authorityContext?: ToolExecutionContext,
    pinnedFileBuffer?: Buffer,
    pinnedSourceIdentity?: HostAuthorizedPathIdentity | null,
  ): RecoveryTransfers<WorkspaceFileRecoveryRecord | null> {
    if (!record) {
      return null
    }

    const normalizedPath = this.normalizeRelativeEntryPath(relativePath)
    if (!normalizedPath) {
      return record
    }

    const executionContext = authorityContext ?? this.requirePathOperationWriteContext(folderPath)
    if (this.normalizeAbsolutePathForCompare(executionContext.workspaceRoot ?? '')
      !== this.normalizeAbsolutePathForCompare(folderPath)) {
      throw new Error('workspace_recovery_context_mismatch')
    }
    const index = this.readFileRecoveryIndex(folderPath, executionContext)
    const records = index.records
    const current = records.find((candidate) => candidate.id === record.id)
    if (!current) return record
    if (current.afterSnapshotAvailable) return current
    const absolutePath = this.resolveWorkspacePathCandidate(folderPath, normalizedPath)
    const itemRoot = path.join(this.getFileRecoveryRoot(folderPath), 'items', record.id)
    const payloadAfterRoot = path.join(itemRoot, 'payload-after')
    const afterSnapshotAbsolutePath = path.join(payloadAfterRoot, path.basename(absolutePath))
    const afterSnapshotRelativePath = path.relative(path.resolve(folderPath), afterSnapshotAbsolutePath).replace(/\\/g, '/')

    let nextRecord: WorkspaceFileRecoveryRecord
    try {
      if (pinnedFileBuffer) {
        yield* writePinnedWorkspaceRecoveryFile({
          workspacePath: folderPath,
          snapshotRelativePath: afterSnapshotRelativePath,
          context: executionContext,
          content: pinnedFileBuffer,
          preservedSourceIdentity: pinnedSourceIdentity,
        })
      } else {
        const capture = yield* captureWorkspaceRecoverySourceSteps({
            context: executionContext,
            sourceAbsolutePath: absolutePath,
        })
        if (pinnedSourceIdentity) requireSameStableIdentity(pinnedSourceIdentity, capture.identity, 'workspace_recovery_source_changed')
        yield* copyWorkspaceRecoverySource({
          workspacePath: folderPath,
          snapshotRelativePath: afterSnapshotRelativePath,
          context: executionContext,
          capture,
        })
      }
      nextRecord = {
        ...current,
        afterState: 'exists',
        afterSnapshotAvailable: true,
        afterSnapshotRelativePath,
        afterSnapshotAbsolutePath,
        afterUnavailableReason: null,
      }
    } catch (error) {
      try {
        removeWorkspaceRecoveryTree({
          workspacePath: folderPath,
          relativePath: path.relative(folderPath, payloadAfterRoot).replace(/\\/gu, '/'),
          context: executionContext,
        })
      } catch { /* The before snapshot belongs to a separate committed payload. */ }
      const afterManifestRelativePath = resolveRecoveryModeManifestRelativePath(afterSnapshotRelativePath)
      if (afterManifestRelativePath) {
        try {
          removeWorkspaceRecoveryTree({
            workspacePath: folderPath,
            relativePath: afterManifestRelativePath,
            context: executionContext,
          })
        } catch { /* Ignore cleanup failure when after-modes manifest was not written. */ }
      }
      nextRecord = {
        ...current,
        afterState: 'unavailable',
        afterSnapshotAvailable: false,
        afterSnapshotRelativePath: null,
        afterSnapshotAbsolutePath: null,
        afterUnavailableReason: error instanceof Error ? error.message : String(error),
      }
    }

    if ('afterFileReceiptV1' in current && current.afterFileReceiptV1 === true && nextRecord.afterSnapshotAvailable) return nextRecord
    yield* this.saveFileRecoveryIndexSteps(folderPath, records.map((candidate) => (
      candidate.id === record.id ? nextRecord : candidate
    )), executionContext, index)
    return nextRecord
  }

  protected toPathOperationJobSnapshot(job: WorkspacePathOperationJobInternal): WorkspacePathOperationJob {
    return {
      id: job.id,
      workspacePath: job.workspacePath,
      operation: job.operation,
      sourcePath: job.sourcePath,
      sourceAbsolutePath: job.operation === 'import' ? job.sourcePath : job.sourceAbsolutePath,
      targetParentPath: job.targetParentPath ?? null,
      targetPath: job.targetPath ?? null,
      targetAbsolutePath: job.targetAbsolutePath ?? null,
      nextName: job.nextName ?? null,
      kind: job.kind,
      permanent: job.permanent === true,
      collisionStrategy: job.collisionStrategy,
      status: job.status,
      canCancel: job.canCancel,
      cancelRequested: job.cancelRequested,
      total: job.total,
      completed: job.completed,
      failed: job.failed,
      progress: job.progress,
      currentPath: job.currentPath ?? null,
      message: job.message ?? null,
      error: job.error ?? null,
      result: job.result ?? null,
      failures: job.failures.map((failure) => ({ ...failure })),
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      completedAt: job.completedAt ?? null,
    }
  }

  protected trimPathOperationJobs() {
    const jobs = [...this.pathOperationJobs.values()]
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    const keepIds = new Set(
      jobs
        .filter((job) => job.status === 'queued' || job.status === 'running')
        .map((job) => job.id),
    )
    for (const job of jobs) {
      if (keepIds.size < 40) {
        keepIds.add(job.id)
      }
    }
    for (const jobId of this.pathOperationJobs.keys()) {
      if (!keepIds.has(jobId)) {
        this.pathOperationJobs.delete(jobId)
      }
    }
  }

  protected updatePathOperationJob(
    jobId: string,
    patch: Partial<WorkspacePathOperationJobInternal>,
  ): WorkspacePathOperationJobInternal | null {
    const job = this.pathOperationJobs.get(jobId)
    if (!job) {
      return null
    }
    const completed = patch.completed ?? job.completed
    const total = patch.total ?? job.total
    const progress = total > 0
      ? Math.min(100, Math.round((Math.min(completed, total) / total) * 100))
      : patch.progress ?? job.progress ?? null
    const nextJob: WorkspacePathOperationJobInternal = {
      ...job,
      ...patch,
      completed,
      total,
      progress,
      updatedAt: new Date().toISOString(),
    }
    this.pathOperationJobs.set(jobId, nextJob)
    return nextJob
  }

  protected assertPathOperationJobActive(job: WorkspacePathOperationJobInternal, allowCancel = true) {
    if (allowCancel && job.cancelRequested) {
      throw new WorkspacePathOperationCancelledError()
    }
  }

  protected markPathOperationJobItemCompleted(jobId: string, currentPath?: string | null) {
    const job = this.pathOperationJobs.get(jobId)
    if (!job) {
      return
    }
    this.updatePathOperationJob(jobId, {
      completed: job.completed + 1,
      currentPath: currentPath ?? job.currentPath ?? null,
    })
  }

  protected addPathOperationJobFailure(jobId: string, failure: WorkspacePathOperationJobFailure) {
    const job = this.pathOperationJobs.get(jobId)
    if (!job) {
      return
    }
    this.updatePathOperationJob(jobId, {
      failed: job.failed + 1,
      failures: [...job.failures, failure],
    })
  }

  protected joinRelativePath(parentPath: string, childName: string): string {
    const parent = this.normalizeRelativeEntryPath(parentPath)
    return parent ? `${parent}/${childName}` : childName
  }

  protected revalidatePathOperationRoot(
    context: ToolExecutionContext,
    expected: ResolvedToolExecutionPath,
    mode: 'read' | 'write',
    label: string,
  ): ResolvedToolExecutionPath {
    try {
      const current = mode === 'write'
        ? revalidateResolvedToolExecutionMutationPath(context, expected, 'write')
        : resolvePathWithinToolExecutionContext(context, expected.absolutePath, 'read')
      if (
        this.normalizeAbsolutePathForCompare(current.absolutePath)
          !== this.normalizeAbsolutePathForCompare(expected.absolutePath)
        || this.normalizeAbsolutePathForCompare(current.scopeRoot)
          !== this.normalizeAbsolutePathForCompare(expected.scopeRoot)
        || current.insideWorkspace !== expected.insideWorkspace
        || current.scopeRelativePath !== expected.scopeRelativePath
      ) {
        throw new Error(`${label} changed after the job was queued`)
      }
      return current
    } catch (error) {
      const reason = error instanceof Error ? `: ${error.message}` : ''
      throw new WorkspacePathOperationAuthorityError(
        `${label} no longer matches its Host-resolved canonical path${reason}`,
        { cause: error },
      )
    }
  }

  protected assertPathOperationMutationAuthorityCurrent(
    job: WorkspacePathOperationJobInternal,
  ): void {
    const context = job.mainAuthority.targetRoot
      ? job.mainAuthority.targetExecutionContext
      : job.mainAuthority.sourceExecutionContext
    this.revalidatePathOperationRoot(
      context,
      job.mainAuthority.mutationAnchor,
      'write',
      'Workspace path operation mutation root',
    )
  }

  protected resolvePathOperationSource(
    job: WorkspacePathOperationJobInternal,
    requestedAbsolutePath: string,
  ): ResolvedToolExecutionPath {
    this.assertPathOperationMutationAuthorityCurrent(job)
    const expectedAbsolutePath = path.resolve(requestedAbsolutePath)
    if (!this.isPathEqualOrDescendant(job.sourceAbsolutePath, expectedAbsolutePath)) {
      throw new WorkspacePathOperationAuthorityError('Workspace path operation source escaped its authorized root')
    }
    const current = this.resolveExactPathOperationPath(
      job.mainAuthority.sourceExecutionContext,
      expectedAbsolutePath,
      job.mainAuthority.sourceMode,
      'Workspace path operation source entry',
    )
    if (!this.isPathEqualOrDescendant(job.sourceAbsolutePath, current.absolutePath)) {
      throw new WorkspacePathOperationAuthorityError('Workspace path operation source resolved outside its queued root')
    }
    return current
  }

  protected resolvePathOperationTarget(
    job: WorkspacePathOperationJobInternal,
    requestedAbsolutePath: string,
  ): ResolvedToolExecutionPath {
    if (!job.targetAbsolutePath || !job.mainAuthority.targetRoot) {
      throw new WorkspacePathOperationAuthorityError('Workspace path operation target authority is missing')
    }
    const expectedAbsolutePath = path.resolve(requestedAbsolutePath)
    if (!this.isPathEqualOrDescendant(job.targetAbsolutePath, expectedAbsolutePath)) {
      throw new WorkspacePathOperationAuthorityError('Workspace path operation target escaped its authorized root')
    }
    const current = this.resolveExactPathOperationPath(
      job.mainAuthority.targetExecutionContext,
      expectedAbsolutePath,
      'write',
      'Workspace path operation target entry',
    )
    if (!this.isPathEqualOrDescendant(job.targetAbsolutePath, current.absolutePath)) {
      throw new WorkspacePathOperationAuthorityError('Workspace path operation target resolved outside its queued root')
    }
    return current
  }

  protected assertPathOperationEntryIsNotLink(
    stats: Awaited<ReturnType<typeof fsPromises.lstat>>,
    label: string,
  ): void {
    if (stats.isSymbolicLink()) {
      throw new WorkspacePathOperationAuthorityError(`${label} became a symbolic link or junction`)
    }
  }

  protected async countFileSystemEntriesForJob(
    jobId: string,
    absolutePath: string,
  ): Promise<number> {
    const job = this.pathOperationJobs.get(jobId)
    if (!job) {
      throw new WorkspacePathOperationAuthorityError('Workspace path operation job authority is unavailable')
    }
    const source = this.resolvePathOperationSource(job, absolutePath)
    const stats = await fsPromises.lstat(source.absolutePath)
    this.resolvePathOperationSource(job, absolutePath)
    this.assertPathOperationEntryIsNotLink(stats, 'Workspace path operation source entry')
    if (!stats.isDirectory()) {
      return 1
    }

    const expectedSourceIdentity = captureHostReadablePathIdentity({
      context: job.mainAuthority.sourceExecutionContext,
      target: source,
      allowedKinds: ['directory'],
    })
    let count = 1
    const entries = await fsPromises.readdir(source.absolutePath, { withFileTypes: true })
    const currentSource = this.resolvePathOperationSource(job, absolutePath)
    const currentSourceIdentity = captureHostReadablePathIdentity({
      context: job.mainAuthority.sourceExecutionContext,
      target: currentSource,
      allowedKinds: ['directory'],
    })
    if (!sameStablePathOperationIdentity(expectedSourceIdentity, currentSourceIdentity)) {
      throw new WorkspacePathOperationAuthorityError(
        'Workspace path operation source directory changed while it was enumerated',
      )
    }
    for (const entry of entries) {
      count += await this.countFileSystemEntriesForJob(jobId, path.join(source.absolutePath, entry.name))
    }
    return count
  }

  protected async copyFileSystemEntryForJob(
    jobId: string,
    sourceAbsolutePath: string,
    targetAbsolutePath: string,
    sourceRelativePath: string,
    targetRelativePath: string,
  ): Promise<void> {
    const job = this.pathOperationJobs.get(jobId)
    if (!job) {
      return
    }
    this.assertPathOperationJobActive(job)
    this.updatePathOperationJob(jobId, {
      currentPath: sourceRelativePath,
      message: 'Copying',
    })

    try {
      const source = this.resolvePathOperationSource(job, sourceAbsolutePath)
      this.resolvePathOperationTarget(job, targetAbsolutePath)
      const stats = await fsPromises.lstat(source.absolutePath)
      this.resolvePathOperationSource(job, sourceAbsolutePath)
      this.resolvePathOperationTarget(job, targetAbsolutePath)
      this.assertPathOperationEntryIsNotLink(stats, 'Workspace path operation source entry')
      if (stats.isDirectory()) {
        const expectedSourceIdentity = captureHostReadablePathIdentity({
          context: job.mainAuthority.sourceExecutionContext,
          target: source,
          allowedKinds: ['directory'],
        })
        const target = this.resolvePathOperationTarget(job, targetAbsolutePath)
        createHostAuthorizedDirectory({
          context: job.mainAuthority.targetExecutionContext,
          target,
        })
        this.resolvePathOperationTarget(job, targetAbsolutePath)
        this.markPathOperationJobItemCompleted(jobId, sourceRelativePath)
        const entries = await fsPromises.readdir(source.absolutePath, { withFileTypes: true })
        const currentSource = this.resolvePathOperationSource(job, sourceAbsolutePath)
        const currentSourceIdentity = captureHostReadablePathIdentity({
          context: job.mainAuthority.sourceExecutionContext,
          target: currentSource,
          allowedKinds: ['directory'],
        })
        if (!sameStablePathOperationIdentity(expectedSourceIdentity, currentSourceIdentity)) {
          throw new WorkspacePathOperationAuthorityError(
            'Workspace path operation source directory changed while it was enumerated',
          )
        }
        for (const entry of entries) {
          await this.copyFileSystemEntryForJob(
            jobId,
            path.join(sourceAbsolutePath, entry.name),
            path.join(targetAbsolutePath, entry.name),
            this.joinRelativePath(sourceRelativePath, entry.name),
            this.joinRelativePath(targetRelativePath, entry.name),
          )
        }
        return
      }

      const currentSource = this.resolvePathOperationSource(job, sourceAbsolutePath)
      const currentTarget = this.resolvePathOperationTarget(job, targetAbsolutePath)
      const expectedSourceIdentity = captureHostReadablePathIdentity({
        context: job.mainAuthority.sourceExecutionContext,
        target: currentSource,
        allowedKinds: ['file'],
      })
      copyHostAuthorizedFile({
        context: job.mainAuthority.targetExecutionContext,
        sourceContext: job.mainAuthority.sourceExecutionContext,
        source: currentSource,
        target: currentTarget,
        expectedSourceIdentity,
        expectedTargetIdentity: null,
      })
      this.resolvePathOperationTarget(job, targetAbsolutePath)
      this.markPathOperationJobItemCompleted(jobId, sourceRelativePath)
    } catch (error) {
      if (
        error instanceof WorkspacePathOperationCancelledError
        || error instanceof WorkspacePathOperationAuthorityError
      ) {
        throw error
      }
      this.addPathOperationJobFailure(jobId, {
        path: sourceRelativePath,
        targetPath: targetRelativePath,
        message: error instanceof Error ? error.message : String(error),
      })
      this.markPathOperationJobItemCompleted(jobId, sourceRelativePath)
    }
  }

  protected async deleteFileSystemEntryForJob(
    jobId: string,
    absolutePath: string,
    relativePath: string,
    allowCancel = true,
  ): Promise<void> {
    const job = this.pathOperationJobs.get(jobId)
    if (!job) {
      return
    }
    this.assertPathOperationJobActive(job, allowCancel)
    this.updatePathOperationJob(jobId, {
      currentPath: relativePath,
      message: 'Deleting',
    })

    try {
      const source = this.resolvePathOperationSource(job, absolutePath)
      const stats = await fsPromises.lstat(source.absolutePath)
      this.resolvePathOperationSource(job, absolutePath)
      this.assertPathOperationEntryIsNotLink(stats, 'Workspace path operation delete entry')
      if (stats.isDirectory()) {
        const entries = await fsPromises.readdir(source.absolutePath, { withFileTypes: true })
        this.resolvePathOperationSource(job, absolutePath)
        for (const entry of entries) {
          await this.deleteFileSystemEntryForJob(
            jobId,
            path.join(absolutePath, entry.name),
            this.joinRelativePath(relativePath, entry.name),
            allowCancel,
          )
        }
        const current = this.resolvePathOperationSource(job, absolutePath)
        await fsPromises.rmdir(current.absolutePath)
        this.markPathOperationJobItemCompleted(jobId, relativePath)
        return
      }

      const current = this.resolvePathOperationSource(job, absolutePath)
      await fsPromises.rm(current.absolutePath, { force: false })
      this.markPathOperationJobItemCompleted(jobId, relativePath)
    } catch (error) {
      if (
        error instanceof WorkspacePathOperationCancelledError
        || error instanceof WorkspacePathOperationAuthorityError
      ) {
        throw error
      }
      this.addPathOperationJobFailure(jobId, {
        path: relativePath,
        message: error instanceof Error ? error.message : String(error),
      })
      this.markPathOperationJobItemCompleted(jobId, relativePath)
    }
  }

  protected getPathOperationJobFailureCount(jobId: string): number {
    return this.pathOperationJobs.get(jobId)?.failed ?? 0
  }

  protected assertPathOperationJobSucceeded(jobId: string) {
    const failed = this.getPathOperationJobFailureCount(jobId)
    if (failed > 0) {
      throw new Error(`${failed} item${failed === 1 ? '' : 's'} failed`)
    }
  }

  protected async runPathOperationJob(jobId: string) {
    const initialJob = this.pathOperationJobs.get(jobId)
    if (!initialJob || initialJob.status !== 'queued') {
      return
    }

    this.updatePathOperationJob(jobId, {
      status: 'running',
      message: 'Scanning',
    })

    try {
      let result: WorkspacePathMutationResult
      const job = this.pathOperationJobs.get(jobId)
      if (!job) {
        return
      }

      if (job.operation === 'copy' || job.operation === 'import') {
        result = await this.runCopyPathOperationJob(jobId)
      } else if (job.operation === 'move') {
        result = await this.runMovePathOperationJob(jobId)
      } else {
        result = await this.runDeletePathOperationJob(jobId)
      }

      const latest = this.pathOperationJobs.get(jobId)
      if (!latest) {
        return
      }
      this.assertPathOperationJobActive(latest)
      this.assertPathOperationMutationAuthorityCurrent(latest)
      this.recentWorkService.recordPathMutationRecentWork(latest.workspacePath, result, latest.context)
      this.updatePathOperationJob(jobId, {
        status: 'completed',
        canCancel: false,
        completed: Math.max(latest.completed, latest.total || latest.completed),
        progress: 100,
        currentPath: result.path,
        message: 'Completed',
        result,
        completedAt: new Date().toISOString(),
      })
    } catch (error) {
      const latest = this.pathOperationJobs.get(jobId)
      if (!latest) {
        return
      }
      const cancelled = error instanceof WorkspacePathOperationCancelledError
      this.updatePathOperationJob(jobId, {
        status: cancelled ? 'cancelled' : 'failed',
        canCancel: false,
        message: cancelled ? 'Cancelled' : 'Failed',
        error: cancelled ? null : error instanceof Error ? error.message : String(error),
        completedAt: new Date().toISOString(),
      })
    } finally {
      const latest = this.pathOperationJobs.get(jobId)
      if (latest) this.releasePathOperationAuthority(latest)
      this.trimPathOperationJobs()
    }
  }

  protected async runCopyPathOperationJob(jobId: string): Promise<WorkspacePathMutationResult> {
    const job = this.pathOperationJobs.get(jobId)
    if (!job?.targetAbsolutePath || !job.targetPath) {
      throw new Error('Copy target is required')
    }

    this.resolvePathOperationSource(job, job.sourceAbsolutePath)
    const target = this.resolvePathOperationTarget(job, job.targetAbsolutePath)
    const targetExists = existsSync(target.absolutePath)
    const expectedTargetIdentity = targetExists && job.collisionStrategy === 'replace'
      ? captureHostAuthorizedPathIdentity({
        context: job.mainAuthority.targetExecutionContext,
        target,
        allowedKinds: ['file', 'directory'],
      })
      : null
    const diagnostics: WorkspaceMutationDiagnostic[] = []
    const replacedAffectedPaths = expectedTargetIdentity
      ? this.replaceExistingWorkspaceEntryAuthorized({
        folderPath: job.workspacePath,
        relativePath: job.targetPath,
        context: job.context,
        executionContext: job.mainAuthority.targetExecutionContext,
        target,
        expectedIdentity: expectedTargetIdentity,
        diagnostics,
      })
      : []

    this.assertPathOperationMutationAuthorityCurrent(job)
    const total = await this.countFileSystemEntriesForJob(jobId, job.sourceAbsolutePath)
    this.updatePathOperationJob(jobId, { total, message: 'Copying' })
    await this.copyFileSystemEntryForJob(
      jobId,
      job.sourceAbsolutePath,
      job.targetAbsolutePath,
      job.sourcePath,
      job.targetPath,
    )
    this.assertPathOperationJobSucceeded(jobId)
    this.assertPathOperationMutationAuthorityCurrent(job)

    const copiedResources = job.operation === 'copy' ? this.projectCommittedMutation(diagnostics, 'resource-index', () => this.copyResourceIndexForPathCopy({
        folderPath: job.workspacePath,
        previousAbsolutePath: job.sourceAbsolutePath,
        nextAbsolutePath: target.absolutePath,
        kind: job.kind,
      })) : undefined
    const affectedPaths = [...replacedAffectedPaths, ...(copiedResources ?? [])]

    return {
      path: job.targetPath,
      absolutePath: job.targetAbsolutePath,
      kind: job.kind,
      operation: 'copy',
      previousPath: job.operation === 'import' ? null : job.sourcePath,
      previousAbsolutePath: job.operation === 'import' ? null : job.sourceAbsolutePath,
      ...(affectedPaths.length > 0 ? { affectedPaths } : {}),
      ...(diagnostics.length ? { diagnostics } : {}),
    }
  }

  protected async runMovePathOperationJob(jobId: string): Promise<WorkspacePathMutationResult> {
    const job = this.pathOperationJobs.get(jobId)
    if (!job?.targetAbsolutePath || !job.targetPath) {
      throw new Error('Move target is required')
    }

    this.resolvePathOperationSource(job, job.sourceAbsolutePath)
    const target = this.resolvePathOperationTarget(job, job.targetAbsolutePath)
    const targetExists = existsSync(target.absolutePath)
    const expectedTargetIdentity = targetExists && job.collisionStrategy === 'replace'
      ? captureHostAuthorizedPathIdentity({
        context: job.mainAuthority.targetExecutionContext,
        target,
        allowedKinds: ['file', 'directory'],
      })
      : null
    const diagnostics: WorkspaceMutationDiagnostic[] = []
    const replacedAffectedPaths = expectedTargetIdentity
      ? this.replaceExistingWorkspaceEntryAuthorized({
        folderPath: job.workspacePath,
        relativePath: job.targetPath,
        context: job.context,
        executionContext: job.mainAuthority.targetExecutionContext,
        target,
        expectedIdentity: expectedTargetIdentity,
        diagnostics,
      })
      : []

    this.assertPathOperationMutationAuthorityCurrent(job)
    const total = await this.countFileSystemEntriesForJob(jobId, job.sourceAbsolutePath)
    this.updatePathOperationJob(jobId, { total: total * 2, message: 'Moving' })
    await this.copyFileSystemEntryForJob(
      jobId,
      job.sourceAbsolutePath,
      job.targetAbsolutePath,
      job.sourcePath,
      job.targetPath,
    )
    this.assertPathOperationJobSucceeded(jobId)

    const latest = this.pathOperationJobs.get(jobId)
    if (latest?.cancelRequested) {
      throw new WorkspacePathOperationCancelledError()
    }
    this.updatePathOperationJob(jobId, {
      canCancel: false,
      message: 'Finishing move',
    })
    this.resolvePathOperationSource(job, job.sourceAbsolutePath)
    await this.deleteFileSystemEntryForJob(jobId, job.sourceAbsolutePath, job.sourcePath, false)
    this.assertPathOperationJobSucceeded(jobId)
    this.assertPathOperationMutationAuthorityCurrent(job)

    const affectedPaths = [
      ...replacedAffectedPaths,
      ...(this.projectCommittedMutation(diagnostics, 'resource-index', () => this.migrateResourceIndexForPathChange({
        folderPath: job.workspacePath,
        previousAbsolutePath: job.sourceAbsolutePath,
        nextAbsolutePath: target.absolutePath,
        kind: job.kind,
      })) ?? []),
    ]

    return {
      path: job.targetPath,
      absolutePath: job.targetAbsolutePath,
      kind: job.kind,
      operation: 'move',
      previousPath: job.sourcePath,
      previousAbsolutePath: job.sourceAbsolutePath,
      ...(affectedPaths.length > 0 ? { affectedPaths } : {}),
      ...(diagnostics.length ? { diagnostics } : {}),
    }
  }

  protected async runDeletePathOperationJob(jobId: string): Promise<WorkspacePathMutationResult> {
    const job = this.pathOperationJobs.get(jobId)
    if (!job) {
      throw new Error('Delete job not found')
    }

    const source = this.resolvePathOperationSource(job, job.sourceAbsolutePath)
    const expectedIdentity = captureHostAuthorizedPathIdentity({
      context: job.mainAuthority.sourceExecutionContext, target: source, allowedKinds: ['file', 'directory'],
    })
    const diagnostics: WorkspaceMutationDiagnostic[] = []
    const recoveryRecord = this.createFileRecoverySnapshot(
      job.workspacePath,
      job.sourcePath,
      'delete',
      job.context,
      undefined,
      job.mainAuthority.sourceExecutionContext,
      undefined,
      job.permanent ? undefined : diagnostics,
      !job.permanent,
    )
    if (!job.permanent) {
      this.updatePathOperationJob(jobId, {
        canCancel: false,
        total: 1,
        completed: 0,
        message: 'Moving to recycle bin',
      })
      await trashHostAuthorizedPath({
        context: job.mainAuthority.sourceExecutionContext, target: source, expectedIdentity,
        trash: absolutePath => shell.trashItem(absolutePath),
      })
      this.markPathOperationJobItemCompleted(jobId, job.sourcePath)
    } else {
      const total = await this.countFileSystemEntriesForJob(jobId, job.sourceAbsolutePath)
      this.updatePathOperationJob(jobId, { total, message: 'Deleting' })
      await this.deleteFileSystemEntryForJob(jobId, job.sourceAbsolutePath, job.sourcePath)
      this.assertPathOperationJobSucceeded(jobId)
    }

    this.assertPathOperationMutationAuthorityCurrent(job)
    const affectedPaths = this.projectCommittedMutation(diagnostics, 'resource-index', () => this.markResourceIndexPathDeleted({
      folderPath: job.workspacePath,
      absolutePath: job.sourceAbsolutePath,
      kind: job.kind,
    })) ?? []

    return {
      path: job.sourcePath,
      absolutePath: job.sourceAbsolutePath,
      kind: job.kind,
      operation: 'delete',
      permanent: job.permanent === true,
      ...(affectedPaths.length > 0 ? { affectedPaths } : {}),
      ...(recoveryRecord?.snapshotAvailable ? { recoveryId: recoveryRecord.id } : {}),
      ...(diagnostics.length ? { diagnostics } : {}),
    }
  }

  protected resolveRelocationCollision(
    folderPath: string,
    relocation: WorkspaceEntryRelocation,
    collisionStrategy: WorkspacePathCollisionStrategy,
  ): WorkspaceEntryRelocation {
    if (!existsSync(relocation.nextAbsolutePath)) {
      return relocation
    }

    if (collisionStrategy === 'replace') {
      return relocation
    }

    if (collisionStrategy !== 'dedupe') {
      throw new Error('Target entry already exists')
    }

    const nextAbsolutePath = this.resolveDedupedEntryAbsolutePath(
      relocation.targetParentAbsolutePath,
      path.basename(relocation.nextAbsolutePath),
    )
    const nextPath = path.relative(path.resolve(folderPath), nextAbsolutePath).replace(/\\/g, '/')

    return {
      ...relocation,
      nextPath,
      nextAbsolutePath,
      sameAbsolutePath: this.normalizeAbsolutePathForCompare(relocation.previousAbsolutePath) === this.normalizeAbsolutePathForCompare(nextAbsolutePath),
    }
  }

  protected replaceExistingWorkspaceEntryAuthorized(input: {
    folderPath: string
    relativePath: string
    context?: WorkspaceFileOperationContext | null
    executionContext: ToolExecutionContext
    target: ResolvedToolExecutionPath
    expectedIdentity: HostAuthorizedPathIdentity
    diagnostics: WorkspaceMutationDiagnostic[]
  }): WorkspacePathMutationAffectedEntry[] {
    const kind: WorkspacePathMutationKind = input.expectedIdentity.kind === 'directory'
      ? 'folder'
      : 'file'
    this.createFileRecoverySnapshot(
      input.folderPath,
      input.relativePath,
      kind === 'folder' ? 'delete' : 'write',
      input.context,
      undefined,
      input.executionContext,
      undefined,
      input.diagnostics,
    )
    removeHostAuthorizedPath({
      context: input.executionContext,
      target: input.target,
      expectedIdentity: input.expectedIdentity,
    })
    return this.projectCommittedMutation(input.diagnostics, 'resource-index', () => this.markResourceIndexPathDeleted({
      folderPath: input.folderPath,
      absolutePath: input.target.absolutePath,
      kind,
    })) ?? []
  }

  protected resolveDedupedEntryAbsolutePath(targetParentAbsolutePath: string, entryName: string): string {
    const extension = path.extname(entryName)
    const baseName = extension ? entryName.slice(0, -extension.length) : entryName

    let index = 0
    while (index < 10000) {
      const suffix = index === 0 ? ' copy' : ` copy ${index + 1}`
      const candidateName = `${baseName}${suffix}${extension}`
      const candidatePath = path.join(targetParentAbsolutePath, candidateName)
      if (!existsSync(candidatePath)) {
        return candidatePath
      }
      index += 1
    }

    throw new Error('Unable to create a unique copy name')
  }

  protected normalizeAbsolutePathForCompare(absolutePath: string): string {
    return workspacePlatform.absoluteKey(absolutePath)
  }

  protected isPathEqualOrDescendant(parentPath: string, candidatePath: string): boolean {
    return workspacePlatform.contains(parentPath, candidatePath)
  }

  protected resolveWorkspacePathCandidate(rootPath: string, relativePath: string): string {
    const resolvedRoot = path.resolve(rootPath)
    const normalizedRelativePath = this.normalizeRelativeEntryPath(relativePath)
    const absolutePath = path.resolve(resolvedRoot, normalizedRelativePath)
    const normalizedRoot = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`
    if (absolutePath !== resolvedRoot && !absolutePath.startsWith(normalizedRoot)) {
      throw new Error('Illegal path traversal attempt')
    }
    return absolutePath
  }

  protected listIndexedResourcesForPath(input: {
    folderPath: string
    absolutePath: string
    kind: 'file' | 'folder'
  }): SourceResourceRecord[] {
    const resourceIndexStore = getResourceIndexStore()
    if (input.kind === 'file') {
      const resource = resourceIndexStore.findSourceResourceByAbsolutePath(input.absolutePath)
      return resource ? [resource] : []
    }

    const projectPath = path.resolve(input.folderPath)
    return resourceIndexStore
      .listSourceResources({ projectPath, includeDeleted: false })
      .filter((resource) => this.isPathEqualOrDescendant(input.absolutePath, resource.absolutePath))
  }

  protected refreshSourceResourcePath(input: {
    resource: SourceResourceRecord
    folderPath: string
    absolutePath: string
    timestamp: string
  }): SourceResourceRecord {
    const projectPath = path.resolve(input.folderPath)
    const relativePath = path.relative(projectPath, input.absolutePath).replace(/\\/g, '/')
    const extension = path.extname(input.absolutePath).toLowerCase() || (input.resource.extension ?? null)
    let mimeType = input.resource.mimeType
    let kind = input.resource.kind
    let byteLength = input.resource.byteLength

    try {
      const stats = statSync(input.absolutePath)
      if (stats.isFile()) {
        const sample = this.readFileSample(input.absolutePath, Math.min(Math.max(stats.size, 1), 8192))
        mimeType = this.detectMimeType(relativePath, sample)
        kind = this.toSourceResourceKind(this.inferFileKind(mimeType), mimeType, extension)
        byteLength = stats.size
      }
    } catch {
      // Keep the previous metadata if the file disappears between mutation and index sync.
    }

    return {
      ...input.resource,
      projectPath,
      relativePath,
      absolutePath: input.absolutePath,
      kind,
      mimeType,
      extension,
      byteLength,
      updatedAt: input.timestamp,
      lastSeenAt: input.timestamp,
      deletedAt: null,
    }
  }

  protected migrateResourceIndexForPathChange(input: {
    folderPath: string
    previousAbsolutePath: string
    nextAbsolutePath: string
    kind: 'file' | 'folder'
  }): NonNullable<WorkspacePathMutationResult['affectedPaths']> {
    const resources = this.listIndexedResourcesForPath({
      folderPath: input.folderPath,
      absolutePath: input.previousAbsolutePath,
      kind: input.kind,
    })
    if (resources.length === 0) {
      return []
    }

    const resourceIndexStore = getResourceIndexStore()
    const timestamp = new Date().toISOString()
    return resources.map((resource) => {
      const nextAbsolutePath = input.kind === 'folder'
        ? path.join(input.nextAbsolutePath, path.relative(input.previousAbsolutePath, resource.absolutePath))
        : input.nextAbsolutePath
      const nextResource = this.refreshSourceResourcePath({
        resource,
        folderPath: input.folderPath,
        absolutePath: nextAbsolutePath,
        timestamp,
      })

      resourceIndexStore.upsertSourceResource(nextResource)
      return {
        path: nextResource.relativePath,
        absolutePath: nextResource.absolutePath,
        kind: 'file' as const,
        previousPath: resource.relativePath,
        previousAbsolutePath: resource.absolutePath,
      }
    })
  }

  protected copyResourceIndexForPathCopy(input: {
    folderPath: string
    previousAbsolutePath: string
    nextAbsolutePath: string
    kind: 'file' | 'folder'
  }): NonNullable<WorkspacePathMutationResult['affectedPaths']> {
    const resources = this.listIndexedResourcesForPath({
      folderPath: input.folderPath,
      absolutePath: input.previousAbsolutePath,
      kind: input.kind,
    })
    if (resources.length === 0) {
      return []
    }

    const resourceIndexStore = getResourceIndexStore()
    const projectPath = path.resolve(input.folderPath)
    const timestamp = new Date().toISOString()
    return resources.map((resource) => {
      const nextAbsolutePath = input.kind === 'folder'
        ? path.join(input.nextAbsolutePath, path.relative(input.previousAbsolutePath, resource.absolutePath))
        : input.nextAbsolutePath
      const refreshedResource = this.refreshSourceResourcePath({
        resource,
        folderPath: input.folderPath,
        absolutePath: nextAbsolutePath,
        timestamp,
      })
      const nextResource: SourceResourceRecord = {
        ...refreshedResource,
        resourceId: buildWorkspaceResourceId({
          projectPath,
          relativePath: refreshedResource.relativePath,
          absolutePath: refreshedResource.absolutePath,
          origin: 'workspace',
        }),
        workspaceId: refreshedResource.workspaceId ?? this.registryService.findWorkspaceIdByPath(projectPath),
        projectPath,
        origin: 'workspace',
        sourceOfTruth: 'workspace-file',
        createdAt: timestamp,
        updatedAt: timestamp,
        lastSeenAt: timestamp,
        deletedAt: null,
        metadata: {
          ...(refreshedResource.metadata ?? {}),
          copiedFromResourceId: resource.resourceId,
        },
      }

      resourceIndexStore.upsertSourceResource(nextResource)
      return {
        path: nextResource.relativePath,
        absolutePath: nextResource.absolutePath,
        kind: 'file' as const,
        previousPath: resource.relativePath,
        previousAbsolutePath: resource.absolutePath,
      }
    })
  }

  protected markResourceIndexPathDeleted(input: {
    folderPath: string
    absolutePath: string
    kind: 'file' | 'folder'
  }): NonNullable<WorkspacePathMutationResult['affectedPaths']> {
    const resources = this.listIndexedResourcesForPath(input)
    if (resources.length === 0) {
      return []
    }

    const resourceIndexStore = getResourceIndexStore()
    const timestamp = new Date().toISOString()
    return resources.map((resource) => {
      resourceIndexStore.markSourceResourceDeleted(resource.resourceId, timestamp)
      return {
        path: resource.relativePath,
        absolutePath: resource.absolutePath,
        kind: 'file' as const,
      }
    })
  }

  protected resolveWorkspacePath(rootPath: string, relativePath: string): string {
    const absolutePath = this.resolveWorkspacePathCandidate(rootPath, relativePath)
    if (!existsSync(absolutePath)) {
      throw new Error('File does not exist')
    }
    return absolutePath
  }

  protected readFileSample(absolutePath: string, maxBytes: number): Buffer {
    return this.fileCodec.readFileSample(absolutePath, maxBytes)
  }

  protected detectMimeType(relativePath: string, sample: Buffer): string {
    return this.fileCodec.detectMimeType(relativePath, sample)
  }

  protected inferFileKind(mimeType: string): WorkspaceFileContent['kind'] {
    return this.fileCodec.inferFileKind(mimeType)
  }

  protected encodeWorkspaceText(
    content: string,
    encoding: string,
    encodingSource: WorkspaceFileContent['encodingSource'],
  ): Buffer | null {
    return this.fileCodec.encodeWorkspaceText(content, encoding, encodingSource)
  }

}
