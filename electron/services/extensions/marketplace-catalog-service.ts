// SPDX-License-Identifier: MPL-2.0

import { marketplaceModeration } from './marketplace-moderation'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import {
  PLUGIN_MARKETPLACE_CATALOG,
  type PluginMarketplaceCatalogEntry,
} from '@shared/extensions/pluginMarketplaceCatalog'
import {
  DEFAULT_PLUGIN_MARKETPLACE_CATALOG_URL,
  parsePluginMarketplaceCatalogDocument,
  PLUGIN_MARKETPLACE_CATALOG_SCHEMA_VERSION,
  type PluginMarketplaceCatalogSnapshot,
} from '@shared/extensions/pluginMarketplaceCatalogSchema'
import { resolveAppStorageBaseDir } from '../persistence/app-storage-paths'
import {
  createPinnedHttpFetch,
  defaultRemoteMcpDnsResolver,
  type FetchPort,
} from '../tools/mcp/mcp-remote-http'

export const MARKETPLACE_CATALOG_CACHE_FILENAME = 'plugin-marketplace-catalog.v1.json'
export const MARKETPLACE_CATALOG_DEFAULT_TTL_MS = 6 * 60 * 60 * 1000
export const MARKETPLACE_CATALOG_DEFAULT_STARTUP_DELAY_MS = 12_000
export const MARKETPLACE_CATALOG_DEFAULT_TRIGGER_COOLDOWN_MS = 15 * 60 * 1000
export const MARKETPLACE_CATALOG_DEFAULT_TIMEOUT_MS = 15_000
export const MARKETPLACE_CATALOG_MAX_RESPONSE_BYTES = 4 * 1024 * 1024

const MAX_REDIRECTS = 5
const MAX_ETAG_LENGTH = 512
const DEFAULT_RETRY_DELAYS_MS: readonly number[] = Object.freeze([
  5 * 60 * 1000,
  15 * 60 * 1000,
  60 * 60 * 1000,
  6 * 60 * 60 * 1000,
])

export type MarketplaceSyncTriggerReason =
  | 'window_active'
  | 'system_resume'
  | 'screen_unlock'
  | 'network_online'

interface StoredMarketplaceCatalogCache<T> {
  readonly schemaVersion: typeof PLUGIN_MARKETPLACE_CATALOG_SCHEMA_VERSION
  readonly sourceUrl: string
  readonly bundledDigest: string
  readonly etag?: string
  readonly updatedAt: number
  readonly validatedAt: number
  readonly contentDigest: string
  readonly entries: readonly T[]
}

export interface PluginMarketplaceCatalogServiceOptions<T = PluginMarketplaceCatalogEntry> {
  readonly sourceUrl?: string
  readonly env?: NodeJS.ProcessEnv
  readonly cacheBaseDirectory?: string
  readonly disableDiskCache?: boolean
  readonly bundledEntries?: readonly T[]
  readonly fetchPort?: FetchPort
  readonly now?: () => number
  readonly ttlMs?: number
  readonly startupDelayMs?: number
  readonly triggerCooldownMs?: number
  readonly timeoutMs?: number
  readonly retryDelaysMs?: readonly number[]
  readonly onError?: (error: unknown) => void
}

function sha256Json(value: unknown): string {
  return `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`
}

function normalizeEtag(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_ETAG_LENGTH || /[\r\n\0]/u.test(trimmed)) return undefined
  return trimmed
}

function summarizeError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? '')
  const line = raw.split(/\r?\n/u).map(item => item.trim()).find(Boolean) ?? '未知同步错误'
  return line.length > 200 ? `${line.slice(0, 199)}…` : line
}

export function resolveMarketplaceCatalogSourceUrl(
  env: NodeJS.ProcessEnv = process.env,
  filename: 'catalog.v1.json' | 'browser-extensions.v1.json' = 'catalog.v1.json',
): string {
  const override = (filename === 'catalog.v1.json' ? env.HBS_MARKETPLACE_CATALOG_URL : env.HBS_BROWSER_EXTENSION_CATALOG_URL)?.trim()
  if (override) {
    try {
      const parsed = new URL(override)
      if (parsed.protocol === 'https:' && !parsed.username && !parsed.password && !parsed.hash) {
        return parsed.toString()
      }
    } catch {
      // Ignore malformed env override and fall back to default.
    }
  }
  const repo = env.HBS_MARKETPLACE_GITHUB_REPO?.trim()
  return repo && /^[\w-]+\/[\w-][\w.-]*$/u.test(repo)
    ? `https://raw.githubusercontent.com/${repo}/catalog-dist/${filename}`
    : new URL(filename, DEFAULT_PLUGIN_MARKETPLACE_CATALOG_URL).href
}

function cacheSemantic<T>(input: Readonly<{
  schemaVersion: typeof PLUGIN_MARKETPLACE_CATALOG_SCHEMA_VERSION
  sourceUrl: string
  bundledDigest: string
  etag?: string
  updatedAt: number
  validatedAt: number
  entries: readonly T[]
}>) {
  return {
    schemaVersion: input.schemaVersion,
    sourceUrl: input.sourceUrl,
    bundledDigest: input.bundledDigest,
    ...(input.etag ? { etag: input.etag } : {}),
    updatedAt: input.updatedAt,
    validatedAt: input.validatedAt,
    entries: input.entries,
  }
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string> {
  const contentLength = response.headers.get('content-length')
  if (contentLength) {
    const declared = Number(contentLength)
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined)
      throw new Error(`Marketplace catalog response exceeds ${maxBytes} bytes.`)
    }
  }
  if (!response.body) {
    const text = await response.text()
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw new Error(`Marketplace catalog response exceeds ${maxBytes} bytes.`)
    }
    return text
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8')
  const chunks: string[] = []
  let totalBytes = 0
  try {
    while (true) {
      signal?.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      totalBytes += value.byteLength
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new Error(`Marketplace catalog response exceeds ${maxBytes} bytes.`)
      }
      chunks.push(decoder.decode(value, { stream: true }))
    }
    chunks.push(decoder.decode())
    return chunks.join('')
  } finally {
    reader.releaseLock()
  }
}

async function fetchJsonResponse(
  initialUrl: URL,
  fetchPort: FetchPort,
  options: Readonly<{ etag?: string; signal?: AbortSignal }>,
): Promise<Response> {
  const visited = new Set<string>()
  let url = initialUrl
  let redirects = 0
  while (true) {
    options.signal?.throwIfAborted()
    if (url.protocol !== 'https:' || url.username || url.password || url.hash || visited.has(url.href)) {
      throw new Error('Marketplace catalog redirect URL is invalid.')
    }
    visited.add(url.href)
    const headers: Record<string, string> = {
      'User-Agent': 'HongBaoShu',
      Accept: 'application/json',
    }
    if (options.etag && redirects === 0) {
      headers['If-None-Match'] = options.etag
    }
    const response = await fetchPort(url, {
      method: 'GET',
      redirect: 'manual',
      headers,
      signal: options.signal,
    })
    if (response.status >= 300 && response.status < 400 && response.status !== 304 && response.headers.has('location')) {
      await response.body?.cancel().catch(() => undefined)
      redirects++
      if (redirects > MAX_REDIRECTS) {
        throw new Error('Marketplace catalog redirect limit exceeded.')
      }
      url = new URL(response.headers.get('location')!, url)
      continue
    }
    return response
  }
}

type CatalogSnapshot<T> = Omit<PluginMarketplaceCatalogSnapshot, 'entries'> & { readonly entries: readonly T[] }

export class MarketplaceCatalogService<T> {
  private readonly sourceUrl: string
  private readonly cachePath: string | null
  private readonly bundledEntries: readonly T[]
  private readonly bundledDigest: string
  private readonly fetchPort: FetchPort
  private readonly now: () => number
  private readonly ttlMs: number
  private readonly startupDelayMs: number
  private readonly triggerCooldownMs: number
  private readonly timeoutMs: number
  private readonly retryDelaysMs: readonly number[]
  private readonly onError?: (error: unknown) => void
  private readonly listeners = new Set<(snapshot: CatalogSnapshot<T>) => void>()

  private snapshot: CatalogSnapshot<T>
  private validatedAt = 0
  private cacheLoaded = false
  private inflight: Promise<CatalogSnapshot<T>> | null = null
  private activeAbortController: AbortController | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private automaticChecksStarted = false
  private disposed = false
  private consecutiveFailures = 0
  private nextRetryAt = 0
  private lastTriggerAt = 0

  constructor(options: PluginMarketplaceCatalogServiceOptions<T> & { bundledEntries: readonly T[] },
    private readonly parse: (raw: unknown) => { document: { entries: readonly T[] }; skippedCount: number },
    cacheFilename: string,
  ) {
    const rawUrl = options.sourceUrl ?? resolveMarketplaceCatalogSourceUrl(options.env)
    const parsedUrl = new URL(rawUrl)
    if (parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password || parsedUrl.hash) {
      throw new Error('Marketplace catalog URL must be a clean HTTPS URL.')
    }
    this.sourceUrl = parsedUrl.toString()
    this.cachePath = options.disableDiskCache
      ? null
      : path.join(options.cacheBaseDirectory ?? resolveAppStorageBaseDir(), '.config', cacheFilename)
    this.bundledEntries = options.bundledEntries
    this.bundledDigest = sha256Json(this.bundledEntries)
    this.fetchPort = options.fetchPort ?? createPinnedHttpFetch(defaultRemoteMcpDnsResolver)
    this.now = options.now ?? Date.now
    this.ttlMs = options.ttlMs ?? MARKETPLACE_CATALOG_DEFAULT_TTL_MS
    this.startupDelayMs = options.startupDelayMs ?? MARKETPLACE_CATALOG_DEFAULT_STARTUP_DELAY_MS
    this.triggerCooldownMs = options.triggerCooldownMs ?? MARKETPLACE_CATALOG_DEFAULT_TRIGGER_COOLDOWN_MS
    this.timeoutMs = options.timeoutMs ?? MARKETPLACE_CATALOG_DEFAULT_TIMEOUT_MS
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS
    this.onError = options.onError
    this.snapshot = {
      sourceUrl: this.sourceUrl,
      origin: 'bundled',
      updatedAt: null,
      lastCheckedAt: null,
      digest: this.bundledDigest,
      entries: this.bundledEntries,
    }
  }

  getSnapshot(): CatalogSnapshot<T> {
    this.ensureCacheLoaded()
    return this.snapshot
  }

  getEntries(): readonly T[] {
    return this.getSnapshot().entries
  }

  subscribe(listener: (snapshot: CatalogSnapshot<T>) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  startAutomaticChecks(): void {
    if (this.disposed || this.automaticChecksStarted) return
    this.automaticChecksStarted = true
    this.ensureCacheLoaded()
    this.scheduleNext(this.startupDelayMs)
  }

  stopAutomaticChecks(): void {
    this.automaticChecksStarted = false
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  notifyTrigger(reason: MarketplaceSyncTriggerReason): void {
    if (this.disposed || !this.automaticChecksStarted) return
    this.ensureCacheLoaded()
    const current = this.now()
    if (reason !== 'network_online' && current - this.lastTriggerAt < this.triggerCooldownMs) {
      return
    }
    this.lastTriggerAt = current
    if (this.isFresh(current)) return
    if (current < this.nextRetryAt && reason !== 'network_online') return
    void this.refresh({ force: reason === 'network_online' })
  }

  async refresh(options: Readonly<{ force?: boolean }> = {}): Promise<CatalogSnapshot<T>> {
    this.ensureCacheLoaded()
    if (this.disposed) return this.snapshot
    const current = this.now()
    if (!options.force && this.isFresh(current)) {
      return this.snapshot
    }
    if (!options.force && current < this.nextRetryAt) {
      return this.snapshot
    }
    if (this.inflight) return this.inflight

    this.inflight = this.performRemoteRefresh(options.force === true)
      .finally(() => {
        this.inflight = null
        if (this.automaticChecksStarted && !this.disposed) {
          this.scheduleAfterAttempt()
        }
      })
    return this.inflight
  }

  dispose(): void {
    this.disposed = true
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.activeAbortController?.abort()
    this.activeAbortController = null
    this.listeners.clear()
  }

  private isFresh(currentMs: number): boolean {
    return this.validatedAt > 0
      && this.validatedAt <= currentMs
      && currentMs - this.validatedAt < this.ttlMs
  }

  private scheduleNext(delayMs: number): void {
    if (this.disposed) return
    if (this.timer) clearTimeout(this.timer)
    const bounded = Math.max(1_000, Math.trunc(delayMs))
    this.timer = setTimeout(() => {
      this.timer = null
      if (this.disposed) return
      void this.refresh()
    }, bounded)
    if (typeof this.timer.unref === 'function') {
      this.timer.unref()
    }
  }

  private scheduleAfterAttempt(): void {
    const current = this.now()
    if (this.consecutiveFailures > 0 && this.nextRetryAt > current) {
      this.scheduleNext(this.nextRetryAt - current)
      return
    }
    const elapsed = this.validatedAt > 0 && this.validatedAt <= current ? current - this.validatedAt : 0
    const remaining = Math.max(60_000, this.ttlMs - elapsed)
    this.scheduleNext(remaining)
  }

  private emit(): void {
    const current = this.snapshot
    for (const listener of [...this.listeners]) {
      try {
        listener(current)
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  private ensureCacheLoaded(): void {
    if (this.cacheLoaded) return
    this.cacheLoaded = true
    const cached = this.loadDiskCache()
    if (!cached) return
    this.validatedAt = cached.validatedAt
    this.snapshot = {
      sourceUrl: this.sourceUrl,
      origin: 'cache',
      updatedAt: cached.updatedAt,
      lastCheckedAt: cached.validatedAt,
      ...(cached.etag ? { etag: cached.etag } : {}),
      digest: sha256Json(cached.entries),
      entries: cached.entries,
    }
  }

  private loadDiskCache(): StoredMarketplaceCatalogCache<T> | null {
    if (!this.cachePath || !existsSync(this.cachePath)) return null
    try {
      const stat = lstatSync(this.cachePath)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MARKETPLACE_CATALOG_MAX_RESPONSE_BYTES * 2) {
        return null
      }
      const raw = JSON.parse(readFileSync(this.cachePath, 'utf8')) as unknown
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
      const rec = raw as Record<string, unknown>
      if (rec.schemaVersion !== PLUGIN_MARKETPLACE_CATALOG_SCHEMA_VERSION) return null
      if (rec.sourceUrl !== this.sourceUrl) return null
      // If the app shipped a newer bundled catalog than what the cache was created against,
      // prefer the bundled catalog until remote sync confirms a fresher remote payload.
      if (rec.bundledDigest !== this.bundledDigest) return null
      if (
        typeof rec.updatedAt !== 'number' || !Number.isSafeInteger(rec.updatedAt) || rec.updatedAt < 0
        || typeof rec.validatedAt !== 'number' || !Number.isSafeInteger(rec.validatedAt) || rec.validatedAt < 0
        || typeof rec.contentDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(rec.contentDigest)
      ) {
        return null
      }
      const etag = rec.etag === undefined ? undefined : normalizeEtag(typeof rec.etag === 'string' ? rec.etag : undefined)
      if (rec.etag !== undefined && !etag) return null
      const parsed = this.parse({
        schemaVersion: PLUGIN_MARKETPLACE_CATALOG_SCHEMA_VERSION,
        entries: rec.entries,
      })
      if (parsed.skippedCount > 0) return null
      const semantic = cacheSemantic({
        schemaVersion: PLUGIN_MARKETPLACE_CATALOG_SCHEMA_VERSION,
        sourceUrl: this.sourceUrl,
        bundledDigest: this.bundledDigest,
        ...(etag ? { etag } : {}),
        updatedAt: rec.updatedAt,
        validatedAt: rec.validatedAt,
        entries: parsed.document.entries,
      })
      if (sha256Json(semantic) !== rec.contentDigest) return null
      return {
        ...semantic,
        contentDigest: rec.contentDigest,
      }
    } catch {
      return null
    }
  }

  private saveDiskCache(record: Readonly<{
    etag?: string
    updatedAt: number
    validatedAt: number
    entries: readonly T[]
  }>): void {
    if (!this.cachePath) return
    const semantic = cacheSemantic({
      schemaVersion: PLUGIN_MARKETPLACE_CATALOG_SCHEMA_VERSION,
      sourceUrl: this.sourceUrl,
      bundledDigest: this.bundledDigest,
      ...(record.etag ? { etag: record.etag } : {}),
      updatedAt: record.updatedAt,
      validatedAt: record.validatedAt,
      entries: record.entries,
    })
    const payload: StoredMarketplaceCatalogCache<T> = {
      ...semantic,
      contentDigest: sha256Json(semantic),
    }
    const dir = path.dirname(this.cachePath)
    mkdirSync(dir, { recursive: true })
    const tmpPath = path.join(dir, `.${path.basename(this.cachePath)}.${randomUUID()}.tmp`)
    try {
      writeFileSync(tmpPath, `${JSON.stringify(payload)}\n`, 'utf8')
      const fd = openSync(tmpPath, 'r+')
      try {
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      renameSync(tmpPath, this.cachePath)
    } catch (error) {
      try {
        rmSync(tmpPath, { force: true })
      } catch {
        // Ignore temp cleanup failures.
      }
      throw error
    }
  }

  private async performRemoteRefresh(force: boolean): Promise<CatalogSnapshot<T>> {
    const controller = new AbortController()
    this.activeAbortController = controller
    const timeout = setTimeout(() => controller.abort(new Error('Marketplace catalog request timed out.')), this.timeoutMs)
    if (typeof timeout.unref === 'function') timeout.unref()
    const checkedAt = this.now()
    try {
      const response = await fetchJsonResponse(new URL(this.sourceUrl), this.fetchPort, {
        etag: this.snapshot.origin === 'bundled' && !this.snapshot.etag ? undefined : this.snapshot.etag,
        signal: controller.signal,
      })

      if (response.status === 304) {
        await response.body?.cancel().catch(() => undefined)
        const etag = normalizeEtag(response.headers.get('etag')) ?? this.snapshot.etag
        this.validatedAt = checkedAt
        this.consecutiveFailures = 0
        this.nextRetryAt = 0
        const nextSnapshot: CatalogSnapshot<T> = {
          sourceUrl: this.snapshot.sourceUrl,
          origin: this.snapshot.origin,
          updatedAt: this.snapshot.updatedAt,
          lastCheckedAt: checkedAt,
          ...(etag ? { etag } : {}),
          digest: this.snapshot.digest,
          entries: this.snapshot.entries,
        }
        const changed = this.snapshot.lastError !== undefined || this.snapshot.etag !== etag
        this.snapshot = nextSnapshot
        try {
          if (this.snapshot.origin !== 'bundled') {
            this.saveDiskCache({
              etag,
              updatedAt: this.snapshot.updatedAt ?? checkedAt,
              validatedAt: checkedAt,
              entries: this.snapshot.entries,
            })
          }
        } catch {
          // Keep in-memory state if cache file cannot be persisted.
        }
        if (changed) this.emit()
        return this.snapshot
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined)
        throw new Error(`Marketplace catalog HTTP ${response.status}`)
      }

      const rawText = await readBoundedText(response, MARKETPLACE_CATALOG_MAX_RESPONSE_BYTES, controller.signal)
      const parsedJson = JSON.parse(rawText) as unknown
      const parsedDoc = this.parse(parsedJson)
      const entries = parsedDoc.document.entries
      const digest = sha256Json(entries)
      const etag = normalizeEtag(response.headers.get('etag'))
      const entriesChanged = digest !== this.snapshot.digest
      const updatedAt = entriesChanged ? checkedAt : (this.snapshot.updatedAt ?? checkedAt)

      this.validatedAt = checkedAt
      this.consecutiveFailures = 0
      this.nextRetryAt = 0
      this.snapshot = {
        sourceUrl: this.sourceUrl,
        origin: 'remote',
        updatedAt,
        lastCheckedAt: checkedAt,
        ...(etag ? { etag } : {}),
        digest,
        entries: entriesChanged ? entries : this.snapshot.entries,
      }
      try {
        this.saveDiskCache({
          etag,
          updatedAt,
          validatedAt: checkedAt,
          entries,
        })
      } catch {
        // Keep fresh in-memory catalog even if disk persistence fails.
      }
      if (entriesChanged || force) {
        this.emit()
      }
      return this.snapshot
    } catch (error) {
      if (this.disposed) return this.snapshot
      this.consecutiveFailures++
      const delayIndex = Math.min(this.consecutiveFailures - 1, this.retryDelaysMs.length - 1)
      const retryDelay = this.retryDelaysMs[delayIndex] ?? MARKETPLACE_CATALOG_DEFAULT_TTL_MS
      this.nextRetryAt = checkedAt + retryDelay
      const message = summarizeError(error)
      const prevError = this.snapshot.lastError
      this.snapshot = {
        ...this.snapshot,
        lastCheckedAt: checkedAt,
        lastError: message,
      }
      this.onError?.(error)
      if (prevError !== message || force) {
        this.emit()
      }
      return this.snapshot
    } finally {
      clearTimeout(timeout)
      if (this.activeAbortController === controller) {
        this.activeAbortController = null
      }
    }
  }
}

export function configureMarketDecisions(onChange: () => Promise<void>): void {
  const fetchPort = createPinnedHttpFetch(defaultRemoteMcpDnsResolver)
  const url = new URL('../main/moderation/revocations.v1.json', DEFAULT_PLUGIN_MARKETPLACE_CATALOG_URL)
  marketplaceModeration.configure(resolveAppStorageBaseDir(), async () => {
    const signal = AbortSignal.timeout(MARKETPLACE_CATALOG_DEFAULT_TIMEOUT_MS)
    const response = await fetchPort(url, { method: 'GET', redirect: 'error', signal, headers: { Accept: 'application/json' } })
    if (response.status !== 200 || response.redirected) {
      await response.body?.cancel()
      throw new Error('Moderation history unavailable')
    }
    return JSON.parse(await readBoundedText(response, MARKETPLACE_CATALOG_MAX_RESPONSE_BYTES, signal))
  }, onChange)
}

// Both upstream manifests still run firebase-tools@15.32.1. Keep the advisory
// tied to reviewed revisions, including stale disk and network catalogs.
const affectedFirebaseRefs = new Set([
  '2b37ae267308d9d608b61ee04de775442c6e6560',
  '0cda37b501bfe644b95e821bbf872de4f6efe820',
])
const legacyFirebaseNotes = new Set([
  '包内官方 Firebase 技能安装即生效；内置本地 MCP（npx firebase-tools mcp）依赖本机 Node.js，访问线上 Firebase 项目前请在本机完成 firebase login。',
  '已有项目请勿用随附的 firebase_init 初始化数据库，firebase-tools@15.32.1 即使未提供新规则也可能覆盖本地规则文件。技能可直接使用。MCP 需要 Node.js，访问云项目请先运行 firebase login。',
])

function parsePluginCatalogWithAdvisories(raw: unknown) {
  const parsed = parsePluginMarketplaceCatalogDocument(raw)
  const firebase = PLUGIN_MARKETPLACE_CATALOG.find(entry => entry.id === 'firebase')
  if (!firebase?.prerequisiteNote || firebase.source.kind !== 'github'
    || !firebase.source.ref || !affectedFirebaseRefs.has(firebase.source.ref)) return parsed
  const { repository, subdirectory } = firebase.source
  const entries = parsed.document.entries.map(entry => {
    if (entry.id !== firebase.id || entry.source.kind !== 'github' || entry.source.repository !== repository
      || !entry.source.ref || !affectedFirebaseRefs.has(entry.source.ref) || entry.source.subdirectory !== subdirectory
      || (entry.prerequisiteNote && !legacyFirebaseNotes.has(entry.prerequisiteNote))) return entry
    return { ...entry, prerequisiteNote: firebase.prerequisiteNote }
  })
  return { ...parsed, document: { ...parsed.document, entries } }
}

export class PluginMarketplaceCatalogService extends MarketplaceCatalogService<PluginMarketplaceCatalogEntry> {
  constructor(options: PluginMarketplaceCatalogServiceOptions = {}) {
    super({ ...options, bundledEntries: options.bundledEntries ?? PLUGIN_MARKETPLACE_CATALOG },
      parsePluginCatalogWithAdvisories, MARKETPLACE_CATALOG_CACHE_FILENAME)
  }

  override startAutomaticChecks(): void {
    super.startAutomaticChecks()
    if (this === currentService) marketplaceModeration.start()
  }

  override stopAutomaticChecks(): void {
    super.stopAutomaticChecks()
    if (this === currentService) marketplaceModeration.stop()
  }

  override notifyTrigger(reason: MarketplaceSyncTriggerReason): void {
    super.notifyTrigger(reason)
    if (this === currentService && reason !== 'window_active') void marketplaceModeration.wake()
  }

  override dispose(): void {
    if (this === currentService) marketplaceModeration.stop()
    super.dispose()
  }

  override getSnapshot(): PluginMarketplaceCatalogSnapshot {
    const snapshot = super.getSnapshot()
    if (this !== currentService || !marketplaceModeration.active) return snapshot
    return { ...snapshot, entries: marketplaceModeration.visible(snapshot.entries) }
  }
}

let currentService: PluginMarketplaceCatalogService | undefined

export function getMarketplaceCatalogService(): PluginMarketplaceCatalogService {
  currentService ??= new PluginMarketplaceCatalogService()
  return currentService
}

export function getActiveMarketplaceCatalogEntries(): readonly PluginMarketplaceCatalogEntry[] {
  return currentService ? currentService.getEntries() : marketplaceModeration.visible(PLUGIN_MARKETPLACE_CATALOG)
}
