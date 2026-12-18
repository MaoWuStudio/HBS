// SPDX-License-Identifier: MPL-2.0
import { readCatalogHints, type CatalogHints } from '@shared/providers/catalogHints'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'

import {
  createMaintainedModelCatalogSnapshot,
  DEFAULT_MAINTAINED_MODEL_CATALOG_URL,
  type MaintainedModelCatalogCacheRecord,
  type MaintainedModelCatalogStorage,
} from './maintained-model-catalog'

export const MAINTAINED_MODEL_CATALOG_CACHE_SCHEMA_VERSION = 3
export const MAINTAINED_MODEL_CATALOG_CACHE_FILENAME = 'maintained-model-catalog.v3.json'
export const MAINTAINED_MODEL_CATALOG_LEGACY_CACHE_FILENAME = 'maintained-model-catalog.v1.json'
export const MAINTAINED_MODEL_CATALOG_CACHE_MAX_BYTES = 16 * 1024 * 1024

const MAX_PROVIDERS = 2_048
const MAX_MODELS_PER_PROVIDER = 10_000
const MAX_TOTAL_MODELS = 100_000
const MAX_ID_LENGTH = 512
const MAX_ETAG_LENGTH = 512

function boundedString(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_ID_LENGTH
    && value.trim() === value
    && !/[\u0000-\u001f\u007f]/.test(value)
}

function nonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function samePath(left: string, right: string) {
  const normalize = (value: string) => {
    const normalized = path.normalize(value).replace(/[\\/]+$/u, '')
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized
  }
  return normalize(left) === normalize(right)
}

function compareOrdinal(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0
}

function compactEntries(entries: Iterable<{
  providerId: string
  modelId: string
  contextWindow?: number
  modelVersion?: string
  inputModalities?: readonly string[]
  hints?: CatalogHints
}>, schemaVersion: number = MAINTAINED_MODEL_CATALOG_CACHE_SCHEMA_VERSION) {
  return [...entries]
    .sort((left, right) => compareOrdinal(left.providerId, right.providerId)
      || compareOrdinal(left.modelId, right.modelId))
    .map((entry) => {
      if (schemaVersion >= 3 && entry.hints) {
        return [entry.providerId, entry.modelId, entry.contextWindow ?? null, entry.modelVersion ?? null,
          entry.inputModalities ?? null, entry.hints]
      }
      if (schemaVersion >= 2 && entry.inputModalities !== undefined) {
        return [
          entry.providerId,
          entry.modelId,
          entry.contextWindow ?? null,
          entry.modelVersion ?? null,
          [...entry.inputModalities],
        ]
      }
      return entry.modelVersion
        ? [entry.providerId, entry.modelId, entry.contextWindow, entry.modelVersion]
        : [entry.providerId, entry.modelId, entry.contextWindow]
    })
}

function cacheSemantic(input: Readonly<{
  schemaVersion: 1 | 2 | 3
  sourceUrl: string
  identity: string
  loadedAt: number
  validatedAt: number
  etag?: string
  entries: readonly unknown[]
}>) {
  return {
    schemaVersion: input.schemaVersion,
    sourceUrl: input.sourceUrl,
    identity: input.identity,
    loadedAt: input.loadedAt,
    validatedAt: input.validatedAt,
    ...(input.etag ? { etag: input.etag } : {}),
    entries: input.entries,
  }
}

function cacheContentDigest(semantic: ReturnType<typeof cacheSemantic>) {
  return `sha256:${createHash('sha256').update(JSON.stringify(semantic)).digest('hex')}`
}

function bundledIdentity(sourceUrl: string, entries: readonly unknown[]) {
  return `models-dev-bundled:${createHash('sha256')
    .update(JSON.stringify({ sourceUrl, entries }))
    .digest('hex')
    .slice(0, 24)}`
}

function parseSourceUrl(value: unknown, expectedSourceUrl: string) {
  if (typeof value !== 'string') throw new Error('Maintained model catalog cache source is invalid.')
  const parsed = new URL(value)
  if (parsed.protocol !== 'https:' || parsed.toString() !== new URL(expectedSourceUrl).toString()) {
    throw new Error('Maintained model catalog cache source does not match the configured catalog.')
  }
  return parsed.toString()
}

function parseEtag(value: unknown) {
  if (value === undefined) return undefined
  if (
    typeof value !== 'string'
    || value.length === 0
    || value.length > MAX_ETAG_LENGTH
    || /[\r\n]/.test(value)
  ) {
    throw new Error('Maintained model catalog cache ETag is invalid.')
  }
  return value
}

/** Strictly decodes the compact bundled/durable catalog format. */
export function parseMaintainedModelCatalogCacheRecord(
  value: unknown,
  expectedSourceUrl: string,
): MaintainedModelCatalogCacheRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Maintained model catalog cache root is invalid.')
  }
  const record = value as Record<string, unknown>
  if (record.schemaVersion !== 1 && record.schemaVersion !== 2 && record.schemaVersion !== 3) {
    throw new Error('Maintained model catalog cache schema is unsupported.')
  }
  const schemaVersion = record.schemaVersion
  const sourceUrl = parseSourceUrl(record.sourceUrl, expectedSourceUrl)
  if (!boundedString(record.identity)) {
    throw new Error('Maintained model catalog cache identity is invalid.')
  }
  if (!nonNegativeSafeInteger(record.loadedAt) || !nonNegativeSafeInteger(record.validatedAt)) {
    throw new Error('Maintained model catalog cache timestamps are invalid.')
  }
  const etag = parseEtag(record.etag)
  if (typeof record.contentDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(record.contentDigest)) {
    throw new Error('Maintained model catalog cache content digest is invalid.')
  }
  if (!Array.isArray(record.entries) || record.entries.length > MAX_TOTAL_MODELS) {
    throw new Error('Maintained model catalog cache entries are invalid.')
  }

  const providerCounts = new Map<string, number>()
  let legacyHints = false
  const entries = record.entries.map((rawEntry, index) => {
    const validLength = schemaVersion === 1
      ? Array.isArray(rawEntry) && (rawEntry.length === 3 || rawEntry.length === 4)
      : Array.isArray(rawEntry) && (rawEntry.length === 3 || rawEntry.length === 4 || rawEntry.length === 5 || (schemaVersion === 3 && rawEntry.length === 6))
    if (!validLength) {
      throw new Error(`Maintained model catalog cache entry ${index} is invalid.`)
    }
    const [providerId, modelId, contextWindow, rawModelVersion, rawInputModalities] = rawEntry
    const modelVersion = rawModelVersion === null ? undefined : rawModelVersion
    const inputModalities = rawEntry.length >= 5 && rawInputModalities !== null ? rawInputModalities : undefined
    const rawHints: unknown = rawEntry[5]
    const hints = readCatalogHints(rawHints)
    if (rawEntry.length === 6 && JSON.stringify(hints) !== JSON.stringify(rawHints)) {
      // Older v3 snapshots also signed display-only metadata. Verify their
      // original bytes before projecting the smaller set of consumed fields.
      if (!rawHints || typeof rawHints !== 'object' || Array.isArray(rawHints)) {
        throw new Error('Invalid model capabilities in the maintained catalog.')
      }
      const { cost: _cost, temperature: _temperature, interleaved: _field, reasoning_options: _levels, ...used } =
        rawHints as Record<string, unknown>
      if (JSON.stringify(hints ?? {}) !== JSON.stringify(used)) {
        throw new Error('Invalid model capabilities in the maintained catalog.')
      }
      legacyHints = true
    }
    const hasContextWindow = typeof contextWindow === 'number'
      && Number.isSafeInteger(contextWindow)
      && contextWindow > 0
    const hasModalityOnlyMetadata = schemaVersion >= 2
      && contextWindow === null
      && (inputModalities !== undefined || !!hints)
    if (
      !boundedString(providerId)
      || !boundedString(modelId)
      || (!hasContextWindow && !hasModalityOnlyMetadata)
      || (modelVersion !== undefined && !boundedString(modelVersion))
      || (inputModalities !== undefined && (
        !Array.isArray(inputModalities)
        || inputModalities.length > 32
        || inputModalities.some((modality) => !boundedString(modality) || modality.length > 64)
        || inputModalities.some((modality, modalityIndex) => (
          modality !== modality.trim().toLowerCase()
          || (modalityIndex > 0
            && compareOrdinal(inputModalities[modalityIndex - 1], modality) >= 0)
        ))
      ))
    ) {
      throw new Error(`Maintained model catalog cache entry ${index} is invalid.`)
    }
    const providerCount = (providerCounts.get(providerId) ?? 0) + 1
    providerCounts.set(providerId, providerCount)
    if (providerCounts.size > MAX_PROVIDERS || providerCount > MAX_MODELS_PER_PROVIDER) {
      throw new Error('Maintained model catalog cache exceeds its provider limits.')
    }
    return {
      providerId,
      modelId,
      ...(hasContextWindow ? { contextWindow } : {}),
      ...(modelVersion ? { modelVersion } : {}),
      ...(inputModalities === undefined ? {} : { inputModalities }),
      ...(hints && { hints }),
      ...(hints?.release_date && { releaseDate: hints.release_date }),
    }
  })
  const canonicalEntries = legacyHints ? record.entries : compactEntries(entries, schemaVersion)
  const semantic = cacheSemantic({
    schemaVersion,
    sourceUrl,
    identity: record.identity,
    loadedAt: record.loadedAt,
    validatedAt: record.validatedAt,
    ...(etag ? { etag } : {}),
    entries: canonicalEntries,
  })
  if (
    record.identity.startsWith('models-dev-bundled:')
    && bundledIdentity(sourceUrl, canonicalEntries) !== record.identity
  ) {
    throw new Error('Maintained model catalog bundled identity does not match its entries.')
  }
  if (cacheContentDigest(semantic) !== record.contentDigest) {
    throw new Error('Maintained model catalog cache content digest does not match its entries.')
  }

  return {
    snapshot: createMaintainedModelCatalogSnapshot(entries, {
      sourceUrl,
      identity: legacyHints && record.identity.startsWith('models-dev-bundled:')
        ? bundledIdentity(sourceUrl, compactEntries(entries)) : record.identity,
      loadedAt: record.loadedAt,
      ...(etag ? { etag } : {}),
    }),
    validatedAt: record.validatedAt,
  }
}

export function serializeMaintainedModelCatalogCacheRecord(record: MaintainedModelCatalogCacheRecord) {
  const semantic = cacheSemantic({
    schemaVersion: MAINTAINED_MODEL_CATALOG_CACHE_SCHEMA_VERSION,
    sourceUrl: record.snapshot.sourceUrl,
    identity: record.snapshot.identity,
    loadedAt: record.snapshot.loadedAt,
    validatedAt: record.validatedAt,
    ...(record.snapshot.etag ? { etag: record.snapshot.etag } : {}),
    entries: compactEntries(record.snapshot.entries.values()),
  })
  return `${JSON.stringify({ ...semantic, contentDigest: cacheContentDigest(semantic) })}\n`
}

export class FileMaintainedModelCatalogStorage implements MaintainedModelCatalogStorage {
  private readonly baseDirectory: string
  private readonly targetPath: string
  private readonly legacyPath: string
  private readonly sourceUrl: string

  constructor(baseDirectory: string, sourceUrl = DEFAULT_MAINTAINED_MODEL_CATALOG_URL) {
    if (!path.isAbsolute(baseDirectory)) {
      throw new Error('Maintained model catalog cache base directory is invalid.')
    }
    this.baseDirectory = path.resolve(baseDirectory)
    this.targetPath = path.join(
      this.baseDirectory,
      '.config',
      MAINTAINED_MODEL_CATALOG_CACHE_FILENAME,
    )
    this.legacyPath = path.join(
      this.baseDirectory,
      '.config',
      MAINTAINED_MODEL_CATALOG_LEGACY_CACHE_FILENAME,
    )
    this.sourceUrl = new URL(sourceUrl).toString()
  }

  load() {
    const sourcePath = [this.targetPath, path.join(this.baseDirectory, '.config', 'maintained-model-catalog.v2.json'),
      this.legacyPath].find(file => existsSync(file))
    if (!sourcePath) return null
    this.ensureCanonicalCacheDirectory(false)
    const stats = lstatSync(sourcePath)
    if (!stats.isFile() || stats.isSymbolicLink() || stats.size > MAINTAINED_MODEL_CATALOG_CACHE_MAX_BYTES) {
      throw new Error('Maintained model catalog cache file is invalid.')
    }
    const serialized = readFileSync(sourcePath, 'utf8')
    if (Buffer.byteLength(serialized) > MAINTAINED_MODEL_CATALOG_CACHE_MAX_BYTES) {
      throw new Error('Maintained model catalog cache file is too large.')
    }
    return parseMaintainedModelCatalogCacheRecord(JSON.parse(serialized) as unknown, this.sourceUrl)
  }

  save(record: MaintainedModelCatalogCacheRecord) {
    const serialized = serializeMaintainedModelCatalogCacheRecord(record)
    if (Buffer.byteLength(serialized) > MAINTAINED_MODEL_CATALOG_CACHE_MAX_BYTES) {
      throw new Error('Maintained model catalog cache file is too large.')
    }
    this.ensureCanonicalCacheDirectory(true)
    const temporaryPath = path.join(
      path.dirname(this.targetPath),
      `.maintained-model-catalog-${process.pid}-${randomUUID()}.tmp`,
    )
    let descriptor: number | null = null
    try {
      descriptor = openSync(temporaryPath, 'wx', 0o600)
      writeFileSync(descriptor, serialized, 'utf8')
      fsyncSync(descriptor)
      closeSync(descriptor)
      descriptor = null
      this.ensureCanonicalCacheDirectory(false)
      if (existsSync(this.targetPath)) {
        const targetStats = lstatSync(this.targetPath)
        if (!targetStats.isFile() || targetStats.isSymbolicLink()) {
          throw new Error('Maintained model catalog cache target is invalid.')
        }
      }
      renameSync(temporaryPath, this.targetPath)
    } finally {
      if (descriptor !== null) closeSync(descriptor)
      rmSync(temporaryPath, { force: true })
    }
  }

  private ensureCanonicalCacheDirectory(create: boolean) {
    const canonicalBase = realpathSync.native(this.baseDirectory)
    if (!samePath(canonicalBase, this.baseDirectory)) {
      throw new Error('Maintained model catalog cache base directory must be canonical.')
    }
    const cacheDirectory = path.dirname(this.targetPath)
    if (create) mkdirSync(cacheDirectory, { recursive: true })
    const stats = lstatSync(cacheDirectory)
    const canonicalCacheDirectory = realpathSync.native(cacheDirectory)
    if (
      !stats.isDirectory()
      || stats.isSymbolicLink()
      || !samePath(canonicalCacheDirectory, cacheDirectory)
      || !samePath(path.dirname(canonicalCacheDirectory), canonicalBase)
    ) {
      throw new Error('Maintained model catalog cache directory must be canonical and app-owned.')
    }
  }
}
