// SPDX-License-Identifier: MPL-2.0
import {
  snapshotHarnessFinalOutputContract,
  type HarnessModelCapabilities,
  type HarnessModelRequest,
  type HarnessReasoningOptions,
  type JsonObject,
} from '@hongbaoshu/harness-core'
import {
  isGoogleAlwaysOnThinkingModel,
  isGoogleNonThinkingLegacyModel,
  resolveGoogleThinkingLevel,
  resolveGoogleThinkingLevelFromBudget,
  shouldOmitGoogleTemperature,
} from '@shared/providers/capabilities/google'
import { projectOfficialCompatibleReasoning } from '@shared/providers/openai-compatible/official-compatible-reasoning'
import { resolveOfficialQwenHostname } from '@shared/providers/openaiProtocol'
import { isOfficialGlmChatEndpoint } from '@shared/providers/capabilities/zhipuai'
import { assertMimoRequestRanges } from '@shared/providers/capabilities/xiaomi'
import { chatRouteParameters, resolveCompatibleModelPolicy } from '@shared/providers/capabilities/resolve'
import type { ProviderConfig } from '../../ai/types'
import { lowerOpenAIFinalOutputJsonSchema } from '../protocol/openai-final-output-schema'
import {
  officialOpenAIParameterPolicy,
  openAIChatFunctionToolIssue,
  openAIChatFunctionToolPolicy,
  projectOpenAIModelEffort,
} from '@shared/providers/capabilities/openai'
import { canProjectOpenAIRequestSampling, isOfficialOpenAIAPIRoute, projectOpenAIRequestTemperature } from '../openai-responses/model-policy'
import { openAICacheRetentionParameters } from '../openai-responses/prompt-cache-policy'
import { projectOpenAIServiceTier } from '@shared/providers/openaiServiceTier'
import { resolveProviderMaxOutputTokensForDispatch } from '../protocol/provider-tool-result-budget'
import { streamUsageRequestOptions } from './openai-compatible-request-transport'
import {
  configuredOpenAICompatibleModel,
  isOfficialCompatibleJsonSchemaEndpoint,
  usesNativeGPT6Chat,
  integrationError,
  resolveOpenAICompatibleModel,
} from './harness-contract'
import { projectHarnessModelRequestToOpenAICompatible } from './harness-history'

type OpenAICompatibleHarnessFinalOutputResponseFormat = Readonly<{
  type: 'json_schema'
  json_schema: Readonly<{
    name: string
    strict: true
    schema: JsonObject
  }>
}>

function reasoningRequestOptions(
  config: Readonly<ProviderConfig>,
  reasoning: Readonly<HarnessReasoningOptions> | undefined,
  model: string,
): Record<string, unknown> {
  const provider = config.provider.trim().toLowerCase()
  if (provider === 'google' || provider === 'google-vertex') return googleReasoningRequestOptions(reasoning, model)
  if (!reasoning) return {}
  const policy = isOfficialOpenAIAPIRoute(config) ? officialOpenAIParameterPolicy({ model, endpoint: config.baseUrl }) : undefined
  if (policy) {
    const effort = projectOpenAIModelEffort(policy, reasoning.enabled ? reasoning.effort : 'none')
    return effort ? { reasoning_effort: effort } : {}
  }
  if (provider === 'deepseek') {
    if (!reasoning.enabled || reasoning.effort === 'none') return { thinking: { type: 'disabled' } }
    return {
      thinking: { type: 'enabled' },
      reasoning_effort: reasoning.effort === 'minimal'
        ? 'low'
        : reasoning.effort === 'xhigh'
          ? 'max'
          : reasoning.effort,
    }
  }
  if (!reasoning.enabled || reasoning.effort === 'none') {
    return provider === 'openai' && !isOfficialOpenAIAPIRoute(config) ? { reasoning_effort: 'none' } : {}
  }
  if (isOfficialOpenAIAPIRoute(config)) return { reasoning_effort: reasoning.effort }
  const effort = reasoning.effort === 'minimal' ? 'low'
    : reasoning.effort === 'xhigh' || reasoning.effort === 'max' ? 'high' : reasoning.effort
  return { reasoning_effort: effort }
}

/**
 * Google's OpenAI-compatible endpoint rejects `reasoning_effort` combined with a
 * custom `thinking_config` ("Expected one of either ... found both"), so exactly
 * one control is sent. Public thoughts only travel inside `thinking_config`.
 *
 * Support boundary: HBS general chat targets Gemini 4+ models only; legacy
 * pre-Gemini-4 `thinking_budget` and Gemini 3.x chat branches are intentionally
 * omitted (`budgetTokens` always maps to `thinking_level`).
 */
function googleReasoningRequestOptions(
  reasoning: Readonly<HarnessReasoningOptions> | undefined,
  model: string,
): Record<string, unknown> {
  const thinkingConfig = (config: Record<string, unknown>) => ({
    extra_body: { google: { thinking_config: config } },
  })
  if (isGoogleNonThinkingLegacyModel(model)) return {}
  if (!reasoning) return thinkingConfig({ include_thoughts: true })
  if (!reasoning.enabled || reasoning.effort === 'none') {
    if (isGoogleAlwaysOnThinkingModel(model)) {
      return { reasoning_effort: resolveGoogleThinkingLevel('minimal', model) }
    }
    return { reasoning_effort: 'none' }
  }
  const includeThoughts = reasoning.summary !== 'none'
  if (reasoning.budgetTokens !== undefined) {
    const level = resolveGoogleThinkingLevelFromBudget(reasoning.budgetTokens, model)
    if (!includeThoughts) return { reasoning_effort: level }
    return thinkingConfig({ include_thoughts: true, thinking_level: level })
  }
  const level = resolveGoogleThinkingLevel(reasoning.effort, model)
  if (!includeThoughts) return { reasoning_effort: level }
  return thinkingConfig({
    include_thoughts: true,
    thinking_level: level,
  })
}

function supportsFinalOutputJsonSchema(
  config: Readonly<ProviderConfig>,
  model: string,
): boolean | undefined {
  const configuredModel = configuredOpenAICompatibleModel(config)
  if (configuredModel !== undefined && model !== configuredModel) return false
  if (config.finalOutputJsonSchemaCapabilityOverride !== undefined) return config.finalOutputJsonSchemaCapabilityOverride
  const provider = config.provider.trim().toLowerCase()
  if (provider === 'meta_muse' && resolveCompatibleModelPolicy(config, model).reasoning?.mode === 'meta-effort') return true
  if (provider === 'deepseek') return false
  if (provider === 'openai') return true
  if (provider === 'google-vertex') return true
  if (provider === 'zhipuai' && !config.protocolAdapterId && isOfficialGlmChatEndpoint(config.baseUrl)) return false
  if (provider === 'qwen' && !config.protocolAdapterId && !config.oauthCredentials
    && /^deepseek-v4(?:\.1|-flash)(?:-|$)/u.test(model)) {
    const host = resolveOfficialQwenHostname(config.baseUrl)
    if (!host) return undefined
    // https://help.aliyun.com/zh/model-studio/deepseek-api — JSON Object only.
    if (model === 'deepseek-v4-flash-0731') return false
    // https://help.aliyun.com/zh/model-studio/qwen-structured-output confirms these Chat models in Beijing.
    const beijing = host === 'dashscope.aliyuncs.com' || host.endsWith('.cn-beijing.maas.aliyuncs.com')
    return beijing && /^deepseek-v4\.1-flash(?:-1017|-1214)?$/u.test(model) ? true : undefined
  }
  if (provider === 'google' || provider === 'qwen' || provider === 'moonshotai') {
    return isOfficialCompatibleJsonSchemaEndpoint(provider, config.baseUrl) ? true : undefined
  }
  return undefined
}

export function harnessModelCapabilities(
  config: Readonly<ProviderConfig>,
): Readonly<HarnessModelCapabilities> {
  const model = configuredOpenAICompatibleModel(config)
  return Object.freeze({
    toolCalls: !(!config.protocolAdapterId && isOfficialOpenAIAPIRoute(config) && openAIChatFunctionToolPolicy(model) === 'responses_only'),
    reasoning: true,
    ...(supportsFinalOutputJsonSchema(config, model ?? '')
      ? { finalOutputJsonSchema: true as const }
      : {}),
  })
}

function finalOutputResponseFormat(
  config: Readonly<ProviderConfig>,
  model: string,
  request: Readonly<HarnessModelRequest>,
): OpenAICompatibleHarnessFinalOutputResponseFormat | undefined {
  if (request.finalOutput === undefined) return undefined
  const contract = snapshotHarnessFinalOutputContract(request.finalOutput)
  if (!contract) integrationError('finalOutput', 'expected a structured output contract.')
  if (supportsFinalOutputJsonSchema(config, model) === false) {
    integrationError(
      'finalOutput',
      'JSON-schema final outputs are disabled for this Provider configuration or model binding.',
    )
  }
  return Object.freeze({
    type: 'json_schema' as const,
    json_schema: Object.freeze({
      name: contract.name,
      strict: true as const,
      schema: lowerOpenAIFinalOutputJsonSchema(contract.jsonSchema),
    }),
  })
}

export function createOpenAICompatibleHarnessModelRequest(
  config: Readonly<ProviderConfig>,
  request: Readonly<HarnessModelRequest>,
  adapterFingerprint?: string,
): Record<string, unknown> & { model: string } {
  const projection = projectHarnessModelRequestToOpenAICompatible(request, config, adapterFingerprint)
  const model = resolveOpenAICompatibleModel(config, request.modelId)
  const features = resolveCompatibleModelPolicy(config, model)
  const thinking = features.reasoning
    ? projectOfficialCompatibleReasoning(features.reasoning, request.reasoning, features.encryptedSummary === true)
    : reasoningRequestOptions(config, request.reasoning, model)
  const officialOpenAI = !config.protocolAdapterId && isOfficialOpenAIAPIRoute(config)
  if (projection.tools.length > 0 && officialOpenAI) {
    const issue = openAIChatFunctionToolIssue(model, thinking.reasoning_effort)
    if (issue) integrationError('tools', issue)
  }
  const responseFormat = finalOutputResponseFormat(config, model, request)
  const mimoThinking = features.reasoning?.mode === 'thinking-toggle'
    ? request.reasoning?.enabled !== false && request.reasoning?.effort !== 'none'
    : undefined
  const samplingBlocked = Boolean(
    features.reasoning?.omitTemperature
    || mimoThinking
    || shouldOmitGoogleTemperature(config.provider, model),
  )
  const admitsSampling = !samplingBlocked && canProjectOpenAIRequestSampling(config, model, request.reasoning?.effort)
  const temperature = samplingBlocked
    ? undefined
    : projectOpenAIRequestTemperature(config, model, request.reasoning?.effort)
  const topP = admitsSampling && typeof config.topP === 'number' && Number.isFinite(config.topP)
    ? config.topP
    : undefined
  const normalizedCompatibleProvider = config.provider.trim().toLowerCase()
  const hasActiveCompatibleReasoning = Boolean(
    thinking.reasoning_effort
    || (mimoThinking ?? 'thinking' in thinking)
    || model.trim().toLowerCase().includes('reasoner'),
  )
  const admitsPenalties = admitsSampling && !hasActiveCompatibleReasoning && normalizedCompatibleProvider !== 'xai'
    && features.reasoning?.mode !== 'meta-effort'
  const frequencyPenalty = admitsPenalties && typeof config.frequencyPenalty === 'number' && Number.isFinite(config.frequencyPenalty)
    ? config.frequencyPenalty
    : undefined
  const presencePenalty = admitsPenalties && typeof config.presencePenalty === 'number' && Number.isFinite(config.presencePenalty)
    ? config.presencePenalty
    : undefined
  const admitsTopK = admitsSampling
    && !isOfficialOpenAIAPIRoute(config)
    && ['ollama', 'lmstudio', 'vllm', 'custom', 'openrouter'].includes(normalizedCompatibleProvider)
  const topK = admitsTopK && typeof config.topK === 'number' && Number.isSafeInteger(config.topK) && config.topK >= 1
    ? config.topK
    : undefined
  const maxOutputTokens = resolveProviderMaxOutputTokensForDispatch({
    hostMaxOutputTokens: request.maxOutputTokens,
    configuredMaxTokens: config.maxTokens,
  })
  const wireTools = projection.hostedTools.length > 0
    ? Object.freeze([...projection.tools, ...projection.hostedTools])
    : projection.tools
  const serviceTier = usesNativeGPT6Chat(config, model)
    ? projectOpenAIServiceTier(request.speedTier, model, 'chat_completions') : undefined
  const wire = {
    model,
    ...(officialOpenAI && !config.oauthCredentials ? { store: false } : {}),
    ...(serviceTier === undefined ? {} : { service_tier: serviceTier }),
    messages: projection.messages,
    ...openAICacheRetentionParameters(config, model),
    ...(projection.promptCacheOptions ? { prompt_cache_options: projection.promptCacheOptions } : {}),
    ...(wireTools.length > 0
      ? {
          tools: wireTools,
          ...(projection.tools.length > 0 ? { tool_choice: 'auto' as const } : {}),
        }
      : {}),
    ...thinking,
    ...(features.toolStream && config.requestMode !== 'non_streaming' && projection.tools.length > 0 ? { tool_stream: true } : {}),
    ...(maxOutputTokens === undefined ? {} : { [chatRouteParameters(config).outputLimit]: maxOutputTokens }),
    ...(temperature === undefined ? {} : { temperature }),
    ...(topP === undefined ? {} : { top_p: topP }),
    ...(topK === undefined ? {} : { top_k: topK }),
    ...(frequencyPenalty === undefined ? {} : { frequency_penalty: frequencyPenalty }),
    ...(presencePenalty === undefined ? {} : { presence_penalty: presencePenalty }),
    ...(responseFormat === undefined ? {} : { response_format: responseFormat }),
    ...(config.requestMode === 'non_streaming' ? {} : streamUsageRequestOptions()),
    stream: config.requestMode !== 'non_streaming',
  }
  assertMimoRequestRanges(config, features, wire)
  return wire
}
