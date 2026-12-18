// SPDX-License-Identifier: MPL-2.0
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  ftruncateSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  writeFileSync,
  type BigIntStats,
} from 'fs'
import path from 'path'
import type { AssetEnvelope, AssetKind, AssetManifest } from '@shared/assets/assetContracts'
import type {
  ResolvedToolExecutionPath,
  ToolExecutionContext,
} from '@shared/tools/toolExecutionContext'
import {
  revalidateResolvedToolExecutionMutationPath,
  resolvePathWithinToolExecutionContext,
} from '../sandbox/execution-context/tool-execution-context'
import { normalizeFilesystemPathForComparison } from '../sandbox/filesystem/filesystem-path-normalization'

export type AssetStoreScope = 'profile' | 'workspace'

export interface FileAssetStoreRoots {
  profileRoot: string
  workspaceRoot?: string
}

export interface AssetManifestRecord<TAsset extends AssetEnvelope = AssetManifest> {
  manifestPath: string
  asset: TAsset
}

interface FileIdentitySnapshot {
  deviceId: string
  fileId: string
}

/**
 * Main-process-only authority retained from Host authorization until the
 * concrete filesystem sink. It must never be serialized to renderer or
 * Provider inputs.
 */
export interface AuthorizedFileAssetMutationOperation {
  executionContext: ToolExecutionContext
  operationRootPath: string
  operationRoot: ResolvedToolExecutionPath
  operationRootIdentity: FileIdentitySnapshot | null
  activatedOperationRootIdentity?: FileIdentitySnapshot
}

export interface AuthorizedFileAssetMutationTarget {
  operation: AuthorizedFileAssetMutationOperation
  requestedPath: string
  target: ResolvedToolExecutionPath
  targetKind: 'file' | 'directory'
  targetIdentity: FileIdentitySnapshot | null
}

const ASSET_DIRECTORY_NAMES: Record<AssetKind, string> = {
  'agent-profile': 'agents',
  'prompt-module': 'prompt-modules',
  'tool-preset': 'tool-presets',
  'mcp-server': 'mcp',
  skill: 'skills',
  'knowledge-pack': 'knowledge',
  'workspace-policy': 'policy',
  'plan-template': 'plans',
  'personal-command': 'personal-commands',
  'prompt-pack': 'prompt-packs',
}

function ensureDirectory(directoryPath: string): string {
  mkdirSync(directoryPath, { recursive: true })
  return directoryPath
}

function normalizeForCompare(value: string): string {
  return normalizeFilesystemPathForComparison(value)
}

function isPathWithin(rootPath: string, targetPath: string): boolean {
  const relative = path.relative(normalizeForCompare(rootPath), normalizeForCompare(targetPath))
  return relative === ''
    || (relative !== '..'
      && !relative.startsWith(`..${path.sep}`)
      && !path.isAbsolute(relative))
}

function resolveCanonicalRootAnchor(rootPath: string): string {
  const lexicalRoot = path.resolve(rootPath)
  let cursor = lexicalRoot
  const missingSegments: string[] = []
  while (true) {
    try {
      const canonicalAncestor = realpathSync.native(cursor)
      return missingSegments.length > 0
        ? path.resolve(canonicalAncestor, ...missingSegments)
        : canonicalAncestor
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
      const parent = path.dirname(cursor)
      if (parent === cursor) return lexicalRoot
      missingSegments.unshift(path.basename(cursor))
      cursor = parent
    }
  }
}

function resolveCanonicalOperationRoot(
  executionContext: ToolExecutionContext,
  operationRootPath: string,
): string {
  const lexicalRoot = path.resolve(operationRootPath)
  const canonicalWorkspaceRoot = executionContext.workspaceRoot
    ? path.resolve(executionContext.workspaceRoot)
    : null
  if (!canonicalWorkspaceRoot) {
    return resolveCanonicalRootAnchor(lexicalRoot)
  }

  let cursor = lexicalRoot
  const segmentsBelowWorkspace: string[] = []
  while (true) {
    try {
      const realCursor = realpathSync.native(cursor)
      if (normalizeForCompare(realCursor) === normalizeForCompare(canonicalWorkspaceRoot)) {
        return segmentsBelowWorkspace.length > 0
          ? path.resolve(canonicalWorkspaceRoot, ...segmentsBelowWorkspace)
          : canonicalWorkspaceRoot
      }
      const stats = lstatSync(cursor, { bigint: true })
      if (stats.isSymbolicLink()) {
        throw new Error(`Asset mutation does not allow a symbolic link or junction: ${cursor}`)
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
      try {
        if (lstatSync(cursor, { bigint: true }).isSymbolicLink()) {
          throw new Error(`Asset mutation does not allow a symbolic link or junction: ${cursor}`)
        }
      } catch (lstatError) {
        const lstatCode = (lstatError as NodeJS.ErrnoException | null)?.code
        if (lstatCode !== 'ENOENT' && lstatCode !== 'ENOTDIR') throw lstatError
      }
    }
    const parent = path.dirname(cursor)
    if (parent === cursor) return lexicalRoot
    segmentsBelowWorkspace.unshift(path.basename(cursor))
    cursor = parent
  }
}

function rebaseOntoCanonicalOperationRoot(
  operation: AuthorizedFileAssetMutationOperation,
  requestedPath: string,
): string {
  const resolved = path.resolve(requestedPath)
  const canonicalRoot = operation.operationRoot.absolutePath
  if (isPathWithin(operation.operationRootPath, resolved)) {
    const relative = path.relative(path.resolve(operation.operationRootPath), resolved)
    return relative ? path.resolve(canonicalRoot, relative) : canonicalRoot
  }
  if (isPathWithin(canonicalRoot, resolved)) {
    const relative = path.relative(path.resolve(canonicalRoot), resolved)
    return relative ? path.resolve(canonicalRoot, relative) : canonicalRoot
  }
  throw new Error(`Asset mutation target is outside the operation root: ${requestedPath}`)
}

type AssetFileStats = NonNullable<ReturnType<typeof lstatSync>>

function readIdentity(stats: AssetFileStats): FileIdentitySnapshot {
  const bigintStats = stats as unknown as {
    dev: bigint | number
    ino: bigint | number
  }
  return {
    deviceId: bigintStats.dev.toString(),
    fileId: bigintStats.ino.toString(),
  }
}

function sameIdentity(left: FileIdentitySnapshot, right: FileIdentitySnapshot): boolean {
  return left.deviceId === right.deviceId
    && left.fileId === right.fileId
}

function readExistingIdentity(targetPath: string, expectedKind: 'file' | 'directory'): FileIdentitySnapshot | null {
  let stats: AssetFileStats
  try {
    stats = lstatSync(targetPath, { bigint: true }) as unknown as AssetFileStats
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw error
  }
  if (stats.isSymbolicLink()) {
    throw new Error(`Asset mutation does not allow a symbolic link or junction: ${targetPath}`)
  }
  if (expectedKind === 'directory' && !stats.isDirectory()) {
    throw new Error(`Asset operation root is not a directory: ${targetPath}`)
  }
  if (expectedKind === 'file' && !stats.isFile()) {
    throw new Error(`Asset mutation target is not a regular file: ${targetPath}`)
  }
  return readIdentity(stats)
}

function assertSameResolvedMutationPath(
  expected: ResolvedToolExecutionPath,
  current: ResolvedToolExecutionPath,
): void {
  if (
    normalizeForCompare(expected.absolutePath) !== normalizeForCompare(current.absolutePath)
    || normalizeForCompare(expected.scopeRoot) !== normalizeForCompare(current.scopeRoot)
    || expected.insideWorkspace !== current.insideWorkspace
    || expected.scopeRelativePath !== current.scopeRelativePath
  ) {
    throw new Error(`Asset mutation target changed after authorization: ${expected.absolutePath}`)
  }
}

function assertLexicalPathHasNoLinks(operationRootPath: string, requestedPath: string): void {
  const resolvedRoot = path.resolve(operationRootPath)
  const canonicalRoot = resolveCanonicalRootAnchor(resolvedRoot)
  const resolvedTarget = path.resolve(requestedPath)
  let relative: string
  if (isPathWithin(resolvedRoot, resolvedTarget)) {
    relative = path.relative(resolvedRoot, resolvedTarget)
  } else if (isPathWithin(canonicalRoot, resolvedTarget)) {
    relative = path.relative(canonicalRoot, resolvedTarget)
  } else {
    throw new Error(`Asset mutation target is outside the operation root: ${requestedPath}`)
  }

  const segments = relative.split(path.sep).filter(Boolean)
  for (let index = 0; index < segments.length; index += 1) {
    const candidate = path.resolve(canonicalRoot, ...segments.slice(0, index + 1))
    try {
      const stats = lstatSync(candidate, { bigint: true })
      if (stats.isSymbolicLink()) {
        throw new Error(`Asset mutation does not allow a symbolic link or junction: ${candidate}`)
      }
      const realCandidate = realpathSync.native(candidate)
      if (!isPathWithin(canonicalRoot, realCandidate)) {
        throw new Error(`Asset mutation target escaped the canonical operation root: ${candidate}`)
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
    }
  }
}

export function authorizeFileAssetMutationOperation(input: {
  executionContext: ToolExecutionContext
  operationRootPath: string
}): AuthorizedFileAssetMutationOperation {
  const operationRootPath = path.resolve(input.operationRootPath)
  const canonicalOperationRootPath = resolveCanonicalOperationRoot(
    input.executionContext,
    operationRootPath,
  )
  const operationRoot = resolvePathWithinToolExecutionContext(
    input.executionContext,
    canonicalOperationRootPath,
    'write',
  )
  if (normalizeForCompare(canonicalOperationRootPath) !== normalizeForCompare(operationRoot.absolutePath)) {
    throw new Error(`Asset operation root must be a canonical directory without links: ${operationRootPath}`)
  }
  assertLexicalPathHasNoLinks(operationRoot.absolutePath, operationRoot.absolutePath)
  return {
    executionContext: input.executionContext,
    operationRootPath,
    operationRoot,
    operationRootIdentity: readExistingIdentity(operationRoot.absolutePath, 'directory'),
  }
}

export function authorizeFileAssetMutationTarget(input: {
  operation: AuthorizedFileAssetMutationOperation
  requestedPath: string
  targetKind?: 'file' | 'directory'
}): AuthorizedFileAssetMutationTarget {
  const requestedPath = path.resolve(input.requestedPath)
  const targetKind = input.targetKind ?? 'file'
  const canonicalRequestedPath = rebaseOntoCanonicalOperationRoot(input.operation, requestedPath)
  const target = resolvePathWithinToolExecutionContext(
    input.operation.executionContext,
    canonicalRequestedPath,
    'write',
  )
  if (normalizeForCompare(canonicalRequestedPath) !== normalizeForCompare(target.absolutePath)) {
    throw new Error(`Asset mutation target must be canonical and cannot traverse links: ${requestedPath}`)
  }
  if (!isPathWithin(input.operation.operationRoot.absolutePath, target.absolutePath)) {
    throw new Error(`Asset mutation target is outside the canonical operation root: ${target.absolutePath}`)
  }
  assertLexicalPathHasNoLinks(input.operation.operationRoot.absolutePath, target.absolutePath)
  return {
    operation: input.operation,
    requestedPath,
    target,
    targetKind,
    targetIdentity: readExistingIdentity(target.absolutePath, targetKind),
  }
}

function revalidateAuthorizedOperation(
  operation: AuthorizedFileAssetMutationOperation,
  allowSinkCreatedRoot: boolean,
): ResolvedToolExecutionPath {
  const canonicalOperationRootPath = resolveCanonicalOperationRoot(
    operation.executionContext,
    operation.operationRootPath,
  )
  const current = resolvePathWithinToolExecutionContext(
    operation.executionContext,
    canonicalOperationRootPath,
    'write',
  )
  assertSameResolvedMutationPath(operation.operationRoot, current)
  revalidateResolvedToolExecutionMutationPath(operation.executionContext, current, 'write')
  if (normalizeForCompare(canonicalOperationRootPath) !== normalizeForCompare(current.absolutePath)) {
    throw new Error(`Asset operation root changed through a link: ${operation.operationRootPath}`)
  }
  assertLexicalPathHasNoLinks(current.absolutePath, current.absolutePath)
  const identity = readExistingIdentity(current.absolutePath, 'directory')
  const expectedIdentity = operation.activatedOperationRootIdentity ?? operation.operationRootIdentity
  if (!expectedIdentity && identity && !allowSinkCreatedRoot) {
    throw new Error(`Asset operation root appeared after authorization: ${operation.operationRootPath}`)
  }
  if (expectedIdentity && (!identity || !sameIdentity(expectedIdentity, identity))) {
    throw new Error(`Asset operation root changed after authorization: ${operation.operationRootPath}`)
  }
  return current
}

function activateSinkCreatedOperationRoot(operation: AuthorizedFileAssetMutationOperation): void {
  const identity = readExistingIdentity(operation.operationRoot.absolutePath, 'directory')
  if (!identity) {
    throw new Error(`Asset operation root was not created: ${operation.operationRootPath}`)
  }
  if (!operation.operationRootIdentity && !operation.activatedOperationRootIdentity) {
    operation.activatedOperationRootIdentity = identity
  }
  revalidateAuthorizedOperation(operation, true)
}

function revalidateAuthorizedTarget(
  authority: AuthorizedFileAssetMutationTarget,
): ResolvedToolExecutionPath {
  revalidateAuthorizedOperation(authority.operation, Boolean(authority.operation.activatedOperationRootIdentity))
  const canonicalRequestedPath = rebaseOntoCanonicalOperationRoot(authority.operation, authority.requestedPath)
  const current = resolvePathWithinToolExecutionContext(
    authority.operation.executionContext,
    canonicalRequestedPath,
    'write',
  )
  assertSameResolvedMutationPath(authority.target, current)
  revalidateResolvedToolExecutionMutationPath(authority.operation.executionContext, current, 'write')
  if (normalizeForCompare(canonicalRequestedPath) !== normalizeForCompare(current.absolutePath)) {
    throw new Error(`Asset mutation target changed through a link: ${authority.requestedPath}`)
  }
  if (!isPathWithin(authority.operation.operationRoot.absolutePath, current.absolutePath)) {
    throw new Error(`Asset mutation target escaped the canonical operation root: ${current.absolutePath}`)
  }
  assertLexicalPathHasNoLinks(authority.operation.operationRoot.absolutePath, current.absolutePath)
  const identity = readExistingIdentity(current.absolutePath, authority.targetKind)
  if (!authority.targetIdentity && identity) {
    throw new Error(`Asset mutation target appeared after authorization: ${authority.requestedPath}`)
  }
  if (authority.targetIdentity && (!identity || !sameIdentity(authority.targetIdentity, identity))) {
    throw new Error(`Asset mutation target changed after authorization: ${authority.requestedPath}`)
  }
  return current
}

function writeAuthorizedUtf8File(
  authority: AuthorizedFileAssetMutationTarget,
  content: string,
): void {
  if (authority.targetKind !== 'file') {
    throw new Error(`Asset write target must be a regular file: ${authority.requestedPath}`)
  }
  revalidateAuthorizedOperation(authority.operation, false)
  const targetPath = authority.target.absolutePath
  ensureDirectory(path.dirname(targetPath))
  activateSinkCreatedOperationRoot(authority.operation)
  revalidateAuthorizedTarget(authority)

  const createExclusively = authority.targetIdentity === null
  const flags = constants.O_WRONLY
    | constants.O_CREAT
    | constants.O_NOFOLLOW
    | (createExclusively ? constants.O_EXCL : 0)
  const descriptor = openSync(targetPath, flags, 0o666)
  try {
    const descriptorStats = fstatSync(descriptor, { bigint: true })
    if (!descriptorStats.isFile()) {
      throw new Error(`Asset mutation descriptor is not a regular file: ${authority.requestedPath}`)
    }
    const descriptorIdentity = readIdentity(descriptorStats as unknown as AssetFileStats)
    if (authority.targetIdentity && !sameIdentity(authority.targetIdentity, descriptorIdentity)) {
      throw new Error(`Asset mutation descriptor changed after authorization: ${authority.requestedPath}`)
    }
    const pathStats = lstatSync(targetPath, { bigint: true })
    if (
      pathStats.isSymbolicLink()
      || !sameIdentity(
        descriptorIdentity,
        readIdentity(pathStats as unknown as AssetFileStats),
      )
    ) {
      throw new Error(`Asset mutation path no longer names the authorized descriptor: ${authority.requestedPath}`)
    }
    revalidateResolvedToolExecutionMutationPath(
      authority.operation.executionContext,
      authority.target,
      'write',
    )
    ftruncateSync(descriptor, 0)
    writeFileSync(descriptor, content, 'utf8')
  } finally {
    closeSync(descriptor)
  }
}

export function getAssetDirectoryName(kind: AssetKind): string {
  return ASSET_DIRECTORY_NAMES[kind]
}

export function getScopedAssetRoot(roots: FileAssetStoreRoots, scope: AssetStoreScope): string {
  if (scope === 'profile') {
    return roots.profileRoot
  }

  if (!roots.workspaceRoot) {
    throw new Error('workspaceRoot is required when accessing workspace-scoped assets.')
  }

  return roots.workspaceRoot
}

export function getAssetDirectory(roots: FileAssetStoreRoots, scope: AssetStoreScope, kind: AssetKind): string {
  return path.join(getScopedAssetRoot(roots, scope), getAssetDirectoryName(kind))
}

export function ensureAssetDirectory(
  roots: FileAssetStoreRoots,
  scope: AssetStoreScope,
  kind: AssetKind,
): string {
  return ensureDirectory(getAssetDirectory(roots, scope, kind))
}

export function listAssetManifestPaths(
  roots: FileAssetStoreRoots,
  scope: AssetStoreScope,
  kind: AssetKind,
): string[] {
  const assetDirectory = getAssetDirectory(roots, scope, kind)
  if (!existsSync(assetDirectory)) {
    return []
  }

  return readdirSync(assetDirectory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(assetDirectory, entry.name)
    if (entry.isFile() && entry.name.endsWith('.json')) {
      return [entryPath]
    }

    if (!entry.isDirectory()) {
      return []
    }

    const manifestCandidates = ['module.json', 'asset.json', 'skill.json', 'server.json', 'pack.json']
      .map((fileName) => path.join(entryPath, fileName))
      .filter((candidatePath) => existsSync(candidatePath))

    return manifestCandidates
  })
}

export function readAssetManifest<TAsset extends AssetEnvelope = AssetManifest>(manifestPath: string): TAsset {
  const raw = readFileSync(manifestPath, 'utf8')
  return JSON.parse(raw.startsWith('\uFEFF') ? raw.slice(1) : raw) as TAsset
}

export function writeAssetManifest<TAsset extends AssetEnvelope>(
  manifestPath: string,
  asset: TAsset,
  authority?: AuthorizedFileAssetMutationTarget,
): void {
  const content = `${JSON.stringify(asset, null, 2)}\n`
  if (authority) {
    if (normalizeForCompare(manifestPath) !== normalizeForCompare(authority.requestedPath)) {
      throw new Error('Asset manifest path does not match its Host-authorized target')
    }
    writeAuthorizedUtf8File(authority, content)
    return
  }
  ensureDirectory(path.dirname(manifestPath))
  writeFileSync(manifestPath, content, 'utf8')
}

function resolveAssetSiblingPath(manifestPath: string, relativePath: string): string {
  const normalizedRelativePath = relativePath.trim()
  if (!normalizedRelativePath) {
    throw new Error('asset file path is required')
  }
  if (normalizedRelativePath.includes('\0') || path.isAbsolute(normalizedRelativePath)) {
    throw new Error(`asset file path must be relative: ${relativePath}`)
  }

  const assetDirectory = path.resolve(path.dirname(manifestPath))
  const filePath = path.resolve(assetDirectory, normalizedRelativePath)
  const relative = path.relative(assetDirectory, filePath)
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`asset file path is outside the asset directory: ${relativePath}`)
  }
  return filePath
}

/** Stage both files before exposing either. The manifest is published last. */
export function publishAssetWithCompanions(input: {
  root: string
  manifestPath: string
  asset: AssetManifest
  files: Record<string, string>
  authority?: AuthorizedFileAssetMutationTarget
  createOnly?: boolean
  assertCurrent?(): void
}): void {
  const { root, manifestPath, asset, authority } = input
  const operation = authority?.operation
  const effectiveRoot = operation ? operation.operationRoot.absolutePath : resolveCanonicalRootAnchor(root)
  const effectiveManifestPath = authority
    ? authority.target.absolutePath
    : path.resolve(effectiveRoot, path.relative(path.resolve(root), path.resolve(manifestPath)))
  const directory = path.dirname(effectiveManifestPath)
  const entries = [
    ...Object.entries(input.files).map(([name, content]) => ({
      requestedTarget: resolveAssetSiblingPath(manifestPath, name),
      target: resolveAssetSiblingPath(effectiveManifestPath, name),
      content,
    })),
    {
      requestedTarget: manifestPath,
      target: effectiveManifestPath,
      content: `${JSON.stringify(asset, null, 2)}\n`,
    },
  ]
  assertLexicalPathHasNoLinks(effectiveRoot, directory)
  if (operation) revalidateAuthorizedOperation(operation, false)
  const expected = entries.map(({ requestedTarget, target }) => {
    assertLexicalPathHasNoLinks(effectiveRoot, target)
    const approved = requestedTarget === manifestPath
      ? authority
      : operation
        ? authorizeFileAssetMutationTarget({ operation, requestedPath: requestedTarget })
        : undefined
    const identity = readExistingIdentity(target, 'file')
    if (input.createOnly && identity) throw new Error('asset_import_destination_exists')
    // Keep the existing target's write permission meaningful even though a
    // directory rename by itself could bypass it.
    let before: BigIntStats | undefined
    if (identity) {
      const descriptor = openSync(target, constants.O_RDWR | constants.O_NOFOLLOW)
      try {
        const stats = fstatSync(descriptor, { bigint: true })
        if (!sameIdentity(identity, readIdentity(stats as unknown as AssetFileStats))) throw new Error('asset_changed_since_review')
        before = stats
      } finally { closeSync(descriptor) }
    }
    return { approved, identity, before }
  })
  ensureDirectory(directory)
  if (operation) activateSinkCreatedOperationRoot(operation)
  assertLexicalPathHasNoLinks(effectiveRoot, directory)
  const directoryIdentity = readExistingIdentity(directory, 'directory')!
  const staging = mkdtempSync(path.join(directory, '.asset-write-'))
  const stagingIdentity = readExistingIdentity(staging, 'directory')!
  const stages = entries.map((entry, index) => ({ ...entry, ...expected[index], next: path.join(staging, `${index}.new`), backup: path.join(staging, `${index}.bak`), installed: false, nextIdentity: null as FileIdentitySnapshot | null, published: undefined as BigIntStats | undefined }))
  let retainRecovery = false
  const assertDirectory = () => {
    assertLexicalPathHasNoLinks(effectiveRoot, staging)
    const current = readExistingIdentity(directory, 'directory'), currentStaging = readExistingIdentity(staging, 'directory')
    if (!current || !sameIdentity(current, directoryIdentity) || !currentStaging || !sameIdentity(currentStaging, stagingIdentity)) throw new Error('asset_changed_since_review')
  }
  const sameContents = (before: BigIntStats, after: BigIntStats) => (
    sameIdentity(readIdentity(before as unknown as AssetFileStats), readIdentity(after as unknown as AssetFileStats))
    && before.size === after.size && before.mtimeNs === after.mtimeNs
  )
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024)
    for (const stage of stages) {
      assertDirectory()
      const mode = stage.before === undefined ? 0o666 : Number(stage.before.mode) & 0o777
      if (stage.before) {
        const previous = openSync(stage.target, constants.O_RDONLY | constants.O_NOFOLLOW)
        try {
          if (!sameContents(stage.before, fstatSync(previous, { bigint: true }))) throw new Error('asset_changed_since_review')
          const backup = openSync(stage.backup, 'wx', mode)
          try {
            let bytes: number
            while ((bytes = readSync(previous, buffer, 0, buffer.length, null)) > 0) writeFileSync(backup, buffer.subarray(0, bytes))
            fsyncSync(backup)
          } finally { closeSync(backup) }
          if (!sameContents(stage.before, fstatSync(previous, { bigint: true }))) throw new Error('asset_changed_since_review')
        } finally { closeSync(previous) }
      }
      const descriptor = openSync(stage.next, 'wx', mode)
      try { writeFileSync(descriptor, stage.content, 'utf8'); fsyncSync(descriptor) }
      finally { closeSync(descriptor) }
      stage.nextIdentity = readExistingIdentity(stage.next, 'file')
    }
    input.assertCurrent?.()
    for (const stage of stages) {
      assertDirectory()
      const parentDirectory = path.dirname(stage.target)
      if (normalizeForCompare(parentDirectory) !== normalizeForCompare(directory)) {
        assertLexicalPathHasNoLinks(effectiveRoot, parentDirectory)
        ensureDirectory(parentDirectory)
        assertLexicalPathHasNoLinks(effectiveRoot, parentDirectory)
      }
      const next = readExistingIdentity(stage.next, 'file')
      if (!next || !stage.nextIdentity || !sameIdentity(next, stage.nextIdentity)) throw new Error('asset_changed_since_review')
      if (stage.approved) revalidateAuthorizedTarget(stage.approved)
      const current = readExistingIdentity(stage.target, 'file')
      if (stage.identity ? !current || !sameIdentity(stage.identity, current) : current) throw new Error('asset_changed_since_review')
      if (stage.before && !sameContents(stage.before, lstatSync(stage.target, { bigint: true }))) throw new Error('asset_changed_since_review')
      // Replace each complete file in one step. A process interruption between
      // replacements leaves both paths readable and the prior bytes in staging.
      if (stage.before) {
        renameSync(stage.next, stage.target)
        stage.installed = true
      } else {
        try {
          // No-clobber publication for an initially absent target.
          linkSync(stage.next, stage.target)
          stage.installed = true
        } catch (error) {
          if (!['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
          // Some user-selected filesystems have no hardlinks. Keep exclusive
          // creation and exact identity even there.
          const descriptor = openSync(stage.target, 'wx', 0o666)
          try {
            stage.installed = true
            stage.nextIdentity = readIdentity(fstatSync(descriptor, { bigint: true }) as unknown as AssetFileStats)
            writeFileSync(descriptor, stage.content, 'utf8'); fsyncSync(descriptor)
          } finally { closeSync(descriptor) }
        }
        rmSync(stage.next)
      }
      stage.published = lstatSync(stage.target, { bigint: true })
    }
  } catch (error) {
    try {
      for (const stage of [...stages].reverse()) {
        if (!stage.installed) continue
        assertDirectory()
        const current = readExistingIdentity(stage.target, 'file')
        if (!current || !stage.nextIdentity || !sameIdentity(current, stage.nextIdentity)) throw new Error('asset_changed_since_review')
        if (stage.published && !sameContents(stage.published, lstatSync(stage.target, { bigint: true }))) throw new Error('asset_changed_since_review')
        if (stage.before) renameSync(stage.backup, stage.target)
        else rmSync(stage.target)
      }
    } catch (rollbackError) {
      retainRecovery = true
      throw new AggregateError([error, rollbackError], `asset_companion_publication_unknown: ${staging}`)
    }
    throw error
  } finally {
    if (!retainRecovery) {
      // Publication or rollback has already settled; staging cleanup is separate.
      try {
        assertDirectory()
        for (const stage of stages) { rmSync(stage.next, { force: true }); rmSync(stage.backup, { force: true }) }
        rmdirSync(staging)
      } catch (error) { console.warn('[Assets] Could not clean staged asset bytes:', error) }
    }
  }
}

export function readProfileAssetImportFile(root: string, target: string): string | undefined {
  const canonicalRoot = resolveCanonicalRootAnchor(root)
  const resolvedTarget = isPathWithin(root, target)
    ? path.resolve(canonicalRoot, path.relative(path.resolve(root), path.resolve(target)))
    : path.resolve(target)
  assertLexicalPathHasNoLinks(canonicalRoot, resolvedTarget)
  const identity = readExistingIdentity(resolvedTarget, 'file')
  if (!identity) return
  const descriptor = openSync(resolvedTarget, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const stats = fstatSync(descriptor, { bigint: true })
    if (!stats.isFile() || !sameIdentity(identity, readIdentity(stats as unknown as AssetFileStats))) throw new Error('asset_changed_since_review')
    return readFileSync(descriptor, 'utf8')
  } finally { closeSync(descriptor) }
}

export function writeAssetFiles(
  manifestPath: string,
  files: Record<string, string>,
  authorities?: Record<string, AuthorizedFileAssetMutationTarget>,
): void {
  for (const [relativePath, content] of Object.entries(files)) {
    const filePath = resolveAssetSiblingPath(manifestPath, relativePath)
    const authority = authorities?.[relativePath]
    if (authorities && !authority) {
      throw new Error(`Asset companion file is missing Host authority: ${relativePath}`)
    }
    if (authority) {
      if (normalizeForCompare(filePath) !== normalizeForCompare(authority.requestedPath)) {
        throw new Error(`Asset companion path does not match its Host-authorized target: ${relativePath}`)
      }
      writeAuthorizedUtf8File(authority, content)
      continue
    }
    ensureDirectory(path.dirname(filePath))
    writeFileSync(filePath, content, 'utf8')
  }
}

function scanAuthorizedDeletionTree(targetPath: string): void {
  const stats = lstatSync(targetPath, { bigint: true })
  if (stats.isSymbolicLink()) {
    throw new Error(`Asset deletion does not allow a symbolic link or junction: ${targetPath}`)
  }
  if (stats.isFile()) {
    return
  }
  if (!stats.isDirectory()) {
    throw new Error(`Asset deletion encountered an unsupported filesystem entry: ${targetPath}`)
  }
  for (const entry of readdirSync(targetPath, { withFileTypes: true })) {
    scanAuthorizedDeletionTree(path.join(targetPath, entry.name))
  }
}

export function removeAuthorizedAssetDirectory(input: {
  directory: AuthorizedFileAssetMutationTarget
  manifestPath: string
}): boolean {
  const { directory } = input
  if (directory.targetKind !== 'directory') {
    throw new Error(`Asset deletion target must be a directory: ${directory.requestedPath}`)
  }
  const manifestPath = path.resolve(input.manifestPath)
  if (!isPathWithin(directory.requestedPath, manifestPath) && !isPathWithin(directory.target.absolutePath, manifestPath)) {
    throw new Error(`Asset manifest is outside the authorized deletion target: ${manifestPath}`)
  }

  revalidateAuthorizedOperation(directory.operation, false)
  revalidateAuthorizedTarget(directory)
  const targetDirectoryPath = directory.target.absolutePath
  const targetManifestPath = isPathWithin(directory.requestedPath, manifestPath)
    ? path.resolve(targetDirectoryPath, path.relative(path.resolve(directory.requestedPath), manifestPath))
    : manifestPath
  if (!existsSync(targetDirectoryPath) || !existsSync(targetManifestPath)) {
    return false
  }
  scanAuthorizedDeletionTree(targetDirectoryPath)
  revalidateAuthorizedTarget(directory)
  rmSync(targetDirectoryPath, { recursive: true, force: true })
  return true
}

/**
 * Removes a profile-owned asset directory. Profile assets live under the
 * Main-owned application storage root, so they are not governed by a session
 * command sandbox. Keep the symlink checks used by workspace deletion before
 * entering the filesystem sink.
 */
export function removeProfileAssetDirectory(input: {
  profileRoot: string
  directoryPath: string
  manifestPath: string
}): boolean {
  const profileRoot = path.resolve(input.profileRoot)
  const directoryPath = path.resolve(input.directoryPath)
  const manifestPath = path.resolve(input.manifestPath)
  if (!isPathWithin(profileRoot, directoryPath) || !isPathWithin(directoryPath, manifestPath)) {
    throw new Error('Profile asset deletion target is outside the profile asset root')
  }
  const canonicalProfileRoot = resolveCanonicalRootAnchor(profileRoot)
  const canonicalDirectoryPath = path.resolve(canonicalProfileRoot, path.relative(profileRoot, directoryPath))
  const canonicalManifestPath = path.resolve(canonicalDirectoryPath, path.relative(directoryPath, manifestPath))
  assertLexicalPathHasNoLinks(canonicalProfileRoot, canonicalDirectoryPath)
  if (!existsSync(canonicalDirectoryPath) || !existsSync(canonicalManifestPath)) return false
  scanAuthorizedDeletionTree(canonicalDirectoryPath)
  rmSync(canonicalDirectoryPath, { recursive: true, force: true })
  return true
}

export function createFileAssetStore(roots: FileAssetStoreRoots) {
  return {
    roots,
    getScopedRoot(scope: AssetStoreScope) {
      return getScopedAssetRoot(roots, scope)
    },
    getAssetDirectory(scope: AssetStoreScope, kind: AssetKind) {
      return getAssetDirectory(roots, scope, kind)
    },
    ensureAssetDirectory(scope: AssetStoreScope, kind: AssetKind) {
      return ensureAssetDirectory(roots, scope, kind)
    },
    listAssetManifestPaths(scope: AssetStoreScope, kind: AssetKind) {
      return listAssetManifestPaths(roots, scope, kind)
    },
    readAssetManifest,
    writeAssetManifest,
    writeAssetFiles,
  }
}
