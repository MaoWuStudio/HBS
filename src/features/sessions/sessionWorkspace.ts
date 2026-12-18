// SPDX-License-Identifier: MPL-2.0
import { selectSessionById } from '@/store/sessionIndexSelectors'
import { useWorkbenchStore, type Workspace } from '@/store'
import {
  isSessionWorktreeForBase,
  resolveActiveSessionBaseWorkspace,
  resolveActiveSessionExecutionWorkspace,
  resolveSessionBaseWorkspace,
} from './sessionWorkspaceSelectors'

export function getEffectiveWorkspaceSync(): Workspace | null {
  return resolveActiveSessionExecutionWorkspace(useWorkbenchStore.getState())
}

export async function ensureActiveSessionWorkspace(options?: {
  announce?: boolean
  requireHostBinding?: boolean
}): Promise<Workspace | null> {
  return ensureSessionWorkspace(useWorkbenchStore.getState().currentSessionId, options)
}

/** Prepares the explicitly bound conversation without activating it in the main workbench. */
export async function ensureSessionWorkspace(sessionId: string | null, options?: {
  announce?: boolean
  requireHostBinding?: boolean
}): Promise<Workspace | null> {
  const state = useWorkbenchStore.getState()
  const active = sessionId === state.currentSessionId
  const session = sessionId ? selectSessionById(state, sessionId) : null
  const baseWorkspace = active ? resolveActiveSessionBaseWorkspace(state) : session ? resolveSessionBaseWorkspace(session, state.workspaces) : null
  if (!baseWorkspace?.path) {
    return null
  }

  const useWorktree = active ? state.useWorktree : session?.metadata?.preferredUseWorktree === true
  const environment = active ? state.execEnvironment : session?.metadata?.preferredExecEnvironment ?? 'local'
  if (!sessionId || !useWorktree || environment !== 'local' || baseWorkspace.isGitRepo !== true) {
    return baseWorkspace
  }

  const cached = state.sessionWorktrees[sessionId]
  if (
    isSessionWorktreeForBase(cached, baseWorkspace, sessionId)
    && options?.requireHostBinding !== true
  ) {
    return cached
  }

  const wb = window.workbench
  if (!wb?.ensureSessionWorktree) {
    throw new Error('当前桌面桥未暴露 worktree 能力')
  }

  const result = await wb.ensureSessionWorktree({
    folderPath: baseWorkspace.basePath ?? baseWorkspace.path,
    sessionId,
    workspaceId: baseWorkspace.baseWorkspaceId ?? baseWorkspace.id,
  })

  const nextWorkspace = result?.workspace as Workspace | undefined
  if (!nextWorkspace?.path) {
    throw new Error('worktree 创建成功但未返回有效路径')
  }
  if (!isSessionWorktreeForBase(nextWorkspace, baseWorkspace, sessionId)) {
    throw new Error('worktree 返回的基础工作区与当前会话绑定不一致')
  }

  useWorkbenchStore.getState().setSessionWorktree(sessionId, nextWorkspace)

  return nextWorkspace
}
