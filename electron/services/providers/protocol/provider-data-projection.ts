// SPDX-License-Identifier: MPL-2.0
const OMIT_PROVIDER_VALUE = Symbol('omit-provider-value')
const SENSITIVE_PROVIDER_KEY_PARTS = [
  'apikey',
  'authorization',
  'authority',
  'cookie',
  'credential',
  'hostexecution',
  'password',
  'receipt',
  'secret',
  'token',
] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function isSensitiveProviderKey(key: string) {
  const compact = key.replace(/[^a-z0-9]/gi, '').toLowerCase()
  return SENSITIVE_PROVIDER_KEY_PARTS.some((part) => compact.includes(part))
}

function* projectProviderValue(
  value: unknown,
  seen: WeakSet<object>,
): Generator<unknown, unknown, unknown> {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'bigint') return value.toString()
  if (typeof value !== 'object') return OMIT_PROVIDER_VALUE
  if (seen.has(value)) return OMIT_PROVIDER_VALUE
  seen.add(value)

  try {
    if (Array.isArray(value)) {
      const projected: unknown[] = []
      for (let index = 0; index < value.length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index))
        if (!descriptor || !('value' in descriptor)) continue
        const next = yield descriptor.value
        if (next !== OMIT_PROVIDER_VALUE) projected.push(next)
      }
      return projected
    }
    if (!isRecord(value)) return OMIT_PROVIDER_VALUE
    const projected: Record<string, unknown> = {}
    for (const key in value) {
      if (!Object.hasOwn(value, key) || isSensitiveProviderKey(key)) continue
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor || !('value' in descriptor)) continue
      const next = yield descriptor.value
      if (next !== OMIT_PROVIDER_VALUE) {
        Object.defineProperty(projected, key, { value: next, enumerable: true, writable: true, configurable: true })
      }
    }
    return projected
  } finally {
    seen.delete(value)
  }
}

/**
 * Removes Host authorization material and cycles without clipping ordinary
 * evidence. Result windows belong to the issuing tool, which owns readback.
 */
export function projectProviderDataForModel(value: unknown): unknown {
  const seen = new WeakSet<object>()
  const frames = [projectProviderValue(value, seen)]
  let projected: unknown = OMIT_PROVIDER_VALUE
  while (frames.length > 0) {
    const step = frames[frames.length - 1]!.next(projected)
    if (step.done) {
      projected = step.value
      frames.pop()
    } else {
      frames.push(projectProviderValue(step.value, seen))
      projected = undefined
    }
  }
  return projected === OMIT_PROVIDER_VALUE ? undefined : projected
}
