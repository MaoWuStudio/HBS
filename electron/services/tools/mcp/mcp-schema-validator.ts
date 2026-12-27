// SPDX-License-Identifier: MPL-2.0
import { isJsonObject, type JsonObject, type JsonValue } from '@hongbaoshu/harness-core'
import { Ajv, AjvJsonSchemaValidator } from '@modelcontextprotocol/client/validators/ajv'

const STANDARD_DIALECT_URIS = new Set([
  'https://json-schema.org/draft/2020-12/schema',
  'http://json-schema.org/draft/2020-12/schema',
  'https://json-schema.org/draft/2019-09/schema',
  'http://json-schema.org/draft/2019-09/schema',
  'https://json-schema.org/draft-07/schema',
  'http://json-schema.org/draft-07/schema',
  'https://json-schema.org/draft-06/schema',
  'http://json-schema.org/draft-06/schema',
])

const MAX_COMPILED_MCP_VALIDATOR_CACHE_ENTRIES = 512
const compiledMcpValidators = new Map<string, ReturnType<AjvJsonSchemaValidator['getValidator']>>()

let standardValidatorSingleton: AjvJsonSchemaValidator | undefined
let draft7FallbackValidatorSingleton: AjvJsonSchemaValidator | undefined

function disableEngineValidateFormats(target: unknown): void {
  if (!target || typeof target !== 'object') return
  const opts = (target as { opts?: { validateFormats?: boolean } }).opts
  if (opts && typeof opts === 'object') {
    opts.validateFormats = false
  }
}

function getSharedStandardMcpValidator(): AjvJsonSchemaValidator {
  if (!standardValidatorSingleton) {
    const instance = new AjvJsonSchemaValidator()
    // Pre-initialize all three built-in dialect engines and disable format enforcement
    // so annotations like `format: "uri"` do not reject valid tool arguments or results.
    instance.getValidator({ $schema: 'http://json-schema.org/draft-07/schema#', type: 'object' })
    instance.getValidator({ $schema: 'https://json-schema.org/draft/2019-09/schema', type: 'object' })
    const internal = instance as unknown as { ajv?: unknown; _ajvDraft7?: unknown; _ajv2019?: unknown }
    disableEngineValidateFormats(internal.ajv)
    disableEngineValidateFormats(internal._ajvDraft7)
    disableEngineValidateFormats(internal._ajv2019)
    standardValidatorSingleton = instance
  }
  return standardValidatorSingleton
}

function getSharedDraft7FallbackValidator(): AjvJsonSchemaValidator {
  if (!draft7FallbackValidatorSingleton) {
    const fallbackAjv = new Ajv({
      strict: false,
      validateFormats: false,
      validateSchema: false,
      allErrors: true,
    })
    draft7FallbackValidatorSingleton = new AjvJsonSchemaValidator(fallbackAjv)
  }
  return draft7FallbackValidatorSingleton
}

function sanitizeSchemaNodeForStatelessCompile(
  value: JsonValue,
  inPropertyMap = false,
): JsonValue {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeSchemaNodeForStatelessCompile(item, false))
  }
  if (!isJsonObject(value)) {
    return value
  }
  if (inPropertyMap) {
    const out: Record<string, JsonValue> = {}
    for (const [key, entry] of Object.entries(value)) {
      out[key] = sanitizeSchemaNodeForStatelessCompile(entry, false)
    }
    return out
  }
  if (value.$async === true) {
    throw new Error('MCP schema uses the unsupported Ajv $async extension.')
  }
  const out: Record<string, JsonValue> = {}
  for (const [key, entry] of Object.entries(value)) {
    // Literal values may themselves contain fields such as id or $id.
    if (key === 'const' || key === 'enum') {
      out[key] = entry
      continue
    }
    // Strip $id (and draft-04 schema-level string `id`) so shared Ajv instances never cache or collide across servers.
    if (key === '$id') continue
    if (key === 'id' && typeof entry === 'string') continue
    if (key === 'properties' || key === 'patternProperties' || key === '$defs' || key === 'definitions') {
      out[key] = sanitizeSchemaNodeForStatelessCompile(entry, true)
      continue
    }
    out[key] = sanitizeSchemaNodeForStatelessCompile(entry, false)
  }
  // Normalize draft-04 boolean exclusiveMinimum / exclusiveMaximum into numeric draft-07/2020-12 form.
  if (out.exclusiveMinimum === true) {
    if (typeof out.minimum === 'number') {
      out.exclusiveMinimum = out.minimum
      delete out.minimum
    } else {
      delete out.exclusiveMinimum
    }
  } else if (out.exclusiveMinimum === false) {
    delete out.exclusiveMinimum
  }
  if (out.exclusiveMaximum === true) {
    if (typeof out.maximum === 'number') {
      out.exclusiveMaximum = out.maximum
      delete out.maximum
    } else {
      delete out.exclusiveMaximum
    }
  } else if (out.exclusiveMaximum === false) {
    delete out.exclusiveMaximum
  }
  return out
}

export function compileStatelessMcpValidator(rawSchema: JsonObject): ReturnType<AjvJsonSchemaValidator['getValidator']> {
  const sanitized = sanitizeSchemaNodeForStatelessCompile(rawSchema) as Record<string, JsonValue>
  const rawDialect = typeof sanitized.$schema === 'string' ? sanitized.$schema.trim().replace(/#$/u, '') : undefined
  const isStandardDialect = rawDialect === undefined || STANDARD_DIALECT_URIS.has(rawDialect)
  const prefersDraft7Fallback = Boolean(
    !isStandardDialect
    && ((rawDialect && /draft-0?4/iu.test(rawDialect)) || ('definitions' in sanitized && !('$defs' in sanitized))),
  )
  if (!isStandardDialect) {
    delete sanitized.$schema
  }
  const cacheKey = `${prefersDraft7Fallback ? 'd7:' : 'std:'}${JSON.stringify(sanitized)}`
  const cached = compiledMcpValidators.get(cacheKey)
  if (cached) {
    compiledMcpValidators.delete(cacheKey)
    compiledMcpValidators.set(cacheKey, cached)
    return cached
  }
  let compiled: ReturnType<AjvJsonSchemaValidator['getValidator']>
  if (prefersDraft7Fallback) {
    try {
      compiled = getSharedDraft7FallbackValidator().getValidator(sanitized)
    } catch {
      compiled = getSharedStandardMcpValidator().getValidator(sanitized)
    }
  } else {
    try {
      compiled = getSharedStandardMcpValidator().getValidator(sanitized)
    } catch (primaryError) {
      if (!isStandardDialect) {
        compiled = getSharedDraft7FallbackValidator().getValidator(sanitized)
      } else {
        throw primaryError
      }
    }
  }
  if (compiledMcpValidators.size >= MAX_COMPILED_MCP_VALIDATOR_CACHE_ENTRIES) {
    const oldest = compiledMcpValidators.keys().next().value
    if (oldest !== undefined) compiledMcpValidators.delete(oldest)
  }
  compiledMcpValidators.set(cacheKey, compiled)
  return compiled
}
