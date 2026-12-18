// SPDX-License-Identifier: MPL-2.0
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { BrowserWindow, dialog, shell } from 'electron'
import {
  PROJECT_MEMORY_RELATIVE_PATH,
  type ProjectMemoryDocumentSnapshot,
  type ProjectMemoryDocumentWriteRequest,
  type ProjectMemoryFileActionRequest,
  type ProjectMemorySnapshot,
  type ProjectMemoryStatus,
} from '@shared/workspace/projectMemory'
import type { WorkspaceUserFileActionResult } from '@shared/workspace/workspaceSystemPath'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { loadConfig, updateConfig } from '../config/config-store'
import { issueMainOwnedWorkspaceContext, issueMainProvisionedSessionWorktreeContext, resolveMainOwnedRegisteredWorkspace } from './files/workspace-filesystem-authority-composition'
import { isIssuedMainHbsWorkspaceBinding, type HbsMainWorkspaceBinding } from '../tools/permissions/main-workspace-binding'
import { isMainSessionExecutionDirectory } from '../tools/permissions/session-execution-directory'
import { resolveCurrentMainProvisionedSessionWorktreeBinding, resolveMainWorkspaceConfigurationId } from '../tools/permissions/session-workspace-root-selection'
import { isCurrentMainWorkspaceToolExecutionContext, releaseMainWorkspaceToolExecutionContext } from '../sandbox/execution-context/tool-execution-context'
import { normalizeFilesystemPathForComparison } from '../sandbox/filesystem/filesystem-path-normalization'
import { withCheckedHostReadableFileAsync } from '../sandbox/filesystem/host-authorized-file-read'
import { captureHostAuthorizedPathIdentity, writeHostAuthorizedFile } from '../sandbox/filesystem/host-authorized-file-mutation'
import { ensureWorkspaceSidecarDirectorySync, resolveWorkspaceSidecarMutationPath, resolveWorkspaceSidecarReadPath, revalidateWorkspaceSidecarMutationPath } from './sidecars/workspace-sidecar-authority'
import { createProjectMemoryReadContext } from './project-memory-permissions'
import { prepareProjectMemoryPreferences, readProjectMemoryEnabled } from './project-memory-preferences'
import {
  checkPrivateMemoryRoot,
  createEmptyPrivateProjectMemoryFile,
  installProjectMemoryStorageRoot,
  isProjectMemoryStorageRelocated,
  readMemoryDescriptor,
  readPrivateProjectMemory,
  resolveProjectMemoryStoragePath,
  writePrivateProjectMemoryAtomically,
} from './project-memory-storage'

export { installProjectMemoryStorageRoot, isProjectMemoryStorageRelocated, resolveProjectMemoryStoragePath }

const registry = { loadWorkspaces: () => loadConfig(['workspaces']).workspaces ?? [] }
const key = (root: string) => normalizeFilesystemPathForComparison(root)
const abort = (signal?: AbortSignal) => { if (signal?.aborted) throw new DOMException('Project memory read cancelled.', 'AbortError') }

export function isProjectMemoryEnabled(root: string): boolean {
  return readProjectMemoryEnabled(root, loadConfig().projectMemoryPreferences)
}

function project(workspaceId: string, context: ToolExecutionContext) {
  if (!isCurrentMainWorkspaceToolExecutionContext(context)) throw new Error('project_memory_context_not_current')
  const worktree = resolveCurrentMainProvisionedSessionWorktreeBinding(context.sessionId)
  if (worktree && worktree.workspaceId === workspaceId && context.workspaceId === workspaceId
      && key(context.workspaceRoot ?? '') === key(worktree.canonicalPath)) {
    return { id: workspaceId, path: worktree.canonicalPath, sessionId: worktree.sessionId }
  }
  const workspace = resolveMainOwnedRegisteredWorkspace(registry, { workspaceId })
  if (context.workspaceId !== workspace.id || key(context.workspaceRoot ?? '') !== key(workspace.path)) throw new Error('project_memory_context_mismatch')
  return workspace
}

async function read(input: { workspaceId: string; context: ToolExecutionContext; signal?: AbortSignal }, includeDisabled: boolean): Promise<ProjectMemorySnapshot> {
  abort(input.signal)
  const workspace = project(input.workspaceId, input.context)
  const storagePath = resolveProjectMemoryStoragePath(workspace.path)
  const base = {
    workspaceId: workspace.id,
    workspacePath: workspace.path,
    relativePath: PROJECT_MEMORY_RELATIVE_PATH,
    ...(storagePath ? { storagePath } : {}),
    ...(typeof workspace.sessionId === 'string' ? { sessionId: workspace.sessionId } : {}),
  } as const
  let isEnabled = false
  try {
    isEnabled = isProjectMemoryEnabled(workspace.path)
    if (!isEnabled && !includeDisabled) return { ...base, enabled: false, status: 'disabled' }
    const resolve = () => resolveWorkspaceSidecarReadPath({ workspacePath: workspace.path, relativePath: PROJECT_MEMORY_RELATIVE_PATH, context: input.context })
    const authorized = resolve()
    if (base.storagePath) {
      const retained = await readPrivateProjectMemory(base.storagePath, input.signal)
      if (retained) return { ...base, enabled: isEnabled, status: 'ready', storageExists: true, ...retained }
      // An existing project file remains a read-only historical seed. New
      // memory writes are directed to storagePath by the native context owner.
    }
    const retained = await withCheckedHostReadableFileAsync({
      context: input.context, target: authorized.resolved,
      validateResolvedPath: () => { resolve(); abort(input.signal) },
      read: ({ descriptor }) => readMemoryDescriptor(descriptor, input.signal),
    })
    abort(input.signal)
    return { ...base, enabled: isEnabled, status: 'ready', ...(storagePath ? { storageExists: false } : {}), ...retained }
  } catch (error) {
    if (input.signal?.aborted || error instanceof Error && error.name === 'AbortError') throw error
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return { ...base, enabled: isEnabled, status: 'missing', ...(storagePath ? { storageExists: false } : {}) }
    return { ...base, enabled: isEnabled, status: 'unavailable', reason: error instanceof Error ? error.message : String(error) }
  }
}

/** Reads current source bytes without publishing a file-tool write observation. */
export function loadProjectMemorySnapshot(input: { workspaceId: string; context: ToolExecutionContext; signal?: AbortSignal }): Promise<ProjectMemorySnapshot> {
  return read(input, false)
}

/** Reads from a Main project binding before tool admission or during manual compaction/restart. */
export async function loadProjectMemorySnapshotForBinding(binding: Readonly<HbsMainWorkspaceBinding>, signal?: AbortSignal): Promise<ProjectMemorySnapshot> {
  if (!isIssuedMainHbsWorkspaceBinding(binding) || isMainSessionExecutionDirectory(binding)) throw new Error('project_memory_project_binding_required')
  abort(signal)
  const storagePath = resolveProjectMemoryStoragePath(binding.canonicalPath)
  const base = {
    workspaceId: binding.workspaceId,
    workspacePath: binding.canonicalPath,
    relativePath: PROJECT_MEMORY_RELATIVE_PATH,
    ...(storagePath ? { storagePath } : {}),
    ...(resolveCurrentMainProvisionedSessionWorktreeBinding(binding.sessionId) === binding ? { sessionId: binding.sessionId } : {}),
  } as const
  let isEnabled = false
  try {
    isEnabled = isProjectMemoryEnabled(binding.canonicalPath)
    if (!isEnabled) return { ...base, enabled: false, status: 'disabled' }
    const readContext = createProjectMemoryReadContext(binding, signal)
    try { return await loadProjectMemorySnapshot({ workspaceId: binding.workspaceId, context: readContext.context, signal }) }
    finally { readContext.release() }
  } catch (error) {
    if (signal?.aborted || error instanceof Error && error.name === 'AbortError') throw error
    return { ...base, enabled: isEnabled, status: 'unavailable', reason: error instanceof Error ? error.message : String(error) }
  }
}

async function withProject<Result>(workspaceId: string, mode: 'read-only' | 'workspace-write', operation: (context: ToolExecutionContext) => Promise<Result>, sessionId?: string): Promise<Result> {
  let context: ToolExecutionContext
  if (sessionId !== undefined) {
    const binding = resolveCurrentMainProvisionedSessionWorktreeBinding(sessionId)
    if (!binding || workspaceId !== binding.workspaceId && workspaceId !== resolveMainWorkspaceConfigurationId(binding)) {
      throw new Error('project_memory_worktree_selector_not_bound')
    }
    context = issueMainProvisionedSessionWorktreeContext(binding, { sessionId, accessMode: mode, actor: 'user', persistence: 'workspace' })
  } else {
    context = issueMainOwnedWorkspaceContext(registry, { workspaceId, accessMode: mode, actor: 'user', persistence: 'workspace' })
  }
  try { return await operation(context) } finally { releaseMainWorkspaceToolExecutionContext(context) }
}

function status(snapshot: ProjectMemorySnapshot): ProjectMemoryStatus {
  const { content: _content, ...state } = snapshot
  return state
}

function toDocumentSnapshot(snapshot: ProjectMemorySnapshot): ProjectMemoryDocumentSnapshot {
  if (snapshot.status === 'unavailable') {
    throw new Error(snapshot.reason ?? 'project_memory_unavailable')
  }
  return {
    status: status(snapshot),
    exists: snapshot.status === 'ready',
    content: snapshot.content ?? '',
    absolutePath: snapshot.storagePath ?? path.join(snapshot.workspacePath, PROJECT_MEMORY_RELATIVE_PATH),
    ...(snapshot.sourceVersion ? { sourceVersion: snapshot.sourceVersion } : {}),
  }
}

export function readProjectMemoryStatus(workspaceId: string, sessionId?: string): Promise<ProjectMemoryStatus> {
  return withProject(workspaceId, 'read-only', async context => status(await read({ workspaceId: context.workspaceId!, context }, true)), sessionId)
}

export function setProjectMemoryEnabled(workspaceId: string, value: boolean, sessionId?: string): Promise<ProjectMemoryStatus> {
  return withProject(workspaceId, 'read-only', async context => {
    const workspace = project(context.workspaceId!, context)
    updateConfig(current => ({ projectMemoryPreferences: prepareProjectMemoryPreferences(current.projectMemoryPreferences, [{ root: workspace.path, enabled: value }]) }))
    return status(await read({ workspaceId: workspace.id, context }, true))
  }, sessionId)
}

/** Explicit user action only. Existing content is never replaced by this creation entry. */
export function createProjectMemory(workspaceId: string, sessionId?: string): Promise<ProjectMemoryStatus> {
  return withProject(workspaceId, 'workspace-write', async context => {
    const workspace = project(context.workspaceId!, context)
    const storagePath = resolveProjectMemoryStoragePath(workspace.path)
    if (storagePath && isProjectMemoryStorageRelocated()) {
      createEmptyPrivateProjectMemoryFile(storagePath)
      return status(await read({ workspaceId: workspace.id, context }, true))
    }
    const input = { workspacePath: workspace.path, relativePath: PROJECT_MEMORY_RELATIVE_PATH, context }
    const existing = resolveWorkspaceSidecarMutationPath(input)
    if (!existing.identity.exists) {
      ensureWorkspaceSidecarDirectorySync({ ...input, relativePath: path.posix.dirname(PROJECT_MEMORY_RELATIVE_PATH) })
      const target = revalidateWorkspaceSidecarMutationPath(existing)
      writeHostAuthorizedFile({ context, target, expectedIdentity: null, newFileModePolicy: 'private', content: '' })
    }
    return status(await read({ workspaceId: workspace.id, context }, true))
  }, sessionId)
}

/** Reads memory content for the editor without creating an empty file on disk when missing. */
export function readProjectMemoryDocument(workspaceId: string, sessionId?: string): Promise<ProjectMemoryDocumentSnapshot> {
  return withProject(workspaceId, 'read-only', async context => {
    const snapshot = await read({ workspaceId: context.workspaceId!, context }, true)
    return toDocumentSnapshot(snapshot)
  }, sessionId)
}

/** Persists edited memory content to private storage (or workspace fallback) with optimistic concurrency. */
export function writeProjectMemoryDocument(input: ProjectMemoryDocumentWriteRequest): Promise<ProjectMemoryDocumentSnapshot> {
  return withProject(input.workspaceId, 'workspace-write', async context => {
    const workspace = project(context.workspaceId!, context)
    const current = await read({ workspaceId: workspace.id, context }, true)
    if (current.status === 'unavailable') {
      throw new Error(current.reason ?? 'project_memory_unavailable')
    }
    const currentVersion = current.status === 'ready' ? (current.sourceVersion ?? null) : null
    if (currentVersion !== input.expectedSourceVersion) {
      throw new Error('workspace_file_observation_stale')
    }
    if (current.status === 'missing' && input.content.length === 0) {
      return toDocumentSnapshot(current)
    }
    if (current.storagePath && isProjectMemoryStorageRelocated()) {
      await writePrivateProjectMemoryAtomically({
        storagePath: current.storagePath,
        content: input.content,
        expectedPrivateSourceVersion: current.storageExists ? currentVersion : null,
      })
      return toDocumentSnapshot(await read({ workspaceId: workspace.id, context }, true))
    }
    const sidecarInput = { workspacePath: workspace.path, relativePath: PROJECT_MEMORY_RELATIVE_PATH, context }
    const existing = resolveWorkspaceSidecarMutationPath(sidecarInput)
    ensureWorkspaceSidecarDirectorySync({ ...sidecarInput, relativePath: path.posix.dirname(PROJECT_MEMORY_RELATIVE_PATH) })
    const target = revalidateWorkspaceSidecarMutationPath(existing)
    const expectedIdentity = existing.identity.exists
      ? captureHostAuthorizedPathIdentity({ context, target, allowedKinds: ['file'] })
      : null
    writeHostAuthorizedFile({
      context,
      target,
      expectedIdentity,
      newFileModePolicy: 'private',
      content: input.content,
    })
    return toDocumentSnapshot(await read({ workspaceId: workspace.id, context }, true))
  }, input.sessionId)
}

export function performProjectMemoryFileAction(
  input: ProjectMemoryFileActionRequest,
  win: BrowserWindow | null = BrowserWindow.getFocusedWindow() ?? null,
): Promise<WorkspaceUserFileActionResult> {
  return withProject(input.workspaceId, 'read-only', async context => {
    const workspace = project(context.workspaceId!, context)
    const storagePath = resolveProjectMemoryStoragePath(workspace.path)
    let activeFilePath: string | null = null
    if (storagePath && isProjectMemoryStorageRelocated()) {
      checkPrivateMemoryRoot()
      try {
        const stats = fs.lstatSync(storagePath, { bigint: true })
        if (!stats.isSymbolicLink() && stats.isFile()) activeFilePath = storagePath
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    if (!activeFilePath) {
      const legacy = resolveWorkspaceSidecarReadPath({
        workspacePath: workspace.path,
        relativePath: PROJECT_MEMORY_RELATIVE_PATH,
        context,
      })
      if (legacy.identity.exists && legacy.identity.isFile) {
        activeFilePath = legacy.resolved.absolutePath
      }
    }
    if (input.action === 'open-folder') {
      const folderTarget = activeFilePath
        ? path.dirname(activeFilePath)
        : storagePath
          ? path.dirname(storagePath)
          : null
      if (!folderTarget || !fs.existsSync(folderTarget)) {
        return { ok: false, message: '记忆文件尚未创建，请先保存内容。' }
      }
      const error = await shell.openPath(folderTarget)
      return error ? { ok: false, message: error } : { ok: true }
    }
    if (!activeFilePath || !fs.existsSync(activeFilePath)) {
      return { ok: false, message: '记忆文件尚未创建，请先保存内容。' }
    }
    if (input.action === 'reveal') {
      shell.showItemInFolder(activeFilePath)
      return { ok: true }
    }
    if (input.action === 'open-default') {
      const error = await shell.openPath(activeFilePath)
      return error ? { ok: false, message: error } : { ok: true }
    }
    if (input.action === 'open-editor') {
      const url = new URL('vscode://file/')
      url.pathname = `/${activeFilePath.replace(/\\/gu, '/').replace(/^\//u, '')}`
      await shell.openExternal(url.href)
      return { ok: true }
    }
    if (input.action === 'open-with') {
      const options = {
        title: '选择用于打开文件的应用',
        properties: ['openFile' as const],
        ...(process.platform === 'win32' ? { filters: [{ name: '应用程序', extensions: ['exe'] }] } : {}),
      }
      const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
      const executable = result.filePaths[0]
      if (result.canceled || !executable) return { ok: true, cancelled: true }
      await new Promise<void>((resolve, reject) => {
        const child = spawn(executable, [activeFilePath!], { windowsHide: true, detached: true, stdio: 'ignore' })
        child.once('error', reject)
        child.once('spawn', () => { child.unref(); resolve() })
      })
      return { ok: true }
    }
    return { ok: false, message: 'workspace_file_action_invalid' }
  }, input.sessionId)
}
