// SPDX-License-Identifier: MPL-2.0
export type LocalSpaceKind =
  | 'default-local-space'
  | 'developer-profile'
  | 'bootstrap-space'

export interface LocalSpaceRef {
  id: string
  kind: LocalSpaceKind
  name: string
  rootPath?: string
}

export interface LocalSpaceConfig {
  rootPath?: string | null
  defaultWorkspacePath?: string | null
  defaultWorkspaceHidden?: boolean | null
  profileAssetRoot?: string | null
  bootstrapRootPath?: string | null
}

export type WorkspaceBindingKind =
  | 'default-workspace'
  | 'external-folder'
  | 'bootstrap-source'

export type WorkspaceTrustLevel =
  | 'extension-development'
  | 'source-development'

export interface WorkspaceBinding {
  workspaceId: string
  kind: WorkspaceBindingKind
  name?: string
  rootPath?: string
  localSpaceId?: string
}

export type ProjectRefKind =
  | 'user-project'
  | 'product-source'
  | 'asset-library'

export interface ProjectRef {
  projectId: string
  kind: ProjectRefKind
  name: string
  rootPath?: string
  workspaceId?: string
  productObjectId?: string
  metadata?: Record<string, unknown>
}

export type WorkSceneKind =
  | 'chat'
  | 'workspace'
  | 'project-master'
  | 'plan'
  | 'files'
  | 'browser'
  | 'terminal'

export interface WorkSceneRef {
  sceneId: string
  kind: WorkSceneKind
  label?: string
  sessionId?: string
  planId?: string
  workspaceId?: string
  metadata?: Record<string, unknown>
}

export type RunPosture =
  | 'normal-task'
  | 'external-project'
  | 'product-bootstrap'
  | 'debug'

export interface SessionWorkContext {
  localSpace?: LocalSpaceRef
  workspaceBinding?: WorkspaceBinding
  projectRef?: ProjectRef
  workScene?: WorkSceneRef
  runPosture: RunPosture
}

export type WorkArtifactRefKind =
  | 'workspace'
  | 'workspace-files'
  | 'file'
  | 'directory'
  | 'asset'
  | 'plan-project'
  | 'plan'
  | 'plan-step'
  | 'plan-annotation'
  | 'plan-document-selection'
  | 'plan-document-node'
  | 'document'
  | 'document-annotation'
  | 'document-selection'
  | 'document-node'
  | 'context-compaction-segment'
  | 'product-object'
  | 'runtime-event'
  | 'verification'

export interface WorkArtifactRef {
  kind: WorkArtifactRefKind
  ref?: string
  id?: string
  path?: string
  workspaceId?: string
  projectId?: string
  label?: string
  parentRef?: string
  runId?: string
  blockId?: string
  blockIds?: string[]
  source?: string
  relation?: 'targets' | 'affects' | 'documents' | 'implements' | 'prototypes' | 'verifies'
}

export interface VerificationRef {
  id: string
  kind: 'test' | 'build' | 'preview' | 'review' | 'manual-check'
  label?: string
  command?: string
  path?: string
  status?: 'planned' | 'passed' | 'failed' | 'skipped'
  sourceRefs?: WorkArtifactRef[]
}

export interface WriteBackCandidate {
  id: string
  targetRef: WorkArtifactRef
  sourceRef?: WorkArtifactRef
  summary: string
  status: 'candidate' | 'accepted' | 'rejected' | 'applied'
}
