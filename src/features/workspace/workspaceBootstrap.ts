// SPDX-License-Identifier: MPL-2.0
import type { Workspace } from '@/store'
import { normalizeProjectPathKey } from '@shared/workspace/projectIdentity'

function isWorkspaceLike(value: unknown): value is Workspace {
  if (!value || typeof value !== 'object') {
    return false
  }
  const candidate = value as Record<string, unknown>
  return typeof candidate.id === 'string'
    && typeof candidate.name === 'string'
    && typeof candidate.path === 'string'
    && typeof candidate.branch === 'string'
}

export async function restorePersistedWorkspaces(
  loader: (() => Promise<unknown>) | undefined,
): Promise<Workspace[]> {
  if (!loader) {
    return []
  }

  const result = await loader()
  if (!Array.isArray(result)) {
    return []
  }

  return result.filter(isWorkspaceLike)
}

export function resolveWorkspaceListCurrentWorkspace(input: {
  workspaces: Workspace[]
  activeProjectPath?: string | null
  currentWorkspace: Workspace | null
  hasActiveSession: boolean
}): Workspace | null {
  const currentWorkspacePathKey = normalizeProjectPathKey(input.currentWorkspace?.path)
  const refreshedCurrentWorkspace = input.currentWorkspace
    ? input.workspaces.find((workspace) => (
        workspace.id === input.currentWorkspace?.id
        || (currentWorkspacePathKey !== null
          && normalizeProjectPathKey(workspace.path) === currentWorkspacePathKey)
      )) ?? null
    : null

  if (input.hasActiveSession && input.currentWorkspace?.path) {
    return refreshedCurrentWorkspace ?? input.currentWorkspace
  }

  const activeProjectPathKey = normalizeProjectPathKey(input.activeProjectPath)
  const activeWorkspace = activeProjectPathKey
    ? input.workspaces.find((workspace) => (
        normalizeProjectPathKey(workspace.path) === activeProjectPathKey
        || normalizeProjectPathKey(workspace.basePath) === activeProjectPathKey
      )) ?? null
    : null
  if (activeWorkspace) {
    return activeWorkspace
  }

  if (input.currentWorkspace?.path) {
    return refreshedCurrentWorkspace ?? input.currentWorkspace
  }

  return input.workspaces[0] ?? null
}

export async function resolveBootstrappedWorkspace(input: {
  currentWorkspace: Workspace | null
  workspaces: Workspace[]
  loadPersisted?: () => Promise<Workspace[]>
  ensureDefaultWorkspace?: () => Promise<Workspace | null | undefined>
}): Promise<{ workspaces: Workspace[]; currentWorkspace: Workspace | null }> {
  if (input.currentWorkspace?.path) {
    return {
      workspaces: input.workspaces,
      currentWorkspace: input.currentWorkspace,
    }
  }

  if (input.workspaces.length > 0) {
    return {
      workspaces: input.workspaces,
      currentWorkspace: input.workspaces[0] ?? null,
    }
  }

  const loaded = await input.loadPersisted?.()
  if (loaded && loaded.length > 0) {
    return {
      workspaces: loaded,
      currentWorkspace: loaded[0] ?? null,
    }
  }

  const defaultWorkspace = await input.ensureDefaultWorkspace?.()
  if (defaultWorkspace && isWorkspaceLike(defaultWorkspace)) {
    return {
      workspaces: [defaultWorkspace],
      currentWorkspace: defaultWorkspace,
    }
  }

  return {
    workspaces: [],
    currentWorkspace: null,
  }
}
