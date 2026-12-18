// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { OPENAI_CODEX_CATALOG_COMPATIBILITY_VERSION } from '@shared/providers/providerDefaults'

// Same stable-release source used by Codex's own update check. This only reads
// release metadata; it never installs/runs a CLI or sends subscription credentials.
const RELEASE_URL = 'https://api.github.com/repos/openai/codex/releases/latest'
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000

interface VersionCache {
  version: 1
  checkedAt?: number
  candidateVersion?: string
  etag?: string
  successfulVersion?: string
}

function isStableVersion(value: unknown): value is string {
  return typeof value === 'string' && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)
    && value.split('.').every((part) => Number.isSafeInteger(Number(part)))
}

function newerVersion(a: string, b: string): string {
  const left = a.split('.').map(Number)
  const right = b.split('.').map(Number)
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) return left[index] > right[index] ? a : b
  }
  return a
}

function parseCache(value: unknown): VersionCache {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Codex catalog version cache.')
  const cache = value as Record<string, unknown>
  if (cache.version !== 1
    || Object.keys(cache).some((key) => !['version', 'checkedAt', 'candidateVersion', 'etag', 'successfulVersion'].includes(key))
    || (cache.checkedAt !== undefined && (typeof cache.checkedAt !== 'number' || !Number.isFinite(cache.checkedAt) || cache.checkedAt < 0))
    || (cache.candidateVersion !== undefined && !isStableVersion(cache.candidateVersion))
    || (cache.successfulVersion !== undefined && !isStableVersion(cache.successfulVersion))
    || (cache.etag !== undefined && (typeof cache.etag !== 'string' || /[\r\n]/.test(cache.etag)))
    || (cache.checkedAt !== undefined && cache.candidateVersion === undefined)
    || (cache.etag !== undefined && cache.candidateVersion === undefined)) {
    throw new Error('Unrecognized Codex catalog version cache; preserving the original file.')
  }
  return cache as unknown as VersionCache
}

/** Host-owned release discovery. A candidate is promoted only after a parsed model response. */
export class CodexCatalogVersionResolver {
  private cache: VersionCache = { version: 1 }
  private loaded = false
  private pending?: Promise<boolean>
  private failedAt?: number

  constructor(private readonly options: {
    fetch?: typeof fetch
    cachePath?: string
    now?: () => number
    onError?(error: unknown): void
  } = {}) {}

  private now() { return this.options.now?.() ?? Date.now() }

  private report(error: unknown) {
    if (this.options.onError) this.options.onError(error)
    else console.debug('[CodexCatalogVersion] Keeping the last working catalog version:', error instanceof Error ? error.message : String(error))
  }

  private load() {
    if (this.loaded) return
    this.loaded = true
    try {
      if (this.options.cachePath && existsSync(this.options.cachePath)) {
        this.cache = parseCache(JSON.parse(readFileSync(this.options.cachePath, 'utf8')) as unknown)
      }
    } catch (error) { this.report(error) }
  }

  private save() {
    const file = this.options.cachePath
    if (!file) return
    const temporary = `${file}.${randomUUID()}.tmp`
    try {
      // Do not overwrite a future schema or unknown fields after a downgrade.
      if (existsSync(file)) parseCache(JSON.parse(readFileSync(file, 'utf8')) as unknown)
      mkdirSync(path.dirname(file), { recursive: true })
      writeFileSync(temporary, JSON.stringify(this.cache), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      renameSync(temporary, file)
    } catch (error) { this.report(error) }
    finally {
      try { rmSync(temporary, { force: true }) } catch (error) { this.report(error) }
    }
  }

  private async check(): Promise<boolean> {
    try {
      const response = await (this.options.fetch ?? fetch)(RELEASE_URL, {
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': 'HongBaoShu-model-catalog',
          ...(this.cache.etag ? { 'If-None-Match': this.cache.etag } : {}),
        },
        credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(5_000),
      })
      if (response.status === 304 && this.cache.candidateVersion) {
        this.cache.checkedAt = this.now()
      } else {
        if (!response.ok) throw new Error(`Codex stable release lookup HTTP ${response.status}.`)
        const body: unknown = await response.json()
        const release = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : null
        const version = typeof release?.tag_name === 'string' ? release.tag_name.replace(/^rust-v/, '') : undefined
        if (release?.draft !== false || release.prerelease !== false || !isStableVersion(version)) {
          throw new Error('Codex release lookup did not return a stable version.')
        }
        this.cache = { ...this.cache, candidateVersion: version, checkedAt: this.now(), etag: response.headers.get('etag') ?? undefined }
      }
      this.failedAt = undefined
      this.save()
      return true
    } catch (error) {
      this.failedAt = this.now()
      this.report(error)
      return false
    }
  }

  async resolve(options: { force?: boolean } = {}): Promise<{ candidateVersion: string; fallbackVersion: string }> {
    this.load()
    const now = this.now()
    const lastCheck = this.failedAt ?? this.cache.checkedAt
    let checked = this.failedAt === undefined
    if (options.force || lastCheck === undefined || lastCheck > now || now - lastCheck >= CHECK_INTERVAL_MS) {
      // All accounts in a pool share one anonymous release lookup.
      this.pending ??= this.check().finally(() => { this.pending = undefined })
      checked = await this.pending
    } else if (this.pending) {
      checked = await this.pending
    }
    const fallbackVersion = this.cache.successfulVersion ?? OPENAI_CODEX_CATALOG_COMPATIBILITY_VERSION
    return {
      candidateVersion: checked && this.cache.candidateVersion
        ? newerVersion(this.cache.candidateVersion, fallbackVersion) : fallbackVersion,
      fallbackVersion,
    }
  }

  recordSuccess(version: string) {
    this.load()
    if (!isStableVersion(version)) return
    const successfulVersion = this.cache.successfulVersion ? newerVersion(version, this.cache.successfulVersion) : version
    if (successfulVersion === this.cache.successfulVersion) return
    this.cache.successfulVersion = successfulVersion
    this.save()
  }
}
