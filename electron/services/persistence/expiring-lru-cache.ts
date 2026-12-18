// SPDX-License-Identifier: MPL-2.0
export interface ExpiringLruCacheOptions {
  maxEntries: number
  now?: () => number
}

interface ExpiringEntry<Value> {
  value: Value
  expiresAtMs: number
}

export class ExpiringLruCache<Value> {
  private readonly entries = new Map<string, ExpiringEntry<Value>>()
  private readonly maxEntries: number
  private readonly now: () => number

  constructor(options: ExpiringLruCacheOptions) {
    if (!Number.isSafeInteger(options.maxEntries) || options.maxEntries < 1) {
      throw new TypeError('maxEntries must be a positive integer')
    }
    this.maxEntries = options.maxEntries
    this.now = options.now ?? Date.now
  }

  get(key: string): Value | undefined {
    this.pruneExpired()
    const entry = this.entries.get(key)
    if (!entry) return undefined
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry.value
  }

  set(key: string, value: Value, ttlMs: number) {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new TypeError('ttlMs must be positive')
    this.pruneExpired()
    this.entries.delete(key)
    this.entries.set(key, { value, expiresAtMs: this.now() + ttlMs })
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (typeof oldest !== 'string') break
      this.entries.delete(oldest)
    }
  }

  clear() {
    this.entries.clear()
  }

  private pruneExpired() {
    const now = this.now()
    for (const [key, entry] of this.entries) {
      if (entry.expiresAtMs <= now) this.entries.delete(key)
    }
  }
}
