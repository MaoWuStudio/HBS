// SPDX-License-Identifier: MPL-2.0
import { setImmediate as yieldToMain } from 'node:timers/promises'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { createHash, randomUUID } from 'crypto'
import { promisify } from 'node:util'

import type {
  ResolvedToolExecutionPath,
  ToolExecutionContext,
} from '@shared/tools/toolExecutionContext'
import {
  issueMainFileStagingExecutionContext,
  releaseMainWorkspaceToolExecutionContext,
  revalidateResolvedToolExecutionMutationPath,
  resolvePathWithinToolExecutionContext,
} from '../execution-context/tool-execution-context'
import { normalizeFilesystemPathForComparison } from './filesystem-path-normalization'
import { moveWindowsFileWithoutReplacement } from './windows-file-publication'
import { withCheckedHostReadableFileAsync } from './host-authorized-file-read'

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

export type HostAuthorizedNewFileModePolicy = 'workspace-default' | 'private'

export type HostAuthorizedFileMutationEffectState =
  | 'not_started'
  | 'effect_may_have_occurred'

export type HostAuthorizedFileMutationEvidenceCode =
  | 'host_authorized_file_replace_not_started'
  | 'host_authorized_file_replace_attempted'
  | 'host_authorized_file_replace_committed'

export type HostAuthorizedFileMutationCauseDetails = Readonly<{
  causeCode?: string
  errno?: string
  syscall?: string
  safeSummary?: string
}>

type HostAuthorizedMutationGuardError = Error & {
  readonly guardCode: string
  readonly safeSummary: string
}

function createMutationGuardError(
  guardCode: string,
  message: string,
  safeSummary: string,
): HostAuthorizedMutationGuardError {
  const error = new Error(message) as HostAuthorizedMutationGuardError
  Object.defineProperties(error, {
    guardCode: { value: guardCode, enumerable: true },
    safeSummary: { value: safeSummary, enumerable: true },
  })
  return error
}

function isMutationGuardError(error: unknown): error is HostAuthorizedMutationGuardError {
  return error instanceof Error
    && typeof (error as Partial<HostAuthorizedMutationGuardError>).guardCode === 'string'
    && typeof (error as Partial<HostAuthorizedMutationGuardError>).safeSummary === 'string'
}

function extractSanitizedMutationCauseDetails(cause: unknown): HostAuthorizedFileMutationCauseDetails | undefined {
  const unwrapped = cause instanceof HostAuthorizedFileMutationError ? cause.cause : cause
  if (isMutationGuardError(unwrapped)) {
    return Object.freeze({
      causeCode: unwrapped.guardCode,
      safeSummary: unwrapped.safeSummary,
    })
  }
  const errnoRecord = unwrapped && typeof unwrapped === 'object'
    ? (unwrapped as NodeJS.ErrnoException)
    : null
  const rawErrno = typeof errnoRecord?.code === 'string' ? errnoRecord.code.trim() : ''
  const errno = /^[A-Z][A-Z0-9_]{1,31}$/u.test(rawErrno) ? rawErrno : undefined
  const rawSyscall = typeof errnoRecord?.syscall === 'string' ? errnoRecord.syscall.trim() : ''
  const syscall = /^[a-zA-Z0-9_]{1,32}$/u.test(rawSyscall) ? rawSyscall : undefined
  const rawMessage = unwrapped instanceof Error ? unwrapped.message.trim() : ''
  const slugCode = /^[a-z0-9_.:-]+$/u.test(rawMessage) ? rawMessage : undefined
  const causeCode = slugCode ?? (errno ? errno.toLowerCase() : undefined)
  const safeSummary = errno
    ? `Filesystem operation${syscall ? ` (${syscall})` : ''} failed with ${errno}.`
    : slugCode
  if (!causeCode && !errno && !syscall && !safeSummary) {
    return undefined
  }
  return Object.freeze({
    ...(causeCode ? { causeCode } : {}),
    ...(errno ? { errno } : {}),
    ...(syscall ? { syscall } : {}),
    ...(safeSummary ? { safeSummary } : {}),
  })
}

export class HostAuthorizedFileMutationError extends Error {
  readonly effectState: HostAuthorizedFileMutationEffectState
  readonly reasonCode: string
  readonly evidenceCode: HostAuthorizedFileMutationEvidenceCode
  readonly causeDetails?: HostAuthorizedFileMutationCauseDetails

  constructor(input: Readonly<{
    effectState: HostAuthorizedFileMutationEffectState
    reasonCode: string
    evidenceCode: HostAuthorizedFileMutationEvidenceCode
    cause: unknown
    causeDetails?: HostAuthorizedFileMutationCauseDetails
  }>) {
    super(
      input.cause instanceof Error ? input.cause.message : input.reasonCode,
      { cause: input.cause },
    )
    this.name = 'HostAuthorizedFileMutationError'
    this.effectState = input.effectState
    this.reasonCode = input.reasonCode
    this.evidenceCode = input.evidenceCode
    if (input.causeDetails) {
      this.causeDetails = input.causeDetails
    }
  }
}

function stableMutationReasonCode(error: unknown, fallback: string): string {
  const rawReason = error instanceof Error ? error.message : ''
  if (/^[a-z0-9_.:-]+$/u.test(rawReason)) {
    return rawReason
  }
  if (isMutationGuardError(error) && /^[a-z0-9_.:-]+$/u.test(error.guardCode)) {
    return error.guardCode
  }
  return fallback
}

export function createHostAuthorizedFileMutationError(input: Readonly<{
  effectState: HostAuthorizedFileMutationEffectState
  evidenceCode: HostAuthorizedFileMutationEvidenceCode
  cause: unknown
  fallbackReasonCode?: string
}>): HostAuthorizedFileMutationError {
  const nestedFailure = input.cause instanceof HostAuthorizedFileMutationError
    ? input.cause
    : null
  const effectState = input.effectState === 'effect_may_have_occurred'
    || nestedFailure?.effectState === 'effect_may_have_occurred'
    ? 'effect_may_have_occurred'
    : 'not_started'
  const causeDetails = nestedFailure?.causeDetails ?? extractSanitizedMutationCauseDetails(input.cause)
  return new HostAuthorizedFileMutationError({
    effectState,
    reasonCode: nestedFailure?.reasonCode ?? stableMutationReasonCode(
      input.cause,
      input.fallbackReasonCode ?? (effectState === 'effect_may_have_occurred'
        ? 'host_authorized_file_mutation_effect_unknown'
        : 'host_authorized_file_mutation_not_started'),
    ),
    evidenceCode: input.effectState === 'effect_may_have_occurred'
      ? input.evidenceCode
      : nestedFailure?.evidenceCode ?? input.evidenceCode,
    cause: input.cause,
    ...(causeDetails ? { causeDetails } : {}),
  })
}

export function readHostAuthorizedFileMutationError(
  error: unknown,
): HostAuthorizedFileMutationError | null {
  return error instanceof HostAuthorizedFileMutationError ? error : null
}

function normalizeForCompare(value: string): string {
  return normalizeFilesystemPathForComparison(value)
}

function samePath(left: string, right: string): boolean {
  return normalizeForCompare(left) === normalizeForCompare(right)
}

const POSIX_ALL_MODE_BITS_MASK = 0o7777n
const POSIX_STANDARD_PERMISSION_MASK = 0o0777n
const POSIX_PRIVATE_STAGING_FORBIDDEN_MASK = 0o7077n
const POSIX_PRIVATE_FILE_MODE = 0o600
const POSIX_PRIVATE_DIRECTORY_MODE = 0o700
const POSIX_DEFAULT_NEW_FILE_BASE_MODE = 0o666

function identityFromStats(stats: fs.BigIntStats): HostAuthorizedPathIdentity {
  return {
    deviceId: stats.dev.toString(),
    fileId: stats.ino.toString(),
    birthtimeNs: stats.birthtimeNs.toString(),
    modifiedAtNs: stats.mtimeNs.toString(),
    byteLength: stats.size.toString(),
    linkCount: stats.nlink.toString(),
    mode: stats.mode.toString(),
    kind: stats.isDirectory() ? 'directory' : 'file',
  }
}

function parseSanitizedPosixFilePermissionMode(
  rawMode: string | undefined,
  absolutePath: string,
): number {
  if (typeof rawMode !== 'string' || !/^\d+$/u.test(rawMode)) {
    throw createMutationGuardError(
      'host_authorized_target_mode_unavailable',
      `Host-authorized mutation target is missing valid mode metadata: ${absolutePath}`,
      'Target filesystem mode metadata is missing or invalid.',
    )
  }
  // Preserve ordinary POSIX rwx permissions (0o0777) while stripping setuid,
  // setgid, and sticky bits (0o7000) so newly supplied or copied content never
  // silently acquires privilege-elevation bits.
  return Number(BigInt(rawMode) & POSIX_STANDARD_PERMISSION_MASK)
}

const hostPrivateMutationRoots = new Map<string, number>()

function canonicalizePrivateRootPath(directoryPath: string): string {
  const resolved = path.resolve(directoryPath)
  try {
    return fs.existsSync(resolved) ? fs.realpathSync.native(resolved) : resolved
  } catch {
    return resolved
  }
}

/**
 * Register a Host-owned private storage tree (such as app userData or isolated
 * project-memory storage). Any newly created file or directory inside a
 * registered private tree receives owner-only 0600/0700 POSIX modes regardless
 * of process umask.
 */
export function registerHostPrivateMutationRoot(directoryPath: string): () => void {
  const canonical = canonicalizePrivateRootPath(directoryPath)
  const key = normalizeForCompare(canonical)
  hostPrivateMutationRoots.set(key, (hostPrivateMutationRoots.get(key) ?? 0) + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    const current = hostPrivateMutationRoots.get(key) ?? 0
    if (current <= 1) hostPrivateMutationRoots.delete(key)
    else hostPrivateMutationRoots.set(key, current - 1)
  }
}

function isInsideRegisteredHostPrivateMutationRoot(absolutePath: string): boolean {
  if (hostPrivateMutationRoots.size === 0) return false
  const normalizedTarget = normalizeForCompare(path.resolve(absolutePath))
  for (const registeredRoot of hostPrivateMutationRoots.keys()) {
    const relative = path.relative(registeredRoot, normalizedTarget)
    if (
      relative === ''
      || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    ) {
      return true
    }
  }
  return false
}

function isPrivatePathSegmentSequence(value: string): boolean {
  const segments = value.replace(/\\/gu, '/').split('/').filter(Boolean)
  return segments.some(segment => segment.toLowerCase() === '.hongbaoshu')
}

function isInternalPrivateWorkspacePath(target: ResolvedToolExecutionPath): boolean {
  return isPrivatePathSegmentSequence(target.relativePath)
    || isPrivatePathSegmentSequence(target.scopeRelativePath)
    || isPrivatePathSegmentSequence(target.absolutePath)
}

function isPrivateHostMutationDirectoryPath(scopeRoot: string, absolutePath: string): boolean {
  const relative = path.relative(scopeRoot, absolutePath)
  return isPrivatePathSegmentSequence(relative)
    || isPrivatePathSegmentSequence(absolutePath)
    || isInsideRegisteredHostPrivateMutationRoot(absolutePath)
}

function isPrivateHostMutationDirectoryTarget(target: ResolvedToolExecutionPath): boolean {
  return isInternalPrivateWorkspacePath(target)
    || isInsideRegisteredHostPrivateMutationRoot(target.absolutePath)
}

function resolvePosixUmaskFilteredNewFileMode(): number {
  try {
    const status = fs.readFileSync('/proc/self/status', 'utf8')
    const match = /^Umask:\s*([0-7]{1,4})\s*$/mu.exec(status)
    if (match) {
      const umask = Number.parseInt(match[1], 8) & 0o777
      return POSIX_DEFAULT_NEW_FILE_BASE_MODE & ~umask
    }
  } catch {
    // Non-Linux POSIX or unmounted /proc falls back to a zero-byte tmpdir probe.
  }

  const probePath = path.join(os.tmpdir(), `.hbs-umask-${randomUUID()}.probe`)
  const noFollow = fs.constants.O_NOFOLLOW ?? 0
  let probeFd: number | null = null
  try {
    probeFd = fs.openSync(
      probePath,
      fs.constants.O_RDONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow,
      POSIX_DEFAULT_NEW_FILE_BASE_MODE,
    )
    const stats = fs.fstatSync(probeFd, { bigint: true })
    return Number(stats.mode & BigInt(POSIX_DEFAULT_NEW_FILE_BASE_MODE))
  } catch {
    return POSIX_PRIVATE_FILE_MODE
  } finally {
    if (probeFd !== null) {
      try { fs.closeSync(probeFd) } catch { /* ignore */ }
    }
    try { fs.unlinkSync(probePath) } catch { /* ignore */ }
  }
}

function resolveDesiredPosixFilePermissionMode(input: Readonly<{
  target: ResolvedToolExecutionPath
  expectedIdentity: HostAuthorizedPathIdentity | null
  preservedSourceIdentity: HostAuthorizedPathIdentity | null
  newFileModePolicy?: HostAuthorizedNewFileModePolicy
}>): number {
  if (input.expectedIdentity) {
    return parseSanitizedPosixFilePermissionMode(input.expectedIdentity.mode, input.target.absolutePath)
  }
  if (
    input.newFileModePolicy === 'private'
    || isInsideRegisteredHostPrivateMutationRoot(input.target.absolutePath)
    || isInternalPrivateWorkspacePath(input.target)
  ) {
    return POSIX_PRIVATE_FILE_MODE
  }
  if (input.preservedSourceIdentity) {
    return parseSanitizedPosixFilePermissionMode(input.preservedSourceIdentity.mode, input.target.absolutePath)
  }
  return resolvePosixUmaskFilteredNewFileMode()
}

function sameDirectoryObjectIdentity(
  left: HostAuthorizedPathIdentity,
  right: HostAuthorizedPathIdentity,
): boolean {
  if (left.kind !== 'directory' || right.kind !== 'directory') {
    return false
  }
  if (left.deviceId !== right.deviceId || left.fileId !== right.fileId) {
    return false
  }
  // On POSIX/Linux OverlayFS, creating the first child entry in a lowerdir
  // triggers directory copy-up, updating birthtimeNs while preserving kernel
  // (dev, ino) identity and the O_DIRECTORY | O_NOFOLLOW descriptor boundary.
  // Windows NTFS directory creation timestamps remain fixed across child writes.
  return process.platform === 'win32'
    ? left.birthtimeNs === right.birthtimeNs
    : true
}

function sameFileObjectIdentity(
  left: HostAuthorizedPathIdentity,
  right: HostAuthorizedPathIdentity,
): boolean {
  return left.kind === 'file'
    && right.kind === 'file'
    && left.deviceId === right.deviceId
    && left.fileId === right.fileId
    && left.birthtimeNs === right.birthtimeNs
}

function sameObjectIdentity(
  left: HostAuthorizedPathIdentity,
  right: HostAuthorizedPathIdentity,
): boolean {
  if (left.kind !== right.kind) {
    return false
  }
  return left.kind === 'directory'
    ? sameDirectoryObjectIdentity(left, right)
    : sameFileObjectIdentity(left, right)
}

function sameKernelFileId(
  left: HostAuthorizedPathIdentity,
  right: HostAuthorizedPathIdentity,
): boolean {
  return left.deviceId === right.deviceId
    && left.fileId === right.fileId
    && left.kind === right.kind
}

function sameStablePathIdentity(
  left: HostAuthorizedPathIdentity,
  right: HostAuthorizedPathIdentity,
): boolean {
  return sameObjectIdentity(left, right)
    && (left.kind !== 'directory' || left.birthtimeNs === right.birthtimeNs)
    && left.modifiedAtNs === right.modifiedAtNs
    && left.byteLength === right.byteLength
    && left.linkCount === right.linkCount
    && typeof left.mode === 'string'
    && left.mode === right.mode
}

function requireSingleLink(_context: ToolExecutionContext): boolean {
  return true
}

function assertSupportedObject(
  stats: fs.BigIntStats,
  absolutePath: string,
  allowedKinds: readonly HostAuthorizedPathIdentity['kind'][],
  singleLinkRequired: boolean,
): HostAuthorizedPathIdentity {
  if (stats.isSymbolicLink()) {
    throw createMutationGuardError(
      'host_authorized_symlink_rejected',
      `Host-authorized mutation does not follow a symbolic link or junction: ${absolutePath}`,
      'Symbolic link or junction rejected by mutation guard.',
    )
  }
  const kind = stats.isDirectory() ? 'directory' : stats.isFile() ? 'file' : null
  if (!kind || !allowedKinds.includes(kind)) {
    throw createMutationGuardError(
      'host_authorized_unsupported_object_kind',
      `Host-authorized mutation target has an unsupported filesystem kind: ${absolutePath}`,
      'Target filesystem object kind is not supported for this mutation.',
    )
  }
  if (singleLinkRequired && kind === 'file' && stats.nlink !== 1n) {
    throw createMutationGuardError(
      'host_authorized_multiply_linked_file_rejected',
      `Workspace-scoped mutation does not allow a multiply-linked file: ${absolutePath}`,
      'Multiply-linked file rejected by workspace mutation guard.',
    )
  }
  return identityFromStats(stats)
}

function assertIdentity(
  expected: HostAuthorizedPathIdentity,
  actual: HostAuthorizedPathIdentity,
  absolutePath: string,
  stableState = false,
): void {
  const matches = stableState
    ? sameStablePathIdentity(expected, actual)
    : sameObjectIdentity(expected, actual)
  if (!matches) {
    throw createMutationGuardError(
      'host_authorized_target_identity_changed',
      `Host-authorized mutation target changed before commit: ${absolutePath}`,
      'Target filesystem identity changed before commit.',
    )
  }
}

function captureDirectoryIdentity(absolutePath: string): HostAuthorizedPathIdentity {
  const linkStats = fs.lstatSync(absolutePath, { bigint: true })
  const identity = assertSupportedObject(linkStats, absolutePath, ['directory'], false)
  if (process.platform !== 'win32') {
    if (linkStats.dev <= 0n || linkStats.ino <= 0n) {
      throw createMutationGuardError(
        'host_authorized_directory_identity_invalid',
        `Host-authorized mutation directory reported invalid kernel identity: ${absolutePath}`,
        'Parent directory reported an invalid kernel device or inode identifier.',
      )
    }
    const openFlags = (fs.constants.O_RDONLY ?? 0)
      | (fs.constants.O_DIRECTORY ?? 0)
      | (fs.constants.O_NOFOLLOW ?? 0)
    const dirDescriptor = fs.openSync(absolutePath, openFlags)
    try {
      const descriptorStats = fs.fstatSync(dirDescriptor, { bigint: true })
      if (
        !descriptorStats.isDirectory()
        || descriptorStats.dev <= 0n
        || descriptorStats.ino <= 0n
        || descriptorStats.dev !== linkStats.dev
        || descriptorStats.ino !== linkStats.ino
      ) {
        throw createMutationGuardError(
          'host_authorized_directory_identity_changed',
          `Host-authorized mutation directory descriptor disagrees with path metadata: ${absolutePath}`,
          'Parent directory descriptor identity differed from path metadata.',
        )
      }
    } finally {
      fs.closeSync(dirDescriptor)
    }
  }
  const canonical = fs.realpathSync.native(absolutePath)
  if (!samePath(canonical, absolutePath)) {
    throw createMutationGuardError(
      'host_authorized_parent_symlink_rejected',
      `Host-authorized mutation parent changed through a symbolic link or junction: ${absolutePath}`,
      'Parent directory path resolved through a symbolic link or junction.',
    )
  }
  return identity
}

function assertDirectoryIdentity(
  absolutePath: string,
  expected: HostAuthorizedPathIdentity,
): void {
  const actual = captureDirectoryIdentity(absolutePath)
  if (!sameDirectoryObjectIdentity(expected, actual)) {
    throw createMutationGuardError(
      'host_authorized_directory_identity_changed',
      `Host-authorized mutation directory changed before commit: ${absolutePath}`,
      'Parent directory kernel identity changed before commit.',
    )
  }
}

function sameCanonicalScope(
  left: ResolvedToolExecutionPath,
  right: ResolvedToolExecutionPath,
): boolean {
  return left.insideWorkspace === right.insideWorkspace
    && samePath(left.scopeRoot, right.scopeRoot)
}

/**
 * Capture the object that was inspected while deriving a mutation. Commit
 * helpers require this same object (and, for files, the same size/mtime) to be
 * present at the last mile. This prevents an authorized pathname from being
 * rebound to a different inode after an edit/candidate was computed.
 */
export function captureHostAuthorizedPathIdentity(input: {
  context: ToolExecutionContext
  target: ResolvedToolExecutionPath
  allowedKinds?: readonly HostAuthorizedPathIdentity['kind'][]
}): HostAuthorizedPathIdentity {
  const current = revalidateResolvedToolExecutionMutationPath(input.context, input.target, 'write')
  const stats = fs.lstatSync(current.absolutePath, { bigint: true })
  return assertSupportedObject(
    stats,
    current.absolutePath,
    input.allowedKinds ?? ['file'],
    true,
  )
}

export function captureHostReadablePathIdentity(input: {
  context: ToolExecutionContext
  target: ResolvedToolExecutionPath
  allowedKinds?: readonly HostAuthorizedPathIdentity['kind'][]
}): HostAuthorizedPathIdentity {
  const current = resolvePathWithinToolExecutionContext(input.context, input.target.absolutePath, 'read')
  if (!samePath(current.absolutePath, input.target.absolutePath)) {
    throw new Error(`Host-readable source changed after authorization: ${input.target.absolutePath}`)
  }
  return assertSupportedObject(
    fs.lstatSync(current.absolutePath, { bigint: true }),
    current.absolutePath,
    input.allowedKinds ?? ['file'],
    false,
  )
}

export function captureHostReadableFileIdentity(input: {
  context: ToolExecutionContext
  target: ResolvedToolExecutionPath
}): HostAuthorizedPathIdentity {
  return captureHostReadablePathIdentity(input)
}

/** Same identity revision used by delivered files and subsequent reads. */
export function hostReadableFileRevision(identity: HostAuthorizedPathIdentity): string {
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex')
}

function applyPosixDirectoryPermissionModeIfOwned(
  absolutePath: string,
  desiredMode: number,
  requireApplied: boolean,
): void {
  if (process.platform === 'win32') return
  const linkStats = fs.lstatSync(absolutePath, { bigint: true })
  assertSupportedObject(linkStats, absolutePath, ['directory'], false)
  const openFlags = (fs.constants.O_RDONLY ?? 0)
    | (fs.constants.O_DIRECTORY ?? 0)
    | (fs.constants.O_NOFOLLOW ?? 0)
  const dirDescriptor = fs.openSync(absolutePath, openFlags)
  try {
    const descriptorStats = fs.fstatSync(dirDescriptor, { bigint: true })
    if (
      !descriptorStats.isDirectory()
      || descriptorStats.dev <= 0n
      || descriptorStats.ino <= 0n
      || descriptorStats.dev !== linkStats.dev
      || descriptorStats.ino !== linkStats.ino
    ) {
      throw createMutationGuardError(
        'host_authorized_directory_identity_changed',
        `Host-authorized mutation directory descriptor disagrees with path metadata: ${absolutePath}`,
        'Parent directory descriptor identity differed from path metadata.',
      )
    }
    const sanitizedMode = Number(BigInt(desiredMode) & POSIX_STANDARD_PERMISSION_MASK)
    if ((descriptorStats.mode & POSIX_ALL_MODE_BITS_MASK) === BigInt(sanitizedMode)) {
      return
    }
    const canModifyMode = typeof process.geteuid !== 'function'
      || process.geteuid() === 0
      || descriptorStats.uid === BigInt(process.geteuid())
    if (!canModifyMode) {
      if (requireApplied) {
        throw createMutationGuardError(
          'host_authorized_directory_mode_unavailable',
          `Host-authorized directory mode could not be applied on unowned directory: ${absolutePath}`,
          'Directory mode could not be applied.',
        )
      }
      return
    }
    fs.fchmodSync(dirDescriptor, sanitizedMode)
    const updatedStats = fs.fstatSync(dirDescriptor, { bigint: true })
    if ((updatedStats.mode & POSIX_ALL_MODE_BITS_MASK) !== BigInt(sanitizedMode)) {
      throw createMutationGuardError(
        'host_authorized_directory_mode_mismatch',
        `Host-authorized directory mode did not match expected permissions: ${absolutePath}`,
        'Directory permission mode verification failed.',
      )
    }
  } finally {
    fs.closeSync(dirDescriptor)
  }
}

/** Create missing parent directories one component at a time under the canonical root. */
export function ensureHostAuthorizedMutationParent(input: {
  context: ToolExecutionContext
  target: ResolvedToolExecutionPath
  authorizeCreation?: (path: string) => void
  onCreated?: (path: string, identity: HostAuthorizedPathIdentity) => void
}): void {
  const targetParent = path.dirname(input.target.absolutePath)
  const relativeParent = path.relative(input.target.scopeRoot, targetParent)
  if (
    relativeParent === '..'
    || relativeParent.startsWith(`..${path.sep}`)
    || path.isAbsolute(relativeParent)
  ) {
    throw createMutationGuardError(
      'host_authorized_parent_outside_scope',
      `Host-authorized mutation parent is outside its canonical root: ${targetParent}`,
      'Mutation parent directory is outside the authorized canonical root.',
    )
  }

  let cursor = input.target.scopeRoot
  captureDirectoryIdentity(cursor)
  for (const segment of relativeParent.split(path.sep).filter(Boolean)) {
    const candidate = path.join(cursor, segment)
    if (!fs.existsSync(candidate)) {
      input.authorizeCreation?.(candidate)
      const candidatePath = resolvePathWithinToolExecutionContext(input.context, candidate, 'write')
      const parentIdentity = captureDirectoryIdentity(cursor)
      revalidateResolvedToolExecutionMutationPath(input.context, candidatePath, 'write')
      const isPrivateDir = isPrivateHostMutationDirectoryTarget(candidatePath)
      let createdDir = false
      try {
        if (isPrivateDir) {
          fs.mkdirSync(candidate, { mode: POSIX_PRIVATE_DIRECTORY_MODE })
        } else {
          fs.mkdirSync(candidate)
        }
        createdDir = true
      } catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code !== 'EEXIST') throw error
      }
      assertDirectoryIdentity(cursor, parentIdentity)
      revalidateResolvedToolExecutionMutationPath(input.context, candidatePath, 'write')
      if (isPrivateDir) {
        applyPosixDirectoryPermissionModeIfOwned(candidate, POSIX_PRIVATE_DIRECTORY_MODE, createdDir)
      }
      if (createdDir) input.onCreated?.(candidate, captureDirectoryIdentity(candidate))
    } else if (isPrivateHostMutationDirectoryPath(input.target.scopeRoot, candidate)) {
      applyPosixDirectoryPermissionModeIfOwned(candidate, POSIX_PRIVATE_DIRECTORY_MODE, false)
    }
    captureDirectoryIdentity(candidate)
    cursor = candidate
  }
  revalidateResolvedToolExecutionMutationPath(input.context, input.target, 'write')
}

type CheckedWritableDescriptorTarget = Readonly<{
  context: ToolExecutionContext
  target: ResolvedToolExecutionPath
  expectedIdentity: HostAuthorizedPathIdentity | null
  preservedSourceIdentity?: HostAuthorizedPathIdentity | null
  newFileModePolicy?: HostAuthorizedNewFileModePolicy
  onTargetStart?: () => void
}>

type CheckedWritableDescriptorResult = Readonly<{
  created: boolean
  byteLength: number
  committedIdentity: HostAuthorizedPathIdentity
}>

function withCheckedWritableDescriptor(input: CheckedWritableDescriptorTarget & {
  write: (descriptor: number) => void
}): CheckedWritableDescriptorResult {
  const transaction = checkedWritableDescriptorTransaction(input)
  const opened = transaction.next()
  if (opened.done) return opened.value
  try {
    input.write(opened.value)
    fs.fsyncSync(opened.value)
  } catch (error) {
    transaction.throw(error)
    throw error
  }
  const committed = transaction.next()
  if (!committed.done) throw new Error('host_authorized_file_commit_incomplete')
  return committed.value
}

function* checkedWritableDescriptorTransaction(
  input: CheckedWritableDescriptorTarget,
): Generator<number, CheckedWritableDescriptorResult, void> {
  let replaceAttempted = false
  try {
    return yield* checkedWritableDescriptorTransactionUnchecked({
      ...input,
      onReplaceAttempted: () => {
        replaceAttempted = true
        input.onTargetStart?.()
      },
    })
  } catch (error) {
    throw createHostAuthorizedFileMutationError({
      effectState: replaceAttempted ? 'effect_may_have_occurred' : 'not_started',
      evidenceCode: replaceAttempted
        ? 'host_authorized_file_replace_attempted'
        : 'host_authorized_file_replace_not_started',
      cause: error,
    })
  }
}

function* checkedWritableDescriptorTransactionUnchecked(input: CheckedWritableDescriptorTarget & {
  onReplaceAttempted: () => void
}): Generator<number, CheckedWritableDescriptorResult, void> {
  ensureHostAuthorizedMutationParent({ context: input.context, target: input.target })
  const current = revalidateResolvedToolExecutionMutationPath(input.context, input.target, 'write')
  const parentPath = path.dirname(current.absolutePath)
  const parentIdentity = captureDirectoryIdentity(parentPath)
  const targetExists = fs.existsSync(current.absolutePath)
  if (targetExists !== Boolean(input.expectedIdentity)) {
    throw createMutationGuardError(
      'host_authorized_target_existence_changed',
      `Host-authorized mutation target existence changed before commit: ${current.absolutePath}`,
      'Target existence changed before commit.',
    )
  }

  if (input.expectedIdentity) {
    const currentIdentity = assertSupportedObject(
      fs.lstatSync(current.absolutePath, { bigint: true }),
      current.absolutePath,
      ['file'],
      requireSingleLink(input.context),
    )
    assertIdentity(input.expectedIdentity, currentIdentity, current.absolutePath, true)
  }

  // Never truncate or write through the authorized target's descriptor. On
  // Windows a regular Node/libuv handle permits delete sharing, so another
  // process could move that open file outside the write root after validation
  // and turn a descriptor-pinned write into an external mutation. Build the
  // new contents in an unpredictable same-parent staging file, then replace
  // the authorized pathname only after its original identity is revalidated.
  const noFollow = fs.constants.O_NOFOLLOW ?? 0
  let stagingPath = ''
  let stagingTarget: ResolvedToolExecutionPath | null = null
  let stagingContext = input.context
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = path.join(parentPath, `.hbs-write-${randomUUID()}.tmp`)
    if (fs.existsSync(candidate)) continue
    stagingContext = issueMainFileStagingExecutionContext(input.context, current, candidate)
    const resolvedCandidate = resolvePathWithinToolExecutionContext(stagingContext, candidate, 'write')
    if (!sameCanonicalScope(current, resolvedCandidate)) {
      throw createMutationGuardError(
        'host_authorized_staging_scope_escaped',
        `Host-authorized staging file escaped its canonical scope: ${candidate}`,
        'Staging file escaped its authorized canonical scope.',
      )
    }
    stagingPath = candidate
    stagingTarget = resolvedCandidate
    break
  }
  if (!stagingPath || !stagingTarget) {
    throw createMutationGuardError(
      'host_authorized_staging_allocation_failed',
      `Unable to allocate a Host-authorized staging file in: ${parentPath}`,
      'Unable to allocate a Host-authorized staging file.',
    )
  }

  revalidateResolvedToolExecutionMutationPath(stagingContext, stagingTarget, 'write')
  assertDirectoryIdentity(parentPath, parentIdentity)
  const descriptor = fs.openSync(
    stagingPath,
    fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow,
    POSIX_PRIVATE_FILE_MODE,
  )
  let stagingIdentity: HostAuthorizedPathIdentity | null = null
  let committed = false
  try {
    const initialDescriptorStats = fs.fstatSync(descriptor, { bigint: true })
    if (
      process.platform !== 'win32'
      && path.sep === '/'
      && (initialDescriptorStats.mode & POSIX_PRIVATE_STAGING_FORBIDDEN_MASK) !== 0n
    ) {
      throw createMutationGuardError(
        'host_authorized_staging_not_private',
        `Host-authorized staging file did not open with owner-only permissions: ${stagingPath}`,
        'Staging file failed owner-only permission verification.',
      )
    }
    const descriptorIdentity = assertSupportedObject(
      initialDescriptorStats,
      stagingPath,
      ['file'],
      requireSingleLink(input.context),
    )
    stagingIdentity = descriptorIdentity
    const pathIdentity = assertSupportedObject(
      fs.lstatSync(stagingPath, { bigint: true }),
      stagingPath,
      ['file'],
      requireSingleLink(input.context),
    )
    assertIdentity(descriptorIdentity, pathIdentity, stagingPath, true)
    assertDirectoryIdentity(parentPath, parentIdentity)

    yield descriptor
    stagingIdentity = assertSupportedObject(
      fs.fstatSync(descriptor, { bigint: true }),
      stagingPath,
      ['file'],
      requireSingleLink(input.context),
    )
    assertIdentity(
      stagingIdentity,
      assertSupportedObject(
        fs.lstatSync(stagingPath, { bigint: true }),
        stagingPath,
        ['file'],
        requireSingleLink(input.context),
      ),
      stagingPath,
      true,
    )

    const targetStillExists = fs.existsSync(current.absolutePath)
    if (targetStillExists !== Boolean(input.expectedIdentity)) {
      throw createMutationGuardError(
        'host_authorized_target_existence_changed',
        `Host-authorized mutation target existence changed before commit: ${current.absolutePath}`,
        'Target existence changed before commit.',
      )
    }
    if (input.expectedIdentity) {
      assertIdentity(
        input.expectedIdentity,
        assertSupportedObject(
          fs.lstatSync(current.absolutePath, { bigint: true }),
          current.absolutePath,
          ['file'],
          requireSingleLink(input.context),
        ),
        current.absolutePath,
        true,
      )
    }
    revalidateResolvedToolExecutionMutationPath(input.context, current, 'write')
    revalidateResolvedToolExecutionMutationPath(stagingContext, stagingTarget, 'write')
    assertDirectoryIdentity(parentPath, parentIdentity)

    const desiredPosixPermissionMode = process.platform !== 'win32'
      ? resolveDesiredPosixFilePermissionMode({
          target: current,
          expectedIdentity: input.expectedIdentity,
          preservedSourceIdentity: input.preservedSourceIdentity ?? null,
          newFileModePolicy: input.newFileModePolicy,
        })
      : null

    if (desiredPosixPermissionMode !== null) {
      const preCommitDescriptorStats = fs.fstatSync(descriptor, { bigint: true })
      if ((preCommitDescriptorStats.mode & POSIX_ALL_MODE_BITS_MASK) !== BigInt(desiredPosixPermissionMode)) {
        fs.fchmodSync(descriptor, desiredPosixPermissionMode)
      }
      const chmodDescriptorStats = fs.fstatSync(descriptor, { bigint: true })
      if ((chmodDescriptorStats.mode & POSIX_ALL_MODE_BITS_MASK) !== BigInt(desiredPosixPermissionMode)) {
        throw createMutationGuardError(
          'host_authorized_staging_mode_mismatch',
          `Host-authorized staging descriptor mode did not match expected permissions: ${stagingPath}`,
          'Staging descriptor permissions did not match the authorized mode.',
        )
      }
      stagingIdentity = assertSupportedObject(
        chmodDescriptorStats,
        stagingPath,
        ['file'],
        requireSingleLink(input.context),
      )
      assertIdentity(
        stagingIdentity,
        assertSupportedObject(
          fs.lstatSync(stagingPath, { bigint: true }),
          stagingPath,
          ['file'],
          requireSingleLink(input.context),
        ),
        stagingPath,
        true,
      )
      const targetExistsBeforePublish = fs.existsSync(current.absolutePath)
      if (targetExistsBeforePublish !== Boolean(input.expectedIdentity)) {
        throw createMutationGuardError(
          'host_authorized_target_existence_changed',
          `Host-authorized mutation target existence changed before commit: ${current.absolutePath}`,
          'Target existence changed before commit.',
        )
      }
      if (input.expectedIdentity) {
        assertIdentity(
          input.expectedIdentity,
          assertSupportedObject(
            fs.lstatSync(current.absolutePath, { bigint: true }),
            current.absolutePath,
            ['file'],
            requireSingleLink(input.context),
          ),
          current.absolutePath,
          true,
        )
      }
      revalidateResolvedToolExecutionMutationPath(input.context, current, 'write')
      revalidateResolvedToolExecutionMutationPath(stagingContext, stagingTarget, 'write')
      assertDirectoryIdentity(parentPath, parentIdentity)
    }

    // Enter the effect-unknown window before asking the host filesystem to
    // replace the target. A thrown call can mean either that no mutation
    // happened or that the replace committed but its acknowledgement was
    // lost, so callers must not blindly retry from this point onward.
    input.onReplaceAttempted()
    if (input.expectedIdentity) {
      fs.renameSync(stagingPath, current.absolutePath)
    } else {
      // Publishing a missing target must be atomic and must not replace a file
      // created after the last existence check. A same-directory hard link
      // exposes the completed staging bytes and fails if any target exists.
      let linked = false
      try {
        fs.linkSync(stagingPath, current.absolutePath)
        linked = true
      } catch (error) {
        const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
        // libuv maps Windows ERROR_INVALID_FUNCTION to EISDIR. After checking
        // that staging is still our regular file, this also covers FAT/exFAT.
        if (process.platform !== 'win32' || (code !== 'ENOTSUP' && code !== 'ENOSYS' && code !== 'EISDIR')) {
          throw error
        }
        assertIdentity(stagingIdentity, assertSupportedObject(
          fs.lstatSync(stagingPath, { bigint: true }), stagingPath, ['file'], true,
        ), stagingPath, true)
        revalidateResolvedToolExecutionMutationPath(input.context, current, 'write')
        revalidateResolvedToolExecutionMutationPath(stagingContext, stagingTarget, 'write')
        assertDirectoryIdentity(parentPath, parentIdentity)
        moveWindowsFileWithoutReplacement(stagingPath, current.absolutePath)
      }
      if (linked) fs.unlinkSync(stagingPath)
    }
    committed = true
    let verified = false
    try {
      const committedStats = fs.lstatSync(current.absolutePath, { bigint: true })
      const committedIdentity = assertSupportedObject(
        committedStats,
        current.absolutePath,
        ['file'],
        requireSingleLink(input.context),
      )
      const postRenameDescriptorIdentity = assertSupportedObject(
        fs.fstatSync(descriptor, { bigint: true }),
        current.absolutePath,
        ['file'],
        requireSingleLink(input.context),
      )
      // MoveFileEx may preserve the replaced destination's creation timestamp
      // on Windows. The volume/file ID must remain the staging object, and the
      // post-rename descriptor and pathname must agree on the complete state.
      if (!sameKernelFileId(stagingIdentity, postRenameDescriptorIdentity)) {
        throw createMutationGuardError(
          'host_authorized_commit_staging_changed',
          `Host-authorized staging object changed during commit: ${current.absolutePath}`,
          'Staging object identity changed during commit.',
        )
      }
      assertIdentity(postRenameDescriptorIdentity, committedIdentity, current.absolutePath, true)
      if (
        desiredPosixPermissionMode !== null
        && (committedStats.mode & POSIX_ALL_MODE_BITS_MASK) !== BigInt(desiredPosixPermissionMode)
      ) {
        throw createMutationGuardError(
          'host_authorized_commit_mode_mismatch',
          `Host-authorized committed file mode did not match expected permissions: ${current.absolutePath}`,
          'Committed file permissions did not match the authorized mode.',
        )
      }
      revalidateResolvedToolExecutionMutationPath(input.context, current, 'write')
      assertDirectoryIdentity(parentPath, parentIdentity)
      verified = true
      return {
        created: !input.expectedIdentity,
        byteLength: Number(committedIdentity.byteLength),
        committedIdentity,
      }
    } finally {
      if (!verified && !input.expectedIdentity) {
        try {
          const candidatePath = process.platform === 'win32'
            ? current.absolutePath.replace(/[. ]+$/u, '')
            : current.absolutePath
          const stats = fs.lstatSync(candidatePath, { bigint: true })
          const candidateIdentity = assertSupportedObject(stats, candidatePath, ['file'], false)
          if (sameKernelFileId(stagingIdentity, candidateIdentity)) {
            fs.unlinkSync(candidatePath)
          }
        } catch {
          // Best-effort cleanup when a newly linked path fails post-commit revalidation.
        }
      }
    }
  } finally {
    if (!committed && process.platform !== 'win32') {
      try {
        fs.fchmodSync(descriptor, POSIX_PRIVATE_FILE_MODE)
      } catch {
        // Best-effort re-privatization of an unpublished staging descriptor.
      }
    }
    fs.closeSync(descriptor)
    if (stagingContext !== input.context) releaseMainWorkspaceToolExecutionContext(stagingContext)
    if (!committed && stagingIdentity && fs.existsSync(stagingPath)) {
      try {
        const currentStagingIdentity = assertSupportedObject(
          fs.lstatSync(stagingPath, { bigint: true }),
          stagingPath,
          ['file'],
          // A failed create acknowledgement can leave our staging object also
          // linked at the destination. Remove only this exact staging identity.
          input.expectedIdentity !== null && requireSingleLink(input.context),
        )
        assertIdentity(stagingIdentity, currentStagingIdentity, stagingPath)
        fs.unlinkSync(stagingPath)
      } catch {
        // Never unlink a pathname that no longer resolves to our staging
        // object. A later Host cleanup may remove an abandoned private temp.
      }
    }
  }
}

export function writeHostAuthorizedFile(input: {
  context: ToolExecutionContext
  target: ResolvedToolExecutionPath
  expectedIdentity: HostAuthorizedPathIdentity | null
  preservedSourceIdentity?: HostAuthorizedPathIdentity | null
  newFileModePolicy?: HostAuthorizedNewFileModePolicy
  content: string | Buffer
  onTargetStart?: () => void
}): {
  created: boolean
  byteLength: number
  committedIdentity: HostAuthorizedPathIdentity
} {
  const result = withCheckedWritableDescriptor({
    context: input.context,
    target: input.target,
    expectedIdentity: input.expectedIdentity,
    preservedSourceIdentity: input.preservedSourceIdentity,
    newFileModePolicy: input.newFileModePolicy,
    onTargetStart: input.onTargetStart,
    write: (descriptor) => {
      fs.ftruncateSync(descriptor, 0)
      fs.writeFileSync(descriptor, input.content)
    },
  })
  return {
    created: result.created,
    byteLength: result.byteLength,
    committedIdentity: result.committedIdentity,
  }
}

export function copyHostAuthorizedFile(input: {
  context: ToolExecutionContext
  sourceContext?: ToolExecutionContext
  source: ResolvedToolExecutionPath
  target: ResolvedToolExecutionPath
  expectedSourceIdentity: HostAuthorizedPathIdentity
  expectedTargetIdentity: HostAuthorizedPathIdentity | null
  preservedSourceIdentity?: HostAuthorizedPathIdentity | null
}): { created: boolean; byteLength: number } {
  const sourceContext = input.sourceContext ?? input.context
  const noFollow = fs.constants.O_NOFOLLOW ?? 0
  const sourceDescriptor = fs.openSync(input.source.absolutePath, fs.constants.O_RDONLY | noFollow)
  try {
    const sourceDescriptorIdentity = assertSupportedObject(
      fs.fstatSync(sourceDescriptor, { bigint: true }),
      input.source.absolutePath,
      ['file'],
      false,
    )
    assertIdentity(input.expectedSourceIdentity, sourceDescriptorIdentity, input.source.absolutePath, true)
    const sourcePathIdentity = assertSupportedObject(
      fs.lstatSync(input.source.absolutePath, { bigint: true }),
      input.source.absolutePath,
      ['file'],
      false,
    )
    assertIdentity(sourceDescriptorIdentity, sourcePathIdentity, input.source.absolutePath, true)
    const currentSource = resolvePathWithinToolExecutionContext(
      sourceContext,
      input.source.absolutePath,
      'read',
    )
    if (!samePath(currentSource.absolutePath, input.source.absolutePath)) {
      throw new Error(`Host-readable source changed before copy: ${input.source.absolutePath}`)
    }

    const result = withCheckedWritableDescriptor({
      context: input.context,
      target: input.target,
      expectedIdentity: input.expectedTargetIdentity,
      preservedSourceIdentity: input.preservedSourceIdentity !== undefined
        ? input.preservedSourceIdentity
        : sourceDescriptorIdentity,
      write: (targetDescriptor) => {
        fs.ftruncateSync(targetDescriptor, 0)
        const buffer = Buffer.allocUnsafe(64 * 1024)
        let sourceOffset = 0
        while (true) {
          const bytesRead = fs.readSync(sourceDescriptor, buffer, 0, buffer.length, sourceOffset)
          if (bytesRead === 0) break
          let written = 0
          while (written < bytesRead) {
            written += fs.writeSync(targetDescriptor, buffer, written, bytesRead - written, null)
          }
          sourceOffset += bytesRead
        }
        const finalDescriptorIdentity = assertSupportedObject(
          fs.fstatSync(sourceDescriptor, { bigint: true }),
          input.source.absolutePath,
          ['file'],
          false,
        )
        assertIdentity(
          sourceDescriptorIdentity,
          finalDescriptorIdentity,
          input.source.absolutePath,
          true,
        )
        const finalPathIdentity = assertSupportedObject(
          fs.lstatSync(input.source.absolutePath, { bigint: true }),
          input.source.absolutePath,
          ['file'],
          false,
        )
        assertIdentity(finalDescriptorIdentity, finalPathIdentity, input.source.absolutePath, true)
        const finalSource = resolvePathWithinToolExecutionContext(
          sourceContext,
          input.source.absolutePath,
          'read',
        )
        if (!samePath(finalSource.absolutePath, input.source.absolutePath)) {
          throw new Error(`Host-readable source changed during copy: ${input.source.absolutePath}`)
        }
      },
    })
    return { created: result.created, byteLength: result.byteLength }
  } finally {
    fs.closeSync(sourceDescriptor)
  }
}

const readCopyChunk = promisify(fs.read)
const writeCopyChunk = promisify(fs.write)
function syncCopyDescriptor(descriptor: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    fs.fsync(descriptor, (error) => {
      if (error) reject(error)
      else resolve()
    })
  })
}

export async function writeHostAuthorizedFileAsync(input: Parameters<typeof writeHostAuthorizedFile>[0]): Promise<CheckedWritableDescriptorResult> {
  const transaction = checkedWritableDescriptorTransaction(input)
  const opened = transaction.next()
  if (opened.done) return opened.value
  try {
    await new Promise<void>((resolve, reject) => fs.writeFile(opened.value, input.content, error => error ? reject(error) : resolve()))
    await syncCopyDescriptor(opened.value)
  } catch (error) {
    transaction.throw(error)
    throw error
  }
  const committed = transaction.next()
  if (!committed.done) throw new Error('host_authorized_file_commit_incomplete')
  return committed.value
}

/** Publish a Host-owned original through the same workspace identity transaction. */
export async function writeHostAuthorizedFileFromDescriptor(input: {
  context: ToolExecutionContext
  target: ResolvedToolExecutionPath
  sourceDescriptor: number
  byteLength: number
  sha256: string
  newFileModePolicy?: HostAuthorizedNewFileModePolicy
  verifySource(): Promise<void>
  assertCurrent(): void
}): Promise<void> {
  input.assertCurrent()
  const transaction = checkedWritableDescriptorTransaction({
    context: input.context,
    target: input.target,
    expectedIdentity: null,
    newFileModePolicy: input.newFileModePolicy,
  })
  const opened = transaction.next()
  if (opened.done) throw new Error('host_authorized_file_staging_unavailable')
  try {
    const buffer = Buffer.allocUnsafe(Math.min(1024 * 1024, Math.max(1, input.byteLength)))
    const digest = createHash('sha256')
    let offset = 0
    while (offset < input.byteLength) {
      input.assertCurrent()
      const { bytesRead } = await readCopyChunk(input.sourceDescriptor, buffer, 0, Math.min(buffer.length, input.byteLength - offset), offset)
      if (!bytesRead) throw new Error('host_authorized_copy_source_short_read')
      digest.update(buffer.subarray(0, bytesRead))
      let written = 0
      while (written < bytesRead) {
        const { bytesWritten } = await writeCopyChunk(opened.value, buffer, written, bytesRead - written, offset + written)
        if (!bytesWritten) throw new Error('host_authorized_copy_short_write')
        written += bytesWritten
      }
      offset += bytesRead
    }
    await syncCopyDescriptor(opened.value)
    await input.verifySource()
    if (digest.digest('hex') !== input.sha256) throw new Error('host_authorized_copy_source_changed')
    input.assertCurrent()
  } catch (error) {
    transaction.throw(error)
    throw error
  }
  if (!transaction.next().done) throw new Error('host_authorized_file_commit_incomplete')
}

/** Large user imports share the checked publication path without blocking Main on data transfer. */
export async function copyHostAuthorizedFileAsync(input: Parameters<typeof copyHostAuthorizedFile>[0]): Promise<{ byteLength: number }> {
  const transaction = checkedWritableDescriptorTransaction({
    context: input.context,
    target: input.target,
    expectedIdentity: input.expectedTargetIdentity,
    preservedSourceIdentity: input.expectedSourceIdentity,
  })
  const opened = transaction.next()
  if (opened.done) return { byteLength: opened.value.byteLength }
  const targetDescriptor = opened.value
  try {
    await withCheckedHostReadableFileAsync({
      context: input.sourceContext ?? input.context,
      target: input.source,
      expectedIdentity: input.expectedSourceIdentity,
      read: async ({ descriptor, stats }) => {
        if (!Number.isSafeInteger(stats.size) || stats.size < 0) throw new Error('host_authorized_copy_source_size_invalid')
        const buffer = Buffer.allocUnsafe(Math.min(1024 * 1024, Math.max(1, stats.size)))
        let offset = 0
        while (offset < stats.size) {
          const { bytesRead } = await readCopyChunk(descriptor, buffer, 0, Math.min(buffer.length, stats.size - offset), offset)
          if (bytesRead <= 0) throw new Error('host_authorized_copy_source_short_read')
          let written = 0
          while (written < bytesRead) {
            const { bytesWritten } = await writeCopyChunk(targetDescriptor, buffer, written, bytesRead - written, offset + written)
            if (bytesWritten <= 0) throw new Error('host_authorized_copy_short_write')
            written += bytesWritten
          }
          offset += bytesRead
        }
        await syncCopyDescriptor(targetDescriptor)
      },
    })
  } catch (error) {
    transaction.throw(error)
    throw error
  }
  const committed = transaction.next()
  if (!committed.done) throw new Error('host_authorized_file_commit_incomplete')
  return { byteLength: committed.value.byteLength }
}

export function renameHostAuthorizedPath(input: {
  context: ToolExecutionContext
  source: ResolvedToolExecutionPath
  destination: ResolvedToolExecutionPath
  expectedSourceIdentity: HostAuthorizedPathIdentity
  exclusive?: boolean
  createParents?: {
    authorizeCreation: (path: string) => void
    onCreated: (path: string, identity: HostAuthorizedPathIdentity) => void
  }
  /** Called only after all pre-commit checks, immediately before the syscall. */
  onTargetStart?: () => void
}): HostAuthorizedPathIdentity {
  if (
    !sameCanonicalScope(input.source, input.destination)
  ) {
    throw new Error('Host path rename must stay within one canonical scope')
  }
  const source = revalidateResolvedToolExecutionMutationPath(input.context, input.source, 'write')
  const destination = revalidateResolvedToolExecutionMutationPath(input.context, input.destination, 'write')
  if (fs.existsSync(destination.absolutePath)) {
    throw new Error(`Host-authorized rename destination appeared before commit: ${destination.absolutePath}`)
  }
  const sourceIdentity = assertSupportedObject(
    fs.lstatSync(source.absolutePath, { bigint: true }),
    source.absolutePath,
    ['file', 'directory'],
    true,
  )
  assertIdentity(input.expectedSourceIdentity, sourceIdentity, source.absolutePath, true)
  const sourceParent = path.dirname(source.absolutePath)
  const destinationParent = path.dirname(destination.absolutePath)
  const sourceParentIdentity = captureDirectoryIdentity(sourceParent)
  if (input.createParents) {
    if (!destination.insideWorkspace) throw new Error('workspace_path_outside_registered_root')
    ensureHostAuthorizedMutationParent({ context: input.context, target: destination, ...input.createParents })
  }
  const destinationParentIdentity = captureDirectoryIdentity(destinationParent)
  revalidateResolvedToolExecutionMutationPath(input.context, source, 'write')
  revalidateResolvedToolExecutionMutationPath(input.context, destination, 'write')
  assertDirectoryIdentity(sourceParent, sourceParentIdentity)
  assertDirectoryIdentity(destinationParent, destinationParentIdentity)

  input.onTargetStart?.()
  if (!input.exclusive) {
    fs.renameSync(source.absolutePath, destination.absolutePath)
  } else if (sourceIdentity.kind === 'file') {
    // link is an exclusive publication. Node's rename can replace a target
    // created after the final path check, including on Windows.
    let linked = false
    try {
      fs.linkSync(source.absolutePath, destination.absolutePath)
      linked = true
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (process.platform !== 'win32' || !['ENOTSUP', 'ENOSYS', 'EISDIR'].includes(code ?? '')) throw error
      moveWindowsFileWithoutReplacement(source.absolutePath, destination.absolutePath)
    }
    if (linked) {
      assertDirectoryIdentity(sourceParent, sourceParentIdentity)
      assertDirectoryIdentity(destinationParent, destinationParentIdentity)
      for (const target of [source, destination]) {
        const current = assertSupportedObject(fs.lstatSync(target.absolutePath, { bigint: true }), target.absolutePath, ['file'], false)
        assertIdentity(sourceIdentity, current, target.absolutePath)
      }
      fs.unlinkSync(source.absolutePath)
    }
  } else {
    // On POSIX rename can replace an empty directory. Reserve the destination
    // exclusively before publishing. Windows rejects an existing directory.
    if (process.platform !== 'win32') {
      fs.mkdirSync(destination.absolutePath)
      const reserved = captureDirectoryIdentity(destination.absolutePath)
      try {
        assertDirectoryIdentity(destinationParent, destinationParentIdentity)
        assertDirectoryIdentity(destination.absolutePath, reserved)
        fs.renameSync(source.absolutePath, destination.absolutePath)
      } catch (error) {
        assertDirectoryIdentity(destination.absolutePath, reserved)
        fs.rmdirSync(destination.absolutePath)
        throw error
      }
    } else {
      fs.renameSync(source.absolutePath, destination.absolutePath)
    }
  }

  const committedIdentity = assertSupportedObject(
    fs.lstatSync(destination.absolutePath, { bigint: true }),
    destination.absolutePath,
    [sourceIdentity.kind],
    requireSingleLink(input.context),
  )
  assertIdentity(sourceIdentity, committedIdentity, destination.absolutePath)
  revalidateResolvedToolExecutionMutationPath(input.context, destination, 'write')
  assertDirectoryIdentity(sourceParent, sourceParentIdentity)
  assertDirectoryIdentity(destinationParent, destinationParentIdentity)
  if (fs.existsSync(source.absolutePath)) {
    throw new Error(`Host-authorized rename source still exists after commit: ${source.absolutePath}`)
  }
  assertDirectoryIdentity(sourceParent, sourceParentIdentity)
  assertDirectoryIdentity(destinationParent, destinationParentIdentity)
  return committedIdentity
}

export async function trashHostAuthorizedFile(input: {
  context: ToolExecutionContext
  target: ResolvedToolExecutionPath
  expectedIdentity: HostAuthorizedPathIdentity
  trash: (absolutePath: string) => Promise<void>
}): Promise<void> {
  const current = revalidateResolvedToolExecutionMutationPath(input.context, input.target, 'write')
  const pathIdentity = assertSupportedObject(
    fs.lstatSync(current.absolutePath, { bigint: true }),
    current.absolutePath,
    ['file'],
    requireSingleLink(input.context),
  )
  assertIdentity(input.expectedIdentity, pathIdentity, current.absolutePath, true)
  const parentPath = path.dirname(current.absolutePath)
  const parentIdentity = captureDirectoryIdentity(parentPath)
  const noFollow = fs.constants.O_NOFOLLOW ?? 0
  const descriptor = fs.openSync(current.absolutePath, fs.constants.O_RDONLY | noFollow)
  try {
    const descriptorIdentity = assertSupportedObject(
      fs.fstatSync(descriptor, { bigint: true }),
      current.absolutePath,
      ['file'],
      requireSingleLink(input.context),
    )
    assertIdentity(input.expectedIdentity, descriptorIdentity, current.absolutePath, true)
    assertIdentity(
      descriptorIdentity,
      assertSupportedObject(
        fs.lstatSync(current.absolutePath, { bigint: true }),
        current.absolutePath,
        ['file'],
        requireSingleLink(input.context),
      ),
      current.absolutePath,
      true,
    )
    assertDirectoryIdentity(parentPath, parentIdentity)
    revalidateResolvedToolExecutionMutationPath(input.context, current, 'write')
    await input.trash(current.absolutePath)
    assertDirectoryIdentity(parentPath, parentIdentity)
    revalidateResolvedToolExecutionMutationPath(input.context, current, 'write')
    if (fs.existsSync(current.absolutePath)) {
      throw new Error(`Host-authorized trash target still exists after commit: ${current.absolutePath}`)
    }
    assertDirectoryIdentity(parentPath, parentIdentity)
  } finally {
    fs.closeSync(descriptor)
  }
}

function resolveExactAuthorizedPath(
  context: ToolExecutionContext,
  absolutePath: string,
  mode: 'read' | 'write',
): ResolvedToolExecutionPath {
  const requested = path.resolve(absolutePath)
  const resolved = resolvePathWithinToolExecutionContext(context, requested, mode)
  if (!samePath(resolved.absolutePath, requested)) {
    throw new Error(`Host-authorized path traverses a symbolic link or junction: ${requested}`)
  }
  return resolved
}

/** Create exactly one directory after its parent path and identity are rechecked. */
export function createHostAuthorizedDirectory(input: {
  context: ToolExecutionContext
  target: ResolvedToolExecutionPath
  preservedIdentity?: HostAuthorizedPathIdentity | null
}): HostAuthorizedPathIdentity {
  ensureHostAuthorizedMutationParent({ context: input.context, target: input.target })
  const current = revalidateResolvedToolExecutionMutationPath(input.context, input.target, 'write')
  if (fs.existsSync(current.absolutePath)) {
    throw new Error(`Host-authorized directory target already exists: ${current.absolutePath}`)
  }
  const parentPath = path.dirname(current.absolutePath)
  const parentIdentity = captureDirectoryIdentity(parentPath)
  revalidateResolvedToolExecutionMutationPath(input.context, current, 'write')
  assertDirectoryIdentity(parentPath, parentIdentity)
  const isPrivateDir = isPrivateHostMutationDirectoryTarget(current)
  const preservedDirMode = !isPrivateDir
    && process.platform !== 'win32'
    && input.preservedIdentity?.mode !== undefined
    ? parseSanitizedPosixFilePermissionMode(input.preservedIdentity.mode, current.absolutePath)
    : null
  if (isPrivateDir) {
    fs.mkdirSync(current.absolutePath, { mode: POSIX_PRIVATE_DIRECTORY_MODE })
    applyPosixDirectoryPermissionModeIfOwned(current.absolutePath, POSIX_PRIVATE_DIRECTORY_MODE, true)
  } else if (preservedDirMode !== null) {
    fs.mkdirSync(current.absolutePath, { mode: preservedDirMode })
    applyPosixDirectoryPermissionModeIfOwned(current.absolutePath, preservedDirMode, true)
  } else {
    fs.mkdirSync(current.absolutePath)
  }
  assertDirectoryIdentity(parentPath, parentIdentity)
  revalidateResolvedToolExecutionMutationPath(input.context, current, 'write')
  return captureHostAuthorizedPathIdentity({
    context: input.context,
    target: current,
    allowedKinds: ['directory'],
  })
}

type AuthorizedTreeEntry = {
  relativePath: string
  resolved: ResolvedToolExecutionPath
  identity: HostAuthorizedPathIdentity
}

function* captureMutationTreeSteps(input: {
  context: ToolExecutionContext
  root: ResolvedToolExecutionPath
  expectedRootIdentity: HostAuthorizedPathIdentity
}): Generator<string | undefined, AuthorizedTreeEntry[], readonly string[] | undefined> {
  const entries: AuthorizedTreeEntry[] = []
  function* visit(
    resolved: ResolvedToolExecutionPath,
    relativePath: string,
    expectedIdentity?: HostAuthorizedPathIdentity,
  ): Generator<string | undefined, void, readonly string[] | undefined> {
    yield undefined
    const current = revalidateResolvedToolExecutionMutationPath(input.context, resolved, 'write')
    const identity = assertSupportedObject(
      fs.lstatSync(current.absolutePath, { bigint: true }),
      current.absolutePath,
      ['file', 'directory'],
      requireSingleLink(input.context),
    )
    if (expectedIdentity) {
      assertIdentity(expectedIdentity, identity, current.absolutePath, true)
    }
    entries.push({ relativePath, resolved: current, identity })
    if (identity.kind !== 'directory') return

    const names = yield current.absolutePath
    for (const name of names!) {
      const requestedChild = path.join(current.absolutePath, name)
      const child = resolveExactAuthorizedPath(input.context, requestedChild, 'write')
      yield* visit(child, relativePath ? path.join(relativePath, name) : name)
    }
    const finalIdentity = assertSupportedObject(
      fs.lstatSync(current.absolutePath, { bigint: true }),
      current.absolutePath,
      ['directory'],
      false,
    )
    assertIdentity(identity, finalIdentity, current.absolutePath, true)
  }

  yield* visit(input.root, '', input.expectedRootIdentity)
  return entries
}


type MutationTreeInput = Parameters<typeof captureMutationTreeSteps>[0]
const compareTreeNames = new Intl.Collator().compare

function captureAuthorizedMutationTree(input: MutationTreeInput): AuthorizedTreeEntry[] {
  const steps = captureMutationTreeSteps(input)
  let step = steps.next()
  while (!step.done) step = steps.next(step.value === undefined ? undefined : fs.readdirSync(step.value).sort(compareTreeNames))
  return step.value
}

/** Stable directory order for preflight and partial-failure reporting. Each sorted
 * run and merge slice is a scheduling unit, never a directory size limit. */
async function readMutationDirectory(directory: string): Promise<string[]> {
  const names = await fs.promises.readdir(directory)
  const slice = 1024
  if (names.length <= slice) return names.sort(compareTreeNames)
  let sorted = new Array<string>(names.length)
  for (let start = 0; start < names.length; start += slice) {
    const run = names.slice(start, start + slice).sort(compareTreeNames)
    for (let i = 0; i < run.length; i++) sorted[start + i] = run[i]!
    await yieldToMain()
  }
  let merged = names
  for (let width = slice; width < names.length; width *= 2) {
    for (let start = 0; start < names.length; start += 2 * width) {
      const middle = Math.min(start + width, names.length), end = Math.min(middle + width, names.length)
      let left = start, right = middle
      for (let pos = start; pos < end; pos++) {
        merged[pos] = right === end || left < middle && compareTreeNames(sorted[left]!, sorted[right]!) <= 0
          ? sorted[left++]! : sorted[right++]!
        if ((pos + 1) % slice === 0) await yieldToMain()
      }
    }
    const previous = sorted
    sorted = merged
    merged = previous
  }
  return sorted
}

async function captureAuthorizedMutationTreeAsync(input: MutationTreeInput): Promise<AuthorizedTreeEntry[]> {
  const steps = captureMutationTreeSteps(input)
  let step = steps.next()
  let visited = 0
  while (!step.done) {
    if (step.value === undefined) {
      if (++visited % 16 === 0) await yieldToMain()
      step = steps.next()
    } else step = steps.next(await readMutationDirectory(step.value))
  }
  return step.value
}

function unlinkHostAuthorizedFile(input: {
  context: ToolExecutionContext
  target: ResolvedToolExecutionPath
  expectedIdentity: HostAuthorizedPathIdentity
}): void {
  const current = revalidateResolvedToolExecutionMutationPath(input.context, input.target, 'write')
  const parentPath = path.dirname(current.absolutePath)
  const parentIdentity = captureDirectoryIdentity(parentPath)
  const noFollow = fs.constants.O_NOFOLLOW ?? 0
  const descriptor = fs.openSync(current.absolutePath, fs.constants.O_RDONLY | noFollow)
  try {
    const descriptorIdentity = assertSupportedObject(
      fs.fstatSync(descriptor, { bigint: true }),
      current.absolutePath,
      ['file'],
      requireSingleLink(input.context),
    )
    assertIdentity(input.expectedIdentity, descriptorIdentity, current.absolutePath, true)
    const pathIdentity = assertSupportedObject(
      fs.lstatSync(current.absolutePath, { bigint: true }),
      current.absolutePath,
      ['file'],
      requireSingleLink(input.context),
    )
    assertIdentity(descriptorIdentity, pathIdentity, current.absolutePath, true)
    assertDirectoryIdentity(parentPath, parentIdentity)
    revalidateResolvedToolExecutionMutationPath(input.context, current, 'write')
    fs.unlinkSync(current.absolutePath)
    assertDirectoryIdentity(parentPath, parentIdentity)
  } finally {
    fs.closeSync(descriptor)
  }
}

/**
 * Remove a file or directory tree without following links. The complete tree is
 * preflighted before the first unlink, then every entry is identity-checked
 * again immediately before its bottom-up removal.
 */
export function removeHostAuthorizedPath(input: {
  context: ToolExecutionContext
  target: ResolvedToolExecutionPath
  expectedIdentity: HostAuthorizedPathIdentity
  emptyDirectoryOnly?: boolean
}): void {
  if (input.emptyDirectoryOnly && input.expectedIdentity.kind !== 'directory') throw new Error('expected_directory')
  const entries = input.emptyDirectoryOnly
    ? [{ resolved: input.target, identity: input.expectedIdentity }]
    : captureAuthorizedMutationTree({ context: input.context, root: input.target, expectedRootIdentity: input.expectedIdentity })

  for (let i = entries.length - 1; i >= 0; i--) removeCheckedTreeEntry(input.context, entries[i]!)
}

function removeCheckedTreeEntry(context: ToolExecutionContext, entry: Pick<AuthorizedTreeEntry, 'resolved' | 'identity'>): void {
  if (entry.identity.kind === 'file') {
    unlinkHostAuthorizedFile({
      context,
      target: entry.resolved,
      expectedIdentity: entry.identity,
    })
    return
  }

  const current = revalidateResolvedToolExecutionMutationPath(context, entry.resolved, 'write')
  const identity = assertSupportedObject(
    fs.lstatSync(current.absolutePath, { bigint: true }),
    current.absolutePath,
    ['directory'],
    false,
  )
  // Removing children necessarily changes a directory's mtime/size. Its
  // object identity must stay fixed, while newly inserted children still
  // make rmdirSync fail closed.
  assertIdentity(entry.identity, identity, current.absolutePath)
  const parentPath = path.dirname(current.absolutePath)
  const parentIdentity = captureDirectoryIdentity(parentPath)
  revalidateResolvedToolExecutionMutationPath(context, current, 'write')
  assertDirectoryIdentity(parentPath, parentIdentity)
  fs.rmdirSync(current.absolutePath)
  assertDirectoryIdentity(parentPath, parentIdentity)
}

/** Complete preflight still precedes all mutation. Yield only between fully
 * checked entries, outside the last-mile identity check and unlink/rmdir. */
export async function removeHostAuthorizedPathAsync(input: Parameters<typeof removeHostAuthorizedPath>[0]): Promise<void> {
  if (input.expectedIdentity.kind === 'file' || input.emptyDirectoryOnly) return removeHostAuthorizedPath(input)
  const entries = await captureAuthorizedMutationTreeAsync({ context: input.context, root: input.target, expectedRootIdentity: input.expectedIdentity })
  for (let i = entries.length - 1; i >= 0; i--) {
    if ((entries.length - i) % 16 === 0) await yieldToMain()
    removeCheckedTreeEntry(input.context, entries[i]!)
  }
}

function captureHostReadableTree(input: {
  context: ToolExecutionContext
  root: ResolvedToolExecutionPath
  expectedRootIdentity: HostAuthorizedPathIdentity
}): AuthorizedTreeEntry[] {
  const entries: AuthorizedTreeEntry[] = []
  const visit = (
    resolved: ResolvedToolExecutionPath,
    relativePath: string,
    expectedIdentity?: HostAuthorizedPathIdentity,
  ): void => {
    const current = resolveExactAuthorizedPath(input.context, resolved.absolutePath, 'read')
    const identity = assertSupportedObject(
      fs.lstatSync(current.absolutePath, { bigint: true }),
      current.absolutePath,
      ['file', 'directory'],
      false,
    )
    if (expectedIdentity) {
      assertIdentity(expectedIdentity, identity, current.absolutePath, true)
    }
    entries.push({ relativePath, resolved: current, identity })
    if (identity.kind !== 'directory') return

    for (const name of fs.readdirSync(current.absolutePath).sort((left, right) => left.localeCompare(right))) {
      const requestedChild = path.join(current.absolutePath, name)
      const child = resolveExactAuthorizedPath(input.context, requestedChild, 'read')
      visit(child, relativePath ? path.join(relativePath, name) : name)
    }
    const finalIdentity = assertSupportedObject(
      fs.lstatSync(current.absolutePath, { bigint: true }),
      current.absolutePath,
      ['directory'],
      false,
    )
    assertIdentity(identity, finalIdentity, current.absolutePath, true)
  }

  visit(input.root, '', input.expectedRootIdentity)
  return entries
}

/** Copy a link-free directory tree using checked source and target descriptors. */
export function copyHostAuthorizedTree(input: {
  context: ToolExecutionContext
  sourceContext?: ToolExecutionContext
  source: ResolvedToolExecutionPath
  target: ResolvedToolExecutionPath
  expectedSourceIdentity: HostAuthorizedPathIdentity
  resolvePreservedEntryIdentity?: (
    relativePath: string,
    sourceIdentity: HostAuthorizedPathIdentity,
  ) => HostAuthorizedPathIdentity | null
}): void {
  if (input.expectedSourceIdentity.kind !== 'directory') {
    throw new Error('Host-authorized tree copy source is not a directory')
  }
  revalidateResolvedToolExecutionMutationPath(input.context, input.target, 'write')
  if (fs.existsSync(input.target.absolutePath)) {
    throw new Error(`Host-authorized tree copy target already exists: ${input.target.absolutePath}`)
  }
  const entries = captureHostReadableTree({
    context: input.sourceContext ?? input.context,
    root: input.source,
    expectedRootIdentity: input.expectedSourceIdentity,
  })
  const deferredDirectoryModes: { target: ResolvedToolExecutionPath; finalMode: number }[] = []

  for (const entry of entries) {
    const targetAbsolutePath = entry.relativePath
      ? path.join(input.target.absolutePath, entry.relativePath)
      : input.target.absolutePath
    const target = resolveExactAuthorizedPath(input.context, targetAbsolutePath, 'write')
    const preservedIdentity = input.resolvePreservedEntryIdentity
      ? input.resolvePreservedEntryIdentity(entry.relativePath, entry.identity)
      : entry.identity
    if (entry.identity.kind === 'directory') {
      const isPrivateDir = isPrivateHostMutationDirectoryTarget(target)
      const desiredDirMode = !isPrivateDir
        && process.platform !== 'win32'
        && preservedIdentity?.mode !== undefined
        ? parseSanitizedPosixFilePermissionMode(preservedIdentity.mode, target.absolutePath)
        : null
      if (desiredDirMode !== null && (desiredDirMode & 0o700) !== 0o700) {
        // Keep owner rwx while populating child entries, then finalize bottom-up.
        createHostAuthorizedDirectory({
          context: input.context,
          target,
          preservedIdentity: { ...entry.identity, mode: String(desiredDirMode | 0o700) },
        })
        deferredDirectoryModes.push({ target, finalMode: desiredDirMode })
      } else {
        createHostAuthorizedDirectory({
          context: input.context,
          target,
          preservedIdentity,
        })
      }
      continue
    }
    copyHostAuthorizedFile({
      context: input.context,
      sourceContext: input.sourceContext,
      source: entry.resolved,
      target,
      expectedSourceIdentity: entry.identity,
      expectedTargetIdentity: null,
      preservedSourceIdentity: preservedIdentity,
    })
  }

  for (const deferred of [...deferredDirectoryModes].reverse()) {
    revalidateResolvedToolExecutionMutationPath(input.context, deferred.target, 'write')
    applyPosixDirectoryPermissionModeIfOwned(deferred.target.absolutePath, deferred.finalMode, true)
  }

  for (const entry of entries) {
    const current = resolveExactAuthorizedPath(
      input.sourceContext ?? input.context,
      entry.resolved.absolutePath,
      'read',
    )
    const identity = assertSupportedObject(
      fs.lstatSync(current.absolutePath, { bigint: true }),
      current.absolutePath,
      [entry.identity.kind],
      false,
    )
    assertIdentity(entry.identity, identity, current.absolutePath, true)
  }
}

/** Trash a file or directory only after the complete mutation tree is checked. */
export async function trashHostAuthorizedPath(input: {
  context: ToolExecutionContext
  target: ResolvedToolExecutionPath
  expectedIdentity: HostAuthorizedPathIdentity
  trash: (absolutePath: string) => Promise<void>
}): Promise<void> {
  if (input.expectedIdentity.kind === 'file') {
    await trashHostAuthorizedFile(input)
    return
  }

  const entries = await captureAuthorizedMutationTreeAsync({
    context: input.context,
    root: input.target,
    expectedRootIdentity: input.expectedIdentity,
  })
  let verified = 0
  for (const entry of entries) {
    if (++verified % 16 === 0) await yieldToMain()
    const current = revalidateResolvedToolExecutionMutationPath(input.context, entry.resolved, 'write')
    const identity = assertSupportedObject(
      fs.lstatSync(current.absolutePath, { bigint: true }),
      current.absolutePath,
      [entry.identity.kind],
      requireSingleLink(input.context),
    )
    assertIdentity(entry.identity, identity, current.absolutePath, true)
  }
  const parentPath = path.dirname(input.target.absolutePath)
  const parentIdentity = captureDirectoryIdentity(parentPath)
  revalidateResolvedToolExecutionMutationPath(input.context, input.target, 'write')
  assertDirectoryIdentity(parentPath, parentIdentity)
  assertIdentity(input.expectedIdentity, captureHostAuthorizedPathIdentity({
    context: input.context, target: input.target, allowedKinds: ['directory'],
  }), input.target.absolutePath, true)
  await input.trash(input.target.absolutePath)
  assertDirectoryIdentity(parentPath, parentIdentity)
  revalidateResolvedToolExecutionMutationPath(input.context, input.target, 'write')
  if (fs.existsSync(input.target.absolutePath)) {
    throw new Error(`Host-authorized trash target still exists after commit: ${input.target.absolutePath}`)
  }
  assertDirectoryIdentity(parentPath, parentIdentity)
}
