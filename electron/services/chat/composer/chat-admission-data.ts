// SPDX-License-Identifier: MPL-2.0

// In Unicode mode a paired surrogate is one scalar, so only isolated halves match.
export function isWellFormedUtf16(value: string): boolean {
  return !/\p{Surrogate}/u.test(value)
}

// Read only own enumerable data properties. Never invoke a getter on a draft or quote.
export function readExactRecord(
  value: unknown,
  allowedKeys: ReadonlySet<string>,
  requiredKeys: readonly string[] = [],
): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return null
  const record = Object.create(null) as Record<string, unknown>
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !allowedKeys.has(key)) return null
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor?.enumerable || !('value' in descriptor)) return null
    record[key] = descriptor.value
  }
  return requiredKeys.every(key => Object.hasOwn(record, key)) ? record : null
}

export function readDenseDataArray(value: unknown): readonly unknown[] | null {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return null
  if (
    Object.getOwnPropertySymbols(value).length > 0
    || Object.getOwnPropertyNames(value).length !== value.length + 1
  ) return null
  const result: unknown[] = new Array(value.length)
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, index)
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return null
    result[index] = descriptor.value
  }
  return Object.freeze(result)
}

export function boundedTrimmedString(value: unknown, maxBytes: number): string | null {
  if (typeof value !== 'string' || value.length > maxBytes || !isWellFormedUtf16(value)) return null
  const normalized = value.trim()
  if (!normalized || Buffer.byteLength(normalized, 'utf8') > maxBytes) return null
  return normalized
}
