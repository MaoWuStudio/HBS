// SPDX-License-Identifier: MPL-2.0
import {
  buildRuntimeManagedWorkspaceAssetIndex,
  RUNTIME_MANAGED_WORKSPACE_ASSET_POLICY_VERSION,
  type RuntimeManagedWorkspaceAssetArea,
  type RuntimeManagedWorkspaceAssetIndexEntry,
  type RuntimeManagedWorkspaceAssetIndexHealth,
  type RuntimeManagedWorkspaceAssetIndexRecordInput,
  type RuntimeManagedWorkspaceAssetProjection,
} from './runtime-managed-workspace-assets'

type MaybePromise<T> = T | Promise<T>

export const RUNTIME_MANAGED_WORKSPACE_ASSET_MANIFEST_VERSION =
  '2026-06-15.runtime-managed-workspace-assets.manifest.v1' as const

export interface RuntimeManagedWorkspaceAssetManifestHealthCounts {
  ok: number
  missingAsset: number
  missingSidecar: number
  metadataInvalid: number
}

export interface RuntimeManagedWorkspaceAssetManifest {
  schemaVersion: typeof RUNTIME_MANAGED_WORKSPACE_ASSET_MANIFEST_VERSION
  assetPolicyVersion: typeof RUNTIME_MANAGED_WORKSPACE_ASSET_POLICY_VERSION
  status: 'manifest'
  area: RuntimeManagedWorkspaceAssetArea
  generatedAt: string
  sourceIndexedAt: string
  sourceRecordCount: number
  healthCounts: RuntimeManagedWorkspaceAssetManifestHealthCounts
  entries: RuntimeManagedWorkspaceAssetIndexEntry[]
}

export interface RuntimeManagedWorkspaceAssetManifestWritePlan {
  status: 'planned'
  area: RuntimeManagedWorkspaceAssetArea
  manifestFile: string
  temporaryManifestFile: string
  manifest: RuntimeManagedWorkspaceAssetManifest
  content: string
  byteLength: number
}

export type RuntimeManagedWorkspaceAssetManifestReasonCode =
  | 'managed_workspace_asset_manifest_area_invalid'
  | 'managed_workspace_asset_manifest_write_failed'

export type RuntimeManagedWorkspaceAssetManifestPlanDecision =
  | {
      ok: true
      plan: RuntimeManagedWorkspaceAssetManifestWritePlan
    }
  | {
      ok: false
      reasonCode: RuntimeManagedWorkspaceAssetManifestReasonCode
      safeSummary: string
      nextAllowedActions: string[]
    }

export type RuntimeManagedWorkspaceAssetManifestWriteResult =
  | {
      ok: true
      status: 'written'
      area: RuntimeManagedWorkspaceAssetArea
      manifestFile: string
      temporaryManifestFile: string
      manifest: RuntimeManagedWorkspaceAssetManifest
      byteLength: number
    }
  | {
      ok: false
      status: 'failed'
      reasonCode: RuntimeManagedWorkspaceAssetManifestReasonCode
      safeSummary: string
      nextAllowedActions: string[]
    }

export interface CreateRuntimeManagedWorkspaceAssetManifestWritePlanInput {
  area?: unknown
  records?: Iterable<RuntimeManagedWorkspaceAssetIndexRecordInput>
  generatedAt?: unknown
  temporaryToken?: unknown
}

export interface RuntimeManagedWorkspaceAssetManifestWriterHost {
  writeTemporaryManifestFile(
    temporaryManifestFile: string,
    content: string,
  ): MaybePromise<void>
  flushTemporaryManifestFile?(temporaryManifestFile: string): MaybePromise<void>
  renameManifestFile(
    temporaryManifestFile: string,
    manifestFile: string,
  ): MaybePromise<void>
}

export interface WriteRuntimeManagedWorkspaceAssetManifestInput
  extends CreateRuntimeManagedWorkspaceAssetManifestWritePlanInput {
  host: RuntimeManagedWorkspaceAssetManifestWriterHost
}

const MANAGED_ROOT = '.hongbaoshu'
const MANIFEST_FILENAME = '.manifest.json'
const TEMPORARY_TOKEN_RE = /^[a-z0-9][a-z0-9-]{0,63}$/i

export function createRuntimeManagedWorkspaceAssetManifestWritePlan(
  input: CreateRuntimeManagedWorkspaceAssetManifestWritePlanInput,
): RuntimeManagedWorkspaceAssetManifestPlanDecision {
  const area = normalizeArea(input.area)
  if (!area) {
    return blockManifest(
      'managed_workspace_asset_manifest_area_invalid',
      'Managed workspace asset manifests must target the downloads or imports area.',
    )
  }

  const generatedAt = normalizeDate(input.generatedAt)
  const sourceIndex = buildRuntimeManagedWorkspaceAssetIndex({
    indexedAt: generatedAt,
    records: input.records ?? [],
  })
  const entries = sourceIndex.entries.map((entry) => normalizeManifestEntry(entry, area))
  const healthCounts = countManifestHealth(entries)
  const manifest: RuntimeManagedWorkspaceAssetManifest = {
    schemaVersion: RUNTIME_MANAGED_WORKSPACE_ASSET_MANIFEST_VERSION,
    assetPolicyVersion: RUNTIME_MANAGED_WORKSPACE_ASSET_POLICY_VERSION,
    status: 'manifest',
    area,
    generatedAt,
    sourceIndexedAt: sourceIndex.indexedAt,
    sourceRecordCount: sourceIndex.total,
    healthCounts,
    entries,
  }
  const content = `${JSON.stringify(manifest, null, 2)}\n`
  const manifestFile = `${MANAGED_ROOT}/${area}/${MANIFEST_FILENAME}`
  const token = normalizeTemporaryToken(input.temporaryToken) ?? fnv1a32(`${area}:${generatedAt}:${content}`)
  const temporaryManifestFile = `${MANAGED_ROOT}/${area}/.manifest.${token}.tmp`

  return {
    ok: true,
    plan: {
      status: 'planned',
      area,
      manifestFile,
      temporaryManifestFile,
      manifest,
      content,
      byteLength: utf8ByteLength(content),
    },
  }
}

export async function writeRuntimeManagedWorkspaceAssetManifest(
  input: WriteRuntimeManagedWorkspaceAssetManifestInput,
): Promise<RuntimeManagedWorkspaceAssetManifestWriteResult> {
  const planDecision = createRuntimeManagedWorkspaceAssetManifestWritePlan(input)
  if (!planDecision.ok) {
    return {
      ok: false,
      status: 'failed',
      reasonCode: planDecision.reasonCode,
      safeSummary: planDecision.safeSummary,
      nextAllowedActions: planDecision.nextAllowedActions,
    }
  }

  const { plan } = planDecision
  try {
    await input.host.writeTemporaryManifestFile(plan.temporaryManifestFile, plan.content)
    await input.host.flushTemporaryManifestFile?.(plan.temporaryManifestFile)
    await input.host.renameManifestFile(plan.temporaryManifestFile, plan.manifestFile)
  } catch {
    return {
      ok: false,
      status: 'failed',
      reasonCode: 'managed_workspace_asset_manifest_write_failed',
      safeSummary: 'Managed workspace asset manifest could not be written safely.',
      nextAllowedActions: ['retry_manifest_rebuild_from_sidecars'],
    }
  }

  return {
    ok: true,
    status: 'written',
    area: plan.area,
    manifestFile: plan.manifestFile,
    temporaryManifestFile: plan.temporaryManifestFile,
    manifest: plan.manifest,
    byteLength: plan.byteLength,
  }
}

function normalizeManifestEntry(
  entry: RuntimeManagedWorkspaceAssetIndexEntry,
  area: RuntimeManagedWorkspaceAssetArea,
): RuntimeManagedWorkspaceAssetIndexEntry {
  if (entry.projection && entry.projection.area !== area) {
    return invalidEntry(entry.indexedAt)
  }

  return {
    indexHealth: entry.indexHealth,
    indexedAt: entry.indexedAt,
    ...(entry.projection ? { projection: cloneProjection(entry.projection) } : {}),
    ...(entry.reasonCode ? { reasonCode: entry.reasonCode } : {}),
    ...(entry.safeSummary ? { safeSummary: entry.safeSummary } : {}),
  }
}

function cloneProjection(
  projection: RuntimeManagedWorkspaceAssetProjection,
): RuntimeManagedWorkspaceAssetProjection {
  return {
    assetId: projection.assetId,
    area: projection.area,
    workspaceFile: projection.workspaceFile,
    filename: projection.filename,
    ...(projection.originalFilename ? { originalFilename: projection.originalFilename } : {}),
    ...(projection.sourceUrl ? { sourceUrl: projection.sourceUrl } : {}),
    ...(projection.sourceUrlRedacted ? { sourceUrlRedacted: true } : {}),
    ...(projection.sourceId ? { sourceId: projection.sourceId } : {}),
    producingTool: projection.producingTool,
    fetchedAt: projection.fetchedAt,
    ...(projection.contentType ? { contentType: projection.contentType } : {}),
    ...(projection.byteLength !== undefined ? { byteLength: projection.byteLength } : {}),
    ...(projection.sha256 ? { sha256: projection.sha256 } : {}),
    quarantineStatus: projection.quarantineStatus,
    executable: false,
  }
}

function invalidEntry(indexedAt: string): RuntimeManagedWorkspaceAssetIndexEntry {
  return {
    indexHealth: 'metadataInvalid',
    indexedAt,
    reasonCode: 'managed_workspace_asset_index_metadata_invalid',
    safeSummary: 'Managed workspace asset metadata is invalid and was not indexed.',
  }
}

function countManifestHealth(
  entries: RuntimeManagedWorkspaceAssetIndexEntry[],
): RuntimeManagedWorkspaceAssetManifestHealthCounts {
  const counts: RuntimeManagedWorkspaceAssetManifestHealthCounts = {
    ok: 0,
    missingAsset: 0,
    missingSidecar: 0,
    metadataInvalid: 0,
  }
  for (const entry of entries) {
    counts[entry.indexHealth as RuntimeManagedWorkspaceAssetIndexHealth] += 1
  }
  return counts
}

function blockManifest(
  reasonCode: RuntimeManagedWorkspaceAssetManifestReasonCode,
  safeSummary: string,
): RuntimeManagedWorkspaceAssetManifestPlanDecision {
  return {
    ok: false,
    reasonCode,
    safeSummary,
    nextAllowedActions: ['rebuild_manifest_from_valid_sidecars'],
  }
}

function normalizeArea(value: unknown): RuntimeManagedWorkspaceAssetArea | undefined {
  return value === 'downloads' || value === 'imports' ? value : undefined
}

function normalizeDate(value: unknown): string {
  const date = typeof value === 'string' || value instanceof Date ? new Date(value) : new Date()
  if (!Number.isFinite(date.getTime())) {
    return new Date().toISOString()
  }
  return date.toISOString()
}

function normalizeTemporaryToken(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const token = value.trim().toLowerCase()
  return TEMPORARY_TOKEN_RE.test(token) ? token : undefined
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length
}

function fnv1a32(value: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}
