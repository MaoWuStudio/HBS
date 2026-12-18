// SPDX-License-Identifier: MPL-2.0
export interface RuntimeCommandProviderOpaqueValue {
  ref: string
  value: string
}

const MAX_REDACTION_TREE_DEPTH = 12
const MAX_REDACTION_TREE_NODES = 20_000
const RESTRICTED_PROVIDER_COMMAND_FIELDS = new Set([
  'argv',
  'command',
  'cwd',
  'details',
  'diagnostic',
  'diagnostics',
  'environment',
  'error',
  'logpath',
  'logref',
  'message',
  'rawoutput',
  'rawpayload',
  'recoverypolicy',
  'resolvedenvironment',
])

/**
 * Projects a Command that received Host-only environment values to a
 * Provider-safe status-only result. Exact-value replacement is defense in
 * depth, not the confidentiality boundary: stdout/stderr/outputTail, log
 * locations, and free-form executor diagnostics are removed structurally so
 * encoded, split, hashed, or otherwise transformed secrets cannot cross into
 * the model result. Durable facts retain only their existing safe facts and
 * the complete protected command log remains a Host-owned local artifact.
 */
export function redactRuntimeCommandProviderOutput<T>(
  value: T,
  opaqueValues: readonly RuntimeCommandProviderOpaqueValue[],
): T {
  const replacements = normalizeOpaqueValues(opaqueValues)
  if (replacements.length === 0) return value
  return projectRuntimeCommandProviderStatusOnlyInternal(value, replacements)
}

/** Applies the same structural boundary to a previously labelled task. */
export function projectRuntimeCommandProviderStatusOnly<T>(value: T): T {
  return projectRuntimeCommandProviderStatusOnlyInternal(value, [])
}

function projectRuntimeCommandProviderStatusOnlyInternal<T>(
  value: T,
  replacements: readonly RuntimeCommandProviderOpaqueValue[],
): T {
  let visited = 0
  const redact = (candidate: unknown, depth: number): unknown => {
    visited += 1
    if (visited > MAX_REDACTION_TREE_NODES || depth > MAX_REDACTION_TREE_DEPTH) {
      return '[REDACTED_HOST_ENV:projection_limit]'
    }
    if (typeof candidate === 'string') {
      let result = candidate
      for (const replacement of replacements) {
        result = result.split(replacement.value).join(`[REDACTED_HOST_ENV:${replacement.ref}]`)
      }
      return result
    }
    if (Array.isArray(candidate)) return candidate.map((entry) => redact(entry, depth + 1))
    if (!candidate || typeof candidate !== 'object') return candidate
    const result: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(candidate)) {
      if (isRestrictedProviderCommandField(key)) continue
      result[key] = redact(entry, depth + 1)
    }
    return result
  }
  const projected = redact(value, 0)
  if (projected && typeof projected === 'object' && !Array.isArray(projected)) {
    return {
      ...(projected as Record<string, unknown>),
      providerOutputPolicy: 'status-only',
    } as T
  }
  return projected as T
}

function isRestrictedProviderCommandField(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '')
  return normalized.startsWith('stdout')
    || normalized.startsWith('stderr')
    || normalized.startsWith('outputtail')
    || RESTRICTED_PROVIDER_COMMAND_FIELDS.has(normalized)
}

function normalizeOpaqueValues(
  values: readonly RuntimeCommandProviderOpaqueValue[],
): RuntimeCommandProviderOpaqueValue[] {
  const seen = new Set<string>()
  const result: RuntimeCommandProviderOpaqueValue[] = []
  for (const entry of values) {
    if (
      !entry.value
      || entry.value.includes('\0')
      || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(entry.ref)
      || seen.has(entry.value)
    ) continue
    seen.add(entry.value)
    result.push({ ref: entry.ref, value: entry.value })
  }
  return result.sort((left, right) => right.value.length - left.value.length)
}
