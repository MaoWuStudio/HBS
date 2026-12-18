// SPDX-License-Identifier: MPL-2.0
import type { TrashListResultPayload, TrashMutationResultPayload } from '../chat/workbenchProtocol'

export interface WorktreePreferences { rootPath: string | null; fetchBeforeCreate: boolean; autoCleanup: boolean; keepCount: number }
export interface ManagedWorktree {
  id: string
  name: string
  path: string
  branch: string
  basePath: string
  baseWorkspaceId?: string | null
  sessionId?: string | null
  main: boolean
  managed: boolean
  dirtyCount: number | null
  createdAt: number
  locked?: string
}
export interface WorktreeManagementSnapshot {
  preferences?: WorktreePreferences
  resolvedRootPath?: string
  metadataIssues?: string[]
  isGitRepo: boolean
  worktrees: ManagedWorktree[]
}
export interface WorktreeManagementApi {
  readWorkspaceWorktrees(input: { workspacePath: string }): Promise<WorktreeManagementSnapshot>
  getWorktreePreferences(): Promise<WorktreePreferences & { resolvedRootPath: string }>
  setWorktreePreferences(input: Partial<WorktreePreferences>): Promise<WorktreePreferences & { resolvedRootPath: string }>
  createWorkspaceWorktree(input: { workspacePath: string; branch: string; baseRef?: string }): Promise<ManagedWorktree>
  removeWorkspaceWorktree(input: { workspacePath: string; worktreeId: string }): Promise<TrashListResultPayload>
  restoreWorktreeSnapshot(input: { snapshotId: string }): Promise<TrashMutationResultPayload>
  onWorktreesChanged(callback: () => void): () => void
  openWorktreeConfiguration(): Promise<void>
}

export const WORKTREE_CHANNELS = { read: 'workspace:worktrees:read', preferences: 'workspace:worktrees:preferences', savePreferences: 'workspace:worktrees:save-preferences', create: 'workspace:worktrees:create', remove: 'workspace:worktrees:remove', restore: 'workspace:worktrees:restore', changed: 'workspace:worktrees:changed', openConfiguration: 'workspace:worktrees:open-configuration' } as const
