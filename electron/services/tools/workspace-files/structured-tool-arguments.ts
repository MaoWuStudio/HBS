// SPDX-License-Identifier: MPL-2.0
export function numberLike(value: unknown) {
  if (typeof value === 'number') return value
  if (typeof value === 'string' && value.trim()) return Number(value.trim())
  return Number.NaN
}

export function toPositiveInt(value: unknown, fallback: number, max = Number.MAX_SAFE_INTEGER) {
  const numericValue = numberLike(value)
  if (!Number.isFinite(numericValue)) return fallback
  return Math.max(1, Math.min(max, Math.trunc(numericValue)))
}

export function optionalPositiveInt(...values: unknown[]) {
  for (const value of values) {
    const numericValue = numberLike(value)
    if (Number.isFinite(numericValue)) {
      return Math.max(1, Math.trunc(numericValue))
    }
  }
  return null
}

export function optionalNonNegativeInt(...values: unknown[]) {
  for (const value of values) {
    const numericValue = numberLike(value)
    if (Number.isFinite(numericValue)) {
      return Math.max(0, Math.trunc(numericValue))
    }
  }
  return null
}

function hasDefinedOwn(input: Record<string, unknown>, key: string) {
  return hasOwn(input, key) && input[key] !== undefined && input[key] !== null
}

export function strictIntegerArg(
  input: Record<string, unknown>,
  key: string,
  minimum: number,
  maximum = Number.MAX_SAFE_INTEGER,
) {
  if (!hasDefinedOwn(input, key)) return null
  const value = input[key]
  if (
    typeof value !== 'number'
    || !Number.isInteger(value)
    || value < minimum
    || value > maximum
  ) {
    throw new Error(`${key} must be an integer between ${minimum} and ${maximum}`)
  }
  return value
}

export function compatibleIntegerArg(input: Record<string, unknown>, options: {
  canonicalKey: string
  legacyKeys: string[]
  minimum: number
  maximum?: number
}) {
  const maximum = options.maximum ?? Number.MAX_SAFE_INTEGER
  const canonical = strictIntegerArg(
    input,
    options.canonicalKey,
    options.minimum,
    maximum,
  )
  let legacy: number | null = null
  for (const key of options.legacyKeys) {
    if (!hasDefinedOwn(input, key)) continue
    const value = numberLike(input[key])
    if (!Number.isInteger(value) || value < options.minimum) {
      throw new Error(`${key} must be an integer greater than or equal to ${options.minimum}`)
    }
    const bounded = Math.min(maximum, value)
    if (legacy !== null && legacy !== bounded) {
      throw new Error(`${options.legacyKeys.join('/')} contain conflicting values`)
    }
    legacy = bounded
  }
  if (canonical !== null && legacy !== null && canonical !== legacy) {
    throw new Error(`${options.canonicalKey} conflicts with a legacy argument`)
  }
  return canonical ?? legacy
}

export function compatibleStringArg(
  input: Record<string, unknown>,
  canonicalKey: string,
  legacyKeys: string[],
) {
  const canonicalValue = hasDefinedOwn(input, canonicalKey)
    ? input[canonicalKey]
    : undefined
  if (
    canonicalValue !== undefined
    && (typeof canonicalValue !== 'string' || !canonicalValue.trim())
  ) {
    throw new Error(`${canonicalKey} must be a non-empty string`)
  }
  const canonical = typeof canonicalValue === 'string' ? canonicalValue.trim() : undefined
  let legacy: string | undefined
  for (const key of legacyKeys) {
    if (!hasDefinedOwn(input, key)) continue
    const value = input[key]
    if (typeof value !== 'string' || !value.trim()) {
      throw new Error(`${key} must be a non-empty string`)
    }
    const normalized = value.trim()
    if (legacy !== undefined && legacy !== normalized) {
      throw new Error(`${legacyKeys.join('/')} contain conflicting values`)
    }
    legacy = normalized
  }
  if (canonical !== undefined && legacy !== undefined && canonical !== legacy) {
    throw new Error(`${canonicalKey} conflicts with a legacy argument`)
  }
  return canonical ?? legacy
}

export function compatibleBooleanArg(
  input: Record<string, unknown>,
  canonicalKey: string,
  legacyKeys: string[],
) {
  const values = [canonicalKey, ...legacyKeys]
    .filter((key) => hasDefinedOwn(input, key))
    .map((key) => ({ key, value: input[key] }))
  for (const entry of values) {
    if (typeof entry.value !== 'boolean') {
      throw new Error(`${entry.key} must be a boolean`)
    }
  }
  const distinct = new Set(values.map((entry) => entry.value))
  if (distinct.size > 1) {
    throw new Error(`${canonicalKey} conflicts with a legacy argument`)
  }
  return values.length > 0 ? values[0].value as boolean : false
}

export function optionalStringArg(input: Record<string, unknown>, keys: string[]) {
  for (const key of keys) {
    const value = input[key]
    if (typeof value === 'string' && value.trim()) {
      return value.trim()
    }
  }
  return undefined
}

export function optionalRawStringArg(input: Record<string, unknown>, keys: string[]) {
  for (const key of keys) {
    const value = input[key]
    if (typeof value === 'string') {
      return value
    }
  }
  return undefined
}

export function hasOwn(value: object, key: string) {
  return Object.prototype.hasOwnProperty.call(value, key)
}

export function optionalBooleanArg(input: Record<string, unknown>, keys: string[]) {
  for (const key of keys) {
    const value = input[key]
    if (typeof value === 'boolean') {
      return value
    }
    if (typeof value === 'string') {
      const normalized = value.trim().toLowerCase()
      if (normalized === 'true') return true
      if (normalized === 'false') return false
    }
  }
  return undefined
}

export function withoutUndefined<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(
    Object.entries(value).filter(([, entryValue]) => entryValue !== undefined),
  ) as T
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
