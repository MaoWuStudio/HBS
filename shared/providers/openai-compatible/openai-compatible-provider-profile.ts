// SPDX-License-Identifier: MPL-2.0
import { DEEPSEEK_OPENAI_COMPATIBLE_PROVIDER_PROFILE } from './openai-compatible-deepseek'

/** Only the reasoning request fields consumed by compatible-provider policy. */
export interface OpenAICompatibleReasoningConfig {
  readonly enabled: boolean
  readonly tier: string
  readonly requestShape: string
  readonly deepseekReasoningEffort?: 'low' | 'high' | 'max'
}

export type OpenAICompatibleThinkingRequestType = 'enabled' | 'disabled' | 'not_sent'
export type OpenAICompatibleReasoningEffort = 'low' | 'high' | 'max'

export interface OpenAICompatibleThinkingRequestOptions {
  thinking?: { type: Exclude<OpenAICompatibleThinkingRequestType, 'not_sent'> }
  reasoning_effort?: OpenAICompatibleReasoningEffort
}

export type OpenAICompatibleCapabilitySupport = 'supported' | 'unsupported' | 'unknown'

export interface OpenAICompatibleProviderModelMetadata {
  protocol: 'openai-compatible'
  providerId: string
  profileId: string
  profileVersion: number
  /** The exact caller-supplied model. Profiles never replace model aliases. */
  model: string
  knownModel: boolean
  documentedConcurrencyLimit?: number
  capabilities: {
    thinking: OpenAICompatibleCapabilitySupport
    toolCalls: OpenAICompatibleCapabilitySupport
    thinkingToolCalls: OpenAICompatibleCapabilitySupport
    jsonOutput: OpenAICompatibleCapabilitySupport
    strictToolSchema: OpenAICompatibleCapabilitySupport
  }
}

export interface OpenAICompatibleEndpointPolicy {
  defaultBaseUrl: string
  strictModeBaseUrl: string
  strictModeRequiresDedicatedEndpoint: boolean
  customBaseUrlPolicy: 'preserve'
}

export interface OpenAICompatibleAuthenticationPolicy {
  type: 'bearer'
  credentialField: 'apiKey'
  header: 'Authorization'
}

export interface OpenAICompatibleProviderDefaults {
  thinking: 'enabled'
  reasoningEffort: 'high'
}

export interface OpenAICompatibleProviderToolResultBudget {
  readonly maxResultBytes: number
  readonly maxResultsPerTurnBytes: number
}

export interface OpenAICompatibleConfirmedServerLimits {
  thinkingIgnoredParameters: readonly string[]
  strictToolSchema: {
    supportedTypes: readonly string[]
    supportsEnum: boolean
    supportsAnyOf: boolean
    requiresAllObjectProperties: boolean
    requiresAdditionalPropertiesFalse: boolean
  }
  /** Declarative provider facts consumed by the shared Protocol Core error layer. */
  httpErrors: readonly {
    status: 400 | 401 | 402 | 422 | 429 | 500 | 503
    meaning:
      | 'invalid_format'
      | 'authentication_failed'
      | 'insufficient_balance'
      | 'invalid_parameters'
      | 'rate_limit'
      | 'server_error'
      | 'server_overloaded'
    retryable: boolean
  }[]
}

export interface OpenAICompatibleRequestParameterNormalization {
  parameters: Readonly<Record<string, unknown>>
  removedParameters: readonly {
    name: string
    reason:
      | 'ignored_in_thinking_mode'
      | 'unsupported_in_thinking_tool_mode'
      | 'incompatible_thinking_tool_history'
  }[]
}

export type OpenAICompatibleToolSchemaIssueCode =
  | 'schema_not_object'
  | 'unsupported_type'
  | 'strict_object_requires_all_properties'
  | 'strict_object_requires_additional_properties_false'

export interface OpenAICompatibleToolSchemaIssue {
  code: OpenAICompatibleToolSchemaIssueCode
  path: string
  detail?: string
}

export interface OpenAICompatibleToolSchemaNormalization {
  schema?: Readonly<Record<string, unknown>>
  compatible: boolean
  issues: readonly OpenAICompatibleToolSchemaIssue[]
}

/** Provider protocol policy. It never parses messages or executes tools. */
export interface OpenAICompatibleProviderProfile {
  readonly protocol: 'openai-compatible'
  readonly providerId: string
  readonly profileId: string
  readonly profileVersion: number
  readonly endpointPolicy: Readonly<OpenAICompatibleEndpointPolicy>
  readonly authentication: Readonly<OpenAICompatibleAuthenticationPolicy>
  readonly providerDefaults: Readonly<OpenAICompatibleProviderDefaults>
  readonly toolResultBudget: Readonly<OpenAICompatibleProviderToolResultBudget>
  readonly confirmedServerLimits: Readonly<OpenAICompatibleConfirmedServerLimits>
  matchesProvider(providerId: string | null | undefined): boolean
  modelMetadata(model: string): Readonly<OpenAICompatibleProviderModelMetadata>
  buildThinkingRequestOptions(
    reasoningConfig: OpenAICompatibleReasoningConfig | undefined,
  ): OpenAICompatibleThinkingRequestOptions
  normalizeRequestParameters(
    parameters: Readonly<Record<string, unknown>>,
  ): OpenAICompatibleRequestParameterNormalization
  normalizeToolSchema(schema: unknown, strict?: boolean): OpenAICompatibleToolSchemaNormalization
}

export type OpenAICompatibleProviderProfileInput = Readonly<{ provider?: string }> | string | null | undefined

/** Explicit registry for the small Provider-specific policy layer. */
export const OPENAI_COMPATIBLE_PROVIDER_PROFILES = Object.freeze([
  DEEPSEEK_OPENAI_COMPATIBLE_PROVIDER_PROFILE,
] satisfies readonly OpenAICompatibleProviderProfile[])

function explicitProviderId(input: OpenAICompatibleProviderProfileInput) {
  const provider = typeof input === 'string' ? input : input?.provider
  return typeof provider === 'string' ? provider.trim().toLowerCase() : ''
}

export function resolveOpenAICompatibleProviderProfile(
  input: OpenAICompatibleProviderProfileInput,
): OpenAICompatibleProviderProfile | undefined {
  const providerId = explicitProviderId(input)
  if (!providerId) return undefined
  return OPENAI_COMPATIBLE_PROVIDER_PROFILES.find((profile) => profile.matchesProvider(providerId))
}
