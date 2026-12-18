// SPDX-License-Identifier: MPL-2.0
/** Descriptive metadata only. Never use these values to authorize tools, spend or change the wire. */
export interface CatalogHints {
  family?: string
  type?: string
  canonical_model_id?: string
  release_date?: string
  last_updated?: string
  reasoning?: boolean
  tool_call?: boolean
  structured_output?: boolean
  limit?: { output: number }
  modalities?: { output: string[] }
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function strings(value: unknown) {
  return Array.isArray(value) ? [...new Set(value.filter((entry): entry is string =>
    typeof entry === 'string' && /^[a-z0-9_-]+$/u.test(entry)))] : []
}

/** Same normalizer for upstream JSON, bundled snapshot generation and local cache validation. */
export function readCatalogHints(input: unknown): CatalogHints | undefined {
  if (!record(input)) return undefined
  const hints: CatalogHints = {}
  for (const key of ['reasoning', 'tool_call', 'structured_output'] as const) {
    if (typeof input[key] === 'boolean') hints[key] = input[key]
  }
  const output = record(input.limit) ? input.limit.output : undefined
  if (typeof output === 'number' && Number.isSafeInteger(output) && output > 0) hints.limit = { output }
  const modalities = record(input.modalities) ? strings(input.modalities.output) : []
  if (modalities.length) hints.modalities = { output: modalities }
  for (const key of ['family', 'type', 'canonical_model_id'] as const) {
    const value = input[key]
    if (typeof value === 'string' && /^[a-z0-9_.:/-]+$/iu.test(value)) hints[key] = value
  }
  for (const key of ['release_date', 'last_updated'] as const) {
    const value = key === 'release_date' ? input.release_date ?? input.releaseDate : input.last_updated ?? input.lastUpdated
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}(?:$|T)/u.test(value) && Number.isFinite(Date.parse(value))) hints[key] = value
  }
  return Object.keys(hints).length ? hints : undefined
}
