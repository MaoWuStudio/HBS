// SPDX-License-Identifier: MPL-2.0
import { readCatalogHints } from '../shared/providers/catalogHints.ts'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SOURCE_URL = 'https://models.dev/api.json'
const MAX_PROVIDERS = 2_048
const MAX_MODELS_PER_PROVIDER = 10_000
const MAX_TOTAL_MODELS = 100_000
const SCRIPT_DIRECTORY = path.dirname(fileURLToPath(import.meta.url))
const OUTPUT_PATH = path.resolve(
  SCRIPT_DIRECTORY,
  '../electron/services/providers/catalog/models-dev-context-windows.snapshot.json',
)

function argumentValue(name) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : undefined
}

function boundedId(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 512
    && value.trim() === value
    && !/[\u0000-\u001f\u007f]/u.test(value)
}

function compareOrdinal(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

function modelVersion(model) {
  for (const key of ['version', 'revision']) {
    if (boundedId(model[key])) return model[key]
  }
  return undefined
}

function inputModalities(model) {
  const input = model.modalities?.input
  if (!Array.isArray(input) || input.length > 32) return undefined
  const normalized = []
  for (const item of input) {
    if (typeof item !== 'string') return undefined
    const modality = item.trim().toLowerCase()
    if (!boundedId(modality) || modality.length > 64) return undefined
    if (!normalized.includes(modality)) normalized.push(modality)
  }
  normalized.sort(compareOrdinal)
  return normalized
}

function observedTimestamp(value, label) {
  const timestamp = Date.parse(value ?? '')
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) {
    throw new Error(`${label} must be an explicit valid date`)
  }
  return timestamp
}

async function loadSource() {
  const inputPath = argumentValue('--input')
  if (inputPath) {
    return {
      body: await readFile(path.resolve(inputPath), 'utf8'),
      etag: argumentValue('--etag'),
      observedAt: observedTimestamp(argumentValue('--observed-at'), '--observed-at'),
    }
  }
  const response = await fetch(SOURCE_URL, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(60_000),
  })
  if (!response.ok) throw new Error(`models.dev returned HTTP ${response.status}`)
  return {
    body: await response.text(),
    etag: response.headers.get('etag') ?? undefined,
    observedAt: observedTimestamp(response.headers.get('date'), 'models.dev Date header'),
  }
}

function catalogIdentity(entries) {
  return `models-dev-bundled:${createHash('sha256')
    .update(JSON.stringify({ sourceUrl: SOURCE_URL, entries }))
    .digest('hex')
    .slice(0, 24)}`
}

function cacheSemantic(input) {
  return {
    schemaVersion: 3,
    sourceUrl: SOURCE_URL,
    identity: input.identity,
    loadedAt: input.loadedAt,
    validatedAt: 0,
    ...(input.etag ? { etag: input.etag } : {}),
    entries: input.entries,
  }
}

function buildSnapshot(entries, etag, loadedAt) {
  const semantic = cacheSemantic({
    identity: catalogIdentity(entries),
    loadedAt,
    etag,
    entries,
  })
  return {
    ...semantic,
    contentDigest: `sha256:${createHash('sha256')
      .update(JSON.stringify(semantic))
      .digest('hex')}`,
    upstream: {
      repository: 'https://github.com/anomalyco/models.dev',
      license: 'MIT',
      observedAt: new Date(loadedAt).toISOString(),
    },
  }
}

function validateEntries(entries) {
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > MAX_TOTAL_MODELS) {
    throw new Error('Snapshot entries are empty or exceed the model limit')
  }
  const providerCounts = new Map()
  const identities = new Set()
  let previousEntry
  for (const [index, entry] of entries.entries()) {
    if (!Array.isArray(entry) || ![3, 4, 5, 6].includes(entry.length)) {
      throw new Error(`Snapshot entry ${index} is invalid`)
    }
    const [providerId, modelId, contextWindow, rawVersion, rawInputs, hints] = entry
    const modalities = rawInputs ?? undefined
    if (entry.length === 6 && (!hints || JSON.stringify(readCatalogHints(hints)) !== JSON.stringify(hints))) {
      throw new Error('Invalid model capability metadata.')
    }
    const version = rawVersion === null ? undefined : rawVersion
    const hasContextWindow = Number.isSafeInteger(contextWindow) && contextWindow > 0
    const hasModalityOnlyMetadata = contextWindow === null && (modalities !== undefined || !!hints)
    if (
      !boundedId(providerId)
      || !boundedId(modelId)
      || (!hasContextWindow && !hasModalityOnlyMetadata)
      || (version !== undefined && !boundedId(version))
      || (modalities !== undefined && (
        !Array.isArray(modalities)
        || modalities.length > 32
        || modalities.some((modality, modalityIndex) => (
          !boundedId(modality)
          || modality.length > 64
          || modality !== modality.toLowerCase()
          || (modalityIndex > 0 && compareOrdinal(modalities[modalityIndex - 1], modality) >= 0)
        ))
      ))
    ) {
      throw new Error(`Snapshot entry ${index} is invalid`)
    }
    const providerCount = (providerCounts.get(providerId) ?? 0) + 1
    providerCounts.set(providerId, providerCount)
    if (providerCounts.size > MAX_PROVIDERS || providerCount > MAX_MODELS_PER_PROVIDER) {
      throw new Error('Snapshot exceeds its provider limits')
    }
    const key = `${providerId}\0${modelId}`
    if (identities.has(key)) throw new Error(`Snapshot contains duplicate ${providerId}/${modelId}`)
    if (
      previousEntry
      && (compareOrdinal(providerId, previousEntry[0]) < 0
        || (providerId === previousEntry[0] && compareOrdinal(modelId, previousEntry[1]) < 0))
    ) {
      throw new Error('Snapshot entries are not sorted')
    }
    identities.add(key)
    previousEntry = entry
  }
}

function validateSnapshot(document) {
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    throw new Error('Snapshot root is invalid')
  }
  if (
    document.schemaVersion !== 3
    || document.sourceUrl !== SOURCE_URL
    || !boundedId(document.identity)
    || !Number.isSafeInteger(document.loadedAt)
    || document.loadedAt <= 0
    || document.validatedAt !== 0
    || (document.etag !== undefined && (!boundedId(document.etag) || /[\r\n]/u.test(document.etag)))
  ) {
    throw new Error('Snapshot metadata is invalid')
  }
  validateEntries(document.entries)
  if (catalogIdentity(document.entries) !== document.identity) {
    throw new Error('Snapshot identity does not match its entries')
  }
  const semantic = cacheSemantic(document)
  const expectedDigest = `sha256:${createHash('sha256')
    .update(JSON.stringify(semantic))
    .digest('hex')}`
  if (document.contentDigest !== expectedDigest) {
    throw new Error('Snapshot content digest does not match')
  }
  if (
    document.upstream?.repository !== 'https://github.com/anomalyco/models.dev'
    || document.upstream?.license !== 'MIT'
    || observedTimestamp(document.upstream?.observedAt, 'upstream observedAt') !== document.loadedAt
  ) {
    throw new Error('Snapshot provenance is invalid')
  }
  return document
}

function compactCatalog(body, etag, observedAt) {
  const parsed = JSON.parse(body)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('models.dev catalog root is invalid')
  }
  const providers = Object.entries(parsed)
  if (providers.length > MAX_PROVIDERS) throw new Error('models.dev exceeds the provider limit')

  const entries = []
  const identities = new Set()
  let visitedModels = 0
  for (const [providerKey, rawProvider] of providers) {
    if (!rawProvider || typeof rawProvider !== 'object' || Array.isArray(rawProvider)) continue
    const providerId = boundedId(rawProvider.id) ? rawProvider.id : providerKey
    if (!boundedId(providerId) || !rawProvider.models || typeof rawProvider.models !== 'object') continue
    const models = Object.entries(rawProvider.models)
    if (models.length > MAX_MODELS_PER_PROVIDER) {
      throw new Error(`models.dev provider ${providerId} exceeds the model limit`)
    }
    visitedModels += models.length
    if (visitedModels > MAX_TOTAL_MODELS) throw new Error('models.dev exceeds the total model limit')
    for (const [modelKey, rawModel] of models) {
      if (!rawModel || typeof rawModel !== 'object' || Array.isArray(rawModel)) continue
      const modelId = boundedId(rawModel.id) ? rawModel.id : modelKey
      const rawContextWindow = rawModel.limit?.context
      const contextWindow = Number.isSafeInteger(rawContextWindow) && rawContextWindow > 0
        ? rawContextWindow
        : undefined
      const modalities = inputModalities(rawModel)
      const hints = readCatalogHints(rawModel)
      if (
        !boundedId(modelId)
        || (contextWindow === undefined && modalities === undefined && !hints)
      ) continue
      const key = `${providerId}\0${modelId}`
      if (identities.has(key)) throw new Error(`models.dev contains duplicate ${providerId}/${modelId}`)
      identities.add(key)
      const version = modelVersion(rawModel)
      if (hints) {
        entries.push([providerId, modelId, contextWindow ?? null, version ?? null, modalities ?? null, hints])
        continue
      }
      entries.push(modalities !== undefined
        ? [providerId, modelId, contextWindow ?? null, version ?? null, modalities]
        : version
          ? [providerId, modelId, contextWindow, version]
          : [providerId, modelId, contextWindow])
    }
  }
  entries.sort((left, right) => compareOrdinal(left[0], right[0]) || compareOrdinal(left[1], right[1]))
  return validateSnapshot(buildSnapshot(entries, etag, observedAt))
}

async function readExistingSnapshot() {
  try {
    return validateSnapshot(JSON.parse(await readFile(OUTPUT_PATH, 'utf8')))
  } catch (error) {
    if (process.argv.includes('--check')) throw error
    return undefined
  }
}

if (process.argv.includes('--check')) {
  const snapshot = await readExistingSnapshot()
  console.log(`Validated ${snapshot.entries.length} bundled model metadata records.`)
} else if (process.argv.includes('--stdout')) {
  const source = await loadSource()
  process.stdout.write(JSON.stringify(compactCatalog(source.body, source.etag, source.observedAt)))
} else {
  const source = await loadSource()
  let compacted = compactCatalog(source.body, source.etag, source.observedAt)
  const existing = await readExistingSnapshot()
  if (existing?.identity === compacted.identity) {
    compacted = buildSnapshot(compacted.entries, compacted.etag, existing.loadedAt)
  }
  await mkdir(path.dirname(OUTPUT_PATH), { recursive: true })
  const temporaryPath = `${OUTPUT_PATH}.${randomUUID()}.tmp`
  try {
    await writeFile(temporaryPath, `${JSON.stringify(compacted)}\n`, { encoding: 'utf8', flag: 'wx' })
    await rename(temporaryPath, OUTPUT_PATH)
  } finally {
    await rm(temporaryPath, { force: true })
  }
  console.log(
    `Updated ${path.relative(process.cwd(), OUTPUT_PATH)} with ${compacted.entries.length} model metadata records.`,
  )
}
