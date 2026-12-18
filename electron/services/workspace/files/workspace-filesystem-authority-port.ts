// SPDX-License-Identifier: MPL-2.0
import type {
  ResolvedToolExecutionPath,
  ToolFilesystemOperation,
  ToolExecutionContext,
} from '@shared/tools/toolExecutionContext'

export type HostAuthorizedPathIdentity = {
  deviceId: string
  fileId: string
  birthtimeNs: string
  modifiedAtNs: string
  byteLength: string
  linkCount: string
  mode?: string
  kind: 'file' | 'directory'
}

export interface HostReadableFileSnapshot {
  absolutePath: string
  byteLength: number
  dispose(): void
}

export interface HostReadableDirectorySnapshotEntry {
  readonly name: string
  readonly target: ResolvedToolExecutionPath
  readonly identity: HostAuthorizedPathIdentity
}

export interface HostReadableDirectorySnapshot {
  /** Observed names whose metadata could not be read; no target identity is asserted. */
  readonly unreadableEntryNames?: readonly string[]
  readonly entries: readonly HostReadableDirectorySnapshotEntry[]
  readonly truncated: boolean
  /** Next raw directory offset, including entries hidden from the projection. */
  readonly nextOffset?: number
  /** Per-page omission count, supplied only by an explicitly partial projection. */
  readonly skippedEntryCount?: number
}

export interface HostReadableDirectoryCursor {
  close(): Promise<void>
}

export interface WorkspaceFilesystemAuthorityPort {
  createDirectoryReadCursor?(): HostReadableDirectoryCursor
  isCurrentContext(context: ToolExecutionContext): boolean
  releaseContext(context: unknown): void
  resolvePathWithinToolExecutionContext(
    context: ToolExecutionContext,
    requestedPath: unknown,
    mode?: ToolFilesystemOperation,
  ): ResolvedToolExecutionPath
  revalidateResolvedToolExecutionMutationPath(
    context: ToolExecutionContext,
    resolvedPath: ResolvedToolExecutionPath,
    mode?: Extract<ToolFilesystemOperation, 'write' | 'manage'>,
  ): ResolvedToolExecutionPath
  resolveHostWorkspaceWriteContext(input: {
    folderPath: string
    sessionId?: string | null
    workspaceId?: string | null
    workspaceRoot?: string | null
  }): ToolExecutionContext | null
  normalizeFilesystemPathForComparison(value: string): string
  captureHostAuthorizedPathIdentity(input: {
    context: ToolExecutionContext
    target: ResolvedToolExecutionPath
    allowedKinds?: readonly HostAuthorizedPathIdentity['kind'][]
  }): HostAuthorizedPathIdentity
  captureHostReadableFileIdentity(input: {
    context: ToolExecutionContext
    target: ResolvedToolExecutionPath
  }): HostAuthorizedPathIdentity
  captureHostReadablePathIdentity(input: {
    context: ToolExecutionContext
    target: ResolvedToolExecutionPath
    allowedKinds?: readonly HostAuthorizedPathIdentity['kind'][]
  }): HostAuthorizedPathIdentity
  readHostReadableFile(input: {
    context: ToolExecutionContext
    target: ResolvedToolExecutionPath
    expectedIdentity: HostAuthorizedPathIdentity
    maxBytes: number
    /** Read at most maxBytes from the checked descriptor for a preview. */
    prefix?: boolean
  }): Buffer
  readHostReadableFileAsync(input: Omit<Parameters<WorkspaceFilesystemAuthorityPort['readHostReadableFile']>[0], 'prefix'>): Promise<Buffer>
  readHostReadableDirectorySnapshot(input: {
    context: ToolExecutionContext
    target: ResolvedToolExecutionPath
    expectedIdentity: HostAuthorizedPathIdentity
    maxEntries: number | null
    /** Offset in the stable directory snapshot; callers must revalidate identity between pages. */
    offset?: number
    /** A browsing projection may omit links and special files without following them. */
    skipUnsupportedEntries?: boolean
    /** Report omitted links and special files alongside unreadable entries. */
    reportUnsupportedEntries?: boolean
    /** Isolate child-entry access failures while still verifying the parent snapshot. */
    isolateUnreadableEntries?: boolean
  }): HostReadableDirectorySnapshot
  readHostReadableDirectorySnapshotAsync(
    input: Parameters<WorkspaceFilesystemAuthorityPort['readHostReadableDirectorySnapshot']>[0] & { cursor?: HostReadableDirectoryCursor },
  ): Promise<HostReadableDirectorySnapshot>
  createHostReadableFileSnapshot(input: {
    context: ToolExecutionContext
    source: ResolvedToolExecutionPath
    expectedSourceIdentity: HostAuthorizedPathIdentity
    fileExtension?: string
    maxBytes: number
    signal?: AbortSignal
  }): Promise<HostReadableFileSnapshot>
  copyHostAuthorizedFileAsync(input: Parameters<WorkspaceFilesystemAuthorityPort['copyHostAuthorizedFile']>[0]): Promise<{ byteLength: number }>
  copyHostAuthorizedFile(input: {
    context: ToolExecutionContext
    sourceContext?: ToolExecutionContext
    source: ResolvedToolExecutionPath
    target: ResolvedToolExecutionPath
    expectedSourceIdentity: HostAuthorizedPathIdentity
    expectedTargetIdentity: HostAuthorizedPathIdentity | null
    preservedSourceIdentity?: HostAuthorizedPathIdentity | null
  }): { created: boolean; byteLength: number }
  copyHostAuthorizedTree(input: {
    context: ToolExecutionContext
    sourceContext?: ToolExecutionContext
    source: ResolvedToolExecutionPath
    target: ResolvedToolExecutionPath
    expectedSourceIdentity: HostAuthorizedPathIdentity
    resolvePreservedEntryIdentity?: (
      relativePath: string,
      sourceIdentity: HostAuthorizedPathIdentity,
    ) => HostAuthorizedPathIdentity | null
  }): void
  createHostAuthorizedDirectory(input: {
    context: ToolExecutionContext
    target: ResolvedToolExecutionPath
    preservedIdentity?: HostAuthorizedPathIdentity | null
  }): HostAuthorizedPathIdentity
  removeHostAuthorizedPath(input: {
    context: ToolExecutionContext
    target: ResolvedToolExecutionPath
    expectedIdentity: HostAuthorizedPathIdentity
    emptyDirectoryOnly?: boolean
  }): void
  removeHostAuthorizedPathAsync(input: Parameters<WorkspaceFilesystemAuthorityPort['removeHostAuthorizedPath']>[0]): Promise<void>
  renameHostAuthorizedPath(input: {
    context: ToolExecutionContext
    source: ResolvedToolExecutionPath
    destination: ResolvedToolExecutionPath
    expectedSourceIdentity: HostAuthorizedPathIdentity
    exclusive?: boolean
    createParents?: {
      authorizeCreation: (path: string) => void
      onCreated: (path: string, identity: HostAuthorizedPathIdentity) => void
    }
    /** Report actual dispatch after the authority's pre-commit checks. */
    onTargetStart?: () => void
  }): HostAuthorizedPathIdentity
  trashHostAuthorizedPath(input: {
    context: ToolExecutionContext
    target: ResolvedToolExecutionPath
    expectedIdentity: HostAuthorizedPathIdentity
    trash: (absolutePath: string) => Promise<void>
  }): Promise<void>
  writeHostAuthorizedFileAsync(input: Parameters<WorkspaceFilesystemAuthorityPort['writeHostAuthorizedFile']>[0]): Promise<ReturnType<WorkspaceFilesystemAuthorityPort['writeHostAuthorizedFile']>>
  writeHostAuthorizedFile(input: {
    context: ToolExecutionContext
    target: ResolvedToolExecutionPath
    expectedIdentity: HostAuthorizedPathIdentity | null
    preservedSourceIdentity?: HostAuthorizedPathIdentity | null
    newFileModePolicy?: 'workspace-default' | 'private'
    content: string | Buffer
    onTargetStart?: () => void
  }): {
    created: boolean
    byteLength: number
    committedIdentity: HostAuthorizedPathIdentity
  }
}

let installedPort: WorkspaceFilesystemAuthorityPort | null = null

export function installWorkspaceFilesystemAuthorityPort(
  port: WorkspaceFilesystemAuthorityPort,
): () => void {
  if (installedPort) {
    throw new Error('Workspace filesystem authority port is already installed')
  }
  const previousPort = installedPort
  installedPort = port
  return () => {
    if (installedPort === port) installedPort = previousPort
  }
}

export function getWorkspaceFilesystemAuthorityPort(): WorkspaceFilesystemAuthorityPort {
  if (!installedPort) {
    throw new Error('Workspace filesystem authority port has not been installed')
  }
  return installedPort
}
