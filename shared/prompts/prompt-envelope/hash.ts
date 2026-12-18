// SPDX-License-Identifier: MPL-2.0
export function normalizeHashInput(value: string): string {
  return value.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

export function hashText(input: string): string {
  const normalized = normalizeHashInput(input)
  let hash = 0x811c9dc5
  for (let index = 0; index < normalized.length; index += 1) {
    hash ^= normalized.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

export function stableJson(value: unknown): string {
  return JSON.stringify(canonicalJsonValue(value))
}

function canonicalJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalJsonValue)
  }
  if (!value || typeof value !== 'object') {
    return value
  }
  return Object.keys(value as Record<string, unknown>)
    .sort()
    .reduce<Record<string, unknown>>((memo, key) => {
      memo[key] = canonicalJsonValue((value as Record<string, unknown>)[key])
      return memo
    }, {})
}
