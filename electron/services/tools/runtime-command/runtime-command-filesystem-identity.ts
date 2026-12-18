// SPDX-License-Identifier: MPL-2.0
import fs from 'fs'
import path from 'path'
import { createHash } from 'crypto'

import type {
  RuntimeCommandExecutableIdentity,
  RuntimeCommandFilesystemIdentity,
} from '@shared/commands/runtimeCommandResolvedInvocation'
const MAX_EXECUTABLE_IDENTITY_CACHE_ENTRIES = 128
const SETTLED_FILE_SNAPSHOT_AGE_NS = 250_000_000n

type CachedExecutableIdentity = Readonly<{
  snapshotKey: string
  identity: RuntimeCommandExecutableIdentity
}>

// This cache is only an Electron-Main responsiveness optimization. Its key
// contains the complete native metadata snapshot and every production spawn
// still performs the authoritative handle-bound digest/identity check in the
// runtime broker immediately before process resume. Never use this cache as a
// replacement for that native use-time authority.
const executableIdentityCache = new Map<string, CachedExecutableIdentity>()

function isSettledFileSnapshot(stats: fs.BigIntStats): boolean {
  if (stats.nlink !== 1n) return false
  const nowNs = BigInt(Math.floor((performance.timeOrigin + performance.now()) * 1_000_000))
  return nowNs >= stats.mtimeNs + SETTLED_FILE_SNAPSHOT_AGE_NS
    && nowNs >= stats.ctimeNs + SETTLED_FILE_SNAPSHOT_AGE_NS
}

function rememberExecutableIdentityCache(
  cacheKey: string,
  snapshotKey: string,
  identity: RuntimeCommandExecutableIdentity,
): void {
  executableIdentityCache.delete(cacheKey)
  executableIdentityCache.set(cacheKey, { snapshotKey, identity })
  while (executableIdentityCache.size > MAX_EXECUTABLE_IDENTITY_CACHE_ENTRIES) {
    const oldest = executableIdentityCache.keys().next().value
    if (typeof oldest !== 'string') break
    executableIdentityCache.delete(oldest)
  }
}

export type RuntimeCommandFilesystemObjectKind = 'file' | 'directory'

/** Captures the reparse-point object itself while leaving target authority separate. */
export function captureRuntimeCommandFilesystemReparsePointIdentity(input: {
  absolutePath: string
  platform?: NodeJS.Platform
}): RuntimeCommandFilesystemIdentity | undefined {
  const platform = input.platform ?? process.platform
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  if (!pathApi.isAbsolute(input.absolutePath) || input.absolutePath.includes('\0')) return undefined
  try {
    const normalized = pathApi.normalize(input.absolutePath)
    const stats = fs.lstatSync(normalized, { bigint: true })
    if (!stats.isSymbolicLink()
      || stats.dev <= 0n
      || stats.ino <= 0n
      || stats.nlink <= 0n
      || stats.nlink > 0xffff_ffffn) return undefined
    const identity = identityFromStats(stats)
    return identity ? Object.freeze(identity) : undefined
  } catch {
    return undefined
  }
}

/** Captures a regular file/directory object identity without hashing file content. */
export function captureRuntimeCommandFilesystemObjectIdentity(input: {
  absolutePath: string
  kind: RuntimeCommandFilesystemObjectKind
  platform?: NodeJS.Platform
}): RuntimeCommandFilesystemIdentity | undefined {
  const platform = input.platform ?? process.platform
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  if (!pathApi.isAbsolute(input.absolutePath) || input.absolutePath.includes('\0')) return undefined
  try {
    const normalized = pathApi.normalize(input.absolutePath)
    const canonical = fs.realpathSync.native(normalized)
    if (normalizePathIdentity(canonical, platform) !== normalizePathIdentity(normalized, platform)) {
      return undefined
    }
    const stats = fs.lstatSync(normalized, { bigint: true })
    if (stats.isSymbolicLink()
      || (input.kind === 'file' ? !stats.isFile() : !stats.isDirectory())
      || stats.dev <= 0n
      || stats.ino <= 0n
      || stats.nlink <= 0n
      || stats.nlink > 0xffff_ffffn) return undefined
    const identity = identityFromStats(stats)
    return identity ? Object.freeze(identity) : undefined
  } catch {
    return undefined
  }
}

export interface RuntimeCommandCapturedExecutionAuthority {
  expectedExecutableIdentity: RuntimeCommandExecutableIdentity
  targetExecutablePath: string
  expectedTargetExecutableIdentity: RuntimeCommandExecutableIdentity
  pathDirectoryAuthorities: readonly {
    path: string
    expectedIdentity: RuntimeCommandFilesystemIdentity
  }[]
}

export function captureRuntimeCommandExecutionAuthority(input: {
  executablePath: string
  targetExecutablePath?: string
  controlledPath: string
  platform?: NodeJS.Platform
}): RuntimeCommandCapturedExecutionAuthority | undefined {
  const platform = input.platform ?? process.platform
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const targetExecutablePath = input.targetExecutablePath ?? input.executablePath
  if (
    !input.controlledPath
    || input.controlledPath.length > 32_767
    || input.controlledPath.includes('\0')
  ) return undefined
  const directories = input.controlledPath.split(pathApi.delimiter)
  if (
    directories.length === 0
    || directories.some((entry) => !entry)
  ) {
    return undefined
  }
  const expectedExecutableIdentity = captureRuntimeCommandFilesystemIdentity({
    absolutePath: input.executablePath,
    kind: 'file',
    platform,
  })
  // Shell and direct-argv plans commonly have the same process image and
  // declared target. Reuse that snapshot so Main never synchronously hashes
  // the same executable twice while constructing one authority.
  const expectedTargetExecutableIdentity = normalizePathIdentity(targetExecutablePath, platform)
    === normalizePathIdentity(input.executablePath, platform)
    ? expectedExecutableIdentity
    : captureRuntimeCommandFilesystemIdentity({
        absolutePath: targetExecutablePath,
        kind: 'file',
        platform,
      })
  if (
    !isRuntimeCommandExecutableIdentity(expectedExecutableIdentity)
    || !isRuntimeCommandExecutableIdentity(expectedTargetExecutableIdentity)
  ) return undefined
  const seen = new Set<string>()
  const pathDirectoryAuthorities: Array<{
    path: string
    expectedIdentity: RuntimeCommandFilesystemIdentity
  }> = []
  for (const directory of directories) {
    const normalized = pathApi.normalize(directory)
    const key = normalizePathIdentity(normalized, platform)
    if (seen.has(key)) continue
    seen.add(key)
    const expectedIdentity = captureRuntimeCommandFilesystemIdentity({
      absolutePath: normalized,
      kind: 'directory',
      platform,
    })
    if (!expectedIdentity) return undefined
    pathDirectoryAuthorities.push({ path: normalized, expectedIdentity })
  }
  return Object.freeze({
    expectedExecutableIdentity,
    targetExecutablePath,
    expectedTargetExecutableIdentity,
    pathDirectoryAuthorities: Object.freeze(pathDirectoryAuthorities),
  })
}

/**
 * Captures the same filesystem identity that libuv exposes to Node spawn callers.
 * The canonical-path equality check rejects symlink/junction aliases at the
 * authority boundary. Native Windows runners compare this projection through
 * BY_HANDLE_FILE_INFORMATION, while retaining full FILE_ID_INFO handles for
 * component-chain replacement detection immediately before spawn.
 */
export function captureRuntimeCommandFilesystemIdentity(input: {
  absolutePath: string
  kind: RuntimeCommandFilesystemObjectKind
  platform?: NodeJS.Platform
}): RuntimeCommandFilesystemIdentity | undefined {
  const platform = input.platform ?? process.platform
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  if (!pathApi.isAbsolute(input.absolutePath) || input.absolutePath.includes('\0')) return undefined
  try {
    const normalized = pathApi.normalize(input.absolutePath)
    const canonical = fs.realpathSync.native(normalized)
    if (normalizePathIdentity(canonical, platform) !== normalizePathIdentity(normalized, platform)) {
      return undefined
    }
    const lstat = fs.lstatSync(normalized, { bigint: true })
    if (lstat.isSymbolicLink()) return undefined
    if (input.kind === 'file' ? !lstat.isFile() : !lstat.isDirectory()) return undefined
    if (lstat.dev <= 0n || lstat.ino <= 0n || lstat.nlink <= 0n || lstat.nlink > 0xffff_ffffn) {
      return undefined
    }
    const base = identityFromStats(lstat)
    if (!base) return undefined
    if (input.kind === 'directory') return Object.freeze(base)
    if (lstat.size > BigInt(Number.MAX_SAFE_INTEGER)) return undefined
    const handle = fs.openSync(normalized, 'r')
    try {
      const opened = fs.fstatSync(handle, { bigint: true })
      if (!sameStatsIdentity(lstat, opened) || opened.size > BigInt(Number.MAX_SAFE_INTEGER)) {
        return undefined
      }
      const settled = isSettledFileSnapshot(opened)
      const cacheKey = settled ? normalizePathIdentity(normalized, platform) : ''
      const snapshotKey = settled ? stableStatsCacheKey(opened) : ''
      if (settled && sameStableFileSnapshot(lstat, opened)) {
        const cached = executableIdentityCache.get(cacheKey)
        if (cached?.snapshotKey === snapshotKey) {
          const finalPath = fs.lstatSync(normalized, { bigint: true })
          if (!sameStableFileSnapshot(opened, finalPath)) return undefined
          executableIdentityCache.delete(cacheKey)
          executableIdentityCache.set(cacheKey, cached)
          return cached.identity
        }
      }
      const hash = createHash('sha256')
      const chunk = Buffer.allocUnsafe(1024 * 1024)
      let offset = 0
      while (offset < Number(opened.size)) {
        const read = fs.readSync(handle, chunk, 0, Math.min(chunk.length, Number(opened.size) - offset), offset)
        if (read <= 0) return undefined
        hash.update(chunk.subarray(0, read))
        offset += read
      }
      const finalOpened = fs.fstatSync(handle, { bigint: true })
      const finalPath = fs.lstatSync(normalized, { bigint: true })
      if (!sameStableFileSnapshot(opened, finalOpened) || !sameStableFileSnapshot(opened, finalPath)) {
        return undefined
      }
      const identity = Object.freeze({
        ...base,
        sha256: hash.digest('hex'),
        byteLength: Number(opened.size),
      })
      if (settled) rememberExecutableIdentityCache(cacheKey, snapshotKey, identity)
      return identity
    } finally {
      fs.closeSync(handle)
    }
  } catch {
    return undefined
  }
}

/**
 * Captures an executable identity without synchronously reading its contents.
 *
 * The zero digest is deliberately a discovery-only placeholder. It exists so
 * the invocation resolver can enumerate every candidate it would need before
 * an asynchronous hashing pass. A discovery identity must never be persisted,
 * resolved, dispatched, or compared with a native receipt.
 */
export function probeRuntimeCommandFilesystemIdentityForDiscovery(input: {
  absolutePath: string
  kind: RuntimeCommandFilesystemObjectKind
  platform?: NodeJS.Platform
}): RuntimeCommandFilesystemIdentity | undefined {
  const captured = captureRuntimeCommandFilesystemMetadataSnapshot(input)
  if (!captured) return undefined
  if (input.kind === 'directory') return Object.freeze(captured.identity)
  if (captured.stats.size > BigInt(Number.MAX_SAFE_INTEGER)) return undefined
  return Object.freeze({
    ...captured.identity,
    sha256: '0'.repeat(64),
    byteLength: Number(captured.stats.size),
  })
}

/**
 * Event-loop-friendly executable identity capture for Electron Main.
 *
 * Reads are awaited in bounded chunks, so slow storage and large development
 * runtimes do not monopolize Main. The final path and metadata snapshots must
 * still match the opened handle before a digest is returned. A bounded cache
 * is keyed by the full metadata snapshot; native use-time verification remains
 * mandatory even on a cache hit.
 */
export async function captureRuntimeCommandFilesystemIdentityAsync(input: {
  absolutePath: string
  kind: RuntimeCommandFilesystemObjectKind
  platform?: NodeJS.Platform
}): Promise<RuntimeCommandFilesystemIdentity | undefined> {
  const platform = input.platform ?? process.platform
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  if (!pathApi.isAbsolute(input.absolutePath) || input.absolutePath.includes('\0')) return undefined
  let handle: fs.promises.FileHandle | undefined
  try {
    const normalized = pathApi.normalize(input.absolutePath)
    const canonical = await fs.promises.realpath(normalized)
    if (normalizePathIdentity(canonical, platform) !== normalizePathIdentity(normalized, platform)) {
      return undefined
    }
    const initial = await fs.promises.lstat(normalized, { bigint: true })
    if (initial.isSymbolicLink()) return undefined
    if (input.kind === 'file' ? !initial.isFile() : !initial.isDirectory()) return undefined
    if (initial.dev <= 0n || initial.ino <= 0n || initial.nlink <= 0n || initial.nlink > 0xffff_ffffn) {
      return undefined
    }
    const base = identityFromStats(initial)
    if (!base) return undefined
    if (input.kind === 'directory') return Object.freeze(base)
    if (initial.size > BigInt(Number.MAX_SAFE_INTEGER)) return undefined

    handle = await fs.promises.open(normalized, 'r')
    const opened = await handle.stat({ bigint: true })
    if (
      !sameStableFileSnapshot(initial, opened)
      || opened.size > BigInt(Number.MAX_SAFE_INTEGER)
    ) {
      return undefined
    }
    const settled = isSettledFileSnapshot(opened)
    const cacheKey = settled ? normalizePathIdentity(normalized, platform) : ''
    const snapshotKey = settled ? stableStatsCacheKey(opened) : ''
    if (settled) {
      const cached = executableIdentityCache.get(cacheKey)
      if (cached?.snapshotKey === snapshotKey) {
        const finalPath = await fs.promises.lstat(normalized, { bigint: true })
        if (!sameStableFileSnapshot(opened, finalPath)) return undefined
        executableIdentityCache.delete(cacheKey)
        executableIdentityCache.set(cacheKey, cached)
        return cached.identity
      }
    }
    const hash = createHash('sha256')
    const chunk = Buffer.allocUnsafe(1024 * 1024)
    let offset = 0
    while (offset < Number(opened.size)) {
      const { bytesRead } = await handle.read(
        chunk,
        0,
        Math.min(chunk.length, Number(opened.size) - offset),
        offset,
      )
      if (bytesRead <= 0) return undefined
      hash.update(chunk.subarray(0, bytesRead))
      offset += bytesRead
    }
    const finalOpened = await handle.stat({ bigint: true })
    const finalPath = await fs.promises.lstat(normalized, { bigint: true })
    if (!sameStableFileSnapshot(opened, finalOpened) || !sameStableFileSnapshot(opened, finalPath)) {
      return undefined
    }
    const identity = Object.freeze({
      ...base,
      sha256: hash.digest('hex'),
      byteLength: Number(opened.size),
    })
    if (settled) rememberExecutableIdentityCache(cacheKey, snapshotKey, identity)
    return identity
  } catch {
    return undefined
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

export function resetRuntimeCommandExecutableIdentityCacheForTests(): void {
  executableIdentityCache.clear()
}

export function sameRuntimeCommandFilesystemIdentity(
  left: RuntimeCommandFilesystemIdentity | null | undefined,
  right: RuntimeCommandFilesystemIdentity | null | undefined,
): boolean {
  const leftExecutable = isRuntimeCommandExecutableIdentity(left)
  const rightExecutable = isRuntimeCommandExecutableIdentity(right)
  return Boolean(
    left
    && right
    && left.volumeSerialNumber === right.volumeSerialNumber
    && left.fileId === right.fileId
    && left.linkCount === right.linkCount
    && (leftExecutable || rightExecutable
      ? leftExecutable
        && rightExecutable
        && left.sha256 === right.sha256
        && left.byteLength === right.byteLength
      : true),
  )
}

export function revalidateRuntimeCommandFilesystemIdentity(input: {
  absolutePath: string
  kind: RuntimeCommandFilesystemObjectKind
  expected: RuntimeCommandFilesystemIdentity
  platform?: NodeJS.Platform
}): boolean {
  if ((input.platform ?? process.platform) === 'linux' && input.kind === 'directory') {
    const observed = captureRuntimeCommandFilesystemIdentity(input)
    // A Linux directory gains a link for each child directory. That mutable
    // count is not object identity; device/inode and the no-symlink capture are.
    return Boolean(observed && !isRuntimeCommandExecutableIdentity(input.expected)
      && observed.volumeSerialNumber === input.expected.volumeSerialNumber
      && observed.fileId === input.expected.fileId)
  }
  return sameRuntimeCommandFilesystemIdentity(
    captureRuntimeCommandFilesystemIdentity(input),
    input.expected,
  )
}

/**
 * Performs a cheap Main-process namespace/metadata check without hashing the
 * executable again. Native spawn authorities still perform the content digest
 * and final handle-identity check immediately before process creation. This is
 * intentionally not sufficient as a standalone spawn authority.
 */
export function revalidateRuntimeCommandFilesystemIdentityMetadata(input: {
  absolutePath: string
  kind: RuntimeCommandFilesystemObjectKind
  expected: RuntimeCommandFilesystemIdentity
  platform?: NodeJS.Platform
}): boolean {
  const platform = input.platform ?? process.platform
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  if (!pathApi.isAbsolute(input.absolutePath) || input.absolutePath.includes('\0')) return false
  try {
    const normalized = pathApi.normalize(input.absolutePath)
    const canonical = fs.realpathSync.native(normalized)
    if (normalizePathIdentity(canonical, platform) !== normalizePathIdentity(normalized, platform)) {
      return false
    }
    const observed = fs.lstatSync(normalized, { bigint: true })
    if (observed.isSymbolicLink()) return false
    if (input.kind === 'file' ? !observed.isFile() : !observed.isDirectory()) return false
    const observedIdentity = identityFromStats(observed)
    if (!observedIdentity) return false
    const sameObject = platform === 'linux' && input.kind === 'directory'
      ? !isRuntimeCommandExecutableIdentity(input.expected)
        && observedIdentity.volumeSerialNumber === input.expected.volumeSerialNumber && observedIdentity.fileId === input.expected.fileId
      : sameBaseFilesystemIdentity(observedIdentity, input.expected)
    if (!sameObject) {
      return false
    }
    return input.kind !== 'file'
      || !isRuntimeCommandExecutableIdentity(input.expected)
      || observed.size === BigInt(input.expected.byteLength)
  } catch {
    return false
  }
}

export function isRuntimeCommandFilesystemIdentity(
  value: unknown,
): value is RuntimeCommandFilesystemIdentity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  return (keys.length === 3 || keys.length === 5)
    && typeof record.volumeSerialNumber === 'string'
    && /^[a-f0-9]{16}$/.test(record.volumeSerialNumber)
    && record.volumeSerialNumber !== '0000000000000000'
    && typeof record.fileId === 'string'
    && /^[a-f0-9]{32}$/.test(record.fileId)
    && record.fileId !== '00000000000000000000000000000000'
    && Number.isInteger(record.linkCount)
    && (record.linkCount as number) >= 1
    && (record.linkCount as number) <= 0xffff_ffff
    && (keys.length === 3 || (
      typeof record.sha256 === 'string'
      && /^[a-f0-9]{64}$/.test(record.sha256)
      && Number.isSafeInteger(record.byteLength)
      && (record.byteLength as number) >= 0
    ))
}

export function isRuntimeCommandExecutableIdentity(
  value: unknown,
): value is RuntimeCommandExecutableIdentity {
  if (!isRuntimeCommandFilesystemIdentity(value)) return false
  const record = value as RuntimeCommandFilesystemIdentity & Partial<RuntimeCommandExecutableIdentity>
  return typeof record.sha256 === 'string' && typeof record.byteLength === 'number'
}

function identityFromStats(stats: fs.BigIntStats): RuntimeCommandFilesystemIdentity | undefined {
  const volumeSerialNumber = toBoundedHex(stats.dev, 16)
  const fileId = toBoundedHex(stats.ino, 32)
  if (!volumeSerialNumber || !fileId) return undefined
  return {
    volumeSerialNumber,
    fileId,
    linkCount: Number(stats.nlink),
  }
}

function captureRuntimeCommandFilesystemMetadataSnapshot(input: {
  absolutePath: string
  kind: RuntimeCommandFilesystemObjectKind
  platform?: NodeJS.Platform
}): { identity: RuntimeCommandFilesystemIdentity; stats: fs.BigIntStats } | undefined {
  const platform = input.platform ?? process.platform
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  if (!pathApi.isAbsolute(input.absolutePath) || input.absolutePath.includes('\0')) return undefined
  try {
    const normalized = pathApi.normalize(input.absolutePath)
    const canonical = fs.realpathSync.native(normalized)
    if (normalizePathIdentity(canonical, platform) !== normalizePathIdentity(normalized, platform)) {
      return undefined
    }
    const stats = fs.lstatSync(normalized, { bigint: true })
    if (stats.isSymbolicLink()) return undefined
    if (input.kind === 'file' ? !stats.isFile() : !stats.isDirectory()) return undefined
    if (stats.dev <= 0n || stats.ino <= 0n || stats.nlink <= 0n || stats.nlink > 0xffff_ffffn) {
      return undefined
    }
    const identity = identityFromStats(stats)
    return identity ? { identity, stats } : undefined
  } catch {
    return undefined
  }
}

function stableStatsCacheKey(stats: fs.BigIntStats): string {
  return [
    stats.dev,
    stats.ino,
    stats.nlink,
    stats.size,
    stats.mtimeNs,
    stats.ctimeNs,
    stats.birthtimeNs,
  ].map((value) => value.toString()).join(':')
}

function sameStatsIdentity(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.nlink === right.nlink
}

function sameBaseFilesystemIdentity(
  left: RuntimeCommandFilesystemIdentity,
  right: RuntimeCommandFilesystemIdentity,
): boolean {
  return left.volumeSerialNumber === right.volumeSerialNumber
    && left.fileId === right.fileId
    && left.linkCount === right.linkCount
}

function sameStableFileSnapshot(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
  return sameStatsIdentity(left, right)
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs
    && left.birthtimeNs === right.birthtimeNs
}

function toBoundedHex(value: bigint, width: number): string | undefined {
  const encoded = value.toString(16)
  return encoded.length <= width ? encoded.padStart(width, '0') : undefined
}

function normalizePathIdentity(value: string, platform: NodeJS.Platform): string {
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const normalized = pathApi.normalize(value)
  return platform === 'win32' ? normalized.toLowerCase() : normalized
}
