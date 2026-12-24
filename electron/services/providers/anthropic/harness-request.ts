// SPDX-License-Identifier: MPL-2.0
import { resolveMainClaudeCapabilities } from '../capabilities/main-context-capability-registry'
import { CLAUDE_56_MODELS, resolveAnthropicThinkingOffMode } from '@shared/providers/capabilities/anthropic'
import { KIMI_K3_MODELS } from '@shared/providers/capabilities/moonshotai'
import { isMiniMaxHostedFlash, miniMaxHostedFlashSampling } from '@shared/providers/capabilities/minimax'
import { officialDualProtocolEndpoints } from '@shared/providers/openaiProtocol'
import { getClaudeEffortForTier, resolveEffectiveReasoningTier, resolveReasoningCapability } from '@shared/runtime/reasoningRuntime'
import { projectAnthropicSpeed } from '@shared/providers/anthropicServiceTier'
import { resolveModelServiceTierRoute } from '@shared/providers/modelServiceTier'
import { partitionHarnessExternalContext } from '../protocol/external-context-placement'
import { projectAnthropicHostedSearch } from './anthropic-hosted-search'
import type Anthropic from '@anthropic-ai/sdk'
import {
  assertObjectJsonSchema,
  cloneFrozenJsonValue,
  isJsonObject,
  type HarnessModelRequest,
  type JsonSchema,
  type JsonObject,
  type ObjectJsonSchema,
} from '@hongbaoshu/harness-core'
import { ANTHROPIC_MESSAGES_DEFAULT_BASE_URL } from '@shared/providers/providerDefaults'
import { stripGoogleVertexAnthropicModelPrefix } from '@shared/providers/googleVertex'
import type { ProviderToolDefinition } from '@shared/providers/providerToolProtocol'
import type { ProviderConfig } from '../../ai/types'
import { resolveAnthropicMessagesMaxOutputTokens } from './anthropic-messages-tool-result-budget'
import { isOfficialAnthropicMessagesEndpoint, normalizeAnthropicSdkBaseUrl, usesAnthropicApiVersion20261021 } from './anthropic-client-options'
import { planProviderReasoningReplay } from '../protocol/provider-reasoning-replay'
import { isMiniMaxMessagesProvider, miniMaxMessagesReasoningOptions } from './minimax-messages-policy'
import { usesOfficialGoogleVertexAnthropic } from './vertex-anthropic-endpoint'
import { projectAnthropicMessagesTools } from '@hongbaoshu/ai'
import {
  type AnthropicWireRequest,
  requiredIdentifier,
  configuredAnthropicModel,
  integrationError,
  supportsAnthropicFinalOutputJsonSchema,
  anthropicContinuationScope,
  AnthropicReasoningConfigurationError,
} from './harness-contract'
import { projectSystemPrompt, projectHarnessModelRequestToAnthropicMessages } from './harness-history'

export const EFFORT_UPDATE_BETA = 'mid-conversation-output-config-2026-07-01'

export const THINKING_BINDING_BETA = 'thinking-binding-controls-2026-08-01'

// Confirmed Claude API aliases; other models/endpoints keep top-level effort.
// https://platform.claude.com/docs/en/build-with-claude/effort#per-message-effort-beta
const MODELS_WITH_EFFORT_UPDATES = new Set([
  ...CLAUDE_56_MODELS,
  'claude-fable-5-1',
  'claude-fable-5-2',
  'claude-mythos-5-1',
  'claude-mythos-5-2',
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-sonnet-5-5',
  'claude-haiku-5-5',
])

// Prefix checks and per-message effort have different model lists (e.g. Opus 5).
// https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks
const MODELS_WITH_THINKING_BLOCK_BINDING = new Set([
  ...CLAUDE_56_MODELS,
  'claude-fable-5-1',
  'claude-fable-5-2',
  'claude-mythos-5-1',
  'claude-mythos-5-2',
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'claude-haiku-5-5',
])

function canonicalAnthropicModelAlias(model: string): string {
  return stripGoogleVertexAnthropicModelPrefix(model)
    .toLowerCase()
    .replace(/@(?:\d{8}|default)$/u, '')
    .replace(/-\d{8}$/u, '')
}

function supportsReasoningUpdates(config: Readonly<ProviderConfig>, model: string): boolean {
  return config.provider.trim().toLowerCase() === 'anthropic'
    && isOfficialAnthropicMessagesEndpoint(config.baseUrl)
    && MODELS_WITH_EFFORT_UPDATES.has(canonicalAnthropicModelAlias(model))
}

const ANTHROPIC_FINAL_OUTPUT_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u

// These exact current-generation aliases reject a non-default temperature.
// Omit the field entirely instead of converting the Host preference into a
// Provider-side 400. Older confirmed models continue to receive it.
const ANTHROPIC_MODELS_REQUIRING_DEFAULT_TEMPERATURE = new Set([
  'claude-fable-5',
  'claude-fable-5-1',
  'claude-fable-5-2',
  'claude-mythos-5',
  'claude-mythos-5-1',
  'claude-mythos-5-2',
  'claude-mythos-preview',
  ...CLAUDE_56_MODELS,
  'claude-opus-4-7',
  'claude-opus-4-8',
  'claude-opus-5',
  'claude-opus-5-5',
  'claude-sonnet-5',
  'claude-sonnet-5-5',
  'claude-haiku-5-5',
])

function anthropicSchemaDescription(
  description: string | undefined,
  constraints: Readonly<Record<string, unknown>> = {},
): string | undefined {
  const entries = Object.entries(constraints).filter(([, value]) => value !== undefined)
  if (entries.length === 0) return description
  const constraintHint = `{${entries
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
    .join(', ')}}`
  return description ? `${description}\n\n${constraintHint}` : constraintHint
}

function lowerAnthropicFinalOutputSchemaAt(schema: JsonSchema): JsonObject {
  if (schema.oneOf !== undefined) {
    throw new TypeError(
      'Anthropic final-output projection does not support oneOf constraints.',
    )
  }
  const constraints: JsonObject = {
    ...(Object.prototype.hasOwnProperty.call(schema, 'const') ? { const: schema.const! } : {}),
    ...(schema.anyOf === undefined ? {} : { anyOf: schema.anyOf.map(lowerAnthropicFinalOutputSchemaAt) }),
  }
  switch (schema.type) {
    case 'string': {
      const description = anthropicSchemaDescription(schema.description, {
        minLength: schema.minLength,
        maxLength: schema.maxLength,
      })
      return {
        type: 'string',
        ...constraints,
        ...(description === undefined ? {} : { description }),
        ...(schema.enum === undefined ? {} : { enum: [...schema.enum] }),
      }
    }
    case 'number':
    case 'integer': {
      const description = anthropicSchemaDescription(schema.description, {
        minimum: schema.minimum,
        maximum: schema.maximum,
      })
      return {
        type: schema.type,
        ...constraints,
        ...(description === undefined ? {} : { description }),
        ...(schema.enum === undefined ? {} : { enum: [...schema.enum] }),
      }
    }
    case 'boolean':
      return {
        type: 'boolean',
        ...constraints,
        ...(schema.description === undefined ? {} : { description: schema.description }),
        ...(schema.enum === undefined ? {} : { enum: [...schema.enum] }),
      }
    case 'null':
      return {
        type: 'null',
        ...constraints,
        ...(schema.description === undefined ? {} : { description: schema.description }),
      }
    case 'array': {
      const supportedMinItems = schema.minItems === 0 || schema.minItems === 1
        ? schema.minItems
        : undefined
      const description = anthropicSchemaDescription(schema.description, {
        ...(schema.minItems !== undefined && supportedMinItems === undefined
          ? { minItems: schema.minItems }
          : {}),
        maxItems: schema.maxItems,
      })
      return {
        type: 'array',
        ...constraints,
        ...(description === undefined ? {} : { description }),
        items: lowerAnthropicFinalOutputSchemaAt(schema.items),
        ...(supportedMinItems === undefined ? {} : { minItems: supportedMinItems }),
      }
    }
    case 'object': {
      const description = anthropicSchemaDescription(schema.description, {
        minProperties: schema.minProperties,
        maxProperties: schema.maxProperties,
      })
      const properties = Object.fromEntries(Object.entries(schema.properties).map(
        ([name, propertySchema]) => [name, lowerAnthropicFinalOutputSchemaAt(propertySchema)],
      ))
      return {
        type: 'object',
        ...constraints,
        ...(description === undefined ? {} : { description }),
        properties,
        ...(schema.required === undefined ? {} : { required: [...schema.required] }),
        // Anthropic requires this keyword on every object, while Core already
        // treats undeclared properties as invalid even when it is omitted.
        additionalProperties: false,
      }
    }
    case undefined:
      if (schema.required === undefined) {
        return { ...constraints, ...(schema.description === undefined ? {} : { description: schema.description }) }
      }
      throw new TypeError(
        'Anthropic final-output projection does not support type-independent required constraints.',
      )
  }
}

/**
 * Anthropic compiles only a restricted JSON Schema grammar. Validate the full
 * provider-neutral Core schema first, then lower only documented unsupported
 * constraints. Core retains the original contract and validates the returned
 * value against it after sampling.
 */
export function lowerAnthropicFinalOutputJsonSchema(
  schema: unknown,
): Readonly<ObjectJsonSchema> {
  // This fails closed on every unknown keyword or malformed schema rather than
  // silently weakening a contract that this Provider adapter does not know.
  if (!isJsonObject(schema)) {
    throw new TypeError('Anthropic final-output schema must be a plain JSON object.')
  }
  const detachedSchema = cloneFrozenJsonValue(schema)
  assertObjectJsonSchema(detachedSchema)
  return cloneFrozenJsonValue(
    lowerAnthropicFinalOutputSchemaAt(detachedSchema),
  ) as unknown as Readonly<ObjectJsonSchema>
}

export function createAnthropicHarnessModelRequest(
  config: Readonly<ProviderConfig>,
  request: Readonly<HarnessModelRequest>,
  onReasoningReplay?: (state: JsonObject | undefined) => void,
  adapterFingerprint?: string,
): AnthropicWireRequest {
  const configuredModel = config.model?.trim()
  const model = configuredModel
    ? configuredModel
    : request.modelId !== undefined
      ? requiredIdentifier(request.modelId, 'modelId')
      : configuredAnthropicModel(config)
  if (request.modelId !== undefined) {
    const requestModel = requiredIdentifier(request.modelId, 'modelId')
    if (requestModel !== model) {
      integrationError('modelId', 'must match the pinned configured Anthropic model.')
    }
  }
  const messagesEndpoint = officialDualProtocolEndpoints(config.provider, config.baseUrl)?.messages
  const directMessages = Boolean(messagesEndpoint) && !adapterFingerprint && !config.protocolAdapterId && !config.oauthCredentials
    && normalizeAnthropicSdkBaseUrl(config.baseUrl) === messagesEndpoint
  const deepseekMessages = directMessages && config.provider === 'deepseek'
  // DeepSeek uses effort, ignores budget_tokens and enables thinking by default.
  // https://api-docs.deepseek.com/guides/anthropic_api/
  const reasoning = deepseekMessages && request.reasoning
    ? { ...request.reasoning, enabled: request.reasoning.enabled && request.reasoning.effort !== 'none', budgetTokens: undefined }
    : request.reasoning
  const maxTokens = resolveAnthropicMessagesMaxOutputTokens(config, {
    model,
    hostMaxOutputTokens: request.maxOutputTokens,
  })
  const finalOutputJsonSchema = (() => {
    if (request.finalOutput === undefined) return undefined
    if (request.tools.length > 0 && request.finalOutput.toolMode !== 'available' || request.hostedTools?.length) {
      integrationError('tools', 'structured-final-output sampling must be tool-free.')
    }
    if (!supportsAnthropicFinalOutputJsonSchema(config)) {
      integrationError(
        'finalOutput',
        'JSON-schema final outputs are disabled for this Provider configuration.',
      )
    }
    const name = requiredIdentifier(request.finalOutput.name, 'finalOutput.name')
    if (!ANTHROPIC_FINAL_OUTPUT_NAME_PATTERN.test(name)) {
      integrationError(
        'finalOutput.name',
        'expected 1-64 ASCII letters, digits, underscores, or hyphens.',
      )
    }
    return lowerAnthropicFinalOutputJsonSchema(request.finalOutput.jsonSchema)
  })()
  const officialDirect2026 = usesAnthropicApiVersion20261021(config)
  const officialVertexAnthropic = usesOfficialGoogleVertexAnthropic({
    provider: config.provider,
    baseUrl: config.baseUrl,
    model,
  })
  const direct = officialDirect2026 && !adapterFingerprint && !config.protocolAdapterId
  const discovered = direct ? resolveMainClaudeCapabilities(model, config.baseUrl) : undefined
  const metadata = discovered?.reasoningCapability
  // Kimi reads only top-level cache_control. Check the URL after protocol and credential routing.
  const kimiMessages = directMessages && config.provider === 'moonshotai' && KIMI_K3_MODELS.includes(model)
  const officialCacheRoute = officialDirect2026 || officialVertexAnthropic
  const disableCaching = officialCacheRoute && config.anthropicPromptCacheTtl === 'off'
    && !config.oauthCredentials && !config.authToken && !config.keyless && !config.protocolAdapterId && !adapterFingerprint
  const extendedCache = kimiMessages ? config.kimiMessagesPromptCacheTtl === '1h'
    : officialCacheRoute && config.anthropicPromptCacheTtl === '1h'
  const cacheControl: Anthropic.Messages.CacheControlEphemeral | null = disableCaching ? null
    : extendedCache ? { type: 'ephemeral', ttl: '1h' }
      : { type: 'ephemeral' }
  const nativeWait = discovered?.anthropicTools?.asyncTools === true
    && request.tools.some(tool => tool.async === true && tool.name !== 'wait_for_tools')
    && request.tools.some(tool => tool.name === 'wait_for_tools')
    && !request.tools.some(tool => tool.name === 'wait')
  const tools: Anthropic.Messages.ToolUnion[] = projectAnthropicMessagesTools(request.tools.map((tool): ProviderToolDefinition => ({
    name: tool.name,
    ...(tool.description === undefined ? {} : { description: tool.description }),
    inputSchema: tool.inputSchema as unknown as Readonly<Record<string, unknown>>,
  })))
  if (nativeWait) {
    // The installed SDK predates the wait tool. Leave the Host's tool name and permissions intact.
    const index = tools.findIndex(tool => 'name' in tool && tool.name === 'wait_for_tools')
    if (index >= 0) tools[index] = { type: 'wait_20261101', name: 'wait' } as unknown as Anthropic.Messages.ToolUnion
  }
  tools.push(...projectAnthropicHostedSearch(request.hostedTools ?? [], request.tools.map((tool) => tool.name), config.provider))
  if (isMiniMaxMessagesProvider(config.provider)) {
    const miniMaxSystem = projectSystemPrompt(request, 0)
    const options = miniMaxMessagesReasoningOptions(model, request.reasoning)
    return {
      model,
      ...(maxTokens === undefined ? {} : { max_tokens: maxTokens }),
      messages: projectHarnessModelRequestToAnthropicMessages(request, {
        continuationScope: anthropicContinuationScope(config, model, adapterFingerprint),
        // MiniMax's Anthropic Messages whitelist excludes `type: 'document'` blocks.
        allowPdfDocuments: false,
      }),
      ...(miniMaxSystem ? { system: miniMaxSystem } : {}),
      ...options,
      ...(!adapterFingerprint && !config.oauthCredentials && isMiniMaxHostedFlash(config, model)
        ? miniMaxHostedFlashSampling(config, options.thinking?.type === 'disabled') : {}),
      ...(finalOutputJsonSchema ? { output_config: { ...options.output_config, format: { type: 'json_schema' as const, schema: finalOutputJsonSchema } } } : {}),
      ...(tools.length > 0 ? { tools, tool_choice: { type: 'auto' as const } } : {}),
    }
  }
  // Tools can stay identical when session system instructions change. Write
  // that shorter prefix too, instead of relying only on the system boundary.
  // Hosted search is last; keep valid TTL ordering (longer TTL must precede
  // shorter TTL) and never leak extended TTL onto non-official relays.
  const lastTool = tools.at(-1)
  if (lastTool && !kimiMessages) {
    if (!cacheControl) {
      // Hosted search can carry its own marker. Never edit a nested input_schema.
      const { cache_control: _marker, ...tool } = lastTool
      tools[tools.length - 1] = tool
    } else if (!lastTool.cache_control) {
      tools[tools.length - 1] = { ...lastTool, cache_control: cacheControl }
    } else if (!officialCacheRoute) {
      tools[tools.length - 1] = { ...lastTool, cache_control: { type: 'ephemeral' } }
    } else if (cacheControl.ttl === '1h' && lastTool.cache_control.ttl !== '1h') {
      tools[tools.length - 1] = { ...lastTool, cache_control: { type: 'ephemeral', ttl: '1h' } }
    }
  }
  const hasSharedSessionPrefix = !disableCaching && !kimiMessages && partitionHarnessExternalContext(
    request.context,
    request.messageTimeline,
    request,
  ).sharedSessionPrefix.length > 0
  const maxSystemCacheBlocks = kimiMessages ? 0 : 4 - (tools.length > 0 ? 1 : 0) - (hasSharedSessionPrefix ? 1 : 0) - 1
  const system = projectSystemPrompt(request, maxSystemCacheBlocks, cacheControl, hasSharedSessionPrefix)
  if ((direct || officialVertexAnthropic) && reasoning?.enabled && reasoning.budgetTokens !== undefined
    && CLAUDE_56_MODELS.some(id => id === canonicalAnthropicModelAlias(model))) {
    throw new AnthropicReasoningConfigurationError(`${model} supports adaptive thinking only. Select an effort instead of a token budget.`)
  }
  const offMode = metadata?.anthropicOffMode ?? resolveAnthropicThinkingOffMode({
    model,
    endpoint: config.baseUrl?.trim() || (
      config.provider.trim().toLowerCase() === 'anthropic'
        ? ANTHROPIC_MESSAGES_DEFAULT_BASE_URL
        : undefined
    ),
  })
  if (reasoning?.enabled === false && offMode === 'unsupported') {
    throw new AnthropicReasoningConfigurationError(`${model} always enables thinking on this Anthropic endpoint. Choose an effort such as low, or a model that supports off. No request was sent and thinking was not enabled automatically. Hiding thinking only changes its display.`)
  }
  const thinking: Anthropic.Messages.ThinkingConfigParam | undefined = reasoning === undefined
    ? undefined
    : !reasoning.enabled
      ? { type: offMode === 'between_tools' ? 'between_tools' : 'disabled' }
      : reasoning.budgetTokens !== undefined
        ? { type: 'enabled', budget_tokens: reasoning.budgetTokens, display: 'summarized' }
        : { type: 'adaptive', display: 'summarized' }
  if (thinking?.type === 'enabled' && thinking.budget_tokens < 1024) {
    integrationError('reasoning.budgetTokens',
      `Anthropic thinking budget (${thinking.budget_tokens}) must be at least 1024 tokens.`,
    )
  }
  if (thinking?.type === 'enabled' && maxTokens !== undefined && thinking.budget_tokens >= maxTokens) {
    integrationError('reasoning.budgetTokens',
      `Anthropic thinking budget (${thinking.budget_tokens}) must be smaller than the maximum output tokens (${maxTokens}). Lower the thinking effort or raise the maximum output tokens.`,
    )
  }
  const requestedEffort = reasoning?.enabled === false && offMode === 'between_tools' ? 'low'
    : reasoning?.enabled && reasoning.budgetTokens === undefined
    ? reasoning.effort === 'minimal' ? 'low'
      : reasoning.effort === 'none' ? undefined
        : reasoning.effort
    : undefined
  // Raw/recovered requests also pass through the same supported-tier selection as the UI.
  const effort = metadata?.anthropicEffort === false ? undefined
    : direct && requestedEffort && reasoning?.enabled
      ? getClaudeEffortForTier(resolveEffectiveReasoningTier(requestedEffort === 'medium' ? 'mid' : requestedEffort,
        resolveReasoningCapability({ apiProvider: 'anthropic', endpoint: config.baseUrl, model, modelCapability: metadata })))
      : requestedEffort
  const scope = anthropicContinuationScope(config, model, adapterFingerprint)
  const reasoningReplay = planProviderReasoningReplay(request, scope, {
    supported: supportsReasoningUpdates(config, model),
    canUpdate: thinking?.type === 'adaptive', effort,
    signature: JSON.stringify(thinking ?? null),
  })
  const messages = projectHarnessModelRequestToAnthropicMessages(request, {
    continuationScope: scope, reasoningReplay,
    asyncTools: nativeWait,
    cacheControl: kimiMessages ? null : cacheControl,
    // Strict JSON output_config.format is incompatible with search_result citations.
    citeWebResults: !finalOutputJsonSchema && (officialDirect2026 || officialVertexAnthropic),
  })
  // Let Claude discard only the blocks whose signed prefix changed. These
  // models default to adaptive thinking, but reject binding when thinking is off.
  const hasHistoricalThinking = messages.some(message => message.role === 'assistant' && Array.isArray(message.content)
    && message.content.some(block => block.type === 'thinking' || block.type === 'redacted_thinking'))
  const requestThinking = direct
    && MODELS_WITH_THINKING_BLOCK_BINDING.has(canonicalAnthropicModelAlias(model))
    && (thinking?.type === 'adaptive' || (thinking === undefined && hasHistoricalThinking))
    ? { type: 'adaptive' as const, ...thinking, block_binding: { prefix_mismatch_behavior: 'drop_block' as const } }
    : thinking
  const serviceTierRoute = resolveModelServiceTierRoute(config)
  const anthropicSpeedRoute = serviceTierRoute === 'anthropic_api'
    || (serviceTierRoute === 'google_vertex' && officialVertexAnthropic)
    ? serviceTierRoute
    : undefined
  const speed = projectAnthropicSpeed(request.speedTier, model, anthropicSpeedRoute)
  onReasoningReplay?.(reasoningReplay.state)
  return {
    model,
    ...(maxTokens === undefined ? {} : { max_tokens: maxTokens }),
    ...(requestThinking ? { thinking: requestThinking } : {}),
    messages,
    // Tools plus the shared and complete system boundaries use at most three
    // explicit slots, leaving this automatic history slot within the API's four.
    ...(cacheControl && { cache_control: cacheControl }),
    ...(speed ? { speed } : {}),
    ...(system ? { system } : {}),
    ...(finalOutputJsonSchema || reasoningReplay.baselineEffort
      ? {
          output_config: {
            ...(reasoningReplay.baselineEffort ? { effort: reasoningReplay.baselineEffort as NonNullable<Anthropic.Messages.OutputConfig['effort']> } : {}),
            ...(finalOutputJsonSchema ? { format: {
              type: 'json_schema' as const,
              schema: finalOutputJsonSchema,
            } } : {}),
          },
        }
      : {}),
    ...(tools.length > 0
      ? {
          tools,
          tool_choice: { type: 'auto' as const },
        }
      : {}),
    ...((() => {
      const hasTemperature = typeof config.temperature === 'number' && Number.isFinite(config.temperature)
      const hasTopP = typeof config.topP === 'number' && Number.isFinite(config.topP)
      if (deepseekMessages) {
        return {
          ...(requestThinking?.type === 'disabled' && hasTemperature ? { temperature: config.temperature } : {}),
          ...(hasTopP ? { top_p: config.topP } : {}),
        }
      }
      // API 2026-10-21 removed temperature/top_p/top_k on all models (400 even at defaults).
      // Compatible 2023-06-01 gateways and Vertex AI retain legacy sampling for older models.
      const admitsSampling = !officialDirect2026
        && (!requestThinking || requestThinking.type === 'disabled')
        && !reasoningReplay.baselineEffort
        && !ANTHROPIC_MODELS_REQUIRING_DEFAULT_TEMPERATURE.has(canonicalAnthropicModelAlias(model))
      if (!admitsSampling) return {}
      const hasTopK = typeof config.topK === 'number' && Number.isSafeInteger(config.topK) && config.topK >= 1
      return {
        ...(hasTemperature ? { temperature: config.temperature } : {}),
        // Anthropic Claude 4+ rejects specifying both temperature and top_p in one request.
        ...(hasTopP && !hasTemperature ? { top_p: config.topP } : {}),
        ...(hasTopK ? { top_k: config.topK } : {}),
      }
    })()),
  }
}
