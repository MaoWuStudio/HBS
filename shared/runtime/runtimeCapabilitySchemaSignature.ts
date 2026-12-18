// SPDX-License-Identifier: MPL-2.0
import { RUNTIME_CAPABILITY_SCHEMA_SIGNATURE_VERSION, type RuntimeCapabilityEntry, type RuntimeCapabilitySchemaSignature, type RuntimeCapabilitySchemaSignatureState } from './runtimeCapability'

const RUNTIME_CAPABILITY_SCHEMA_SIGNATURE_ALGORITHM = 'stable-json-fnv1a64' as const

type RuntimeCapabilitySchemaSignatureInput = Pick<
  RuntimeCapabilityEntry,
  'kind' | 'name' | 'sourceRef' | 'inputSchema'
>

export function createRuntimeCapabilitySchemaSignature(
  capability: RuntimeCapabilitySchemaSignatureInput,
): RuntimeCapabilitySchemaSignature {
  const state: RuntimeCapabilitySchemaSignatureState = capability.inputSchema === undefined ? 'absent' : 'present'
  const payload = {
    kind: capability.kind,
    name: capability.name,
    source: {
      kind: capability.sourceRef.kind,
      id: capability.sourceRef.id,
      scope: capability.sourceRef.scope,
      source: capability.sourceRef.source,
    },
    inputSchema: state === 'present' ? capability.inputSchema : null,
  }

  return {
    schemaVersion: RUNTIME_CAPABILITY_SCHEMA_SIGNATURE_VERSION,
    algorithm: RUNTIME_CAPABILITY_SCHEMA_SIGNATURE_ALGORITHM,
    state,
    signature: `schema-fnv1a64:${stableHash64(stableStringify(payload))}`,
  }
}

export function attachRuntimeCapabilitySchemaSignature<T extends RuntimeCapabilityEntry>(
  capability: T,
): T {
  return {
    ...capability,
    schemaSignature: normalizeRuntimeCapabilitySchemaSignature(capability.schemaSignature)
      ?? createRuntimeCapabilitySchemaSignature(capability),
  }
}

export function resolveRuntimeCapabilitySchemaSignature(
  capability: RuntimeCapabilitySchemaSignatureInput & {
    schemaSignature?: unknown
  },
): RuntimeCapabilitySchemaSignature {
  return normalizeRuntimeCapabilitySchemaSignature(capability.schemaSignature)
    ?? createRuntimeCapabilitySchemaSignature(capability)
}

export function normalizeRuntimeCapabilitySchemaSignature(value: unknown): RuntimeCapabilitySchemaSignature | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined
  }
  const record = value as Record<string, unknown>
  const state = record.state === 'present' || record.state === 'absent' ? record.state : undefined
  const signature = typeof record.signature === 'string' && /^schema-fnv1a64:[0-9a-f]{16}$/.test(record.signature)
    ? record.signature
    : undefined
  if (
    record.schemaVersion !== RUNTIME_CAPABILITY_SCHEMA_SIGNATURE_VERSION
    || record.algorithm !== RUNTIME_CAPABILITY_SCHEMA_SIGNATURE_ALGORITHM
    || !state
    || !signature
  ) {
    return undefined
  }
  return {
    schemaVersion: RUNTIME_CAPABILITY_SCHEMA_SIGNATURE_VERSION,
    algorithm: RUNTIME_CAPABILITY_SCHEMA_SIGNATURE_ALGORITHM,
    state,
    signature,
  }
}

function stableStringify(value: unknown): string {
  return JSON.stringify(toStableJson(value))
}

function toStableJson(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value
  }
  if (typeof value === 'undefined') {
    return { $undefined: true }
  }
  if (Array.isArray(value)) {
    return value.map((item) => toStableJson(item, seen))
  }
  if (typeof value === 'object') {
    if (seen.has(value)) {
      return { $cycle: true }
    }
    seen.add(value)
    const record = value as Record<string, unknown>
    const result: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort(compareCodeUnit)) {
      result[key] = toStableJson(record[key], seen)
    }
    seen.delete(value)
    return result
  }
  return String(value)
}

function stableHash(value: string, seed: number): string {
  let hash = seed >>> 0
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

function stableHash64(value: string): string {
  return `${stableHash(value, 0x811c9dc5)}${stableHash(value, 0x9e3779b9)}`
}

function compareCodeUnit(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}
