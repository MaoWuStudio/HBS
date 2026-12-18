// SPDX-License-Identifier: MPL-2.0
import { isOfficialMiniMaxEndpoint } from '@shared/providers/capabilities/minimax'
import { catalogProviderIds, vendorReference } from '@shared/providers/capabilities/catalog'
import { isOfficialQwenHost } from '@shared/providers/openaiProtocol'
import { readCatalogHints, type CatalogHints } from '@shared/providers/catalogHints'
import { createHash } from 'crypto'

import {
  isOfficialAnthropicMessagesBaseUrl,
  isOfficialGoogleGenerateContentBaseUrl,
  resolveProviderRouteBaseUrl,
} from '@shared/providers/providerDefaults'
import {
  GOOGLE_VERTEX_PROVIDER_ID,
  isGoogleVertexAnthropicModel,
  readGoogleVertexEndpoint,
  stripGoogleVertexAnthropicModelPrefix,
} from '@shared/providers/googleVertex'

export const DEFAULT_MAINTAINED_MODEL_CATALOG_URL = 'https://models.dev/api.json'
export const MAINTAINED_MODEL_CATALOG_TTL_MS = 24 * 60 * 60 * 1000
export const MAINTAINED_MODEL_CATALOG_TIMEOUT_MS = 10_000
export const MAINTAINED_MODEL_CATALOG_MAX_RESPONSE_BYTES = 16 * 1024 * 1024
export const MAINTAINED_MODEL_CATALOG_RETRY_BASE_MS = 5 * 60 * 1000
export const MAINTAINED_MODEL_CATALOG_RETRY_MAX_MS = 6 * 60 * 60 * 1000

const MAX_PROVIDERS = 2_048
const MAX_MODELS_PER_PROVIDER = 10_000
const MAX_TOTAL_MODELS = 100_000
const MAX_ID_LENGTH = 512
const MAX_ETAG_LENGTH = 512
const MAX_INPUT_MODALITIES = 32
const MAX_MODALITY_LENGTH = 64

export interface MaintainedModelCatalogEntry {
  hints?: CatalogHints
  providerId: string
  modelId: string
  /** Exact models.dev context limit; absence means no usable context metadata was declared. */
  contextWindow?: number
  modelVersion?: string
  /** Exact models.dev `release_date`; absence means the catalog did not declare a release date. */
  releaseDate?: string
  /** Exact models.dev `modalities.input`; absence means the catalog did not declare it. */
  inputModalities?: readonly string[]
}

/** Compatibility name for existing context-window consumers. */
export type MaintainedModelContextWindowEntry = MaintainedModelCatalogEntry & {
  contextWindow: number
}

export interface MaintainedModelCatalogSnapshot {
  sourceUrl: string
  identity: string
  loadedAt: number
  etag?: string
  entries: ReadonlyMap<string, MaintainedModelCatalogEntry>
}

export interface MaintainedModelCatalog {
  peek?(): MaintainedModelCatalogSnapshot | null
  get(options?: { force?: boolean }): Promise<MaintainedModelCatalogSnapshot | null>
}

export interface MaintainedModelCatalogCacheRecord {
  snapshot: MaintainedModelCatalogSnapshot
  validatedAt: number
}

export interface MaintainedModelCatalogStorage {
  load(): MaintainedModelCatalogCacheRecord | null
  save(record: MaintainedModelCatalogCacheRecord): void
}

export interface MaintainedModelCatalogClientOptions {
  fetchImpl?: typeof fetch
  sourceUrl?: string
  now?: () => number
  ttlMs?: number
  timeoutMs?: number
  maxResponseBytes?: number
  initialSnapshot?: MaintainedModelCatalogSnapshot | null
  storage?: MaintainedModelCatalogStorage
  retryBaseMs?: number
  retryMaxMs?: number
  onError?: (error: unknown) => void
}

function exactCatalogKey(providerId: string, modelId: string) {
  return `${providerId}\0${modelId}`
}

function isBoundedId(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_ID_LENGTH
    && value.trim() === value
    && !/[\u0000-\u001f\u007f]/.test(value)
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readContextWindow(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  const rounded = Math.round(value)
  return Number.isSafeInteger(rounded) && rounded > 0 ? rounded : undefined
}

function readModelVersion(model: Record<string, unknown>) {
  for (const key of ['version', 'revision']) {
    const value = model[key]
    if (isBoundedId(value)) return value
  }
  return undefined
}

function readReleaseDate(model: Record<string, unknown>) {
  for (const key of ['release_date', 'releaseDate']) {
    const value = model[key]
    if (isBoundedId(value) && /^\d{4}-\d{2}-\d{2}(?:$|[T\s])/u.test(value)) return value
  }
  return undefined
}

function sanitizeEtag(value: string | null) {
  if (!value || value.length > MAX_ETAG_LENGTH || /[\r\n]/.test(value)) return undefined
  return value
}

function normalizeInputModalities(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_INPUT_MODALITIES) return undefined
  const modalities = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string') return undefined
    const normalized = item.trim().toLowerCase()
    if (
      normalized.length === 0
      || normalized.length > MAX_MODALITY_LENGTH
      || /[\u0000-\u001f\u007f]/u.test(normalized)
    ) return undefined
    modalities.add(normalized)
  }
  return Object.freeze([...modalities].sort())
}

function readInputModalities(model: Record<string, unknown>) {
  const modalities = model.modalities
  if (!isPlainJsonObject(modalities) || !Array.isArray(modalities.input)) return undefined
  return normalizeInputModalities(modalities.input)
}

function isAbortError(error: unknown): boolean {
  return Boolean(error)
    && typeof error === 'object'
    && (error as { name?: unknown }).name === 'AbortError'
}

function catalogIdentity(sourceUrl: string, body: string, etag?: string) {
  return `models-dev:${createHash('sha256')
    .update(sourceUrl)
    .update('\0')
    .update(etag ?? '')
    .update('\0')
    .update(body)
    .digest('hex')
    .slice(0, 24)}`
}

export function createMaintainedModelCatalogSnapshot(
  entries: Iterable<MaintainedModelCatalogEntry>,
  input: Readonly<{
    sourceUrl: string
    identity: string
    loadedAt: number
    etag?: string
  }>,
): MaintainedModelCatalogSnapshot {
  const indexedEntries = new Map<string, MaintainedModelCatalogEntry>()
  const providers = new Set<string>()
  for (const entry of entries) {
    if (!isBoundedId(entry.providerId) || !isBoundedId(entry.modelId)) {
      throw new Error('Maintained model catalog contains an invalid provider or model id.')
    }
    const contextWindow = entry.contextWindow === undefined
      ? undefined
      : readContextWindow(entry.contextWindow)
    if (entry.contextWindow !== undefined && !contextWindow) {
      throw new Error(`Maintained model catalog contains an invalid context limit for ${entry.providerId}/${entry.modelId}.`)
    }
    const modelVersion = entry.modelVersion
    if (modelVersion !== undefined && !isBoundedId(modelVersion)) {
      throw new Error(`Maintained model catalog contains an invalid model version for ${entry.providerId}/${entry.modelId}.`)
    }
    const releaseDate = entry.releaseDate
    if (releaseDate !== undefined && !isBoundedId(releaseDate)) {
      throw new Error(`Maintained model catalog contains an invalid release date for ${entry.providerId}/${entry.modelId}.`)
    }
    const inputModalities = entry.inputModalities === undefined
      ? undefined
      : normalizeInputModalities(entry.inputModalities)
    if (entry.inputModalities !== undefined && inputModalities === undefined) {
      throw new Error(`Maintained model catalog contains invalid input modalities for ${entry.providerId}/${entry.modelId}.`)
    }
    const hints = readCatalogHints({ ...entry.hints, ...(releaseDate && { release_date: releaseDate }) })
    if (contextWindow === undefined && inputModalities === undefined && !hints) {
      throw new Error(`Maintained model catalog contains no usable metadata for ${entry.providerId}/${entry.modelId}.`)
    }
    providers.add(entry.providerId)
    if (providers.size > MAX_PROVIDERS) {
      throw new Error(`Maintained model catalog exceeds ${MAX_PROVIDERS} providers.`)
    }
    if (indexedEntries.size >= MAX_TOTAL_MODELS) {
      throw new Error(`Maintained model catalog exceeds ${MAX_TOTAL_MODELS} models.`)
    }
    const key = exactCatalogKey(entry.providerId, entry.modelId)
    if (indexedEntries.has(key)) {
      throw new Error(`Maintained model catalog contains duplicate ${entry.providerId}/${entry.modelId}.`)
    }
    indexedEntries.set(key, {
      ...(hints && { hints }),
      providerId: entry.providerId,
      modelId: entry.modelId,
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(modelVersion ? { modelVersion } : {}),
      ...(releaseDate ? { releaseDate } : {}),
      ...(inputModalities === undefined ? {} : { inputModalities }),
    })
  }

  if (!isBoundedId(input.identity)) {
    throw new Error('Maintained model catalog identity is invalid.')
  }
  if (!Number.isSafeInteger(input.loadedAt) || input.loadedAt < 0) {
    throw new Error('Maintained model catalog load timestamp is invalid.')
  }
  const etag = sanitizeEtag(input.etag ?? null)
  return {
    sourceUrl: input.sourceUrl,
    identity: input.identity,
    loadedAt: input.loadedAt,
    ...(etag ? { etag } : {}),
    entries: indexedEntries,
  }
}

/** Parse only the bounded provider/model/context/input-modality subset HBS consumes. */
export function parseMaintainedModelCatalog(
  body: string,
  input: { sourceUrl: string; loadedAt: number; etag?: string },
): MaintainedModelCatalogSnapshot {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch (error) {
    throw new Error('Maintained model catalog is not valid JSON.', { cause: error })
  }
  if (!isPlainJsonObject(parsed)) {
    throw new Error('Maintained model catalog root must be an object.')
  }

  const providers = Object.entries(parsed)
  if (providers.length > MAX_PROVIDERS) {
    throw new Error(`Maintained model catalog exceeds ${MAX_PROVIDERS} providers.`)
  }

  const entries: MaintainedModelCatalogEntry[] = []
  const entryKeys = new Set<string>()
  let visitedModels = 0
  for (const [providerKey, rawProvider] of providers) {
    if (!isBoundedId(providerKey) || !isPlainJsonObject(rawProvider)) continue
    const providerId = isBoundedId(rawProvider.id) ? rawProvider.id : providerKey
    const rawModels = rawProvider.models
    if (!isPlainJsonObject(rawModels)) continue
    const models = Object.entries(rawModels)
    if (models.length > MAX_MODELS_PER_PROVIDER) {
      throw new Error(`Maintained model catalog provider ${providerId} exceeds the model limit.`)
    }

    visitedModels += models.length
    if (visitedModels > MAX_TOTAL_MODELS) {
      throw new Error(`Maintained model catalog exceeds ${MAX_TOTAL_MODELS} models.`)
    }

    for (const [modelKey, rawModel] of models) {
      if (!isBoundedId(modelKey) || !isPlainJsonObject(rawModel)) continue
      const modelId = isBoundedId(rawModel.id) ? rawModel.id : modelKey
      const limit = rawModel.limit
      const contextWindow = isPlainJsonObject(limit)
        ? readContextWindow(limit.context)
        : undefined
      const inputModalities = readInputModalities(rawModel)
      const hints = readCatalogHints(rawModel)
      if (contextWindow === undefined && inputModalities === undefined && !hints) continue

      const key = exactCatalogKey(providerId, modelId)
      if (entryKeys.has(key)) {
        throw new Error(`Maintained model catalog contains duplicate ${providerId}/${modelId}.`)
      }
      entryKeys.add(key)
      const modelVersion = readModelVersion(rawModel)
      const releaseDate = readReleaseDate(rawModel)
      entries.push({
        ...(hints && { hints }),
        providerId,
        modelId,
        ...(contextWindow === undefined ? {} : { contextWindow }),
        ...(modelVersion ? { modelVersion } : {}),
        ...(releaseDate ? { releaseDate } : {}),
        ...(inputModalities === undefined ? {} : { inputModalities }),
      })
    }
  }

  const etag = sanitizeEtag(input.etag ?? null)
  return createMaintainedModelCatalogSnapshot(entries, {
    sourceUrl: input.sourceUrl,
    identity: catalogIdentity(input.sourceUrl, body, etag),
    loadedAt: input.loadedAt,
    ...(etag ? { etag } : {}),
  })
}

// Catalog identities describe specific public deployments. A custom display ID may point to one.
const THIRD_PARTY_CATALOG_ENDPOINTS = new Map([
  ['https://openrouter.ai/api/v1', 'openrouter'],
  ['https://opencode.ai/zen/v1', 'opencode'],
  ['https://opencode.ai/zen/go/v1', 'opencode-go'],
  ['https://ai-gateway.vercel.sh/v1', 'vercel'],
  ['https://zenmux.ai/api/v1', 'zenmux'],
  ['https://api.302.ai/v1', '302ai'],
  ['https://api.siliconflow.cn/v1', 'siliconflow-cn'],
  ['https://api.siliconflow.com/v1', 'siliconflow'],
  ['https://ark.cn-beijing.volces.com/api/v3', 'volcengine'],
  ['https://api.groq.com/openai/v1', 'groq'],
  ['https://api.mistral.ai/v1', 'mistral'],
  ['https://api.together.xyz/v1', 'togetherai'],
  ['https://api.together.ai/v1', 'togetherai'],
  ['https://api.fireworks.ai/inference/v1', 'fireworks-ai'],
])
const thirdPartyCatalogIds = new Set(THIRD_PARTY_CATALOG_ENDPOINTS.values())

function thirdPartyCatalogId(provider: string, endpoint?: string) {
  if (!endpoint || (provider !== 'openai' && resolveProviderRouteBaseUrl(provider, undefined))) return undefined
  try { return THIRD_PARTY_CATALOG_ENDPOINTS.get(new URL(endpoint).href.replace(/\/+$/u, '')) }
  catch { return undefined }
}

export function lookupMaintainedModelContextWindow(
  snapshot: MaintainedModelCatalogSnapshot | null | undefined,
  providerId: string,
  modelId: string,
  endpoint?: string,
): MaintainedModelContextWindowEntry | undefined {
  const entry = lookupMaintainedModel(snapshot, providerId, modelId, endpoint)
  return entry?.contextWindow === undefined
    ? undefined
    : entry as MaintainedModelContextWindowEntry
}

export function lookupMaintainedModel(
  snapshot: MaintainedModelCatalogSnapshot | null | undefined,
  providerId: string,
  modelId: string,
  endpoint?: string,
) {
  if (!snapshot || !isBoundedId(providerId) || !isBoundedId(modelId)) return undefined
  const catalogId = thirdPartyCatalogId(providerId, endpoint) ?? providerId
  const candidateProviderIds = catalogProviderIds(catalogId)
  for (const candidateProviderId of candidateProviderIds) {
    const match = snapshot.entries.get(exactCatalogKey(candidateProviderId, modelId))
    if (match) return match
  }
  if (thirdPartyCatalogIds.has(catalogId)) {
    const gatewayPrefix = `${catalogId}/`
    if (modelId.startsWith(gatewayPrefix)) {
      const bareGatewayModel = modelId.slice(gatewayPrefix.length)
      if (bareGatewayModel) {
        const directMatch = snapshot.entries.get(exactCatalogKey(catalogId, bareGatewayModel))
        if (directMatch) return directMatch
      }
    }
    const vendor = vendorReference(modelId)
    if (vendor) return lookupMaintainedModel(snapshot, vendor.providerId, vendor.modelId)
  }
  if (providerId === GOOGLE_VERTEX_PROVIDER_ID) {
    if (modelId.startsWith('google/')) {
      return snapshot.entries.get(exactCatalogKey(providerId, modelId.slice('google/'.length)))
    }
    if (isGoogleVertexAnthropicModel(modelId)) {
      const bareAnthropicId = stripGoogleVertexAnthropicModelPrefix(modelId)
      const directMatch = snapshot.entries.get(exactCatalogKey(providerId, bareAnthropicId))
        ?? snapshot.entries.get(exactCatalogKey('google-vertex-anthropic', bareAnthropicId))
      if (directMatch || bareAnthropicId.includes('@')) return directMatch
      const defaultVersionId = `${bareAnthropicId}@default`
      return snapshot.entries.get(exactCatalogKey(providerId, defaultVersionId))
        ?? snapshot.entries.get(exactCatalogKey('google-vertex-anthropic', defaultVersionId))
    }
  }
  return undefined
}

function isOfficialMultiRegionCatalogEndpoint(providerId: string, selectedEndpoint: string): boolean {
  let url: URL
  try {
    url = new URL(selectedEndpoint)
  } catch {
    return false
  }
  if (url.protocol !== 'https:' || url.username || url.password) return false
  const host = url.hostname.toLowerCase()
  const pathname = url.pathname.replace(/\/+$/u, '')
  switch (providerId) {
    case 'anthropic':
      return isOfficialAnthropicMessagesBaseUrl(selectedEndpoint)
    case 'deepseek':
      return host === 'api.deepseek.com' && (pathname === '/anthropic' || pathname === '/anthropic/v1')
    case 'qwen':
      return isOfficialQwenHost(host) && !url.port && !url.search && !url.hash
        && (pathname === '/compatible-mode/v1' || pathname === '/api/v1')
    case 'moonshotai':
      return (host === 'api.moonshot.cn' || host === 'api.moonshot.ai')
        && (pathname === '/v1' || pathname === '/anthropic' || pathname === '/anthropic/v1')
    case 'minimax':
      return isOfficialMiniMaxEndpoint(selectedEndpoint)
    case 'google':
      return isOfficialGoogleGenerateContentBaseUrl(selectedEndpoint)
    case 'zhipuai':
      return (host === 'open.bigmodel.cn' && pathname === '/api/v1')
        || ((host === 'open.bigmodel.cn' || host === 'api.z.ai') && pathname === '/api/paas/v4')
    case 'volcengine':
      return (/^ark\.[a-z0-9-]+\.volces\.com$/u.test(host) || /^ark\.[a-z0-9-]+\.bytepluses\.com$/u.test(host))
        && (pathname === '/api/v3' || pathname === '/api/coding/v3')
    default:
      return false
  }
}

/**
 * A provider-only public catalog cannot describe a CLI/app product route or
 * an arbitrary OpenAI-compatible gateway. Only a provider's canonical public
 * API endpoint may consume maintained context-window metadata.
 */
export function isTrustedMaintainedCatalogRoute(input: Readonly<{
  providerId: string
  selectedBaseUrl?: string
  productRoute?: string
}>) {
  const providerId = input.providerId.trim().toLowerCase()
  if (!providerId || providerId === 'openai-codex') return false
  if (input.productRoute && input.productRoute.trim().toLowerCase() !== providerId) return false
  if (providerId === GOOGLE_VERTEX_PROVIDER_ID) {
    try { readGoogleVertexEndpoint(input.selectedBaseUrl); return true } catch { return false }
  }
  if (thirdPartyCatalogId(providerId, input.selectedBaseUrl)) return true
  const canonicalEndpoint = resolveProviderRouteBaseUrl(providerId, undefined)
  const selectedEndpoint = resolveProviderRouteBaseUrl(providerId, input.selectedBaseUrl)
  if (!canonicalEndpoint || !selectedEndpoint) return false
  const normalize = (value: string) => value.trim().replace(/\/+$/u, '').toLowerCase()
  return normalize(selectedEndpoint) === normalize(canonicalEndpoint)
    || isOfficialMultiRegionCatalogEndpoint(providerId, selectedEndpoint)
}

async function readResponseTextWithLimit(response: Response, maxBytes: number) {
  const contentLengthHeader = response.headers.get('content-length')
  if (contentLengthHeader) {
    const contentLength = Number(contentLengthHeader)
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      throw new Error(`Maintained model catalog exceeds ${maxBytes} bytes.`)
    }
  }

  if (!response.body) {
    const text = await response.text()
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw new Error(`Maintained model catalog exceeds ${maxBytes} bytes.`)
    }
    return text
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let totalBytes = 0
  const textChunks: string[] = []
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      totalBytes += value.byteLength
      if (totalBytes > maxBytes) {
        throw new Error(`Maintained model catalog exceeds ${maxBytes} bytes.`)
      }
      textChunks.push(decoder.decode(value, { stream: true }))
    }
    textChunks.push(decoder.decode())
    return textChunks.join('')
  } catch (error) {
    await reader.cancel(error).catch(() => {})
    throw error
  } finally {
    reader.releaseLock()
  }
}

export class MaintainedModelCatalogClient implements MaintainedModelCatalog {
  private readonly fetchImpl: typeof fetch
  private readonly sourceUrl: string
  private readonly now: () => number
  private readonly ttlMs: number
  private readonly timeoutMs: number
  private readonly maxResponseBytes: number
  private readonly initialSnapshot: MaintainedModelCatalogSnapshot | null
  private readonly storage?: MaintainedModelCatalogStorage
  private readonly retryBaseMs: number
  private readonly retryMaxMs: number
  private readonly onError: (error: unknown) => void
  private cache?: MaintainedModelCatalogCacheRecord
  private cacheInitialized = false
  private inflight?: Promise<MaintainedModelCatalogSnapshot | null>
  private refreshFailureCount = 0
  private nextRetryAt = 0

  constructor(options: MaintainedModelCatalogClientOptions = {}) {
    const sourceUrl = options.sourceUrl ?? DEFAULT_MAINTAINED_MODEL_CATALOG_URL
    const parsedUrl = new URL(sourceUrl)
    if (parsedUrl.protocol !== 'https:') {
      throw new Error('Maintained model catalog URL must use HTTPS.')
    }
    this.fetchImpl = options.fetchImpl ?? fetch
    this.sourceUrl = parsedUrl.toString()
    this.now = options.now ?? Date.now
    this.ttlMs = options.ttlMs ?? MAINTAINED_MODEL_CATALOG_TTL_MS
    this.timeoutMs = options.timeoutMs ?? MAINTAINED_MODEL_CATALOG_TIMEOUT_MS
    this.maxResponseBytes = options.maxResponseBytes ?? MAINTAINED_MODEL_CATALOG_MAX_RESPONSE_BYTES
    this.initialSnapshot = options.initialSnapshot ?? null
    this.storage = options.storage
    this.retryBaseMs = options.retryBaseMs ?? MAINTAINED_MODEL_CATALOG_RETRY_BASE_MS
    this.retryMaxMs = options.retryMaxMs ?? MAINTAINED_MODEL_CATALOG_RETRY_MAX_MS
    if (
      !Number.isSafeInteger(this.retryBaseMs)
      || this.retryBaseMs <= 0
      || !Number.isSafeInteger(this.retryMaxMs)
      || this.retryMaxMs < this.retryBaseMs
    ) {
      throw new Error('Maintained model catalog retry policy is invalid.')
    }
    this.onError = options.onError ?? ((error) => {
      if (isAbortError(error)) {
        console.debug(
          `[MaintainedModelCatalog] optional online refresh timed out after ${this.timeoutMs}ms; keeping the local snapshot`,
        )
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      console.warn(`[MaintainedModelCatalog] optional online refresh failed; keeping the local snapshot: ${message}`)
    })
  }

  /** Last-good bundled/durable/memory snapshot; reading it never starts network I/O. */
  peek() {
    this.initializeCache()
    return this.cache?.snapshot ?? null
  }

  async get(options: { force?: boolean } = {}) {
    this.initializeCache()
    const now = this.now()
    if (
      !options.force
      && this.cache
      && this.cache.validatedAt <= now
      && now - this.cache.validatedAt < this.ttlMs
    ) {
      return this.cache.snapshot
    }
    if (!options.force && now < this.nextRetryAt) return this.cache?.snapshot ?? null
    if (this.inflight) return this.inflight

    this.inflight = this.refresh()
      .catch((error) => {
        this.recordRefreshFailure()
        this.onError(error)
        return this.cache?.snapshot ?? null
      })
      .finally(() => {
        this.inflight = undefined
      })
    return this.inflight
  }

  private initializeCache() {
    if (this.cacheInitialized) return
    this.cacheInitialized = true
    if (this.initialSnapshot?.sourceUrl === this.sourceUrl) {
      this.cache = { snapshot: this.initialSnapshot, validatedAt: 0 }
    }
    if (!this.storage) return
    try {
      const stored = this.storage.load()
      if (
        stored
        && stored.snapshot.sourceUrl === this.sourceUrl
        && (!this.cache || stored.snapshot.loadedAt >= this.cache.snapshot.loadedAt)
      ) {
        this.cache = stored
      }
    } catch (error) {
      this.onError(new Error('Maintained model catalog cache could not be loaded.', { cause: error }))
    }
  }

  private persistCache() {
    if (!this.storage || !this.cache) return
    try {
      this.storage.save(this.cache)
    } catch (error) {
      this.onError(new Error('Maintained model catalog cache could not be saved.', { cause: error }))
    }
  }

  private recordRefreshFailure() {
    this.refreshFailureCount += 1
    const exponent = Math.min(this.refreshFailureCount - 1, 30)
    const retryDelay = Math.min(this.retryBaseMs * (2 ** exponent), this.retryMaxMs)
    this.nextRetryAt = this.now() + retryDelay
  }

  private recordRefreshSuccess() {
    this.refreshFailureCount = 0
    this.nextRetryAt = 0
  }

  private async refresh(): Promise<MaintainedModelCatalogSnapshot> {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const response = await this.fetchImpl(this.sourceUrl, {
        headers: {
          Accept: 'application/json',
          ...(this.cache?.snapshot.etag ? { 'If-None-Match': this.cache.snapshot.etag } : {}),
        },
        signal: controller.signal,
      })
      const now = this.now()
      if (response.status === 304) {
        if (!this.cache) throw new Error('Maintained model catalog returned 304 without a cached snapshot.')
        this.cache.validatedAt = now
        this.recordRefreshSuccess()
        this.persistCache()
        return this.cache.snapshot
      }
      if (!response.ok) {
        throw new Error(`Maintained model catalog HTTP ${response.status}.`)
      }

      const body = await readResponseTextWithLimit(response, this.maxResponseBytes)
      const snapshot = parseMaintainedModelCatalog(body, {
        sourceUrl: this.sourceUrl,
        loadedAt: now,
        etag: response.headers.get('etag') ?? undefined,
      })
      if (snapshot.entries.size === 0) {
        throw new Error('Maintained model catalog returned no usable model metadata entries.')
      }
      this.cache = { snapshot, validatedAt: now }
      this.recordRefreshSuccess()
      this.persistCache()
      return snapshot
    } finally {
      clearTimeout(timeout)
    }
  }
}
