// SPDX-License-Identifier: MPL-2.0
/** Request usage reported by providers, including partial cache-write breakdowns. */
export const CACHE_TTLS = ['5m', '1h', '30m', '12h'] as const
export type CacheTTL = typeof CACHE_TTLS[number]

export interface CacheUsage {
  input?: number
  output?: number
  read?: number
  write?: number
  writes?: Partial<Record<CacheTTL, number>>
}

export function normalizeCacheWritesByTtl(value: unknown): CacheUsage['writes'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const writes: Partial<Record<CacheTTL, number>> = {}
  for (const ttl of CACHE_TTLS) {
    const count = (value as Record<string, unknown>)[ttl]
    if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) writes[ttl] = count
  }
  return Object.keys(writes).length ? writes : undefined
}

export function ordinaryInputTokens({ input, read, write }: CacheUsage) {
  return input !== undefined && read !== undefined && write !== undefined && read + write <= input
    ? input - read - write : undefined
}

export function inconsistentCacheUsage({ input, read, write, writes, output }: CacheUsage): boolean {
  if ([input, read, write, output, ...Object.values(writes ?? {})].some(n => n !== undefined
    && (!Number.isSafeInteger(n) || n < 0))) return true
  if (input !== undefined && (read ?? 0) + (write ?? 0) > input) return true
  return !!writes && write !== undefined && Object.values(writes).reduce((sum, n) => sum + n, 0) !== write
}
