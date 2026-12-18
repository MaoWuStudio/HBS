// SPDX-License-Identifier: MPL-2.0
import type { ResolvedToolExecutionPath, ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import type {
  WorkspaceExternalImportJobStartParams,
  WorkspaceFileOperationContext,
  WorkspacePathOperationJob,
} from '@shared/workspace/workspaceFiles'
import type { HostAuthorizedPathIdentity } from './workspace-filesystem-authority-port'

/** Main-process-only authority supplied by the IPC boundary. Never project it. */
export interface WorkspacePathOperationMainAuthority {
  sourceExecutionContext: ToolExecutionContext
  targetExecutionContext?: ToolExecutionContext
  owner: Readonly<{
    workspaceId: string
    sessionId?: string
    rendererId: string
  }>
  release?: () => void
}

export type WorkspaceExternalImportMainStartParams = Omit<
  WorkspaceExternalImportJobStartParams,
  'sourceToken'
> & Readonly<{ sourceAbsolutePath: string }>

export type WorkspacePathOperationRequestOwner = Readonly<{
  workspaceId: string
  sessionId?: string
  rendererId: string
}>

export type WorkspaceEntryRelocation = {
  kind: 'file' | 'folder'
  previousPath: string
  previousAbsolutePath: string
  targetParentPath: string
  targetParentAbsolutePath: string
  nextPath: string
  nextAbsolutePath: string
  sameAbsolutePath: boolean
}

export type WorkspacePathOperationJobAuthority = {
  sourceExecutionContext: ToolExecutionContext
  targetExecutionContext: ToolExecutionContext
  sourceMode: 'read' | 'write'
  sourceRoot: ResolvedToolExecutionPath
  targetRoot?: ResolvedToolExecutionPath
  mutationAnchor: ResolvedToolExecutionPath
  owner: WorkspacePathOperationRequestOwner
  release?: () => void
}

export type WorkspacePathOperationJobInternal = WorkspacePathOperationJob & {
  context?: WorkspaceFileOperationContext | null
  /** Host-bound operation snapshot. Omitted by every renderer projection. */
  mainAuthority: WorkspacePathOperationJobAuthority
}

export class WorkspacePathOperationCancelledError extends Error {
  constructor() {
    super('Workspace file operation cancelled')
    this.name = 'WorkspacePathOperationCancelledError'
  }
}

export class WorkspacePathOperationAuthorityError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'WorkspacePathOperationAuthorityError'
  }
}

export function sameStablePathOperationIdentity(
  left: HostAuthorizedPathIdentity,
  right: HostAuthorizedPathIdentity,
): boolean {
  return left.deviceId === right.deviceId
    && left.fileId === right.fileId
    && left.birthtimeNs === right.birthtimeNs
    && left.modifiedAtNs === right.modifiedAtNs
    && left.byteLength === right.byteLength
    && left.linkCount === right.linkCount
    && left.mode === right.mode
    && left.kind === right.kind
}
