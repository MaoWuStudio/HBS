// SPDX-License-Identifier: MPL-2.0
import {
  cloneFrozenJsonValue,
  isJsonObject,
  validateObjectJsonSchema,
  type JsonObject,
  type JsonSchema,
  type JsonValue,
  type ObjectJsonSchema,
} from '@hongbaoshu/harness-core'

function integrationError(path: string, message: string): never {
  throw new TypeError(`Invalid OpenAI final-output projection at ${path}: ${message}`)
}

function lowerOpenAIFinalOutputSchemaAt(
  schema: JsonSchema,
  ancestors: WeakSet<object> = new WeakSet<object>(),
): JsonObject {
  if (ancestors.has(schema)) {
    integrationError('finalOutput.jsonSchema', 'schema must not contain cycles.')
  }
  ancestors.add(schema)
  try {
    if (Object.prototype.hasOwnProperty.call(schema, 'const')
      || schema.oneOf !== undefined) {
      integrationError(
        'finalOutput.jsonSchema',
        'const and oneOf are not supported by this final-output projection.',
      )
    }
    const description: JsonObject = {
      ...(schema.description === undefined ? {} : { description: schema.description }),
      ...(schema.anyOf === undefined
        ? {}
        : { anyOf: schema.anyOf.map((branch) => lowerOpenAIFinalOutputSchemaAt(branch, ancestors)) }),
    }
    switch (schema.type) {
      case 'string':
        return {
          type: 'string',
          ...description,
          ...(schema.enum === undefined ? {} : { enum: [...schema.enum] }),
        }
      case 'number':
      case 'integer':
        return {
          type: schema.type,
          ...description,
          ...(schema.enum === undefined ? {} : { enum: [...schema.enum] }),
        }
      case 'boolean':
        return {
          type: 'boolean',
          ...description,
          ...(schema.enum === undefined ? {} : { enum: [...schema.enum] }),
        }
      case 'null':
        return { type: 'null', ...description }
      case 'array':
        return {
          type: 'array',
          ...description,
          items: lowerOpenAIFinalOutputSchemaAt(schema.items, ancestors),
        }
      case 'object': {
        const originallyRequired = new Set(schema.required ?? [])
        const properties = Object.fromEntries(Object.entries(schema.properties).map(
          ([name, propertySchema]) => {
            const lowered = lowerOpenAIFinalOutputSchemaAt(propertySchema, ancestors)
            return [
              name,
              originallyRequired.has(name) || propertySchema.type === 'null'
                ? lowered
                : { anyOf: [lowered, { type: 'null' }] },
            ]
          },
        ))
        return {
          type: 'object',
          ...description,
          properties,
          // OpenAI strict schemas require every declared property at every level.
          // Optional Core properties are represented as nullable on the wire and
          // restored to absence after parsing.
          required: Object.keys(properties),
          additionalProperties: false,
        }
      }
      case undefined:
        if (schema.anyOf !== undefined && schema.required === undefined) return description
        integrationError(
          'finalOutput.jsonSchema',
          'type-independent required constraints are supported for tool arguments but not final-output projection.',
        )
    }
  } finally {
    ancestors.delete(schema)
  }
}

export function lowerOpenAIFinalOutputJsonSchema(
  schema: Readonly<ObjectJsonSchema>,
): JsonObject {
  if (schema.anyOf !== undefined) {
    integrationError('finalOutput.jsonSchema', 'OpenAI structured outputs require an object root without anyOf.')
  }
  return cloneFrozenJsonValue(lowerOpenAIFinalOutputSchemaAt(schema))
}

function normalizeOpenAIFinalOutputValueAt(
  value: JsonValue,
  schema: JsonSchema,
): JsonValue {
  if (schema.anyOf !== undefined && matchesFinalOutputSchema(value, schema)) return value
  let normalized = value
  if (schema.type === 'array' && Array.isArray(value)) {
    normalized = value.map((entry) => normalizeOpenAIFinalOutputValueAt(entry, schema.items))
  }
  if (schema.type === 'object' && isJsonObject(value)) {
    const originallyRequired = new Set(schema.required ?? [])
    normalized = Object.fromEntries(Object.entries(value).flatMap(([name, propertyValue]) => {
      const propertySchema = schema.properties[name]
      if (propertySchema === undefined) return [[name, propertyValue]]
      if (propertyValue === null && !originallyRequired.has(name)
          && !matchesFinalOutputSchema(null, propertySchema)) return []
      return [[name, normalizeOpenAIFinalOutputValueAt(propertyValue, propertySchema)]]
    }))
  }
  for (const branch of schema.anyOf ?? []) {
    const candidate = normalizeOpenAIFinalOutputValueAt(normalized, branch)
    if (matchesFinalOutputSchema(candidate, schema)) return candidate
  }
  return normalized
}

function matchesFinalOutputSchema(value: JsonValue, schema: JsonSchema): boolean {
  return validateObjectJsonSchema({
    type: 'object', properties: { value: schema }, required: ['value'], additionalProperties: false,
  }, { value }, { maxIssues: 1 }).valid
}

/** Restore strict-wire nullable placeholders before Core validates its original schema. */
export function normalizeOpenAIFinalOutputValue(value: JsonObject, schema: Readonly<ObjectJsonSchema>): JsonObject {
  return cloneFrozenJsonValue(normalizeOpenAIFinalOutputValueAt(value, schema)) as JsonObject
}
