// SPDX-License-Identifier: MPL-2.0
import { cloneFrozenJsonValue, isJsonObject, type JsonObject, type JsonValue } from './json.js'
import type {
  HarnessIncompleteOutcome,
  HarnessProviderActivity,
} from './types.js'

const statuses = new Set(['running', 'waiting_for_continuation', 'completed', 'failed', 'incomplete', 'cancelled'])
const optionalStringKeys = ['requestId', 'nativeId', 'responseId', 'nativeType', 'rawStatus', 'action', 'query'] as const

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function sanitizeJsonValue(value: unknown, ancestors = new WeakSet<object>()): JsonValue | undefined {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (Array.isArray(value)) {
    if (ancestors.has(value)) throw new TypeError('Invalid cyclic JSON value.')
    ancestors.add(value)
    const items = value
      .map((entry) => sanitizeJsonValue(entry, ancestors))
      .filter((entry): entry is JsonValue => entry !== undefined)
    ancestors.delete(value)
    return items
  }
  if (!isPlainRecord(value)) return undefined
  if (ancestors.has(value)) throw new TypeError('Invalid cyclic JSON value.')
  ancestors.add(value)
  const out: Record<string, JsonValue> = {}
  for (const [key, entry] of Object.entries(value)) {
    const clean = sanitizeJsonValue(entry, ancestors)
    if (clean !== undefined) out[key] = clean
  }
  ancestors.delete(value)
  return out
}

/**
 * Projects a live model-emitted activity onto Core's canonical durable shape.
 * Validates lifecycle/identity invariants while narrowing extra display fields
 * (such as UI WebSource metadata or undefined optional properties) instead of
 * aborting an already-streaming turn.
 */
export function projectModelProviderActivity(value: unknown): Readonly<HarnessProviderActivity> {
  if (!isPlainRecord(value)) {
    throw new TypeError('Provider activity has an invalid shape.')
  }
  for (const key of ['id', 'tool', 'provider', 'protocol'] as const) {
    if (typeof value[key] !== 'string' || !value[key].trim()) {
      throw new TypeError(`Provider activity.${key} must be a non-empty string.`)
    }
  }
  if (typeof value.status !== 'string' || !statuses.has(value.status) || typeof value.declared !== 'boolean') {
    throw new TypeError('Provider activity has an invalid status or declaration.')
  }

  const optionalStrings: Record<string, string> = {}
  for (const key of optionalStringKeys) {
    const candidate = value[key]
    if (typeof candidate === 'string' && candidate.length > 0) {
      optionalStrings[key] = candidate
    }
  }

  let sources: JsonObject[] | undefined
  if (Array.isArray(value.sources)) {
    const projected: JsonObject[] = []
    for (const candidate of value.sources) {
      if (!isPlainRecord(candidate) || typeof candidate.url !== 'string' || !candidate.url.trim()) continue
      projected.push({
        url: candidate.url,
        ...(typeof candidate.title === 'string' && candidate.title.length > 0 ? { title: candidate.title } : {}),
        ...(typeof candidate.snippet === 'string' && candidate.snippet.length > 0 ? { snippet: candidate.snippet } : {}),
      })
    }
    if (projected.length > 0) sources = projected
  }

  let details: JsonObject | undefined
  if (isPlainRecord(value.details)) {
    const cleanDetails: Record<string, JsonValue> = {}
    const ancestors = new WeakSet<object>([value.details])
    for (const [key, entry] of Object.entries(value.details)) {
      const clean = sanitizeJsonValue(entry, ancestors)
      if (clean !== undefined) cleanDetails[key] = clean
    }
    if (Object.keys(cleanDetails).length > 0) details = cleanDetails
  }

  const canonical: JsonObject = {
    id: value.id as string,
    tool: value.tool as string,
    provider: value.provider as string,
    protocol: value.protocol as string,
    status: value.status as HarnessProviderActivity['status'],
    declared: value.declared,
    ...optionalStrings,
    ...(sources ? { sources } : {}),
    ...(details ? { details } : {}),
  }
  return cloneFrozenJsonValue(canonical) as unknown as Readonly<HarnessProviderActivity>
}

/** Durable snapshot decoder; validates lifecycle invariants while tolerating extra JSON fields. */
export function decodeProviderActivity(value: unknown): Readonly<HarnessProviderActivity> {
  if (!isJsonObject(value)) {
    throw new TypeError('Provider activity has an invalid shape.')
  }
  for (const key of ['id', 'tool', 'provider', 'protocol']) {
    if (typeof value[key] !== 'string' || !value[key].trim()) {
      throw new TypeError(`Provider activity.${key} must be a non-empty string.`)
    }
  }
  if (typeof value.status !== 'string' || !statuses.has(value.status) || typeof value.declared !== 'boolean') {
    throw new TypeError('Provider activity has an invalid status or declaration.')
  }
  const optionalStrings: Record<string, string> = {}
  for (const key of optionalStringKeys) {
    if (value[key] !== undefined) {
      if (typeof value[key] !== 'string') {
        throw new TypeError(`Provider activity.${key} must be a string.`)
      }
      if (value[key].length > 0) optionalStrings[key] = value[key]
    }
  }
  let sources: JsonObject[] | undefined
  if (value.sources !== undefined) {
    if (!Array.isArray(value.sources) || value.sources.some((source) => (
      !isJsonObject(source) || typeof source.url !== 'string'
      || (source.title !== undefined && typeof source.title !== 'string')
      || (source.snippet !== undefined && typeof source.snippet !== 'string')
    ))) throw new TypeError('Provider activity.sources is invalid.')
    sources = value.sources.map((source) => ({
      url: source.url as string,
      ...(source.title !== undefined ? { title: source.title as string } : {}),
      ...(source.snippet !== undefined ? { snippet: source.snippet as string } : {}),
    }))
  }
  if (value.details !== undefined && !isJsonObject(value.details)) {
    throw new TypeError('Provider activity.details must be a JSON object.')
  }
  const canonical: JsonObject = {
    id: value.id as string,
    tool: value.tool as string,
    provider: value.provider as string,
    protocol: value.protocol as string,
    status: value.status as HarnessProviderActivity['status'],
    declared: value.declared,
    ...optionalStrings,
    ...(sources !== undefined ? { sources } : {}),
    ...(value.details !== undefined ? { details: value.details } : {}),
  }
  return cloneFrozenJsonValue(canonical) as unknown as Readonly<HarnessProviderActivity>
}

export function decodeIncompleteOutcome(value: unknown): Readonly<HarnessIncompleteOutcome> {
  if (!isJsonObject(value) || value.status !== 'incomplete'
      || typeof value.reason !== 'string' || !value.reason.trim()
      || typeof value.retryable !== 'boolean'
      || (value.message !== undefined && typeof value.message !== 'string')) {
    throw new TypeError('Incomplete outcome has an invalid shape.')
  }
  const canonical: JsonObject = {
    status: 'incomplete',
    reason: value.reason,
    ...(value.message !== undefined ? { message: value.message } : {}),
    retryable: value.retryable,
  }
  return cloneFrozenJsonValue(canonical) as unknown as Readonly<HarnessIncompleteOutcome>
}
