// SPDX-License-Identifier: MPL-2.0
import type { McpServerInspectionResult } from '@shared/extensions/mcp'

export const MCP_DISCOVERY_INSPECTION_CACHE_MAX_ENTRIES = 128

type CacheEntry = {
  readonly key: string
  readonly serverId: string
  readonly controller: AbortController
  promise: Promise<McpServerInspectionResult>
  readonly sequence: number
  waiterCount: number
  settled: boolean
  cachedValue?: McpServerInspectionResult
  expiresAtMs?: number
}

export interface McpDiscoveryInspectionCacheOptions {
  maxEntries?: number
  now?: () => number
}

export interface McpDiscoveryInspectionRequest {
  key: string
  serverId: string
  load: (signal: AbortSignal) => Promise<McpServerInspectionResult>
  signal?: AbortSignal
  cacheWhen?: (result: Readonly<McpServerInspectionResult>) => boolean
}

function abortedError() {
  return new Error('mcp_discovery_aborted')
}

/**
 * Bounded Main-owned cache for provider-neutral MCP initialization and catalog
 * discovery. Capacity only evicts completed cached results, not active requests
 * or services. Completed results require a server-declared catalog expiry;
 * without one, a closed inspection cannot receive invalidation notifications.
 * A shared request owns its AbortSignal; individual callers may
 * leave without cancelling other waiters, while the last departing waiter
 * cancels an otherwise orphaned discovery process.
 */
export class McpDiscoveryInspectionCache {
  private readonly entries = new Map<string, CacheEntry>()
  private readonly observedServerInfo = new Map<string, NonNullable<McpServerInspectionResult['serverInfo']>>()
  private readonly maxEntries: number
  private readonly now: () => number
  private nextSequence = 0

  constructor(options: McpDiscoveryInspectionCacheOptions = {}) {
    this.maxEntries = options.maxEntries ?? MCP_DISCOVERY_INSPECTION_CACHE_MAX_ENTRIES
    this.now = options.now ?? Date.now
  }

  read(key: string): McpServerInspectionResult | undefined {
    this.pruneExpired()
    return this.entries.get(key)?.cachedValue
  }

  readObservedServerInfo(serverId: string): McpServerInspectionResult['serverInfo'] {
    return this.observedServerInfo.get(serverId)
  }

  async getOrLoad(input: McpDiscoveryInspectionRequest): Promise<McpServerInspectionResult> {
    if (input.signal?.aborted) throw abortedError()
    this.pruneExpired()

    let entry = this.entries.get(input.key)
    if (!entry) {
      entry = this.createEntry(input)
      this.entries.set(input.key, entry)
    }

    if (entry.cachedValue !== undefined) {
      return entry.cachedValue
    }

    entry.waiterCount += 1
    try {
      return await this.waitForCaller(entry.promise, input.signal)
    } finally {
      entry.waiterCount -= 1
      if (!entry.settled && entry.waiterCount === 0) {
        if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key)
        entry.controller.abort()
      }
    }
  }

  invalidate(serverId?: string) {
    if (serverId === undefined) {
      this.observedServerInfo.clear()
    } else {
      this.observedServerInfo.delete(serverId)
    }
    for (const [key, entry] of this.entries) {
      if (serverId !== undefined && entry.serverId !== serverId) continue
      this.entries.delete(key)
      if (!entry.settled) entry.controller.abort()
    }
  }

  private recordObservedServerInfo(
    serverId: string,
    serverInfo: NonNullable<McpServerInspectionResult['serverInfo']>,
  ) {
    const name = typeof serverInfo.name === 'string' && serverInfo.name.trim() ? serverInfo.name.trim() : undefined
    const version = typeof serverInfo.version === 'string' && serverInfo.version.trim() ? serverInfo.version.trim() : undefined
    if (!name && !version) return
    this.observedServerInfo.delete(serverId)
    this.observedServerInfo.set(serverId, {
      ...(name ? { name } : {}),
      ...(version ? { version } : {}),
    })
    while (this.observedServerInfo.size > this.maxEntries) {
      const oldestKey = this.observedServerInfo.keys().next().value
      if (oldestKey === undefined) break
      this.observedServerInfo.delete(oldestKey)
    }
  }

  private createEntry(input: McpDiscoveryInspectionRequest): CacheEntry {
    const controller = new AbortController()
    const entry = {
      key: input.key,
      serverId: input.serverId,
      controller,
      sequence: ++this.nextSequence,
      waiterCount: 0,
      settled: false,
    } as CacheEntry

    entry.promise = Promise.resolve()
      .then(() => input.load(controller.signal))
      .then((result) => {
        entry.settled = true
        if (controller.signal.aborted) {
          if (this.entries.get(input.key) === entry) this.entries.delete(input.key)
          throw abortedError()
        }
        if (this.entries.get(input.key) !== entry) {
          return result
        }
        if (result.ok && result.serverInfo) {
          this.recordObservedServerInfo(input.serverId, result.serverInfo)
        }
        const canCache = (input.cacheWhen ?? ((value) => value.ok))(result)
          && (
            result.catalogExpiresAt === undefined
            || (Number.isFinite(result.catalogExpiresAt) && result.catalogExpiresAt > this.now())
          )
        if (canCache) {
          entry.cachedValue = result
          entry.expiresAtMs = result.catalogExpiresAt
          this.pruneExpired()
          this.trimCachedEntries()
        } else {
          this.entries.delete(input.key)
        }
        return result
      }, (error: unknown) => {
        entry.settled = true
        if (this.entries.get(input.key) === entry) this.entries.delete(input.key)
        throw error
      })
    return entry
  }

  private async waitForCaller(
    promise: Promise<McpServerInspectionResult>,
    signal?: AbortSignal,
  ): Promise<McpServerInspectionResult> {
    if (!signal) return await promise
    if (signal.aborted) throw abortedError()
    return await new Promise<McpServerInspectionResult>((resolve, reject) => {
      const onAbort = () => {
        signal.removeEventListener('abort', onAbort)
        reject(abortedError())
      }
      signal.addEventListener('abort', onAbort, { once: true })
      promise.then(
        (value) => {
          signal.removeEventListener('abort', onAbort)
          resolve(value)
        },
        (error: unknown) => {
          signal.removeEventListener('abort', onAbort)
          reject(error)
        },
      )
    })
  }

  private pruneExpired() {
    const nowMs = this.now()
    for (const [key, entry] of this.entries) {
      if (entry.expiresAtMs !== undefined && entry.expiresAtMs <= nowMs) {
        this.entries.delete(key)
      }
    }
  }

  private trimCachedEntries() {
    const completed = [...this.entries.values()]
      .filter(entry => entry.cachedValue !== undefined)
      .sort((left, right) => left.sequence - right.sequence)
    for (const entry of completed.slice(0, Math.max(0, completed.length - this.maxEntries))) {
      this.entries.delete(entry.key)
    }
  }
}

export const mcpDiscoveryInspectionCache = new McpDiscoveryInspectionCache()

export function invalidateMcpDiscoveryInspectionCache(serverId?: string) {
  mcpDiscoveryInspectionCache.invalidate(serverId)
}
