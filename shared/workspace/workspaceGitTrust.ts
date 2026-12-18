// SPDX-License-Identifier: MPL-2.0
export interface WorkspaceGitTrustRequest {
  readonly workspaceId: string
}

export interface WorkspaceGitTrustState {
  readonly directoryPath: string
  readonly trustPath: string
  readonly isGitRepository: boolean
  readonly needsTrust: boolean
  readonly configured: boolean
}

export interface WorkspaceGitTrustResult extends WorkspaceGitTrustState {
  readonly changed: boolean
}

/** User-facing Main/preload API. Not part of the tool or plugin Git contract. */
export interface WorkspaceGitTrustApi {
  readWorkspaceGitTrust(input: WorkspaceGitTrustRequest): Promise<WorkspaceGitTrustState | null>
  prepareWorkspaceGitTrust(input: WorkspaceGitTrustRequest): Promise<WorkspaceGitTrustResult | null>
}

export const WORKSPACE_GIT_TRUST_CHANNELS = {
  read: 'workspace:git-trust:read',
  prepare: 'workspace:git-trust:prepare',
} as const
