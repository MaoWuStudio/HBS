// SPDX-License-Identifier: MPL-2.0
import {
  defineProviderTool,
  validateProviderToolWireName,
  type ProviderToolDefinition,
} from '../../../shared/providers/providerToolProtocol'

export interface AnthropicMessageTool {
  readonly name: string
  readonly description?: string
  readonly input_schema: Readonly<Record<string, unknown>> & { readonly type: 'object' }
}

export class AnthropicMessagesToolProjectionError extends Error {
  constructor(
    readonly toolName: string,
    readonly issues: readonly { code: string; path: string; detail?: string }[],
  ) {
    super(`Anthropic Messages tool definition is not supported for "${toolName}".`)
    this.name = 'AnthropicMessagesToolProjectionError'
  }
}

function readableToolName(value: unknown): string {
  return typeof value === 'string' && value ? value : '<invalid>'
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function canSafelyWrapMissingObjectType(schema: Readonly<Record<string, unknown>>): boolean {
  if (schema.type !== undefined) {
    return schema.type === 'object'
  }
  const hasObjectShapeKeyword = (
    isPlainRecord(schema.properties)
    || Array.isArray(schema.required)
    || schema.additionalProperties !== undefined
    || isPlainRecord(schema.patternProperties)
    || isPlainRecord(schema.dependentRequired)
    || isPlainRecord(schema.dependentSchemas)
    || typeof schema.minProperties === 'number'
    || typeof schema.maxProperties === 'number'
  )
  const combinatorBranchesAreObjectCompatible = (branches: unknown): boolean => {
    if (!Array.isArray(branches) || branches.length === 0) return false
    return branches.every(branch => isPlainRecord(branch) && canSafelyWrapMissingObjectType(branch))
  }
  for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
    if (schema[key] !== undefined && !combinatorBranchesAreObjectCompatible(schema[key])) {
      return false
    }
  }
  return hasObjectShapeKeyword
    || schema.anyOf !== undefined
    || schema.oneOf !== undefined
    || schema.allOf !== undefined
}

function canonicalizeAnthropicMessagesToolDefinition(
  definition: Readonly<ProviderToolDefinition>,
): Readonly<ProviderToolDefinition> {
  const nameIssue = validateProviderToolWireName(definition?.name)
  if (nameIssue) {
    throw new AnthropicMessagesToolProjectionError(readableToolName(definition?.name), [nameIssue])
  }
  const rawSchema = isPlainRecord(definition?.inputSchema) ? definition.inputSchema : undefined
  const normalizedDefinition: ProviderToolDefinition = rawSchema
    && rawSchema.type === undefined
    && canSafelyWrapMissingObjectType(rawSchema)
    ? {
        ...definition,
        inputSchema: {
          type: 'object',
          ...rawSchema,
        },
      }
    : definition
  try {
    return defineProviderTool(normalizedDefinition)
  } catch (error) {
    throw new AnthropicMessagesToolProjectionError(readableToolName(definition?.name), [{
      code: 'invalid_definition',
      path: '$',
      ...(error instanceof Error ? { detail: error.message } : {}),
    }])
  }
}

function projectAnthropicMessagesTool(
  definition: Readonly<ProviderToolDefinition>,
): AnthropicMessageTool {
  const canonical = canonicalizeAnthropicMessagesToolDefinition(definition)
  if (canonical.inputSchema.type !== 'object') {
    throw new AnthropicMessagesToolProjectionError(canonical.name, [{
      code: 'root_type_not_object',
      path: '$.inputSchema.type',
    }])
  }
  return {
    name: canonical.name,
    ...(canonical.description !== undefined
      ? { description: canonical.description }
      : {}),
    input_schema: canonical.inputSchema as AnthropicMessageTool['input_schema'],
  }
}

export function projectAnthropicMessagesTools(
  definitions: readonly Readonly<ProviderToolDefinition>[],
): AnthropicMessageTool[] {
  const names = new Set<string>()
  return definitions.map((definition, index) => {
    const projected = projectAnthropicMessagesTool(definition)
    if (names.has(projected.name)) {
      throw new AnthropicMessagesToolProjectionError(projected.name, [{
        code: 'duplicate_wire_name',
        path: `$[${index}].name`,
        detail: 'Provider tool names must be unique within one request.',
      }])
    }
    names.add(projected.name)
    return projected
  })
}
