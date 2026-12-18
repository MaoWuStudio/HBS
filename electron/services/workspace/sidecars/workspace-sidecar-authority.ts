// SPDX-License-Identifier: MPL-2.0
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  statSync,
  writeSync,
  type Stats,
} from 'fs'
import path from 'path'
import type { ResolvedToolExecutionPath, ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { getWorkspaceSidecarAuthorityHost } from './workspace-sidecar-authority-port'
import { resolveGeneratedWorkspaceSidecarTopDirectory } from './workspace-generated-files'

type SidecarEntryIdentity = {
  exists: boolean
  device: string
  inode: string
  birthtimeMs: number
  linkCount: number
  isDirectory: boolean
  isFile: boolean
}

export interface WorkspaceSidecarMutationPath {
  context: ToolExecutionContext
  workspaceRoot: string
  relativePath: string
  resolved: ResolvedToolExecutionPath
  identity: SidecarEntryIdentity
}

export interface WorkspaceSidecarReadPath {
  context: ToolExecutionContext
  workspaceRoot: string
  relativePath: string
  resolved: ResolvedToolExecutionPath
  identity: SidecarEntryIdentity
}

function normalizeForCompare(value: string): string {
  return getWorkspaceSidecarAuthorityHost().normalizePathForComparison(value)
}

function isPathWithin(rootPath: string, targetPath: string): boolean {
  const relative = path.relative(rootPath, targetPath)
  return relative === ''
    || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

function normalizeSidecarRelativePath(value: string): string {
  if (typeof value !== 'string' || !value.trim() || path.isAbsolute(value)) {
    throw new Error('Workspace sidecar path must be a non-empty relative path')
  }
  const normalized = value.replace(/\\/g, '/').replace(/^\/+/, '')
  const segments = normalized.split('/').filter(Boolean)
  if (segments.length === 0 || segments.some((segment) => segment === '..' || segment === '.')) {
    throw new Error('Workspace sidecar path must stay inside the workspace')
  }
  if (segments[0] !== '.hongbaoshu') {
    throw new Error('Workspace sidecar path must stay under .hongbaoshu')
  }
  return segments.join('/')
}

function identityFromStats(stats: Stats): SidecarEntryIdentity {
  return {
    exists: true,
    device: String(stats.dev),
    inode: String(stats.ino),
    birthtimeMs: stats.birthtimeMs,
    linkCount: stats.nlink,
    isDirectory: stats.isDirectory(),
    isFile: stats.isFile(),
  }
}

function captureIdentity(absolutePath: string): SidecarEntryIdentity {
  if (!existsSync(absolutePath)) {
    return {
      exists: false,
      device: '',
      inode: '',
      birthtimeMs: 0,
      linkCount: 0,
      isDirectory: false,
      isFile: false,
    }
  }
  const linkStats = lstatSync(absolutePath)
  if (linkStats.isSymbolicLink()) {
    throw new Error(`Workspace sidecar path must not be a symbolic link or junction: ${absolutePath}`)
  }
  const stats = statSync(absolutePath)
  if (stats.isFile() && stats.nlink > 1) {
    throw new Error(`Workspace sidecar file must not be multiply linked: ${absolutePath}`)
  }
  return identityFromStats(stats)
}

function identitiesMatch(left: SidecarEntryIdentity, right: SidecarEntryIdentity): boolean {
  return left.exists === right.exists
    && left.device === right.device
    && left.inode === right.inode
    && left.birthtimeMs === right.birthtimeMs
    && left.linkCount === right.linkCount
    && left.isDirectory === right.isDirectory
    && left.isFile === right.isFile
}

function requireWorkspaceContext(
  workspacePath: string,
  suppliedContext?: ToolExecutionContext | null,
): { context: ToolExecutionContext; workspaceRoot: string } {
  const workspaceRoot = path.resolve(workspacePath)
  const host = getWorkspaceSidecarAuthorityHost()
  const context = suppliedContext ?? host.resolveHostWorkspaceWriteContext(workspaceRoot)
  if (!context) {
    throw new Error('Workspace sidecar mutation requires a Host-registered workspace authority')
  }

  const resolvedRoot = host.resolvePath(context, workspaceRoot, 'write')
  if (
    !resolvedRoot.insideWorkspace
    || normalizeForCompare(resolvedRoot.absolutePath) !== normalizeForCompare(workspaceRoot)
    || normalizeForCompare(context.workspaceRoot ?? '') !== normalizeForCompare(workspaceRoot)
  ) {
    throw new Error('Workspace sidecar mutation requires the exact canonical workspace root')
  }
  return { context, workspaceRoot: resolvedRoot.absolutePath }
}

function resolveReadContext(
  workspacePath: string,
  suppliedContext?: ToolExecutionContext | null,
): { context: ToolExecutionContext; workspaceRoot: string } {
  const workspaceRoot = path.resolve(workspacePath)
  const host = getWorkspaceSidecarAuthorityHost()
  const context = suppliedContext ?? host.createReadContext(workspaceRoot)
  const resolvedRoot = host.resolvePath(context, workspaceRoot, 'read')
  if (
    !resolvedRoot.insideWorkspace
    || normalizeForCompare(resolvedRoot.absolutePath) !== normalizeForCompare(workspaceRoot)
    || normalizeForCompare(context.workspaceRoot ?? '') !== normalizeForCompare(workspaceRoot)
  ) {
    throw new Error('Workspace sidecar read requires the exact workspace root')
  }
  return { context, workspaceRoot: resolvedRoot.absolutePath }
}

/**
 * Resolve an HBS sidecar read to a canonical path while pinning its identity
 * to the exact workspace and rejecting symlink or junction traversal.
 */
export function resolveWorkspaceSidecarReadPath(input: {
  workspacePath: string
  relativePath: string
  context?: ToolExecutionContext | null
}): WorkspaceSidecarReadPath {
  const relativePath = normalizeSidecarRelativePath(input.relativePath)
  const { context, workspaceRoot } = resolveReadContext(input.workspacePath, input.context)
  const requestedAbsolutePath = path.resolve(workspaceRoot, relativePath)
  if (!isPathWithin(workspaceRoot, requestedAbsolutePath)) {
    throw new Error('Workspace sidecar read target must stay inside the workspace')
  }
  const resolved = getWorkspaceSidecarAuthorityHost().resolvePath(context, requestedAbsolutePath, 'read')
  if (
    !resolved.insideWorkspace
    || normalizeForCompare(resolved.absolutePath) !== normalizeForCompare(requestedAbsolutePath)
  ) {
    throw new Error('Workspace sidecar read must not traverse a symbolic link or junction')
  }
  return {
    context,
    workspaceRoot,
    relativePath,
    resolved,
    identity: captureIdentity(resolved.absolutePath),
  }
}

/**
 * Bind an HBS-owned workspace sidecar target to its exact Host-resolved path.
 * A sidecar may never escape the workspace through a symlink or junction.
 */
export function resolveWorkspaceSidecarMutationPath(input: {
  workspacePath: string
  relativePath: string
  context?: ToolExecutionContext | null
}): WorkspaceSidecarMutationPath {
  const relativePath = normalizeSidecarRelativePath(input.relativePath)
  const { context, workspaceRoot } = requireWorkspaceContext(input.workspacePath, input.context)
  const requestedAbsolutePath = path.resolve(workspaceRoot, relativePath)
  if (!isPathWithin(workspaceRoot, requestedAbsolutePath)) {
    throw new Error('Workspace sidecar mutation target must stay inside the workspace')
  }
  const resolved = getWorkspaceSidecarAuthorityHost().resolvePath(context, requestedAbsolutePath, 'write')
  if (
    !resolved.insideWorkspace
    || normalizeForCompare(resolved.absolutePath) !== normalizeForCompare(requestedAbsolutePath)
  ) {
    throw new Error('Workspace sidecar mutation must not traverse a symbolic link or junction')
  }
  return {
    context,
    workspaceRoot,
    relativePath,
    resolved,
    identity: captureIdentity(resolved.absolutePath),
  }
}

/** Re-check context, canonical target, link count, and entry identity at the fs boundary. */
export function revalidateWorkspaceSidecarMutationPath(
  authorized: WorkspaceSidecarMutationPath,
): ResolvedToolExecutionPath {
  const current = getWorkspaceSidecarAuthorityHost().revalidateMutationPath(
    authorized.context,
    authorized.resolved,
  )
  const requestedAbsolutePath = path.resolve(authorized.workspaceRoot, authorized.relativePath)
  if (
    !current.insideWorkspace
    || normalizeForCompare(current.absolutePath) !== normalizeForCompare(requestedAbsolutePath)
  ) {
    throw new Error('Workspace sidecar mutation target changed after authorization')
  }
  const currentIdentity = captureIdentity(current.absolutePath)
  if (!identitiesMatch(authorized.identity, currentIdentity)) {
    throw new Error(`Workspace sidecar entry changed after authorization: ${current.absolutePath}`)
  }
  return current
}

function tightenPosixSidecarDirectoryChain(workspaceRoot: string, targetAbsolutePath: string): void {
  if (process.platform === 'win32') return
  const relative = path.relative(workspaceRoot, targetAbsolutePath)
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return
  }
  const openFlags = (fsConstants.O_RDONLY ?? 0)
    | (fsConstants.O_DIRECTORY ?? 0)
    | (fsConstants.O_NOFOLLOW ?? 0)
  let cursor = workspaceRoot
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, segment)
    const linkStats = lstatSync(cursor, { bigint: true })
    if (linkStats.isSymbolicLink() || !linkStats.isDirectory()) {
      throw new Error(`Workspace sidecar directory chain must contain only real directories: ${cursor}`)
    }
    const dirFd = openSync(cursor, openFlags)
    try {
      const descriptorStats = fstatSync(dirFd, { bigint: true })
      if (
        !descriptorStats.isDirectory()
        || descriptorStats.dev !== linkStats.dev
        || descriptorStats.ino !== linkStats.ino
      ) {
        throw new Error(`Workspace sidecar directory identity changed during verification: ${cursor}`)
      }
      if ((descriptorStats.mode & 0o7777n) !== 0o700n) {
        const canChmod = typeof process.geteuid !== 'function'
          || process.geteuid() === 0
          || descriptorStats.uid === BigInt(process.geteuid())
        if (canChmod) {
          fchmodSync(dirFd, 0o700)
        }
      }
    } finally {
      closeSync(dirFd)
    }
  }
}

function ensureGeneratedSidecarGitignoreSync(input: {
  workspacePath: string
  generatedTopDir: string
  context: ToolExecutionContext
}): void {
  const gitignoreRelativePath = `${input.generatedTopDir}/.gitignore`
  const authorized = resolveWorkspaceSidecarMutationPath({
    workspacePath: input.workspacePath,
    relativePath: gitignoreRelativePath,
    context: input.context,
  })
  if (authorized.identity.exists) return
  const target = revalidateWorkspaceSidecarMutationPath(authorized)
  const flags = fsConstants.O_CREAT
    | fsConstants.O_EXCL
    | fsConstants.O_WRONLY
    | (fsConstants.O_NOFOLLOW ?? 0)
  try {
    const fd = openSync(target.absolutePath, flags, 0o600)
    try {
      writeSync(fd, '*\n', undefined, 'utf8')
    } finally {
      closeSync(fd)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'EEXIST') return
    throw error
  }
}

export function ensureWorkspaceSidecarDirectorySync(input: {
  workspacePath: string
  relativePath: string
  context?: ToolExecutionContext | null
}): WorkspaceSidecarMutationPath {
  const authorized = resolveWorkspaceSidecarMutationPath(input)
  if (authorized.identity.exists && !authorized.identity.isDirectory) {
    throw new Error(`Workspace sidecar directory target is not a directory: ${authorized.resolved.absolutePath}`)
  }
  revalidateWorkspaceSidecarMutationPath(authorized)
  mkdirSync(authorized.resolved.absolutePath, { recursive: true, mode: 0o700 })
  tightenPosixSidecarDirectoryChain(authorized.workspaceRoot, authorized.resolved.absolutePath)

  const current = resolveWorkspaceSidecarMutationPath({
    ...input,
    context: authorized.context,
  })
  if (!current.identity.exists || !current.identity.isDirectory) {
    throw new Error(`Workspace sidecar directory was not created safely: ${current.resolved.absolutePath}`)
  }
  const generatedTopDir = resolveGeneratedWorkspaceSidecarTopDirectory(current.relativePath)
  if (generatedTopDir) {
    ensureGeneratedSidecarGitignoreSync({
      workspacePath: input.workspacePath,
      generatedTopDir,
      context: current.context,
    })
  }
  return current
}
