// SPDX-License-Identifier: MPL-2.0
import { normalizeFilesystemPathForComparison as normalizePath } from '../../sandbox/filesystem/filesystem-path-normalization'
import { realpathSync, fstatSync, readFile } from 'node:fs'
import { withCheckedHostReadableFileAsync } from '../../sandbox/filesystem/host-authorized-file-read'
import { assetFileVersion } from './asset-scanner'
import path from 'node:path'

import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import {
  createMainOwnedWorkspaceFilesystemAuthorityPort,
  issueMainOwnedWorkspaceContext,
  resolveMainOwnedRegisteredWorkspace,
  type MainOwnedWorkspaceAuthorityDependencies,
} from '../files/workspace-filesystem-authority-composition'
import type { HostReadableDirectorySnapshot, WorkspaceFilesystemAuthorityPort } from '../files/workspace-filesystem-authority-port'
import type { WorkspaceEntry } from '../registry/workspace-registry-service'
import type {
  AssetScannerRestrictedReadAuthority,
  AssetScannerRestrictedReadDirectoryEntry,
} from './asset-scanner'

function isPathWithin(rootPath: string, targetPath: string): boolean {
  const relative = path.relative(normalizePath(rootPath), normalizePath(targetPath))
  return relative === '' || (
    relative !== '..'
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative)
  )
}

function canonicalizeWorkspaceAnchor(workspacePath: string): string {
  const resolved = path.resolve(workspacePath)
  try {
    return realpathSync.native(resolved)
  } catch {
    return resolved
  }
}

function isMissingPath(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

export interface MainOwnedWorkspaceAssetScanLease {
  readonly workspace: WorkspaceEntry & { path: string }
  readonly executionContext: ToolExecutionContext
  readonly authority: AssetScannerRestrictedReadAuthority
  release(): void
}

export type MainOwnedWorkspaceAssetAuthorityIssuer = (input: Readonly<{
  workspacePath: string
  sessionId?: string
}>) => Readonly<{
  workspace: WorkspaceEntry & { path: string }
  executionContext: ToolExecutionContext
}>

export function createMainOwnedWorkspaceAssetScanLease(input: Readonly<{
  workspacePath: unknown
  sessionId?: string | null
  issueWorkspaceAuthority?: MainOwnedWorkspaceAssetAuthorityIssuer
  loadWorkspaces: MainOwnedWorkspaceAuthorityDependencies['loadWorkspaces']
}>): MainOwnedWorkspaceAssetScanLease {
  const dependencies: MainOwnedWorkspaceAuthorityDependencies = {
    loadWorkspaces: () => input.loadWorkspaces().map((entry) => (
      typeof entry.path === 'string' && entry.path.trim()
        ? { ...entry, path: canonicalizeWorkspaceAnchor(entry.path) }
        : entry
    )),
  }
  const sessionId = typeof input.sessionId === 'string' && input.sessionId.trim()
    ? input.sessionId.trim()
    : undefined
  const filesystem = createMainOwnedWorkspaceFilesystemAuthorityPort(dependencies)
  let workspace: WorkspaceEntry & { path: string }
  let context: ToolExecutionContext
  if (input.issueWorkspaceAuthority) {
    if (typeof input.workspacePath !== 'string') {
      throw new Error('asset_workspace_authority_path_invalid')
    }
    const issued = input.issueWorkspaceAuthority({
      workspacePath: input.workspacePath,
      ...(sessionId ? { sessionId } : {}),
    })
    workspace = issued.workspace
    context = issued.executionContext
    const canonicalWorkspacePath = canonicalizeWorkspaceAnchor(workspace.path)
    const canonicalInputPath = canonicalizeWorkspaceAnchor(input.workspacePath)
    if (
      (normalizePath(workspace.path) !== normalizePath(input.workspacePath)
        && normalizePath(canonicalWorkspacePath) !== normalizePath(canonicalInputPath))
      || context.workspaceId !== workspace.id
      || !context.workspaceRoot
      || (normalizePath(context.workspaceRoot) !== normalizePath(workspace.path)
        && normalizePath(context.workspaceRoot) !== normalizePath(canonicalWorkspacePath))
      || context.sessionId !== sessionId
      || !filesystem.isCurrentContext(context)
    ) {
      filesystem.releaseContext(context)
      throw new Error('asset_workspace_authority_mismatch')
    }
  } else {
    const requestedFolderPath = typeof input.workspacePath === 'string'
      && input.workspacePath.trim()
      && path.isAbsolute(input.workspacePath.trim())
      ? canonicalizeWorkspaceAnchor(input.workspacePath.trim())
      : input.workspacePath
    const resolvedCanonical = resolveMainOwnedRegisteredWorkspace(dependencies, {
      folderPath: requestedFolderPath,
    })
    if (resolvedCanonical.sessionId && resolvedCanonical.sessionId !== sessionId) {
      throw new Error('asset_workspace_session_mismatch')
    }
    const originalEntry = input.loadWorkspaces().find((item) => item.id === resolvedCanonical.id)
    workspace = originalEntry && typeof originalEntry.path === 'string' && originalEntry.path.trim()
      ? Object.freeze({ ...resolvedCanonical, path: path.resolve(originalEntry.path) })
      : resolvedCanonical
    context = issueMainOwnedWorkspaceContext(dependencies, {
      workspaceId: resolvedCanonical.id,
      folderPath: resolvedCanonical.path,
      accessMode: 'read-only',
      ...(sessionId ? { sessionId } : {}),
      actor: 'system',
      persistence: 'workspace',
    })
  }
  const assetRoot = path.join(workspace.path, '.hongbaoshu')
  const canonicalWorkspaceRoot = context.workspaceRoot
    ? path.resolve(context.workspaceRoot)
    : canonicalizeWorkspaceAnchor(workspace.path)
  const canonicalAssetRoot = path.join(canonicalWorkspaceRoot, '.hongbaoshu')
  let released = false

  const requireTarget = (requestedPath: string) => {
    const lexicalPath = path.resolve(requestedPath)
    let relativeSuffix: string
    if (isPathWithin(assetRoot, lexicalPath)) {
      relativeSuffix = path.relative(path.resolve(assetRoot), lexicalPath)
    } else if (isPathWithin(canonicalAssetRoot, lexicalPath)) {
      relativeSuffix = path.relative(path.resolve(canonicalAssetRoot), lexicalPath)
    } else {
      throw new Error('asset_workspace_scan_path_outside_root')
    }
    const canonicalExpectedPath = relativeSuffix
      ? path.resolve(canonicalAssetRoot, relativeSuffix)
      : canonicalAssetRoot
    const displayExpectedPath = relativeSuffix
      ? path.resolve(assetRoot, relativeSuffix)
      : assetRoot
    const target = filesystem.resolvePathWithinToolExecutionContext(context, canonicalExpectedPath, 'read')
    if (normalizePath(target.absolutePath) !== normalizePath(canonicalExpectedPath)) {
      throw new Error('asset_workspace_scan_reparse_rejected')
    }
    return { target, displayExpectedPath }
  }

  type DirectoryRead = Parameters<WorkspaceFilesystemAuthorityPort['readHostReadableDirectorySnapshot']>[0]
  function* directoryPages(requestedPath: string, onUnreadableEntry?: (filename: string, message: string) => void):
    Generator<DirectoryRead, readonly AssetScannerRestrictedReadDirectoryEntry[], HostReadableDirectorySnapshot> {
    if (released) throw new Error('asset_workspace_scan_lease_released')
    const { target, displayExpectedPath } = requireTarget(requestedPath)
    const expectedIdentity = filesystem.captureHostReadablePathIdentity({ context, target, allowedKinds: ['directory'] })
    const entries: AssetScannerRestrictedReadDirectoryEntry[] = []
    let offset = 0
    for (;;) {
      const page = yield { context, target, expectedIdentity, maxEntries: 4_096, offset,
        skipUnsupportedEntries: true, reportUnsupportedEntries: true, isolateUnreadableEntries: true }
      if (released || !filesystem.isCurrentContext(context)) throw new Error('asset_workspace_scan_authority_changed')
      for (const name of page.unreadableEntryNames ?? []) {
        onUnreadableEntry?.(path.join(displayExpectedPath, name), 'Asset directory entry is unreadable or unsupported.')
      }
      for (const entry of page.entries) entries.push(Object.freeze({
        name: entry.name, absolutePath: path.join(displayExpectedPath, entry.name), kind: entry.identity.kind,
      }))
      if (page.nextOffset === undefined) return entries
      if (page.nextOffset <= offset) throw new Error('asset_workspace_scan_cursor_invalid')
      offset = page.nextOffset
    }
  }

  function prepareFile(requestedPath: string, maxBytes?: number) {
    if (released) throw new Error('asset_workspace_scan_lease_released')
    const { target, displayExpectedPath } = requireTarget(requestedPath)
    const expectedIdentity = filesystem.captureHostReadablePathIdentity({ context, target, allowedKinds: ['file'] })
    return { displayExpectedPath, input: { context, target, expectedIdentity,
      maxBytes: maxBytes ?? Math.max(1, Number(expectedIdentity.byteLength)) } }
  }

  function utf8(absolutePath: string, bytes: Buffer) {
    return Object.freeze({ absolutePath, content: bytes.toString('utf8'), byteLength: bytes.byteLength })
  }

  const authority: AssetScannerRestrictedReadAuthority = Object.freeze({
    rootPath: assetRoot,
    isCurrent: () => !released && filesystem.isCurrentContext(context),
    listDirectory(requestedPath: string, onUnreadableEntry?: (filename: string, message: string) => void) {
      const pages = directoryPages(requestedPath, onUnreadableEntry)
      try {
        let step = pages.next()
        while (!step.done) step = pages.next(filesystem.readHostReadableDirectorySnapshot(step.value))
        return step.value
      } catch (error) { if (isMissingPath(error)) return []; throw error }
    },
    async listDirectoryAsync(requestedPath: string, onUnreadableEntry?: (filename: string, message: string) => void) {
      const pages = directoryPages(requestedPath, onUnreadableEntry)
      const cursor = filesystem.createDirectoryReadCursor?.()
      try {
        let step = pages.next()
        while (!step.done) step = pages.next(await filesystem.readHostReadableDirectorySnapshotAsync({ ...step.value, cursor }))
        return step.value
      } catch (error) { if (isMissingPath(error)) return []; throw error }
      finally { await cursor?.close() }
    },
    readUtf8File(requestedPath: string, maxBytes?: number) {
      const file = prepareFile(requestedPath, maxBytes)
      return utf8(file.displayExpectedPath, filesystem.readHostReadableFile(file.input))
    },
    async readVersionedUtf8File(requestedPath: string, knownVersion?: string) {
      const { input } = prepareFile(requestedPath)
      return withCheckedHostReadableFileAsync({ ...input, read: async ({ descriptor }) => {
        const version = assetFileVersion(fstatSync(descriptor, { bigint: true }))
        const content = version === knownVersion ? undefined : await new Promise<string>((resolve, reject) => {
          readFile(descriptor, 'utf8', (error, value) => error ? reject(error) : resolve(value))
        })
        if (released || assetFileVersion(fstatSync(descriptor, { bigint: true })) !== version) throw new Error('asset_scan_file_changed')
        return { version, content }
      } })
    },
    async readUtf8FileAsync(requestedPath: string, maxBytes?: number) {
      const file = prepareFile(requestedPath, maxBytes)
      return utf8(file.displayExpectedPath, await filesystem.readHostReadableFileAsync(file.input))
    },
  })

  return Object.freeze({
    workspace,
    executionContext: context,
    authority,
    release: () => {
      if (released) return
      released = true
      filesystem.releaseContext(context)
    },
  })
}
