// SPDX-License-Identifier: Apache-2.0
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

export interface WorkspaceGitReviewMutationRequest {
  expectedRevision: string
  action: 'stage' | 'unstage' | 'discard'
  /** Omit only for the explicit all-files action. */
  path?: string
  hunkId?: string
}

export interface WorkspaceGitCommitRequest {
  expectedRevision: string
  /** Blank asks the Host to generate an AI summary of this exact commit selection. */
  message: string
  includeUnstaged?: boolean
  push?: boolean
}
export interface WorkspaceGitPushRequest {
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
  conflicts: string[]
  outsideWorkspaceConflicts: number
}
export type WorkspaceGitSyncAction =
  | { action: 'fetch' | 'check-remote' | 'publish' | 'set-upstream'; remote: string }
  | { action: 'pull'; strategy: 'configured' | 'merge' | 'rebase' | 'ff-only' }
  | { action: 'continue' | 'abort' }
  | { action: 'add-remote'; remote: string; url: string }
export type WorkspaceGitSyncInput = WorkspaceGitSyncAction & { expectedRevision: string; expectedSyncRevision: string }
export interface WorkspaceGitSyncResult extends WorkspaceGitReviewMutationResult {
  syncState: WorkspaceGitSyncState | null
  completedAction?: WorkspaceGitSyncAction['action']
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


export interface HbsGitReviewMethods {
  read: { input: Record<string, never>; output: WorkspaceGitReviewSnapshot }
  summary: { input: Record<string, never>; output: WorkspaceGitSummary }
  mutate: { input: WorkspaceGitReviewMutationRequest; output: WorkspaceGitReviewMutationResult }
  commit: { input: WorkspaceGitCommitRequest; output: WorkspaceGitReviewMutationResult }
  push: { input: WorkspaceGitPushRequest; output: WorkspaceGitReviewMutationResult }
  syncState: { input: Record<string, never>; output: WorkspaceGitSyncState }
  sync: { input: WorkspaceGitSyncInput; output: WorkspaceGitSyncResult }
  readTextWindow: { input: { path: string; startLine?: number; maxLines?: number }; output: { path: string; content: string; startLine: number; endLine: number; totalLines: number } }
  resolveFile: { input: { path: string }; output: { path: string; workspacePath: string } }
  branches: { input: Record<string, never>; output: string[] }
  switchBranch: { input: { branch: string }; output: { success: boolean; message: string } }
  createBranch: { input: { branch: string }; output: { success: boolean; message: string } }
}
export type HbsGitReviewRequest = { [M in keyof HbsGitReviewMethods]: { method: M; input: HbsGitReviewMethods[M]['input'] } }[keyof HbsGitReviewMethods]
export interface HbsGitReviewClient {
  request<M extends keyof HbsGitReviewMethods>(method: M, input: HbsGitReviewMethods[M]['input']): Promise<HbsGitReviewMethods[M]['output']>
}
