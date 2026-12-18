// SPDX-License-Identifier: MPL-2.0
import fs from 'fs'
import path from 'path'

import type {
  ResolvedToolExecutionPath,
  ToolExecutionContext,
} from '@shared/tools/toolExecutionContext'
import { resolvePathWithinToolExecutionContext } from '../execution-context/tool-execution-context'
import { normalizeFilesystemPathForComparison } from './filesystem-path-normalization'

export type CheckedHostReadableFileIdentity = {
  deviceId: string
  fileId: string
  birthtimeNs: string
  modifiedAtNs: string
  byteLength: string
  linkCount: string
  mode?: string
}

export type CheckedHostReadableFile = {
  descriptor: number
  stats: fs.Stats
  resolvedPath: ResolvedToolExecutionPath
}

function normalizeForCompare(value: string): string {
  return normalizeFilesystemPathForComparison(value)
}

function samePath(left: string, right: string): boolean {
  return normalizeForCompare(left) === normalizeForCompare(right)
}

function identityFromStats(stats: fs.BigIntStats, absolutePath: string): CheckedHostReadableFileIdentity {
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`Host-readable target is not a regular file: ${absolutePath}`)
  }
  return {
    deviceId: stats.dev.toString(),
    fileId: stats.ino.toString(),
    birthtimeNs: stats.birthtimeNs.toString(),
    modifiedAtNs: stats.mtimeNs.toString(),
    byteLength: stats.size.toString(),
    linkCount: stats.nlink.toString(),
    mode: stats.mode.toString(),
  }
}

function sameStableIdentity(
  left: CheckedHostReadableFileIdentity,
  right: CheckedHostReadableFileIdentity,
): boolean {
  return left.deviceId === right.deviceId
    && left.fileId === right.fileId
    && left.birthtimeNs === right.birthtimeNs
    && left.modifiedAtNs === right.modifiedAtNs
    && left.byteLength === right.byteLength
    && left.linkCount === right.linkCount
    && (left.mode === undefined ? true : left.mode === right.mode)
}

function assertStableIdentity(
  expected: CheckedHostReadableFileIdentity,
  actual: CheckedHostReadableFileIdentity,
  absolutePath: string,
): void {
  if (!sameStableIdentity(expected, actual)) {
    throw new Error(`Host-readable file changed while it was being read: ${absolutePath}`)
  }
}

function assertExpectedIdentity(
  expected: CheckedHostReadableFileIdentity | undefined,
  actual: CheckedHostReadableFileIdentity,
  absolutePath: string,
): void {
  if (expected && !sameStableIdentity(expected, actual)) {
    throw new Error(`Host-readable file no longer matches the expected mutation identity: ${absolutePath}`)
  }
}

function assertSameCanonicalReadPath(
  expected: ResolvedToolExecutionPath,
  actual: ResolvedToolExecutionPath,
): void {
  if (
    !samePath(expected.absolutePath, actual.absolutePath)
    || expected.insideWorkspace !== actual.insideWorkspace
    || !samePath(expected.scopeRoot, actual.scopeRoot)
    || expected.scopeRelativePath !== actual.scopeRelativePath
  ) {
    throw new Error(`Host-readable path changed after canonicalization: ${expected.absolutePath}`)
  }
}

/**
 * Pin a regular file to a descriptor before consuming any bytes. The canonical
 * Path resolution, descriptor identity, pathname identity, and the optional
 * caller validator are all rechecked before and after the read callback.
 *
 * This prevents a workspace child from being rebound to an external junction
 * between the initial permission decision and the actual read.
 */
export function withCheckedHostReadableFile<T>(input: {
  context: ToolExecutionContext
  target: ResolvedToolExecutionPath
  expectedIdentity?: CheckedHostReadableFileIdentity
  validateResolvedPath?: (resolvedPath: ResolvedToolExecutionPath) => void
  read: (file: CheckedHostReadableFile) => T
}): T {
  const initial = resolvePathWithinToolExecutionContext(
    input.context,
    input.target.absolutePath,
    'read',
  )
  assertSameCanonicalReadPath(input.target, initial)
  const expectedIdentity = identityFromStats(
    fs.lstatSync(initial.absolutePath, { bigint: true }),
    initial.absolutePath,
  )

  // O_NOFOLLOW is zero on Windows. The descriptor/path identity conjunction
  // below is therefore mandatory on every platform.
  const noFollow = fs.constants.O_NOFOLLOW ?? 0
  const descriptor = fs.openSync(initial.absolutePath, fs.constants.O_RDONLY | noFollow)
  try {
    const descriptorIdentity = identityFromStats(
      fs.fstatSync(descriptor, { bigint: true }),
      initial.absolutePath,
    )
    assertStableIdentity(expectedIdentity, descriptorIdentity, initial.absolutePath)
    assertExpectedIdentity(input.expectedIdentity, descriptorIdentity, initial.absolutePath)

    const current = resolvePathWithinToolExecutionContext(
      input.context,
      initial.absolutePath,
      'read',
    )
    assertSameCanonicalReadPath(initial, current)
    const pathIdentity = identityFromStats(
      fs.lstatSync(current.absolutePath, { bigint: true }),
      current.absolutePath,
    )
    assertStableIdentity(descriptorIdentity, pathIdentity, current.absolutePath)
    input.validateResolvedPath?.(current)

    const value = input.read({
      descriptor,
      stats: fs.fstatSync(descriptor),
      resolvedPath: current,
    })

    const committedDescriptorIdentity = identityFromStats(
      fs.fstatSync(descriptor, { bigint: true }),
      current.absolutePath,
    )
    assertStableIdentity(descriptorIdentity, committedDescriptorIdentity, current.absolutePath)
    const committed = resolvePathWithinToolExecutionContext(
      input.context,
      current.absolutePath,
      'read',
    )
    assertSameCanonicalReadPath(current, committed)
    assertStableIdentity(
      descriptorIdentity,
      identityFromStats(fs.lstatSync(committed.absolutePath, { bigint: true }), committed.absolutePath),
      committed.absolutePath,
    )
    input.validateResolvedPath?.(committed)
    return value
  } finally {
    fs.closeSync(descriptor)
  }
}

/**
 * Async counterpart of withCheckedHostReadableFile. The descriptor remains
 * open until the awaited consumer completes and the final path/identity/privacy
 * checks have run.
 */
export async function withCheckedHostReadableFileAsync<T>(input: {
  context: ToolExecutionContext
  target: ResolvedToolExecutionPath
  expectedIdentity?: CheckedHostReadableFileIdentity
  validateResolvedPath?: (resolvedPath: ResolvedToolExecutionPath) => void
  read: (file: CheckedHostReadableFile) => Promise<T>
}): Promise<T> {
  const initial = resolvePathWithinToolExecutionContext(
    input.context,
    input.target.absolutePath,
    'read',
  )
  assertSameCanonicalReadPath(input.target, initial)
  const expectedPathIdentity = identityFromStats(
    fs.lstatSync(initial.absolutePath, { bigint: true }),
    initial.absolutePath,
  )

  const noFollow = fs.constants.O_NOFOLLOW ?? 0
  const descriptor = fs.openSync(initial.absolutePath, fs.constants.O_RDONLY | noFollow)
  try {
    const descriptorIdentity = identityFromStats(
      fs.fstatSync(descriptor, { bigint: true }),
      initial.absolutePath,
    )
    assertStableIdentity(expectedPathIdentity, descriptorIdentity, initial.absolutePath)
    assertExpectedIdentity(input.expectedIdentity, descriptorIdentity, initial.absolutePath)

    const current = resolvePathWithinToolExecutionContext(
      input.context,
      initial.absolutePath,
      'read',
    )
    assertSameCanonicalReadPath(initial, current)
    const pathIdentity = identityFromStats(
      fs.lstatSync(current.absolutePath, { bigint: true }),
      current.absolutePath,
    )
    assertStableIdentity(descriptorIdentity, pathIdentity, current.absolutePath)
    input.validateResolvedPath?.(current)

    const value = await input.read({
      descriptor,
      stats: fs.fstatSync(descriptor),
      resolvedPath: current,
    })

    const committedDescriptorIdentity = identityFromStats(
      fs.fstatSync(descriptor, { bigint: true }),
      current.absolutePath,
    )
    assertStableIdentity(descriptorIdentity, committedDescriptorIdentity, current.absolutePath)
    const committed = resolvePathWithinToolExecutionContext(
      input.context,
      current.absolutePath,
      'read',
    )
    assertSameCanonicalReadPath(current, committed)
    assertStableIdentity(
      descriptorIdentity,
      identityFromStats(fs.lstatSync(committed.absolutePath, { bigint: true }), committed.absolutePath),
      committed.absolutePath,
    )
    input.validateResolvedPath?.(committed)
    return value
  } finally {
    fs.closeSync(descriptor)
  }
}

export function readCheckedHostFileBuffer(input: {
  context: ToolExecutionContext
  target: ResolvedToolExecutionPath
  validateResolvedPath?: (resolvedPath: ResolvedToolExecutionPath) => void
}): { buffer: Buffer; stats: fs.Stats; resolvedPath: ResolvedToolExecutionPath } {
  return withCheckedHostReadableFile({
    ...input,
    read: ({ descriptor, stats, resolvedPath }) => ({
      buffer: fs.readFileSync(descriptor),
      stats,
      resolvedPath,
    }),
  })
}
