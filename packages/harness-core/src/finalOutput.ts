// SPDX-License-Identifier: MPL-2.0
import { serializeCanonicalJson } from './cache.js'
import { cloneFrozenCanonicalJsonValue, isJsonObject } from './json.js'
import {
  assertObjectJsonSchema,
  validateObjectJsonSchema,
  type ObjectJsonSchema,
} from './schema.js'
import type {
  HarnessFinalOutput,
  HarnessFinalOutputContract,
  JsonObject,
} from './types.js'

const CONTRACT_KEYS = new Set<PropertyKey>(['name', 'jsonSchema', 'toolMode'])
const OUTPUT_KEYS = new Set<PropertyKey>(['contract', 'value', 'canonicalJson'])
const OUTPUT_NAME_PATTERN = /^[A-Za-z0-9_-]+$/u

function requirePlainObject(value: unknown, label: string): object {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${label} must be a plain object.`)
  }
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError(`${label} must be a plain object.`)
  }
  return value
}

function requireRequiredDataProperties(
  value: unknown,
  label: string,
  requiredKeys: ReadonlySet<PropertyKey>,
): Readonly<Record<string, unknown>> {
  const objectValue = requirePlainObject(value, label)
  for (const key of Reflect.ownKeys(objectValue)) {
    const descriptor = Object.getOwnPropertyDescriptor(objectValue, key)
    if (descriptor?.enumerable && !Object.hasOwn(descriptor, 'value')) {
      throw new TypeError(`${label}.${String(key)} must be an enumerable data property.`)
    }
  }
  const result: Record<string, unknown> = {}
  for (const key of requiredKeys) {
    const descriptor = Object.getOwnPropertyDescriptor(objectValue, key)
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) {
      throw new TypeError(`${label}.${String(key)} must be an enumerable data property.`)
    }
    result[String(key)] = descriptor.value
  }
  return result
}

function requireContractProperties(
  value: unknown,
  label: string,
): Readonly<Record<string, unknown>> {
  const objectValue = requirePlainObject(value, label)
  const keys = Reflect.ownKeys(objectValue)
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(objectValue, key)
    if (descriptor?.enumerable && !Object.hasOwn(descriptor, 'value')) {
      throw new TypeError(`${label}.${String(key)} must be an enumerable data property.`)
    }
    if (!CONTRACT_KEYS.has(key) && descriptor?.value !== undefined) {
      throw new TypeError(`${label} contains unsupported properties.`)
    }
  }
  const result: Record<string, unknown> = {}
  for (const key of ['name', 'jsonSchema'] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(objectValue, key)
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) {
      throw new TypeError(`${label}.${key} must be an enumerable data property.`)
    }
    result[key] = descriptor.value
  }
  const toolModeDescriptor = Object.getOwnPropertyDescriptor(objectValue, 'toolMode')
  if (toolModeDescriptor !== undefined) {
    if (!toolModeDescriptor.enumerable || !Object.hasOwn(toolModeDescriptor, 'value')) {
      throw new TypeError(`${label}.toolMode must be an enumerable data property.`)
    }
    result.toolMode = toolModeDescriptor.value
  }
  return result
}

function requireOutputName(value: unknown, label: string): string {
  if (typeof value !== 'string'
      || value.length === 0
      || !OUTPUT_NAME_PATTERN.test(value)) {
    throw new TypeError(
      `${label} must contain one or more ASCII letters, digits, underscores, or hyphens.`,
    )
  }
  return value
}

/** Detaches, validates, and deeply freezes a strict-object output contract. */
export function snapshotHarnessFinalOutputContract(
  value: Readonly<HarnessFinalOutputContract> | undefined,
): Readonly<HarnessFinalOutputContract> | undefined {
  if (value === undefined) return undefined
  const properties = requireContractProperties(value, 'finalOutput')
  if (properties.toolMode !== undefined && properties.toolMode !== 'available') throw new TypeError('finalOutput.toolMode must be available when specified.')
  const name = requireOutputName(properties.name, 'finalOutput.name')
  const jsonSchema = cloneFrozenCanonicalJsonValue(
    properties.jsonSchema, 'finalOutput.jsonSchema',
  ) as unknown as ObjectJsonSchema
  assertObjectJsonSchema(jsonSchema)
  return Object.freeze({ name, jsonSchema, ...(properties.toolMode === 'available' ? { toolMode: 'available' as const } : {}) })
}

function snapshotOutputValue(value: unknown, label: string): Readonly<{
  value: JsonObject
  canonicalJson: string
}> {
  const detached = cloneFrozenCanonicalJsonValue(value, label)
  if (!isJsonObject(detached)) throw new TypeError(`${label} must be a JSON object.`)
  return Object.freeze({ value: detached, canonicalJson: serializeCanonicalJson(detached) })
}

/** Validates one model-produced object and returns Core's canonical projection. */
export function snapshotHarnessFinalOutput(
  contract: Readonly<HarnessFinalOutputContract>,
  value: unknown,
): Readonly<HarnessFinalOutput> {
  const detachedContract = snapshotHarnessFinalOutputContract(contract)
  if (detachedContract === undefined) {
    throw new TypeError('A final-output contract is required.')
  }
  const output = snapshotOutputValue(value, 'final output')
  const validation = validateObjectJsonSchema(detachedContract.jsonSchema, output.value)
  if (!validation.valid) {
    const first = validation.issues[0]
    const location = first?.path || '$'
    throw new TypeError(
      `Final output does not match ${JSON.stringify(detachedContract.name)} at ${location}: ${first?.message ?? 'validation stopped'}.`,
    )
  }
  return Object.freeze({
    contract: detachedContract,
    value: output.value,
    canonicalJson: output.canonicalJson,
  })
}

/** Revalidates a durable structured output against its retained contract. */
export function decodeHarnessFinalOutput(
  value: unknown,
  label = 'Harness final output',
): Readonly<HarnessFinalOutput> {
  const properties = requireRequiredDataProperties(value, label, OUTPUT_KEYS)
  if (typeof properties.canonicalJson !== 'string') {
    throw new TypeError(`${label}.canonicalJson must be a string.`)
  }
  const contract = snapshotHarnessFinalOutputContract(
    properties.contract as HarnessFinalOutputContract,
  )
  if (contract === undefined) throw new TypeError(`${label}.contract is required.`)
  const output = snapshotHarnessFinalOutput(contract, properties.value)
  if (properties.canonicalJson !== output.canonicalJson) {
    throw new TypeError(`${label}.canonicalJson does not match its value.`)
  }
  return output
}
