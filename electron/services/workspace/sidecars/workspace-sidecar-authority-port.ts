// SPDX-License-Identifier: MPL-2.0
import type {
  ResolvedToolExecutionPath,
  ToolExecutionContext,
} from '@shared/tools/toolExecutionContext'

export interface WorkspaceSidecarAuthorityHost {
  createReadContext(workspaceRoot: string): ToolExecutionContext
  resolveHostWorkspaceWriteContext(workspaceRoot: string): ToolExecutionContext | null
  resolvePath(
    context: ToolExecutionContext,
    requestedPath: string,
    mode: 'read' | 'write',
  ): ResolvedToolExecutionPath
  revalidateMutationPath(
    context: ToolExecutionContext,
    resolvedPath: ResolvedToolExecutionPath,
  ): ResolvedToolExecutionPath
  normalizePathForComparison(value: string): string
}

let installedHost: WorkspaceSidecarAuthorityHost | null = null

export function installWorkspaceSidecarAuthorityHost(
  host: WorkspaceSidecarAuthorityHost,
): () => void {
  if (installedHost) {
    throw new Error('Workspace sidecar authority host is already installed')
  }
  const previousHost = installedHost
  installedHost = host
  return () => {
    if (installedHost === host) installedHost = previousHost
  }
}

export function getWorkspaceSidecarAuthorityHost(): WorkspaceSidecarAuthorityHost {
  if (!installedHost) {
    throw new Error('Workspace sidecar authority host has not been installed')
  }
  return installedHost
}
