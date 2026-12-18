// SPDX-License-Identifier: MPL-2.0
import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs'
import path from 'node:path'

import type { McpTrustedRuntimeProjection } from '@shared/extensions/mcp'

const HASH_BUFFER_BYTES = 1024 * 1024
const LARGE_RUNTIME_BINARY_CACHE_MIN_BYTES = 1024n * 1024n
const largeRuntimeBinarySha256Cache = new Map<string, string>()

function runtimeBinaryHashCacheKey(canonicalPath: string, stats: ReturnType<typeof fstatSync>): string {
  const bigintStats = stats as unknown as {
    dev: bigint
    ino: bigint
    birthtimeNs: bigint
    size: bigint
    mtimeNs: bigint
  }
  return [
    canonicalPath,
    bigintStats.dev.toString(),
    bigintStats.ino.toString(),
    bigintStats.birthtimeNs.toString(),
    bigintStats.size.toString(),
    bigintStats.mtimeNs.toString(),
  ].join('\0')
}
const RUNTIME_ID_RE = /^[a-z0-9][a-z0-9._:-]*$/iu

export type HostMcpTrustedRuntimeKind = 'node-runtime' | 'native-executable'
export type HostMcpTrustedRuntimeSource =
  | 'host-electron-node-packaged'
  | 'host-electron-node-development'
  | 'packaged-manifest'
  | 'main-config'

export type HostMcpTrustedRuntimeSourceBinding = Readonly<
  | {
      kind: 'host-build'
      distribution: 'packaged' | 'development'
      appVersion: string
    }
  | {
      kind: 'packaged-manifest' | 'main-config'
      canonicalStoragePath: string
      storageIdentityDigest: `sha256:${string}`
      contentSha256: `sha256:${string}`
    }
>

export interface HostMcpTrustedRuntimeProvision {
  runtimeId: string
  kind: HostMcpTrustedRuntimeKind
  displayName: string
  executablePath: string
  version: string
  source: HostMcpTrustedRuntimeSource
  sourceBinding: HostMcpTrustedRuntimeSourceBinding
  startupEnv?: Readonly<Record<string, string>>
}

export type HostMcpTrustedRuntimeProjection = McpTrustedRuntimeProjection

export interface HostMcpTrustedRuntimeIdentity {
  canonicalPath: string
  deviceId: string
  fileId: string
  birthtimeNs: string
  sizeBytes: string
  mtimeNs: string
  sha256: string
}

export interface ResolvedHostMcpTrustedRuntime extends HostMcpTrustedRuntimeProjection {
  executableIdentity: HostMcpTrustedRuntimeIdentity
  startupEnv: Readonly<Record<string, string>>
  provenanceDigest: string
}

type TrustedRuntimeRecord = ResolvedHostMcpTrustedRuntime & {
  authorityInstanceId: string
  sourceBinding: HostMcpTrustedRuntimeSourceBinding
}

let authority: ReadonlyMap<string, TrustedRuntimeRecord> | null = null

function identityFromStats(
  canonicalPath: string,
  stats: ReturnType<typeof fstatSync>,
  sha256: string,
): HostMcpTrustedRuntimeIdentity {
  const bigintStats = stats as unknown as {
    dev: bigint
    ino: bigint
    birthtimeNs: bigint
    size: bigint
    mtimeNs: bigint
  }
  return {
    canonicalPath,
    deviceId: bigintStats.dev.toString(),
    fileId: bigintStats.ino.toString(),
    birthtimeNs: bigintStats.birthtimeNs.toString(),
    sizeBytes: bigintStats.size.toString(),
    mtimeNs: bigintStats.mtimeNs.toString(),
    sha256,
  }
}

function sameIdentity(
  left: HostMcpTrustedRuntimeIdentity,
  right: HostMcpTrustedRuntimeIdentity,
) {
  return left.canonicalPath === right.canonicalPath
    && left.deviceId === right.deviceId
    && left.fileId === right.fileId
    && left.birthtimeNs === right.birthtimeNs
    && left.sizeBytes === right.sizeBytes
    && left.mtimeNs === right.mtimeNs
    && left.sha256 === right.sha256
}

function captureRuntimeIdentity(requestedPath: string): HostMcpTrustedRuntimeIdentity {
  let canonicalPath: string
  try {
    canonicalPath = realpathSync.native(path.resolve(requestedPath))
  } catch {
    throw new Error('mcp_trusted_runtime_not_found')
  }

  let descriptor: number | null = null
  try {
    const pathStats = lstatSync(canonicalPath, { bigint: true })
    if (!pathStats.isFile() || pathStats.isSymbolicLink()) {
      throw new Error('mcp_trusted_runtime_not_regular_file')
    }
    descriptor = openSync(canonicalPath, 'r')
    const before = fstatSync(descriptor, { bigint: true })
    if (!before.isFile()) throw new Error('mcp_trusted_runtime_not_regular_file')

    const canUseLargeBinaryCache = (before as unknown as { size: bigint }).size >= LARGE_RUNTIME_BINARY_CACHE_MIN_BYTES
    const cacheKey = canUseLargeBinaryCache ? runtimeBinaryHashCacheKey(canonicalPath, before) : ''
    let sha256 = canUseLargeBinaryCache ? largeRuntimeBinarySha256Cache.get(cacheKey) : undefined
    if (sha256 === undefined) {
      const hash = createHash('sha256')
      const buffer = Buffer.allocUnsafe(HASH_BUFFER_BYTES)
      let position = 0
      while (position < Number(before.size)) {
        const bytesRead = readSync(
          descriptor,
          buffer,
          0,
          Math.min(buffer.length, Number(before.size) - position),
          position,
        )
        if (bytesRead <= 0) throw new Error('mcp_trusted_runtime_short_read')
        hash.update(buffer.subarray(0, bytesRead))
        position += bytesRead
      }
      sha256 = hash.digest('hex')
    }
    const after = fstatSync(descriptor, { bigint: true })
    const beforeIdentity = identityFromStats(canonicalPath, before, '')
    const afterIdentity = identityFromStats(canonicalPath, after, sha256)
    if (
      beforeIdentity.deviceId !== afterIdentity.deviceId
      || beforeIdentity.fileId !== afterIdentity.fileId
      || beforeIdentity.birthtimeNs !== afterIdentity.birthtimeNs
      || beforeIdentity.sizeBytes !== afterIdentity.sizeBytes
      || beforeIdentity.mtimeNs !== afterIdentity.mtimeNs
    ) {
      throw new Error('mcp_trusted_runtime_changed_while_hashing')
    }
    const currentPathStats = lstatSync(canonicalPath, { bigint: true })
    const currentIdentity = identityFromStats(canonicalPath, currentPathStats, afterIdentity.sha256)
    if (!sameIdentity(afterIdentity, currentIdentity)) {
      throw new Error('mcp_trusted_runtime_path_changed')
    }
    if (canUseLargeBinaryCache && runtimeBinaryHashCacheKey(canonicalPath, after) === cacheKey) {
      if (largeRuntimeBinarySha256Cache.size >= 64) largeRuntimeBinarySha256Cache.clear()
      largeRuntimeBinarySha256Cache.set(cacheKey, sha256)
    }
    return afterIdentity
  } finally {
    if (descriptor !== null) closeSync(descriptor)
  }
}

function normalizeStartupEnvironment(
  value: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> {
  const entries = Object.entries(value ?? {})
  if (entries.some(([key, item]) => (
    !key
    || key.includes('\0')
    || item.includes('\0')
  ))) {
    throw new Error('mcp_trusted_runtime_environment_invalid')
  }
  const caseFolded = new Set<string>()
  for (const [key] of entries) {
    const normalized = process.platform === 'win32' ? key.toLowerCase() : key
    if (caseFolded.has(normalized)) throw new Error('mcp_trusted_runtime_environment_invalid')
    caseFolded.add(normalized)
  }
  return Object.freeze(Object.fromEntries(entries.sort(([left], [right]) => left.localeCompare(right))))
}

function validateProvision(provision: HostMcpTrustedRuntimeProvision) {
  if (
    !RUNTIME_ID_RE.test(provision.runtimeId)
    || provision.runtimeId.includes('/')
    || provision.runtimeId.includes('\\')
    || !provision.displayName.trim()
    || !provision.version.trim()
    || !path.isAbsolute(provision.executablePath)
  ) {
    throw new Error('mcp_trusted_runtime_provision_invalid')
  }
  if (
    provision.sourceBinding.kind === 'host-build'
    && (
      !provision.source.startsWith('host-electron-node-')
      || provision.sourceBinding.distribution !== (
        provision.source === 'host-electron-node-packaged' ? 'packaged' : 'development'
      )
      || !provision.sourceBinding.appVersion.trim()
    )
  ) {
    throw new Error('mcp_host_runtime_build_provenance_invalid')
  }
  if (provision.sourceBinding.kind !== 'host-build') {
    let currentStorageBinding: ReturnType<typeof bindHostMcpTrustedRuntimeSourceStorage>
    try {
      currentStorageBinding = bindHostMcpTrustedRuntimeSourceStorage({
        kind: provision.sourceBinding.kind,
        storagePath: provision.sourceBinding.canonicalStoragePath,
      })
    } catch {
      throw new Error('mcp_trusted_runtime_storage_provenance_invalid')
    }
    if (
      provision.source !== provision.sourceBinding.kind
      || !path.isAbsolute(provision.sourceBinding.canonicalStoragePath)
      || !/^sha256:[a-f0-9]{64}$/u.test(provision.sourceBinding.storageIdentityDigest)
      || !/^sha256:[a-f0-9]{64}$/u.test(provision.sourceBinding.contentSha256)
      || currentStorageBinding.canonicalStoragePath !== provision.sourceBinding.canonicalStoragePath
      || currentStorageBinding.storageIdentityDigest !== provision.sourceBinding.storageIdentityDigest
      || currentStorageBinding.contentSha256 !== provision.sourceBinding.contentSha256
    ) {
      throw new Error('mcp_trusted_runtime_storage_provenance_invalid')
    }
  }
  if (
    provision.kind === 'native-executable'
    && provision.source !== 'packaged-manifest'
    && provision.source !== 'main-config'
  ) {
    throw new Error('mcp_native_runtime_provenance_invalid')
  }
}

/** Main-side capture for a packaged manifest/config record before provisioning. */
export function bindHostMcpTrustedRuntimeSourceStorage(input: {
  kind: 'packaged-manifest' | 'main-config'
  storagePath: string
}): Extract<HostMcpTrustedRuntimeSourceBinding, { kind: 'packaged-manifest' | 'main-config' }> {
  const identity = captureRuntimeIdentity(input.storagePath)
  const storageIdentityDigest = createHash('sha256').update(JSON.stringify({
    canonicalPath: identity.canonicalPath,
    deviceId: identity.deviceId,
    fileId: identity.fileId,
    birthtimeNs: identity.birthtimeNs,
    sizeBytes: identity.sizeBytes,
    mtimeNs: identity.mtimeNs,
  })).digest('hex')
  return Object.freeze({
    kind: input.kind,
    canonicalStoragePath: identity.canonicalPath,
    storageIdentityDigest: `sha256:${storageIdentityDigest}`,
    contentSha256: `sha256:${identity.sha256}`,
  })
}

/**
 * Replaces the process-local trusted runtime authority. Only Main imports this
 * module; asset manifests and Renderer IPC can select projected IDs but cannot
 * provision paths, identity claims, startup environment, or provenance.
 */
export function configureHostMcpTrustedRuntimeAuthority(
  provisions: readonly HostMcpTrustedRuntimeProvision[],
  options?: Readonly<{ isolateInvalidProvisions?: boolean }>,
): Readonly<{ configuredNativeCount: number; isolatedRuntimeIds: readonly string[] }> {
  const authorityInstanceId = randomBytes(32).toString('hex')
  const next = new Map<string, TrustedRuntimeRecord>()
  const seenRuntimeIdentities = new Set<string>()
  const isolatedRuntimeIds: string[] = []
  let configuredNativeCount = 0
  for (const provision of provisions) {
    try {
      validateProvision(provision)
      if (next.has(provision.runtimeId)) throw new Error('mcp_trusted_runtime_id_ambiguous')
      const executableIdentity = captureRuntimeIdentity(provision.executablePath)
      const identityKey = [
        executableIdentity.deviceId,
        executableIdentity.fileId,
        executableIdentity.sha256,
      ].join(':')
      if (seenRuntimeIdentities.has(identityKey)) {
        throw new Error('mcp_trusted_runtime_identity_ambiguous')
      }
      seenRuntimeIdentities.add(identityKey)
      const startupEnv = normalizeStartupEnvironment(provision.startupEnv)
      const projection = {
        runtimeId: provision.runtimeId,
        kind: provision.kind,
        displayName: provision.displayName.trim(),
        version: provision.version.trim(),
        source: provision.source,
        status: 'configured' as const,
      }
      const provenanceDigest = createHash('sha256').update(JSON.stringify({
        authorityInstanceId,
        projection,
        sourceBinding: provision.sourceBinding,
        executableIdentity,
        startupEnv,
      })).digest('hex')
      next.set(provision.runtimeId, Object.freeze({
        ...projection,
        executableIdentity: Object.freeze({ ...executableIdentity }),
        startupEnv,
        provenanceDigest,
        authorityInstanceId,
        sourceBinding: Object.freeze({ ...provision.sourceBinding }),
      }))
      if (provision.sourceBinding.kind !== 'host-build') {
        configuredNativeCount += 1
      }
    } catch (error) {
      if (!options?.isolateInvalidProvisions || provision.sourceBinding.kind === 'host-build') {
        throw error
      }
      isolatedRuntimeIds.push(provision.runtimeId)
    }
  }
  authority = next
  return Object.freeze({
    configuredNativeCount,
    isolatedRuntimeIds: Object.freeze(isolatedRuntimeIds),
  })
}

export const HOST_MCP_NODE_RUNTIME_ID = 'hbs.runtime.node.host-v1'

export function createDefaultHostMcpTrustedRuntimeProvision(input: {
  isPackaged: boolean
  appVersion: string
}): Readonly<HostMcpTrustedRuntimeProvision> {
  const distribution: 'packaged' | 'development' = input.isPackaged
    ? 'packaged'
    : 'development'
  const startupEnv: Readonly<Record<string, string>> = process.versions.electron
    ? Object.freeze({ ELECTRON_RUN_AS_NODE: '1' })
    : Object.freeze({})
  return Object.freeze({
    runtimeId: HOST_MCP_NODE_RUNTIME_ID,
    kind: 'node-runtime',
    displayName: 'HBS Host Node Runtime',
    executablePath: process.execPath,
    version: process.versions.node,
    source: input.isPackaged
      ? 'host-electron-node-packaged'
      : 'host-electron-node-development',
    sourceBinding: {
      kind: 'host-build' as const,
      distribution,
      appVersion: input.appVersion,
    },
    startupEnv,
  })
}

export function configureDefaultHostMcpTrustedRuntimeAuthority(input: {
  isPackaged: boolean
  appVersion: string
}) {
  configureHostMcpTrustedRuntimeAuthority([
    createDefaultHostMcpTrustedRuntimeProvision(input),
  ])
}

function requireAuthority() {
  if (!authority) throw new Error('mcp_trusted_runtime_authority_not_configured')
  return authority
}

export function listHostMcpTrustedRuntimeProjections(): HostMcpTrustedRuntimeProjection[] {
  return [...requireAuthority().values()].map((runtime) => Object.freeze({
    runtimeId: runtime.runtimeId,
    kind: runtime.kind,
    displayName: runtime.displayName,
    version: runtime.version,
    source: runtime.source,
    status: runtime.status,
  }))
}

export function resolveHostMcpTrustedRuntime(input: {
  runtimeId: string
  expectedKind: HostMcpTrustedRuntimeKind
}): ResolvedHostMcpTrustedRuntime {
  const runtime = requireAuthority().get(input.runtimeId)
  if (!runtime || runtime.kind !== input.expectedKind) {
    throw new Error('mcp_trusted_runtime_unavailable')
  }
  if (runtime.sourceBinding.kind !== 'host-build') {
    let currentStorageBinding: ReturnType<typeof bindHostMcpTrustedRuntimeSourceStorage>
    try {
      currentStorageBinding = bindHostMcpTrustedRuntimeSourceStorage({
        kind: runtime.sourceBinding.kind,
        storagePath: runtime.sourceBinding.canonicalStoragePath,
      })
    } catch {
      throw new Error('mcp_trusted_runtime_storage_provenance_changed')
    }
    if (
      currentStorageBinding.canonicalStoragePath !== runtime.sourceBinding.canonicalStoragePath
      || currentStorageBinding.storageIdentityDigest !== runtime.sourceBinding.storageIdentityDigest
      || currentStorageBinding.contentSha256 !== runtime.sourceBinding.contentSha256
    ) {
      throw new Error('mcp_trusted_runtime_storage_provenance_changed')
    }
  }
  const currentIdentity = captureRuntimeIdentity(runtime.executableIdentity.canonicalPath)
  if (!sameIdentity(runtime.executableIdentity, currentIdentity)) {
    throw new Error('mcp_trusted_runtime_identity_changed')
  }
  return runtime
}

/** Declaration metadata only. Process binding must still resolve and validate the actual runtime. */
export function describeHostMcpTrustedRuntime(input: {
  runtimeId: string
  expectedKind: HostMcpTrustedRuntimeKind
}): Readonly<{ runtimeId: string; kind: HostMcpTrustedRuntimeKind; executablePath: string }> {
  const runtime = requireAuthority().get(input.runtimeId)
  if (!runtime || runtime.kind !== input.expectedKind) throw new Error('mcp_trusted_runtime_unavailable')
  return Object.freeze({ runtimeId: runtime.runtimeId, kind: runtime.kind, executablePath: runtime.executableIdentity.canonicalPath })
}
