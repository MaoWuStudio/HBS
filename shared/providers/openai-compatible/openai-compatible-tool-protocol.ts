// SPDX-License-Identifier: MPL-2.0
import {
  defineProviderTool,
  validateProviderToolWireName,
  type ProviderToolDefinition,
  type ProviderToolWireNameIssue,
} from '../providerToolProtocol'
import type { ProviderAdapterToolSchemaPolicy } from '../providerAdapterContracts'

const schemaMaps = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas', 'dependencies'])
const schemaLists = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems'])
const schemaChildren = new Set(['items', 'additionalItems', 'contains', 'unevaluatedItems', 'not', 'if', 'then', 'else',
  'propertyNames', 'additionalProperties', 'unevaluatedProperties', 'contentSchema'])
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

/** Visit schema positions only; property names, examples, defaults and enums are application data. */
export function applyOpenAICompatibleToolSchemaPolicy(tools: readonly unknown[], policy: ProviderAdapterToolSchemaPolicy): unknown[] {
  function project(schema: unknown): unknown {
    if (!isRecord(schema)) return schema
    return Object.fromEntries(Object.entries(schema).flatMap(([key, value]) => {
      if (key === '$schema' && policy.stripDollarSchema || key === 'additionalProperties' && policy.stripAdditionalProperties) return []
      if (schemaMaps.has(key) && isRecord(value)) return [[key, Object.fromEntries(Object.entries(value).map(([name, child]) => [name, project(child)]))]]
      if ((schemaLists.has(key) || key === 'items') && Array.isArray(value)) return [[key, value.map(project)]]
      return [[key, schemaChildren.has(key) ? project(value) : value]]
    }))
  }
  return tools.map(tool => {
    if (!isRecord(tool)) return tool
    if (tool.type === 'function' && isRecord(tool.function)) {
      const fn = { ...tool.function }
      if (policy.stripStrict) delete fn.strict
      if ((policy.stripDollarSchema || policy.stripAdditionalProperties) && isRecord(fn.parameters)) fn.parameters = project(fn.parameters)
      return { ...tool, function: fn }
    }
    if (isRecord(tool.input_schema)) {
      const next = { ...tool }
      if (policy.stripStrict) delete next.strict
      if (policy.stripDollarSchema || policy.stripAdditionalProperties) next.input_schema = project(next.input_schema)
      return next
    }
    return tool
  })
}

function isObjectSchema(value: unknown): value is Readonly<Record<string, unknown>> {
  return Boolean(value)
    && typeof value === 'object'
    && !Array.isArray(value)
    && (value as Record<string, unknown>).type === 'object'
}

export interface OpenAICompatibleFunctionTool {
  readonly type: 'function'
  readonly function: {
    readonly name: string
    readonly description?: string
    readonly parameters: Readonly<Record<string, unknown>>
  }
}

export interface OpenAICompatibleImageUrl {
  readonly url: string
  readonly detail?: 'auto' | 'low' | 'high' | 'original'
}

export interface OpenAICompatibleToolImageTranscriptMessage
  extends Readonly<Record<string, unknown>> {
  readonly role: 'user'
  readonly content: readonly (
    | { readonly type: 'text'; readonly text: string }
    | {
        readonly type: 'image_url'
        readonly image_url: OpenAICompatibleImageUrl
      }
  )[]
}

export function projectOpenAICompatibleToolResultImageContent(
  callId: string,
  imageUrls: readonly (string | OpenAICompatibleImageUrl)[],
): OpenAICompatibleToolImageTranscriptMessage['content'] {
  if (imageUrls.length === 0) return Object.freeze([])
  const safeCallId = callId.replace(/[^a-z0-9._-]/gi, '_').slice(0, 128)
  return Object.freeze([Object.freeze({
    type: 'text' as const,
    text: `Host tool-result images for call "${safeCallId}" follow.`,
  }), ...imageUrls.map((url) => Object.freeze({
    type: 'image_url' as const,
    image_url: typeof url === 'string' ? Object.freeze({ url }) : Object.freeze({ ...url }),
  }))])
}

export class OpenAICompatibleToolProjectionError extends Error {
  constructor(
    readonly toolName: string,
    readonly issues: readonly { code: string; path: string; detail?: string }[],
  ) {
    super(`OpenAI-compatible tool schema is not supported for "${toolName}".`)
    this.name = 'OpenAICompatibleToolProjectionError'
  }
}

function readableToolName(value: unknown): string {
  return typeof value === 'string' && value ? value : '<invalid>'
}

function projectionIssueFromError(error: unknown) {
  return {
    code: 'invalid_definition',
    path: '$',
    ...(error instanceof Error ? { detail: error.message } : {}),
  }
}

function throwWireNameProjectionError(
  value: unknown,
  issue: ProviderToolWireNameIssue,
): never {
  throw new OpenAICompatibleToolProjectionError(readableToolName(value), [{
    ...issue,
    path: issue.path,
  }])
}

function canonicalizeOpenAICompatibleToolDefinition(
  definition: Readonly<ProviderToolDefinition>,
): Readonly<ProviderToolDefinition> {
  const nameIssue = validateProviderToolWireName(definition?.name)
  if (nameIssue) throwWireNameProjectionError(definition?.name, nameIssue)
  try {
    return defineProviderTool(definition)
  } catch (error) {
    throw new OpenAICompatibleToolProjectionError(
      readableToolName(definition?.name),
      [projectionIssueFromError(error)],
    )
  }
}

interface ToolSchemaPolicy {
  normalizeToolSchema(schema: Readonly<Record<string, unknown>>, strict: boolean): {
    compatible: boolean
    schema?: Readonly<Record<string, unknown>>
    issues: readonly { code: string; path: string; detail?: string }[]
  }
}

export function projectOpenAICompatibleTool(
  definition: Readonly<ProviderToolDefinition>,
  policy?: ToolSchemaPolicy,
): OpenAICompatibleFunctionTool {
  const canonical = canonicalizeOpenAICompatibleToolDefinition(definition)
  if (!isObjectSchema(canonical.inputSchema)) {
    throw new OpenAICompatibleToolProjectionError(canonical.name, [{
      code: 'root_type_not_object',
      path: '$.type',
    }])
  }
  const normalization = policy?.normalizeToolSchema(canonical.inputSchema, false)
  if (normalization && (!normalization.compatible || !normalization.schema)) {
    throw new OpenAICompatibleToolProjectionError(canonical.name, normalization.issues)
  }
  if (normalization?.schema && !isObjectSchema(normalization.schema)) {
    throw new OpenAICompatibleToolProjectionError(canonical.name, [{
      code: 'normalized_root_type_not_object',
      path: '$.type',
    }])
  }
  return {
    type: 'function',
    function: {
      name: canonical.name,
      ...(canonical.description !== undefined
        ? { description: canonical.description }
        : {}),
      parameters: normalization?.schema ?? canonical.inputSchema,
    },
  }
}

export function projectOpenAICompatibleTools(
  definitions: readonly Readonly<ProviderToolDefinition>[],
  policy?: ToolSchemaPolicy,
): OpenAICompatibleFunctionTool[] {
  const names = new Set<string>()
  return definitions.map((definition, index) => {
    const projected = projectOpenAICompatibleTool(definition, policy)
    if (names.has(projected.function.name)) {
      throw new OpenAICompatibleToolProjectionError(projected.function.name, [{
        code: 'duplicate_wire_name',
        path: `$[${index}].name`,
        detail: 'Provider tool names must be unique within one request.',
      }])
    }
    names.add(projected.function.name)
    return projected
  })
}
