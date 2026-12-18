// SPDX-License-Identifier: MPL-2.0
import type { WorkbenchState, Workspace } from '@/app/workbenchStoreTypes'
import type { WorkspaceCollection } from '@shared/workspace/workspaceCollections'
import { resolveActiveSessionExecutionWorkspace } from '@/features/sessions/sessionWorkspaceSelectors'

const pathKey = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

/** File navigation follows the conversation's configured roots; registry membership alone is not a session association. */
export function resolveSessionFileWorkspaces(state: Pick<WorkbenchState, 'currentSessionId' | 'sessions' | 'currentWorkspace' | 'workspaces' | 'sessionWorktrees' | 'useWorktree' | 'execEnvironment' | 'preferredWorkspaceCollectionId'>, collections: readonly WorkspaceCollection[]): Workspace[] {
  const session = state.sessions.find((entry) => entry.id === state.currentSessionId)
  const collectionId = session
    ? session.workspaceCollectionId ?? session.metadata?.preferredWorkspaceCollectionId
    : state.preferredWorkspaceCollectionId
  const collection = collections.find((entry) => entry.id === collectionId)
  const primary = resolveActiveSessionExecutionWorkspace(state)
  const roots = collection?.workspaceIds.flatMap((id) => state.workspaces.filter((entry) => entry.id === id && entry.kind !== 'worktree')) ?? []
  if (primary?.kind === 'worktree') {
    const baseIndex = roots.findIndex((root) => root.id === primary.baseWorkspaceId || pathKey(root.path) === pathKey(primary.basePath ?? ''))
    if (baseIndex >= 0) roots.splice(baseIndex, 1, primary)
    else if (!collection) roots.unshift(primary)
  } else if (primary && !collection) roots.unshift(primary)
  const seen = new Set<string>()
  return roots.filter((root) => { const key = pathKey(root.path); if (seen.has(key)) return false; seen.add(key); return true })
}

/** Resolve an explicitly opened file against registered roots without switching the conversation. */
export function resolveFileWorkspace(
  state: Pick<WorkbenchState, 'currentWorkspace' | 'workspaces' | 'sessionWorktrees'>
    & Partial<Pick<WorkbenchState, 'filesWorksurface'>>,
  workspacePath?: string,
): Workspace | null {
  if (!workspacePath) return state.currentWorkspace
  return [
    state.currentWorkspace,
    ...state.workspaces,
    ...Object.values(state.sessionWorktrees),
    state.filesWorksurface?.fallbackWorkspace,
  ].find((workspace): workspace is Workspace => Boolean(workspace && pathKey(workspace.path) === pathKey(workspacePath))) ?? null
}
