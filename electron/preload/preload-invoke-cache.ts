// SPDX-License-Identifier: MPL-2.0
interface CachedInvokeEntry {
  expiresAtMs: number
  settled: boolean
  promise: Promise<unknown>
}

export class CoalescedInvokeCache {
  private readonly entries = new Map<string, CachedInvokeEntry>()
  private readonly maxSettledEntries: number
  private readonly maxInflightEntries: number
  private readonly now: () => number
  private inflightEntryCount = 0
  private expiryTimer: ReturnType<typeof setTimeout> | null = null
  private expiryTimerAtMs: number | null = null

  constructor(options: {
    maxSettledEntries: number
    maxInflightEntries?: number
    now?: () => number
  }) {
    if (!Number.isSafeInteger(options.maxSettledEntries) || options.maxSettledEntries < 1) {
      throw new TypeError('maxSettledEntries must be a positive integer')
    }
    const maxInflightEntries = options.maxInflightEntries ?? options.maxSettledEntries
    if (!Number.isSafeInteger(maxInflightEntries) || maxInflightEntries < 1) {
      throw new TypeError('maxInflightEntries must be a positive integer')
    }
    this.maxSettledEntries = options.maxSettledEntries
    this.maxInflightEntries = maxInflightEntries
    this.now = options.now ?? Date.now
  }

  invoke<T>(key: string, ttlMs: number, factory: () => Promise<T>): Promise<T> {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new TypeError('ttlMs must be positive')
    }
    const now = this.now()
    this.prune(now)
    this.scheduleExpiryPrune()
    const cached = this.entries.get(key)
    if (cached && (!cached.settled || cached.expiresAtMs > now)) {
      this.promote(key, cached)
      return cached.promise as Promise<T>
    }
    if (cached) this.entries.delete(key)

    if (this.inflightEntryCount >= this.maxInflightEntries) {
      return this.invokeUncached(factory)
    }

    let invoked: Promise<T>
    try {
      invoked = factory()
    } catch (error) {
      return Promise.reject(error)
    }

    let promise!: Promise<T>
    this.inflightEntryCount += 1
    promise = invoked.then(
      (result) => {
        const current = this.entries.get(key)
        if (current?.promise === promise) {
          current.settled = true
          current.expiresAtMs = this.now() + ttlMs
          this.promote(key, current)
          this.prune(this.now())
          this.scheduleExpiryPrune()
        }
        return result
      },
      (error) => {
        const current = this.entries.get(key)
        if (current?.promise === promise) this.entries.delete(key)
        throw error
      },
    ).finally(() => {
      this.inflightEntryCount = Math.max(0, this.inflightEntryCount - 1)
    })
    this.entries.set(key, {
      expiresAtMs: Number.POSITIVE_INFINITY,
      settled: false,
      promise,
    })
    return promise
  }

  clearMatchingPrefix(prefix: string): void {
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix)) this.entries.delete(key)
    }
    this.scheduleExpiryPrune()
  }

  clear(): void {
    this.entries.clear()
    this.clearExpiryTimer()
  }

  snapshotCountsForTests(): {
    entries: number
    inflightEntries: number
    settledEntries: number
  } {
    let settledEntries = 0
    for (const entry of this.entries.values()) {
      if (entry.settled) settledEntries += 1
    }
    return {
      entries: this.entries.size,
      inflightEntries: this.inflightEntryCount,
      settledEntries,
    }
  }

  private promote(key: string, entry: CachedInvokeEntry): void {
    this.entries.delete(key)
    this.entries.set(key, entry)
  }

  private prune(now: number): void {
    for (const [key, entry] of this.entries) {
      if (entry.settled && entry.expiresAtMs <= now) this.entries.delete(key)
    }
    let settledCount = 0
    for (const entry of this.entries.values()) {
      if (entry.settled) settledCount += 1
    }
    if (settledCount <= this.maxSettledEntries) return
    for (const [key, entry] of this.entries) {
      if (!entry.settled) continue
      this.entries.delete(key)
      settledCount -= 1
      if (settledCount <= this.maxSettledEntries) break
    }
  }

  private invokeUncached<T>(factory: () => Promise<T>): Promise<T> {
    try {
      return factory()
    } catch (error) {
      return Promise.reject(error)
    }
  }

  private scheduleExpiryPrune(): void {
    let nextExpiryAtMs = Number.POSITIVE_INFINITY
    for (const entry of this.entries.values()) {
      if (entry.settled) {
        nextExpiryAtMs = Math.min(nextExpiryAtMs, entry.expiresAtMs)
      }
    }
    if (!Number.isFinite(nextExpiryAtMs)) {
      this.clearExpiryTimer()
      return
    }
    if (this.expiryTimer && this.expiryTimerAtMs === nextExpiryAtMs) {
      return
    }

    this.clearExpiryTimer()
    this.expiryTimerAtMs = nextExpiryAtMs
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = null
      this.expiryTimerAtMs = null
      this.prune(this.now())
      this.scheduleExpiryPrune()
    }, Math.max(0, nextExpiryAtMs - this.now()))
  }

  private clearExpiryTimer(): void {
    if (this.expiryTimer) {
      clearTimeout(this.expiryTimer)
      this.expiryTimer = null
    }
    this.expiryTimerAtMs = null
  }
}
