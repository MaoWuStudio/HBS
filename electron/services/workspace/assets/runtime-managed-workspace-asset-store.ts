// SPDX-License-Identifier: MPL-2.0
import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'fs'
import { createHash } from 'crypto'
import path from 'path'

import {
  RUNTIME_MANAGED_WORKSPACE_ASSET_MANIFEST_VERSION,
  writeRuntimeManagedWorkspaceAssetManifest,
  type RuntimeManagedWorkspaceAssetManifest,
  type RuntimeManagedWorkspaceAssetManifestReasonCode,
  RuntimeManagedWorkspaceAssetManifestWriterHost,
} from './runtime-managed-workspace-asset-manifest'
import type {
  RuntimeManagedWorkspaceAssetScannerHost,
} from './runtime-managed-workspace-asset-scanner'
import {
  buildRuntimeManagedWorkspaceAssetIndex,
  RUNTIME_MANAGED_WORKSPACE_ASSET_POLICY_VERSION,
  type RuntimeManagedWorkspaceAssetArea,
  type RuntimeManagedWorkspaceAssetIndex,
  type RuntimeManagedWorkspaceAssetIndexEntry,
  type RuntimeManagedWorkspaceAssetIndexReasonCode,
  type RuntimeManagedWorkspaceAssetIndexRecordInput,
  type RuntimeManagedWorkspaceAssetProjection,
  type RuntimeManagedWorkspaceAssetReasonCode,
  createRuntimeManagedWorkspaceAssetPlan,
} from './runtime-managed-workspace-assets'

export type RuntimeManagedWorkspaceAssetStorePathKind =
  | 'area-directory'
  | 'date-directory'
  | 'asset'
  | 'metadata'
  | 'manifest'
  | 'temporary-manifest'
  | 'temporary-asset'
  | 'temporary-metadata'

export type RuntimeManagedWorkspaceAssetStoreReasonCode =
  | 'managed_workspace_asset_store_workspace_invalid'
  | 'managed_workspace_asset_store_area_invalid'
  | 'managed_workspace_asset_store_path_invalid'
  | 'managed_workspace_asset_store_path_forbidden'
  | 'managed_workspace_asset_store_symlink_forbidden'

export interface RuntimeManagedWorkspaceAssetStoreHost
  extends RuntimeManagedWorkspaceAssetScannerHost,
    RuntimeManagedWorkspaceAssetManifestWriterHost {}

export interface RuntimeManagedWorkspaceAssetStore {
  workspaceRoot: string
  workspaceRootRealPath: string
  host: RuntimeManagedWorkspaceAssetStoreHost
  resolveWorkspaceFile(
    workspaceFile: string,
    kind: RuntimeManagedWorkspaceAssetStorePathKind,
    options?: RuntimeManagedWorkspaceAssetStoreResolveOptions,
  ): RuntimeManagedWorkspaceAssetStoreResolvedPath
}

export interface CreateRuntimeManagedWorkspaceAssetStoreInput {
  workspaceRoot: string
  maxMetadataBytes?: number
}

export interface RuntimeManagedWorkspaceAssetStoreResolveOptions {
  forWrite?: boolean
  allowMissing?: boolean
}

export interface RuntimeManagedWorkspaceAssetStoreResolvedPath {
  area: RuntimeManagedWorkspaceAssetArea
  workspaceFile: string
  absolutePath: string
}

export type RuntimeManagedWorkspaceAssetManifestRebuildReasonCode =
  | RuntimeManagedWorkspaceAssetStoreReasonCode
  | RuntimeManagedWorkspaceAssetManifestReasonCode
  | 'managed_workspace_asset_manifest_rebuild_failed'

export type RuntimeManagedWorkspaceAssetListReasonCode =
  | RuntimeManagedWorkspaceAssetStoreReasonCode
  | RuntimeManagedWorkspaceAssetManifestReasonCode
  | 'managed_workspace_asset_list_failed'

export type RuntimeManagedWorkspaceAssetListSource = 'manifest' | 'rebuilt'

export type RuntimeManagedWorkspaceAssetWriteReasonCode =
  | RuntimeManagedWorkspaceAssetStoreReasonCode
  | RuntimeManagedWorkspaceAssetReasonCode
  | 'managed_workspace_asset_write_content_invalid'
  | 'managed_workspace_asset_write_content_too_large'
  | 'managed_workspace_asset_write_failed'

export interface WriteRuntimeManagedWorkspaceDownloadedAssetInput
  extends CreateRuntimeManagedWorkspaceAssetStoreInput {
  area?: unknown
  content?: unknown
  originalFilename?: unknown
  sourceUrl?: unknown
  sourceId?: unknown
  producingTool?: unknown
  fetchedAt?: unknown
  contentType?: unknown
  maxBytes?: unknown
  temporaryToken?: unknown
  manifestTemporaryToken?: unknown
  testHooks?: {
    beforeFinalAssetPublish?(): void
  }
}

export type RuntimeManagedWorkspaceAssetWriteResult =
  | {
      ok: true
      status: 'written'
      area: RuntimeManagedWorkspaceAssetArea
      projection: RuntimeManagedWorkspaceAssetProjection
      workspaceFile: string
      byteLength: number
      sha256: string
      manifestRebuild:
        | {
            status: 'rebuilt'
            sourceRecordCount: number
            healthCounts: RuntimeManagedWorkspaceAssetManifest['healthCounts']
          }
        | {
            status: 'failed'
            reasonCode: RuntimeManagedWorkspaceAssetManifestRebuildReasonCode
            safeSummary: string
          }
    }
  | {
      ok: false
      status: 'failed'
      reasonCode: RuntimeManagedWorkspaceAssetWriteReasonCode
      safeSummary: string
      nextAllowedActions: string[]
    }

export interface RebuildRuntimeManagedWorkspaceAssetManifestInput
  extends CreateRuntimeManagedWorkspaceAssetStoreInput {
  area?: unknown
  generatedAt?: unknown
  temporaryToken?: unknown
}

export type RuntimeManagedWorkspaceAssetManifestRebuildResult =
  | {
      ok: true
      status: 'rebuilt'
      area: RuntimeManagedWorkspaceAssetArea
      generatedAt: string
      manifestFile: string
      temporaryManifestFile: string
      byteLength: number
      sourceRecordCount: number
      healthCounts: RuntimeManagedWorkspaceAssetManifest['healthCounts']
      manifest: RuntimeManagedWorkspaceAssetManifest
    }
  | {
      ok: false
      status: 'failed'
      reasonCode: RuntimeManagedWorkspaceAssetManifestRebuildReasonCode
      safeSummary: string
      nextAllowedActions: string[]
    }

export interface ListRuntimeManagedWorkspaceAssetsInput
  extends CreateRuntimeManagedWorkspaceAssetStoreInput {
  area?: unknown
  listedAt?: unknown
  temporaryToken?: unknown
}

export type RuntimeManagedWorkspaceAssetListResult =
  | {
      ok: true
      status: 'listed'
      area: RuntimeManagedWorkspaceAssetArea
      source: RuntimeManagedWorkspaceAssetListSource
      listedAt: string
      manifestFile: string
      generatedAt: string
      sourceRecordCount: number
      healthCounts: RuntimeManagedWorkspaceAssetManifest['healthCounts']
      entries: RuntimeManagedWorkspaceAssetIndexEntry[]
    }
  | {
      ok: false
      status: 'failed'
      reasonCode: RuntimeManagedWorkspaceAssetListReasonCode
      safeSummary: string
      nextAllowedActions: string[]
    }

interface NormalizedWorkspaceFile {
  area: RuntimeManagedWorkspaceAssetArea
  workspaceFile: string
  parts: string[]
}

const MANAGED_ROOT = '.hongbaoshu'
const DEFAULT_MAX_METADATA_BYTES = 1024 * 1024
const METADATA_SUFFIX = '.metadata.json'
const MANIFEST_FILENAME = '.manifest.json'
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const TEMP_MANIFEST_RE = /^\.manifest\.[a-z0-9][a-z0-9-]{0,63}\.tmp$/i
const TEMP_ASSET_FILE_RE = /^\.asset\.[a-z0-9][a-z0-9-]{0,63}\.tmp$/i
const TEMP_METADATA_FILE_RE = /^\.metadata\.[a-z0-9][a-z0-9-]{0,63}\.tmp$/i
const TEMPORARY_TOKEN_RE = /^[a-z0-9][a-z0-9-]{0,63}$/i
const DEFAULT_MAX_ASSET_BYTES = 50 * 1024 * 1024
const MANIFEST_KEYS = new Set([
  'schemaVersion',
  'assetPolicyVersion',
  'status',
  'area',
  'generatedAt',
  'sourceIndexedAt',
  'sourceRecordCount',
  'healthCounts',
  'entries',
])
const MANIFEST_HEALTH_KEYS = new Set(['ok', 'missingAsset', 'missingSidecar', 'metadataInvalid'])
const MANIFEST_ENTRY_KEYS = new Set([
  'indexHealth',
  'indexedAt',
  'projection',
  'reasonCode',
  'safeSummary',
])
const MANIFEST_PROJECTION_KEYS = new Set([
  'assetId',
  'area',
  'workspaceFile',
  'filename',
  'originalFilename',
  'sourceUrl',
  'sourceUrlRedacted',
  'sourceId',
  'producingTool',
  'fetchedAt',
  'contentType',
  'byteLength',
  'sha256',
  'quarantineStatus',
  'executable',
])

export class RuntimeManagedWorkspaceAssetStoreError extends Error {
  readonly reasonCode: RuntimeManagedWorkspaceAssetStoreReasonCode

  constructor(reasonCode: RuntimeManagedWorkspaceAssetStoreReasonCode) {
    super('Managed workspace asset path is not available.')
    this.name = 'RuntimeManagedWorkspaceAssetStoreError'
    this.reasonCode = reasonCode
  }
}

export function createRuntimeManagedWorkspaceAssetStore(
  input: CreateRuntimeManagedWorkspaceAssetStoreInput,
): RuntimeManagedWorkspaceAssetStore {
  const workspaceRoot = normalizeWorkspaceRoot(input.workspaceRoot)
  const maxMetadataBytes = normalizeMaxMetadataBytes(input.maxMetadataBytes)

  function resolveWorkspaceFile(
    workspaceFile: string,
    kind: RuntimeManagedWorkspaceAssetStorePathKind,
    options: RuntimeManagedWorkspaceAssetStoreResolveOptions = {},
  ): RuntimeManagedWorkspaceAssetStoreResolvedPath {
    return resolveManagedWorkspaceFile({
      workspaceRoot,
      workspaceFile,
      kind,
      allowMissing: options.allowMissing ?? options.forWrite === true,
    })
  }

  const host: RuntimeManagedWorkspaceAssetStoreHost = {
    listMetadataFiles(area) {
      return listMetadataFiles({ workspaceRoot, area, maxMetadataBytes })
    },
    readMetadataFile(metadataFile) {
      const resolved = resolveWorkspaceFile(metadataFile, 'metadata')
      const stats = lstatSync(resolved.absolutePath)
      if (!stats.isFile() || stats.isSymbolicLink() || stats.size > maxMetadataBytes) {
        throw new RuntimeManagedWorkspaceAssetStoreError('managed_workspace_asset_store_path_forbidden')
      }
      return readFileSync(resolved.absolutePath, 'utf8')
    },
    assetExists(workspaceFile) {
      const resolved = resolveWorkspaceFile(workspaceFile, 'asset', { allowMissing: true })
      if (!existsSync(resolved.absolutePath)) return false
      const stats = lstatSync(resolved.absolutePath)
      if (stats.isSymbolicLink()) {
        throw new RuntimeManagedWorkspaceAssetStoreError('managed_workspace_asset_store_symlink_forbidden')
      }
      return stats.isFile()
    },
    writeTemporaryManifestFile(temporaryManifestFile, content) {
      const resolved = resolveWorkspaceFile(temporaryManifestFile, 'temporary-manifest', {
        forWrite: true,
      })
      const directory = path.dirname(resolved.absolutePath)
      assertNoSymlinkTraversal(workspaceRoot.realPath, directory, { allowMissing: true })
      mkdirSync(directory, { recursive: true })
      assertNoSymlinkTraversal(workspaceRoot.realPath, directory, { allowMissing: false })
      const existed = existsSync(resolved.absolutePath)
      const expectedStats = existed ? lstatSync(resolved.absolutePath) : null
      if (expectedStats?.isSymbolicLink()) {
        throw new RuntimeManagedWorkspaceAssetStoreError('managed_workspace_asset_store_symlink_forbidden')
      }
      if (expectedStats && !expectedStats.isFile()) {
        throw new RuntimeManagedWorkspaceAssetStoreError('managed_workspace_asset_store_path_forbidden')
      }
      let descriptor: number | undefined
      try {
        descriptor = openSync(resolved.absolutePath, existed ? 'r+' : 'wx')
        const openedStats = fstatSync(descriptor)
        if (
          !openedStats.isFile()
          || (expectedStats && (
            openedStats.dev !== expectedStats.dev
            || openedStats.ino !== expectedStats.ino
          ))
        ) {
          throw new RuntimeManagedWorkspaceAssetStoreError('managed_workspace_asset_store_path_forbidden')
        }
        ftruncateSync(descriptor, 0)
        writeFileSync(descriptor, content, { encoding: 'utf8' })
        fsyncSync(descriptor)
      } finally {
        if (descriptor !== undefined) {
          closeSync(descriptor)
        }
      }
    },
    flushTemporaryManifestFile(temporaryManifestFile) {
      const resolved = resolveWorkspaceFile(temporaryManifestFile, 'temporary-manifest')
      let descriptor: number | undefined
      try {
        const expectedStats = lstatSync(resolved.absolutePath)
        if (!expectedStats.isFile() || expectedStats.isSymbolicLink()) {
          throw new RuntimeManagedWorkspaceAssetStoreError('managed_workspace_asset_store_path_forbidden')
        }
        descriptor = openSync(resolved.absolutePath, 'r+')
        const openedStats = fstatSync(descriptor)
        if (
          !openedStats.isFile()
          || openedStats.dev !== expectedStats.dev
          || openedStats.ino !== expectedStats.ino
        ) {
          throw new RuntimeManagedWorkspaceAssetStoreError('managed_workspace_asset_store_path_forbidden')
        }
        fsyncSync(descriptor)
      } finally {
        if (descriptor !== undefined) {
          closeSync(descriptor)
        }
      }
    },
    renameManifestFile(temporaryManifestFile, manifestFile) {
      const temporary = resolveWorkspaceFile(temporaryManifestFile, 'temporary-manifest')
      const manifest = resolveWorkspaceFile(manifestFile, 'manifest', { forWrite: true })
      if (temporary.area !== manifest.area) {
        throw new RuntimeManagedWorkspaceAssetStoreError('managed_workspace_asset_store_path_forbidden')
      }
      const temporaryStats = lstatSync(temporary.absolutePath)
      if (!temporaryStats.isFile() || temporaryStats.isSymbolicLink()) {
        throw new RuntimeManagedWorkspaceAssetStoreError('managed_workspace_asset_store_path_forbidden')
      }
      if (existsSync(manifest.absolutePath)) {
        const manifestStats = lstatSync(manifest.absolutePath)
        if (manifestStats.isSymbolicLink()) {
          throw new RuntimeManagedWorkspaceAssetStoreError('managed_workspace_asset_store_symlink_forbidden')
        }
        if (!manifestStats.isFile()) {
          throw new RuntimeManagedWorkspaceAssetStoreError('managed_workspace_asset_store_path_forbidden')
        }
      }
      renameSync(temporary.absolutePath, manifest.absolutePath)
    },
  }

  return {
    workspaceRoot: workspaceRoot.path,
    workspaceRootRealPath: workspaceRoot.realPath,
    host,
    resolveWorkspaceFile,
  }
}

export async function rebuildRuntimeManagedWorkspaceAssetManifest(
  input: RebuildRuntimeManagedWorkspaceAssetManifestInput,
): Promise<RuntimeManagedWorkspaceAssetManifestRebuildResult> {
  const area = normalizeRebuildArea(input.area)
  if (!area) {
    return failRebuild(
      'managed_workspace_asset_store_area_invalid',
      'Managed workspace asset manifest rebuild must target the downloads or imports area.',
    )
  }

  try {
    const generatedAt = normalizeRebuildDate(input.generatedAt)
    const store = createRuntimeManagedWorkspaceAssetStore(input)
    const records = await collectManifestRecords(store.host, area, generatedAt)
    const write = await writeRuntimeManagedWorkspaceAssetManifest({
      area,
      generatedAt,
      temporaryToken: input.temporaryToken,
      records,
      host: store.host,
    })
    if (!write.ok) {
      return failRebuild(write.reasonCode, write.safeSummary, write.nextAllowedActions)
    }
    return {
      ok: true,
      status: 'rebuilt',
      area,
      generatedAt,
      manifestFile: write.manifestFile,
      temporaryManifestFile: write.temporaryManifestFile,
      byteLength: write.byteLength,
      sourceRecordCount: write.manifest.sourceRecordCount,
      healthCounts: write.manifest.healthCounts,
      manifest: write.manifest,
    }
  } catch {
    return failRebuild(
      'managed_workspace_asset_manifest_rebuild_failed',
      'Managed workspace asset manifest could not be rebuilt safely.',
    )
  }
}

export async function listRuntimeManagedWorkspaceAssets(
  input: ListRuntimeManagedWorkspaceAssetsInput,
): Promise<RuntimeManagedWorkspaceAssetListResult> {
  const area = normalizeRebuildArea(input.area)
  if (!area) {
    return failList(
      'managed_workspace_asset_store_area_invalid',
      'Managed workspace asset listing must target the downloads or imports area.',
    )
  }

  try {
    const listedAt = normalizeRebuildDate(input.listedAt)
    const store = createRuntimeManagedWorkspaceAssetStore(input)
    const records = await collectManifestRecords(store.host, area, listedAt)
    const currentIndex = buildRuntimeManagedWorkspaceAssetIndex({
      indexedAt: listedAt,
      records,
    })
    const maxMetadataBytes = normalizeMaxMetadataBytes(input.maxMetadataBytes)
    const manifest = readManifestCache(store, area, maxMetadataBytes)
    if (manifest && manifestMatchesCurrentIndex(manifest, currentIndex)) {
      return {
        ok: true,
        status: 'listed',
        area,
        source: 'manifest',
        listedAt,
        manifestFile: `${MANAGED_ROOT}/${area}/${MANIFEST_FILENAME}`,
        generatedAt: manifest.generatedAt,
        sourceRecordCount: manifest.sourceRecordCount,
        healthCounts: manifest.healthCounts,
        entries: manifest.entries,
      }
    }

    const write = await writeRuntimeManagedWorkspaceAssetManifest({
      area,
      generatedAt: listedAt,
      temporaryToken: input.temporaryToken,
      records,
      host: store.host,
    })
    if (!write.ok) {
      return failList(write.reasonCode, write.safeSummary, write.nextAllowedActions)
    }
    return {
      ok: true,
      status: 'listed',
      area,
      source: 'rebuilt',
      listedAt,
      manifestFile: write.manifestFile,
      generatedAt: write.manifest.generatedAt,
      sourceRecordCount: write.manifest.sourceRecordCount,
      healthCounts: write.manifest.healthCounts,
      entries: write.manifest.entries,
    }
  } catch {
    return failList(
      'managed_workspace_asset_list_failed',
      'Managed workspace assets could not be listed safely.',
    )
  }
}

export async function writeRuntimeManagedWorkspaceDownloadedAsset(
  input: WriteRuntimeManagedWorkspaceDownloadedAssetInput,
): Promise<RuntimeManagedWorkspaceAssetWriteResult> {
  const area = normalizeRebuildArea(input.area)
  if (!area) {
    return failAssetWrite(
      'managed_workspace_asset_store_area_invalid',
      'Managed workspace asset writes must target the downloads or imports area.',
    )
  }

  const content = normalizeAssetContent(input.content)
  if (!content) {
    return failAssetWrite(
      'managed_workspace_asset_write_content_invalid',
      'Managed workspace asset content must be bytes supplied by a host observation.',
    )
  }

  const maxBytes = normalizeMaxAssetBytes(input.maxBytes)
  if (content.byteLength > maxBytes) {
    return failAssetWrite(
      'managed_workspace_asset_write_content_too_large',
      'Managed workspace asset content exceeds the configured byte limit.',
    )
  }

  const byteLength = content.byteLength
  const sha256 = createHash('sha256').update(content).digest('hex')
  let temporaryAssetFile: string | undefined
  let temporaryMetadataFile: string | undefined
  let finalMetadataFile: string | undefined
  let finalSidecarCreated = false
  let finalAssetCreated = false

  try {
    const fetchedAt = normalizeRebuildDate(input.fetchedAt)
    const store = createRuntimeManagedWorkspaceAssetStore(input)
    const existingWorkspaceFiles = await collectExistingPlannedWorkspaceFiles(store.host, area, fetchedAt)
    const planDecision = createRuntimeManagedWorkspaceAssetPlan({
      area,
      originalFilename: input.originalFilename,
      sourceUrl: input.sourceUrl,
      sourceId: input.sourceId,
      producingTool: input.producingTool,
      fetchedAt,
      contentType: input.contentType,
      byteLength,
      sha256,
      existingWorkspaceFiles,
    })
    if (!planDecision.ok) {
      return failAssetWrite(planDecision.reasonCode, planDecision.safeSummary, planDecision.nextAllowedActions)
    }

    const plan = planDecision.plan
    const token = normalizeTemporaryToken(input.temporaryToken) ??
      createHash('sha256').update(`${plan.assetId}:${sha256}`).digest('hex').slice(0, 16)
    const dateDirectory = plan.workspaceFile.split('/').slice(0, 3).join('/')
    temporaryAssetFile = `${dateDirectory}/.asset.${token}.tmp`
    temporaryMetadataFile = `${dateDirectory}/.metadata.${token}.tmp`

    const temporaryAsset = store.resolveWorkspaceFile(temporaryAssetFile, 'temporary-asset', { forWrite: true })
    const temporaryMetadata = store.resolveWorkspaceFile(temporaryMetadataFile, 'temporary-metadata', { forWrite: true })
    const finalAsset = store.resolveWorkspaceFile(plan.workspaceFile, 'asset', { forWrite: true })
    finalMetadataFile = plan.metadataFile
    const finalMetadata = store.resolveWorkspaceFile(plan.metadataFile, 'metadata', { forWrite: true })
    if (
      temporaryAsset.area !== area ||
      temporaryMetadata.area !== area ||
      finalAsset.area !== area ||
      finalMetadata.area !== area
    ) {
      throw new RuntimeManagedWorkspaceAssetStoreError('managed_workspace_asset_store_path_forbidden')
    }

    const directory = path.dirname(finalAsset.absolutePath)
    assertNoSymlinkTraversal(store.workspaceRootRealPath, directory, { allowMissing: true })
    mkdirSync(directory, { recursive: true })
    assertNoSymlinkTraversal(store.workspaceRootRealPath, directory, { allowMissing: false })

    ensureManagedTargetDoesNotExist(temporaryAsset.absolutePath)
    ensureManagedTargetDoesNotExist(temporaryMetadata.absolutePath)
    ensureManagedTargetDoesNotExist(finalAsset.absolutePath)
    ensureManagedTargetDoesNotExist(finalMetadata.absolutePath)

    writeFileSync(temporaryAsset.absolutePath, content, { flag: 'wx' })
    fsyncFile(temporaryAsset.absolutePath)
    const writtenStats = lstatSync(temporaryAsset.absolutePath)
    if (!writtenStats.isFile() || writtenStats.isSymbolicLink() || writtenStats.size !== byteLength) {
      throw new RuntimeManagedWorkspaceAssetStoreError('managed_workspace_asset_store_path_forbidden')
    }

    const metadataContent = `${JSON.stringify(plan.metadata, null, 2)}\n`
    writeFileSync(temporaryMetadata.absolutePath, metadataContent, { encoding: 'utf8', flag: 'wx' })
    fsyncFile(temporaryMetadata.absolutePath)
    const metadataStats = lstatSync(temporaryMetadata.absolutePath)
    if (!metadataStats.isFile() || metadataStats.isSymbolicLink()) {
      throw new RuntimeManagedWorkspaceAssetStoreError('managed_workspace_asset_store_path_forbidden')
    }

    publishManagedFileNoReplace(temporaryMetadata.absolutePath, finalMetadata.absolutePath)
    finalSidecarCreated = true
    input.testHooks?.beforeFinalAssetPublish?.()
    publishManagedFileNoReplace(temporaryAsset.absolutePath, finalAsset.absolutePath)
    finalAssetCreated = true
    cleanupManagedPublishedTemp(temporaryMetadata.absolutePath)
    temporaryMetadataFile = undefined
    cleanupManagedPublishedTemp(temporaryAsset.absolutePath)
    temporaryAssetFile = undefined

    const manifest = await rebuildRuntimeManagedWorkspaceAssetManifest({
      workspaceRoot: input.workspaceRoot,
      area,
      generatedAt: fetchedAt,
      temporaryToken: input.manifestTemporaryToken,
      maxMetadataBytes: input.maxMetadataBytes,
    })

    return {
      ok: true,
      status: 'written',
      area,
      projection: plan.projection,
      workspaceFile: plan.workspaceFile,
      byteLength,
      sha256,
      manifestRebuild: manifest.ok
        ? {
            status: 'rebuilt',
            sourceRecordCount: manifest.sourceRecordCount,
            healthCounts: manifest.healthCounts,
          }
        : {
            status: 'failed',
            reasonCode: manifest.reasonCode,
            safeSummary: manifest.safeSummary,
          },
    }
  } catch {
    if (temporaryAssetFile || temporaryMetadataFile || finalSidecarCreated) {
      try {
        const store = createRuntimeManagedWorkspaceAssetStore(input)
        if (finalSidecarCreated && !finalAssetCreated && finalMetadataFile) {
          cleanupManagedFinalIfLinkedToTemp(store, finalMetadataFile, 'metadata', temporaryMetadataFile, 'temporary-metadata')
        }
        if (temporaryAssetFile) {
          cleanupManagedTempFile(store, temporaryAssetFile, 'temporary-asset')
        }
        if (temporaryMetadataFile) {
          cleanupManagedTempFile(store, temporaryMetadataFile, 'temporary-metadata')
        }
      } catch {
        // Best effort cleanup only; never expose host errors.
      }
    }
    return failAssetWrite(
      'managed_workspace_asset_write_failed',
      'Managed workspace asset could not be written safely.',
    )
  }
}

async function collectManifestRecords(
  host: RuntimeManagedWorkspaceAssetStoreHost,
  area: RuntimeManagedWorkspaceAssetArea,
  indexedAt: string,
): Promise<RuntimeManagedWorkspaceAssetIndexRecordInput[]> {
  const metadataFiles = Array.from(await host.listMetadataFiles(area))
  const records: RuntimeManagedWorkspaceAssetIndexRecordInput[] = []
  for (const candidate of metadataFiles) {
    records.push(await collectManifestRecord(host, candidate, indexedAt))
  }
  return records
}

async function collectExistingPlannedWorkspaceFiles(
  host: RuntimeManagedWorkspaceAssetStoreHost,
  area: RuntimeManagedWorkspaceAssetArea,
  indexedAt: string,
): Promise<string[]> {
  const output: string[] = []
  const metadataFiles = Array.from(await host.listMetadataFiles(area))
  for (const candidate of metadataFiles) {
    if (typeof candidate !== 'string') continue
    try {
      const parsed = parseMetadata(await host.readMetadataFile(candidate))
      if (!isRecord(parsed) || parsed.metadataFile !== candidate) continue
      const preflight = buildRuntimeManagedWorkspaceAssetIndex({
        indexedAt,
        records: [{ metadata: parsed, sidecarExists: true }],
      })
      const workspaceFile = preflight.entries[0]?.projection?.workspaceFile
      if (workspaceFile) {
        output.push(workspaceFile, `${workspaceFile}${METADATA_SUFFIX}`)
      }
    } catch {
      // Invalid sidecars do not reserve future filenames.
    }
  }
  return output
}

async function collectManifestRecord(
  host: RuntimeManagedWorkspaceAssetStoreHost,
  candidate: unknown,
  indexedAt: string,
): Promise<RuntimeManagedWorkspaceAssetIndexRecordInput> {
  if (typeof candidate !== 'string') {
    return invalidManifestRecord(indexedAt)
  }
  try {
    const parsed = parseMetadata(await host.readMetadataFile(candidate))
    if (!isRecord(parsed) || parsed.metadataFile !== candidate) {
      return invalidManifestRecord(indexedAt)
    }
    const preflight = buildRuntimeManagedWorkspaceAssetIndex({
      indexedAt,
      records: [{ metadata: parsed, sidecarExists: true }],
    })
    const workspaceFile = preflight.entries[0]?.projection?.workspaceFile
    if (!workspaceFile) {
      return invalidManifestRecord(indexedAt)
    }
    const assetExists = host.assetExists
      ? await host.assetExists(workspaceFile)
      : undefined
    return {
      metadata: parsed,
      indexedAt,
      sidecarExists: true,
      ...(assetExists !== undefined ? { assetExists } : {}),
    }
  } catch {
    return invalidManifestRecord(indexedAt)
  }
}

function invalidManifestRecord(indexedAt: string): RuntimeManagedWorkspaceAssetIndexRecordInput {
  return { indexedAt }
}

function normalizeAssetContent(value: unknown): Buffer | null {
  if (Buffer.isBuffer(value)) {
    return Buffer.from(value)
  }
  if (value instanceof Uint8Array) {
    return Buffer.from(value)
  }
  if (value instanceof ArrayBuffer) {
    return Buffer.from(new Uint8Array(value))
  }
  return null
}

function normalizeMaxAssetBytes(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
    ? value
    : DEFAULT_MAX_ASSET_BYTES
}

function normalizeTemporaryToken(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const token = value.trim().toLowerCase()
  return TEMPORARY_TOKEN_RE.test(token) ? token : undefined
}

function fsyncFile(absolutePath: string): void {
  let descriptor: number | undefined
  try {
    descriptor = openSync(absolutePath, 'r+')
    fsyncSync(descriptor)
  } finally {
    if (descriptor !== undefined) {
      closeSync(descriptor)
    }
  }
}

function ensureManagedTargetDoesNotExist(absolutePath: string): void {
  if (!existsSync(absolutePath)) return
  const stats = lstatSync(absolutePath)
  if (stats.isSymbolicLink()) {
    throw new RuntimeManagedWorkspaceAssetStoreError('managed_workspace_asset_store_symlink_forbidden')
  }
  throw new RuntimeManagedWorkspaceAssetStoreError('managed_workspace_asset_store_path_forbidden')
}

function publishManagedFileNoReplace(temporaryAbsolutePath: string, finalAbsolutePath: string): void {
  const temporaryStats = lstatSync(temporaryAbsolutePath)
  if (!temporaryStats.isFile() || temporaryStats.isSymbolicLink()) {
    throw new RuntimeManagedWorkspaceAssetStoreError('managed_workspace_asset_store_path_forbidden')
  }
  linkSync(temporaryAbsolutePath, finalAbsolutePath)
}

function cleanupManagedPublishedTemp(temporaryAbsolutePath: string): void {
  try {
    const temporaryStats = lstatSync(temporaryAbsolutePath)
    if (temporaryStats.isFile() && !temporaryStats.isSymbolicLink()) {
      unlinkSync(temporaryAbsolutePath)
    }
  } catch {
    // Published temp cleanup is best effort; final asset/sidecar already exist.
  }
}

function cleanupManagedTempFile(
  store: RuntimeManagedWorkspaceAssetStore,
  workspaceFile: string,
  kind: RuntimeManagedWorkspaceAssetStorePathKind,
): void {
  const resolved = store.resolveWorkspaceFile(workspaceFile, kind, { allowMissing: true })
  if (!existsSync(resolved.absolutePath)) return
  const stats = lstatSync(resolved.absolutePath)
  if (stats.isFile() && !stats.isSymbolicLink()) {
    unlinkSync(resolved.absolutePath)
  }
}

function cleanupManagedFinalIfLinkedToTemp(
  store: RuntimeManagedWorkspaceAssetStore,
  finalWorkspaceFile: string,
  finalKind: RuntimeManagedWorkspaceAssetStorePathKind,
  temporaryWorkspaceFile: string | undefined,
  temporaryKind: RuntimeManagedWorkspaceAssetStorePathKind,
): void {
  if (!temporaryWorkspaceFile) return
  const temporary = store.resolveWorkspaceFile(temporaryWorkspaceFile, temporaryKind, { allowMissing: true })
  const final = store.resolveWorkspaceFile(finalWorkspaceFile, finalKind, { allowMissing: true })
  if (!existsSync(temporary.absolutePath) || !existsSync(final.absolutePath)) return
  const temporaryStats = lstatSync(temporary.absolutePath)
  const finalStats = lstatSync(final.absolutePath)
  if (
    temporaryStats.isFile() &&
    finalStats.isFile() &&
    !temporaryStats.isSymbolicLink() &&
    !finalStats.isSymbolicLink() &&
    temporaryStats.dev === finalStats.dev &&
    temporaryStats.ino === finalStats.ino
  ) {
    unlinkSync(final.absolutePath)
  }
}

function readManifestCache(
  store: RuntimeManagedWorkspaceAssetStore,
  area: RuntimeManagedWorkspaceAssetArea,
  maxMetadataBytes: number = DEFAULT_MAX_METADATA_BYTES,
): RuntimeManagedWorkspaceAssetManifest | null {
  try {
    const manifestFile = `${MANAGED_ROOT}/${area}/${MANIFEST_FILENAME}`
    const resolved = store.resolveWorkspaceFile(manifestFile, 'manifest', { allowMissing: true })
    if (!existsSync(resolved.absolutePath)) return null
    const stats = lstatSync(resolved.absolutePath)
    if (!stats.isFile() || stats.isSymbolicLink() || stats.size > maxMetadataBytes) {
      return null
    }
    const raw = readFileSync(resolved.absolutePath, 'utf8')
    return sanitizeManifest(JSON.parse(raw.startsWith('\uFEFF') ? raw.slice(1) : raw), area, store)
  } catch {
    return null
  }
}

function sanitizeManifest(
  value: unknown,
  area: RuntimeManagedWorkspaceAssetArea,
  store: RuntimeManagedWorkspaceAssetStore,
): RuntimeManagedWorkspaceAssetManifest | null {
  if (!isRecord(value)) return null
  if (!hasOnlyKeys(value, MANIFEST_KEYS)) return null
  if (
    value.schemaVersion !== RUNTIME_MANAGED_WORKSPACE_ASSET_MANIFEST_VERSION ||
    value.assetPolicyVersion !== RUNTIME_MANAGED_WORKSPACE_ASSET_POLICY_VERSION ||
    value.status !== 'manifest' ||
    value.area !== area
  ) {
    return null
  }
  const generatedAt = normalizeManifestDate(value.generatedAt)
  const sourceIndexedAt = normalizeManifestDate(value.sourceIndexedAt)
  const sourceRecordCount = normalizeNonNegativeInteger(value.sourceRecordCount)
  const healthCounts = sanitizeManifestHealthCounts(value.healthCounts)
  if (!generatedAt || !sourceIndexedAt || sourceRecordCount === null || !healthCounts) {
    return null
  }
  if (!Array.isArray(value.entries) || value.entries.length !== sourceRecordCount) {
    return null
  }
  const entries: RuntimeManagedWorkspaceAssetIndexEntry[] = []
  for (const entry of value.entries) {
    const sanitized = sanitizeManifestEntry(entry, area, store)
    if (!sanitized) return null
    entries.push(sanitized)
  }
  return {
    schemaVersion: RUNTIME_MANAGED_WORKSPACE_ASSET_MANIFEST_VERSION,
    assetPolicyVersion: RUNTIME_MANAGED_WORKSPACE_ASSET_POLICY_VERSION,
    status: 'manifest',
    area,
    generatedAt,
    sourceIndexedAt,
    sourceRecordCount,
    healthCounts,
    entries,
  }
}

function sanitizeManifestEntry(
  value: unknown,
  area: RuntimeManagedWorkspaceAssetArea,
  store: RuntimeManagedWorkspaceAssetStore,
): RuntimeManagedWorkspaceAssetIndexEntry | null {
  if (!isRecord(value)) return null
  if (!hasOnlyKeys(value, MANIFEST_ENTRY_KEYS)) return null
  const indexHealth = sanitizeIndexHealth(value.indexHealth)
  const indexedAt = normalizeManifestDate(value.indexedAt)
  if (!indexHealth || !indexedAt) return null
  const projection = value.projection === undefined
    ? undefined
    : sanitizeManifestProjection(value.projection, area, store)
  if (value.projection !== undefined && !projection) return null
  const reasonCode = sanitizeIndexReasonCode(value.reasonCode)
  const safeSummary = sanitizeBoundedText(value.safeSummary)
  return {
    indexHealth,
    indexedAt,
    ...(projection ? { projection } : {}),
    ...(reasonCode ? { reasonCode } : {}),
    ...(safeSummary ? { safeSummary } : {}),
  }
}

function sanitizeManifestProjection(
  value: unknown,
  area: RuntimeManagedWorkspaceAssetArea,
  store: RuntimeManagedWorkspaceAssetStore,
): RuntimeManagedWorkspaceAssetProjection | null {
  if (!isRecord(value) || value.area !== area || value.executable !== false || value.quarantineStatus !== 'quarantined') {
    return null
  }
  if (!hasOnlyKeys(value, MANIFEST_PROJECTION_KEYS)) return null
  const assetId = sanitizeBoundedText(value.assetId, 128)
  const workspaceFile = sanitizeBoundedText(value.workspaceFile, 240)
  const filename = sanitizeBoundedText(value.filename, 120)
  const producingTool = sanitizeBoundedText(value.producingTool, 80)
  const fetchedAt = normalizeManifestDate(value.fetchedAt)
  if (!assetId || !assetId.startsWith(`managed-asset:${area}:`) || !workspaceFile || !filename || !producingTool || !fetchedAt) {
    return null
  }
  const resolved = store.resolveWorkspaceFile(workspaceFile, 'asset', { allowMissing: true })
  if (resolved.area !== area) return null
  if (filename !== path.basename(workspaceFile)) return null
  const originalFilename = sanitizeBoundedText(value.originalFilename, 120)
  const sourceUrl = sanitizeManifestSourceUrl(value.sourceUrl)
  if (value.sourceUrl !== undefined && !sourceUrl) return null
  const sourceId = sanitizeManifestSourceId(value.sourceId)
  if (value.sourceId !== undefined && !sourceId) return null
  const contentType = sanitizeContentType(value.contentType)
  if (value.contentType !== undefined && !contentType) return null
  const byteLength = value.byteLength === undefined
    ? undefined
    : normalizeNonNegativeInteger(value.byteLength)
  if (byteLength === null) return null
  const sha256 = sanitizeSha256(value.sha256)
  if (value.sha256 !== undefined && !sha256) return null
  return {
    assetId,
    area,
    workspaceFile,
    filename,
    ...(originalFilename ? { originalFilename } : {}),
    ...(sourceUrl ? { sourceUrl } : {}),
    ...(value.sourceUrlRedacted === true ? { sourceUrlRedacted: true } : {}),
    ...(sourceId ? { sourceId } : {}),
    producingTool,
    fetchedAt,
    ...(contentType ? { contentType } : {}),
    ...(byteLength !== undefined ? { byteLength } : {}),
    ...(sha256 ? { sha256 } : {}),
    quarantineStatus: 'quarantined',
    executable: false,
  }
}

function manifestMatchesCurrentIndex(
  manifest: RuntimeManagedWorkspaceAssetManifest,
  index: RuntimeManagedWorkspaceAssetIndex,
): boolean {
  if (manifest.sourceRecordCount !== index.total) return false
  if (!sameHealthCounts(manifest.healthCounts, index.entries)) return false
  return JSON.stringify(stripEntryDates(manifest.entries)) === JSON.stringify(stripEntryDates(index.entries))
}

function listMetadataFiles(input: {
  workspaceRoot: NormalizedWorkspaceRoot
  area: RuntimeManagedWorkspaceAssetArea
  maxMetadataBytes: number
}): string[] {
  if (!isManagedArea(input.area)) {
    throw new RuntimeManagedWorkspaceAssetStoreError('managed_workspace_asset_store_area_invalid')
  }
  const areaDirectory = resolveManagedWorkspaceFile({
    workspaceRoot: input.workspaceRoot,
    workspaceFile: `${MANAGED_ROOT}/${input.area}`,
    kind: 'area-directory',
    allowMissing: true,
  })
  if (!existsSync(areaDirectory.absolutePath)) return []
  const areaStats = lstatSync(areaDirectory.absolutePath)
  if (!areaStats.isDirectory() || areaStats.isSymbolicLink()) {
    throw new RuntimeManagedWorkspaceAssetStoreError('managed_workspace_asset_store_path_forbidden')
  }

  const metadataFiles: string[] = []
  for (const dateEntry of readdirSync(areaDirectory.absolutePath, { withFileTypes: true })) {
    if (!dateEntry.isDirectory() || dateEntry.isSymbolicLink() || !DATE_RE.test(dateEntry.name)) {
      continue
    }
    const dateDirectory = `${MANAGED_ROOT}/${input.area}/${dateEntry.name}`
    const resolvedDateDirectory = resolveManagedWorkspaceFile({
      workspaceRoot: input.workspaceRoot,
      workspaceFile: dateDirectory,
      kind: 'date-directory',
    })
    for (const fileEntry of readdirSync(resolvedDateDirectory.absolutePath, { withFileTypes: true })) {
      if (!fileEntry.isFile() || fileEntry.isSymbolicLink() || !fileEntry.name.endsWith(METADATA_SUFFIX)) {
        continue
      }
      const metadataFile = `${dateDirectory}/${fileEntry.name}`
      const resolvedMetadata = resolveManagedWorkspaceFile({
        workspaceRoot: input.workspaceRoot,
        workspaceFile: metadataFile,
        kind: 'metadata',
      })
      const metadataStats = statSync(resolvedMetadata.absolutePath)
      if (metadataStats.size <= input.maxMetadataBytes) {
        metadataFiles.push(metadataFile)
      }
    }
  }
  return metadataFiles.sort()
}

function resolveManagedWorkspaceFile(input: {
  workspaceRoot: NormalizedWorkspaceRoot
  workspaceFile: string
  kind: RuntimeManagedWorkspaceAssetStorePathKind
  allowMissing?: boolean
}): RuntimeManagedWorkspaceAssetStoreResolvedPath {
  const normalized = normalizeWorkspaceFile(input.workspaceFile, input.kind)
  const absolutePath = path.resolve(input.workspaceRoot.realPath, ...normalized.parts)
  if (!isPathInside(input.workspaceRoot.realPath, absolutePath)) {
    throw new RuntimeManagedWorkspaceAssetStoreError('managed_workspace_asset_store_path_forbidden')
  }
  assertNoSymlinkTraversal(input.workspaceRoot.realPath, absolutePath, {
    allowMissing: input.allowMissing === true,
  })
  return {
    area: normalized.area,
    workspaceFile: normalized.workspaceFile,
    absolutePath,
  }
}

interface NormalizedWorkspaceRoot {
  path: string
  realPath: string
}

function normalizeWorkspaceRoot(workspaceRoot: string): NormalizedWorkspaceRoot {
  if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) {
    throw new RuntimeManagedWorkspaceAssetStoreError('managed_workspace_asset_store_workspace_invalid')
  }
  const resolved = path.resolve(workspaceRoot)
  let realPath: string
  let stats: ReturnType<typeof statSync>
  try {
    realPath = realpathSync.native(resolved)
    stats = statSync(realPath)
  } catch {
    throw new RuntimeManagedWorkspaceAssetStoreError('managed_workspace_asset_store_workspace_invalid')
  }
  if (!stats.isDirectory()) {
    throw new RuntimeManagedWorkspaceAssetStoreError('managed_workspace_asset_store_workspace_invalid')
  }
  return {
    path: resolved,
    realPath,
  }
}

function normalizeWorkspaceFile(
  workspaceFile: string,
  kind: RuntimeManagedWorkspaceAssetStorePathKind,
): NormalizedWorkspaceFile {
  if (typeof workspaceFile !== 'string' || !workspaceFile.trim() || workspaceFile !== workspaceFile.trim()) {
    throw new RuntimeManagedWorkspaceAssetStoreError('managed_workspace_asset_store_path_invalid')
  }
  if (workspaceFile.includes('\\') || isLikelyAbsolutePath(workspaceFile)) {
    throw new RuntimeManagedWorkspaceAssetStoreError('managed_workspace_asset_store_path_invalid')
  }
  const parts = workspaceFile.split('/')
  if (parts.some((part) => !part || part === '.' || part === '..')) {
    throw new RuntimeManagedWorkspaceAssetStoreError('managed_workspace_asset_store_path_invalid')
  }
  if (parts[0] !== MANAGED_ROOT || !isManagedArea(parts[1])) {
    throw new RuntimeManagedWorkspaceAssetStoreError('managed_workspace_asset_store_path_forbidden')
  }

  const normalized = {
    area: parts[1],
    workspaceFile,
    parts,
  }

  if (!matchesKind(normalized, kind)) {
    throw new RuntimeManagedWorkspaceAssetStoreError('managed_workspace_asset_store_path_forbidden')
  }
  return normalized
}

function matchesKind(
  normalized: NormalizedWorkspaceFile,
  kind: RuntimeManagedWorkspaceAssetStorePathKind,
): boolean {
  const [, , date, filename] = normalized.parts
  switch (kind) {
    case 'area-directory':
      return normalized.parts.length === 2
    case 'date-directory':
      return normalized.parts.length === 3 && DATE_RE.test(date ?? '')
    case 'asset':
      return (
        normalized.parts.length === 4 &&
        DATE_RE.test(date ?? '') &&
        Boolean(filename) &&
        !filename.endsWith(METADATA_SUFFIX)
      )
    case 'metadata':
      return (
        normalized.parts.length === 4 &&
        DATE_RE.test(date ?? '') &&
        Boolean(filename) &&
        filename.endsWith(METADATA_SUFFIX)
      )
    case 'manifest':
      return normalized.parts.length === 3 && normalized.parts[2] === MANIFEST_FILENAME
    case 'temporary-manifest':
      return normalized.parts.length === 3 && TEMP_MANIFEST_RE.test(normalized.parts[2] ?? '')
    case 'temporary-asset':
      return normalized.parts.length === 4 && DATE_RE.test(date ?? '') && TEMP_ASSET_FILE_RE.test(filename ?? '')
    case 'temporary-metadata':
      return normalized.parts.length === 4 && DATE_RE.test(date ?? '') && TEMP_METADATA_FILE_RE.test(filename ?? '')
  }
}

function assertNoSymlinkTraversal(
  workspaceRootRealPath: string,
  absolutePath: string,
  options: { allowMissing: boolean },
): void {
  if (!isPathInside(workspaceRootRealPath, absolutePath)) {
    throw new RuntimeManagedWorkspaceAssetStoreError('managed_workspace_asset_store_path_forbidden')
  }

  const relative = path.relative(workspaceRootRealPath, absolutePath)
  if (!relative) return
  const segments = relative.split(path.sep).filter(Boolean)
  let cursor = workspaceRootRealPath
  for (let index = 0; index < segments.length; index += 1) {
    cursor = path.join(cursor, segments[index]!)
    if (!existsSync(cursor)) {
      if (options.allowMissing) return
      throw new RuntimeManagedWorkspaceAssetStoreError('managed_workspace_asset_store_path_forbidden')
    }
    const stats = lstatSync(cursor)
    if (stats.isSymbolicLink()) {
      throw new RuntimeManagedWorkspaceAssetStoreError('managed_workspace_asset_store_symlink_forbidden')
    }
    const realPath = realpathSync.native(cursor)
    if (!isPathInside(workspaceRootRealPath, realPath)) {
      throw new RuntimeManagedWorkspaceAssetStoreError('managed_workspace_asset_store_path_forbidden')
    }
  }
}

function normalizeMaxMetadataBytes(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
    ? value
    : DEFAULT_MAX_METADATA_BYTES
}

function sanitizeIndexHealth(value: unknown): RuntimeManagedWorkspaceAssetIndexEntry['indexHealth'] | null {
  return value === 'ok' ||
    value === 'missingAsset' ||
    value === 'missingSidecar' ||
    value === 'metadataInvalid'
    ? value
    : null
}

function sanitizeIndexReasonCode(value: unknown): RuntimeManagedWorkspaceAssetIndexReasonCode | undefined {
  return value === 'managed_workspace_asset_index_missing_asset' ||
    value === 'managed_workspace_asset_index_missing_sidecar' ||
    value === 'managed_workspace_asset_index_metadata_invalid'
    ? value
    : undefined
}

function sanitizeManifestHealthCounts(value: unknown): RuntimeManagedWorkspaceAssetManifest['healthCounts'] | null {
  if (!isRecord(value)) return null
  if (!hasOnlyKeys(value, MANIFEST_HEALTH_KEYS)) return null
  const ok = normalizeNonNegativeInteger(value.ok)
  const missingAsset = normalizeNonNegativeInteger(value.missingAsset)
  const missingSidecar = normalizeNonNegativeInteger(value.missingSidecar)
  const metadataInvalid = normalizeNonNegativeInteger(value.metadataInvalid)
  if (ok === null || missingAsset === null || missingSidecar === null || metadataInvalid === null) {
    return null
  }
  return { ok, missingAsset, missingSidecar, metadataInvalid }
}

function normalizeNonNegativeInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null
}

function normalizeManifestDate(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const date = new Date(value)
  return Number.isFinite(date.getTime()) && date.toISOString() === value ? value : null
}

function sanitizeBoundedText(value: unknown, maxLength = 240): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !value || value.length > maxLength) return undefined
  if (looksSecret(value) || isLikelyAbsolutePath(value) || value.includes('\\')) return undefined
  return value
}

function sanitizeManifestSourceUrl(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !value || looksSecret(value)) return undefined
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    if (url.username || url.password || url.search || url.hash) return undefined
    if (looksSecret(decodeURIComponent(url.pathname))) return undefined
    return url.toString()
  } catch {
    return undefined
  }
}

function sanitizeManifestSourceId(value: unknown): string | undefined {
  const sourceId = sanitizeBoundedText(value, 200)
  if (!sourceId || /(^|[/.-])(?:\.env|\.ssh|\.hongbaoshu|id_rsa|known_hosts)(?:$|[/.-])/i.test(sourceId)) {
    return undefined
  }
  return sourceId
}

function sanitizeContentType(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length > 120 || looksSecret(value) || /[\r\n]/.test(value)) {
    return undefined
  }
  return value
}

function sanitizeSha256(value: unknown): string | undefined {
  if (value === undefined) return undefined
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) ? value : undefined
}

function sameHealthCounts(
  counts: RuntimeManagedWorkspaceAssetManifest['healthCounts'],
  entries: RuntimeManagedWorkspaceAssetIndexEntry[],
): boolean {
  const actual = {
    ok: 0,
    missingAsset: 0,
    missingSidecar: 0,
    metadataInvalid: 0,
  }
  for (const entry of entries) {
    actual[entry.indexHealth] += 1
  }
  return counts.ok === actual.ok &&
    counts.missingAsset === actual.missingAsset &&
    counts.missingSidecar === actual.missingSidecar &&
    counts.metadataInvalid === actual.metadataInvalid
}

function stripEntryDates(entries: RuntimeManagedWorkspaceAssetIndexEntry[]): Array<Omit<RuntimeManagedWorkspaceAssetIndexEntry, 'indexedAt'>> {
  return entries.map((entry) => {
    const { indexedAt: _indexedAt, ...rest } = entry
    return rest
  })
}

function looksSecret(value: string): boolean {
  return /(?:\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|secret|password|passwd|authorization|cookie|session(?:id)?|private[_-]?key)\b\s*[:=]|secret[_-][a-z0-9_-]{6,}|bearer\s+[a-z0-9._~+/-]+=*|token=|sk-[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9_]{8,}|AKIA[A-Z0-9]{12,}|-----begin [a-z ]*private key-----)/i.test(value)
}

function normalizeRebuildArea(value: unknown): RuntimeManagedWorkspaceAssetArea | undefined {
  return isManagedArea(value) ? value : undefined
}

function normalizeRebuildDate(value: unknown): string {
  const date = typeof value === 'string' || value instanceof Date ? new Date(value) : new Date()
  if (!Number.isFinite(date.getTime())) {
    return new Date().toISOString()
  }
  return date.toISOString()
}

function parseMetadata(value: unknown): unknown {
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value.startsWith('\uFEFF') ? value.slice(1) : value)
  } catch {
    return undefined
  }
}

function failRebuild(
  reasonCode: RuntimeManagedWorkspaceAssetManifestRebuildReasonCode,
  safeSummary: string,
  nextAllowedActions: string[] = ['retry_manifest_rebuild_from_sidecars'],
): RuntimeManagedWorkspaceAssetManifestRebuildResult {
  return {
    ok: false,
    status: 'failed',
    reasonCode,
    safeSummary,
    nextAllowedActions,
  }
}

function failList(
  reasonCode: RuntimeManagedWorkspaceAssetListReasonCode,
  safeSummary: string,
  nextAllowedActions: string[] = ['retry_asset_listing_from_sidecars'],
): RuntimeManagedWorkspaceAssetListResult {
  return {
    ok: false,
    status: 'failed',
    reasonCode,
    safeSummary,
    nextAllowedActions,
  }
}

function failAssetWrite(
  reasonCode: RuntimeManagedWorkspaceAssetWriteReasonCode,
  safeSummary: string,
  nextAllowedActions: string[] = ['retry_managed_asset_write'],
): RuntimeManagedWorkspaceAssetWriteResult {
  return {
    ok: false,
    status: 'failed',
    reasonCode,
    safeSummary,
    nextAllowedActions,
  }
}

function isManagedArea(value: unknown): value is RuntimeManagedWorkspaceAssetArea {
  return value === 'downloads' || value === 'imports'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasOnlyKeys(value: Record<string, unknown>, allowedKeys: Set<string>): boolean {
  return Object.keys(value).every((key) => allowedKeys.has(key))
}

function isLikelyAbsolutePath(value: string): boolean {
  return path.isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')
}

function isPathInside(parent: string, child: string): boolean {
  const normalizedParent = normalizeForCompare(parent)
  const normalizedChild = normalizeForCompare(child)
  return normalizedChild === normalizedParent || normalizedChild.startsWith(`${normalizedParent}${path.sep}`)
}

function normalizeForCompare(value: string): string {
  const resolved = path.resolve(value)
  const root = path.parse(resolved).root
  const trimmed = resolved === root ? root : resolved.replace(/[\\/]+$/g, '')
  return process.platform === 'win32' ? trimmed.toLocaleLowerCase() : trimmed
}
