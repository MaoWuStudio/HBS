// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import { parentPort, threadId, type MessagePort } from 'node:worker_threads'
import {
  DirectoryPrefetch, METADATA_BATCH_ENTRIES, type DirectoryChild, type DirectoryEntryObservation, type DirectoryInspection,
  restoreTraversalError, type DirectoryName, type DirectoryQuery, type InspectionReply,
} from './workspace-directory-prefetch'
import type { ResolvedToolExecutionPath } from '@shared/tools/toolExecutionContext'
import { isGlobResultPathWithinRoot, readSafeGlobResultPath } from '@shared/tools/workspaceGlobResult'
import type { WorkspaceSearchProgress } from '@shared/workspace/workspaceSearchProgress'
import { decodeWorkspaceText } from '../../workspace/files/workspace-text-codec'
import {
  assertWorkerSnapshotReadPathAllowed,
  type HbsWorkerReadAuthoritySnapshot,
} from '../permissions/turn-filesystem-read-evaluator'
import {
  compatibleBooleanArg,
  compatibleIntegerArg,
  compatibleStringArg,
  isRecord,
  optionalStringArg,
  strictIntegerArg,
} from './structured-tool-arguments'
import {
  MAX_STRUCTURED_GLOB_RESULTS,
} from './structured-workspace-file-contracts'
import {
  compareWorkspaceDisplayOrder,
  formatStructuredReadPath,
  isAbsolutePathExcludedByDocumentPolicy,
  isPathEqualOrInside,
} from './structured-workspace-path-support'
import {
  consumeStructuredTraversalEntry,
  createStructuredTraversalBudget,
  previewGlobByDirectory,
  throwIfStructuredTraversalAborted,
} from './structured-workspace-traversal'
import {
  DEFAULT_GLOB_IGNORED_SEGMENTS,
  createGlobDescendantMatcher,
  globExplicitlyTargetsIgnoredPath,
  globPatternToRegExp,
  normalizeGlobPath,
  shouldSkipDefaultGlobPath,
} from './workspace-glob-pattern'
import {
  GitignoreRuleStack,
  collectExplicitGitignoreTargets,
  shouldSkipGitignoreCandidate,
} from './workspace-gitignore'
import { createRipgrepBufferPrefilter } from './workspace-grep-prefilter'
import {
  decodeRipgrepJsonText,
  parseStructuredRipgrepFileOutput,
  parseStructuredRipgrepJsonOutput,
  runBoundedStructuredSearchProcess,
} from './structured-workspace-search'
import { writeStructuredSearchSnapshot } from './structured-search-snapshot'
import type { StructuredSearchInputs } from './workspace-grep-temporary-files'
import { type WorkspaceGlobRow } from './workspace-glob-snapshots'
import { captureGrepContentBatch, type GrepBinaryRow, type GrepTextRow } from './workspace-grep-content-batch'
import type { WorkspaceGrepRow } from './workspace-grep-snapshots'
import type { SearchDirectory, SearchEntry } from './workspace-search-snapshots'
import { resolveRuntimeExecutable } from '../runtime-command/runtime-executable-resolver'

export type WorkerPathIdentity = Readonly<{
  deviceId: string
  fileId: string
  birthtimeNs: string
  modifiedAtNs: string
  byteLength: string
  linkCount: string
  mode?: string
  kind: 'file' | 'directory'
}>

export type WorkerSkippedEntry = Readonly<{ path: string; reasonCode: string }>

type WorkerSerializedContentRow = Readonly<GrepBinaryRow> | Readonly<GrepTextRow<Uint8Array>>

type TraversalJob =
  | Readonly<{
      type: 'run'
      jobId: number
      abortBuffer: SharedArrayBuffer
      kind: 'list'
      authority: HbsWorkerReadAuthoritySnapshot
      target: ResolvedToolExecutionPath
      targetIdentity: WorkerPathIdentity
      recursive: boolean
    }>
  | Readonly<{
      type: 'run'
      jobId: number
      abortBuffer: SharedArrayBuffer
      kind: 'glob'
      authority: HbsWorkerReadAuthoritySnapshot
      target: ResolvedToolExecutionPath
      targetIdentity: WorkerPathIdentity
      args: Record<string, unknown>
    }>
  | Readonly<{
      type: 'run'
      jobId: number
      abortBuffer: SharedArrayBuffer
      kind: 'search'
      authority: HbsWorkerReadAuthoritySnapshot
      target: ResolvedToolExecutionPath
      targetIdentity: WorkerPathIdentity
      args: Record<string, unknown>
      snapshotRoot: string
      ripgrepExecutablePath?: string
      hasSearchAccess: boolean
      reportProgressEvents: boolean
    }>

export type WorkspaceTraversalWorkerJobRequest = (TraversalJob & { parallelism: number; activeSearches: SharedArrayBuffer }) | Readonly<{
  type: 'run'
  kind: 'inspect'
  jobId: number
  abortBuffer: SharedArrayBuffer
  authority: HbsWorkerReadAuthoritySnapshot
  inspection: DirectoryInspection
  reply: MessagePort
}>

export type WorkspaceTraversalWorkerControlMessage =
  | WorkspaceTraversalWorkerJobRequest
  | Readonly<{ type: 'cancel'; jobId: number }>

export type WorkspaceTraversalWorkerResult =
  | Readonly<{ kind: 'inspect'; workerThreadId: number }>
  | Readonly<{
      kind: 'list'
      workerThreadId: number
      rows: SearchEntry[]
      visitedEntries: number
      skipped: WorkerSkippedEntry[]
    }>
  | Readonly<{
      kind: 'glob'
      workerThreadId: number
      sorted: WorkspaceGlobRow[]
      preview?: ReturnType<typeof previewGlobByDirectory<WorkspaceGlobRow>>
      skipped: WorkerSkippedEntry[]
      visitedEntries: number
      budgetExhausted: boolean
    }>
  | Readonly<{
      kind: 'search'
      workerThreadId: number
      pattern: string
      multiline: boolean
      counting: boolean
      countUnit: 'lines' | 'matches'
      filenamesOnly: boolean
      captureContent: boolean
      pageSize: number | null
      columnLimit: number | null
      matches: string[]
      counts: ReturnType<typeof parseStructuredRipgrepFileOutput>['counts']
      retainedRows?: WorkspaceGrepRow[]
      contentItems?: WorkerSerializedContentRow[]
      matchCount: number
      binaryMatchCount: number
      skipped: WorkerSkippedEntry[]
      truncationReason?: string
    }>

export type WorkspaceTraversalWorkerOutboundMessage =
  | Readonly<{ type: 'inspect'; jobId: number; inspection: DirectoryInspection; reply: MessagePort }>
  | Readonly<{
      type: 'progress'
      jobId: number
      progress: WorkspaceSearchProgress
    }>
  | Readonly<{
      type: 'done'
      jobId: number
      ok: true
      result: WorkspaceTraversalWorkerResult
    }>
  | Readonly<{
      type: 'done'
      jobId: number
      ok: false
      error: Readonly<{
        message: string
        name: string
        code?: string
      }>
    }>

const OPEN_DOCUMENT_PROJECTION = Object.freeze({ isExcluded: () => false })
const STRUCTURED_SEARCH_BATCH_BYTES = 16 * 1024 * 1024

function normalizeForCompare(value: string, platform: NodeJS.Platform): string {
  const normalized = path.resolve(value).replace(/[\\/]+$/gu, '')
  return platform === 'win32' ? normalized.toLocaleLowerCase() : normalized
}

function sameHostPath(left: string, right: string, platform: NodeJS.Platform): boolean {
  return normalizeForCompare(left, platform) === normalizeForCompare(right, platform)
}

function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function isPathWithin(rootPath: string, targetPath: string): boolean {
  const relative = path.relative(rootPath, targetPath)
  return relative === '' || (
    relative !== '..'
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative)
  )
}

function resolveCanonicalTarget(requestedAbsolutePath: string, platform: NodeJS.Platform): string {
  const lexicalTarget = path.resolve(requestedAbsolutePath)
  let cursor = lexicalTarget
  const unresolvedSegments: string[] = []
  while (true) {
    try {
      const canonicalAncestor = fs.realpathSync.native(cursor)
      const canonicalTarget = unresolvedSegments.length > 0
        ? path.resolve(canonicalAncestor, ...unresolvedSegments)
        : canonicalAncestor
      if (normalizeForCompare(canonicalTarget, platform) !== normalizeForCompare(lexicalTarget, platform)) {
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
      unresolvedSegments.unshift(path.basename(cursor))
      cursor = parent
    }
  }
}

function resolveWorkerReadPath(
  authority: HbsWorkerReadAuthoritySnapshot,
  requestedPath: string,
): ResolvedToolExecutionPath {
  if (requestedPath.includes('\0')) throw new Error('workspace_path_invalid')
  const normalizedRequest = requestedPath || '.'
  const requestedAbsolutePath = path.isAbsolute(normalizedRequest)
    ? path.resolve(normalizedRequest)
    : path.resolve(authority.workspaceRoot, normalizedRequest)
  const canonicalTarget = resolveCanonicalTarget(requestedAbsolutePath, authority.platform)
  const insideWorkspace = isPathWithin(authority.workspaceRoot, canonicalTarget)
  assertWorkerSnapshotReadPathAllowed(authority, canonicalTarget)
  const relativePath = path.relative(authority.workspaceRoot, canonicalTarget).replace(/\\/gu, '/') || '.'
  const scopeRoot = insideWorkspace ? authority.workspaceRoot : path.parse(canonicalTarget).root
  return Object.freeze({
    relativePath,
    absolutePath: canonicalTarget,
    insideWorkspace,
    scopeRoot,
    scopeRelativePath: path.relative(scopeRoot, canonicalTarget).replace(/\\/gu, '/') || '.',
    displayPath: insideWorkspace ? relativePath : canonicalTarget,
  })
}

function identityFromStats(
  stats: fs.BigIntStats,
  absolutePath: string,
  allowedKinds: readonly WorkerPathIdentity['kind'][],
): WorkerPathIdentity {
  if (stats.isSymbolicLink()) {
    throw new Error(`Host-authorized mutation does not follow a symbolic link or junction: ${absolutePath}`)
  }
  const kind = stats.isDirectory() ? 'directory' : stats.isFile() ? 'file' : null
  if (!kind || !allowedKinds.includes(kind)) {
    throw new Error(`Host-authorized mutation target has an unsupported filesystem kind: ${absolutePath}`)
  }
  return Object.freeze({
    deviceId: stats.dev.toString(),
    fileId: stats.ino.toString(),
    birthtimeNs: stats.birthtimeNs.toString(),
    modifiedAtNs: stats.mtimeNs.toString(),
    byteLength: stats.size.toString(),
    linkCount: stats.nlink.toString(),
    mode: stats.mode.toString(),
    kind,
  })
}

function captureWorkerReadableIdentity(
  authority: HbsWorkerReadAuthoritySnapshot,
  target: ResolvedToolExecutionPath,
  allowedKinds: readonly WorkerPathIdentity['kind'][],
): WorkerPathIdentity {
  const current = resolveWorkerReadPath(authority, target.absolutePath)
  if (!sameHostPath(current.absolutePath, target.absolutePath, authority.platform)) {
    throw new Error(`Host-readable source changed after authorization: ${target.absolutePath}`)
  }
  return identityFromStats(
    fs.lstatSync(current.absolutePath, { bigint: true }),
    current.absolutePath,
    allowedKinds,
  )
}

function samePathIdentity(left: WorkerPathIdentity, right: WorkerPathIdentity): boolean {
  return left.deviceId === right.deviceId
    && left.fileId === right.fileId
    && left.birthtimeNs === right.birthtimeNs
    && left.modifiedAtNs === right.modifiedAtNs
    && left.byteLength === right.byteLength
    && left.linkCount === right.linkCount
    && left.kind === right.kind
}

function sameStableFileIdentity(left: WorkerPathIdentity, right: WorkerPathIdentity): boolean {
  return samePathIdentity(left, right)
    && (left.mode === undefined || right.mode === undefined ? true : left.mode === right.mode)
}

function assertSamePathIdentity(
  expected: WorkerPathIdentity,
  actual: WorkerPathIdentity,
  absolutePath: string,
): void {
  if (!samePathIdentity(expected, actual)) {
    throw new Error(`structured_workspace_path_identity_changed: ${absolutePath}`)
  }
}

function searchObjectKey(identity: WorkerPathIdentity): string {
  return [identity.deviceId, identity.fileId, identity.birthtimeNs, identity.kind].join(':')
}

function skipUnreadableEntry(
  error: unknown,
  authority: HbsWorkerReadAuthoritySnapshot,
  observedTarget: ResolvedToolExecutionPath,
  observedIdentity: WorkerPathIdentity,
  lexicalPath: string,
  skipped: WorkerSkippedEntry[],
): boolean {
  if (!(error instanceof Error)) return false
  const code = 'code' in error ? String((error as NodeJS.ErrnoException).code) : undefined
  const reasonCode = code === 'EACCES' || code === 'EPERM'
    ? code
    : [
        'workspace_path_reparse_escape',
        'workspace_path_unresolved_reparse',
        'hbs_permission_profile_read_denied',
        'hbs_permission_profile_no_matching_path_rule',
      ].includes(error.message)
      ? error.message
      : undefined
  if (!reasonCode) return false
  assertSamePathIdentity(
    observedIdentity,
    captureWorkerReadableIdentity(authority, observedTarget, [observedIdentity.kind]),
    observedTarget.absolutePath,
  )
  skipped.push({ path: formatStructuredReadPath(authority.workspaceRoot, lexicalPath, false), reasonCode })
  return true
}

function resolveWorkerReadableChild(
  authority: HbsWorkerReadAuthoritySnapshot,
  parent: ResolvedToolExecutionPath,
  parentIdentity: WorkerPathIdentity,
  name: string,
  symbolicLink: boolean,
  skipped: WorkerSkippedEntry[],
): Readonly<{ target: ResolvedToolExecutionPath; identity: WorkerPathIdentity }> | null {
  const lexicalPath = path.join(parent.absolutePath, name)
  try {
    if (symbolicLink) {
      throw new Error('workspace_path_reparse_escape')
    }
    const target = resolveWorkerReadPath(authority, lexicalPath)
    const identity = captureWorkerReadableIdentity(authority, target, ['file', 'directory'])
    return Object.freeze({ target, identity })
  } catch (error) {
    if (skipUnreadableEntry(error, authority, parent, parentIdentity, lexicalPath, skipped)) {
      return null
    }
    throw error
  }
}

function readStableDirectoryEntriesSync(
  authority: HbsWorkerReadAuthoritySnapshot,
  target: ResolvedToolExecutionPath,
  expectedIdentity?: WorkerPathIdentity,
  skipped?: WorkerSkippedEntry[],
): fs.Dirent[] | null {
  const before = captureWorkerReadableIdentity(authority, target, ['directory'])
  if (expectedIdentity) assertSamePathIdentity(expectedIdentity, before, target.absolutePath)
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(target.absolutePath, { withFileTypes: true })
  } catch (error) {
    if (!skipped || !skipUnreadableEntry(error, authority, target, before, target.absolutePath, skipped)) {
      throw error
    }
    return null
  }
  const names = entries
    .filter(({ name }) => name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\\'))
    .sort((left, right) => compareWorkspaceDisplayOrder(left.name, right.name))
  const after = captureWorkerReadableIdentity(authority, target, ['directory'])
  assertSamePathIdentity(before, after, target.absolutePath)
  return names
}

function withWorkerCheckedReadableFileSync<T>(input: {
  authority: HbsWorkerReadAuthoritySnapshot
  target: ResolvedToolExecutionPath
  expectedIdentity?: WorkerPathIdentity
  read: (file: { descriptor: number; stats: fs.Stats; resolvedPath: ResolvedToolExecutionPath }) => T
}): T {
  const initial = resolveWorkerReadPath(input.authority, input.target.absolutePath)
  if (!sameHostPath(initial.absolutePath, input.target.absolutePath, input.authority.platform)) {
    throw new Error(`Host-readable path changed after canonicalization: ${input.target.absolutePath}`)
  }
  const expectedIdentity = identityFromStats(
    fs.lstatSync(initial.absolutePath, { bigint: true }),
    initial.absolutePath,
    ['file'],
  )
  const noFollow = fs.constants.O_NOFOLLOW ?? 0
  const descriptor = fs.openSync(initial.absolutePath, fs.constants.O_RDONLY | noFollow)
  try {
    const descriptorIdentity = identityFromStats(
      fs.fstatSync(descriptor, { bigint: true }),
      initial.absolutePath,
      ['file'],
    )
    if (!sameStableFileIdentity(expectedIdentity, descriptorIdentity)) {
      throw new Error(`Host-readable file changed while it was being read: ${initial.absolutePath}`)
    }
    if (input.expectedIdentity && !sameStableFileIdentity(input.expectedIdentity, descriptorIdentity)) {
      throw new Error(`Host-readable file no longer matches the expected mutation identity: ${initial.absolutePath}`)
    }
    const current = resolveWorkerReadPath(input.authority, initial.absolutePath)
    if (!sameHostPath(current.absolutePath, initial.absolutePath, input.authority.platform)) {
      throw new Error(`Host-readable path changed after canonicalization: ${initial.absolutePath}`)
    }
    const pathIdentity = identityFromStats(
      fs.lstatSync(current.absolutePath, { bigint: true }),
      current.absolutePath,
      ['file'],
    )
    if (!sameStableFileIdentity(descriptorIdentity, pathIdentity)) {
      throw new Error(`Host-readable file changed while it was being read: ${current.absolutePath}`)
    }
    const value = input.read({
      descriptor,
      stats: fs.fstatSync(descriptor),
      resolvedPath: current,
    })
    const committedDescriptorIdentity = identityFromStats(
      fs.fstatSync(descriptor, { bigint: true }),
      current.absolutePath,
      ['file'],
    )
    if (!sameStableFileIdentity(descriptorIdentity, committedDescriptorIdentity)) {
      throw new Error(`Host-readable file changed while it was being read: ${current.absolutePath}`)
    }
    const committedPath = resolveWorkerReadPath(input.authority, current.absolutePath)
    if (!sameHostPath(committedPath.absolutePath, current.absolutePath, input.authority.platform)) {
      throw new Error(`Host-readable path changed after canonicalization: ${current.absolutePath}`)
    }
    const committedPathIdentity = identityFromStats(
      fs.lstatSync(committedPath.absolutePath, { bigint: true }),
      committedPath.absolutePath,
      ['file'],
    )
    if (!sameStableFileIdentity(descriptorIdentity, committedPathIdentity)) {
      throw new Error(`Host-readable file changed while it was being read: ${committedPath.absolutePath}`)
    }
    return value
  } finally {
    fs.closeSync(descriptor)
  }
}

async function withWorkerCheckedReadableFileAsync<T>(input: {
  authority: HbsWorkerReadAuthoritySnapshot
  target: ResolvedToolExecutionPath
  expectedIdentity?: WorkerPathIdentity
  read: (file: { descriptor: number; stats: fs.Stats; resolvedPath: ResolvedToolExecutionPath }) => Promise<T>
}): Promise<T> {
  const initial = resolveWorkerReadPath(input.authority, input.target.absolutePath)
  if (!sameHostPath(initial.absolutePath, input.target.absolutePath, input.authority.platform)) {
    throw new Error(`Host-readable path changed after canonicalization: ${input.target.absolutePath}`)
  }
  const expectedIdentity = identityFromStats(
    fs.lstatSync(initial.absolutePath, { bigint: true }),
    initial.absolutePath,
    ['file'],
  )
  const noFollow = fs.constants.O_NOFOLLOW ?? 0
  const descriptor = fs.openSync(initial.absolutePath, fs.constants.O_RDONLY | noFollow)
  try {
    const descriptorIdentity = identityFromStats(
      fs.fstatSync(descriptor, { bigint: true }),
      initial.absolutePath,
      ['file'],
    )
    if (!sameStableFileIdentity(expectedIdentity, descriptorIdentity)) {
      throw new Error(`Host-readable file changed while it was being read: ${initial.absolutePath}`)
    }
    if (input.expectedIdentity && !sameStableFileIdentity(input.expectedIdentity, descriptorIdentity)) {
      throw new Error(`Host-readable file no longer matches the expected mutation identity: ${initial.absolutePath}`)
    }
    const current = resolveWorkerReadPath(input.authority, initial.absolutePath)
    if (!sameHostPath(current.absolutePath, initial.absolutePath, input.authority.platform)) {
      throw new Error(`Host-readable path changed after canonicalization: ${initial.absolutePath}`)
    }
    const pathIdentity = identityFromStats(
      fs.lstatSync(current.absolutePath, { bigint: true }),
      current.absolutePath,
      ['file'],
    )
    if (!sameStableFileIdentity(descriptorIdentity, pathIdentity)) {
      throw new Error(`Host-readable file changed while it was being read: ${current.absolutePath}`)
    }
    const value = await input.read({
      descriptor,
      stats: fs.fstatSync(descriptor),
      resolvedPath: current,
    })
    const committedDescriptorIdentity = identityFromStats(
      fs.fstatSync(descriptor, { bigint: true }),
      current.absolutePath,
      ['file'],
    )
    if (!sameStableFileIdentity(descriptorIdentity, committedDescriptorIdentity)) {
      throw new Error(`Host-readable file changed while it was being read: ${current.absolutePath}`)
    }
    const committedPath = resolveWorkerReadPath(input.authority, current.absolutePath)
    if (!sameHostPath(committedPath.absolutePath, current.absolutePath, input.authority.platform)) {
      throw new Error(`Host-readable path changed after canonicalization: ${current.absolutePath}`)
    }
    const committedPathIdentity = identityFromStats(
      fs.lstatSync(committedPath.absolutePath, { bigint: true }),
      committedPath.absolutePath,
      ['file'],
    )
    if (!sameStableFileIdentity(descriptorIdentity, committedPathIdentity)) {
      throw new Error(`Host-readable file changed while it was being read: ${committedPath.absolutePath}`)
    }
    return value
  } finally {
    fs.closeSync(descriptor)
  }
}

function readCheckedGitignoreContent(
  authority: HbsWorkerReadAuthoritySnapshot,
  gitignoreAbsolutePath: string,
  checkAbort: () => void,
): string | null {
  checkAbort()
  try {
    const stat = fs.lstatSync(gitignoreAbsolutePath, { throwIfNoEntry: false })
    if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > 512 * 1024) {
      return null
    }
    const resolved = resolveWorkerReadPath(authority, gitignoreAbsolutePath)
    return withWorkerCheckedReadableFileSync({
      authority,
      target: resolved,
      read: ({ descriptor, stats }) => {
        if (!stats.isFile() || stats.size <= 0 || stats.size > 512 * 1024) return null
        return decodeWorkspaceText(fs.readFileSync(descriptor))?.content ?? null
      },
    })
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error
    return null
  }
}

function loadAncestorGitignoreStack(
  authority: HbsWorkerReadAuthoritySnapshot,
  ceilingPath: string,
  searchRootAbsolutePath: string,
  checkAbort: () => void,
): GitignoreRuleStack {
  let stack = new GitignoreRuleStack()
  const resolvedCeiling = path.resolve(ceilingPath)
  const resolvedSearchRoot = path.resolve(searchRootAbsolutePath)
  if (
    !isPathEqualOrInside(resolvedCeiling, resolvedSearchRoot)
    || sameHostPath(resolvedCeiling, resolvedSearchRoot, authority.platform)
  ) {
    return stack
  }
  const relativeSegments = normalizeGlobPath(path.relative(resolvedCeiling, resolvedSearchRoot))
    .split('/')
    .filter(Boolean)
  let current = resolvedCeiling
  for (let index = 0; index < relativeSegments.length; index += 1) {
    const content = readCheckedGitignoreContent(authority, path.join(current, '.gitignore'), checkAbort)
    if (content) stack = stack.extend(current, content)
    if (index + 1 < relativeSegments.length) {
      current = path.join(current, relativeSegments[index]!)
    }
  }
  return stack
}

function extendGitignoreStackFromEntries(
  stack: GitignoreRuleStack,
  authority: HbsWorkerReadAuthoritySnapshot,
  directoryAbsolutePath: string,
  entries: ReadonlyArray<fs.Dirent | string>,
  checkAbort: () => void,
): GitignoreRuleStack {
  const gitignoreEntry = entries.find((entry) => {
    const name = typeof entry === 'string' ? entry : entry.name
    if (name.toLocaleLowerCase() !== '.gitignore') return false
    return typeof entry === 'string' || entry.isFile()
  })
  if (!gitignoreEntry) return stack
  const entryName = typeof gitignoreEntry === 'string' ? gitignoreEntry : gitignoreEntry.name
  const content = readCheckedGitignoreContent(
    authority,
    path.join(directoryAbsolutePath, entryName),
    checkAbort,
  )
  return content ? stack.extend(directoryAbsolutePath, content) : stack
}

function compileDirectoryMatchers(pattern?: string) {
  return {
    matcher: pattern ? globPatternToRegExp(pattern) : undefined,
    descendant: pattern ? createGlobDescendantMatcher(pattern) : undefined,
  }
}

// Both search tools apply the same cheap path filters before asking the Host
// authority snapshot to resolve an entry. Keep the observed order for grep.
function openSearchDirectory(
  authority: HbsWorkerReadAuthoritySnapshot,
  inspection: DirectoryInspection,
  checkAbort: () => void,
  { matcher, descendant } = compileDirectoryMatchers(inspection.query.pattern),
) {
  const { query, target, identity } = inspection
  const skipped: WorkerSkippedEntry[] = []
  const listing = inspection.batch ? undefined
    : readStableDirectoryEntriesSync(authority, target, identity, inspection.nested ? skipped : undefined)
  if (inspection.batch) assertSamePathIdentity(identity, captureWorkerReadableIdentity(authority, target, ['directory']), target.absolutePath)
  const names: readonly DirectoryName[] = inspection.batch ?? (listing ?? []).map(entry => ({
    name: entry.name, kind: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : entry.isSymbolicLink() ? 'link' : 'other',
  }))
  const inherited = new GitignoreRuleStack(inspection.inherited)
  const rules = listing ? extendGitignoreStackFromEntries(inherited, authority, target.absolutePath, listing, checkAbort) : inherited
  const ignored = (absolutePath: string, kind: 'file' | 'directory') => !query.explicitIgnoredTarget && shouldSkipGitignoreCandidate({
    stack: rules, ceilingPath: query.gitignoreCeiling, candidateAbsolutePath: absolutePath,
    candidateKind: kind, explicitTargets: query.explicitGitignoreTargets,
  })

  function observe(entry: DirectoryName): DirectoryEntryObservation {
    const name = entry.name
    const absolute = path.join(target.absolutePath, name)
    const relative = normalizeGlobPath(formatStructuredReadPath(authority.workspaceRoot, absolute, false))
    if ((query.privateRoot && isPathEqualOrInside(query.privateRoot, absolute))
      || shouldSkipDefaultGlobPath(relative, query.explicitIgnoredTarget)) return { name }
    const kind = entry.kind === 'directory' || entry.kind === 'file' ? entry.kind : undefined
    if (kind && ignored(absolute, kind)) return { name }
    const fromRoot = normalizeGlobPath(path.relative(query.root, absolute))
    const matches = !matcher || matcher.test(fromRoot) || matcher.test(relative)
    const descend = kind === 'directory' && (!descendant || descendant(fromRoot) || descendant(relative))
    if (entry.kind !== 'link' && (
      (kind === 'file' && !matches)
      || (kind === 'directory' && !descend && (query.kind === 'search' || !matches))
    )) return { name }
    const denied: WorkerSkippedEntry[] = []
    const child = resolveWorkerReadableChild(authority, target, identity, name, entry.kind === 'link', denied)
    if (!child) return { name, skipped: denied[0] }
    const childRelative = normalizeGlobPath(formatStructuredReadPath(authority.workspaceRoot, child.target.absolutePath, false))
    if (isAbsolutePathExcludedByDocumentPolicy(OPEN_DOCUMENT_PROJECTION, authority.workspaceRoot, child.target.absolutePath)
      || shouldSkipDefaultGlobPath(childRelative, query.explicitIgnoredTarget)
      || (!kind && ignored(child.target.absolutePath, child.identity.kind))) return { name }
    if (child.identity.kind !== 'directory') return { name, child }
    const childFromRoot = normalizeGlobPath(path.relative(query.root, child.target.absolutePath))
    return { name, child, descend: !descendant || descendant(childFromRoot) || descendant(childRelative) }
  }

  function* observations(batch: readonly DirectoryName[]): Iterable<DirectoryEntryObservation> {
    for (const entry of batch) {
      checkAbort()
      if (Date.now() >= query.deadlineAt) return
      try {
        yield observe(entry)
      } catch (error) {
        // A later entry must not fail an earlier, already complete result page.
        yield { name: entry.name, error: serializeTraversalError(error) }
      }
    }
  }
  return { names, observe: observations, rules: rules.layers, skipped }
}

function serializeTraversalError(error: unknown) {
  const err = error instanceof Error ? error as NodeJS.ErrnoException : new Error(String(error)) as NodeJS.ErrnoException
  return { message: err.message, name: err.name, ...(err.code ? { code: err.code } : {}), ...(err.path ? { path: err.path } : {}) }
}

async function readSearchDirectory(
  authority: HbsWorkerReadAuthoritySnapshot, inspection: DirectoryInspection,
  prefetch: DirectoryPrefetch | undefined, checkAbort: () => void,
  matchers: ReturnType<typeof compileDirectoryMatchers>,
) {
  const prepared = prefetch && await prefetch.take(inspection.target.absolutePath, inspection.query.deadlineAt)
  if (prepared && prefetch) {
    assertSamePathIdentity(inspection.identity, captureWorkerReadableIdentity(authority, inspection.target, ['directory']), inspection.target.absolutePath)
    if (prepared.remaining?.length) {
      // A speculative sibling can itself be very wide. Reuse its observed
      // listing and rules, then share the remaining batches through the pool.
      const remainder = { ...inspection, inherited: prepared.rules, batch: prepared.remaining }
      const local = openSearchDirectory(authority, remainder, checkAbort, matchers)
      const tail = prefetch.batches(remainder, local.names, local.observe)
      async function* batches() {
        yield prepared!.entries
        yield* tail
      }
      return { batches: batches(), rules: prepared.rules, skipped: prepared.skipped }
    }
    return { batches: [prepared.entries], rules: prepared.rules, skipped: prepared.skipped }
  }
  const page = openSearchDirectory(authority, inspection, checkAbort, matchers)
  const batches = prefetch
    ? prefetch.batches({ ...inspection, inherited: page.rules }, page.names, page.observe)
    : [page.observe(page.names)]
  return { batches, rules: page.rules, skipped: page.skipped }
}

class WorkerBatchSearchInputs {
  private readonly files = new Map<string, fs.promises.FileHandle | undefined>()

  constructor(readonly directory: string) {}

  async create(name: string): Promise<fs.promises.FileHandle> {
    let flags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR
    if (process.platform === 'win32') {
      const temporary: unknown = Reflect.get(fs.constants, 'UV_FS_O_TEMPORARY')
      if (typeof temporary !== 'number' || !temporary) throw new Error('Temporary file flag unavailable')
      flags |= temporary
    }
    const handle = await fs.promises.open(path.join(this.directory, name), flags, 0o600)
    this.files.set(name, handle)
    return handle
  }

  async finishWriting(name: string): Promise<void> {
    if (process.platform !== 'win32') {
      await this.files.get(name)?.close()
      this.files.set(name, undefined)
    }
  }

  async discard(name: string): Promise<void> {
    if (!this.files.has(name)) return
    await this.files.get(name)?.close()
    if (process.platform !== 'win32') {
      this.files.set(name, undefined)
      try {
        await fs.promises.unlink(path.join(this.directory, name))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return
      }
    }
    this.files.delete(name)
  }

  async clear(): Promise<void> {
    const results = await Promise.allSettled(Array.from(this.files.keys(), name => this.discard(name)))
    const failed = results.find(result => result.status === 'rejected')
    if (failed) throw failed.reason
  }
}

function runListJob(
  job: Extract<WorkspaceTraversalWorkerJobRequest, { kind: 'list' }>,
  checkAbort: () => void,
): WorkspaceTraversalWorkerResult {
  const { authority, target, targetIdentity, recursive } = job
  const rows: SearchEntry[] = []
  const skipped: WorkerSkippedEntry[] = []
  const explicitListIgnoredTarget = globExplicitlyTargetsIgnoredPath(target.relativePath, '')
  let visitedEntries = 0

  const walk = (
    directoryTarget: ResolvedToolExecutionPath,
    directoryIdentity: WorkerPathIdentity,
    parent?: SearchDirectory,
  ): void => {
    checkAbort()
    const names = readStableDirectoryEntriesSync(
      authority,
      directoryTarget,
      directoryIdentity,
      parent ? skipped : undefined,
    )
    if (!names) return
    const directory: SearchDirectory = {
      path: directoryTarget.absolutePath,
      key: searchObjectKey(directoryIdentity),
      parent,
    }
    for (const entry of names) {
      checkAbort()
      visitedEntries += 1
      if (!explicitListIgnoredTarget && DEFAULT_GLOB_IGNORED_SEGMENTS.has(entry.name.toLocaleLowerCase())) {
        continue
      }
      const child = resolveWorkerReadableChild(authority, directoryTarget, directoryIdentity, entry.name, entry.isSymbolicLink(), skipped)
      if (!child) continue
      if (isAbsolutePathExcludedByDocumentPolicy(
        OPEN_DOCUMENT_PROJECTION,
        authority.workspaceRoot,
        child.target.absolutePath,
      )) continue
      const displayPath = formatStructuredReadPath(authority.workspaceRoot, child.target.absolutePath, false)
      rows.push({
        path: displayPath,
        kind: child.identity.kind,
        key: searchObjectKey(child.identity),
        parent: directory,
      })
      if (recursive && child.identity.kind === 'directory') {
        walk(child.target, child.identity, directory)
      }
    }
    assertSamePathIdentity(
      directoryIdentity,
      captureWorkerReadableIdentity(authority, directoryTarget, ['directory']),
      directoryTarget.absolutePath,
    )
  }

  walk(target, targetIdentity)
  checkAbort()
  return {
    kind: 'list',
    workerThreadId: threadId,
    rows,
    visitedEntries,
    skipped,
  }
}

async function runGlobJob(
  job: Extract<WorkspaceTraversalWorkerJobRequest, { kind: 'glob' }>,
  signal: AbortSignal,
  checkAbort: () => void,
  prefetch?: DirectoryPrefetch,
): Promise<WorkspaceTraversalWorkerResult> {
  const { authority, target, targetIdentity, args } = job
  const pattern = compatibleStringArg(args, 'pattern', [])
  if (!pattern) throw new Error('glob_files requires args.pattern')
  const maxResults = Math.min(
    compatibleIntegerArg(args, {
      canonicalKey: 'max_results',
      legacyKeys: [],
      minimum: 1,
      maximum: MAX_STRUCTURED_GLOB_RESULTS,
    }) ?? 200,
    MAX_STRUCTURED_GLOB_RESULTS,
  )
  if (args.preview != null && args.preview !== 'recent' && args.preview !== 'by_directory') {
    throw new TypeError('glob preview must be recent or by_directory')
  }
  const byDirectory = args.preview === 'by_directory'
  const matchers = compileDirectoryMatchers(pattern)
  const matcher = matchers.matcher!
  const explicitIgnoredTarget = globExplicitlyTargetsIgnoredPath(target.relativePath, pattern)
  const gitignoreCeiling = target.insideWorkspace
    ? path.resolve(authority.workspaceRoot)
    : target.absolutePath
  const explicitGitignoreTargets = collectExplicitGitignoreTargets(gitignoreCeiling, target.absolutePath, pattern)
  const initialGitignore = loadAncestorGitignoreStack(authority, gitignoreCeiling, target.absolutePath, checkAbort)
  const budget = createStructuredTraversalBudget(
    signal,
    compatibleIntegerArg(args, { canonicalKey: 'timeout_ms', legacyKeys: [], minimum: 1 }) ?? undefined,
  )
  const skipped: WorkerSkippedEntry[] = []
  const found: WorkspaceGlobRow[] = []

  const query: DirectoryQuery = {
    kind: 'glob', root: target.absolutePath, pattern, explicitIgnoredTarget, gitignoreCeiling, explicitGitignoreTargets,
    deadlineAt: budget.deadlineAt,
  }
  const walk = async (
    node: DirectoryChild, depth: number, inherited: GitignoreRuleStack['layers'], parent?: SearchDirectory,
  ): Promise<void> => {
    checkAbort()
    if (budget.exhausted) return
    const { target: directoryTarget, identity: directoryIdentity } = node
    const page = await readSearchDirectory(authority, { ...node, query, inherited, nested: depth > 0 }, prefetch, checkAbort, matchers)
    if (page.skipped.length) {
      skipped.push(...page.skipped)
      return
    }
    const directory: SearchDirectory = { path: directoryTarget.absolutePath, key: searchObjectKey(directoryIdentity), parent }
    const directories: DirectoryChild[] = []
    for await (const entries of page.batches) {
      for (const entry of entries) {
        checkAbort()
        if (!consumeStructuredTraversalEntry(budget, depth)) break
        if (entry.error) throw restoreTraversalError(entry.error)
        if (entry.skipped) skipped.push(entry.skipped)
        const child = entry.child
        if (!child) continue
        const relativePath = formatStructuredReadPath(authority.workspaceRoot, child.target.absolutePath, false)
        const relativeToSearchRoot = normalizeGlobPath(path.relative(target.absolutePath, child.target.absolutePath))
        if (matcher.test(relativeToSearchRoot) || matcher.test(normalizeGlobPath(relativePath))) {
          found.push({
            topLevel: byDirectory ? relativeToSearchRoot.split('/', 1)[0]! : '',
            path: relativePath,
            basename: entry.name,
            kind: child.identity.kind,
            ...(child.identity.kind === 'file' ? { sizeBytes: Number(child.identity.byteLength) } : {}),
            mtimeMs: Number(BigInt(child.identity.modifiedAtNs) / 1_000_000n),
            parent: directory,
            key: searchObjectKey(child.identity),
          })
        }
        if (entry.descend) directories.push(child)
      }
      if (budget.exhausted) break
    }
    if (Date.now() >= budget.deadlineAt) budget.exhausted = true
    const schedule = prefetch?.siblings(directories, { query, inherited: page.rules })
    for (const [index, child] of directories.entries()) {
      if (budget.exhausted) break
      schedule?.(index)
      await walk(child, depth + 1, page.rules, directory)
    }
    assertSamePathIdentity(
      directoryIdentity,
      captureWorkerReadableIdentity(authority, directoryTarget, ['directory']),
      directoryTarget.absolutePath,
    )
  }

  await walk({ target, identity: targetIdentity }, 0, initialGitignore.layers)
  checkAbort()
  const sorted = found.sort((left, right) => (
    right.mtimeMs - left.mtimeMs || compareWorkspaceDisplayOrder(left.path, right.path)
  ))
  const preview = byDirectory ? previewGlobByDirectory(sorted, maxResults) : undefined
  return {
    kind: 'glob',
    workerThreadId: threadId,
    sorted,
    ...(preview ? { preview } : {}),
    skipped,
    visitedEntries: budget.visitedEntries,
    budgetExhausted: budget.exhausted,
  }
}

async function runSearchJob(
  job: Extract<WorkspaceTraversalWorkerJobRequest, { kind: 'search' }>,
  signal: AbortSignal,
  checkAbort: () => void,
  emitProgress: (progress: WorkspaceSearchProgress) => void,
  prefetch?: DirectoryPrefetch,
): Promise<WorkspaceTraversalWorkerResult> {
  const { authority, target, targetIdentity, args, snapshotRoot, hasSearchAccess, reportProgressEvents } = job
  let resolvedRipgrepExecutablePath = job.ripgrepExecutablePath
  const startedAt = performance.now()
  let lastProgressAt = -Infinity
  let scannedFiles = 0
  let readBytes = 0
  const scanTimeout = new Error('search_files caller deadline reached')

  const pattern = compatibleStringArg(args, 'pattern', [])
  if (!pattern) throw new Error('search_files requires args.pattern')
  const counting = args.output_mode === 'count'
  const countUnit: 'lines' | 'matches' = args.count_unit === 'matches' ? 'matches' : 'lines'
  const multiline = compatibleBooleanArg(args, 'multiline', []) === true
  const filenamesOnly = args.output_mode === 'files_with_matches'
  const pageSize = strictIntegerArg(args, 'page_size', 1)
  const explicitContentPaging = pageSize !== null && !counting && !filenamesOnly
  const columnLimit = strictIntegerArg(args, 'column_limit', 1)
  if (columnLimit !== null && !explicitContentPaging) {
    throw new Error('grep column_limit requires a content snapshot page')
  }
  const captureContent = hasSearchAccess && !counting && !filenamesOnly
  const retainSearchSources = pageSize !== null || captureContent
  const searchRootAbsolutePath = targetIdentity.kind === 'file'
    ? path.dirname(target.absolutePath)
    : target.absolutePath
  const maxResults = compatibleIntegerArg(args, {
    canonicalKey: 'max_results',
    legacyKeys: [],
    minimum: 1,
  }) ?? (pageSize === null ? 100 : Infinity)
  const contextLines = compatibleIntegerArg(args, {
    canonicalKey: 'context_lines',
    legacyKeys: [],
    minimum: 0,
  }) ?? 0
  const requestedGlob = optionalStringArg(args, ['glob'])
  const glob = requestedGlob && !normalizeGlobPath(requestedGlob).includes('/') ? `**/${requestedGlob}` : requestedGlob
  const matchers = compileDirectoryMatchers(glob ?? undefined)
  const globMatcher = matchers.matcher
  const explicitIgnoredTarget = globExplicitlyTargetsIgnoredPath(target.relativePath, glob ?? '')
  const gitignoreCeiling = target.insideWorkspace
    ? path.resolve(authority.workspaceRoot)
    : searchRootAbsolutePath
  const explicitGitignoreTargets = collectExplicitGitignoreTargets(
    gitignoreCeiling,
    target.absolutePath,
    requestedGlob ?? undefined,
  )
  const initialGitignore = targetIdentity.kind === 'directory'
    ? loadAncestorGitignoreStack(authority, gitignoreCeiling, searchRootAbsolutePath, checkAbort)
    : new GitignoreRuleStack()
  const budget = createStructuredTraversalBudget(
    signal,
    compatibleIntegerArg(args, { canonicalKey: 'timeout_ms', legacyKeys: [], minimum: 1 }) ?? undefined,
  )

  const inputs = new WorkerBatchSearchInputs(snapshotRoot)
  const privateRoot = process.platform === 'win32' ? path.dirname(snapshotRoot) : snapshotRoot
  let rgCwd = snapshotRoot
  if (process.platform === 'win32') {
    while (rgCwd.length > 258 && path.dirname(rgCwd) !== rgCwd) rgCwd = path.dirname(rgCwd)
  }
  const inputPrefix = path.relative(rgCwd, snapshotRoot)
  const snapshotPaths: string[] = []
  let snapshotIndex = 0
  const snapshotMap = new Map<string, Readonly<{ absolutePath: string; binary: boolean; source?: WorkspaceGrepRow }>>()
  const normalizeSnapshotPath = (value: string) => {
    const resolved = path.resolve(rgCwd, value)
    return process.platform === 'win32' ? resolved.toLocaleLowerCase() : resolved
  }
  let snapshotBytes = 0
  let snapshotArgChars = 0
  const caseInsensitive = Boolean(compatibleBooleanArg(args, 'case_insensitive', []))
  const mayContainMatch = createRipgrepBufferPrefilter(pattern, caseInsensitive) ?? undefined
  const outputFlags = counting && !multiline
    ? [countUnit === 'lines' ? '--count' : '--count-matches', '--with-filename', '--null']
    : filenamesOnly ? ['--files-with-matches', '--null'] : ['--json']
  const baseArgv = ['--no-config', ...outputFlags, '--binary', '--color', 'never', '--sort', 'path']
  if (multiline) baseArgv.push('--multiline', '--multiline-dotall')
  if (caseInsensitive) baseArgv.push('--ignore-case')
  if (!filenamesOnly && !counting && contextLines > 0) baseArgv.push('--context', String(contextLines))

  const matches: string[] = []
  const skipped: WorkerSkippedEntry[] = []
  const counts: ReturnType<typeof parseStructuredRipgrepFileOutput>['counts'] = []
  const retainedRows: WorkspaceGrepRow[] | undefined = pageSize !== null && !explicitContentPaging ? [] : undefined
  const contentItems: WorkerSerializedContentRow[] | undefined = captureContent ? [] : undefined
  const appendContentRow = contentItems && ((row: WorkerSerializedContentRow) => { contentItems.push(row) })
  const workerContentSink = appendContentRow && { append: appendContentRow, appendBinary: appendContentRow }
  const safeRowRoot = retainSearchSources && !filenamesOnly ? readSafeGlobResultPath(target.displayPath) : undefined
  const canProjectPath = (displayPath: string) => Boolean(
    safeRowRoot && readSafeGlobResultPath(displayPath) && isGlobResultPathWithinRoot(safeRowRoot, displayPath),
  )
  let disclosureLimited = false
  let matchCount = 0
  let binaryMatchCount = 0
  let searched = false
  let truncationReason: string | undefined

  const reportProgress = (phase: WorkspaceSearchProgress['phase'], force = false) => {
    if (!reportProgressEvents) return
    const now = performance.now()
    if (signal.aborted || (!force && now - lastProgressAt < 200)) return
    lastProgressAt = now
    emitProgress({
      kind: 'file_search',
      phase,
      visitedEntries: budget.visitedEntries,
      scannedFiles,
      readBytes,
      matchCount,
      elapsedMs: Math.max(0, Math.round(now - startedAt)),
    })
  }

  const searchBatch = async () => {
    if (truncationReason || (searched && snapshotPaths.length === 0)) return
    checkAbort()
    reportProgress('searching', true)
    if (!resolvedRipgrepExecutablePath) {
      const executable = resolveRuntimeExecutable({ names: process.platform === 'win32' ? ['rg.exe', 'rg'] : ['rg'] })
      if (executable.status !== 'resolved') throw new Error(executable.reasonCode)
      resolvedRipgrepExecutablePath = executable.executablePath
    }
    const argv = [...baseArgv, '--', pattern, ...(snapshotPaths.length ? snapshotPaths : ['-'])]
    const remaining = Math.max(0, maxResults - matchCount)
    const contentBatch = workerContentSink && captureGrepContentBatch(
      workerContentSink,
      remaining,
      contextLines,
      name => snapshotMap.get(normalizeSnapshotPath(name))?.source,
      source => canProjectPath(source.displayPath),
    )
    const multilineCounts: string[] = []
    const consumeCount = counting && multiline
      ? (record: string) => {
          const event: unknown = JSON.parse(record)
          if (!isRecord(event) || event.type !== 'end') return false
          if (!isRecord(event.data) || !isRecord(event.data.stats)) throw new Error('Invalid ripgrep file summary')
          const name = decodeRipgrepJsonText(event.data.path)
          const count = event.data.stats[countUnit === 'lines' ? 'matched_lines' : 'matches']
          if (!name || !Number.isSafeInteger(count) || Number(count) < 0) throw new Error('Invalid ripgrep multiline count')
          if (Number(count) > 0) multilineCounts.push(`${name}\0${String(count)}\n`)
          return multilineCounts.length > remaining
        }
      : undefined
    const result = await runBoundedStructuredSearchProcess({
      executablePath: resolvedRipgrepExecutablePath,
      argv,
      cwd: rgCwd,
      maxResults: Math.max(1, maxResults - matchCount),
      countMode: counting ? 'lines' : filenamesOnly ? 'nul-paths' : 'rg-json-matches',
      signal,
      consumeRecord: consumeCount ?? contentBatch?.consumeRecord,
      ...(Number.isFinite(budget.deadlineAt) ? { timeoutMs: Math.max(0, budget.deadlineAt - Date.now()) } : {}),
    })
    if (contentBatch) {
      if (result.output) {
        for (const record of result.output.split(/\r?\n/u)) {
          if (record.trim()) await contentBatch.consumeRecord(record)
        }
      }
      matchCount += contentBatch.matchCount
      if (contentBatch.disclosureLimited) disclosureLimited = true
    } else {
      const parseInput = {
        output: consumeCount ? multilineCounts.join('') : result.output,
        workspaceRoot: authority.workspaceRoot,
        observedRoot: rgCwd,
        maxResults: Math.max(1, maxResults - matchCount),
        projectAsAbsolute: false,
        policy: OPEN_DOCUMENT_PROJECTION,
        resolveObservedPath: (observedAbsolutePath: string) => snapshotMap.get(normalizeSnapshotPath(observedAbsolutePath)) ?? null,
      }
      const parsed = filenamesOnly || counting
        ? parseStructuredRipgrepFileOutput(
            parseInput,
            counting,
            retainedRows && remaining > 0
              ? (observed, displayPath, count) => {
                  if (safeRowRoot && !canProjectPath(displayPath)) {
                    disclosureLimited = true
                    return
                  }
                  retainedRows.push({ ...observed.source!, ...(counting && !observed.binary ? { count } : {}) })
                }
              : undefined,
          )
        : await parseStructuredRipgrepJsonOutput(parseInput)
      const count = 'fileCount' in parsed ? parsed.fileCount : parsed.matchCount
      if (remaining === 0 && count > 0) {
        truncationReason = 'result-limit'
      } else {
        if (!retainedRows) {
          if (counting) counts.push(...(parsed as ReturnType<typeof parseStructuredRipgrepFileOutput>).counts)
          else matches.push(...parsed.matches)
        }
        matchCount += count
        binaryMatchCount += parsed.binaryMatchCount
      }
    }
    searched = true
    const consumed = snapshotPaths.splice(0)
    snapshotMap.clear()
    snapshotBytes = 0
    snapshotArgChars = 0
    await Promise.all(consumed.map(name => inputs.discard(path.basename(name))))
    if (result.limited) truncationReason = result.truncationReason === 'timeout' ? 'scan_timeout' : 'result-limit'
  }

  const captureFile = async (child: DirectoryChild) => {
    const candidateName = `file-${(snapshotIndex++).toString().padStart(6, '0')}`
    let capturedName: string | null = candidateName
    let binary = false
    try {
      await withWorkerCheckedReadableFileAsync({
        authority,
        target: child.target,
        expectedIdentity: child.identity,
        read: async ({ descriptor }) => {
          const captured = await writeStructuredSearchSnapshot({
            descriptor,
            inputs: inputs as unknown as StructuredSearchInputs,
            name: candidateName,
            signal,
            mayContainMatch,
            onRead: (bytes) => {
              checkAbort()
              readBytes += bytes
              reportProgress('scanning')
              if (Date.now() >= budget.deadlineAt) throw scanTimeout
            },
          })
          capturedName = captured.name
          binary = captured.binary
        },
      })
    } catch (error) {
      if (capturedName && capturedName !== candidateName) {
        await inputs.discard(capturedName).catch(() => undefined)
      }
      await inputs.discard(candidateName).catch(() => undefined)
      throw error
    }
    return { capturedName, binary }
  }

  const acceptFile = async (
    child: DirectoryChild, result: PromiseSettledResult<Awaited<ReturnType<typeof captureFile>>>,
    directory?: SearchDirectory,
  ) => {
    if (result.status === 'rejected') {
      const error: unknown = result.reason
      if (error === scanTimeout) {
        budget.exhausted = true
        truncationReason = 'scan_timeout'
        return
      }
      if (
        targetIdentity.kind !== 'file'
        && error instanceof Error
        && 'path' in error
        && typeof (error as NodeJS.ErrnoException).path === 'string'
        && sameHostPath((error as NodeJS.ErrnoException).path!, child.target.absolutePath, authority.platform)
        && skipUnreadableEntry(error, authority, child.target, child.identity, child.target.absolutePath, skipped)
      ) {
        return
      }
      throw error
    }
    const { capturedName, binary } = result.value
    scannedFiles += 1
    if (capturedName === null) return
    const relativeInput = path.join(inputPrefix, capturedName)
    snapshotPaths.push(relativeInput)
    snapshotBytes += Number(child.identity.byteLength)
    snapshotArgChars += relativeInput.length + 3
    snapshotMap.set(normalizeSnapshotPath(relativeInput), Object.freeze({
      absolutePath: child.target.absolutePath,
      binary,
      ...(retainSearchSources
        ? {
            source: {
              path: child.target.absolutePath,
              kind: 'file',
              binary,
              key: searchObjectKey(child.identity),
              parent: directory,
              displayPath: formatStructuredReadPath(
                authority.workspaceRoot,
                child.target.absolutePath,
                captureContent && !target.insideWorkspace,
              ),
            } as const,
          }
        : {}),
    }))
    if (snapshotBytes >= STRUCTURED_SEARCH_BATCH_BYTES || snapshotPaths.length >= 512 || snapshotArgChars >= 16_000) {
      await searchBatch()
    }
  }

  const query: DirectoryQuery = {
    kind: 'search', root: searchRootAbsolutePath, pattern: glob ?? undefined, privateRoot,
    explicitIgnoredTarget, gitignoreCeiling, explicitGitignoreTargets, deadlineAt: budget.deadlineAt,
  }
  const walk = async (
    searchTarget: ResolvedToolExecutionPath, searchIdentity: WorkerPathIdentity, depth: number,
    inherited: GitignoreRuleStack['layers'], parent?: SearchDirectory,
  ): Promise<void> => {
    checkAbort()
    if (budget.exhausted || truncationReason) return
    const singleFile = searchIdentity.kind === 'file'
    const node = { target: searchTarget, identity: searchIdentity }
    const page = singleFile
      ? { batches: [[{ name: path.basename(searchTarget.absolutePath), child: node }] as DirectoryEntryObservation[]], rules: inherited, skipped: [] }
      : await readSearchDirectory(authority, { ...node, query, inherited, nested: depth > 0 }, prefetch, checkAbort, matchers)
    if (page.skipped.length) {
      skipped.push(...page.skipped)
      return
    }
    const directory: SearchDirectory | undefined = singleFile ? undefined
      : { path: searchTarget.absolutePath, key: searchObjectKey(searchIdentity), parent }
    // Prepare consecutive files with asynchronous I/O; publish in traversal
    // order so ripgrep batches, result limits and cursors retain their meaning.
    const files: DirectoryChild[] = []
    let fileBytes = 0
    const flushFiles = async () => {
      if (!files.length) return
      const captured = await Promise.allSettled(files.map(captureFile))
      for (const [index, result] of captured.entries()) {
        if (truncationReason) break
        await acceptFile(files[index]!, result, directory)
      }
      files.length = 0
      fileBytes = 0
    }
    for await (const entries of page.batches) {
      const children = Array.isArray(entries) ? entries.flatMap(entry => entry.descend && entry.child ? [entry.child] : []) : []
      const schedule = prefetch?.siblings(children, { query, inherited: page.rules })
      let directoryIndex = 0
      for (const entry of entries) {
        checkAbort()
        if (!consumeStructuredTraversalEntry(budget, depth)) break
        reportProgress('scanning')
        if (entry.error || entry.skipped || entry.child?.identity.kind === 'directory') {
          await flushFiles()
          if (truncationReason) break
        }
        if (entry.error) throw restoreTraversalError(entry.error)
        if (entry.skipped) skipped.push(entry.skipped)
        const child = entry.child
        if (!child) continue
        if (singleFile && (isPathEqualOrInside(privateRoot, child.target.absolutePath)
          || isAbsolutePathExcludedByDocumentPolicy(OPEN_DOCUMENT_PROJECTION, authority.workspaceRoot, child.target.absolutePath))) continue
        if (child.identity.kind === 'directory') {
          if (entry.descend) {
            schedule?.(directoryIndex++)
            await walk(child.target, child.identity, depth + 1, page.rules, directory)
            if (budget.exhausted || truncationReason) break
          }
          continue
        }
        if (globMatcher) {
          const fromRoot = normalizeGlobPath(path.relative(searchRootAbsolutePath, child.target.absolutePath))
          const relative = normalizeGlobPath(formatStructuredReadPath(authority.workspaceRoot, child.target.absolutePath, false))
          if (!globMatcher.test(fromRoot) && !globMatcher.test(relative)) {
            assertSamePathIdentity(child.identity, captureWorkerReadableIdentity(authority, child.target, ['file']), child.target.absolutePath)
            continue
          }
        }
        const size = Number(child.identity.byteLength)
        if (!Number.isSafeInteger(size)) throw new Error('structured_search_file_size_unrepresentable')
        if (files.length && fileBytes + size > STRUCTURED_SEARCH_BATCH_BYTES) {
          await flushFiles()
          if (truncationReason) break
        }
        files.push(child)
        fileBytes += size
        if (files.length >= (prefetch?.readAhead ?? 1) || fileBytes >= STRUCTURED_SEARCH_BATCH_BYTES) await flushFiles()
        if (truncationReason) break
      }
      if (budget.exhausted || truncationReason) break
    }
    await flushFiles()
    if (Date.now() >= budget.deadlineAt) budget.exhausted = true
    assertSamePathIdentity(
      searchIdentity,
      captureWorkerReadableIdentity(authority, searchTarget, [searchIdentity.kind]),
      searchTarget.absolutePath,
    )
  }

  try {
    reportProgress('scanning', true)
    await walk(target, targetIdentity, 0, initialGitignore.layers)
    checkAbort()
    await searchBatch()
    if (budget.exhausted) truncationReason ??= 'scan_timeout'
  } finally {
    try {
      reportProgress('cleanup', true)
    } finally {
      await inputs.clear().catch(() => undefined)
    }
  }
  truncationReason ??= skipped.length
    ? 'skipped_entries'
    : disclosureLimited
      ? 'disclosure_limited'
      : undefined
  return {
    kind: 'search',
    workerThreadId: threadId,
    pattern,
    multiline,
    counting,
    countUnit,
    filenamesOnly,
    captureContent,
    pageSize,
    columnLimit,
    matches,
    counts,
    ...(retainedRows ? { retainedRows } : {}),
    ...(contentItems ? { contentItems } : {}),
    matchCount,
    binaryMatchCount,
    skipped,
    ...(truncationReason ? { truncationReason } : {}),
  }
}

const port = parentPort
if (port) {
  const activeControllers = new Map<number, AbortController>()

  port.on('message', (message: WorkspaceTraversalWorkerControlMessage) => {
    if (message.type === 'cancel') {
      activeControllers.get(message.jobId)?.abort()
      return
    }
    const { jobId, abortBuffer } = message
    const abortFlag = new Int32Array(abortBuffer)
    const controller = new AbortController()
    activeControllers.set(jobId, controller)
    const checkAbort = () => {
      if (!controller.signal.aborted && Atomics.load(abortFlag, 0) === 1) {
        controller.abort()
      }
      throwIfStructuredTraversalAborted(controller.signal)
    }
    const emitProgress = (progress: WorkspaceSearchProgress) => {
      if (controller.signal.aborted || Atomics.load(abortFlag, 0) === 1) return
      port.postMessage({ type: 'progress', jobId, progress } satisfies WorkspaceTraversalWorkerOutboundMessage)
    }

    const prefetch = (message.kind === 'glob' || message.kind === 'search')
      && message.parallelism > 1
      ? new DirectoryPrefetch(message.parallelism, new Int32Array(message.activeSearches), (inspection, reply) => {
          port.postMessage({ type: 'inspect', jobId, inspection, reply } satisfies WorkspaceTraversalWorkerOutboundMessage, [reply])
        })
      : undefined

    void (async () => {
      try {
        checkAbort()
        if (message.kind === 'inspect') {
          const page = openSearchDirectory(message.authority, message.inspection, checkAbort)
          const split = !message.inspection.batch && page.names.length > METADATA_BATCH_ENTRIES
          const entries = Array.from(page.observe(split ? page.names.slice(0, METADATA_BATCH_ENTRIES) : page.names))
          const remaining = split ? page.names.slice(METADATA_BATCH_ENTRIES) : undefined
          message.reply.postMessage({ page: { entries, remaining, rules: page.rules, skipped: page.skipped } } satisfies InspectionReply)
          port.postMessage({ type: 'done', jobId, ok: true, result: { kind: 'inspect', workerThreadId: threadId } } satisfies WorkspaceTraversalWorkerOutboundMessage)
          return
        }
        const result = message.kind === 'list'
          ? runListJob(message, checkAbort)
          : message.kind === 'glob'
            ? await runGlobJob(message, controller.signal, checkAbort, prefetch)
            : await runSearchJob(message, controller.signal, checkAbort, emitProgress, prefetch)
        checkAbort()
        port.postMessage({ type: 'done', jobId, ok: true, result } satisfies WorkspaceTraversalWorkerOutboundMessage)
      } catch (error) {
        if (message.kind === 'inspect') message.reply.postMessage({ error: serializeTraversalError(error) } satisfies InspectionReply)
        const err = error instanceof Error ? error : new Error(String(error))
        const code = 'code' in err && typeof (err as NodeJS.ErrnoException).code === 'string'
          ? (err as NodeJS.ErrnoException).code
          : undefined
        port.postMessage({
          type: 'done',
          jobId,
          ok: false,
          error: {
            message: err.message,
            name: err instanceof TypeError ? 'TypeError' : err.name,
            ...(code ? { code } : {}),
          },
        } satisfies WorkspaceTraversalWorkerOutboundMessage)
      } finally {
        if (message.kind === 'inspect') message.reply.close()
        else Atomics.store(abortFlag, 0, 1)
        prefetch?.close()
        activeControllers.delete(jobId)
      }
    })()
  })
}
