// SPDX-License-Identifier: MPL-2.0
import { useWorkbenchStore, type Workspace } from '@/store'
import { resolveWorkspaceProjectContext } from '@/features/workspace/workspaceDisplayNames'
import {
  createWorkspaceEntryFromDetection,
  findWorkspaceByPath,
  findWorkspaceForProjectPath,
  upsertWorkspaceEntry,
  type WorkspaceFolderDetection,
} from '@/features/workspace/workspaceProjectLink'
import { runSerializedMainWorkspaceMutation } from '@/features/workspace/workspaceMainActivation'

function normalizeProjectPath(projectPath: string | null | undefined): string | null {
  const normalized = typeof projectPath === 'string' ? projectPath.trim() : ''
  return normalized ? normalized : null
}

export interface WorkspaceSurfaceSelectionOptions {
  workspaces?: Workspace[]
  /**
   * Whether this surface selection also becomes the active chat session's
   * workspace preference and derived work context. Defaults to true for
   * backwards compatibility.
   */
  persistSessionPreference?: boolean
  /**
   * Runs after Main has admitted and persisted the target, but before Renderer state is committed.
   * Returning false aborts the Renderer commit and restores Main's previous selection.
   */
  beforeCommit?: () => boolean | void | Promise<boolean | void>
}

async function restoreMainWorkspaceSelection(
  previousWorkspace: Workspace | null,
  registeredWorkspaces: Workspace[],
) {
  const activateWorkspace = window.workbench?.activateWorkspace
  if (!activateWorkspace) {
    throw new Error('workspace_registry_activation_unavailable')
  }

  const previousWorkspaceId = previousWorkspace
    && registeredWorkspaces.some((workspace) => workspace.id === previousWorkspace.id)
    ? previousWorkspace.id
    : null
  const restored = await activateWorkspace(previousWorkspaceId)
  if (previousWorkspaceId && (!restored || restored.id !== previousWorkspaceId)) {
    throw new Error('workspace_registry_activation_rollback_mismatch')
  }
}

async function commitWorkspaceSelectionAcrossSurfaces(
  workspace: Workspace | null,
  options?: WorkspaceSurfaceSelectionOptions,
) {
  const store = useWorkbenchStore.getState()
  const previousWorkspace = store.currentWorkspace
  let nextWorkspaces = Array.isArray(options?.workspaces) ? options.workspaces : store.workspaces
  let nextWorkspace = workspace

  if (nextWorkspace) {
    const upserted = upsertWorkspaceEntry(nextWorkspaces, nextWorkspace)
    nextWorkspace = upserted.workspace
    nextWorkspaces = upserted.workspaces
  }

  if (!window.workbench?.activateWorkspace) {
    throw new Error('workspace_registry_activation_unavailable')
  }
  const activated = await window.workbench.activateWorkspace(nextWorkspace?.id ?? null)
  if (nextWorkspace && (!activated || activated.id !== nextWorkspace.id)) {
    throw new Error('workspace_registry_activation_mismatch')
  }
  if (nextWorkspace && activated) {
    const upserted = upsertWorkspaceEntry(nextWorkspaces, {
      ...nextWorkspace,
      ...activated,
      id: nextWorkspace.id,
    })
    nextWorkspace = upserted.workspace
    nextWorkspaces = upserted.workspaces
  }

  if (options?.beforeCommit) {
    let shouldCommit: boolean | void
    try {
      shouldCommit = await options.beforeCommit()
    } catch (error) {
      await restoreMainWorkspaceSelection(previousWorkspace, store.workspaces)
      throw error
    }
    if (shouldCommit === false) {
      await restoreMainWorkspaceSelection(previousWorkspace, store.workspaces)
      const currentState = useWorkbenchStore.getState()
      return {
        committed: false as const,
        workspace: currentState.currentWorkspace,
        workspaces: currentState.workspaces,
        projectPath: resolveWorkspaceProjectContext(
          currentState.currentWorkspace,
          currentState.workspaces,
        ).projectPath,
      }
    }
  }

  store.setWorkspaces(nextWorkspaces)
  store.setCurrentWorkspace(nextWorkspace, {
    persistSessionPreference: options?.persistSessionPreference !== false,
  })

  const projectPath = resolveWorkspaceProjectContext(nextWorkspace, nextWorkspaces).projectPath

  return {
    committed: true as const,
    workspace: nextWorkspace,
    workspaces: nextWorkspaces,
    projectPath,
  }
}

export async function selectDetectedWorkspaceAcrossSurfaces(
  detection: WorkspaceFolderDetection & Pick<Workspace, 'id' | 'name'>,
  options?: WorkspaceSurfaceSelectionOptions,
) {
  const workspace = {
    ...createWorkspaceEntryFromDetection(detection),
    id: detection.id,
    name: detection.name,
  }
  return selectWorkspaceAcrossSurfaces(workspace, options)
}

/**
 * Publishes a workspace that Main has already admitted without changing the
 * active workspace. Sharing the Main mutation queue prevents an overlapping
 * activation from replacing this registration with an older Store snapshot.
 */
export function registerWorkspaceAcrossSurfaces(workspace: Workspace) {
  return runSerializedMainWorkspaceMutation(async () => {
    const store = useWorkbenchStore.getState()
    const matchingPath = findWorkspaceByPath(store.workspaces, workspace.path)
    const matchingId = store.workspaces.find((candidate) => candidate.id === workspace.id)
    const existing = matchingPath ?? matchingId
    const registeredWorkspace = existing
      ? {
          ...existing,
          ...workspace,
          // Main owns registration and its returned identity is authoritative.
          id: workspace.id,
        }
      : workspace
    let replaced = false
    const registeredWorkspaces = store.workspaces.flatMap((candidate) => {
      if (candidate !== matchingPath && candidate.id !== workspace.id) {
        return [candidate]
      }
      if (replaced) return []
      replaced = true
      return [registeredWorkspace]
    })
    if (!replaced) registeredWorkspaces.push(registeredWorkspace)
    const registered = {
      workspace: registeredWorkspace,
      workspaces: registeredWorkspaces,
      inserted: !existing,
    }
    store.setWorkspaces(registered.workspaces)
    const currentWorkspaceMatchesRegistration = Boolean(
      store.currentWorkspace
      && (
        store.currentWorkspace.id === workspace.id
        || findWorkspaceByPath([store.currentWorkspace], workspace.path)
      ),
    )
    if (currentWorkspaceMatchesRegistration) {
      // Refresh the identity of the already-active logical workspace without
      // activating a new path or rewriting the active session preference.
      store.setCurrentWorkspace(registeredWorkspace, {
        persistSessionPreference: false,
      })
    }
    return registered
  })
}

export async function indexProjectPathAcrossSurfaces(projectPath: string | null | undefined) {
  const normalizedProjectPath = normalizeProjectPath(projectPath)
  if (!normalizedProjectPath) {
    return null
  }

  const store = useWorkbenchStore.getState()
  const existingWorkspace = findWorkspaceForProjectPath(store.workspaces, normalizedProjectPath)
  if (!existingWorkspace) return null

  return {
    workspace: existingWorkspace,
    workspaces: store.workspaces,
    inserted: false,
  }
}

export function selectWorkspaceAcrossSurfaces(
  workspace: Workspace | null,
  options?: WorkspaceSurfaceSelectionOptions,
) {
  return runSerializedMainWorkspaceMutation(
    () => commitWorkspaceSelectionAcrossSurfaces(workspace, options),
  )
}

export async function indexProjectPathsAcrossSurfaces(projectPaths: Array<string | null | undefined>) {
  const indexed: Array<NonNullable<Awaited<ReturnType<typeof indexProjectPathAcrossSurfaces>>>> = []
  const seenPathKeys = new Set<string>()

  for (const projectPath of projectPaths) {
    const normalizedProjectPath = normalizeProjectPath(projectPath)
    if (!normalizedProjectPath) {
      continue
    }

    const pathKey = normalizedProjectPath.toLowerCase()
    if (seenPathKeys.has(pathKey)) {
      continue
    }
    seenPathKeys.add(pathKey)

    if (findWorkspaceForProjectPath(useWorkbenchStore.getState().workspaces, normalizedProjectPath)) {
      continue
    }

    const result = await indexProjectPathAcrossSurfaces(normalizedProjectPath)
    if (result) {
      indexed.push(result)
    }
  }

  return {
    indexed,
    workspaces: useWorkbenchStore.getState().workspaces,
  }
}

export async function selectProjectPathAcrossSurfaces(
  projectPath: string | null | undefined,
  options?: Omit<WorkspaceSurfaceSelectionOptions, 'workspaces'>,
) {
  const normalizedProjectPath = normalizeProjectPath(projectPath)
  if (!normalizedProjectPath) {
    await window.workbench?.setPlanProjectPath?.(null)
    return {
      committed: true as const,
      workspace: useWorkbenchStore.getState().currentWorkspace,
      workspaces: useWorkbenchStore.getState().workspaces,
      projectPath: null,
    }
  }

  const store = useWorkbenchStore.getState()
  const matchedWorkspace = findWorkspaceForProjectPath(store.workspaces, normalizedProjectPath)
  if (!matchedWorkspace) {
    throw new Error('workspace_registry_selection_required')
  }
  return selectWorkspaceAcrossSurfaces(matchedWorkspace, {
    ...options,
    workspaces: store.workspaces,
  })
}

export async function removeWorkspaceAcrossSurfaces(
  workspaceId: string,
  options?: Pick<WorkspaceSurfaceSelectionOptions, 'persistSessionPreference'>,
) {
  return runSerializedMainWorkspaceMutation(async () => {
    const removeWorkspace = window.workbench?.removeWorkspace
    const activateWorkspace = window.workbench?.activateWorkspace
    if (!removeWorkspace) {
      throw new Error('workspace_registry_remove_unavailable')
    }

    const store = useWorkbenchStore.getState()
    const previousWorkspace = store.currentWorkspace
    const removingCurrentWorkspace = previousWorkspace?.id === workspaceId
    let activatedFallback: Workspace | null = previousWorkspace

    if (removingCurrentWorkspace) {
      if (!activateWorkspace) {
        throw new Error('workspace_registry_activation_unavailable')
      }

      activatedFallback = null
      const fallbackCandidates = store.workspaces
        .filter((workspace) => workspace.id !== workspaceId)
        .sort((left, right) => (
          Number(right.workspaceAvailability !== 'offline')
          - Number(left.workspaceAvailability !== 'offline')
        ))
      for (const candidate of fallbackCandidates) {
        try {
          const activated = await activateWorkspace(candidate.id)
          if (!activated || activated.id !== candidate.id) {
            continue
          }
          activatedFallback = {
            ...candidate,
            ...activated,
            id: candidate.id,
          }
          break
        } catch {
          // Try the next registered workspace before clearing the browsing root.
        }
      }

      if (!activatedFallback) {
        const cleared = await activateWorkspace(null)
        if (cleared) {
          throw new Error('workspace_registry_activation_clear_mismatch')
        }
      }
    }

    let nextWorkspaces: Workspace[]
    try {
      const removed = await removeWorkspace(workspaceId)
      if (!Array.isArray(removed)) {
        throw new Error('workspace_registry_remove_result_invalid')
      }
      nextWorkspaces = removed
    } catch (error) {
      if (removingCurrentWorkspace) {
        try {
          await restoreMainWorkspaceSelection(previousWorkspace, store.workspaces)
        } catch (rollbackError) {
          console.error('[Workspace] 删除失败后的 Main 工作区回滚也失败:', rollbackError)
        }
      }
      throw error
    }

    let nextWorkspace = removingCurrentWorkspace ? activatedFallback : previousWorkspace
    if (nextWorkspace) {
      const authoritative = nextWorkspaces.find((workspace) => workspace.id === nextWorkspace?.id)
      nextWorkspace = authoritative
        ? { ...authoritative, ...nextWorkspace, id: authoritative.id }
        : null
    }

    store.setWorkspaces(nextWorkspaces)
    store.setCurrentWorkspace(nextWorkspace, {
      persistSessionPreference: options?.persistSessionPreference !== false,
    })
    return {
      committed: true as const,
      workspace: nextWorkspace,
      workspaces: nextWorkspaces,
      projectPath: resolveWorkspaceProjectContext(nextWorkspace, nextWorkspaces).projectPath,
    }
  })
}

export async function ensureDefaultWorkspaceIndexedAcrossSurfaces(options?: {
  selectWhenEmpty?: boolean
  force?: boolean
  persistSessionPreference?: boolean
}) {
  const defaultWorkspace = await window.workbench?.ensureDefaultLocalWorkspace?.({
    force: options?.force === true,
  })
  if (!defaultWorkspace?.path) {
    return null
  }

  const store = useWorkbenchStore.getState()
  const upserted = upsertWorkspaceEntry(store.workspaces, defaultWorkspace)
  let workspaceToSelect: Workspace | null = null
  if (options?.selectWhenEmpty !== false && !store.currentWorkspace?.path) {
    const persistedProjectPath = options?.force === true
      ? null
      : normalizeProjectPath(await window.workbench?.getPlanProjectPath?.().catch(() => null))
    workspaceToSelect = persistedProjectPath
      ? findWorkspaceForProjectPath(upserted.workspaces, persistedProjectPath)
      : upserted.workspace
  }

  store.setWorkspaces(upserted.workspaces)

  if (workspaceToSelect) {
    await selectWorkspaceAcrossSurfaces(workspaceToSelect, {
      workspaces: upserted.workspaces,
      persistSessionPreference: options?.persistSessionPreference,
    })
  }

  return {
    workspace: upserted.workspace,
    workspaces: upserted.workspaces,
    selected: Boolean(workspaceToSelect),
  }
}
