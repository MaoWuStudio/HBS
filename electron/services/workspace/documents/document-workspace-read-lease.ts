// SPDX-License-Identifier: MPL-2.0
import { constants as bufferLimits } from 'node:buffer'
import path from 'node:path'

import type { ResolvedToolExecutionPath, ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import {
  getWorkspaceFilesystemAuthorityPort,
  type HostAuthorizedPathIdentity,
  type HostReadableDirectorySnapshot,
  type WorkspaceFilesystemAuthorityPort,
} from '../files/workspace-filesystem-authority-port'
import { getWorkspaceSidecarAuthorityHost } from '../sidecars/workspace-sidecar-authority-port'

export interface DocumentWorkspaceReadBinding {
  readonly target: ResolvedToolExecutionPath
  readonly identity: HostAuthorizedPathIdentity
}

export interface DocumentWorkspaceReadLease {
  readonly workspacePath: string
  readonly context: ToolExecutionContext
  readonly root: DocumentWorkspaceReadBinding
  resolveExisting(
    relativePath: string,
    allowedKinds?: readonly HostAuthorizedPathIdentity['kind'][],
  ): DocumentWorkspaceReadBinding | null
  readFile(binding: DocumentWorkspaceReadBinding, maxBytes: number, prefix?: boolean): Buffer
  readDirectory(
    binding: DocumentWorkspaceReadBinding,
    maxEntries: number,
  ): HostReadableDirectorySnapshot
  readDirectoryPreview(binding: DocumentWorkspaceReadBinding, maxEntries: number): Promise<HostReadableDirectorySnapshot>
  revalidate(
    binding: DocumentWorkspaceReadBinding,
    allowedKinds?: readonly HostAuthorizedPathIdentity['kind'][],
  ): void
  release(): void
}

export function documentIndexReadByteLength(byteLength: string): number {
  const bytes = Number(byteLength)
  if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > bufferLimits.MAX_LENGTH) {
    throw new Error('document_index_memory_unavailable')
  }
  return Math.max(1, bytes)
}

function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function sameStableIdentity(
  left: Readonly<HostAuthorizedPathIdentity>,
  right: Readonly<HostAuthorizedPathIdentity>,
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

function createBinding(
  authority: WorkspaceFilesystemAuthorityPort,
  context: ToolExecutionContext,
  requestedPath: string,
  allowedKinds: readonly HostAuthorizedPathIdentity['kind'][],
): DocumentWorkspaceReadBinding {
  const target = authority.resolvePathWithinToolExecutionContext(context, requestedPath, 'read')
  const identity = authority.captureHostReadablePathIdentity({ context, target, allowedKinds })
  return Object.freeze({ target, identity })
}

/**
 * Acquire an uncloneable Main-owned read authority for one registered workspace.
 * Every subsequent read is rebound from this exact context and captured object
 * identity; the raw workspace pathname is never treated as authority.
 */
export function acquireDocumentWorkspaceReadLease(workspacePath: string): DocumentWorkspaceReadLease {
  const requestedWorkspacePath = path.resolve(workspacePath)
  const context = getWorkspaceSidecarAuthorityHost().createReadContext(requestedWorkspacePath)
  const authority = getWorkspaceFilesystemAuthorityPort()
  let released = false
  try {
    const root = createBinding(authority, context, requestedWorkspacePath, ['directory'])
    if (
      !root.target.insideWorkspace
      || authority.normalizeFilesystemPathForComparison(root.target.absolutePath)
        !== authority.normalizeFilesystemPathForComparison(requestedWorkspacePath)
      || authority.normalizeFilesystemPathForComparison(context.workspaceRoot ?? '')
        !== authority.normalizeFilesystemPathForComparison(requestedWorkspacePath)
    ) throw new Error('document_workspace_read_lease_root_mismatch')

    const requireLive = () => {
      if (released) throw new Error('document_workspace_read_lease_released')
    }
    const lease: DocumentWorkspaceReadLease = {
      workspacePath: root.target.absolutePath,
      context,
      root,
      resolveExisting: (relativePath, allowedKinds = ['file', 'directory']) => {
        requireLive()
        try {
          return createBinding(authority, context, relativePath, allowedKinds)
        } catch (error) {
          if (isMissingPathError(error)) return null
          throw error
        }
      },
      readFile: (binding, maxBytes, prefix) => {
        requireLive()
        return authority.readHostReadableFile({
          context,
          target: binding.target,
          expectedIdentity: binding.identity,
          maxBytes,
          prefix,
        })
      },
      readDirectory: (binding, maxEntries) => {
        requireLive()
        return authority.readHostReadableDirectorySnapshot({
          context,
          target: binding.target,
          expectedIdentity: binding.identity,
          maxEntries,
        })
      },
      readDirectoryPreview: (binding, maxEntries) => {
        requireLive()
        return authority.readHostReadableDirectorySnapshotAsync({
          context,
          target: binding.target,
          expectedIdentity: binding.identity,
          maxEntries,
          skipUnsupportedEntries: true,
        })
      },
      revalidate: (binding, allowedKinds = [binding.identity.kind]) => {
        requireLive()
        const current = createBinding(
          authority,
          context,
          binding.target.absolutePath,
          allowedKinds,
        )
        if (!sameStableIdentity(binding.identity, current.identity)) {
          throw new Error('document_workspace_read_binding_changed')
        }
      },
      release: () => {
        if (released) return
        released = true
        authority.releaseContext(context)
      },
    }
    return Object.freeze(lease)
  } catch (error) {
    authority.releaseContext(context)
    throw error
  }
}
