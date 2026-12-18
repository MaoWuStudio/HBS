// SPDX-License-Identifier: MPL-2.0
function jsonStringSerializedChars(value: string): number {
  let chars = 2
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code === 0x22 || code === 0x5c || code === 0x08 || code === 0x09
      || code === 0x0a || code === 0x0c || code === 0x0d) {
      chars += 2
      continue
    }
    if (code <= 0x1f) {
      chars += 6
      continue
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        chars += 2
        index += 1
      } else {
        chars += 6
      }
      continue
    }
    chars += code >= 0xdc00 && code <= 0xdfff ? 6 : 1
  }
  return chars
}

function primitiveSerializedChars(value: unknown): number | undefined {
  if (value === null) return 4
  switch (typeof value) {
    case 'string':
      return jsonStringSerializedChars(value)
    case 'boolean':
      return value ? 4 : 5
    case 'number':
      return Number.isFinite(value)
        ? Object.is(value, -0) ? 1 : String(value).length
        : 4
    case 'bigint':
      // Preserve JSON.stringify's boundary error without allocating a large value.
      JSON.stringify(value)
      return undefined
    default:
      return undefined
  }
}

function measureJsonValue(
  value: unknown,
  ancestors: Set<object>,
  arrayElement: boolean,
): number | undefined {
  const primitive = primitiveSerializedChars(value)
  if (primitive !== undefined) return primitive
  if (typeof value !== 'object' || value === null) return arrayElement ? 4 : undefined

  const record = value as Record<string, unknown>
  if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype
    && Object.getPrototypeOf(value) !== null) {
    const serialized = JSON.stringify(value)
    return serialized === undefined ? (arrayElement ? 4 : undefined) : serialized.length
  }
  if (ancestors.has(value)) {
    throw new TypeError('Converting circular structure to JSON')
  }
  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      let chars = 2
      for (let index = 0; index < value.length; index += 1) {
        if (index > 0) chars += 1
        chars += measureJsonValue(value[index], ancestors, true) ?? 4
      }
      return chars
    }

    let chars = 2
    let emitted = 0
    for (const key in record) {
      if (!Object.hasOwn(record, key)) continue
      const valueChars = measureJsonValue(record[key], ancestors, false)
      if (valueChars === undefined) continue
      if (emitted > 0) chars += 1
      chars += jsonStringSerializedChars(key) + 1 + valueChars
      emitted += 1
    }
    return chars
  } finally {
    ancestors.delete(value)
  }
}

/** Counts the UTF-16 code units JSON.stringify would emit without building the full JSON string. */
export function measureJsonSerializedChars(value: unknown): number {
  const chars = measureJsonValue(value, new Set(), false)
  if (chars === undefined) {
    throw new TypeError('Value does not have a JSON serialization')
  }
  return chars
}
