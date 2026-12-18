// SPDX-License-Identifier: MPL-2.0
const SCHEMA_MAPS = new Set([
  'properties',
  'patternProperties',
  '$defs',
  'definitions',
  'dependentSchemas',
  'dependencies',
])

const LITERAL_VALUES = new Set(['const', 'default', 'enum', 'examples', 'dependentRequired'])

const COLLAPSIBLE_JSON_TYPES = new Set([
  'string',
  'number',
  'integer',
  'boolean',
  'object',
  'array',
])

/**
 * Gemini compiles JSON Schemas (`parametersJsonSchema` and `responseJsonSchema`)
 * into a constrained-decoding finite-state machine: `minItems` / `maxItems`
 * duplicate `items` for every counted position (e.g. `maxItems: 255` unrolls
 * 255 copies of nested `anyOf` objects), `minimum` / `maximum` expand multi-digit
 * numeric range DFAs (e.g. `2147483647`), `pattern` / `propertyNames` / `$schema`
 * are outside Gemini's supported subset, and string/property counting keywords
 * add wire tokens that Gemini ignores at decode time. Host validators enforce
 * all value, pattern, and cardinality bounds locally.
 */
const STRIPPED_GOOGLE_SCHEMA_KEYWORDS = new Set([
  '$schema',
  '$comment',
  'minItems',
  'maxItems',
  'uniqueItems',
  'contains',
  'minContains',
  'maxContains',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minLength',
  'maxLength',
  'pattern',
  'minProperties',
  'maxProperties',
  'propertyNames',
])

function isPlainJsonRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function mapRecordValues(
  record: Record<string, unknown>,
  mapValue: (value: unknown, key: string) => unknown,
): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    result[key] = mapValue(value, key)
  }
  return result
}

function clonePlainJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(clonePlainJsonValue)
  if (!isPlainJsonRecord(value)) return value
  return mapRecordValues(value, (child) => clonePlainJsonValue(child))
}

function normalizeNode(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(normalizeNode)
  if (!isPlainJsonRecord(schema)) return schema
  const properties = isPlainJsonRecord(schema.properties) ? schema.properties : undefined
  const entries: Array<[string, unknown]> = []
  let mergedDefs: Record<string, unknown> | undefined

  for (const [key, value] of Object.entries(schema)) {
    if (LITERAL_VALUES.has(key)) {
      entries.push([key, clonePlainJsonValue(value)])
      continue
    }
    // Rewrite Draft-07 `definitions` into Draft 2020-12 `$defs` so sibling
    // filtering alongside `$ref` preserves local definitions (key starts with `$`).
    if ((key === 'definitions' || key === '$defs') && isPlainJsonRecord(value)) {
      mergedDefs ??= {}
      const normalizedMap = mapRecordValues(value, (child) => normalizeNode(child))
      for (const [defName, defValue] of Object.entries(normalizedMap)) {
        if (key === '$defs' || !Object.hasOwn(mergedDefs, defName)) {
          mergedDefs[defName] = defValue
        }
      }
      continue
    }
    if (key === '$ref' && typeof value === 'string' && value.startsWith('#/definitions/')) {
      entries.push(['$ref', `#/$defs/${value.slice('#/definitions/'.length)}`])
      continue
    }
    if (SCHEMA_MAPS.has(key) && isPlainJsonRecord(value)) {
      entries.push([key, mapRecordValues(value, (child) => normalizeNode(child))])
      continue
    }
    if (key === 'required' && properties && Array.isArray(value)) {
      entries.push([key, value.filter((name) => typeof name === 'string' && Object.hasOwn(properties, name))])
      continue
    }
    if (key === 'exclusiveMinimum' && typeof value === 'boolean') {
      if (value && typeof schema.minimum === 'number') {
        entries.push([key, schema.minimum])
      }
      continue
    }
    if (key === 'exclusiveMaximum' && typeof value === 'boolean') {
      if (value && typeof schema.maximum === 'number') {
        entries.push([key, schema.maximum])
      }
      continue
    }
    if (key === 'minimum' && schema.exclusiveMinimum === true) continue
    if (key === 'maximum' && schema.exclusiveMaximum === true) continue
    if (key === 'items' && Array.isArray(value)) {
      entries.push(['prefixItems', value.map(normalizeNode)])
      continue
    }
    if (key === 'additionalItems' && Array.isArray(schema.items)) {
      entries.push(['items', normalizeNode(value)])
      continue
    }
    entries.push([key, normalizeNode(value)])
  }

  if (mergedDefs) {
    entries.push(['$defs', mergedDefs])
  }

  return Object.fromEntries(entries)
}

function cutUnsafeRefLoops(schema: unknown, target: string, safe: boolean): unknown {
  if (Array.isArray(schema)) return schema.map((item) => cutUnsafeRefLoops(item, target, safe))
  if (!isPlainJsonRecord(schema)) return schema
  if (schema.$ref === target && !safe) return {}
  const required = Array.isArray(schema.required) ? schema.required : []
  return mapRecordValues(schema, (value, key) => {
    if (LITERAL_VALUES.has(key)) return clonePlainJsonValue(value)
    if (key === 'items') {
      return cutUnsafeRefLoops(value, target, safe || !(Number(schema.minItems) > 0))
    }
    if (key === 'properties' && isPlainJsonRecord(value)) {
      return mapRecordValues(value, (child, name) => cutUnsafeRefLoops(child, target, safe || !required.includes(name)))
    }
    if (SCHEMA_MAPS.has(key) && isPlainJsonRecord(value)) {
      return mapRecordValues(value, (child) => cutUnsafeRefLoops(child, target, safe))
    }
    return cutUnsafeRefLoops(value, target, safe)
  })
}

function isPlainNullBranch(branch: unknown): branch is Record<string, unknown> {
  return isPlainJsonRecord(branch)
    && branch.type === 'null'
    && Object.keys(branch).every((key) => key === 'type' || key === 'title' || key === 'description')
}

function isCollapsibleNonNullBranch(branch: unknown): branch is Record<string, unknown> & { type: string } {
  return isPlainJsonRecord(branch)
    && typeof branch.type === 'string'
    && COLLAPSIBLE_JSON_TYPES.has(branch.type)
    && branch.enum === undefined
    && branch.$ref === undefined
    && branch.anyOf === undefined
    && branch.oneOf === undefined
    && branch.allOf === undefined
}

const NULLABLE_WRAPPER_METADATA_KEYS = new Set(['anyOf', 'oneOf', 'title', 'description', 'default', 'examples'])

function tryCollapseNullableUnion(schema: Record<string, unknown>): Record<string, unknown> | undefined {
  const branches = Array.isArray(schema.anyOf) && schema.oneOf === undefined
    ? schema.anyOf
    : Array.isArray(schema.oneOf) && schema.anyOf === undefined
      ? schema.oneOf
      : undefined
  if (!branches || branches.length !== 2) return undefined
  if (!Object.keys(schema).every((key) => NULLABLE_WRAPPER_METADATA_KEYS.has(key))) return undefined

  const [first, second] = branches
  const nonNull = isPlainNullBranch(second) && isCollapsibleNonNullBranch(first)
    ? first
    : isPlainNullBranch(first) && isCollapsibleNonNullBranch(second)
      ? second
      : undefined
  if (!nonNull) return undefined

  return {
    ...nonNull,
    type: [nonNull.type, 'null'],
    ...(schema.title !== undefined && nonNull.title === undefined ? { title: schema.title } : {}),
    ...(schema.description !== undefined && nonNull.description === undefined ? { description: schema.description } : {}),
    ...(schema.default !== undefined && nonNull.default === undefined ? { default: clonePlainJsonValue(schema.default) } : {}),
    ...(schema.examples !== undefined && nonNull.examples === undefined ? { examples: clonePlainJsonValue(schema.examples) } : {}),
  }
}

function finalizeGoogleSchemaNode(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(finalizeGoogleSchemaNode)
  if (!isPlainJsonRecord(schema)) return schema

  // Gemini rejects non-`$` sibling keywords alongside `$ref`.
  if (typeof schema.$ref === 'string') {
    const refEntries: Array<[string, unknown]> = []
    for (const [key, value] of Object.entries(schema)) {
      if (!key.startsWith('$') || STRIPPED_GOOGLE_SCHEMA_KEYWORDS.has(key)) continue
      if (SCHEMA_MAPS.has(key) && isPlainJsonRecord(value)) {
        refEntries.push([key, mapRecordValues(value, (child) => finalizeGoogleSchemaNode(child))])
      } else {
        refEntries.push([key, finalizeGoogleSchemaNode(value)])
      }
    }
    return Object.fromEntries(refEntries)
  }

  const entries: Array<[string, unknown]> = []
  let hasExplicitType = schema.type !== undefined
  let hasExplicitEnum = schema.enum !== undefined

  for (const [key, value] of Object.entries(schema)) {
    if (STRIPPED_GOOGLE_SCHEMA_KEYWORDS.has(key)) continue
    if (key === 'const') {
      if (typeof value === 'string') {
        if (!hasExplicitType) {
          entries.push(['type', 'string'])
          hasExplicitType = true
        }
        if (!hasExplicitEnum) {
          entries.push(['enum', [value]])
          hasExplicitEnum = true
        }
      } else if (typeof value === 'number' && Number.isFinite(value)) {
        if (!hasExplicitType) {
          entries.push(['type', Number.isInteger(value) ? 'integer' : 'number'])
          hasExplicitType = true
        }
        if (!hasExplicitEnum) {
          entries.push(['enum', [value]])
          hasExplicitEnum = true
        }
      } else if (typeof value === 'boolean' && !hasExplicitType) {
        entries.push(['type', 'boolean'])
        hasExplicitType = true
      } else if (value === null && !hasExplicitType) {
        entries.push(['type', 'null'])
        hasExplicitType = true
      }
      continue
    }
    if (LITERAL_VALUES.has(key)) {
      entries.push([key, clonePlainJsonValue(value)])
      continue
    }
    if (SCHEMA_MAPS.has(key) && isPlainJsonRecord(value)) {
      entries.push([key, mapRecordValues(value, (child) => finalizeGoogleSchemaNode(child))])
      continue
    }
    entries.push([key, finalizeGoogleSchemaNode(value)])
  }

  const finalized = Object.fromEntries(entries)
  return tryCollapseNullableUnion(finalized) ?? finalized
}

/**
 * Gemini's `parametersJsonSchema` and `responseJsonSchema` accept standard JSON
 * Schema while rejecting legacy Draft-04/07 shapes, `$ref` sibling keywords, and
 * non-empty-loop self `$ref`s, and unrolling array/numeric bounds and redundant
 * nullable `anyOf` branches into oversized constrained-decoding FSMs.
 */
export function normalizeGoogleToolJsonSchema(schema: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const normalized = normalizeNode(schema)
  if (!isPlainJsonRecord(normalized)) return {}
  const withCutDefs = mapRecordValues(normalized, (value, key) => (
    (key === '$defs' || key === 'definitions') && isPlainJsonRecord(value)
      ? mapRecordValues(value, (def, name) => cutUnsafeRefLoops(def, `#/${key}/${name}`, false))
      : value
  ))
  const cut = cutUnsafeRefLoops(withCutDefs, '#', false)
  const finalized = finalizeGoogleSchemaNode(cut)
  return isPlainJsonRecord(finalized) ? finalized : {}
}
