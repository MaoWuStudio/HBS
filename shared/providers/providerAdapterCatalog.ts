// SPDX-License-Identifier: MPL-2.0
import type { HbsProviderAdapterCatalog } from '@hongbaoshu/frontend-api/plugin'
import { directoryCapabilities, type DirectoryCapability } from './modelDirectory'
import { cloneFrozenJsonValue, isJsonObject } from './providerContinuationJson'

const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const own = (v: unknown, key: string) => record(v) && Object.hasOwn(v, key) ? v[key] : undefined
const nonblank = (v: unknown): v is string => typeof v === 'string' && !!v.trim()
const isCapability = (v: unknown): v is DirectoryCapability => directoryCapabilities.some(kind => kind === v)
const fieldNames = ['id', 'name', 'version', 'aliases', 'capabilities', 'contextWindow', 'maxOutputTokens', 'reasoningTiers',
  'inputModalities', 'outputModalities'] satisfies Array<keyof HbsProviderAdapterCatalog['fields']>

function path(v: unknown): v is string {
  return nonblank(v) && /^[^.\s]+(?:\.[^.\s]+)*$/u.test(v)
}

function check(value: unknown, keys: string[]): value is Record<string, unknown> {
  return record(value) && Object.keys(value).every(key => keys.includes(key))
}

function validExample(value: unknown) {
  return check(value, ['payload', 'expected']) && isJsonObject(value.payload) && Array.isArray(value.expected)
    && value.expected.every((item: unknown) => check(item, ['id', 'capabilities']) && nonblank(item.id)
      && (item.capabilities === undefined || Array.isArray(item.capabilities) && item.capabilities.every(isCapability)))
}

function validCatalog(v: unknown): v is HbsProviderAdapterCatalog {
  if (!check(v, ['path', 'items', 'fields', 'pagination', 'operations', 'capabilityMap', 'examples'])
    || !nonblank(v.path) || !/^[a-zA-Z0-9_~-][a-zA-Z0-9_.~-]*(?:\/[a-zA-Z0-9_~-][a-zA-Z0-9_.~-]*)*$/u.test(v.path)
    || !path(v.items) || !check(v.fields, fieldNames) || !path(v.fields.id) || !Object.values(v.fields).every(path)) return false
  const { pagination, operations, capabilityMap, examples } = v
  if (pagination !== undefined && (!check(pagination, ['query', 'next']) || !path(pagination.next)
    || !nonblank(pagination.query) || !/^[a-zA-Z0-9_-]+$/u.test(pagination.query)
    || /^(?:auth(?:orization)?|access[-_]?token|api[-_]?key|key|cookie|signature)$/iu.test(pagination.query))) return false
  if (operations !== undefined && !(Array.isArray(operations) && operations.every(isCapability))) return false
  if (capabilityMap !== undefined && !(record(capabilityMap) && Object.values(capabilityMap).every(isCapability))) return false
  return examples === undefined || Array.isArray(examples) && examples.every(validExample)
}

/** Only declarative examples run during manifest validation. No endpoint, credentials, or plugin code. */
export function parseProviderAdapterCatalog(value: unknown): HbsProviderAdapterCatalog {
  if (!isJsonObject(value) || !validCatalog(value)) throw new Error('Invalid provider adapter catalog declaration.')
  for (const example of value.examples ?? []) {
    const rows = projectAdapterCatalogPage(value, example.payload)
    if (rows.length !== example.expected.length || example.expected.some((expected, i) => {
      const item = rows[i]
      return expected.id !== item.id || expected.capabilities && (
        item.capabilities.length !== expected.capabilities.length || expected.capabilities.some(op => !item.capabilities.includes(op)))
    })) throw new Error('Provider adapter catalog example does not match the declared field mapping.')
  }
  return cloneFrozenJsonValue(value)
}

function read(v: unknown, field: string | undefined): unknown {
  return field?.split('.').reduce<unknown>((obj, key) => own(obj, key), v)
}

function strings(v: unknown) {
  const values = Array.isArray(v) ? v : [v]
  return [...new Set(values.filter(nonblank).map((item: string) => item.trim()))]
}

function limit(v: unknown) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : undefined
}

/** Narrow field-by-field. Never spread a provider response into channel metadata or preferences. */
export function projectAdapterCatalogPage(catalog: HbsProviderAdapterCatalog, payload: unknown) {
  const rows = read(payload, catalog.items)
  if (!Array.isArray(rows)) throw new Error('Provider adapter catalog items must resolve to an array.')
  const fields = catalog.fields
  const result = rows.flatMap((row: unknown) => {
    const id = read(row, fields.id)
    if (!nonblank(id) || /[\u0000-\u001f\u007f]/u.test(id)) return []
    const name = read(row, fields.name)
    const operations = new Set<DirectoryCapability>(catalog.operations)
    for (const label of strings(read(row, fields.capabilities))) {
      const mapped = catalog.capabilityMap ? own(catalog.capabilityMap, label) : label
      if (isCapability(mapped)) operations.add(mapped)
    }
    const aliases = strings(read(row, fields.aliases))
    const input = strings(read(row, fields.inputModalities))
    const output = strings(read(row, fields.outputModalities))
    const tiers = strings(read(row, fields.reasoningTiers))
    const version = read(row, fields.version)
    return [{
      id: id.trim(), displayName: nonblank(name) ? name.trim() : id.trim(), capabilities: [...operations],
      supportsThinking: operations.has('reasoning') || tiers.length > 0,
      ...(aliases.length && { aliases }),
      ...(input.length && { inputModalities: input }),
      ...(output.length && { outputModalities: output }),
      ...(nonblank(version) && { modelVersion: version.trim() }),
      metadata: {
        context_window: limit(read(row, fields.contextWindow)),
        max_output_tokens: limit(read(row, fields.maxOutputTokens)),
        ...(tiers.length && { reasoning_levels: tiers }),
      },
    }]
  })
  if (rows.length && !result.length) throw new Error('Provider adapter catalog could not resolve any model IDs.')
  return result
}

/** A cursor is a query value, never a provider-supplied URL or an instruction to change origin. */
export function adapterCatalogCursor(catalog: HbsProviderAdapterCatalog, raw: unknown): string | undefined {
  const cursor = read(raw, catalog.pagination?.next)
  if (cursor == null || cursor === '') return undefined
  if (typeof cursor === 'number' && Number.isSafeInteger(cursor)) return String(cursor)
  if (!nonblank(cursor) || /^(?:[a-z]+:|\/\/|\\\\)/iu.test(cursor.trim())) throw new Error('Invalid provider adapter catalog cursor.')
  return cursor
}
