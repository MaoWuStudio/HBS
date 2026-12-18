// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'crypto'
import { dialog, type BrowserWindow } from 'electron'
import fs, { existsSync, mkdirSync } from 'fs'
import path from 'path'

import type { FileEditorPreferences } from '@shared/workspace/workspaceFiles'
import type {
  LocalSpaceConfig,
  SessionWorkContext,
} from '@shared/workspace/workContext'
import { isTransientWorkspacePath } from '@shared/workspace/workspacePathGuards'
import { resolveWorkspaceWorkContext } from './workspace-work-context'
import { describeDefaultLocalSpace, ensureDefaultLocalSpace } from '../local-space/local-space'
import { WorkspaceFilePreferencesStore } from '../preferences/file-preferences-store'
import { isUntrackedWorkspaceGeneratedFile } from '../sidecars/workspace-generated-files'
import { pruneWorkspaceIdsFromCollections } from './workspace-collections'
import {
  loadConfig,
  removePlanProjectPathHistoryEntry,
  savePlanProjectPath,
  updateConfig,
} from '../../config/config-store'
import { DEFAULT_LOCAL_WORKSPACE_ID } from '@shared/workspace/workspaceConstants'
import { getWorktreeLifecyclePort } from './worktree-lifecycle-port'
import {
  assertWorkspaceGitMutationConfigurationSafe,
  createSessionWorktreeCoordinates,
  isWorkspaceGitNotRepository,
  runWorkspaceGit,
} from './workspace-git-process'

export interface GitInfo {
  isGitRepo: boolean
  branch?: string
  repoName?: string
}

export interface GitStatus {
  workspaceAvailability?: 'available' | 'offline'
  workspaceUnavailableReason?: 'workspace_path_unavailable'
  gitStatusError?: string
  isGitRepo: boolean
  branch?: string
  hasChanges: boolean
  changedFiles: number
  stagedFiles: number
  ahead: number
  behind: number
}

export interface WorkspaceEntry {
  id: string
  name: string
  path: string
  branch: string
  kind?: 'main' | 'worktree'
  basePath?: string
  baseWorkspaceId?: string | null
  sessionId?: string | null
}

export interface WorkspaceFolderSelection extends GitStatus {
  path: string
  repoName?: string
}

export type RegisteredWorkspaceSelection = WorkspaceEntry & Omit<GitStatus, 'branch'>

/** Held only in Main; the closures retain the native picker directory identity. */
export interface MainWorkspaceDirectorySelection {
  readonly directory: WorkspaceFolderSelection
  assertCurrent(): void
  resolveRegistration(workspaces: readonly WorkspaceEntry[], options?: { preserveExisting?: boolean }): WorkspaceEntry
}

export interface WorkspaceRegistryServiceHost {
  normalizeFilesystemPathForComparison(value: string): string
}

function isMissingFilesystemPathError(error: unknown): boolean {
  const code = error && typeof error === 'object' && 'code' in error
    ? (error as { code?: unknown }).code
    : undefined
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function directoryExistsOrThrow(folderPath: string): boolean {
  try {
    return fs.statSync(folderPath).isDirectory()
  } catch (error) {
    if (isMissingFilesystemPathError(error)) {
      return false
    }
    throw error
  }
}

export class WorkspaceRegistryService {
  // Local git commands run without an artificial wall-clock self-destruct timeout.
  private readonly filePreferencesStore = new WorkspaceFilePreferencesStore()
  private readonly gitStatusRequests = new Map<string, Promise<GitStatus>>()
  private registryMutation: Promise<void> = Promise.resolve()

  constructor(private readonly host: WorkspaceRegistryServiceHost) {}

  private normalizeWorkspaceEntryPath(workspacePath: string | null | undefined): string {
    const normalized = workspacePath?.trim()
    return normalized ? this.host.normalizeFilesystemPathForComparison(normalized) : ''
  }

  private isTransientWorkspaceEntry(workspace: WorkspaceEntry): boolean {
    return !workspace.path?.trim() || isTransientWorkspacePath(workspace.path)
  }

  private normalizeWorkspaceEntries(workspaces: WorkspaceEntry[] | null | undefined): WorkspaceEntry[] {
    if (!Array.isArray(workspaces)) {
      return []
    }

    const seenPaths = new Set<string>()
    const normalized: WorkspaceEntry[] = []
    for (const workspace of workspaces) {
      if (!workspace?.path || this.isTransientWorkspaceEntry(workspace)) {
        continue
      }

      const pathKey = this.normalizeWorkspaceEntryPath(workspace.path)
      if (!pathKey || seenPaths.has(pathKey)) {
        continue
      }

      seenPaths.add(pathKey)
      normalized.push(workspace)
    }
    return normalized
  }

  findWorkspaceIdByPath(workspacePath: string): string | null {
    const targetPath = this.normalizeWorkspaceEntryPath(workspacePath)
    if (!targetPath) {
      return null
    }

    return this.loadWorkspaces().find((workspace) => (
      this.normalizeWorkspaceEntryPath(workspace.path) === targetPath
    ))?.id ?? null
  }

  async selectFolder(parentWindow: BrowserWindow | null): Promise<string | null> {
    const opts: Electron.OpenDialogOptions = {
      properties: ['openDirectory'],
      title: '选择工作区文件夹',
    }

    const result = parentWindow
      ? await dialog.showOpenDialog(parentWindow, opts)
      : await dialog.showOpenDialog(opts)

    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0]
  }

  async selectFolderDetails(parentWindow: BrowserWindow | null): Promise<WorkspaceFolderSelection | null> {
    const selectedPath = await this.selectFolder(parentWindow)
    if (!selectedPath) return null
    const inspected = await this.inspectSelectedDirectory(selectedPath)
    return inspected.selection
  }

  async selectAndRegisterWorkspace(
    parentWindow: BrowserWindow | null,
  ): Promise<RegisteredWorkspaceSelection | null> {
    const selected = await this.selectDirectoryForRegistration(parentWindow)
    if (!selected) return null
    return this.commitRegisteredDirectorySelection(selected)
  }

  async registerDroppedWorkspace(
    selectedPath: string,
  ): Promise<RegisteredWorkspaceSelection | null> {
    const selected = await this.inspectDirectoryPathForRegistration(selectedPath)
    if (!selected) return null
    return this.commitRegisteredDirectorySelection(selected)
  }

  private commitRegisteredDirectorySelection(
    selected: MainWorkspaceDirectorySelection,
  ): Promise<RegisteredWorkspaceSelection> {
    return this.enqueueRegistryMutation(async () => {
      const workspaces = this.loadWorkspaces()
      const workspace = selected.resolveRegistration(workspaces)
      const nextWorkspaces = workspaces.some((candidate) => candidate.id === workspace.id)
        ? workspaces.map((candidate) => candidate.id === workspace.id ? workspace : candidate)
        : [...workspaces, workspace]
      selected.assertCurrent()
      this.saveWorkspaces(nextWorkspaces)
      return {
        ...workspace,
        isGitRepo: selected.directory.isGitRepo,
        hasChanges: selected.directory.hasChanges,
        changedFiles: selected.directory.changedFiles,
        stagedFiles: selected.directory.stagedFiles,
        ahead: selected.directory.ahead,
        behind: selected.directory.behind,
        ...(selected.directory.gitStatusError ? { gitStatusError: selected.directory.gitStatusError } : {}),
      }
    })
  }

  async selectDirectoryForRegistration(parentWindow: BrowserWindow | null): Promise<MainWorkspaceDirectorySelection | null> {
    const selectedPath = await this.selectFolder(parentWindow)
    if (!selectedPath) return null
    return this.inspectDirectoryPathForRegistration(selectedPath, { requireDirectory: true })
  }

  async inspectDirectoryPathForRegistration(
    selectedPath: string,
    options?: { requireDirectory?: boolean },
  ): Promise<MainWorkspaceDirectorySelection | null> {
    const trimmed = selectedPath.trim()
    if (!trimmed) return null
    if (!options?.requireDirectory) {
      try {
        const stat = fs.lstatSync(path.resolve(trimmed))
        if (!stat.isDirectory() && !stat.isSymbolicLink()) return null
      } catch (error) {
        if (isMissingFilesystemPathError(error)) return null
        throw error
      }
    }
    const inspected = await this.inspectSelectedDirectory(trimmed)
    const assertCurrent = () => this.assertDirectorySnapshotUnchanged(inspected.snapshot)
    return Object.freeze({
      directory: Object.freeze(inspected.selection),
      assertCurrent,
      resolveRegistration: (workspaces: readonly WorkspaceEntry[], options?: { preserveExisting?: boolean }) => {
        assertCurrent()
        const matches = workspaces.filter((workspace) => this.normalizeWorkspaceEntryPath(workspace.path) === this.normalizeWorkspaceEntryPath(inspected.selection.path))
        if (matches.length > 1) throw new Error('workspace_registry_canonical_path_ambiguous')
        const existing = matches[0]
        if (existing && options?.preserveExisting) return existing
        return { ...existing, id: existing?.id ?? `ws-${randomUUID()}`, name: existing?.name || inspected.selection.repoName || (path.basename(inspected.selection.path) || inspected.selection.path), path: inspected.selection.path, branch: inspected.selection.branch ?? (inspected.selection.gitStatusError ? existing?.branch : undefined) ?? '' }
      },
    })
  }

  async detectGitInfo(folderPath: string): Promise<GitInfo> {
    if (!directoryExistsOrThrow(folderPath)) {
      return { isGitRepo: false }
    }

    // 检测是否是 git 仓库
    const isGit = await this.git(folderPath, ['rev-parse', '--is-inside-work-tree'])
    if (isGit.exitCode !== 0) {
      if (isWorkspaceGitNotRepository(isGit)) return { isGitRepo: false }
      throw new Error(isGit.stderr.trim() || isGit.stdout.trim() || `Git exited with code ${isGit.exitCode}`)
    }

    // 获取当前分支
    const branchResult = await this.git(folderPath, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
    const branch = branchResult.exitCode === 0 ? branchResult.stdout.trim() : undefined

    // 获取仓库名（从 remote origin 推导，或用文件夹名）
    let repoName: string | undefined
    const remoteResult = await this.git(folderPath, ['remote', 'get-url', 'origin'])
    if (remoteResult.exitCode === 0) {
      repoName = this.parseRepoName(remoteResult.stdout.trim())
    }
    if (!repoName) {
      repoName = path.basename(folderPath) || folderPath
    }

    return { isGitRepo: true, branch, repoName }
  }

  async getBranches(folderPath: string): Promise<string[]> {
    const result = await this.git(folderPath, ['branch', '--list', '--format=%(refname:short)'])
    if (result.exitCode !== 0) {
      if (isWorkspaceGitNotRepository(result)) return []
      throw new Error(result.stderr.trim() || result.stdout.trim() || `Git exited with code ${result.exitCode}`)
    }
    return result.stdout
      .split('\n')
      .map((b) => b.trim())
      .filter(Boolean)
  }

  async switchBranch(folderPath: string, branch: string): Promise<{ success: boolean; message: string }> {
    const snapshot = this.captureDirectorySnapshot(folderPath)
    const normalizedBranch = branch.trim()
    if (
      !normalizedBranch
      || normalizedBranch !== branch
      || normalizedBranch.length > 512
      || normalizedBranch.startsWith('-')
      || /[\u0000-\u001f\u007f]/u.test(normalizedBranch)
    ) {
      throw new Error('workspace_branch_invalid')
    }
    const branches = await this.getBranches(snapshot.canonicalPath)
    if (!branches.includes(normalizedBranch)) {
      throw new Error('workspace_branch_not_listed')
    }
    this.assertDirectorySnapshotUnchanged(snapshot)
    // Like branch creation, this explicit action uses the user's Git hooks and filters.
    const result = await runWorkspaceGit(snapshot.canonicalPath, ['checkout', normalizedBranch], { configuration: 'user-action' })
    this.assertDirectorySnapshotUnchanged(snapshot)
    if (result.exitCode === 0) {
      return { success: true, message: `已切换到分支 ${normalizedBranch}` }
    }
    const errMsg = result.stderr.trim() || result.stdout.trim() || '切换分支失败'
    return { success: false, message: errMsg }
  }

  /** Explicit user action: Git validates the branch name and preserves local edits. */
  async createBranch(folderPath: string, branch: string): Promise<{ success: boolean; message: string }> {
    const snapshot = this.captureDirectorySnapshot(folderPath)
    if (!branch || branch !== branch.trim() || branch.startsWith('-') || /[\u0000-\u001f\u007f]/u.test(branch)) throw new Error('workspace_branch_invalid')
    const valid = await runWorkspaceGit(snapshot.canonicalPath, ['check-ref-format', '--branch', branch], { configuration: 'user-action' })
    if (valid.exitCode !== 0) return { success: false, message: valid.stderr.trim() || valid.stdout.trim() || '分支名称无效' }
    this.assertDirectorySnapshotUnchanged(snapshot)
    const result = await runWorkspaceGit(snapshot.canonicalPath, ['switch', '-c', branch], { configuration: 'user-action' })
    this.assertDirectorySnapshotUnchanged(snapshot)
    return { success: result.exitCode === 0, message: result.exitCode === 0 ? `已创建并切换到分支 ${branch}` : result.stderr.trim() || result.stdout.trim() || '创建分支失败' }
  }

  async ensureSessionWorktree(
    folderPath: string,
    sessionId: string,
    workspaceId?: string | null,
  ): Promise<{
    created: boolean
    workspace: WorkspaceEntry & GitStatus
  }> {
    const lifecycle = getWorktreeLifecyclePort()
    if (lifecycle) return lifecycle.ensureSessionWorktree(folderPath, sessionId, workspaceId)
    return this.enqueueRegistryMutation(async () => {
      const sourceSnapshot = this.captureDirectorySnapshot(folderPath)
      const repoContext = await this.resolveRepoContext(sourceSnapshot.canonicalPath)
      const repoName = repoContext.repoName ?? path.basename(repoContext.baseRoot)
      const coordinates = createSessionWorktreeCoordinates({
        repositoryIdentityPath: repoContext.commonDir,
        repoName,
        sessionId,
        baseWorkspaceId: workspaceId,
      })
      const localSpace = ensureDefaultLocalSpace({ config: loadConfig().localSpace })
      const localSpaceSnapshot = this.captureDirectorySnapshot(localSpace.paths.workspacesPath)
      const worktreeRoot = path.join(
        localSpaceSnapshot.canonicalPath,
        '.hongbaoshu-worktrees',
        coordinates.repositoryDirectoryName,
      )
      const targetPath = path.join(worktreeRoot, coordinates.sessionDirectoryName)

      mkdirSync(worktreeRoot, { recursive: true })
      const worktreeRootSnapshot = this.captureDirectorySnapshot(worktreeRoot)
      const relativeWorktreeRoot = path.relative(
        localSpaceSnapshot.canonicalPath,
        worktreeRootSnapshot.canonicalPath,
      )
      if (
        relativeWorktreeRoot === ''
        || relativeWorktreeRoot.startsWith('..')
        || path.isAbsolute(relativeWorktreeRoot)
      ) {
        throw new Error('workspace_session_worktree_root_invalid')
      }

      if (existsSync(targetPath)) {
        const targetSnapshot = this.captureDirectorySnapshot(targetPath)
        const existingContext = await this.resolveRepoContext(targetSnapshot.canonicalPath)
        const status = await this.getStatus(targetSnapshot.canonicalPath)
        const gitInfo = await this.detectGitInfo(targetSnapshot.canonicalPath)
        if (
          this.normalizeWorkspaceEntryPath(existingContext.commonDir)
            !== this.normalizeWorkspaceEntryPath(repoContext.commonDir)
          || (status.branch ?? gitInfo.branch) !== coordinates.branch
        ) {
          throw new Error('workspace_session_worktree_path_collision')
        }
        return {
          created: false,
          workspace: {
            id: coordinates.workspaceId,
            name: `${repoName} · worktree`,
            path: targetSnapshot.canonicalPath,
            branch: coordinates.branch,
            kind: 'worktree',
            basePath: repoContext.baseRoot,
            baseWorkspaceId: workspaceId ?? null,
            sessionId,
            ...status,
          },
        }
      }

      await assertWorkspaceGitMutationConfigurationSafe(
        (cwd, args) => this.git(cwd, args),
        repoContext.baseRoot,
      )
      this.assertDirectorySnapshotUnchanged(sourceSnapshot)
      this.assertDirectorySnapshotUnchanged(localSpaceSnapshot)
      this.assertDirectorySnapshotUnchanged(worktreeRootSnapshot)
      const branchRef = `refs/heads/${coordinates.branch}`
      const branchExists = await this.git(repoContext.baseRoot, [
        'show-ref',
        '--verify',
        '--quiet',
        branchRef,
      ])
      const addArgs = branchExists.exitCode === 0
        ? ['worktree', 'add', targetPath, coordinates.branch]
        : ['worktree', 'add', '-b', coordinates.branch, targetPath, 'HEAD']
      const addResult = await this.git(repoContext.baseRoot, addArgs)
      if (addResult.exitCode !== 0) {
        const errMsg = addResult.stderr.trim() || addResult.stdout.trim() || '创建 worktree 失败'
        throw new Error(errMsg)
      }

      const targetSnapshot = this.captureDirectorySnapshot(targetPath)
      const createdContext = await this.resolveRepoContext(targetSnapshot.canonicalPath)
      const status = await this.getStatus(targetSnapshot.canonicalPath)
      const gitInfo = await this.detectGitInfo(targetSnapshot.canonicalPath)
      if (
        this.normalizeWorkspaceEntryPath(createdContext.commonDir)
          !== this.normalizeWorkspaceEntryPath(repoContext.commonDir)
        || (status.branch ?? gitInfo.branch) !== coordinates.branch
      ) {
        throw new Error('workspace_session_worktree_identity_mismatch')
      }

      return {
        created: true,
        workspace: {
          id: coordinates.workspaceId,
          name: `${repoName} · worktree`,
          path: targetSnapshot.canonicalPath,
          branch: coordinates.branch,
          kind: 'worktree',
          basePath: repoContext.baseRoot,
          baseWorkspaceId: workspaceId ?? null,
          sessionId,
          ...status,
        },
      }
    })
  }

  loadWorkspaces(): WorkspaceEntry[] {
    return this.normalizeWorkspaceEntries(loadConfig(['workspaces']).workspaces)
  }

  activateWorkspace(workspaceId: string | null): WorkspaceEntry | null {
    if (workspaceId === null) {
      savePlanProjectPath(null)
      return null
    }
    const normalizedId = this.normalizeWorkspaceId(workspaceId)
    const matches = this.loadWorkspaces().filter((workspace) => workspace.id === normalizedId)
    if (matches.length !== 1) {
      throw new Error(matches.length > 1
        ? 'workspace_registry_id_ambiguous'
        : 'workspace_registry_id_not_found')
    }
    const workspace = matches[0]
    const snapshot = this.captureDirectorySnapshot(workspace.path)
    savePlanProjectPath(snapshot.canonicalPath)
    return { ...workspace, path: snapshot.canonicalPath }
  }

  async removeWorkspace(workspaceId: string): Promise<WorkspaceEntry[]> {
    const normalizedId = this.normalizeWorkspaceId(workspaceId)
    if (normalizedId === DEFAULT_LOCAL_WORKSPACE_ID) {
      throw new Error('workspace_default_local_remove_requires_local_space_control')
    }
    return this.enqueueRegistryMutation(async () => {
      const workspaces = this.loadWorkspaces()
      const matches = workspaces.filter((workspace) => workspace.id === normalizedId)
      if (matches.length !== 1) {
        throw new Error(matches.length > 1
          ? 'workspace_registry_id_ambiguous'
          : 'workspace_registry_id_not_found')
      }
      const removed = matches[0]
      const nextWorkspaces = workspaces.filter((workspace) => workspace.id !== normalizedId)
      this.saveWorkspaces(nextWorkspaces)
      try {
        pruneWorkspaceIdsFromCollections([normalizedId])
      } catch {
        // Unreadable or future-version workspaceCollections must not block removing a registered workspace.
      }
      removePlanProjectPathHistoryEntry(removed.path)
      return nextWorkspaces
    })
  }

  ensureDefaultLocalWorkspace(options?: { force?: boolean }): WorkspaceEntry | null {
    const config = loadConfig()
    if (config.localSpace?.defaultWorkspaceHidden && !options?.force) {
      return null
    }

    if (options?.force && config.localSpace?.defaultWorkspaceHidden) {
      updateConfig({
        localSpace: {
          ...(config.localSpace ?? {}),
          defaultWorkspaceHidden: false,
        },
      })
    }

    const ensured = ensureDefaultLocalSpace({ config: config.localSpace })
    const workspaces = this.loadWorkspaces()
    const normalizedDefaultPath = this.normalizeWorkspaceEntryPath(ensured.workspace.path)
    const existingIndex = workspaces.findIndex((workspace) => (
      workspace.id === ensured.workspace.id
      || this.normalizeWorkspaceEntryPath(workspace.path) === normalizedDefaultPath
    ))

    if (existingIndex >= 0) {
      const existing = workspaces[existingIndex]
      const existingPath = this.normalizeWorkspaceEntryPath(existing.path)
      if (existing.id === ensured.workspace.id && existingPath !== normalizedDefaultPath) {
        const workspace: WorkspaceEntry = { ...ensured.workspace }
        const nextWorkspaces = [...workspaces]
        nextWorkspaces[existingIndex] = workspace
        this.saveWorkspaces(nextWorkspaces)
        return workspace
      }

      return existing
    }

    const workspace: WorkspaceEntry = { ...ensured.workspace }
    this.saveWorkspaces([...workspaces, workspace])
    return workspace
  }

  getDefaultLocalSpaceInfo() {
    const config = loadConfig()
    return describeDefaultLocalSpace({ config: config.localSpace })
  }

  updateDefaultLocalSpace(input: Partial<LocalSpaceConfig>) {
    const config = loadConfig()
    const nextLocalSpace: LocalSpaceConfig = {
      ...(config.localSpace ?? {}),
      ...input,
    }
    if (Object.prototype.hasOwnProperty.call(input, 'rootPath')) {
      nextLocalSpace.defaultWorkspacePath = null
      nextLocalSpace.bootstrapRootPath = null
      nextLocalSpace.defaultWorkspaceHidden = false
    }

    updateConfig({ localSpace: nextLocalSpace })
    if (nextLocalSpace.defaultWorkspaceHidden) {
      const workspaces = this.loadWorkspaces()
      const nextWorkspaces = workspaces.filter((workspace) => workspace.id !== DEFAULT_LOCAL_WORKSPACE_ID)
      if (nextWorkspaces.length !== workspaces.length) {
        this.saveWorkspaces(nextWorkspaces)
      }
    } else {
      this.ensureDefaultLocalWorkspace()
    }
    return this.getDefaultLocalSpaceInfo()
  }

  resolveWorkspaceWorkContext(workspace: WorkspaceEntry): SessionWorkContext {
    return resolveWorkspaceWorkContext(workspace)
  }

  saveWorkspaces(workspaces: WorkspaceEntry[]): void {
    updateConfig({ workspaces: this.normalizeWorkspaceEntries(workspaces) } as any)
  }

  private normalizeWorkspaceId(value: unknown): string {
    const normalized = typeof value === 'string' ? value.trim() : ''
    if (!normalized || normalized.length > 512 || /[\u0000-\u001f\u007f]/u.test(normalized)) {
      throw new Error('workspace_registry_id_invalid')
    }
    return normalized
  }

  private captureDirectorySnapshot(selectedPath: string) {
    if (typeof selectedPath !== 'string' || !selectedPath.trim() || !path.isAbsolute(selectedPath)) {
      throw new Error('workspace_selected_path_invalid')
    }
    const absolutePath = path.resolve(selectedPath)
    if (isTransientWorkspacePath(absolutePath)) {
      throw new Error('workspace_selected_path_transient')
    }
    const lexicalStat = fs.lstatSync(absolutePath, { bigint: true })
    if (!lexicalStat.isDirectory() || lexicalStat.isSymbolicLink()) {
      throw new Error('workspace_selected_path_not_real_directory')
    }
    const canonicalPath = fs.realpathSync.native(absolutePath)
    if (
      this.normalizeWorkspaceEntryPath(absolutePath)
      !== this.normalizeWorkspaceEntryPath(canonicalPath)
    ) {
      throw new Error('workspace_selected_path_reparse_alias')
    }
    const canonicalStat = fs.lstatSync(canonicalPath, { bigint: true })
    if (!canonicalStat.isDirectory() || canonicalStat.isSymbolicLink()) {
      throw new Error('workspace_selected_path_not_real_directory')
    }
    return Object.freeze({
      canonicalPath,
      deviceId: canonicalStat.dev.toString(),
      fileId: canonicalStat.ino.toString(),
    })
  }

  private assertDirectorySnapshotUnchanged(
    snapshot: Readonly<{ canonicalPath: string; deviceId: string; fileId: string }>,
  ): void {
    const current = this.captureDirectorySnapshot(snapshot.canonicalPath)
    if (current.deviceId !== snapshot.deviceId || current.fileId !== snapshot.fileId) {
      throw new Error('workspace_selected_path_identity_changed')
    }
  }

  private async inspectSelectedDirectory(selectedPath: string): Promise<{
    selection: WorkspaceFolderSelection
    snapshot: Readonly<{ canonicalPath: string; deviceId: string; fileId: string }>
  }> {
    const snapshot = this.captureDirectorySnapshot(selectedPath)
    const [infoResult, statusResult] = await Promise.allSettled([
      this.detectGitInfo(snapshot.canonicalPath),
      this.getStatus(snapshot.canonicalPath),
    ])
    this.assertDirectorySnapshotUnchanged(snapshot)
    const gitInfo = infoResult.status === 'fulfilled' ? infoResult.value : undefined
    const gitStatus = statusResult.status === 'fulfilled' ? statusResult.value : undefined
    const gitStatusError = [infoResult, statusResult].flatMap(result => result.status === 'rejected'
      ? [result.reason instanceof Error ? result.reason.message : String(result.reason)]
      : [])
    return {
      snapshot,
      selection: {
        path: snapshot.canonicalPath,
        repoName: gitInfo?.repoName,
        isGitRepo: Boolean(gitInfo?.isGitRepo || gitStatus?.isGitRepo),
        branch: gitStatus?.branch ?? gitInfo?.branch,
        hasChanges: gitStatus?.hasChanges ?? false,
        changedFiles: gitStatus?.changedFiles ?? 0,
        stagedFiles: gitStatus?.stagedFiles ?? 0,
        ahead: gitStatus?.ahead ?? 0,
        behind: gitStatus?.behind ?? 0,
        ...(gitStatusError.length ? { gitStatusError: [...new Set(gitStatusError)].join('\n') } : {}),
      },
    }
  }

  private enqueueRegistryMutation<T>(operation: () => Promise<T> | T): Promise<T> {
    const result = this.registryMutation.then(operation, operation)
    this.registryMutation = result.then(() => undefined, () => undefined)
    return result
  }

  loadFileEditorPreferences(): FileEditorPreferences {
    return this.filePreferencesStore.loadFileEditorPreferences()
  }

  saveFileEditorPreferences(preferences: FileEditorPreferences): FileEditorPreferences {
    return this.filePreferencesStore.saveFileEditorPreferences(preferences)
  }

  loadFileExplorerExpandedPaths(workspacePath: string): string[] {
    return this.filePreferencesStore.loadFileExplorerExpandedPaths(workspacePath)
  }

  saveFileExplorerExpandedPaths(workspacePath: string, expandedPaths: string[]): string[] {
    return this.filePreferencesStore.saveFileExplorerExpandedPaths(workspacePath, expandedPaths)
  }

  loadFileExplorerPinnedPaths(workspacePath: string): string[] {
    return this.filePreferencesStore.loadFileExplorerPinnedPaths(workspacePath)
  }

  saveFileExplorerPinnedPaths(workspacePath: string, pinnedPaths: string[]): string[] {
    return this.filePreferencesStore.saveFileExplorerPinnedPaths(workspacePath, pinnedPaths)
  }

  async getStatus(folderPath: string): Promise<GitStatus> {
    const requestKey = this.normalizeWorkspaceEntryPath(folderPath) || folderPath
    const existing = this.gitStatusRequests.get(requestKey)
    if (existing) return { ...await existing }

    let request: Promise<GitStatus>
    request = this.readStatus(folderPath).finally(() => {
      if (this.gitStatusRequests.get(requestKey) === request) {
        this.gitStatusRequests.delete(requestKey)
      }
    })
    this.gitStatusRequests.set(requestKey, request)
    return { ...await request }
  }

  private async readStatus(folderPath: string): Promise<GitStatus> {
    if (!directoryExistsOrThrow(folderPath)) {
      return {
        workspaceAvailability: 'offline',
        workspaceUnavailableReason: 'workspace_path_unavailable',
        isGitRepo: false,
        hasChanges: false,
        changedFiles: 0,
        stagedFiles: 0,
        ahead: 0,
        behind: 0,
      }
    }

    const result = await this.git(folderPath, ['status', '--porcelain=v1', '--branch', '--untracked-files=all'], true)
    if (result.exitCode !== 0) {
      if (!isWorkspaceGitNotRepository(result)) throw new Error(result.stderr.trim() || result.stdout.trim() || `Git exited with code ${result.exitCode}`)
      return {
        workspaceAvailability: 'available',
        isGitRepo: false,
        hasChanges: false,
        changedFiles: 0,
        stagedFiles: 0,
        ahead: 0,
        behind: 0,
      }
    }

    const lines = result.stdout
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter(Boolean)

    let branch: string | undefined
    let ahead = 0
    let behind = 0
    let changedFiles = 0
    let stagedFiles = 0

    for (const line of lines) {
      if (line.startsWith('## ')) {
        const branchLine = line.slice(3)
        const trackingIndex = branchLine.indexOf(' [')
        const branchSegment = trackingIndex >= 0 ? branchLine.slice(0, trackingIndex) : branchLine
        const trackingSegment = trackingIndex >= 0 ? branchLine.slice(trackingIndex + 2, -1) : ''
        const localBranch = branchSegment.split('...')[0]?.trim().replace(/^(?:No commits yet on|Initial commit on) /u, '')

        branch =
          !localBranch || localBranch === 'HEAD' || localBranch === '(no branch)'
            ? undefined
            : localBranch

        const aheadMatch = trackingSegment.match(/ahead (\d+)/)
        const behindMatch = trackingSegment.match(/behind (\d+)/)
        ahead = aheadMatch ? Number.parseInt(aheadMatch[1], 10) : 0
        behind = behindMatch ? Number.parseInt(behindMatch[1], 10) : 0
        continue
      }

      if (line.startsWith('!!')) {
        continue
      }

      const indexStatus = line[0] ?? ' '
      const worktreeStatus = line[1] ?? ' '

      if (indexStatus === '?' && worktreeStatus === '?') {
        const rawPath = line.slice(3)
        const unquotedPath = rawPath.startsWith('"') && rawPath.endsWith('"') ? rawPath.slice(1, -1) : rawPath
        if (isUntrackedWorkspaceGeneratedFile(unquotedPath)) continue
      }

      changedFiles += 1
      if (indexStatus !== ' ' && indexStatus !== '?') {
        stagedFiles += 1
      }

      if (indexStatus === '?' && worktreeStatus === '?') {
        continue
      }
    }

    return {
      workspaceAvailability: 'available',
      isGitRepo: true,
      branch,
      hasChanges: changedFiles > 0,
      changedFiles,
      stagedFiles,
      ahead,
      behind,
    }
  }

  private async resolveRepoContext(folderPath: string): Promise<{
    baseRoot: string
    currentRoot: string
    commonDir: string
    branch?: string
    repoName?: string
  }> {
    const folderSnapshot = this.captureDirectorySnapshot(folderPath)
    const topLevelResult = await this.git(folderSnapshot.canonicalPath, ['rev-parse', '--show-toplevel'])
    if (topLevelResult.exitCode !== 0) {
      throw new Error('当前工作区不是 Git 仓库')
    }

    const currentRootSnapshot = this.captureDirectorySnapshot(topLevelResult.stdout.trim())
    const relativeFolder = path.relative(currentRootSnapshot.canonicalPath, folderSnapshot.canonicalPath)
    if (relativeFolder.startsWith('..') || path.isAbsolute(relativeFolder)) {
      throw new Error('workspace_git_root_identity_mismatch')
    }
    const commonDirResult = await this.git(folderSnapshot.canonicalPath, ['rev-parse', '--git-common-dir'])
    const commonDirRaw = commonDirResult.exitCode === 0
      ? commonDirResult.stdout.trim()
      : '.git'
    const commonDirCandidate = path.isAbsolute(commonDirRaw)
      ? commonDirRaw
      : path.resolve(currentRootSnapshot.canonicalPath, commonDirRaw)
    const commonDirSnapshot = this.captureDirectorySnapshot(commonDirCandidate)
    const baseRootCandidate = path.basename(commonDirSnapshot.canonicalPath).toLowerCase() === '.git'
      ? path.dirname(commonDirSnapshot.canonicalPath)
      : currentRootSnapshot.canonicalPath
    const baseRootSnapshot = this.captureDirectorySnapshot(baseRootCandidate)
    this.assertDirectorySnapshotUnchanged(folderSnapshot)
    const gitInfo = await this.detectGitInfo(folderSnapshot.canonicalPath)

    return {
      baseRoot: baseRootSnapshot.canonicalPath,
      currentRoot: currentRootSnapshot.canonicalPath,
      commonDir: commonDirSnapshot.canonicalPath,
      branch: gitInfo.branch,
      repoName: gitInfo.repoName,
    }
  }

  git(cwd: string, args: string[], fullOutput?: true): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    return runWorkspaceGit(cwd, args, fullOutput ? { fullOutput: true } : undefined)
  }

  private parseRepoName(remoteUrl: string): string | undefined {
    // SSH: git@github.com:owner/repo.git
    const sshMatch = remoteUrl.match(/[:/]([^/]+\/[^/]+?)(?:\.git)?$/)
    if (sshMatch) return sshMatch[1]

    // HTTPS: https://github.com/owner/repo.git
    try {
      const url = new URL(remoteUrl)
      const parts = url.pathname.replace(/\.git$/, '').split('/').filter(Boolean)
      if (parts.length >= 2) return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`
    } catch {
      // not a URL
    }

    return undefined
  }
}
