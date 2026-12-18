// SPDX-License-Identifier: MPL-2.0
import type { WorkspaceFileOperationContext } from './workspaceFiles'

export interface WorkspaceGitReviewHunk {
  id: string
  header: string
  patch: string
}

export interface WorkspaceGitReviewPart {
  diffText: string
  hunks: WorkspaceGitReviewHunk[]
  additions: number
  deletions: number
}

export interface WorkspaceGitReviewFile {
  path: string
  status: 'added' | 'modified' | 'deleted'
  indexStatus: string
  worktreeStatus: string
  worktreeFingerprint: string | null
  staged: WorkspaceGitReviewPart | null
  unstaged: WorkspaceGitReviewPart | null
}

export interface WorkspaceGitReviewSnapshot {
  revision: string
  workspacePath: string
  repositoryPath: string
  branch: string | null
  head: string | null
  files: WorkspaceGitReviewFile[]
  /** Existing staged files outside a selected subdirectory stay staged. */
  outsideWorkspaceStagedFiles: number
}

export type WorkspaceGitFileSummary = Pick<WorkspaceGitReviewFile, 'path' | 'status' | 'indexStatus' | 'worktreeStatus'>
export interface WorkspaceGitSummary { workspacePath: string; repositoryPath: string; branch: string | null; files: WorkspaceGitFileSummary[] }

export interface WorkspaceGitReviewRequest {
  folderPath: string
  context?: WorkspaceFileOperationContext | null
}

export interface WorkspaceGitReviewMutationRequest extends WorkspaceGitReviewRequest {
  expectedRevision: string
  action: 'stage' | 'unstage' | 'discard'
  /** Omit only for the explicit all-files action. */
  path?: string
  hunkId?: string
}

export interface WorkspaceGitCommitRequest extends WorkspaceGitReviewRequest {
  expectedRevision: string
  /** Blank asks the Host to generate an AI summary of this exact commit selection. */
  message: string
  includeUnstaged?: boolean
  push?: boolean
}
export interface WorkspaceGitPushRequest extends WorkspaceGitReviewRequest {
  expectedRevision: string
}

export type WorkspaceGitOperation = 'merge' | 'rebase' | 'cherry-pick' | 'revert' | 'am'
export interface WorkspaceGitSyncState {
  revision: string
  repositoryPath: string
  branch: string | null
  upstream: string | null
  ahead: number | null
  behind: number | null
  remotes: { name: string; fetchUrls: string[]; pushUrls: string[] }[]
  operation: WorkspaceGitOperation | null
  /** Paths are relative to the selected workspace. */
  conflicts: string[]
  outsideWorkspaceConflicts: number
}
export type WorkspaceGitSyncAction =
  | { action: 'fetch' | 'check-remote' | 'publish' | 'set-upstream'; remote: string }
  | { action: 'pull'; strategy: 'configured' | 'merge' | 'rebase' | 'ff-only' }
  | { action: 'continue' | 'abort' }
  | { action: 'add-remote'; remote: string; url: string }
export type WorkspaceGitSyncInput = WorkspaceGitSyncAction & {
  expectedRevision: string
  expectedSyncRevision: string
}
export type WorkspaceGitSyncRequest = WorkspaceGitReviewRequest & WorkspaceGitSyncInput
export interface WorkspaceGitSyncResult extends WorkspaceGitReviewMutationResult {
  syncState: WorkspaceGitSyncState | null
  /** Retained if the command succeeds but refreshing its result fails. */
  completedAction?: WorkspaceGitSyncAction['action']
  /** A successful ls-remote proves read access only, never a logged-in identity or push permission. */
  remoteReadable?: boolean
}

export interface WorkspaceGitReviewMutationResult {
  ok: boolean
  snapshot: WorkspaceGitReviewSnapshot | null
  error?: string
  /** Retained even when a later push or index refresh fails. */
  commitHash?: string
  pushed?: boolean
  pushOutcome?: WorkspaceGitPushOutcome
  recoveryIds?: string[]
}

/** Remote acceptance and local bookkeeping can succeed independently. */
export interface WorkspaceGitPushOutcome {
  remote: 'succeeded' | 'partial' | 'rejected' | 'unknown'
  localTracking: 'ok' | 'failed' | 'unknown'
}

/**
 * A folder that is not a repository is an ordinary answer, not a failure, but Git
 * reports it in whatever language the user's LANG/LC_ALL selects. Services raise
 * this stable code internally; direct IPC read channels return a structured result
 * so Electron does not log expected plain-folder probes as Main handler errors,
 * while Preload re-surfaces the stable code for Renderer callers.
 */
export const WORKSPACE_NOT_A_GIT_REPOSITORY = 'workspace_not_a_git_repository'

export interface WorkspaceGitNotRepositoryResult {
  readonly notGitRepository: true
}

export type WorkspaceGitReadChannelResult<T> = T | WorkspaceGitNotRepositoryResult

export function isWorkspaceGitNotRepositoryResult(value: unknown): value is WorkspaceGitNotRepositoryResult {
  return Boolean(
    value
    && typeof value === 'object'
    && !Array.isArray(value)
    && (value as { notGitRepository?: unknown }).notGitRepository === true,
  )
}

export function isWorkspaceNotAGitRepositoryFailure(failure: unknown): boolean {
  const message = failure instanceof Error ? failure.message : typeof failure === 'string' ? failure : ''
  return message.includes(WORKSPACE_NOT_A_GIT_REPOSITORY)
}

export const WORKSPACE_GIT_REVIEW_CHANNEL = 'workspace:git-review'
export const WORKSPACE_GIT_SUMMARY_CHANNEL = 'workspace:git-summary'
export const WORKSPACE_GIT_REVIEW_MUTATE_CHANNEL = 'workspace:git-review:mutate'
export const WORKSPACE_GIT_COMMIT_CHANNEL = 'workspace:git-review:commit'
export const WORKSPACE_GIT_PUSH_CHANNEL = 'workspace:git-review:push'
export const WORKSPACE_GIT_SYNC_STATE_CHANNEL = 'workspace:git-review:sync-state'
export const WORKSPACE_GIT_SYNC_CHANNEL = 'workspace:git-review:sync'
export const WORKSPACE_GIT_CREATE_BRANCH_CHANNEL = 'workspace:create-branch'

export interface WorkspaceGitCreateBranchRequest { folderPath: string; branch: string }
export interface WorkspaceGitBranchMutationResult { success: boolean; message: string }
