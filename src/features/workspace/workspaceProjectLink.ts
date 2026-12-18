// SPDX-License-Identifier: MPL-2.0
import type { Workspace, WorkspaceGitStatus } from '@/store'
import {
  normalizePathKey,
  resolveWorkspaceProjectPath,
} from '@/features/workspace/workspaceDisplayNames'

export interface WorkspaceFolderDetection extends WorkspaceGitStatus {
  path: string
  repoName?: string
  branch?: string
  isGitRepo?: boolean
}

function trimPath(path: string | null | undefined): string {
  return typeof path === 'string' ? path.trim() : ''
}

export function getPathLeaf(path: string | null | undefined): string {
  const normalized = trimPath(path).replace(/[\\/]+$/g, '')
  if (!normalized) {
    return ''
  }

  const parts = normalized.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? normalized
}

export function createWorkspaceEntryFromDetection(
  detection: WorkspaceFolderDetection,
  existing?: Workspace | null,
): Workspace {
  const normalizedPath = trimPath(detection.path)
  const fallbackName = getPathLeaf(normalizedPath) || normalizedPath

  return {
    id: existing?.id ?? `ws-${Date.now().toString(36)}`,
    name: trimPath(detection.repoName) || existing?.name || fallbackName,
    path: normalizedPath,
    branch: detection.isGitRepo === false ? '' : trimPath(detection.branch),
    ...(existing?.kind ? { kind: existing.kind } : {}),
    ...(existing?.basePath ? { basePath: existing.basePath } : {}),
    ...(existing?.baseWorkspaceId ? { baseWorkspaceId: existing.baseWorkspaceId } : {}),
    ...(existing?.sessionId ? { sessionId: existing.sessionId } : {}),
    ...(typeof detection.isGitRepo === 'boolean'
      ? { isGitRepo: detection.isGitRepo }
      : typeof existing?.isGitRepo === 'boolean'
        ? { isGitRepo: existing.isGitRepo }
        : {}),
    ...(typeof detection.hasChanges === 'boolean'
      ? { hasChanges: detection.hasChanges }
      : typeof existing?.hasChanges === 'boolean'
        ? { hasChanges: existing.hasChanges }
        : {}),
    ...(typeof detection.changedFiles === 'number'
      ? { changedFiles: detection.changedFiles }
      : typeof existing?.changedFiles === 'number'
        ? { changedFiles: existing.changedFiles }
        : {}),
    ...(typeof detection.stagedFiles === 'number'
      ? { stagedFiles: detection.stagedFiles }
      : typeof existing?.stagedFiles === 'number'
        ? { stagedFiles: existing.stagedFiles }
        : {}),
    ...(typeof detection.ahead === 'number'
      ? { ahead: detection.ahead }
      : typeof existing?.ahead === 'number'
        ? { ahead: existing.ahead }
        : {}),
    ...(typeof detection.behind === 'number'
      ? { behind: detection.behind }
      : typeof existing?.behind === 'number'
        ? { behind: existing.behind }
        : {}),
  }
}

export function findWorkspaceByPath(
  workspaces: Workspace[],
  targetPath: string | null | undefined,
): Workspace | null {
  const normalizedTargetPath = trimPath(targetPath)
  if (!normalizedTargetPath) {
    return null
  }

  const targetKey = normalizePathKey(normalizedTargetPath)
  return workspaces.find((workspace) => normalizePathKey(workspace.path) === targetKey) ?? null
}

export function upsertWorkspaceEntry(
  workspaces: Workspace[],
  workspace: Workspace,
): {
  workspace: Workspace
  workspaces: Workspace[]
  inserted: boolean
} {
  const existing = findWorkspaceByPath(workspaces, workspace.path)
  if (!existing) {
    return {
      workspace,
      workspaces: [...workspaces, workspace],
      inserted: true,
    }
  }

  const mergedWorkspace = {
    ...existing,
    ...workspace,
    id: existing.id,
  }

  return {
    workspace: mergedWorkspace,
    workspaces: workspaces.map((entry) => (
      entry.id === existing.id ? mergedWorkspace : entry
    )),
    inserted: false,
  }
}

export function findWorkspaceForProjectPath(
  workspaces: Workspace[],
  projectPath: string | null | undefined,
): Workspace | null {
  const normalizedProjectPath = trimPath(projectPath)
  if (!normalizedProjectPath) {
    return null
  }

  const targetKey = normalizePathKey(normalizedProjectPath)
  const matches = workspaces
    .map((workspace) => {
      const workspacePathKey = normalizePathKey(workspace.path)
      const basePathKey = workspace.basePath ? normalizePathKey(workspace.basePath) : null
      const resolvedProjectPath = resolveWorkspaceProjectPath(workspace, workspaces)
      const projectPathKey = resolvedProjectPath ? normalizePathKey(resolvedProjectPath) : null

      let score = -1
      if (projectPathKey === targetKey) {
        score = workspace.kind === 'worktree' ? 3 : 5
      } else if (workspacePathKey === targetKey) {
        score = workspace.kind === 'worktree' ? 2 : 4
      } else if (basePathKey === targetKey) {
        score = 1
      }

      return { workspace, score }
    })
    .filter((candidate) => candidate.score >= 0)
    .sort((left, right) => right.score - left.score)

  return matches[0]?.workspace ?? null
}
