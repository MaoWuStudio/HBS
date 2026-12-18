// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { BrowserHistoryEntry } from '@shared/browser/browserLibrary'
import { projectSourceFavicon } from '@shared/runtime/readback/webSources'
import { readConfigDocument, replaceConfigDocumentAtomically } from '../config/config-file-persistence'
import { isLoopbackHostname, normalizeWebsiteHostname } from './browser-favicon'

export interface BrowserHistoryOptions {
  persistMode?: 'sync' | 'coalesced'
  coalesceMs?: number
}

interface FileStatSignature {
  mtimeMs: number
  ctimeMs: number
  size: number
  ino: number
}

interface LoadedHistoryCache {
  stat: FileStatSignature | null
  stored: Record<string, unknown>
  hostFavicons: Record<string, string>
  raw: unknown[]
  rows: BrowserHistoryEntry[]
  byId: Map<string, BrowserHistoryEntry>
  rawById: Map<string, Record<string, unknown>>
  hostById: Map<string, string | null>
  hostsMissingIcon: Set<string>
  hasInvalidRows: boolean
}

function readStatSignature(filename: string): FileStatSignature | null | 'error' {
  try {
    const stat = fs.statSync(filename)
    return { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, ino: stat.ino }
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'ENOENT') {
      return null
    }
    return 'error'
  }
}

function sameStat(a: FileStatSignature | null, b: FileStatSignature | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.size === b.size && a.ino === b.ino
}

function extractShareableHost(urlValue: string): string | null {
  const parsed = URL.parse(urlValue)
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return null
  if (isLoopbackHostname(parsed.hostname)) return null
  const normalized = normalizeWebsiteHostname(parsed.hostname)
  return normalized || null
}

function normalizeHistoryFavicon(value: unknown, validCache: Set<string>): string | undefined {
  if (typeof value !== 'string' || !value) return undefined
  if (validCache.has(value)) return value
  const safe = projectSourceFavicon(value)
  if (safe) validCache.add(safe)
  return safe
}

const activeCoalescedByPath = new Map<string, BrowserHistory>()

/** User navigation history is independent of live tabs and translation records. */
export class BrowserHistory {
  private readonly canonicalPath: string
  private readonly persistMode: 'sync' | 'coalesced'
  private readonly coalesceMs: number
  private cache: LoadedHistoryCache | null = null
  private dirty = false
  private superseded = false
  private writeTimer: ReturnType<typeof setTimeout> | null = null
  private writeInFlight: Promise<void> | null = null
  private pendingRewrite = false

  constructor(private readonly filename: string, options: BrowserHistoryOptions = {}) {
    this.canonicalPath = path.resolve(filename)
    this.persistMode = options.persistMode ?? 'sync'
    this.coalesceMs = options.coalesceMs ?? 150
    const previous = activeCoalescedByPath.get(this.canonicalPath)
    if (previous && previous !== this) {
      previous.supersede()
    }
    if (this.persistMode === 'coalesced') {
      activeCoalescedByPath.set(this.canonicalPath, this)
    }
  }

  private supersede(): void {
    this.superseded = true
    if (this.writeTimer) {
      clearTimeout(this.writeTimer)
      this.writeTimer = null
    }
    if (this.cache && (this.dirty || this.pendingRewrite)) {
      const diskStat = readStatSignature(this.filename)
      if (diskStat !== 'error' && sameStat(this.cache.stat, diskStat)) {
        try {
          this.writeSync(this.cache)
        } catch {
          // Ignore best-effort flush when a superseded test instance's directory was removed.
        }
      }
    }
    this.dirty = false
    this.pendingRewrite = false
    if (activeCoalescedByPath.get(this.canonicalPath) === this) {
      activeCoalescedByPath.delete(this.canonicalPath)
    }
  }

  private emptyCache(): LoadedHistoryCache {
    return {
      stat: null,
      stored: {},
      hostFavicons: {},
      raw: [],
      rows: [],
      byId: new Map(),
      rawById: new Map(),
      hostById: new Map(),
      hostsMissingIcon: new Set(),
      hasInvalidRows: false,
    }
  }

  private ensureLoaded(): LoadedHistoryCache {
    if (this.cache && (this.dirty || this.writeInFlight !== null)) {
      return this.cache
    }
    const stat = readStatSignature(this.filename)
    if (stat !== 'error' && this.cache && sameStat(this.cache.stat, stat)) {
      return this.cache
    }
    if (stat === null) {
      this.cache = this.emptyCache()
      return this.cache
    }

    const document = readConfigDocument(this.filename)
    if (document.status === 'absent') {
      this.cache = this.emptyCache()
      return this.cache
    }
    if (document.status !== 'valid' || document.parsed.schemaVersion !== 1 || !Array.isArray(document.parsed.entries)) {
      this.cache = null
      throw new Error('browser_history_unreadable')
    }

    const validFaviconCache = new Set<string>()
    const hostFavicons: Record<string, string> = {}
    const storedHostFavicons = document.parsed.hostFavicons
    if (storedHostFavicons && typeof storedHostFavicons === 'object' && !Array.isArray(storedHostFavicons)) {
      for (const [host, icon] of Object.entries(storedHostFavicons as Record<string, unknown>)) {
        const normalizedHost = normalizeWebsiteHostname(host)
        const safeIcon = normalizeHistoryFavicon(icon, validFaviconCache)
        if (normalizedHost && safeIcon) hostFavicons[normalizedHost] = safeIcon
      }
    }

    const raw: unknown[] = document.parsed.entries
    const claims = new Map<string, number>()
    for (const value of raw) {
      if (!value || typeof value !== 'object' || !('id' in value) || typeof value.id !== 'string') continue
      claims.set(value.id, (claims.get(value.id) ?? 0) + 1)
    }

    const rows: BrowserHistoryEntry[] = []
    const byId = new Map<string, BrowserHistoryEntry>()
    const rawById = new Map<string, Record<string, unknown>>()
    const hostById = new Map<string, string | null>()

    for (const value of raw) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue
      const row = value as Record<string, unknown>
      if (typeof row.id !== 'string' || claims.get(row.id) !== 1 || typeof row.url !== 'string' || typeof row.title !== 'string'
        || typeof row.visitedAt !== 'number' || !Number.isFinite(new Date(row.visitedAt).getTime())
        || row.sessionId !== null && typeof row.sessionId !== 'string' || row.workspaceId !== null && typeof row.workspaceId !== 'string') {
        continue
      }
      const parsed = URL.parse(row.url)
      if (!parsed || !['https:', 'http:', 'file:'].includes(parsed.protocol) || parsed.username || parsed.password) {
        continue
      }
      const shareableHost = (parsed.protocol === 'http:' || parsed.protocol === 'https:') && !isLoopbackHostname(parsed.hostname)
        ? normalizeWebsiteHostname(parsed.hostname) || null
        : null
      let safeIcon: string | undefined
      if ('faviconUrl' in row && row.faviconUrl !== undefined) {
        safeIcon = normalizeHistoryFavicon(row.faviconUrl, validFaviconCache)
        if (!safeIcon) delete row.faviconUrl
      }
      if (shareableHost && safeIcon && !hostFavicons[shareableHost]) {
        hostFavicons[shareableHost] = safeIcon
      }
      const effectiveIcon = safeIcon ?? (shareableHost ? hostFavicons[shareableHost] : undefined)
      const entry: BrowserHistoryEntry = {
        id: row.id,
        url: row.url,
        title: row.title,
        visitedAt: row.visitedAt,
        sessionId: row.sessionId,
        workspaceId: row.workspaceId,
        ...(effectiveIcon ? { faviconUrl: effectiveIcon } : {}),
      }
      rows.push(entry)
      byId.set(entry.id, entry)
      rawById.set(entry.id, row)
      hostById.set(entry.id, shareableHost)
    }

    // Backfill shared host icons discovered later in the file for earlier rows of the same host.
    const hostsMissingIcon = new Set<string>()
    for (const entry of rows) {
      if (entry.faviconUrl) continue
      const host = hostById.get(entry.id)
      if (!host) continue
      if (hostFavicons[host]) {
        entry.faviconUrl = hostFavicons[host]
      } else {
        hostsMissingIcon.add(host)
      }
    }

    rows.sort((a, b) => b.visitedAt - a.visitedAt)

    const currentStat = stat === 'error' ? readStatSignature(this.filename) : stat
    this.cache = {
      stat: currentStat === 'error' ? null : currentStat,
      stored: document.parsed,
      hostFavicons,
      raw,
      rows,
      byId,
      rawById,
      hostById,
      hostsMissingIcon,
      hasInvalidRows: rows.length !== raw.length,
    }
    return this.cache
  }

  private serialize(cache: LoadedHistoryCache): string {
    const compactedEntries = cache.raw.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item
      const row = item as Record<string, unknown>
      if (typeof row.id !== 'string' || cache.rawById.get(row.id) !== row) return item
      const host = cache.hostById.get(row.id)
      const sharedIcon = host ? cache.hostFavicons[host] : undefined
      if (sharedIcon && row.faviconUrl === sharedIcon) {
        const { faviconUrl: _omitted, ...rest } = row
        return rest
      }
      return row
    })
    const activeHosts = new Set<string>()
    for (const host of cache.hostById.values()) {
      if (host) activeHosts.add(host)
    }
    const prunedHostFavicons: Record<string, string> = {}
    for (const [host, icon] of Object.entries(cache.hostFavicons)) {
      if (activeHosts.has(host)) prunedHostFavicons[host] = icon
    }
    const { hostFavicons: _oldHostFavicons, ...restStored } = cache.stored
    return JSON.stringify({
      ...restStored,
      schemaVersion: 1,
      ...(Object.keys(prunedHostFavicons).length ? { hostFavicons: prunedHostFavicons } : {}),
      entries: compactedEntries,
    })
  }

  private writeSync(cache: LoadedHistoryCache): void {
    if (this.writeTimer) {
      clearTimeout(this.writeTimer)
      this.writeTimer = null
    }
    this.dirty = false
    this.pendingRewrite = false
    const contents = this.serialize(cache)
    replaceConfigDocumentAtomically(this.filename, contents)
    try {
      fs.rmSync(`${this.filename}.bak`, { force: true })
    } catch {
      // Ignore best-effort cleanup of legacy backup file.
    }
    const stat = readStatSignature(this.filename)
    cache.stat = stat === 'error' ? null : stat
  }

  private scheduleWrite(): void {
    if (this.superseded) return
    this.dirty = true
    if (this.writeInFlight) {
      this.pendingRewrite = true
      return
    }
    if (this.writeTimer) return
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null
      void this.drainAsyncWrite()
    }, this.coalesceMs)
    this.writeTimer.unref?.()
  }

  private async drainAsyncWrite(): Promise<void> {
    if (this.superseded || !this.cache || (!this.dirty && !this.pendingRewrite)) return
    const cache = this.cache
    this.dirty = false
    this.pendingRewrite = false
    const contents = this.serialize(cache)
    const dir = path.dirname(this.filename)
    const tempPath = path.join(dir, `.${path.basename(this.filename)}.write-${process.pid}-${randomUUID()}.tmp`)
    const task = (async () => {
      try {
        await fs.promises.mkdir(dir, { recursive: true })
        await fs.promises.writeFile(tempPath, contents, { encoding: 'utf8', mode: 0o600 })
        if (this.superseded) {
          await fs.promises.rm(tempPath, { force: true }).catch(() => undefined)
          return
        }
        await fs.promises.rename(tempPath, this.filename)
        await fs.promises.rm(`${this.filename}.bak`, { force: true }).catch(() => undefined)
        if (!this.superseded && !this.dirty && !this.pendingRewrite && this.cache === cache) {
          const stat = readStatSignature(this.filename)
          cache.stat = stat === 'error' ? null : stat
        }
      } catch (error) {
        await fs.promises.rm(tempPath, { force: true }).catch(() => undefined)
        if (!this.superseded) {
          console.warn('[browser-history] Async history persist failed:', error)
        }
      } finally {
        this.writeInFlight = null
        if (!this.superseded && (this.dirty || this.pendingRewrite)) {
          this.scheduleWrite()
        }
      }
    })()
    this.writeInFlight = task
    await task
  }

  private persist(cache: LoadedHistoryCache, immediate = false): void {
    if (immediate || this.persistMode === 'sync') {
      this.writeSync(cache)
    } else {
      this.scheduleWrite()
    }
  }

  flushSync(): void {
    if (!this.cache || (!this.dirty && !this.pendingRewrite)) {
      if (this.writeTimer) {
        clearTimeout(this.writeTimer)
        this.writeTimer = null
      }
      return
    }
    this.writeSync(this.cache)
  }

  list(): BrowserHistoryEntry[] {
    return this.snapshot().rows
  }

  snapshot(): { rows: BrowserHistoryEntry[]; issue?: string } {
    const cache = this.ensureLoaded()
    return {
      rows: cache.rows.map((row) => ({ ...row })),
      ...(cache.hasInvalidRows ? { issue: '部分浏览历史无法读取，原始记录已保留。' } : {}),
    }
  }

  /**
   * Projects history entries for IPC transport without repeating the same base64
   * host favicon string on thousands of historical visits for the same domain.
   * The most recent matching visit per host carries the shared host favicon, so
   * host-indexed UI lookups keep full icon coverage at a fraction of the IPC cost.
   */
  snapshotForTransport(filter?: (row: BrowserHistoryEntry) => boolean): { rows: BrowserHistoryEntry[]; issue?: string } {
    const cache = this.ensureLoaded()
    const seenSharedHosts = new Set<string>()
    const projected: BrowserHistoryEntry[] = []
    for (const row of cache.rows) {
      if (filter && !filter(row)) continue
      const host = cache.hostById.get(row.id)
      const sharedIcon = host ? cache.hostFavicons[host] : undefined
      if (host && sharedIcon && row.faviconUrl === sharedIcon) {
        if (seenSharedHosts.has(host)) {
          const { faviconUrl: _shared, ...rest } = row
          projected.push(rest)
          continue
        }
        seenSharedHosts.add(host)
      }
      projected.push({ ...row })
    }
    return {
      rows: projected,
      ...(cache.hasInvalidRows ? { issue: '部分浏览历史无法读取，原始记录已保留。' } : {}),
    }
  }

  merge(entries: readonly Pick<BrowserHistoryEntry, 'url' | 'title' | 'visitedAt'>[]) {
    const cache = this.ensureLoaded()
    const key = (row: { url: string; visitedAt: number }) => `${row.visitedAt}\0${row.url}`
    const known = new Set(cache.rows.map(key))
    const added: BrowserHistoryEntry[] = []
    for (const entry of entries) {
      const parsed = URL.parse(entry.url)
      if (!parsed || !['https:', 'http:', 'file:'].includes(parsed.protocol) || parsed.username || parsed.password) continue
      const identity = key(entry)
      if (known.has(identity)) continue
      known.add(identity)
      const host = extractShareableHost(entry.url)
      const sharedIcon = host ? cache.hostFavicons[host] : undefined
      const row: BrowserHistoryEntry = {
        ...entry,
        id: randomUUID(),
        sessionId: null,
        workspaceId: null,
        ...(sharedIcon ? { faviconUrl: sharedIcon } : {}),
      }
      added.push(row)
      cache.byId.set(row.id, row)
      cache.hostById.set(row.id, host)
      if (host && !sharedIcon) cache.hostsMissingIcon.add(host)
    }
    if (added.length) {
      const addedRaw: Record<string, unknown>[] = added.map((row) => {
        const { faviconUrl: _shared, ...rawRow } = row
        cache.rawById.set(row.id, rawRow)
        return rawRow
      })
      cache.raw = [...addedRaw, ...cache.raw]
      cache.rows.push(...added)
      cache.rows.sort((a, b) => b.visitedAt - a.visitedAt)
      this.persist(cache, true)
    }
    return added.length
  }

  visit(input: Omit<BrowserHistoryEntry, 'id' | 'visitedAt'>): string {
    const cache = this.ensureLoaded()
    const safeFavicon = projectSourceFavicon(input.faviconUrl)
    const { faviconUrl: _ignored, ...rest } = input
    const host = extractShareableHost(rest.url)
    if (host && safeFavicon) {
      cache.hostFavicons[host] = safeFavicon
    }
    const effectiveIcon = safeFavicon ?? (host ? cache.hostFavicons[host] : undefined)
    const visitedAt = Date.now()
    const entry: BrowserHistoryEntry = {
      ...rest,
      ...(effectiveIcon ? { faviconUrl: effectiveIcon } : {}),
      id: randomUUID(),
      visitedAt,
    }
    const rawEntry: Record<string, unknown> = {
      ...rest,
      id: entry.id,
      visitedAt,
      ...(safeFavicon && (!host || cache.hostFavicons[host] !== safeFavicon) ? { faviconUrl: safeFavicon } : {}),
    }
    cache.raw.unshift(rawEntry)
    cache.byId.set(entry.id, entry)
    cache.rawById.set(entry.id, rawEntry)
    cache.hostById.set(entry.id, host)
    if (host && !effectiveIcon) cache.hostsMissingIcon.add(host)
    if (cache.rows.length === 0 || visitedAt >= cache.rows[0].visitedAt) {
      cache.rows.unshift(entry)
    } else {
      cache.rows.push(entry)
      cache.rows.sort((a, b) => b.visitedAt - a.visitedAt)
    }
    this.persist(cache)
    return entry.id
  }

  title(id: string, title: string): boolean {
    const cache = this.ensureLoaded()
    const entry = cache.byId.get(id)
    if (!entry || entry.title === title) return false
    entry.title = title
    const rawEntry = cache.rawById.get(id)
    if (rawEntry) rawEntry.title = title
    this.persist(cache)
    return true
  }

  favicon(id: string, faviconUrl: string): boolean {
    const safe = projectSourceFavicon(faviconUrl)
    if (!safe) return false
    const cache = this.ensureLoaded()
    const entry = cache.byId.get(id)
    if (!entry || entry.faviconUrl === safe) return false
    entry.faviconUrl = safe
    const host = cache.hostById.get(id)
    const rawEntry = cache.rawById.get(id)
    if (host) {
      cache.hostFavicons[host] = safe
      if (rawEntry) delete rawEntry.faviconUrl
    } else if (rawEntry) {
      rawEntry.faviconUrl = safe
    }
    this.persist(cache)
    return true
  }

  faviconForHost(hostname: string, faviconUrl: string): boolean {
    const safe = projectSourceFavicon(faviconUrl)
    const targetHost = normalizeWebsiteHostname(hostname)
    if (!safe || !targetHost) return false
    const cache = this.ensureLoaded()
    if (cache.hostFavicons[targetHost] === safe && !cache.hostsMissingIcon.has(targetHost)) {
      return false
    }
    const previousShared = cache.hostFavicons[targetHost]
    let updated = previousShared !== safe
    let matchedAnyRow = false
    for (const row of cache.rows) {
      if (cache.hostById.get(row.id) !== targetHost) continue
      matchedAnyRow = true
      if (!row.faviconUrl || (previousShared && row.faviconUrl === previousShared)) {
        row.faviconUrl = safe
        updated = true
      }
    }
    cache.hostsMissingIcon.delete(targetHost)
    if (!matchedAnyRow) return false
    if (!updated) return false
    cache.hostFavicons[targetHost] = safe
    this.persist(cache)
    return true
  }

  remove(ids: Set<string>) {
    const cache = this.ensureLoaded()
    const removedRaw = new Set<unknown>()
    const removedIds = new Set<string>()
    for (const id of ids) {
      const rawEntry = cache.rawById.get(id)
      if (!rawEntry) continue
      removedRaw.add(rawEntry)
      removedIds.add(id)
    }
    if (removedIds.size === 0) return
    cache.raw = cache.raw.filter((item) => !removedRaw.has(item))
    cache.rows = cache.rows.filter((row) => !removedIds.has(row.id))
    for (const id of removedIds) {
      cache.byId.delete(id)
      cache.rawById.delete(id)
      cache.hostById.delete(id)
    }
    cache.hasInvalidRows = cache.rows.length !== cache.raw.length
    this.persist(cache, true)
  }
}
