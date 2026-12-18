// SPDX-License-Identifier: MPL-2.0
import { selectSessionById } from '@/store/sessionIndexSelectors'
import type { WorkbenchState, Workspace } from '@/app/workbenchStoreTypes'
import type { SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import {
  normalizePathKey,
  resolveSessionBoundWorkspace,
} from '@/features/workspace/workspaceDisplayNames'

type SessionWorkspaceResolutionState = Pick<
  WorkbenchState,
  | 'currentSessionId'
  | 'sessions'
  | 'currentWorkspace'
  | 'workspaces'
  | 'sessionWorktrees'
  | 'useWorktree'
  | 'execEnvironment'
>

export function resolveSessionBaseWorkspace(
  session: SessionInfo,
  workspaces: Workspace[],
): Workspace | null {
  return resolveSessionBoundWorkspace(session, workspaces, {})
}

export function resolveActiveSessionBaseWorkspace(
  state: SessionWorkspaceResolutionState,
): Workspace | null {
  const session = state.currentSessionId
    ? selectSessionById(state, state.currentSessionId) ?? null
    : null
  return session
    ? resolveSessionBaseWorkspace(session, state.workspaces) ?? state.currentWorkspace
    : state.currentWorkspace
}

export function isSessionWorktreeForBase(
  worktree: Workspace | null | undefined,
  baseWorkspace: Workspace | null | undefined,
  sessionId?: string | null,
): boolean {
  if (!worktree?.path || worktree.kind !== 'worktree' || !baseWorkspace?.path) {
    return false
  }
  if (sessionId && worktree.sessionId && worktree.sessionId !== sessionId) {
    return false
  }

  const idMatches = worktree.baseWorkspaceId
    ? worktree.baseWorkspaceId === baseWorkspace.id
    : null
  const pathMatches = worktree.basePath
    ? normalizePathKey(worktree.basePath) === normalizePathKey(baseWorkspace.path)
    : null
  if (idMatches === false || pathMatches === false) {
    return false
  }
  return idMatches === true || pathMatches === true
}

export function resolveActiveSessionExecutionWorkspace(
  state: SessionWorkspaceResolutionState,
): Workspace | null {
  const baseWorkspace = resolveActiveSessionBaseWorkspace(state)
  const sessionId = state.currentSessionId
  if (!sessionId || !state.useWorktree || state.execEnvironment !== 'local') {
    return baseWorkspace
  }

  const cached = state.sessionWorktrees[sessionId]
  return isSessionWorktreeForBase(cached, baseWorkspace, sessionId)
    ? cached
    : baseWorkspace
}

export function canUseSessionWorktree(state: SessionWorkspaceResolutionState) {
  const baseWorkspace = resolveActiveSessionBaseWorkspace(state)
  return Boolean(
    state.currentSessionId
    && baseWorkspace?.path
    && baseWorkspace.isGitRepo === true
    && state.useWorktree
    && state.execEnvironment === 'local',
  )
}
