// SPDX-License-Identifier: MPL-2.0
import type { JsonObject, JsonPrimitive, JsonValue } from './json.js'

interface SchemaDescription {
  readonly description?: string
  readonly const?: JsonValue
  readonly oneOf?: readonly JsonSchema[]
  readonly anyOf?: readonly JsonSchema[]
}

export interface StringJsonSchema extends SchemaDescription {
  readonly type: 'string'
  readonly enum?: readonly string[]
  readonly minLength?: number
  readonly maxLength?: number
}

export interface NumberJsonSchema extends SchemaDescription {
  readonly type: 'number' | 'integer'
  readonly enum?: readonly number[]
  readonly minimum?: number
  readonly maximum?: number
}

export interface BooleanJsonSchema extends SchemaDescription {
  readonly type: 'boolean'
  readonly enum?: readonly boolean[]
}

export interface NullJsonSchema extends SchemaDescription {
  readonly type: 'null'
}

export interface ArrayJsonSchema extends SchemaDescription {
  readonly type: 'array'
  readonly items: JsonSchema
  readonly minItems?: number
  readonly maxItems?: number
}

export interface ObjectJsonSchema extends SchemaDescription {
  readonly type: 'object'
  readonly properties: Readonly<Record<string, JsonSchema>>
  readonly required?: readonly string[]
  /** This restricted schema subset always rejects undeclared properties. */
  readonly additionalProperties?: false
  readonly minProperties?: number
  readonly maxProperties?: number
}

/**
 * A type-independent constraint used inside a typed schema. This deliberately
 * supports only the three product-neutral keywords needed by strict tool
 * contracts plus object `required` branches; every other keyword is rejected.
 */
export interface ConstraintJsonSchema extends SchemaDescription {
  readonly type?: never
  readonly required?: readonly string[]
}

export type JsonSchema =
  | StringJsonSchema
  | NumberJsonSchema
  | BooleanJsonSchema
  | NullJsonSchema
  | ArrayJsonSchema
  | ObjectJsonSchema
  | ConstraintJsonSchema

export type SchemaValidationIssueCode =
  | 'external_schema'
  | 'additional_property'
  | 'cycle'
  | 'const'
  | 'enum'
  | 'integer'
  | 'maximum'
  | 'max_depth'
  | 'max_items'
  | 'max_length'
  | 'max_properties'
  | 'minimum'
  | 'min_items'
  | 'min_length'
  | 'min_properties'
  | 'not_finite'
  | 'any_of'
  | 'one_of'
  | 'required'
  | 'type'

export interface SchemaValidationIssue {
  readonly path: string
  readonly code: SchemaValidationIssueCode
  readonly message: string
}

export interface SchemaValidationResult {
  readonly valid: boolean
  readonly issues: readonly SchemaValidationIssue[]
  readonly truncated: boolean
}

export interface SchemaValidationOptions {
  readonly maxDepth?: number
  readonly maxIssues?: number
}

export class SchemaDefinitionError extends TypeError {
  readonly path: string

  constructor(path: string, message: string) {
    super(`Invalid object JSON schema at ${path || '$'}: ${message}`)
    this.name = 'SchemaDefinitionError'
    this.path = path
  }
}

const ANNOTATION_SCHEMA_KEYS = [
  'description',
  'title',
  '$comment',
  'default',
  'examples',
  'deprecated',
  'readOnly',
  'writeOnly',
] as const

const SCHEMA_KEYS = Object.freeze({
  string: new Set(['type', ...ANNOTATION_SCHEMA_KEYS, 'const', 'oneOf', 'anyOf', 'enum', 'minLength', 'maxLength']),
  number: new Set(['type', ...ANNOTATION_SCHEMA_KEYS, 'const', 'oneOf', 'anyOf', 'enum', 'minimum', 'maximum']),
  boolean: new Set(['type', ...ANNOTATION_SCHEMA_KEYS, 'const', 'oneOf', 'anyOf', 'enum']),
  null: new Set(['type', ...ANNOTATION_SCHEMA_KEYS, 'const', 'oneOf', 'anyOf']),
  array: new Set(['type', ...ANNOTATION_SCHEMA_KEYS, 'const', 'oneOf', 'anyOf', 'items', 'minItems', 'maxItems']),
  object: new Set([
    'type',
    ...ANNOTATION_SCHEMA_KEYS,
    'const',
    'oneOf',
    'anyOf',
    'properties',
    'required',
    'additionalProperties',
    'minProperties',
    'maxProperties',
  ]),
  constraint: new Set([...ANNOTATION_SCHEMA_KEYS, 'const', 'oneOf', 'anyOf', 'required']),
})

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function pointer(parent: string, segment: string | number): string {
  const encoded = String(segment).replace(/~/gu, '~0').replace(/\//gu, '~1')
  return `${parent}/${encoded}`
}

function definitionError(path: string, message: string): never {
  throw new SchemaDefinitionError(path, message)
}

function assertAllowedKeys(
  schema: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  path: string,
): void {
  const unsupported = Object.keys(schema).find((key) => !allowed.has(key))
  if (unsupported !== undefined) {
    definitionError(pointer(path, unsupported), `keyword ${JSON.stringify(unsupported)} is not supported`)
  }
}

function assertDescription(schema: Record<string, unknown>, path: string): void {
  if (schema.description !== undefined && typeof schema.description !== 'string') {
    definitionError(pointer(path, 'description'), 'must be a string')
  }
}

function assertNonNegativeInteger(value: unknown, path: string): number | undefined {
  if (value === undefined) return undefined
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    definitionError(path, 'must be a non-negative safe integer')
  }
  return value as number
}

function assertFiniteNumber(value: unknown, path: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    definitionError(path, 'must be a finite number')
  }
  return value
}

function assertEnum<T extends JsonPrimitive>(
  value: unknown,
  accepts: (item: unknown) => item is T,
  path: string,
): void {
  if (value === undefined) return
  if (!Array.isArray(value) || value.length === 0) {
    definitionError(path, 'must be a non-empty array')
  }
  const seen = new Set<T>()
  for (let index = 0; index < value.length; index += 1) {
    const item = value[index]
    if (!accepts(item)) {
      definitionError(pointer(path, index), 'has the wrong primitive type')
    }
    if (seen.has(item)) {
      definitionError(pointer(path, index), 'duplicates an earlier enum value')
    }
    seen.add(item)
  }
}

interface JsonContainerEntry {
  readonly key: string
  readonly value: unknown
}

type JsonContainerSnapshot =
  | Readonly<{
      kind: 'array'
      length: number
      entries: readonly JsonContainerEntry[]
    }>
  | Readonly<{
      kind: 'object'
      entries: readonly JsonContainerEntry[]
    }>

function isDataDescriptor(
  descriptor: PropertyDescriptor,
): descriptor is PropertyDescriptor & Readonly<{ value: unknown }> {
  return Object.prototype.hasOwnProperty.call(descriptor, 'value')
}

function jsonArrayIndex(key: string): number | undefined {
  const index = Number(key)
  return Number.isInteger(index)
    && index >= 0
    && index < 0xffff_ffff
    && String(index) === key
    ? index
    : undefined
}

function snapshotJsonContainer(value: object): JsonContainerSnapshot {
  const array = Array.isArray(value)
  if (!array) {
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError('expected a plain JSON object')
    }
  }
  const descriptors = Object.getOwnPropertyDescriptors(value)
  const entries: JsonContainerEntry[] = []
  let arrayLength: number | undefined
  if (array) {
    const lengthDescriptor = descriptors.length
    if (
      !lengthDescriptor
      || !isDataDescriptor(lengthDescriptor)
      || !Number.isSafeInteger(lengthDescriptor.value)
      || (lengthDescriptor.value as number) < 0
      || (lengthDescriptor.value as number) >= 0x1_0000_0000
    ) {
      throw new TypeError('invalid JSON array length')
    }
    arrayLength = lengthDescriptor.value as number
  }
  for (const [key, descriptor] of Object.entries(descriptors)) {
    const index = array ? jsonArrayIndex(key) : undefined
    const participatesInJson = array ? index !== undefined : descriptor.enumerable === true
    if (descriptor.enumerable === true && !isDataDescriptor(descriptor)) {
      throw new TypeError('JSON values must not contain enumerable accessors')
    }
    if (!participatesInJson) continue
    if (!isDataDescriptor(descriptor)) {
      throw new TypeError('JSON values must contain data properties')
    }
    entries.push(Object.freeze({ key, value: descriptor.value }))
  }
  if (array) {
    if (entries.length !== arrayLength) {
      throw new TypeError('JSON arrays must not be sparse')
    }
    return Object.freeze({
      kind: 'array' as const,
      length: arrayLength!,
      entries: Object.freeze(entries),
    })
  }
  return Object.freeze({ kind: 'object' as const, entries: Object.freeze(entries) })
}

function assertConstJsonValue(candidate: unknown, path: string, checked: Set<object>): void {
  const ancestors = new Set<object>()
  const stack: Array<{ value: unknown; path: string; leave?: boolean }> = [{ value: candidate, path }]
  while (stack.length) {
    const current = stack.pop()!
    const value = current.value
    if (current.leave) {
      ancestors.delete(value as object)
      checked.add(value as object)
      continue
    }
    if (value === null || typeof value === 'string' || typeof value === 'boolean') continue
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) definitionError(current.path, 'must be a finite JSON number')
      continue
    }
    if (typeof value !== 'object') {
      definitionError(current.path, 'must be a finite, acyclic JSON value made from plain objects')
    }
    if (ancestors.has(value)) definitionError(current.path, 'must be an acyclic JSON value')
    if (checked.has(value)) continue
    let snapshot: JsonContainerSnapshot
    try {
      snapshot = snapshotJsonContainer(value)
    } catch {
      definitionError(current.path, 'must be a finite, acyclic JSON value made from plain objects')
    }
    ancestors.add(value)
    stack.push({ ...current, leave: true })
    for (let index = snapshot.entries.length - 1; index >= 0; index -= 1) {
      const entry = snapshot.entries[index]!
      stack.push({ value: entry.value, path: pointer(current.path, entry.key) })
    }
  }
}

interface SchemaVisit {
  readonly schema: unknown
  readonly path: string
  readonly leave?: boolean
}

function assertSchemaBranches(value: unknown, path: string, children: SchemaVisit[]): void {
  if (!Array.isArray(value) || value.length === 0) definitionError(path, 'must be a non-empty array')
  // Iteration includes sparse entries so an absent branch cannot silently disappear.
  for (let index = 0; index < value.length; index += 1) {
    children.push({ schema: value[index], path: pointer(path, index) })
  }
}

function assertRequiredNames(
  value: unknown,
  path: string,
  declaredProperties?: Record<string, unknown>,
): number {
  if (value === undefined) return 0
  if (!Array.isArray(value)) {
    definitionError(path, 'must be an array')
  }
  const required = new Set<string>()
  for (let index = 0; index < value.length; index += 1) {
    const name = value[index]
    if (typeof name !== 'string') {
      definitionError(pointer(path, index), 'must be a string')
    }
    if (declaredProperties !== undefined
      && !Object.prototype.hasOwnProperty.call(declaredProperties, name)) {
      definitionError(pointer(path, index), 'must name a declared property')
    }
    if (required.has(name)) {
      definitionError(pointer(path, index), 'duplicates an earlier required name')
    }
    required.add(name)
  }
  return required.size
}

function assertSchemaAt(
  schema: unknown,
  path: string,
  children: SchemaVisit[],
  checkedConstants: Set<object>,
): asserts schema is JsonSchema {
  if (!isPlainRecord(schema)) definitionError(path, 'must be a plain object')
  assertDescription(schema, path)
  if (Object.prototype.hasOwnProperty.call(schema, 'const')) {
    assertConstJsonValue(schema.const, pointer(path, 'const'), checkedConstants)
  }
  for (const keyword of ['oneOf', 'anyOf'] as const) {
    if (Object.prototype.hasOwnProperty.call(schema, keyword)) {
      assertSchemaBranches(schema[keyword], pointer(path, keyword), children)
    }
  }
  switch (schema.type) {
    case 'string': {
      assertAllowedKeys(schema, SCHEMA_KEYS.string, path)
      assertEnum(schema.enum, (item): item is string => typeof item === 'string', pointer(path, 'enum'))
      const minimum = assertNonNegativeInteger(schema.minLength, pointer(path, 'minLength'))
      const maximum = assertNonNegativeInteger(schema.maxLength, pointer(path, 'maxLength'))
      if (minimum !== undefined && maximum !== undefined && minimum > maximum) {
        definitionError(path, 'minLength must not exceed maxLength')
      }
      return
    }
    case 'number':
    case 'integer': {
      assertAllowedKeys(schema, SCHEMA_KEYS.number, path)
      assertEnum(
        schema.enum,
        (item): item is number => typeof item === 'number'
          && Number.isFinite(item)
          && (schema.type !== 'integer' || Number.isSafeInteger(item)),
        pointer(path, 'enum'),
      )
      const minimum = assertFiniteNumber(schema.minimum, pointer(path, 'minimum'))
      const maximum = assertFiniteNumber(schema.maximum, pointer(path, 'maximum'))
      if (schema.type === 'integer') {
        if (minimum !== undefined && !Number.isSafeInteger(minimum)) {
          definitionError(pointer(path, 'minimum'), 'must be a safe integer')
        }
        if (maximum !== undefined && !Number.isSafeInteger(maximum)) {
          definitionError(pointer(path, 'maximum'), 'must be a safe integer')
        }
      }
      if (minimum !== undefined && maximum !== undefined && minimum > maximum) {
        definitionError(path, 'minimum must not exceed maximum')
      }
      return
    }
    case 'boolean':
      assertAllowedKeys(schema, SCHEMA_KEYS.boolean, path)
      assertEnum(schema.enum, (item): item is boolean => typeof item === 'boolean', pointer(path, 'enum'))
      return
    case 'null':
      assertAllowedKeys(schema, SCHEMA_KEYS.null, path)
      return
    case 'array': {
      assertAllowedKeys(schema, SCHEMA_KEYS.array, path)
      if (!Object.prototype.hasOwnProperty.call(schema, 'items')) {
        definitionError(pointer(path, 'items'), 'is required')
      }
      const minimum = assertNonNegativeInteger(schema.minItems, pointer(path, 'minItems'))
      const maximum = assertNonNegativeInteger(schema.maxItems, pointer(path, 'maxItems'))
      if (minimum !== undefined && maximum !== undefined && minimum > maximum) {
        definitionError(path, 'minItems must not exceed maxItems')
      }
      children.push({ schema: schema.items, path: pointer(path, 'items') })
      return
    }
    case 'object': {
      assertAllowedKeys(schema, SCHEMA_KEYS.object, path)
      if (!isPlainRecord(schema.properties)) {
        definitionError(pointer(path, 'properties'), 'must be a plain object')
      }
      if (schema.additionalProperties !== undefined && schema.additionalProperties !== false) {
        definitionError(pointer(path, 'additionalProperties'), 'may only be false')
      }
      const propertyNames = Object.keys(schema.properties)
      for (const propertyName of propertyNames) {
        children.push({
          schema: schema.properties[propertyName],
          path: pointer(pointer(path, 'properties'), propertyName),
        })
      }
      assertRequiredNames(schema.required, pointer(path, 'required'), schema.properties)
      const minimum = assertNonNegativeInteger(schema.minProperties, pointer(path, 'minProperties'))
      const maximum = assertNonNegativeInteger(schema.maxProperties, pointer(path, 'maxProperties'))
      if (minimum !== undefined && maximum !== undefined && minimum > maximum) {
        definitionError(path, 'minProperties must not exceed maxProperties')
      }
      return
    }
    case undefined: {
      assertAllowedKeys(schema, SCHEMA_KEYS.constraint, path)
      const requiredCount = assertRequiredNames(schema.required, pointer(path, 'required'))
      const hasConstraint = Object.prototype.hasOwnProperty.call(schema, 'const')
        || Object.prototype.hasOwnProperty.call(schema, 'oneOf')
        || Object.prototype.hasOwnProperty.call(schema, 'anyOf')
        || requiredCount > 0
      if (!hasConstraint) {
        definitionError(path, 'must contain const, oneOf, anyOf, or a non-empty required constraint')
      }
      return
    }
    default:
      definitionError(pointer(path, 'type'), 'must be one of object, array, string, number, integer, boolean, or null')
  }
}

const validatedFrozenObjectSchemas = new WeakSet<object>()

export function assertObjectJsonSchema(schema: unknown): asserts schema is ObjectJsonSchema {
  if (typeof schema === 'object' && schema !== null && validatedFrozenObjectSchemas.has(schema)) {
    return
  }
  // Completed nodes are reusable within this call. Only deeply frozen schemas
  // may be cached across calls; any mutable node must be checked again.
  const checked = new Set<object>()
  const checkedConstants = new Set<object>()
  const ancestors = new Set<object>()
  let allNodesFrozen = true
  const stack: SchemaVisit[] = [{ schema, path: '' }]
  while (stack.length) {
    const current = stack.pop()!
    if (!isPlainRecord(current.schema)) definitionError(current.path, 'must be a plain object')
    if (!Object.isFrozen(current.schema)) allNodesFrozen = false
    if (current.leave) {
      ancestors.delete(current.schema)
      checked.add(current.schema)
      continue
    }
    if (ancestors.has(current.schema)) definitionError(current.path, 'must not be cyclic')
    if (checked.has(current.schema)) continue
    const children: SchemaVisit[] = []
    assertSchemaAt(current.schema, current.path, children, checkedConstants)
    ancestors.add(current.schema)
    stack.push({ ...current, leave: true })
    for (let index = children.length - 1; index >= 0; index -= 1) stack.push(children[index]!)
  }
  if ((schema as JsonSchema).type !== 'object') {
    definitionError('/type', 'root schema type must be object')
  }
  if (allNodesFrozen) {
    for (const constant of checkedConstants) {
      if (!Object.isFrozen(constant)) {
        allNodesFrozen = false
        break
      }
    }
    if (allNodesFrozen && typeof schema === 'object' && schema !== null) {
      validatedFrozenObjectSchemas.add(schema)
    }
  }
}

interface ValidationState {
  readonly issues: SchemaValidationIssue[]
  readonly maxDepth: number | undefined
  readonly maxIssues: number | undefined
  readonly predicate?: boolean
  readonly ancestors: Set<object>
  readonly constantComparisons: WeakMap<object, WeakSet<object>>
  truncated: boolean
}

function addIssue(
  state: ValidationState,
  path: string,
  code: SchemaValidationIssueCode,
  message: string,
): void {
  if (state.maxIssues !== undefined && state.issues.length >= state.maxIssues) {
    state.truncated = true
    return
  }
  state.issues.push(Object.freeze({ path, code, message }))
}

function hasEnumValue(values: readonly JsonPrimitive[] | undefined, value: JsonPrimitive): boolean {
  return values === undefined || values.includes(value)
}

function jsonValuesEqual(left: unknown, right: JsonValue, checked: WeakMap<object, WeakSet<object>>): boolean {
  const leftAncestors = new Set<object>()
  const rightAncestors = new Set<object>()
  const stack: Array<{ left: unknown; right: unknown; leave?: boolean }> = [{ left, right }]
  while (stack.length) {
    const current = stack.pop()!
    const a = current.left, b = current.right
    if (current.leave) {
      leftAncestors.delete(a as object)
      rightAncestors.delete(b as object)
      let pairs = checked.get(a as object)
      if (!pairs) { pairs = new WeakSet(); checked.set(a as object, pairs) }
      pairs.add(b as object)
      continue
    }
    if (b === null || typeof b !== 'object') {
      if (a !== b) return false
      continue
    }
    if (a === null || typeof a !== 'object') return false
    if (leftAncestors.has(a) || rightAncestors.has(b)) return false
    if (checked.get(a)?.has(b)) continue
    let aSnapshot: JsonContainerSnapshot, bSnapshot: JsonContainerSnapshot
    try {
      aSnapshot = snapshotJsonContainer(a)
      bSnapshot = snapshotJsonContainer(b)
    } catch { return false }
    if (aSnapshot.kind !== bSnapshot.kind || aSnapshot.entries.length !== bSnapshot.entries.length) return false
    if (aSnapshot.kind === 'array' && bSnapshot.kind === 'array' && aSnapshot.length !== bSnapshot.length) return false
    const bEntries = new Map(bSnapshot.entries.map(entry => [entry.key, entry.value]))
    leftAncestors.add(a)
    rightAncestors.add(b)
    stack.push({ ...current, leave: true })
    for (let index = aSnapshot.entries.length - 1; index >= 0; index -= 1) {
      const entry = aSnapshot.entries[index]!
      if (!bEntries.has(entry.key)) return false
      stack.push({ left: entry.value, right: bEntries.get(entry.key) })
    }
  }
  return true
}

interface ValidationVisit {
  readonly schema: JsonSchema
  readonly value: unknown
  readonly path: string
  readonly depth: number
  readonly state: ValidationState
  /** Branches for this same value and ancestry share predicate results. */
  readonly matches: Map<JsonSchema, boolean>
}

type ValidationSteps = Generator<ValidationVisit, void, void>

function* schemaMatchesAt(visit: ValidationVisit, schema: JsonSchema): Generator<ValidationVisit, boolean, void> {
  const cached = visit.matches.get(schema)
  if (cached !== undefined) return cached
  const state: ValidationState = {
    issues: [], maxDepth: visit.state.maxDepth, maxIssues: undefined,
    ancestors: visit.state.ancestors, constantComparisons: visit.state.constantComparisons, predicate: true, truncated: false,
  }
  yield { ...visit, schema, state }
  const matched = state.issues.length === 0
  visit.matches.set(schema, matched)
  return matched
}

function singleFieldChoices(branches: readonly JsonSchema[]): string | undefined {
  const fields = new Set<string>()
  for (const branch of branches) {
    if (branch.type !== undefined || branch.required?.length !== 1 || Object.keys(branch).length !== 1) return
    fields.add(branch.required[0]!)
  }
  if (fields.size === branches.length) return [...fields].map(field => JSON.stringify(field)).join(', ')
}

function* validateCombinators(visit: ValidationVisit): ValidationSteps {
  const { schema, value, path, state } = visit
  if (Object.prototype.hasOwnProperty.call(schema, 'const') && !jsonValuesEqual(value, schema.const as JsonValue, state.constantComparisons)) {
    addIssue(state, path, 'const', 'value does not deeply equal the required constant')
  }
  if (validationStopped(state)) return
  if (schema.anyOf !== undefined) {
    let matched = false
    for (const branch of schema.anyOf) {
      if (yield* schemaMatchesAt(visit, branch)) { matched = true; break }
    }
    if (!matched) addIssue(state, path, 'any_of', 'expected at least one anyOf branch to match')
  }
  if (validationStopped(state)) return
  if (schema.oneOf !== undefined) {
    let matches = 0
    for (const branch of schema.oneOf) {
      if (yield* schemaMatchesAt(visit, branch)) matches += 1
      if (matches > 1) break
    }
    if (matches !== 1) {
      const fields = schema.type === 'object' && isPlainRecord(value) && !state.predicate
        ? singleFieldChoices(schema.oneOf) : undefined
      const count = matches > 1 ? 'more than one' : 'none'
      addIssue(state, path, 'one_of', fields
        ? `specify exactly one of ${fields} when supplying this object (found ${count})`
        : `expected exactly one oneOf branch to match; matched ${count}`)
    }
  }
}

function validationStopped(state: ValidationState): boolean {
  return state.truncated || Boolean(state.predicate && state.issues.length)
}

function validateRequiredConstraint(
  required: readonly string[] | undefined,
  value: unknown,
  path: string,
  state: ValidationState,
): void {
  if (required === undefined || !isPlainRecord(value)) return
  for (const name of required) {
    if (validationStopped(state)) break
    if (!Object.prototype.hasOwnProperty.call(value, name)) {
      addIssue(state, pointer(path, name), 'required', 'required property is missing')
    }
  }
}

function* validateValueSteps(visit: ValidationVisit): ValidationSteps {
  const { schema, value, path, depth, state } = visit
  if (validationStopped(state)) return
  if (state.maxDepth !== undefined && depth > state.maxDepth) {
    addIssue(state, path, 'max_depth', `value exceeds the configured depth of ${state.maxDepth}`)
    return
  }

  yield* validateCombinators(visit)
  if (validationStopped(state)) return

  switch (schema.type) {
    case 'string': {
      if (typeof value !== 'string') {
        addIssue(state, path, 'type', 'expected string')
        return
      }
      if (!hasEnumValue(schema.enum, value)) addIssue(state, path, 'enum', 'value is not in the allowed enum')
      let length = 0
      if (schema.minLength !== undefined || schema.maxLength !== undefined) {
        // JSON Schema counts Unicode code points, not UTF-16 code units or graphemes.
        for (let index = 0; index < value.length; length += 1) {
          index += value.codePointAt(index)! > 0xffff ? 2 : 1
        }
      }
      if (schema.minLength !== undefined && length < schema.minLength) {
        addIssue(state, path, 'min_length', `expected at least ${schema.minLength} characters`)
      }
      if (schema.maxLength !== undefined && length > schema.maxLength) {
        addIssue(state, path, 'max_length', `expected at most ${schema.maxLength} characters`)
      }
      return
    }
    case 'number':
    case 'integer':
      if (typeof value !== 'number') {
        addIssue(state, path, 'type', `expected ${schema.type}`)
        return
      }
      if (!Number.isFinite(value)) {
        addIssue(state, path, 'not_finite', 'expected a finite number')
        return
      }
      if (schema.type === 'integer' && !Number.isSafeInteger(value)) {
        addIssue(state, path, 'integer', 'expected a safe integer')
        return
      }
      if (!hasEnumValue(schema.enum, value)) addIssue(state, path, 'enum', 'value is not in the allowed enum')
      if (schema.minimum !== undefined && value < schema.minimum) {
        addIssue(state, path, 'minimum', `expected a value greater than or equal to ${schema.minimum}`)
      }
      if (schema.maximum !== undefined && value > schema.maximum) {
        addIssue(state, path, 'maximum', `expected a value less than or equal to ${schema.maximum}`)
      }
      return
    case 'boolean':
      if (typeof value !== 'boolean') {
        addIssue(state, path, 'type', 'expected boolean')
        return
      }
      if (!hasEnumValue(schema.enum, value)) addIssue(state, path, 'enum', 'value is not in the allowed enum')
      return
    case 'null':
      if (value !== null) addIssue(state, path, 'type', 'expected null')
      return
    case 'array':
      if (!Array.isArray(value)) {
        addIssue(state, path, 'type', 'expected array')
        return
      }
      if (state.ancestors.has(value)) {
        addIssue(state, path, 'cycle', 'cyclic values are not JSON-safe')
        return
      }
      if (schema.minItems !== undefined && value.length < schema.minItems) {
        addIssue(state, path, 'min_items', `expected at least ${schema.minItems} items`)
      }
      if (schema.maxItems !== undefined && value.length > schema.maxItems) {
        addIssue(state, path, 'max_items', `expected at most ${schema.maxItems} items`)
      }
      state.ancestors.add(value)
      try {
        for (let index = 0; index < value.length && !validationStopped(state); index += 1) {
          yield { schema: schema.items, value: value[index], path: pointer(path, index), depth: depth + 1, state, matches: new Map() }
        }
      } finally {
        state.ancestors.delete(value)
      }
      return
    case 'object': {
      if (!isPlainRecord(value)) {
        addIssue(state, path, 'type', 'expected a plain object')
        return
      }
      if (state.ancestors.has(value)) {
        addIssue(state, path, 'cycle', 'cyclic values are not JSON-safe')
        return
      }
      let keys: string[]
      try {
        keys = Object.keys(value)
      } catch {
        addIssue(state, path, 'type', 'object keys could not be read')
        return
      }
      if (schema.minProperties !== undefined && keys.length < schema.minProperties) {
        addIssue(state, path, 'min_properties', `expected at least ${schema.minProperties} properties`)
      }
      if (schema.maxProperties !== undefined && keys.length > schema.maxProperties) {
        addIssue(state, path, 'max_properties', `expected at most ${schema.maxProperties} properties`)
      }
      for (const required of schema.required ?? []) {
        if (validationStopped(state)) break
        if (!Object.prototype.hasOwnProperty.call(value, required)) {
          addIssue(state, pointer(path, required), 'required', 'required property is missing')
        }
      }
      for (const key of keys) {
        if (validationStopped(state)) break
        if (!Object.prototype.hasOwnProperty.call(schema.properties, key)) {
          addIssue(state, pointer(path, key), 'additional_property', 'undeclared properties are not allowed')
        }
      }
      state.ancestors.add(value)
      try {
        for (const key of Object.keys(schema.properties)) {
          if (validationStopped(state)) break
          if (!Object.prototype.hasOwnProperty.call(value, key)) continue
          let propertyValue: unknown
          try {
            propertyValue = value[key]
          } catch {
            addIssue(state, pointer(path, key), 'type', 'property could not be read')
            continue
          }
          yield { schema: schema.properties[key]!, value: propertyValue, path: pointer(path, key), depth: depth + 1, state, matches: new Map() }
        }
      } finally {
        state.ancestors.delete(value)
      }
      return
    }
    case undefined:
      validateRequiredConstraint(schema.required, value, path, state)
      return
  }
}

function positiveSafeInteger(value: number | undefined, label: string): number | undefined {
  if (value === undefined) return undefined
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive safe integer.`)
  }
  return value
}

export function validateObjectJsonSchema(
  schema: ObjectJsonSchema,
  value: unknown,
  options: SchemaValidationOptions = {},
): SchemaValidationResult {
  assertObjectJsonSchema(schema)
  const state: ValidationState = {
    issues: [],
    maxDepth: positiveSafeInteger(options.maxDepth, 'maxDepth'),
    maxIssues: positiveSafeInteger(options.maxIssues, 'maxIssues'),
    ancestors: new Set<object>(),
    constantComparisons: new WeakMap(),
    truncated: false,
  }
  // Drive nested schemas and combinators without growing the JavaScript call stack.
  const stack: ValidationSteps[] = [validateValueSteps({ schema, value, path: '', depth: 0, state, matches: new Map() })]
  while (stack.length) {
    const next = stack[stack.length - 1]!.next()
    if (next.done) stack.pop()
    else stack.push(validateValueSteps(next.value))
  }

  return Object.freeze({
    valid: state.issues.length === 0 && !state.truncated,
    issues: Object.freeze([...state.issues]),
    truncated: state.truncated,
  })
}

export function assertMatchesObjectJsonSchema(
  schema: ObjectJsonSchema,
  value: unknown,
  options?: SchemaValidationOptions,
): asserts value is JsonObject {
  const result = validateObjectJsonSchema(schema, value, options)
  if (!result.valid) {
    const first = result.issues[0]
    const location = first?.path || '$'
    throw new TypeError(`Value does not match object JSON schema at ${location}: ${first?.message ?? 'validation stopped'}`)
  }
}

export function jsonSchemaAccepts(
  schema: JsonSchema,
  value: JsonValue,
  options: SchemaValidationOptions = {},
): boolean {
  const wrapper: ObjectJsonSchema = {
    type: 'object',
    properties: { value: schema },
    required: ['value'],
    additionalProperties: false,
  }
  return validateObjectJsonSchema(wrapper, { value }, options).valid
}
