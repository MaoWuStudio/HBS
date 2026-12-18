// SPDX-License-Identifier: MPL-2.0
export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

export function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value)
  } catch {
    return JSON.stringify({ error: 'serialization_failed' })
  }
}

export function parseJsonObjectString(value: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(value)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function normalizeRuntimeToolArgs(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

export function canonicalJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalJsonValue)
  }
  if (!isRecord(value)) {
    return value
  }
  return Object.keys(value)
    .sort()
    .reduce<Record<string, unknown>>((memo, key) => {
      memo[key] = canonicalJsonValue(value[key])
      return memo
    }, Object.create(null) as Record<string, unknown>)
}

export function nativeToolResultSignature(toolName: string, result: unknown): string {
  return `${toolName}:${safeJsonStringify(canonicalJsonValue(result))}`
}
