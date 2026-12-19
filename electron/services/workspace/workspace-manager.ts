// SPDX-License-Identifier: MPL-2.0
/**
 * WorkspaceManager — 工作区管理服务
 *
 * 提供文件夹选择（系统对话框）、Git 仓库检测、分支操作、工作区持久化。
 */

import { shell, type BrowserWindow } from 'electron'
import { existsSync, mkdirSync, promises as fsPromises, renameSync, statSync } from 'fs'
import path from 'path'
import { SELECTION_AI_RUNS_PATH } from '@shared/selection-ai/selectionAiPersistedRun'
import { buildWorkspaceResourceId } from './resources/resource-identity'
import type { ResolvedToolExecutionPath, ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { captureChatFileAttachmentAuthorized, getChatFileMetadataAuthorized, retainChatFileAttachmentAuthorized } from './files/chat-file-attachment'
import { withCheckedHostReadableFile, withCheckedHostReadableFileAsync } from '../sandbox/filesystem/host-authorized-file-read'
import { hostReadableFileRevision } from '../sandbox/filesystem/host-authorized-file-mutation'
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
  type WorkspaceMediaBatchSource,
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
import { WorkspaceManagerRecoveryOperations } from './workspace-manager-recovery-operations'

export type {
  GitInfo,
  GitStatus,
  WorkspaceEntry,
} from './registry/workspace-registry-service'
export type {
  WorkspaceChangedFile,
  WorkspaceFileDiff,
} from './explorer/workspace-explorer-service'
export type {
  WorkspaceExternalImportMainStartParams,
  WorkspacePathOperationMainAuthority,
  WorkspacePathOperationRequestOwner,
} from './files/workspace-path-operation-authority'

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

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// WorkspaceManager
// ---------------------------------------------------------------------------

export class WorkspaceManager extends WorkspaceManagerRecoveryOperations {
  async selectFolder(parentWindow: BrowserWindow | null): Promise<string | null> {
    return this.registryService.selectFolder(parentWindow)
  }

  /** 检测文件夹的 git 信息 */
  async detectGitInfo(folderPath: string): Promise<GitInfo> {
    return this.registryService.detectGitInfo(folderPath)
  }

  /** 获取分支列表 */
  async getBranches(folderPath: string): Promise<string[]> {
    return this.registryService.getBranches(folderPath)
  }

  /** 切换分支 */
  async switchBranch(folderPath: string, branch: string): Promise<{ success: boolean; message: string }> {
    return this.registryService.switchBranch(folderPath, branch)
  }

  async createBranch(folderPath: string, branch: string): Promise<{ success: boolean; message: string }> {
    return this.registryService.createBranch(folderPath, branch)
  }

  async ensureSessionWorktree(
    folderPath: string,
    sessionId: string,
    workspaceId?: string | null,
  ): Promise<{
    created: boolean
    workspace: WorkspaceEntry & GitStatus
  }> {
    return this.registryService.ensureSessionWorktree(folderPath, sessionId, workspaceId)
  }

  /** 从 config-store 加载工作区列表 */
  loadWorkspaces(): WorkspaceEntry[] {
    return this.registryService.loadWorkspaces()
  }

  findWorkspaceIdByPath(workspacePath: string): string | null {
    return this.registryService.findWorkspaceIdByPath(workspacePath)
  }

  ensureDefaultLocalWorkspace(options?: { force?: boolean }): WorkspaceEntry | null {
    return this.registryService.ensureDefaultLocalWorkspace(options)
  }

  getDefaultLocalSpaceInfo() {
    return this.registryService.getDefaultLocalSpaceInfo()
  }

  updateDefaultLocalSpace(input: Partial<LocalSpaceConfig>) {
    return this.registryService.updateDefaultLocalSpace(input)
  }

  resolveWorkspaceWorkContext(workspace: WorkspaceEntry): SessionWorkContext {
    return this.registryService.resolveWorkspaceWorkContext(workspace)
  }

  /** 保存工作区列表到 config-store */
  saveWorkspaces(workspaces: WorkspaceEntry[]): void {
    return this.registryService.saveWorkspaces(workspaces)
  }

  loadFileEditorPreferences(): FileEditorPreferences {
    return this.registryService.loadFileEditorPreferences()
  }

  saveFileEditorPreferences(preferences: FileEditorPreferences): FileEditorPreferences {
    return this.registryService.saveFileEditorPreferences(preferences)
  }

  loadFileExplorerExpandedPaths(workspacePath: string): string[] {
    return this.registryService.loadFileExplorerExpandedPaths(workspacePath)
  }

  saveFileExplorerExpandedPaths(workspacePath: string, expandedPaths: string[]): string[] {
    return this.registryService.saveFileExplorerExpandedPaths(workspacePath, expandedPaths)
  }

  loadFileExplorerPinnedPaths(workspacePath: string): string[] {
    return this.registryService.loadFileExplorerPinnedPaths(workspacePath)
  }

  saveFileExplorerPinnedPaths(workspacePath: string, pinnedPaths: string[]): string[] {
    return this.registryService.saveFileExplorerPinnedPaths(workspacePath, pinnedPaths)
  }

  /** 获取仓库状态 */
  async getStatus(folderPath: string): Promise<GitStatus> {
    return this.registryService.getStatus(folderPath)
  }

  listFiles(folderPath: string, maxDepth = this.explorerService.defaultFileTreeMaxDepth): WorkspaceFileNode[] {
    return this.explorerService.listFiles(folderPath, maxDepth)
  }

  listDirectory(folderPath: string, relativePath = ''): WorkspaceFileNode[] {
    return this.explorerService.listDirectory(folderPath, relativePath)
  }

  readFile(folderPath: string, relativePath: string): WorkspaceFileContent {
    return this.fileCodec.readFile(folderPath, relativePath,
      this.normalizeRelativeEntryPath(relativePath) === SELECTION_AI_RUNS_PATH)
  }

  readFileAuthorized(
    context: ToolExecutionContext,
    target: ResolvedToolExecutionPath,
    fullText = false,
    revision?: string,
  ): WorkspaceFileContent {
    const expectedIdentity = captureHostReadableFileIdentity({ context, target })
    if (revision && hostReadableFileRevision(expectedIdentity) !== revision) throw new Error('workspace_file_revision_changed')
    return withCheckedHostReadableFile({ context, target, expectedIdentity, read: ({ descriptor }) => this.readFileSnapshotFromDescriptor({
      descriptor, absolutePath: target.absolutePath, relativePath: target.scopeRelativePath, fullText,
    }).file })
  }

  getChatFileMetadataAuthorized(context: ToolExecutionContext, target: ResolvedToolExecutionPath) {
    return getChatFileMetadataAuthorized({ context, target, codec: this.fileCodec })
  }

  captureChatFileAttachmentAuthorized(context: ToolExecutionContext, target: ResolvedToolExecutionPath, retainOriginal = false) {
    const input = { context, target, codec: this.fileCodec }
    return retainOriginal ? retainChatFileAttachmentAuthorized(input) : captureChatFileAttachmentAuthorized(input)
  }

  readTextFileWindowAuthorized(
    context: ToolExecutionContext,
    target: ResolvedToolExecutionPath,
    options?: { startLine?: number; maxLines?: number },
  ): Promise<WorkspaceTextFileWindow> {
    const expectedIdentity = captureHostReadableFileIdentity({ context, target })
    return withCheckedHostReadableFileAsync({
      context,
      target,
      expectedIdentity,
      read: ({ descriptor }) => this.readTextFileWindowFromDescriptor({
        descriptor,
        absolutePath: target.absolutePath,
        relativePath: target.scopeRelativePath,
        options,
      }),
    })
  }

  /**
   * Decode a file exclusively through an already-authorized descriptor. No
   * target bytes or metadata are fetched again through the pathname.
   */
  readFileSnapshotFromDescriptor(input: {
    descriptor: number
    absolutePath: string
    relativePath: string
    fullText?: boolean
  }): { file: WorkspaceFileContent; rawBuffer?: Buffer } {
    return this.fileCodec.readFileSnapshotFromDescriptor({
      ...input,
      fullText: input.fullText === true || this.normalizeRelativeEntryPath(input.relativePath) === SELECTION_AI_RUNS_PATH,
    })
  }

  async readTextFileWindow(
    folderPath: string,
    relativePath: string,
    options?: { startLine?: number; maxLines?: number },
  ): Promise<WorkspaceTextFileWindow> {
    return this.fileCodec.readTextFileWindow(folderPath, relativePath, options)
  }

  async readTextFileWindowFromDescriptor(input: {
    descriptor: number
    absolutePath: string
    relativePath: string
    options?: { startLine?: number; maxLines?: number }
  }): Promise<WorkspaceTextFileWindow> {
    return this.fileCodec.readTextFileWindowFromDescriptor(input)
  }

  async searchTextFile(
    folderPath: string,
    relativePath: string,
    query: string,
    options?: { maxMatches?: number },
  ): Promise<WorkspaceTextSearchResult> {
    return this.fileCodec.searchTextFile(folderPath, relativePath, query, options)
  }

  searchTextFileAuthorized(
    context: ToolExecutionContext,
    target: ResolvedToolExecutionPath,
    query: string,
    options?: { maxMatches?: number },
  ): Promise<WorkspaceTextSearchResult> {
    const expectedIdentity = captureHostReadableFileIdentity({ context, target })
    return withCheckedHostReadableFileAsync({
      context,
      target,
      expectedIdentity,
      read: ({ descriptor }) => this.fileCodec.searchTextFileFromDescriptor({
        descriptor,
        absolutePath: target.absolutePath,
        relativePath: target.scopeRelativePath,
        query,
        options,
      }),
    })
  }

  authorizeMediaSource(
    context: ToolExecutionContext,
    target: ResolvedToolExecutionPath,
    signal?: AbortSignal,
  ): WorkspaceMediaAuthorizedSource {
    return this.mediaOperations.authorizeSource(context, target, signal)
  }

  async probeMediaFile(
    folderPath: string,
    relativePath: string,
    source: WorkspaceMediaAuthorizedSource,
  ): Promise<WorkspaceMediaDiagnostics | null> {
    return this.mediaOperations.probeMediaFile(folderPath, relativePath, source)
  }

  editWorkspaceMediaCopy(folderPath: string, source: WorkspaceMediaAuthorizedSource, edit: import('@shared/workspace/mediaEdit').WorkspaceMediaEdit) {
    return this.mediaOperations.editCopy(folderPath, source, edit)
  }

  async transcodeMediaCompatibleCopy(
    folderPath: string,
    relativePath: string,
    options: {
      source: WorkspaceMediaAuthorizedSource
      outputContext?: ToolExecutionContext
    },
  ): Promise<WorkspaceMediaTranscodeResult> {
    return this.mediaOperations.transcodeMediaCompatibleCopy(folderPath, relativePath, options)
  }

  async ensureMediaCompatible(
    folderPath: string,
    relativePath: string,
    options: {
      source: WorkspaceMediaAuthorizedSource
      dryRun?: boolean
      outputContext?: ToolExecutionContext
    },
  ): Promise<WorkspaceMediaCompatibilityResult> {
    return this.mediaOperations.ensureMediaCompatible(folderPath, relativePath, options)
  }

  async transcribeMedia(
    folderPath: string,
    relativePath: string,
    options: {
      source: WorkspaceMediaAuthorizedSource
      requestedBy?: ExtractionRequestedBy
      profile?: Extract<WorkspaceTextExtractionProfile, 'basic' | 'timed'>
      outputWorkspacePath?: string
      outputContext?: ToolExecutionContext
    },
  ): Promise<WorkspaceTextExtractionResult> {
    return this.mediaOperations.transcribeMedia(folderPath, relativePath, options)
  }

  async extractOcrText(
    folderPath: string,
    relativePath: string,
    options: {
      source: WorkspaceMediaAuthorizedSource
      requestedBy?: ExtractionRequestedBy
      profile?: Extract<WorkspaceTextExtractionProfile, 'basic' | 'advanced'>
      outputWorkspacePath?: string
      outputContext?: ToolExecutionContext
    },
  ): Promise<WorkspaceTextExtractionResult> {
    return this.mediaOperations.extractOcrText(folderPath, relativePath, options)
  }

  async extractKeyframes(
    folderPath: string,
    relativePath: string,
    options: {
      source: WorkspaceMediaAuthorizedSource
      requestedBy?: ExtractionRequestedBy
      mode?: WorkspaceKeyframeMode
      intervalSeconds?: number
      outputWorkspacePath?: string
      outputContext?: ToolExecutionContext
    },
  ): Promise<WorkspaceKeyframeExtractionResult> {
    return this.mediaOperations.extractKeyframes(folderPath, relativePath, options)
  }

  async convertDocumentStructure(
    folderPath: string,
    relativePath: string,
    options: {
      source: WorkspaceMediaAuthorizedSource
      requestedBy?: ExtractionRequestedBy
      outputWorkspacePath?: string
      outputContext?: ToolExecutionContext
    },
  ): Promise<WorkspaceDocumentStructureResult> {
    return this.mediaOperations.convertDocumentStructure(folderPath, relativePath, options)
  }

  async batchProcessResources(
    folderPath: string,
    sources: readonly WorkspaceMediaBatchSource[],
    operation: WorkspaceBatchOperation,
    options: {
      signal?: AbortSignal
      requestedBy?: ExtractionRequestedBy
      keyframeMode?: WorkspaceKeyframeMode
      intervalSeconds?: number
      outputWorkspacePath?: string
      outputContext?: ToolExecutionContext
    },
  ): Promise<WorkspaceBatchProcessResult> {
    return this.mediaOperations.batchProcessResources(folderPath, sources, operation, options)
  }

  getResourceIndexSnapshot(folderPath: string, relativePath: string): WorkspaceResourceIndexSnapshot {
    const absolutePath = this.resolveWorkspacePath(folderPath, relativePath)
    const stats = statSync(absolutePath)
    if (!stats.isFile()) {
      throw new Error('目标不是文件')
    }

    const sample = this.readFileSample(absolutePath, Math.min(Math.max(stats.size, 1), 8192))
    const mimeType = this.detectMimeType(relativePath, sample)
    const kind = this.inferFileKind(mimeType)
    const resourceId = this.upsertWorkspaceSourceResource(
      folderPath,
      relativePath,
      absolutePath,
      mimeType,
      kind,
      stats.size,
    )
    const resourceIndexStore = getResourceIndexStore()
    const resource = resourceIndexStore.getSourceResource(resourceId)
    if (!resource) {
      throw new Error('Resource index record is missing')
    }

    return {
      resource,
      derivedArtifacts: resourceIndexStore.listDerivedArtifacts({ resourceId }),
      extractionJobs: resourceIndexStore.listExtractionJobs({ resourceId, limit: 12 }),
      usages: resourceIndexStore.listResourceUsages({ resourceId }).map((usage) => {
        if (usage.ownerType !== 'plan' && usage.ownerType !== 'plan-block') {
          return usage
        }

        const target = describePlanUsageTarget(usage.ownerId, usage.blockId)
        return {
          ...usage,
          ...(target?.ownerTitle ? { ownerTitle: target.ownerTitle } : {}),
          ...(target?.blockSummary ? { blockSummary: target.blockSummary } : {}),
        }
      }),
    }
  }

  async getFileDiff(folderPath: string, relativePath: string): Promise<WorkspaceFileDiff> {
    return this.explorerService.getFileDiff(folderPath, relativePath)
  }

  async listChangedFiles(folderPath: string): Promise<WorkspaceChangedFile[]> {
    return this.explorerService.listChangedFiles(folderPath)
  }

}
