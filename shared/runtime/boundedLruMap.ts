// SPDX-License-Identifier: MPL-2.0
export class BoundedLruMap<Key, Value> {
  private readonly entries = new Map<Key, Value>()
  private readonly maxEntries: number

  constructor(maxEntries: number) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new TypeError('maxEntries must be a positive integer')
    }
    this.maxEntries = maxEntries
  }

  get size(): number {
    return this.entries.size
  }

  /** Inspection must not perturb eviction order. */
  peek(key: Key): Value | undefined {
    return this.entries.get(key)
  }

  get(key: Key): Value | undefined {
    if (!this.entries.has(key)) return undefined
    const value = this.entries.get(key)
    this.entries.delete(key)
    this.entries.set(key, value as Value)
    return value
  }

  has(key: Key): boolean {
    return this.entries.has(key)
  }

  set(key: Key, value: Value): this {
    this.setAndTakeEvicted(key, value)
    return this
  }

  setAndTakeEvicted(
    key: Key,
    value: Value,
  ): Readonly<{ key: Key; value: Value }> | undefined {
    this.entries.delete(key)
    this.entries.set(key, value)
    if (this.entries.size <= this.maxEntries) return undefined

    const oldest = this.entries.entries().next()
    if (oldest.done) return undefined
    const [oldestKey, oldestValue] = oldest.value
    this.entries.delete(oldestKey)
    return Object.freeze({ key: oldestKey, value: oldestValue })
  }

  delete(key: Key): boolean {
    return this.entries.delete(key)
  }

  deleteMatching(predicate: (value: Value, key: Key) => boolean): number {
    let deleted = 0
    for (const [key, value] of this.entries) {
      if (!predicate(value, key)) continue
      this.entries.delete(key)
      deleted += 1
    }
    return deleted
  }

  clear(): void {
    this.entries.clear()
  }

  keys(): IterableIterator<Key> {
    return this.entries.keys()
  }

  values(): IterableIterator<Value> {
    return this.entries.values()
  }

  entriesIterator(): IterableIterator<[Key, Value]> {
    return this.entries.entries()
  }
}
