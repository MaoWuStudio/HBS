// SPDX-License-Identifier: MPL-2.0
import {
  buildRuntimeManagedWorkspaceAssetIndex,
  type RuntimeManagedWorkspaceAssetArea,
  type RuntimeManagedWorkspaceAssetIndex,
  type RuntimeManagedWorkspaceAssetIndexHealth,
  type RuntimeManagedWorkspaceAssetIndexRecordInput,
} from './runtime-managed-workspace-assets'

type MaybePromise<T> = T | Promise<T>

export interface RuntimeManagedWorkspaceAssetScannerHost {
  listMetadataFiles(area: RuntimeManagedWorkspaceAssetArea): MaybePromise<Iterable<unknown>>
  readMetadataFile(metadataFile: string): MaybePromise<unknown>
  assetExists?(workspaceFile: string): MaybePromise<boolean>
}

export interface ScanRuntimeManagedWorkspaceAssetsInput {
  host: RuntimeManagedWorkspaceAssetScannerHost
  areas?: Iterable<unknown>
  scannedAt?: unknown
}

export interface RuntimeManagedWorkspaceAssetScanHealthCounts {
  ok: number
  missingAsset: number
  missingSidecar: number
  metadataInvalid: number
}

export interface RuntimeManagedWorkspaceAssetScanResult {
  status: 'scanned'
  scannedAt: string
  areas: RuntimeManagedWorkspaceAssetArea[]
  index: RuntimeManagedWorkspaceAssetIndex
  healthCounts: RuntimeManagedWorkspaceAssetScanHealthCounts
}

const DEFAULT_AREAS: RuntimeManagedWorkspaceAssetArea[] = ['downloads', 'imports']
const MANAGED_ROOT = '.hongbaoshu'
const METADATA_SUFFIX = '.metadata.json'

export async function scanRuntimeManagedWorkspaceAssets(
  input: ScanRuntimeManagedWorkspaceAssetsInput,
): Promise<RuntimeManagedWorkspaceAssetScanResult> {
  const scannedAt = normalizeScanDate(input.scannedAt)
  const areas = normalizeScanAreas(input.areas)
  const records: RuntimeManagedWorkspaceAssetIndexRecordInput[] = []

  for (const area of areas) {
    const metadataFiles = await safeListMetadataFiles(input.host, area)
    for (const candidate of metadataFiles) {
      records.push(await readMetadataRecord(input.host, area, candidate, scannedAt))
    }
  }

  const index = buildRuntimeManagedWorkspaceAssetIndex({
    indexedAt: scannedAt,
    records,
  })
  return {
    status: 'scanned',
    scannedAt,
    areas,
    index,
    healthCounts: countIndexHealth(index),
  }
}

async function safeListMetadataFiles(
  host: RuntimeManagedWorkspaceAssetScannerHost,
  area: RuntimeManagedWorkspaceAssetArea,
): Promise<unknown[]> {
  try {
    return Array.from(await host.listMetadataFiles(area))
  } catch {
    return [undefined]
  }
}

async function readMetadataRecord(
  host: RuntimeManagedWorkspaceAssetScannerHost,
  area: RuntimeManagedWorkspaceAssetArea,
  candidate: unknown,
  scannedAt: string,
): Promise<RuntimeManagedWorkspaceAssetIndexRecordInput> {
  const metadataFile = normalizeSidecarMetadataPath(candidate, area)
  if (!metadataFile) {
    return invalidRecord(scannedAt)
  }

  try {
    const parsed = parseMetadata(await host.readMetadataFile(metadataFile))
    if (!isRecord(parsed) || parsed.metadataFile !== metadataFile) {
      return invalidRecord(scannedAt)
    }
    const preflight = buildRuntimeManagedWorkspaceAssetIndex({
      indexedAt: scannedAt,
      records: [{ metadata: parsed, sidecarExists: true }],
    })
    const workspaceFile = preflight.entries[0]?.projection?.workspaceFile
    if (!workspaceFile) {
      return invalidRecord(scannedAt)
    }
    const assetExists = host.assetExists
      ? await safeAssetExists(host, workspaceFile)
      : undefined
    if (assetExists === null) {
      return invalidRecord(scannedAt)
    }
    return {
      metadata: parsed,
      indexedAt: scannedAt,
      ...(assetExists !== undefined ? { assetExists } : {}),
      sidecarExists: true,
    }
  } catch {
    return invalidRecord(scannedAt)
  }
}

async function safeAssetExists(
  host: RuntimeManagedWorkspaceAssetScannerHost,
  workspaceFile: string,
): Promise<boolean | null | undefined> {
  try {
    return await host.assetExists?.(workspaceFile)
  } catch {
    return null
  }
}

function invalidRecord(indexedAt: string): RuntimeManagedWorkspaceAssetIndexRecordInput {
  return {
    indexedAt,
  }
}

function parseMetadata(value: unknown): unknown {
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

function countIndexHealth(index: RuntimeManagedWorkspaceAssetIndex): RuntimeManagedWorkspaceAssetScanHealthCounts {
  const counts: RuntimeManagedWorkspaceAssetScanHealthCounts = {
    ok: 0,
    missingAsset: 0,
    missingSidecar: 0,
    metadataInvalid: 0,
  }
  for (const entry of index.entries) {
    counts[entry.indexHealth as RuntimeManagedWorkspaceAssetIndexHealth] += 1
  }
  return counts
}

function normalizeSidecarMetadataPath(
  value: unknown,
  area: RuntimeManagedWorkspaceAssetArea,
): string | undefined {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim()) return undefined
  if (isLikelyAbsolutePath(value) || value.includes('\\')) return undefined
  const normalized = value.replace(/\/+/g, '/').replace(/^\.\//, '')
  if (normalized !== value || !normalized.endsWith(METADATA_SUFFIX)) return undefined
  const parts = normalized.split('/')
  if (
    parts.length !== 4 ||
    parts[0] !== MANAGED_ROOT ||
    parts[1] !== area ||
    !/^\d{4}-\d{2}-\d{2}$/.test(parts[2] ?? '') ||
    !(parts[3]?.length ?? 0)
  ) {
    return undefined
  }
  const assetFilename = parts[3]!.slice(0, -METADATA_SUFFIX.length)
  if (!assetFilename || assetFilename.includes('/')) return undefined
  return normalized
}

function normalizeScanAreas(values: Iterable<unknown> | undefined): RuntimeManagedWorkspaceAssetArea[] {
  if (!values) return [...DEFAULT_AREAS]
  const output: RuntimeManagedWorkspaceAssetArea[] = []
  for (const value of values) {
    if ((value === 'downloads' || value === 'imports') && !output.includes(value)) {
      output.push(value)
    }
  }
  return output
}

function normalizeScanDate(value: unknown): string {
  const date = typeof value === 'string' || value instanceof Date ? new Date(value) : new Date()
  if (!Number.isFinite(date.getTime())) {
    return new Date().toISOString()
  }
  return date.toISOString()
}

function isLikelyAbsolutePath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\') || value.startsWith('/')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
