// SPDX-License-Identifier: MPL-2.0
import { useSyncExternalStore } from 'react'
import type { Workspace } from '@/store'
import type { SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import {
  deriveProjectIdentityFromPath,
  getProjectPathLeaf,
  normalizeProjectPathKey,
  resolveProjectIdentityFromMetadata,
} from '@shared/workspace/projectIdentity'
import {
  DEFAULT_LOCAL_WORKSPACE_DIRECTORY_NAME,
  DEFAULT_LOCAL_WORKSPACE_ID,
  DEFAULT_LOCAL_WORKSPACE_NAME,
} from '@shared/workspace/workspaceConstants'

const STORAGE_KEY = 'hongbaoshu.workspace-display-names'
const DISPLAY_NAMES_EVENT = 'hongbaoshu:workspace-display-names-changed'
let cachedDisplayNameSnapshot = ''
let cachedDisplayNameMap: Readonly<Record<string, string>> = Object.freeze({})

export interface WorkspaceProjectContext {
  sourceWorkspace: Workspace | null
  baseWorkspace: Workspace | null
  projectId: string | null
  projectKey: string | null
  projectPath: string | null
  defaultName: string
  displayName: string
  hasCustomDisplayName: boolean
}

export interface WorkspaceDisplayLabelOptions {
  defaultWorkspaceLabel?: string | null
  fallbackLabel?: string | null
  preferWorkspaceName?: boolean
}

export interface WorkspaceDisplayEntryLike {
  label?: string | null
  path?: string | null
  workspace?: Workspace | null
}

export interface RegisteredWorkspaceResultLike {
  id: string
  name?: string | null
}

export function isDefaultLocalWorkspace(workspace: Workspace | null | undefined): boolean {
  if (!workspace) {
    return false
  }
  if (workspace.id === DEFAULT_LOCAL_WORKSPACE_ID) {
    return true
  }

  return isDefaultLocalWorkspacePath(workspace.path) && isDefaultLocalWorkspaceName(workspace.name)
}

function isDefaultLocalWorkspaceName(name: string | null | undefined): boolean {
  const normalized = typeof name === 'string' ? name.trim().toLowerCase() : ''
  return normalized === DEFAULT_LOCAL_WORKSPACE_NAME.toLowerCase()
    || normalized === DEFAULT_LOCAL_WORKSPACE_DIRECTORY_NAME.toLowerCase()
}

export function isDefaultLocalWorkspacePath(path: string | null | undefined): boolean {
  const normalized = normalizeProjectPathKey(path)
  if (!normalized) {
    return false
  }

  const parts = normalized.split('\\').filter(Boolean).map((part) => part.toLowerCase())
  const last = parts.at(-1)
  const parent = parts.at(-2)
  return last === DEFAULT_LOCAL_WORKSPACE_DIRECTORY_NAME.toLowerCase()
    && parent === 'workspaces'
    && parts.includes('hongbaoshu')
}

function canUseLocalStorage() {
  return typeof window !== 'undefined' && typeof window.localStorage !== 'undefined'
}

export function normalizePathKey(path: string) {
  return normalizeProjectPathKey(path) ?? ''
}

function notifyDisplayNameChange() {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') {
    return
  }

  window.dispatchEvent(new CustomEvent(DISPLAY_NAMES_EVENT))
}

function subscribeToWorkspaceDisplayNameChanges(onStoreChange: () => void) {
  if (
    typeof window === 'undefined'
    || typeof window.addEventListener !== 'function'
    || typeof window.removeEventListener !== 'function'
  ) {
    return () => {}
  }

  const handleStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === STORAGE_KEY) {
      onStoreChange()
    }
  }

  window.addEventListener(DISPLAY_NAMES_EVENT, onStoreChange)
  window.addEventListener('storage', handleStorage)

  return () => {
    window.removeEventListener(DISPLAY_NAMES_EVENT, onStoreChange)
    window.removeEventListener('storage', handleStorage)
  }
}

const subscribeWhileInactive = () => () => undefined

function getWorkspaceDisplayNamesSnapshot() {
  if (!canUseLocalStorage()) {
    return ''
  }

  return window.localStorage.getItem(STORAGE_KEY) ?? ''
}

export function useWorkspaceDisplayNamesVersion(active = true) {
  return useSyncExternalStore(
    active ? subscribeToWorkspaceDisplayNameChanges : subscribeWhileInactive,
    getWorkspaceDisplayNamesSnapshot,
    () => '',
  )
}

function readDisplayNameMap(): Record<string, string> {
  if (!canUseLocalStorage()) {
    return {}
  }

  try {
    const raw = window.localStorage.getItem(STORAGE_KEY) ?? ''
    if (raw === cachedDisplayNameSnapshot) {
      return cachedDisplayNameMap as Record<string, string>
    }
    if (!raw) {
      cachedDisplayNameSnapshot = ''
      cachedDisplayNameMap = Object.freeze({})
      return cachedDisplayNameMap as Record<string, string>
    }

    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') {
      return {}
    }

    const nextMap = Object.entries(parsed as Record<string, unknown>).reduce<Record<string, string>>((acc, [key, value]) => {
      if (typeof value !== 'string') {
        return acc
      }

      const trimmed = value.trim()
      if (!trimmed) {
        return acc
      }

      acc[key] = trimmed
      return acc
    }, {})
    cachedDisplayNameSnapshot = raw
    cachedDisplayNameMap = Object.freeze(nextMap)
    return cachedDisplayNameMap as Record<string, string>
  } catch {
    return {}
  }
}

function writeDisplayNameMap(next: Record<string, string>) {
  if (!canUseLocalStorage()) {
    return
  }

  const serialized = JSON.stringify(next)
  window.localStorage.setItem(STORAGE_KEY, serialized)
  cachedDisplayNameSnapshot = serialized
  cachedDisplayNameMap = Object.freeze({ ...next })
  notifyDisplayNameChange()
}

export function getPathLeaf(path: string | null | undefined): string {
  return getProjectPathLeaf(path)
}

export function getWorkspaceDisplayName(path: string | null | undefined): string | null {
  if (!path) {
    return null
  }

  const displayNames = readDisplayNameMap()
  return displayNames[normalizePathKey(path)] ?? null
}

export function setWorkspaceDisplayName(path: string, displayName: string) {
  const trimmed = displayName.trim()
  if (!trimmed) {
    clearWorkspaceDisplayName(path)
    return
  }

  const displayNames = { ...readDisplayNameMap() }
  displayNames[normalizePathKey(path)] = trimmed
  writeDisplayNameMap(displayNames)
}

export function clearWorkspaceDisplayName(path: string) {
  const displayNames = { ...readDisplayNameMap() }
  const key = normalizePathKey(path)
  if (!(key in displayNames)) {
    return
  }

  delete displayNames[key]
  writeDisplayNameMap(displayNames)
}

function getSessionMetadataRecord(session: SessionInfo): Record<string, unknown> | null {
  return session.metadata && typeof session.metadata === 'object'
    ? session.metadata as Record<string, unknown>
    : null
}

const workspacePathMetadata = new WeakMap<SessionInfo, Record<string, unknown>>()
const syntheticWorkspaces = new WeakMap<Record<string, unknown>, Workspace>()

function getSessionWorkspaceMetadataRecord(session: SessionInfo): Record<string, unknown> | null {
  const metadata = getSessionMetadataRecord(session)
  if (metadata || !session.workspacePath) return metadata
  const previous = workspacePathMetadata.get(session)
  if (previous?.preferredWorkspacePath === session.workspacePath) return previous
  const next = { preferredWorkspacePath: session.workspacePath, preferredProjectPath: session.workspacePath }
  workspacePathMetadata.set(session, next)
  return next
}

function getMetadataString(metadata: Record<string, unknown> | null | undefined, key: string): string | null {
  const value = metadata?.[key]
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : null
}

function getBaseWorkspace(
  workspace: Workspace | null,
  workspaces: Workspace[],
): Workspace | null {
  if (!workspace?.baseWorkspaceId) {
    return null
  }

  return workspaces.find((candidate) => candidate.id === workspace.baseWorkspaceId) ?? null
}

function getWorkspaceCandidatePaths(
  workspace: Workspace,
  workspaces: Workspace[],
): string[] {
  const baseWorkspace = getBaseWorkspace(workspace, workspaces)
  return [
    workspace.path,
    workspace.basePath,
    baseWorkspace?.path,
    baseWorkspace?.basePath,
  ].filter((candidate): candidate is string => typeof candidate === 'string' && candidate.trim().length > 0)
}

export function resolveWorkspaceProjectPath(
  workspace: Workspace | null,
  workspaces: Workspace[],
): string | null {
  const baseWorkspace = getBaseWorkspace(workspace, workspaces)
  return baseWorkspace?.path ?? workspace?.basePath ?? workspace?.path ?? null
}

export function deriveWorkspacePreferenceMetadata(
  workspace: Workspace | null,
  workspaces: Workspace[],
) {
  const preferredProjectPath = resolveWorkspaceProjectPath(workspace, workspaces)
  const projectIdentity = deriveProjectIdentityFromPath(preferredProjectPath)
  return {
    preferredWorkspaceId: workspace?.id ?? null,
    preferredWorkspacePath: workspace?.path ?? null,
    preferredProjectPath,
    preferredProjectId: projectIdentity?.projectId ?? null,
    preferredProjectKey: projectIdentity?.projectKey ?? null,
  }
}

export function resolveWorkspacePreferenceFromMetadata(
  metadata: Record<string, unknown> | null | undefined,
  workspaces: Workspace[],
): Workspace | null {
  const preferredWorkspaceId = getMetadataString(metadata, 'preferredWorkspaceId')
  if (preferredWorkspaceId) {
    const preferredWorkspace = workspaces.find((workspace) => workspace.id === preferredWorkspaceId) ?? null
    if (preferredWorkspace) {
      return preferredWorkspace
    }
  }

  const storedPaths = [
    getMetadataString(metadata, 'preferredWorkspacePath'),
    getMetadataString(metadata, 'preferredProjectPath'),
  ].filter((candidate): candidate is string => Boolean(candidate))

  for (const storedPath of storedPaths) {
    const normalizedStoredPath = normalizePathKey(storedPath)
    const matchedWorkspace = workspaces.find((workspace) =>
      getWorkspaceCandidatePaths(workspace, workspaces)
        .some((candidate) => normalizePathKey(candidate) === normalizedStoredPath),
    )

    if (matchedWorkspace) {
      return matchedWorkspace
    }
  }

  return null
}

export function resolveSessionWorkspace(
  session: SessionInfo,
  workspaces: Workspace[],
  sessionWorktrees: Record<string, Workspace>,
): Workspace | null {
  const sessionWorktree = sessionWorktrees[session.id]
  if (sessionWorktree?.path) {
    return sessionWorktree
  }

  const metadata = getSessionWorkspaceMetadataRecord(session)
  return resolveWorkspacePreferenceFromMetadata(metadata, workspaces)
}

/**
 * 从会话元数据解析「该会话所属工作区」。
 *
 * 与 {@link resolveWorkspacePreferenceFromMetadata} 的区别：当绑定的工作区
 * 没有注册进 workspaces[] 时（例如 E:\steam\...\鬼谷八荒 这类未登记的本地目录），
 * 不返回 null，而是用绑定路径**构造一个合成 workspace ref**，让 runtime / breadcrumb /
 * 底部 selector 与左侧 sidebar 同源、同 fallback——避免「sidebar 显示绑定工作区、
 * runtime 却静默落回全局默认工作区」的分叉。返回 null 只代表会话确实没有任何工作区绑定。
 */
export function resolveBoundWorkspaceFromMetadata(
  metadata: Record<string, unknown> | null | undefined,
  workspaces: Workspace[],
): Workspace | null {
  const registered = resolveWorkspacePreferenceFromMetadata(metadata, workspaces)
  if (registered) {
    return registered
  }

  const boundPath = getMetadataString(metadata, 'preferredWorkspacePath')
    ?? getMetadataString(metadata, 'preferredProjectPath')
  if (!boundPath) {
    return null
  }

  const projectIdentity = deriveProjectIdentityFromPath(boundPath)
  const displayName = getWorkspaceDisplayName(boundPath)
    ?? projectIdentity?.defaultName
    ?? getProjectPathLeaf(boundPath)
    ?? boundPath

  const id = getMetadataString(metadata, 'preferredWorkspaceId') ?? projectIdentity?.projectId ?? boundPath
  const previous = metadata && syntheticWorkspaces.get(metadata)
  if (previous?.id === id && previous.name === displayName && previous.path === boundPath) return previous
  const workspace: Workspace = {
    id,
    name: displayName,
    path: boundPath,
    branch: '',
    // 未登记的本地目录尚未做 git 探测，保守地视为非 git，避免误触发 worktree。
    isGitRepo: false,
  }
  // This fallback is also consumed by Zustand selectors. Returning a fresh object
  // for unchanged metadata makes useSyncExternalStore render without settling.
  if (metadata) syntheticWorkspaces.set(metadata, workspace)
  return workspace
}

/**
 * 解析「当前会话实际所属工作区」：优先专属 worktree，其次会话绑定（含未登记目录的合成 ref）。
 */
export function resolveSessionBoundWorkspace(
  session: SessionInfo,
  workspaces: Workspace[],
  sessionWorktrees: Record<string, Workspace>,
): Workspace | null {
  const sessionWorktree = sessionWorktrees[session.id]
  if (sessionWorktree?.path) {
    return sessionWorktree
  }

  return resolveBoundWorkspaceFromMetadata(getSessionWorkspaceMetadataRecord(session), workspaces)
}

export function resolveWorkspaceProjectContext(
  workspace: Workspace | null,
  workspaces: Workspace[],
): WorkspaceProjectContext {
  const baseWorkspace = getBaseWorkspace(workspace, workspaces)
  const projectPath = resolveWorkspaceProjectPath(workspace, workspaces)
  const projectIdentity = deriveProjectIdentityFromPath(projectPath)
  const defaultName = getPathLeaf(projectPath)
    || getPathLeaf(workspace?.path)
    || getPathLeaf(baseWorkspace?.name ?? workspace?.name)
    || baseWorkspace?.name
    || workspace?.name
    || ''
  const customDisplayName = getWorkspaceDisplayName(projectPath)

  return {
    sourceWorkspace: workspace,
    baseWorkspace,
    projectId: projectIdentity?.projectId ?? null,
    projectKey: projectIdentity?.projectKey ?? null,
    projectPath,
    defaultName,
    displayName: customDisplayName ?? defaultName,
    hasCustomDisplayName: Boolean(customDisplayName),
  }
}

export function resolveWorkspaceDisplayLabel(
  workspace: Workspace | null | undefined,
  workspaces: Workspace[],
  options?: WorkspaceDisplayLabelOptions,
): string {
  const context = resolveWorkspaceProjectContext(workspace ?? null, workspaces)
  const workspaceName = typeof workspace?.name === 'string' ? workspace.name.trim() : ''
  const contextLabel = typeof context.displayName === 'string' ? context.displayName.trim() : ''

  if (context.hasCustomDisplayName) {
    return context.displayName
  }

  if (isDefaultLocalWorkspace(workspace)) {
    if (options?.defaultWorkspaceLabel) {
      return options.defaultWorkspaceLabel
    }

    if (workspaceName) {
      return workspaceName
    }
  }

  if (options?.preferWorkspaceName && workspaceName) {
    return workspaceName
  }

  return contextLabel
    || workspaceName
    || workspace?.path
    || options?.fallbackLabel
    || ''
}

export function resolveRegisteredWorkspaceDisplayLabel(
  result: RegisteredWorkspaceResultLike,
  workspaces: Workspace[],
  options?: WorkspaceDisplayLabelOptions,
): string {
  const canonicalWorkspace = workspaces.find((workspace) => workspace.id === result.id)
  return resolveWorkspaceDisplayLabel(canonicalWorkspace, workspaces, {
    ...options,
    fallbackLabel: options?.fallbackLabel ?? result.name,
  })
}

export function resolveWorkspacePathDisplayLabel(
  path: string | null | undefined,
  options?: WorkspaceDisplayLabelOptions,
): string {
  const customDisplayName = getWorkspaceDisplayName(path)
  if (customDisplayName) {
    return customDisplayName
  }

  if (isDefaultLocalWorkspacePath(path) && options?.defaultWorkspaceLabel) {
    return options.defaultWorkspaceLabel
  }

  return getPathLeaf(path)
    || options?.fallbackLabel
    || (typeof path === 'string' ? path.trim() : '')
}

export function resolveWorkspaceContextDisplayLabel(
  context: WorkspaceProjectContext | null | undefined,
  workspaces: Workspace[],
  options?: WorkspaceDisplayLabelOptions,
): string {
  if (!context) {
    return options?.fallbackLabel ?? ''
  }

  if (context.sourceWorkspace) {
    return resolveWorkspaceDisplayLabel(context.sourceWorkspace, workspaces, {
      defaultWorkspaceLabel: options?.defaultWorkspaceLabel,
      fallbackLabel: context.displayName || options?.fallbackLabel,
      preferWorkspaceName: options?.preferWorkspaceName,
    })
  }

  return resolveWorkspacePathDisplayLabel(context.projectPath, {
    defaultWorkspaceLabel: options?.defaultWorkspaceLabel,
    fallbackLabel: context.displayName || options?.fallbackLabel,
  })
}

export function resolveWorkspaceEntryDisplayLabel(
  entry: WorkspaceDisplayEntryLike,
  workspaces: Workspace[],
  options?: WorkspaceDisplayLabelOptions,
): string {
  if (entry.workspace) {
    return resolveWorkspaceDisplayLabel(entry.workspace, workspaces, {
      defaultWorkspaceLabel: options?.defaultWorkspaceLabel,
      fallbackLabel: entry.label || options?.fallbackLabel,
      preferWorkspaceName: options?.preferWorkspaceName,
    })
  }

  return resolveWorkspacePathDisplayLabel(entry.path, {
    defaultWorkspaceLabel: options?.defaultWorkspaceLabel,
    fallbackLabel: entry.label || options?.fallbackLabel,
  })
}

export function resolveSessionProjectContext(
  session: SessionInfo,
  workspaces: Workspace[],
  sessionWorktrees: Record<string, Workspace>,
): WorkspaceProjectContext {
  const workspace = resolveSessionWorkspace(session, workspaces, sessionWorktrees)
  if (workspace) {
    return resolveWorkspaceProjectContext(workspace, workspaces)
  }

  const metadata = getSessionWorkspaceMetadataRecord(session)
  const projectIdentity = resolveProjectIdentityFromMetadata(metadata)
  if (!projectIdentity) {
    return resolveWorkspaceProjectContext(null, workspaces)
  }

  const displayName = getWorkspaceDisplayName(projectIdentity.projectPath) ?? projectIdentity.defaultName
  return {
    sourceWorkspace: null,
    baseWorkspace: null,
    projectId: projectIdentity.projectId,
    projectKey: projectIdentity.projectKey,
    projectPath: projectIdentity.projectPath,
    defaultName: projectIdentity.defaultName,
    displayName,
    hasCustomDisplayName: displayName !== projectIdentity.defaultName,
  }
}
