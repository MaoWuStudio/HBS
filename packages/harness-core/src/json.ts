// SPDX-License-Identifier: MPL-2.0
export type JsonPrimitive = null | boolean | number | string

export type JsonValue =
  | JsonPrimitive
  | JsonObject
  | readonly JsonValue[]

export interface JsonObject {
  readonly [key: string]: JsonValue
}

// Only trees constructed and deeply frozen here qualify. Object.freeze on a
// caller-owned wrapper does not establish anything about its nested values.
const frozenJsonValues = new WeakSet<object>()
const canonicalJsonValues = new WeakSet<object>()
const canonicalJsonProjections = new WeakMap<object, () => JsonObject>()
const frozenObjectKeys = new WeakMap<object, readonly string[]>()
class SparseJsonArrayError extends TypeError {}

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

function arrayLength(descriptor: PropertyDescriptor | undefined): number {
  if (!descriptor
      || !isDataDescriptor(descriptor)
      || !Number.isSafeInteger(descriptor.value)
      || (descriptor.value as number) < 0
      || (descriptor.value as number) >= 0x1_0000_0000) {
    throw new TypeError('Invalid JSON array length.')
  }
  return descriptor.value as number
}

/** Validates properties without invoking getters; strict snapshots reject non-JSON extras. */
function jsonProperties(value: object, strict: boolean, wireOrder = false): { keys: string[]; values: unknown[] } {
  const array = Array.isArray(value)
  if (!array && !isPlainObject(value)) throw new TypeError('Invalid JSON object.')
  // A proxy can enumerate integer keys out of order. Wire encoding historically
  // uses the ordinary own-key order of the captured property descriptors.
  const descriptors = wireOrder ? Object.getOwnPropertyDescriptors(value) : undefined
  const expectedLength = array
    ? arrayLength(descriptors ? descriptors.length : Object.getOwnPropertyDescriptor(value, 'length'))
    : undefined
  const values: unknown[] = []
  let arrayEntries = 0
  const keys = descriptors || array || strict ? Reflect.ownKeys(descriptors ?? value) : Object.keys(value)
  if (array && !strict && !wireOrder && keys.length === expectedLength! + 1 && keys[expectedLength!] === 'length') {
    let sequential = true
    for (let i = 0; i < expectedLength!; i += 1) {
      const key = keys[i]
      if (typeof key !== 'string' || key !== String(i)) {
        sequential = false
        break
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor) throw new TypeError('JSON property disappeared during traversal.')
      if (!isDataDescriptor(descriptor)) throw new TypeError('JSON must contain enumerable data properties.')
      values.push(descriptor.value)
    }
    if (sequential) {
      keys.length = expectedLength!
      return { keys: keys as string[], values }
    }
    values.length = 0
  }
  for (const key of keys) {
    if (typeof key !== 'string') {
      if (strict) throw new TypeError('JSON must not contain symbol properties.')
      continue
    }
    if (array && key === 'length') continue
    const descriptor = descriptors ? descriptors[key] : Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor) throw new TypeError('JSON property disappeared during traversal.')
    const index = array ? arrayIndex(key) : undefined
    if (index !== undefined) {
      if (index >= expectedLength!) throw new SparseJsonArrayError('Invalid sparse JSON array.')
      arrayEntries += 1
    }
    const participates = array ? index !== undefined : descriptor.enumerable === true
    if ((strict && (!participates || descriptor.enumerable !== true))
        || ((participates || descriptor.enumerable === true) && !isDataDescriptor(descriptor))) {
      throw new TypeError('JSON must contain enumerable data properties.')
    }
    if (participates) {
      if (!array && !strict && descriptor.value === undefined) continue
      keys[values.length] = key
      values.push(descriptor.value)
    }
  }
  if (expectedLength !== undefined && arrayEntries !== expectedLength) {
    throw new SparseJsonArrayError('Invalid sparse JSON array.')
  }
  // The retained prefix contains only validated string keys, in source order.
  keys.length = values.length
  return { keys: keys as string[], values }
}

type JsonContainer = JsonValue[] | Record<string, JsonValue>

interface JsonWalkPolicy {
  readonly clone: boolean
  readonly frozen: boolean
  readonly canonical?: boolean
  readonly strict?: boolean
  readonly previousCopies?: WeakMap<object, JsonContainer> | undefined
}

/** An explicit DFS stack keeps valid deep JSON independent of the JavaScript call stack. */
function walkJsonValue(value: unknown, policy: JsonWalkPolicy): JsonValue {
  type Frame = {
    source: object
    target: JsonContainer
    shared: boolean
    keys: string[]
    values: unknown[]
    index: number
  }
  const frames: Frame[] = []
  const ancestors = new WeakSet<object>()
  const completed = new WeakMap<object, JsonValue>()
  let result: JsonValue = null

  // Publish each child only after validating its entire subtree. An unchanged
  // mutable source can reuse a detached copy, but never serves as proof itself.
  const finish = (child: JsonValue): void => {
    const parent = frames[frames.length - 1]
    if (!parent) {
      result = child
      return
    }
    if (!policy.clone) return
    const key = parent.keys[parent.index - 1]!
    if (parent.shared) {
      if (Object.is((parent.target as Record<string, JsonValue>)[key], child)) return
      parent.target = Array.isArray(parent.target) ? parent.target.slice() : { ...parent.target }
      parent.shared = false
    }
    defineJsonProperty(parent.target, key, child)
  }

  const enter = (current: unknown): void => {
    if (current === null || typeof current === 'string' || typeof current === 'boolean') return finish(current)
    if (typeof current === 'number' && Number.isFinite(current)) {
      return finish(policy.canonical && Object.is(current, -0) ? 0 : current)
    }
    if (typeof current !== 'object' || ancestors.has(current)) throw new TypeError('Invalid cyclic or non-JSON value.')
    if ((!policy.clone && (frozenJsonValues.has(current) || canonicalJsonValues.has(current)))
        || (policy.clone && policy.frozen && !policy.canonical && (frozenJsonValues.has(current) || canonicalJsonValues.has(current)))
        || (policy.canonical && canonicalJsonValues.has(current))) {
      return finish(current as JsonValue)
    }
    const existing = completed.get(current)
    if (existing !== undefined) return finish(existing)
    const projected = canonicalJsonProjections.get(current)?.()
    if (projected !== undefined && (
      (!policy.clone && (frozenJsonValues.has(projected) || canonicalJsonValues.has(projected)))
      || (policy.clone && policy.frozen && !policy.canonical && (frozenJsonValues.has(projected) || canonicalJsonValues.has(projected)))
      || (policy.canonical && canonicalJsonValues.has(projected))
    )) {
      return finish(projected)
    }
    const { keys, values } = jsonProperties(projected ?? current, policy.strict === true)
    const isArray = Array.isArray(current)
    const prior = policy.previousCopies?.get(current)
    let shared = false
    if (prior) {
      if (isArray) {
        shared = Array.isArray(prior) && prior.length === values.length
      } else if (!Array.isArray(prior)) {
        const priorKeys = frozenObjectKeys.get(prior) ?? Object.keys(prior)
        shared = priorKeys.length === keys.length && keys.every((key, index) => key === priorKeys[index])
      }
    }
    let target = current as JsonContainer
    if (shared) target = prior!
    else if (policy.clone) target = isArray ? new Array<JsonValue>(keys.length) : {}
    ancestors.add(current)
    frames.push({ source: current, target, shared, keys, values, index: 0 })
  }
  enter(value)
  while (frames.length > 0) {
    const frame = frames[frames.length - 1]!
    if (frame.index < frame.keys.length) {
      enter(frame.values[frame.index++])
      continue
    }
    if (!frame.shared) {
      if (policy.clone && policy.frozen) {
        Object.freeze(frame.target)
        frozenJsonValues.add(frame.target)
        if (!Array.isArray(frame.target)) frozenObjectKeys.set(frame.target, frame.keys)
      }
      if (policy.clone && policy.canonical) canonicalJsonValues.add(frame.target)
      policy.previousCopies?.set(frame.source, frame.target)
    }
    completed.set(frame.source, frame.target)
    ancestors.delete(frame.source)
    frames.pop()
    finish(frame.target)
  }
  return result
}

export function isJsonValue(value: unknown): value is JsonValue {
  try {
    walkJsonValue(value, { clone: false, frozen: false })
    return true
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

export function assertJsonValue(value: unknown, label = 'value'): asserts value is JsonValue {
  if (!isJsonValue(value)) {
    throw new TypeError(`${label} must be a finite, acyclic JSON value made from plain objects.`)
  }
}

function defineJsonProperty(
  target: object,
  key: string,
  value: JsonValue,
): void {
  // All walker targets are ordinary private objects or arrays. Only an existing
  // property (including inherited setters such as __proto__) needs an explicit descriptor.
  if (!(key in target)) {
    const properties = target as Record<string, JsonValue>
    properties[key] = value
    return
  }
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: true,
    value,
    writable: true,
  })
}

function cloneJsonValueWithPolicy<T extends JsonValue>(value: T, frozen: boolean): T {
  try {
    return walkJsonValue(value, { clone: true, frozen }) as T
  } catch {
    throw new TypeError('value must be a finite, acyclic JSON value made from plain objects.')
  }
}

export function cloneJsonValue<T extends JsonValue>(value: T): T {
  return cloneJsonValueWithPolicy(value, false)
}

export function cloneFrozenJsonValue<T extends JsonValue>(value: T): T {
  return cloneJsonValueWithPolicy(value, true)
}

// Weak keys keep reuse local to the lifetime of caller-owned snapshot nodes.
// Strict decoding has separate property rules and never consults this cache.
const snapshotCopies = new WeakMap<object, JsonContainer>()

function cloneCanonical(
  value: unknown, label: string, strict: boolean, previousCopies?: WeakMap<object, JsonContainer>,
): JsonValue {
  try {
    return walkJsonValue(value, {
      clone: true, frozen: true, canonical: true, strict, previousCopies,
    })
  } catch (error) {
    if (error instanceof SparseJsonArrayError) throw new TypeError(`${label} must contain only dense arrays.`)
    throw new TypeError(`${label} must be a finite, acyclic JSON value made from plain objects.`)
  }
}

/** Internal codec entry: validate, detach, normalize numbers and freeze in one pass. */
export function cloneFrozenCanonicalJsonValue(value: unknown, label: string, strict = false): JsonValue {
  return cloneCanonical(value, label, strict)
}

/** The codec constructs this plain container itself. Only canonical scalar or detached
 * children can be shared; nested projections take the ordinary validating copy. */
export function freezeCodecContainer<T extends object>(value: T, label: string): T {
  for (const child of Object.values(value) as unknown[]) {
    if (child === null || typeof child === 'string' || typeof child === 'boolean') continue
    if (typeof child === 'number' && Number.isFinite(child) && !Object.is(child, -0)) continue
    if (typeof child === 'object' && canonicalJsonValues.has(child)) continue
    return cloneFrozenCanonicalJsonValue(value, label) as T
  }
  Object.freeze(value)
  canonicalJsonValues.add(value)
  return value
}

/** Register the ordinary JSON representation of a codec-validated immutable value. */
export function freezeCodecProjection<T extends object>(value: T, project: () => JsonObject): T {
  Object.freeze(value)
  canonicalJsonValues.add(value)
  canonicalJsonProjections.set(value, project)
  return value
}

/** Register a deferred handle that materializes into a canonical JSON object when cloned or serialized. */
export function registerLazyJsonProjection<T extends object>(value: T, project: () => JsonObject): T {
  Object.freeze(value)
  canonicalJsonProjections.set(value, project)
  return value
}

export function cloneFrozenSnapshotJson(value: unknown): JsonValue {
  return cloneCanonical(value, 'Harness session snapshot', false, snapshotCopies)
}

/** Buffer size for escaping, not a bound on a JSON string or document. */
const JSON_STRING_CHUNK_UNITS = 16 * 1024

function* jsonStringChunks(value: string): Generator<string> {
  if (value.length <= JSON_STRING_CHUNK_UNITS) {
    yield JSON.stringify(value)
    return
  }
  // Base64 and ordinary text usually need no escaping. Feed slices of the
  // original string to the sink without allocating an escaped copy of each.
  const escape = /["\\\u0000-\u001f\ud800-\udfff]/u.test(value)
  yield '"'
  for (let offset = 0; offset < value.length;) {
    let end = Math.min(value.length, offset + JSON_STRING_CHUNK_UNITS)
    // Keep native JSON.stringify's exact UTF-8 representation for paired
    // surrogates, including when the transport awaits between chunks.
    if (end < value.length && value.charCodeAt(end - 1) >= 0xd800 && value.charCodeAt(end - 1) <= 0xdbff
        && value.charCodeAt(end) >= 0xdc00 && value.charCodeAt(end) <= 0xdfff) end -= 1
    const chunk = value.slice(offset, end)
    yield escape ? JSON.stringify(chunk).slice(1, -1) : chunk
    offset = end
  }
  yield '"'
}

/** Pull encoding lets transports apply backpressure without materializing a second full JSON string. */
export function* iterateJson(value: JsonValue, canonical = false): Generator<string> {
  type Frame = { source: object; array: boolean; entries: Array<readonly [string, unknown]>; index: number }
  const frames: Frame[] = []
  const ancestors = new WeakSet<object>()
  const enter = function* (current: unknown): Generator<string> {
    if (typeof current === 'string') { yield* jsonStringChunks(current); return }
    if (current === null || typeof current === 'boolean'
        || typeof current === 'number' && Number.isFinite(current)) {
      yield JSON.stringify(current)
      return
    }
    if (typeof current !== 'object' || ancestors.has(current)) throw new TypeError('Invalid cyclic or non-JSON value.')
    const array = Array.isArray(current)
    // Optional fields on internal projections follow JSON.stringify omission semantics.
    const { keys, values } = jsonProperties(canonicalJsonProjections.get(current)?.() ?? current, false, true)
    const entries = keys.map((key, index) => [key, values[index]] as const)
    if (canonical && !array) entries.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    ancestors.add(current)
    frames.push({ source: current, array, entries, index: 0 })
    yield array ? '[' : '{'
  }
  yield* enter(value)
  while (frames.length > 0) {
    const frame = frames[frames.length - 1]!
    const entry = frame.entries[frame.index++]
    if (entry) {
      if (frame.index > 1) yield ','
      if (!frame.array) { yield* jsonStringChunks(entry[0]); yield ':' }
      yield* enter(frame.array && entry[1] === undefined ? null : entry[1])
    } else {
      yield frame.array ? ']' : '}'
      ancestors.delete(frame.source)
      frames.pop()
    }
  }
}

/** Encode a validated JSON projection without depending on the native serializer's call stack. */
export function writeJson(value: JsonValue, write: (chunk: string) => void, canonical = false): void {
  for (const chunk of iterateJson(value, canonical)) write(chunk)
}

/** The caller's validated JSON keeps its normal property order and wire representation. */
export function serializeJson(value: JsonValue): string {
  const chunks: string[] = []
  writeJson(value, (chunk) => chunks.push(chunk))
  return chunks.join('')
}
