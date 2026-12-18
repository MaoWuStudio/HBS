// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'crypto'
import type { BigIntStats } from 'fs'
import { link, lstat, mkdir, open, realpath, rm } from 'fs/promises'
import path from 'path'

import type { RuntimeCommandExecutableIdentity } from '@shared/commands/runtimeCommandResolvedInvocation'
import { isRuntimeCommandExecutableIdentity } from './runtime-command-filesystem-identity'

const PROTECTED_RUNNER_BIN_DIRECTORY_NAME = 'windows-sandbox-bin'
const RUNNER_SOURCE_FILE_NAME = 'hbs-runtime-command-runner.exe'
const RUNNER_DESTINATION_FILE_NAME = 'hbs-runtime-command-runner.exe'
const RUNNER_TEMP_PREFIX = '.hbs-runner-'
const MAX_RUNNER_BYTES = 64 * 1024 * 1024
const SHA256_HEX = /^[a-f0-9]{64}$/
const MAX_PUBLICATION_LINK_RETRIES = 8

export interface WindowsCommandSandboxProtectedRunnerAuthority {
  readonly binRoot: string
  readonly runnerPath: string
  readonly runnerSha256: string
  readonly expectedRunnerIdentity: RuntimeCommandExecutableIdentity
}

export interface WindowsCommandSandboxProtectedRunnerInput {
  readonly stateRoot: string
  readonly sourceRunnerPath: string
  readonly expectedRunnerSha256: string
}

/**
 * Rebinds an untrusted preparer result to the one digest-addressed path derived
 * from the Host-owned state root. Callers use the returned deterministic paths,
 * never paths supplied by a test seam or alternate materializer.
 */
export function validateWindowsCommandSandboxProtectedRunnerAuthority(
  input: Readonly<WindowsCommandSandboxProtectedRunnerInput>,
  authority: unknown,
): Readonly<WindowsCommandSandboxProtectedRunnerAuthority> {
  const layout = protectedRunnerLayout(input)
  if (
    !isRecord(authority)
    || !hasOnlyKeys(authority, [
      'binRoot',
      'runnerPath',
      'runnerSha256',
      'expectedRunnerIdentity',
    ])
    || typeof authority.binRoot !== 'string'
    || !sameWindowsPath(authority.binRoot, layout.binRoot)
    || typeof authority.runnerPath !== 'string'
    || !sameWindowsPath(authority.runnerPath, layout.runnerPath)
    || authority.runnerSha256 !== input.expectedRunnerSha256
    || !isRuntimeCommandExecutableIdentity(authority.expectedRunnerIdentity)
    || authority.expectedRunnerIdentity.linkCount !== 1
    || authority.expectedRunnerIdentity.sha256 !== input.expectedRunnerSha256
    || authority.expectedRunnerIdentity.byteLength < 2
    || authority.expectedRunnerIdentity.byteLength > MAX_RUNNER_BYTES
  ) throw new Error('windows_command_sandbox_protected_runner_authority_invalid')

  return Object.freeze({
    binRoot: layout.binRoot,
    runnerPath: layout.runnerPath,
    runnerSha256: input.expectedRunnerSha256,
    expectedRunnerIdentity: Object.freeze({ ...authority.expectedRunnerIdentity }),
  })
}

/**
 * Returns the HBS-owned executable directory paired with a sandbox state root.
 * It deliberately remains a sibling of `windows-sandbox`, whose subtree owns
 * marker and DPAPI state, matching Codex's separate `.sandbox-bin` boundary.
 */
export function windowsCommandSandboxProtectedBinRoot(stateRoot: string): string {
  if (!path.win32.isAbsolute(stateRoot) || stateRoot.includes('\0')) {
    throw new Error('windows_command_sandbox_protected_runner_path_invalid')
  }
  const normalizedStateRoot = path.win32.normalize(stateRoot)
  const parent = path.win32.dirname(normalizedStateRoot)
  if (sameWindowsPath(parent, normalizedStateRoot)) {
    throw new Error('windows_command_sandbox_protected_runner_path_invalid')
  }
  return path.win32.join(parent, PROTECTED_RUNNER_BIN_DIRECTORY_NAME)
}

/**
 * Materializes a digest-addressed runner under the fixed HBS sandbox bin.
 *
 * The destination is never populated with `copyFile`: a new file is created
 * inside the final directory, fully written and flushed, then atomically
 * published with a no-clobber hard-link commit. Removing the temporary name
 * leaves the destination as a single-link file with the protected directory's
 * inherited DACL, without a source-tree/build ACL crossing the boundary.
 */
export async function prepareWindowsCommandSandboxProtectedRunner(
  input: Readonly<WindowsCommandSandboxProtectedRunnerInput>,
): Promise<Readonly<WindowsCommandSandboxProtectedRunnerAuthority>> {
  const { binRoot, runnerPath, versionRoot } = protectedRunnerLayout(input)
  await mkdir(binRoot, { recursive: true })
  await verifyExactDirectory(binRoot)

  // Keep the executable basename identical to Codex/native runner lookup while
  // making the parent generation immutable and digest-addressed.
  await mkdir(versionRoot)
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error
    })
  await verifyExactDirectory(versionRoot)
  const existing = await inspectRunnerIfPresent(runnerPath, input.expectedRunnerSha256)
  if (existing) {
    return validateWindowsCommandSandboxProtectedRunnerAuthority(
      input,
      { binRoot, runnerPath, ...existing },
    )
  }

  const tempPath = path.win32.join(
    versionRoot,
    `${RUNNER_TEMP_PREFIX}${process.pid}-${randomUUID()}.tmp`,
  )
  try {
    await copyVerifiedRunner({
      sourcePath: path.win32.normalize(input.sourceRunnerPath),
      tempPath,
      expectedSha256: input.expectedRunnerSha256,
    })
    try {
      // `rename` replaces an existing file on Windows. A hard-link publication
      // is the NTFS no-clobber primitive we need: exactly one concurrent writer
      // wins, and the loser can validate and reuse that immutable digest path.
      await link(tempPath, runnerPath)
    } catch (error) {
      if (!isAlreadyExists(error)) throw error
      // Another HBS Main process may have committed the same digest-addressed
      // runner. Reuse it only after a complete independent validation.
      const raced = await inspectRunnerIfPresent(runnerPath, input.expectedRunnerSha256)
      if (!raced) throw error
      return validateWindowsCommandSandboxProtectedRunnerAuthority(
        input,
        { binRoot, runnerPath, ...raced },
      )
    }
    await rm(tempPath)
    const committed = await inspectRunnerIfPresent(runnerPath, input.expectedRunnerSha256)
    if (!committed) {
      throw new Error('windows_command_sandbox_protected_runner_commit_invalid')
    }
    return validateWindowsCommandSandboxProtectedRunnerAuthority(
      input,
      { binRoot, runnerPath, ...committed },
    )
  } finally {
    await rm(tempPath, { force: true }).catch(() => undefined)
  }
}

async function inspectRunnerIfPresent(
  candidate: string,
  expectedSha256: string,
): Promise<Readonly<{
  runnerSha256: string
  expectedRunnerIdentity: RuntimeCommandExecutableIdentity
}> | undefined> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const inspected = await readVerifiedFile(candidate)
      if (inspected.sha256 !== expectedSha256) {
        throw new Error('windows_command_sandbox_protected_runner_digest_mismatch')
      }
      return Object.freeze({
        runnerSha256: inspected.sha256,
        expectedRunnerIdentity: inspected.identity,
      })
    } catch (error) {
      if (isNotFound(error)) return undefined
      if (
        !(error instanceof RunnerPublicationPendingError)
        && !(error instanceof RunnerSnapshotChangedError)
      ) throw error
      if (attempt >= MAX_PUBLICATION_LINK_RETRIES) {
        throw new Error(error instanceof RunnerSnapshotChangedError
          ? 'windows_command_sandbox_protected_runner_changed'
          : 'windows_command_sandbox_protected_runner_file_invalid')
      }
      // A no-clobber publisher can remove its temporary hard link while a
      // concurrent verifier is hashing the destination. Never accept that
      // unstable observation; reopen and re-hash it within the same bounded
      // publication window.
      await waitForPublicationRetry(attempt)
    }
  }
}

async function copyVerifiedRunner(input: Readonly<{
  sourcePath: string
  tempPath: string
  expectedSha256: string
}>): Promise<void> {
  await verifyCanonicalPath(input.sourcePath)
  const source = await open(input.sourcePath, 'r')
  let destination: Awaited<ReturnType<typeof open>> | undefined
  try {
    const initial = await source.stat({ bigint: true })
    validateRunnerStats(initial)
    destination = await open(input.tempPath, 'wx', 0o600)
    const digest = createHash('sha256')
    const chunk = Buffer.allocUnsafe(1024 * 1024)
    let offset = 0
    while (offset < Number(initial.size)) {
      const { bytesRead } = await source.read(
        chunk,
        0,
        Math.min(chunk.length, Number(initial.size) - offset),
        offset,
      )
      if (bytesRead <= 0) {
        throw new Error('windows_command_sandbox_protected_runner_source_changed')
      }
      digest.update(chunk.subarray(0, bytesRead))
      let written = 0
      while (written < bytesRead) {
        const result = await destination.write(
          chunk,
          written,
          bytesRead - written,
          offset + written,
        )
        if (result.bytesWritten <= 0) {
          throw new Error('windows_command_sandbox_protected_runner_copy_failed')
        }
        written += result.bytesWritten
      }
      offset += bytesRead
    }
    await destination.sync()
    const [finalSource, sourcePathStats, destinationStats] = await Promise.all([
      source.stat({ bigint: true }),
      lstat(input.sourcePath, { bigint: true }),
      destination.stat({ bigint: true }),
    ])
    if (
      !sameStableFileSnapshot(initial, finalSource)
      || !sameStableFileSnapshot(initial, sourcePathStats)
      || destinationStats.size !== initial.size
      || destinationStats.nlink !== 1n
      || digest.digest('hex') !== input.expectedSha256
    ) throw new Error('windows_command_sandbox_protected_runner_source_changed')
  } finally {
    await destination?.close().catch(() => undefined)
    await source.close().catch(() => undefined)
  }
}

const SETTLED_RUNNER_TIMESTAMP_GUARD_NS = 100_000_000n
const MAX_VERIFIED_PROTECTED_RUNNER_CACHE_ENTRIES = 16

interface CachedVerifiedProtectedRunner {
  readonly stats: BigIntStats
  readonly result: Readonly<{
    sha256: string
    identity: RuntimeCommandExecutableIdentity
  }>
}

const verifiedProtectedRunnerCache = new Map<string, CachedVerifiedProtectedRunner>()

function isSettledProtectedRunnerTimestamp(stats: BigIntStats): boolean {
  const nowNs = BigInt(Date.now()) * 1_000_000n
  const newestChangeNs = stats.mtimeNs > stats.ctimeNs ? stats.mtimeNs : stats.ctimeNs
  const latestNs = stats.birthtimeNs > newestChangeNs ? stats.birthtimeNs : newestChangeNs
  return latestNs > 0n && nowNs >= latestNs + SETTLED_RUNNER_TIMESTAMP_GUARD_NS
}

async function readVerifiedFile(candidate: string): Promise<Readonly<{
  sha256: string
  identity: RuntimeCommandExecutableIdentity
}>> {
  await verifyCanonicalPath(candidate)
  const cacheKey = path.win32.normalize(candidate).replace(/^\\\\\?\\/, '').toLowerCase()
  const pathStats = await lstat(candidate, { bigint: true })
  validateRunnerStats(pathStats, true)
  if (isSettledProtectedRunnerTimestamp(pathStats)) {
    const cached = verifiedProtectedRunnerCache.get(cacheKey)
    if (cached && sameStableFileSnapshot(cached.stats, pathStats)) {
      return cached.result
    }
  }
  const handle = await open(candidate, 'r')
  try {
    const initial = await handle.stat({ bigint: true })
    validateRunnerStats(initial, true)
    const digest = createHash('sha256')
    const chunk = Buffer.allocUnsafe(1024 * 1024)
    let offset = 0
    while (offset < Number(initial.size)) {
      const { bytesRead } = await handle.read(
        chunk,
        0,
        Math.min(chunk.length, Number(initial.size) - offset),
        offset,
      )
      if (bytesRead <= 0) {
        throw new Error('windows_command_sandbox_protected_runner_read_failed')
      }
      digest.update(chunk.subarray(0, bytesRead))
      offset += bytesRead
    }
    const [finalHandle, finalPath] = await Promise.all([
      handle.stat({ bigint: true }),
      lstat(candidate, { bigint: true }),
    ])
    if (
      !sameStableFileSnapshot(initial, finalHandle)
      || !sameStableFileSnapshot(initial, finalPath)
    ) {
      throw new RunnerSnapshotChangedError()
    }
    const sha256 = digest.digest('hex')
    const result = Object.freeze({
      sha256,
      identity: Object.freeze({
        volumeSerialNumber: toBoundedHex(initial.dev, 16),
        fileId: toBoundedHex(initial.ino, 32),
        linkCount: Number(initial.nlink),
        sha256,
        byteLength: Number(initial.size),
      }),
    })
    if (isSettledProtectedRunnerTimestamp(finalPath)) {
      if (!verifiedProtectedRunnerCache.has(cacheKey)
        && verifiedProtectedRunnerCache.size >= MAX_VERIFIED_PROTECTED_RUNNER_CACHE_ENTRIES) {
        const oldestKey = verifiedProtectedRunnerCache.keys().next().value
        if (oldestKey !== undefined) verifiedProtectedRunnerCache.delete(oldestKey)
      }
      verifiedProtectedRunnerCache.set(cacheKey, { stats: finalPath, result })
    }
    return result
  } finally {
    await handle.close().catch(() => undefined)
  }
}

async function verifyExactDirectory(candidate: string): Promise<void> {
  await verifyCanonicalPath(candidate)
  const stats = await lstat(candidate, { bigint: true })
  if (!stats.isDirectory() || stats.isSymbolicLink() || stats.nlink <= 0n) {
    throw new Error('windows_command_sandbox_protected_runner_bin_invalid')
  }
}

async function verifyCanonicalPath(candidate: string): Promise<void> {
  const canonical = await realpath(candidate)
  if (!sameWindowsPath(canonical, candidate)) {
    throw new Error('windows_command_sandbox_protected_runner_reparse_forbidden')
  }
}

function validateRunnerStats(stats: BigIntStats, allowPendingPublicationLink = false): void {
  if (
    !stats.isFile()
    || stats.isSymbolicLink()
    || stats.dev <= 0n
    || stats.ino <= 0n
    || stats.size < 2n
    || stats.size > BigInt(MAX_RUNNER_BYTES)
  ) throw new Error('windows_command_sandbox_protected_runner_file_invalid')
  if (stats.nlink === 1n) return
  if (allowPendingPublicationLink && stats.nlink === 2n) {
    throw new RunnerPublicationPendingError()
  }
  throw new Error('windows_command_sandbox_protected_runner_file_invalid')
}

function sameStableFileSnapshot(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.mode === right.mode
    && left.nlink === right.nlink
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs
    && left.birthtimeNs === right.birthtimeNs
}

function toBoundedHex(value: bigint, width: number): string {
  if (value <= 0n) throw new Error('windows_command_sandbox_protected_runner_identity_invalid')
  const hex = value.toString(16)
  if (hex.length > width) {
    throw new Error('windows_command_sandbox_protected_runner_identity_invalid')
  }
  return hex.padStart(width, '0')
}

function sameWindowsPath(left: string, right: string): boolean {
  const normalize = (value: string) => path.win32.normalize(value)
    .replace(/^\\\\\?\\/, '')
    .toLowerCase()
  return normalize(left) === normalize(path.win32.resolve(right))
}

function isNotFound(error: unknown): boolean {
  return Boolean(error) && typeof error === 'object'
    && (error as NodeJS.ErrnoException).code === 'ENOENT'
}

function isAlreadyExists(error: unknown): boolean {
  return Boolean(error) && typeof error === 'object'
    && (error as NodeJS.ErrnoException).code === 'EEXIST'
}

function protectedRunnerLayout(
  input: Readonly<WindowsCommandSandboxProtectedRunnerInput>,
): Readonly<{
  binRoot: string
  versionRoot: string
  runnerPath: string
}> {
  if (
    !path.win32.isAbsolute(input.sourceRunnerPath)
    || input.sourceRunnerPath.includes('\0')
    || path.win32.basename(input.sourceRunnerPath).toLowerCase() !== RUNNER_SOURCE_FILE_NAME
    || !SHA256_HEX.test(input.expectedRunnerSha256)
  ) throw new Error('windows_command_sandbox_protected_runner_authority_invalid')
  const binRoot = windowsCommandSandboxProtectedBinRoot(input.stateRoot)
  const versionRoot = path.win32.join(binRoot, input.expectedRunnerSha256)
  const runnerPath = path.win32.join(versionRoot, RUNNER_DESTINATION_FILE_NAME)
  if (sameWindowsPath(input.sourceRunnerPath, runnerPath)) {
    throw new Error('windows_command_sandbox_protected_runner_authority_invalid')
  }
  return Object.freeze({ binRoot, versionRoot, runnerPath })
}

function hasOnlyKeys(value: Readonly<Record<string, unknown>>, expected: readonly string[]): boolean {
  const keys = Object.keys(value)
  return keys.length === expected.length && keys.every((key) => expected.includes(key))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function waitForPublicationRetry(attempt: number): Promise<void> {
  const timeoutMs = Math.min(2 ** attempt, 32)
  return new Promise((resolve) => setTimeout(resolve, timeoutMs))
}

class RunnerPublicationPendingError extends Error {
  constructor() {
    super('windows_command_sandbox_protected_runner_publication_pending')
  }
}

class RunnerSnapshotChangedError extends Error {
  constructor() {
    super('windows_command_sandbox_protected_runner_changed')
  }
}
