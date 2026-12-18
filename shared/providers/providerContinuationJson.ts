// SPDX-License-Identifier: MPL-2.0
// Provider-native JSON uses the Harness Core finite/plain/dense-tree semantics.
// Kept local to Shared so mobile need not sync the Core package and its API graph.
type JsonPrimitive = null | boolean | number | string

type JsonValue =
  | JsonPrimitive
  | JsonObject
  | readonly JsonValue[]

export interface JsonObject {
  readonly [key: string]: JsonValue
}

class SparseJsonArrayError extends TypeError {}

const frozenJsonValues = new WeakSet<object>()

function isPlainObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function isDataDescriptor(
  descriptor: PropertyDescriptor,
): descriptor is PropertyDescriptor & Readonly<{ value: unknown }> {
  return Object.hasOwn(descriptor, 'value')
}

function arrayIndex(key: string): number | undefined {
  const index = Number(key)
  return Number.isInteger(index)
    && index >= 0
    && index < 0xffff_ffff
    && String(index) === key
    ? index
    : undefined
}

function arrayLength(descriptors: PropertyDescriptorMap): number {
  const descriptor = descriptors.length
  if (!descriptor
      || !isDataDescriptor(descriptor)
      || !Number.isSafeInteger(descriptor.value)
      || (descriptor.value as number) < 0
      || (descriptor.value as number) >= 0x1_0000_0000) {
    throw new TypeError('Invalid JSON array length.')
  }
  return descriptor.value as number
}

function isJsonValueAt(
  value: unknown,
  ancestors: WeakSet<object>,
  validated: WeakSet<object>,
): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return true
  }
  if (typeof value === 'number') {
    return Number.isFinite(value)
  }
  if (typeof value !== 'object') {
    return false
  }
  if (ancestors.has(value)) {
    return false
  }
  if (frozenJsonValues.has(value) || validated.has(value)) {
    return true
  }

  ancestors.add(value)
  try {
    if (!Array.isArray(value) && !isPlainObject(value)) {
      return false
    }
    const descriptors = Object.getOwnPropertyDescriptors(value)
    const expectedArrayLength = Array.isArray(value)
      ? arrayLength(descriptors)
      : undefined
    let arrayEntryCount = 0
    for (const key of Object.keys(descriptors)) {
      const descriptor = descriptors[key]!
      const index = Array.isArray(value) ? arrayIndex(key) : undefined
      if (index !== undefined) arrayEntryCount += 1
      const participatesInJson = Array.isArray(value)
        ? index !== undefined
        : descriptor.enumerable === true
      if (descriptor.enumerable === true && !isDataDescriptor(descriptor)) {
        return false
      }
      if (!participatesInJson) continue
      if (!isDataDescriptor(descriptor)) {
        return false
      }
      if (!Array.isArray(value) && descriptor.value === undefined) {
        continue
      }
      if (!isJsonValueAt(descriptor.value, ancestors, validated)) {
        return false
      }
    }
    if (expectedArrayLength !== undefined && arrayEntryCount !== expectedArrayLength) {
      return false
    }
    validated.add(value)
    return true
  } finally {
    ancestors.delete(value)
  }
}

function isJsonValue(value: unknown): value is JsonValue {
  try {
    return isJsonValueAt(value, new WeakSet<object>(), new WeakSet<object>())
  } catch {
    return false
  }
}

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object'
    && value !== null
    && !Array.isArray(value)
    && isJsonValue(value)
}

function defineJsonProperty(
  target: object,
  key: string,
  value: JsonValue,
): void {
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: true,
    value,
    writable: true,
  })
}

function cloneJsonValueAt(
  value: unknown,
  ancestors: WeakSet<object>,
  clones: WeakMap<object, JsonValue>,
  frozen: boolean,
): JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value
  }
  if (typeof value !== 'object' || ancestors.has(value)) {
    throw new TypeError('Invalid JSON value.')
  }
  const existing = clones.get(value)
  if (existing !== undefined) {
    return existing
  }
  if (!Array.isArray(value) && !isPlainObject(value)) {
    throw new TypeError('Invalid JSON value.')
  }

  ancestors.add(value)
  try {
    const descriptors = Object.getOwnPropertyDescriptors(value)
    if (Array.isArray(value)) {
      const expectedLength = arrayLength(descriptors)
      const entryCount = Object.keys(descriptors).reduce((total, key) => (
        arrayIndex(key) === undefined ? total : total + 1
      ), 0)
      if (entryCount !== expectedLength) {
        throw new SparseJsonArrayError('Invalid sparse JSON array.')
      }
    }
    const clone: JsonValue[] | Record<string, JsonValue> = Array.isArray(value)
      ? new Array(arrayLength(descriptors)) as JsonValue[]
      : {}
    clones.set(value, clone)
    for (const key of Object.keys(descriptors)) {
      const descriptor = descriptors[key]!
      const index = Array.isArray(value) ? arrayIndex(key) : undefined
      const participatesInJson = Array.isArray(value)
        ? index !== undefined
        : descriptor.enumerable === true
      if (descriptor.enumerable === true && !isDataDescriptor(descriptor)) {
        throw new TypeError('Invalid JSON value.')
      }
      if (!participatesInJson) continue
      if (!isDataDescriptor(descriptor)) {
        throw new TypeError('Invalid JSON value.')
      }
      if (!Array.isArray(value) && descriptor.value === undefined) continue
      const child = cloneJsonValueAt(descriptor.value, ancestors, clones, frozen)
      defineJsonProperty(clone, key, child)
    }
    if (frozen) {
      Object.freeze(clone)
      frozenJsonValues.add(clone)
    }
    return clone
  } finally {
    ancestors.delete(value)
  }
}

function cloneJsonValueWithPolicy<T extends JsonValue>(value: T, frozen: boolean): T {
  if (frozen && typeof value === 'object' && value !== null && frozenJsonValues.has(value)) {
    return value
  }
  try {
    return cloneJsonValueAt(
      value,
      new WeakSet<object>(),
      new WeakMap<object, JsonValue>(),
      frozen,
    ) as T
  } catch {
    throw new TypeError('value must be a finite, acyclic JSON value made from plain objects.')
  }
}

export function cloneFrozenJsonValue<T extends JsonValue>(value: T): T {
  return cloneJsonValueWithPolicy(value, true)
}
