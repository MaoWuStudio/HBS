// SPDX-License-Identifier: MPL-2.0
import type { GitStatus, WorkspaceEntry } from './workspace-registry-service'
import type { WorktreeManagementService } from './worktree-management-service'

export interface WorktreeLifecyclePort extends Pick<WorktreeManagementService, 'list' | 'preferences' | 'setPreferences' | 'create' | 'remove' | 'restore' | 'openConfiguration'> {
  ensureSessionWorktree(folderPath: string, sessionId: string, workspaceId?: string | null): Promise<{ created: boolean; workspace: WorkspaceEntry & GitStatus }>
}
let installed: WorktreeLifecyclePort | null = null
/** Main composition supplies the shared lifecycle owner to every Registry instance. */
export function installWorktreeLifecyclePort(port: WorktreeLifecyclePort): void { installed = port }
export function getWorktreeLifecyclePort(): WorktreeLifecyclePort | null { return installed }
