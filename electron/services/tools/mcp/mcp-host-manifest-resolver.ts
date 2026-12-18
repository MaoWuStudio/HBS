// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'crypto'
import fs from 'fs'
import path from 'path'
import { TextDecoder } from 'util'

import type { McpServerAsset } from '@shared/assets/assetContracts'
import {
  getAssetDirectory,
  type AssetStoreScope,
  type FileAssetStoreRoots,
} from '../../assets/file-asset-store'
import { normalizeFilesystemPathForComparison } from '../../sandbox/filesystem/filesystem-path-normalization'

const LEGACY_MANIFEST_NAMES = [
  'module.json',
  'asset.json',
  'skill.json',
  'server.json',
  'pack.json',
] as const

interface StableFilesystemSnapshot {
  deviceId: string
  fileId: string
  birthtimeNs: string
  modifiedAtNs: string
  changedAtNs: string
  byteLength: string
}

interface TrustedManifestDirectory {
  requestedPath: string
  canonicalPath: string
  snapshot: StableFilesystemSnapshot
  allowRequestedLink: boolean
}

interface TrustedManifestIdentity {
  requestedPath: string
  canonicalPath: string
  snapshot: StableFilesystemSnapshot
}

interface TrustedManifestRead extends TrustedManifestIdentity {
  raw: string
  byteLength: number
}

export interface ResolvedHostMcpManifest {
  asset: McpServerAsset
  scope: AssetStoreScope
  manifestPath: string
  contentHash: string
}

const fatalUtf8Decoder = new TextDecoder('utf-8', { fatal: true })

function filesystemSnapshot(stats: fs.BigIntStats): StableFilesystemSnapshot {
  return {
    deviceId: stats.dev.toString(),
    fileId: stats.ino.toString(),
    birthtimeNs: stats.birthtimeNs.toString(),
    modifiedAtNs: stats.mtimeNs.toString(),
    changedAtNs: stats.ctimeNs.toString(),
    byteLength: stats.size.toString(),
  }
}

function sameFilesystemObject(
  left: StableFilesystemSnapshot,
  right: StableFilesystemSnapshot,
): boolean {
  return left.deviceId === right.deviceId
    && left.fileId === right.fileId
    && left.birthtimeNs === right.birthtimeNs
}

function sameStableFile(
  left: StableFilesystemSnapshot,
  right: StableFilesystemSnapshot,
): boolean {
  return sameFilesystemObject(left, right)
    && left.modifiedAtNs === right.modifiedAtNs
    && left.changedAtNs === right.changedAtNs
    && left.byteLength === right.byteLength
}

function sameStableDirectory(
  left: StableFilesystemSnapshot,
  right: StableFilesystemSnapshot,
): boolean {
  return sameStableFile(left, right)
}

function normalizePathForCompare(value: string): string {
  return normalizeFilesystemPathForComparison(value)
}

function samePath(left: string, right: string): boolean {
  return normalizePathForCompare(left) === normalizePathForCompare(right)
}

function isPathWithin(rootPath: string, targetPath: string): boolean {
  const relative = path.relative(rootPath, targetPath)
  return relative === '' || (
    relative !== '..'
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative)
  )
}

function isMissingPathError(error: unknown): boolean {
  return Boolean(
    error
    && typeof error === 'object'
    && 'code' in error
    && ((error as { code?: unknown }).code === 'ENOENT'
      || (error as { code?: unknown }).code === 'ENOTDIR'),
  )
}

function readTrustedDirectory(
  requestedPath: string,
  canonicalBoundary?: string,
): TrustedManifestDirectory | null {
  const allowRequestedLink = canonicalBoundary === undefined
  let requestedStats: fs.BigIntStats
  try {
    requestedStats = fs.lstatSync(requestedPath, { bigint: true })
  } catch (error) {
    if (isMissingPathError(error)) return null
    throw new Error('mcp_host_asset_manifest_directory_invalid')
  }
  if (requestedStats.isSymbolicLink() && !allowRequestedLink) {
    throw new Error('mcp_host_asset_manifest_link_disallowed')
  }
  if (!requestedStats.isSymbolicLink() && !requestedStats.isDirectory()) {
    throw new Error('mcp_host_asset_manifest_directory_invalid')
  }

  let canonicalPath: string
  let canonicalStats: fs.BigIntStats
  try {
    canonicalPath = fs.realpathSync.native(requestedPath)
    canonicalStats = fs.lstatSync(canonicalPath, { bigint: true })
  } catch {
    throw new Error('mcp_host_asset_manifest_directory_invalid')
  }
  if (
    canonicalStats.isSymbolicLink()
    || !canonicalStats.isDirectory()
    || (!requestedStats.isSymbolicLink()
      && !sameFilesystemObject(filesystemSnapshot(requestedStats), filesystemSnapshot(canonicalStats)))
  ) {
    throw new Error('mcp_host_asset_manifest_directory_changed')
  }
  if (canonicalBoundary && !isPathWithin(canonicalBoundary, canonicalPath)) {
    throw new Error('mcp_host_asset_manifest_outside_root')
  }
  return {
    requestedPath,
    canonicalPath,
    snapshot: filesystemSnapshot(canonicalStats),
    allowRequestedLink,
  }
}

function assertTrustedDirectoryUnchanged(directory: TrustedManifestDirectory): void {
  let requestedStats: fs.BigIntStats
  let canonicalStats: fs.BigIntStats
  let currentCanonicalPath: string
  try {
    requestedStats = fs.lstatSync(directory.requestedPath, { bigint: true })
    currentCanonicalPath = fs.realpathSync.native(directory.requestedPath)
    canonicalStats = fs.lstatSync(directory.canonicalPath, { bigint: true })
  } catch {
    throw new Error('mcp_host_asset_manifest_directory_changed')
  }
  if (
    (requestedStats.isSymbolicLink() && !directory.allowRequestedLink)
    || (!requestedStats.isSymbolicLink() && !requestedStats.isDirectory())
    || canonicalStats.isSymbolicLink()
    || !canonicalStats.isDirectory()
    || !samePath(currentCanonicalPath, directory.canonicalPath)
    || (!requestedStats.isSymbolicLink() && !sameStableDirectory(directory.snapshot, filesystemSnapshot(requestedStats)))
    || !sameStableDirectory(directory.snapshot, filesystemSnapshot(canonicalStats))
  ) {
    throw new Error('mcp_host_asset_manifest_directory_changed')
  }
}

function addCandidate(candidates: string[], seen: Set<string>, candidatePath: string): void {
  const key = normalizePathForCompare(candidatePath)
  if (seen.has(key)) return
  seen.add(key)
  candidates.push(candidatePath)
}

function existingCandidatePath(candidatePath: string): boolean {
  try {
    fs.lstatSync(candidatePath)
    return true
  } catch {
    return false
  }
}

function sanitizeAssetDirectoryName(id: string): string {
  return id.trim().replace(/[^a-zA-Z0-9._-]+/gu, '-').replace(/^-+|-+$/gu, '') || 'asset'
}

function preferredCandidateRank(assetDirectory: string, serverId: string, candidatePath: string): number {
  const directoryName = sanitizeAssetDirectoryName(serverId)
  if (samePath(candidatePath, path.join(assetDirectory, directoryName, 'server.json'))) return 0
  if (samePath(candidatePath, path.join(assetDirectory, `${directoryName}.json`))) return 1
  return 2
}

function discoverManifestCandidates(input: {
  assetDirectory: TrustedManifestDirectory
  serverId: string
}): {
  candidates: string[]
  nestedDirectories: TrustedManifestDirectory[]
} {
  const candidates: string[] = []
  const seen = new Set<string>()
  const nestedDirectories: TrustedManifestDirectory[] = []
  const targetName = sanitizeAssetDirectoryName(input.serverId)
  let directory: fs.Dir | null = null
  try {
    directory = fs.opendirSync(input.assetDirectory.canonicalPath)
    while (true) {
      const entry = directory.readSync()
      if (!entry) break

      const entryPath = path.join(input.assetDirectory.canonicalPath, entry.name)
      const isTargetEntry = samePath(entryPath, path.join(input.assetDirectory.canonicalPath, targetName))
        || samePath(entryPath, path.join(input.assetDirectory.canonicalPath, `${targetName}.json`))
      if (entry.isSymbolicLink()) {
        // Ignore unrelated links without following them or granting any
        // identity from their targets. The selected canonical path stays strict.
        if (isTargetEntry) {
          throw new Error('mcp_host_asset_manifest_link_disallowed')
        }
        continue
      }
      if (entry.isFile()) {
        if (entry.name.toLowerCase().endsWith('.json')) {
          addCandidate(candidates, seen, entryPath)
        }
        continue
      }
      if (entry.isDirectory()) {
        let nested: TrustedManifestDirectory | null
        try {
          nested = readTrustedDirectory(entryPath, input.assetDirectory.canonicalPath)
        } catch (error) {
          if (isTargetEntry) throw error
          continue
        }
        if (!nested) continue
        nestedDirectories.push(nested)
        for (const manifestName of LEGACY_MANIFEST_NAMES) {
          const candidatePath = path.join(nested.canonicalPath, manifestName)
          if (existingCandidatePath(candidatePath)) {
            addCandidate(candidates, seen, candidatePath)
          }
        }
        continue
      }
      if (isTargetEntry && entry.name.toLowerCase().endsWith('.json')) {
        // A socket, device, or other special node cannot be the requested Host manifest.
        throw new Error('mcp_host_asset_manifest_file_invalid')
      }
    }
  } finally {
    try {
      directory?.closeSync()
    } catch {
      // The stable-directory revalidation below is authoritative.
    }
  }

  candidates.sort((left, right) => {
    const rank = preferredCandidateRank(input.assetDirectory.canonicalPath, input.serverId, left)
      - preferredCandidateRank(input.assetDirectory.canonicalPath, input.serverId, right)
    return rank || normalizePathForCompare(left).localeCompare(normalizePathForCompare(right))
  })
  return { candidates, nestedDirectories }
}

function readTrustedManifest(input: {
  candidatePath: string
  canonicalAssetDirectory: string
}): TrustedManifestRead {
  let pathStats: fs.BigIntStats
  try {
    pathStats = fs.lstatSync(input.candidatePath, { bigint: true })
  } catch {
    throw new Error('mcp_host_asset_manifest_changed_during_read')
  }
  if (pathStats.isSymbolicLink()) {
    throw new Error('mcp_host_asset_manifest_link_disallowed')
  }
  if (!pathStats.isFile()) {
    throw new Error('mcp_host_asset_manifest_file_invalid')
  }
  const byteLength = Number(pathStats.size)

  let canonicalPath: string
  try {
    canonicalPath = fs.realpathSync.native(input.candidatePath)
  } catch {
    throw new Error('mcp_host_asset_manifest_changed_during_read')
  }
  if (!isPathWithin(input.canonicalAssetDirectory, canonicalPath)) {
    throw new Error('mcp_host_asset_manifest_outside_root')
  }

  const expected = filesystemSnapshot(pathStats)
  const noFollow = fs.constants.O_NOFOLLOW ?? 0
  let descriptor: number | null = null
  try {
    descriptor = fs.openSync(input.candidatePath, fs.constants.O_RDONLY | noFollow)
    const openedStats = fs.fstatSync(descriptor, { bigint: true })
    if (
      openedStats.isSymbolicLink()
      || !openedStats.isFile()
      || !sameStableFile(expected, filesystemSnapshot(openedStats))
    ) {
      throw new Error('mcp_host_asset_manifest_changed_during_read')
    }

    const buffer = Buffer.allocUnsafe(byteLength)
    let offset = 0
    while (offset < byteLength) {
      const bytesRead = fs.readSync(descriptor, buffer, offset, byteLength - offset, offset)
      if (bytesRead <= 0) throw new Error('mcp_host_asset_manifest_changed_during_read')
      offset += bytesRead
    }
    const growthProbe = Buffer.allocUnsafe(1)
    if (fs.readSync(descriptor, growthProbe, 0, 1, byteLength) !== 0) {
      throw new Error('mcp_host_asset_manifest_changed_during_read')
    }

    const committedDescriptorStats = fs.fstatSync(descriptor, { bigint: true })
    let committedPathStats: fs.BigIntStats
    let committedCanonicalPath: string
    try {
      committedPathStats = fs.lstatSync(input.candidatePath, { bigint: true })
      committedCanonicalPath = fs.realpathSync.native(input.candidatePath)
    } catch {
      throw new Error('mcp_host_asset_manifest_changed_during_read')
    }
    if (
      committedPathStats.isSymbolicLink()
      || !committedPathStats.isFile()
      || !samePath(committedCanonicalPath, canonicalPath)
      || !sameStableFile(expected, filesystemSnapshot(committedDescriptorStats))
      || !sameStableFile(expected, filesystemSnapshot(committedPathStats))
    ) {
      throw new Error('mcp_host_asset_manifest_changed_during_read')
    }

    let raw: string
    try {
      raw = fatalUtf8Decoder.decode(buffer)
    } catch {
      throw new Error('mcp_host_asset_manifest_utf8_invalid')
    }
    return {
      requestedPath: input.candidatePath,
      canonicalPath,
      snapshot: expected,
      raw,
      byteLength,
    }
  } finally {
    if (descriptor !== null) fs.closeSync(descriptor)
  }
}

function assertTrustedManifestUnchanged(manifest: TrustedManifestIdentity): void {
  let pathStats: fs.BigIntStats
  let canonicalPath: string
  try {
    pathStats = fs.lstatSync(manifest.requestedPath, { bigint: true })
    canonicalPath = fs.realpathSync.native(manifest.requestedPath)
  } catch {
    throw new Error('mcp_host_asset_manifest_changed_during_read')
  }
  if (
    pathStats.isSymbolicLink()
    || !pathStats.isFile()
    || !samePath(canonicalPath, manifest.canonicalPath)
    || !sameStableFile(manifest.snapshot, filesystemSnapshot(pathStats))
  ) {
    throw new Error('mcp_host_asset_manifest_changed_during_read')
  }
}

function parseManifest(raw: string): Record<string, unknown> | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    // Preserve legacy inventory semantics: malformed assets are inert. Their
    // contents never authorize a process.
    return null
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : null
}

function resolveScopeManifest(input: {
  roots: FileAssetStoreRoots
  scope: AssetStoreScope
  serverId: string
}): ResolvedHostMcpManifest | null {
  const assetDirectoryPath = getAssetDirectory(input.roots, input.scope, 'mcp-server')
  const assetDirectory = readTrustedDirectory(assetDirectoryPath)
  if (!assetDirectory) return null
  const { candidates, nestedDirectories } = discoverManifestCandidates({
    assetDirectory,
    serverId: input.serverId,
  })

  let match: ResolvedHostMcpManifest | null = null
  let matchedIdentity: TrustedManifestIdentity | null = null
  for (const candidatePath of candidates) {
    const isTargetCandidate = preferredCandidateRank(assetDirectory.canonicalPath, input.serverId, candidatePath) < 2
    let manifest: TrustedManifestRead
    try {
      manifest = readTrustedManifest({
        candidatePath,
        canonicalAssetDirectory: assetDirectory.canonicalPath,
      })
    } catch (error) {
      if (isTargetCandidate && error instanceof Error && error.message === 'mcp_host_asset_manifest_link_disallowed') {
        throw error
      }
      continue
    }
    const parsed = parseManifest(manifest.raw)
    if (
      !parsed
      || parsed.kind !== 'mcp-server'
      || parsed.id !== input.serverId
    ) {
      continue
    }
    if (match) throw new Error('mcp_host_asset_identity_ambiguous')
    matchedIdentity = {
      requestedPath: manifest.requestedPath,
      canonicalPath: manifest.canonicalPath,
      snapshot: manifest.snapshot,
    }
    match = {
      asset: parsed as unknown as McpServerAsset,
      scope: input.scope,
      manifestPath: manifest.canonicalPath,
      // scanFileAssets historically hashes non-skill manifests as raw + LF.
      contentHash: createHash('sha256').update(`${manifest.raw}\n`).digest('hex'),
    }
  }

  if (matchedIdentity) {
    assertTrustedManifestUnchanged(matchedIdentity)
    const matchedNested = nestedDirectories.find((directory) => isPathWithin(directory.canonicalPath, matchedIdentity.canonicalPath))
    if (matchedNested) {
      assertTrustedDirectoryUnchanged(matchedNested)
    }
  }
  assertTrustedDirectoryUnchanged(assetDirectory)
  return match
}

/**
 * Resolve only the requested MCP identity. Workspace has the same precedence
 * as the general asset inventory, but a workspace match avoids reading or
 * parsing any profile manifest. Within the selected scope every compatible
 * candidate is checked so duplicate identities remain a
 * fail-closed ambiguity.
 */
export function resolveBoundedHostMcpManifest(input: {
  roots: FileAssetStoreRoots
  serverId: string
}): ResolvedHostMcpManifest {
  if (input.roots.workspaceRoot) {
    const workspaceMatch = resolveScopeManifest({
      roots: input.roots,
      scope: 'workspace',
      serverId: input.serverId,
    })
    if (workspaceMatch) return workspaceMatch
  }
  const profileMatch = resolveScopeManifest({
    roots: input.roots,
    scope: 'profile',
    serverId: input.serverId,
  })
  if (profileMatch) return profileMatch
  throw new Error('mcp_host_asset_not_found')
}
