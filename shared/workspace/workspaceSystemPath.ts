// SPDX-License-Identifier: MPL-2.0
import type { WorkspaceFileOperationContext } from './workspaceFiles'

export const WORKSPACE_REVEAL_IN_SYSTEM_CHANNEL = 'workspace:reveal-in-system'
export const WORKSPACE_OPEN_IN_SYSTEM_CHANNEL = 'workspace:open-in-system'
export const WORKSPACE_USER_FILE_ACTION_CHANNEL = 'workspace:user-file-action'

export interface WorkspaceSystemPathRequest {
  readonly folderPath: string
  readonly relativePath: string
  /** Carries a private worktree selector; Main still resolves and authorizes the actual path. */
  readonly context?: WorkspaceFileOperationContext | null
}

export interface WorkspaceSystemPathResult {
  readonly ok: boolean
  readonly message?: string
}

export interface WorkspaceUserFileActionRequest extends WorkspaceSystemPathRequest {
  readonly action: 'open-editor' | 'open-with' | 'save-as'
}
export interface WorkspaceUserFileActionResult extends WorkspaceSystemPathResult {
  readonly cancelled?: boolean
  readonly savedPath?: string
}
