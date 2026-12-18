// SPDX-License-Identifier: MPL-2.0
import { DEEPSEEK_DEFAULT_BASE_URL } from '../providerDefaults'
import type {
  OpenAICompatibleProviderProfile,
  OpenAICompatibleReasoningConfig,
  OpenAICompatibleRequestParameterNormalization,
  OpenAICompatibleThinkingRequestOptions,
  OpenAICompatibleToolSchemaIssue,
  OpenAICompatibleToolSchemaNormalization,
} from './openai-compatible-provider-profile'

const DEEPSEEK_PROVIDER_ID = 'deepseek' as const
export const DEEPSEEK_OPENAI_COMPATIBLE_PROFILE_ID = 'deepseek-openai-compatible' as const
export const DEEPSEEK_OPENAI_COMPATIBLE_PROFILE_VERSION = 1 as const
const DEEPSEEK_STRICT_MODE_BASE_URL = `${DEEPSEEK_DEFAULT_BASE_URL}/beta` as const

const DEEPSEEK_V4_MODELS = new Set([
  'deepseek-flash',
  'deepseek-v4-pro',
  'deepseek-v4-flash',
  'deepseek-v4.1-flash',
  'deepseek-v4-flash-vision-exp',
])
const DEEPSEEK_THINKING_IGNORED_PARAMETERS = Object.freeze([
  'temperature',
  'presence_penalty',
  'frequency_penalty',
])
const DEEPSEEK_STRICT_SCHEMA_TYPES = Object.freeze([
  'object',
  'string',
  'number',
  'integer',
  'boolean',
  'array',
])
const DEEPSEEK_HTTP_ERROR_FACTS = Object.freeze([
  { status: 400, meaning: 'invalid_format', retryable: false },
  { status: 401, meaning: 'authentication_failed', retryable: false },
  { status: 402, meaning: 'insufficient_balance', retryable: false },
  { status: 422, meaning: 'invalid_parameters', retryable: false },
  { status: 429, meaning: 'rate_limit', retryable: true },
  { status: 500, meaning: 'server_error', retryable: true },
  { status: 503, meaning: 'server_overloaded', retryable: true },
] as const)

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readProperty(value: unknown, key: string): unknown {
  if ((typeof value !== 'object' || value === null) && typeof value !== 'function') return undefined
  try {
    return Reflect.get(value, key)
  } catch {
    return undefined
  }
}

function explicitProviderId(input: string | null | undefined) {
  return typeof input === 'string' ? input.trim().toLowerCase() : ''
}

function buildThinkingOptions(
  reasoningConfig: OpenAICompatibleReasoningConfig | undefined,
): OpenAICompatibleThinkingRequestOptions {
  if (reasoningConfig?.enabled === false) return { thinking: { type: 'disabled' } }
  if (reasoningConfig?.enabled !== true || reasoningConfig.requestShape !== 'deepseek-reasoning-content') return {}
  return {
    thinking: { type: 'enabled' },
    reasoning_effort: reasoningConfig.deepseekReasoningEffort
      ?? (reasoningConfig.tier === 'max' ? 'max' : reasoningConfig.tier === 'low' ? 'low' : 'high'),
  }
}

function readThinkingType(options: unknown) {
  const type = readProperty(readProperty(options, 'thinking'), 'type')
  return type === 'enabled' || type === 'disabled' ? type : 'not_sent'
}

function hasToolCalls(message: Record<string, unknown>) {
  return Array.isArray(message.tool_calls) && message.tool_calls.length > 0
}

function normalizeAssistantToolMessages(messages: unknown) {
  if (!Array.isArray(messages)) return messages
  return messages.map((message) => {
    if (!isRecord(message) || message.role !== 'assistant' || !hasToolCalls(message)) {
      return message
    }
    return typeof message.content === 'string'
      ? message
      : { ...message, content: '' }
  })
}

function normalizeRequestParameters(
  parameters: Readonly<Record<string, unknown>>,
): OpenAICompatibleRequestParameterNormalization {
  const normalized = { ...parameters }
  const removedParameters: Array<{
    name: string
    reason:
      | 'ignored_in_thinking_mode'
      | 'unsupported_in_thinking_tool_mode'
      | 'incompatible_thinking_tool_history'
  }> = []
  normalized.messages = normalizeAssistantToolMessages(normalized.messages)

  // Preserve authentic continuation fields and the caller's reasoning choice.
  // Legacy gaps cannot be repaired locally; the Provider may reject them with
  // its original error, but must not silently change the selected mode.

  // DeepSeek defaults thinking to enabled. Only an explicit disable keeps the
  // sampling parameters that the service otherwise documents as ignored.
  if (readThinkingType(normalized) !== 'disabled') {
    for (const name of DEEPSEEK_THINKING_IGNORED_PARAMETERS) {
      if (!(name in normalized)) continue
      delete normalized[name]
      removedParameters.push({ name, reason: 'ignored_in_thinking_mode' })
    }
  }
  // Current Chat Completions accepts auto/none in thinking mode. Preserve
  // explicit forced choices too: an upstream 400 must not become silent auto.
  return { parameters: normalized, removedParameters }
}

function collectStrictSchemaIssues(
  schema: Record<string, unknown>,
  path: string,
  issues: OpenAICompatibleToolSchemaIssue[],
) {
  if (typeof schema.type === 'string' && !DEEPSEEK_STRICT_SCHEMA_TYPES.includes(schema.type)) {
    issues.push({ code: 'unsupported_type', path: `${path}.type`, detail: schema.type })
  }
  const properties = isRecord(schema.properties) ? schema.properties : undefined
  if (schema.type === 'object' || properties) {
    if (schema.additionalProperties !== false) {
      issues.push({ code: 'strict_object_requires_additional_properties_false', path: `${path}.additionalProperties` })
    }
    if (properties) {
      const required = new Set(Array.isArray(schema.required) ? schema.required : [])
      const missing = Object.keys(properties).filter((name) => !required.has(name))
      if (missing.length > 0) {
        issues.push({ code: 'strict_object_requires_all_properties', path: `${path}.required`, detail: missing.join(',') })
      }
      for (const [name, nested] of Object.entries(properties)) {
        if (isRecord(nested)) collectStrictSchemaIssues(nested, `${path}.properties[${JSON.stringify(name)}]`, issues)
      }
    }
  }
  if (isRecord(schema.items)) collectStrictSchemaIssues(schema.items, `${path}.items`, issues)
  if (Array.isArray(schema.anyOf)) {
    schema.anyOf.forEach((nested, index) => {
      if (isRecord(nested)) collectStrictSchemaIssues(nested, `${path}.anyOf[${index}]`, issues)
    })
  }
}

function normalizeToolSchema(schema: unknown, strict = false): OpenAICompatibleToolSchemaNormalization {
  if (!isRecord(schema)) {
    return { compatible: false, issues: [{ code: 'schema_not_object', path: '$' }] }
  }
  const issues: OpenAICompatibleToolSchemaIssue[] = []
  if (strict) collectStrictSchemaIssues(schema, '$', issues)
  return { schema, compatible: issues.length === 0, issues }
}

export const DEEPSEEK_OPENAI_COMPATIBLE_PROVIDER_PROFILE: OpenAICompatibleProviderProfile = Object.freeze({
  protocol: 'openai-compatible',
  providerId: DEEPSEEK_PROVIDER_ID,
  profileId: DEEPSEEK_OPENAI_COMPATIBLE_PROFILE_ID,
  profileVersion: DEEPSEEK_OPENAI_COMPATIBLE_PROFILE_VERSION,
  endpointPolicy: Object.freeze({
    defaultBaseUrl: DEEPSEEK_DEFAULT_BASE_URL,
    strictModeBaseUrl: DEEPSEEK_STRICT_MODE_BASE_URL,
    strictModeRequiresDedicatedEndpoint: true,
    customBaseUrlPolicy: 'preserve',
  }),
  authentication: Object.freeze({
    type: 'bearer',
    credentialField: 'apiKey',
    header: 'Authorization',
  }),
  providerDefaults: Object.freeze({
    thinking: 'enabled',
    reasoningEffort: 'high',
  }),
  toolResultBudget: Object.freeze({
    maxResultBytes: 1024 * 1024,
    maxResultsPerTurnBytes: 4 * 1024 * 1024,
  }),
  confirmedServerLimits: Object.freeze({
    thinkingIgnoredParameters: DEEPSEEK_THINKING_IGNORED_PARAMETERS,
    strictToolSchema: Object.freeze({
      supportedTypes: DEEPSEEK_STRICT_SCHEMA_TYPES,
      supportsEnum: true,
      supportsAnyOf: true,
      requiresAllObjectProperties: true,
      requiresAdditionalPropertiesFalse: true,
    }),
    httpErrors: DEEPSEEK_HTTP_ERROR_FACTS,
  }),
  matchesProvider: (providerId: string | null | undefined) => explicitProviderId(providerId) === DEEPSEEK_PROVIDER_ID,
  modelMetadata: (model: string) => Object.freeze({
    protocol: 'openai-compatible',
    providerId: DEEPSEEK_PROVIDER_ID,
    profileId: DEEPSEEK_OPENAI_COMPATIBLE_PROFILE_ID,
    profileVersion: DEEPSEEK_OPENAI_COMPATIBLE_PROFILE_VERSION,
    model,
    knownModel: DEEPSEEK_V4_MODELS.has(model.trim().toLowerCase()),
    ...(DEEPSEEK_V4_MODELS.has(model.trim().toLowerCase())
      ? {
          documentedConcurrencyLimit: model.trim().toLowerCase() === 'deepseek-v4-pro' ? 500 : 2_500,
        }
      : {}),
    capabilities: Object.freeze({
      thinking: DEEPSEEK_V4_MODELS.has(model.trim().toLowerCase()) ? 'supported' : 'unknown',
      toolCalls: DEEPSEEK_V4_MODELS.has(model.trim().toLowerCase()) ? 'supported' : 'unknown',
      thinkingToolCalls: DEEPSEEK_V4_MODELS.has(model.trim().toLowerCase()) ? 'supported' : 'unknown',
      jsonOutput: DEEPSEEK_V4_MODELS.has(model.trim().toLowerCase()) ? 'supported' : 'unknown',
      strictToolSchema: DEEPSEEK_V4_MODELS.has(model.trim().toLowerCase()) ? 'supported' : 'unknown',
    }),
  }),
  buildThinkingRequestOptions: buildThinkingOptions,
  normalizeRequestParameters,
  normalizeToolSchema,
})
