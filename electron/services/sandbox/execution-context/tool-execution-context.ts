// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { normalizeFilesystemPathForComparison as normalizeForCompare } from '../filesystem/filesystem-path-normalization'
import type {
  ResolvedToolExecutionPath,
  ToolFilesystemOperation,
  ToolExecutionContext,
} from '@shared/tools/toolExecutionContext'

type MainWorkspaceAuthorityRecord = Readonly<{
  workspaceId: string
  rootPath: string
  accessMode: 'read-only' | 'workspace-write'
  revalidateRegistration: () => boolean
  assertReadPath?: (canonicalPath: string) => void
  assertWritePath?: (canonicalPath: string) => void
}>

const mainWorkspaceAuthorities = new WeakMap<object, MainWorkspaceAuthorityRecord>()

function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function resolveCanonicalTarget(requestedAbsolutePath: string): string {
  const lexicalTarget = path.resolve(requestedAbsolutePath)
  let cursor = lexicalTarget
  const unresolvedSegments: string[] = []

  while (true) {
    try {
      const canonicalAncestor = fs.realpathSync.native(cursor)
      const canonicalTarget = unresolvedSegments.length > 0
        ? path.resolve(canonicalAncestor, ...unresolvedSegments)
        : canonicalAncestor
      if (normalizeForCompare(canonicalTarget) !== normalizeForCompare(lexicalTarget)) {
        throw new Error('workspace_path_reparse_escape')
      }
      return canonicalTarget
    } catch (error) {
      if (!isMissingPathError(error)) throw error
      try {
        if (fs.lstatSync(cursor).isSymbolicLink()) {
          throw new Error('workspace_path_unresolved_reparse')
        }
      } catch (lstatError) {
        if (!isMissingPathError(lstatError)) throw lstatError
      }
      const parent = path.dirname(cursor)
      if (parent === cursor) throw new Error('workspace_path_unresolvable')
      const leaf = path.basename(cursor)
      if (process.platform === 'win32' && /[. ]$/u.test(leaf)) {
        throw new Error('workspace_path_reparse_escape')
      }
      unresolvedSegments.unshift(leaf)
      cursor = parent
    }
  }
}

function isPathWithin(rootPath: string, targetPath: string): boolean {
  const relative = path.relative(rootPath, targetPath)
  return relative === '' || (
    relative !== '..'
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative)
  )
}

function requireCurrentAuthority(context: ToolExecutionContext): MainWorkspaceAuthorityRecord {
  const authority = mainWorkspaceAuthorities.get(context as object)
  if (!authority) {
    throw new Error('workspace_authority_not_main_issued')
  }
  if (
    context.workspaceId !== authority.workspaceId
    || !context.workspaceRoot
    || normalizeForCompare(context.workspaceRoot) !== normalizeForCompare(authority.rootPath)
    || !authority.revalidateRegistration()
  ) {
    throw new Error('workspace_authority_registration_changed')
  }
  return authority
}

/**
 * Revalidate an exact Main-issued workspace authority object without projecting
 * or cloning it. The object identity is the unforgeable authority boundary.
 */
export function isCurrentMainWorkspaceToolExecutionContext(
  value: unknown,
): value is ToolExecutionContext {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  try {
    requireCurrentAuthority(value as ToolExecutionContext)
    return true
  } catch {
    return false
  }
}

export function issueMainWorkspaceToolExecutionContext(input: Readonly<{
  workspaceId: string
  rootPath: string
  accessMode: 'read-only' | 'workspace-write'
  revalidateRegistration: () => boolean
  sessionId?: string | null
  actor?: ToolExecutionContext['actor']
  persistence?: ToolExecutionContext['persistence']
}>): ToolExecutionContext {
  const workspaceId = input.workspaceId.trim()
  if (!workspaceId || workspaceId.length > 512) {
    throw new Error('workspace_authority_id_invalid')
  }
  const rootPath = fs.realpathSync.native(path.resolve(input.rootPath))
  if (!input.revalidateRegistration()) {
    throw new Error('workspace_authority_registration_unavailable')
  }
  const context: ToolExecutionContext = Object.freeze({
    contextId: `workspace:${workspaceId}:${randomUUID()}`,
    ...(input.sessionId?.trim() ? { sessionId: input.sessionId.trim() } : {}),
    actor: input.actor ?? 'user',
    workspaceId,
    workspaceRoot: rootPath,
    runPosture: 'normal-task',
    persistence: input.persistence ?? 'workspace',
    source: 'workspace-path',
  })
  mainWorkspaceAuthorities.set(context, Object.freeze({
    workspaceId,
    rootPath,
    accessMode: input.accessMode,
    revalidateRegistration: input.revalidateRegistration,
  }))
  return context
}

export function resolvePathWithinToolExecutionContext(
  context: ToolExecutionContext,
  requestedPath: unknown,
  mode: ToolFilesystemOperation = 'read',
  _options: Readonly<{
    preserveRequestedPath?: boolean
    expandHome?: boolean
  }> = {},
): ResolvedToolExecutionPath {
  const authority = requireCurrentAuthority(context)
  if (
    authority.accessMode === 'read-only'
    && (mode === 'write' || mode === 'manage')
  ) {
    throw new Error('workspace_authority_read_only')
  }
  if (mode === 'execute') {
    throw new Error('workspace_authority_execute_not_supported')
  }
  if (typeof requestedPath !== 'string' || requestedPath.includes('\0')) {
    throw new Error('workspace_path_invalid')
  }
  // Directory entries and returned tool paths are literal filesystem names.
  const normalizedRequest = requestedPath || '.'
  const requestedAbsolutePath = path.isAbsolute(normalizedRequest)
    ? path.resolve(normalizedRequest)
    : path.resolve(authority.rootPath, normalizedRequest)
  const canonicalTarget = resolveCanonicalTarget(requestedAbsolutePath)
  const insideWorkspace = isPathWithin(authority.rootPath, canonicalTarget)
  if (mode === 'read' && authority.assertReadPath) authority.assertReadPath(canonicalTarget)
  else if ((mode === 'write' || mode === 'manage') && authority.assertWritePath) authority.assertWritePath(canonicalTarget)
  else if (!insideWorkspace) {
    throw new Error('workspace_path_outside_registered_root')
  }
  if ((mode === 'write' || mode === 'manage') && fs.existsSync(canonicalTarget)) {
    const stats = fs.lstatSync(canonicalTarget, { bigint: true })
    if (stats.isSymbolicLink()) throw new Error('workspace_mutation_reparse_target')
    if (stats.isFile() && stats.nlink !== 1n) {
      throw new Error('workspace_mutation_multiply_linked_file')
    }
  }
  const relativePath = path.relative(authority.rootPath, canonicalTarget).split(path.sep).join('/') || '.'
  const scopeRoot = insideWorkspace ? authority.rootPath : path.parse(canonicalTarget).root
  return Object.freeze({
    relativePath,
    absolutePath: canonicalTarget,
    insideWorkspace,
    scopeRoot,
    scopeRelativePath: path.relative(scopeRoot, canonicalTarget).split(path.sep).join('/') || '.',
    displayPath: insideWorkspace ? relativePath : canonicalTarget,
  })
}

/** A short-lived Main-only read authority; the original workspace and write scope remain unchanged. */
export function issueMainToolReadExecutionContext(
  source: ToolExecutionContext,
  assertReadPath: (canonicalPath: string) => void,
): ToolExecutionContext {
  const authority = requireCurrentAuthority(source)
  const context = Object.freeze({ ...source, contextId: `read:${randomUUID()}` })
  mainWorkspaceAuthorities.set(context, {
    ...authority,
    accessMode: 'read-only',
    revalidateRegistration: () => { requireCurrentAuthority(source); return true },
    assertReadPath,
  })
  return context
}

/** Host-only, operation-scoped path authority. Project identity remains unchanged. */
export function issueMainToolFilesystemExecutionContext(
  source: ToolExecutionContext,
  access: Readonly<{
    write: boolean
    assertPath: (canonicalPath: string, operation: 'read' | 'write') => void
    readSliceVerification?: Readonly<{
      isVerified: () => boolean
      markVerified: () => void
    }>
  }>,
): ToolExecutionContext {
  const authority = requireCurrentAuthority(source)
  const context = Object.freeze({ ...source, contextId: `filesystem:${randomUUID()}` })
  mainWorkspaceAuthorities.set(context, {
    ...authority,
    accessMode: access.write ? 'workspace-write' : 'read-only',
    revalidateRegistration: () => {
      if (!access.write && access.readSliceVerification?.isVerified()) {
        return true
      }
      requireCurrentAuthority(source)
      if (!access.write) {
        access.readSliceVerification?.markVerified()
      }
      return true
    },
    assertReadPath: target => access.assertPath(target, 'read'),
    assertWritePath: target => access.assertPath(target, 'write'),
  })
  return context
}

/** Atomic replacement needs one Host-created sibling, not a directory-wide grant. */
export function issueMainFileStagingExecutionContext(source: ToolExecutionContext, target: ResolvedToolExecutionPath, stagingPath: string): ToolExecutionContext {
  const authority = requireCurrentAuthority(source)
  revalidateResolvedToolExecutionMutationPath(source, target)
  if (!authority.assertWritePath) return source
  if (normalizeForCompare(path.dirname(stagingPath)) !== normalizeForCompare(path.dirname(target.absolutePath))) {
    throw new Error('workspace_staging_parent_mismatch')
  }
  return issueMainToolFilesystemExecutionContext(source, { write: true, assertPath: (candidate, operation) => {
    if (normalizeForCompare(candidate) === normalizeForCompare(stagingPath)) {
      revalidateResolvedToolExecutionMutationPath(source, target)
      return
    }
    resolvePathWithinToolExecutionContext(source, candidate, operation)
  } })
}

export function revalidateResolvedToolExecutionMutationPath(
  context: ToolExecutionContext,
  resolvedPath: ResolvedToolExecutionPath,
  mode: Extract<ToolFilesystemOperation, 'write' | 'manage'> = 'write',
): ResolvedToolExecutionPath {
  const current = resolvePathWithinToolExecutionContext(context, resolvedPath.absolutePath, mode)
  if (
    normalizeForCompare(current.absolutePath) !== normalizeForCompare(resolvedPath.absolutePath)
    || normalizeForCompare(current.scopeRoot) !== normalizeForCompare(resolvedPath.scopeRoot)
    || current.scopeRelativePath !== resolvedPath.scopeRelativePath
  ) {
    throw new Error('workspace_mutation_target_changed')
  }
  return current
}

export function resetMainWorkspaceToolExecutionAuthoritiesForTests(): void {
  // WeakMap authority expires with the issued context; there is no global
  // serializable token table to reset or exhaust.
}

export function releaseMainWorkspaceToolExecutionContext(context: unknown): void {
  if (!context || typeof context !== 'object' || Array.isArray(context)) return
  mainWorkspaceAuthorities.delete(context)
}
