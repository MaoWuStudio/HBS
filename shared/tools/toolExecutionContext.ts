// SPDX-License-Identifier: MPL-2.0
import type {
  ProjectRef,
  RunPosture,
  SessionWorkContext,
} from '../workspace/workContext'

export type ToolExecutionActor =
  | 'user'
  | 'main-agent'
  | 'system'

export type ToolExecutionPersistence =
  | 'runtime'
  | 'session'
  | 'workspace'
  | 'candidate'

/** Operation requested from the Host path resolver; this is not an access grant. */
export type ToolFilesystemOperation = 'read' | 'write' | 'execute' | 'manage'

export interface ResolvedToolExecutionPath {
  /** Workspace-relative projection retained for existing path consumers. */
  relativePath: string
  /** Canonical target path observed by the Host. */
  absolutePath: string
  insideWorkspace: boolean
  /** Canonical containing root suitable for WorkspaceManager folderPath. */
  scopeRoot: string
  /** Target path relative to scopeRoot, suitable for WorkspaceManager relativePath. */
  scopeRelativePath: string
  /** Workspace-relative inside a workspace; absolute for external targets. */
  displayPath: string
}

export interface ToolExecutionOwnerRef {
  parentSessionId?: string
}

export interface ToolExecutionContext {
  contextId: string
  sessionId?: string
  actor: ToolExecutionActor
  workspaceId?: string
  workspaceRoot?: string
  projectRef?: ProjectRef
  runPosture: RunPosture
  persistence: ToolExecutionPersistence
  candidateRoot?: string
  devTargetId?: string
  ownerRef?: ToolExecutionOwnerRef
  source?: 'session-work-context' | 'explicit' | 'workspace-path' | 'fallback'
  workContext?: SessionWorkContext
}
