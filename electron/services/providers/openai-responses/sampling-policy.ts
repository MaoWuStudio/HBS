// SPDX-License-Identifier: MPL-2.0
import {
  isJsonObject,
  type HarnessModelRequest,
  type HarnessReasoningEffort,
  type HarnessReasoningSummary,
} from '@hongbaoshu/harness-core'
import { grokReasoningPolicy, isOfficialXaiEndpoint } from '@shared/providers/capabilities/xai'
import { resolveEffectiveReasoningTier } from '@shared/runtime/reasoningRuntime'
import { resolveMainModelReasoningCapability } from '../capabilities/main-context-capability-registry'
import type { CompatibleModelPolicy } from '@shared/providers/capabilities/types'
import { projectCompatibleEffort } from '@shared/providers/openai-compatible/official-compatible-reasoning'
import {
  defaultsOpenAIReasoningSummaryToNone,
  resolveOfficialOpenAICodexReasoningSupport,
  officialOpenAIParameterPolicy,
  projectOpenAIModelEffort,
  resolveOfficialOpenAIReasoningSupport,
} from '@shared/providers/capabilities/openai'
import { OPENAI_CODEX_DEFAULT_BASE_URL } from '@shared/providers/providerDefaults'
import type { ProviderConfig } from '../../ai/types'
import type { ProviderContinuationScope } from '../protocol/provider-continuation'
import { planProviderReasoningReplay, type ProviderReasoningReplay } from '../protocol/provider-reasoning-replay'
import {
  isModernOpenAIGptModel,
  isOfficialOpenAIAPIRoute,
  isOfficialOpenAICodexRoute,
  projectOpenAIRequestTemperature,
  projectOpenAIRequestTopP,
} from './model-policy'
import type { OpenAIResponsesReasoningEffort, OpenAIResponsesReasoningSummary } from './types'

function supportsReasoningUpdates(config: Readonly<ProviderConfig>, model: string): boolean {
  if (config.provider === 'xai' || !isModernOpenAIGptModel(model) || /(?:^|-)pro(?:-|$)/iu.test(model)) return false
  if (isOfficialOpenAIAPIRoute(config)) return true
  if (config.provider !== 'openai-codex') return false
  try {
    const endpoint = new URL(config.baseUrl?.trim() || OPENAI_CODEX_DEFAULT_BASE_URL)
    return !endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash
      && (endpoint.origin === 'https://api.openai.com' && endpoint.pathname.replace(/\/+$/u, '') === '/v1'
        || endpoint.origin === 'https://chatgpt.com' && ['/backend-api', '/backend-api/codex', '/backend-api/codex/responses'].includes(endpoint.pathname.replace(/\/+$/u, '')))
  } catch { return false }
}

function grokEffort(
  policy: ReturnType<typeof grokReasoningPolicy>,
  option: Readonly<{ enabled: boolean; effort: HarnessReasoningEffort }>,
): OpenAIResponsesReasoningEffort | undefined {
  const off = !option.enabled || option.effort === 'none'
  if (off && policy.allowsOff) return 'none'
  const effort = off || option.effort === 'minimal' ? 'low' : option.effort
  if (effort !== 'low' && effort !== 'medium' && effort !== 'high' && effort !== 'xhigh' && effort !== 'max') {
    return undefined
  }
  if (policy.declared) {
    const tier = resolveEffectiveReasoningTier(effort === 'medium' ? 'mid' : effort, {
      supportedTiers: policy.declared.supportedTiers, minimumTier: policy.alwaysOn ? 'low' : undefined,
    })
    return tier === 'mid' ? 'medium' : tier === 'off' ? 'none' : tier
  }
  if (policy.maxEffort === 'high' && (effort === 'xhigh' || effort === 'max')) return 'high'
  return effort === 'max' ? 'xhigh' : effort
}

/** Current reasoning and inherited fork baselines must use the same wire effort mapping. */
export function resolveResponsesSampling(
  config: Readonly<ProviderConfig>,
  request: Readonly<HarnessModelRequest>,
  scope: Readonly<ProviderContinuationScope>,
  features: CompatibleModelPolicy,
  options: Readonly<{ persistent?: boolean; reasoningReplay?: ProviderReasoningReplay }>,
) {
  const model = scope.modelId
  const legacyCodex = config.provider === 'openai-codex' && !isModernOpenAIGptModel(model)
  const normalizedModelAlias = model.trim().toLowerCase().replace(/-\d{4}-\d{2}-\d{2}$/u, '')
  const grok = config.provider === 'xai' ? grokReasoningPolicy(normalizedModelAlias, isOfficialXaiEndpoint(config.baseUrl),
    config.oauthCredentials || config.protocolAdapterId ? undefined : resolveMainModelReasoningCapability({
      backendType: 'native_agent', apiProvider: 'xai', model, endpoint: config.baseUrl ?? null,
    })) : undefined
  const nonReasoningModel = grok?.nonReasoning ?? false
  const officialOpenAIRoute = isOfficialOpenAIAPIRoute(config)
  const officialCodexRoute = isOfficialOpenAICodexRoute(config)
  const defaultWireSummary: OpenAIResponsesReasoningSummary =
    (officialOpenAIRoute || officialCodexRoute) && defaultsOpenAIReasoningSummaryToNone(model)
      ? 'detailed'
      : 'auto'
  const allowExplicitOpenAISummary = officialOpenAIRoute || officialCodexRoute
    || config.provider === 'openai' || config.provider === 'openai-codex'
  const parameterPolicy = officialOpenAIRoute ? officialOpenAIParameterPolicy({ model, endpoint: config.baseUrl }) : undefined
  const reasoningSupport = officialOpenAIRoute
    ? resolveOfficialOpenAIReasoningSupport({ model, endpoint: config.baseUrl ?? null })
    : config.provider === 'openai-codex'
      ? resolveOfficialOpenAICodexReasoningSupport({ model, endpoint: config.baseUrl ?? null })
      : undefined
  const mapReasoningOptionEffort = (
    option: Readonly<{ enabled: boolean; effort: HarnessReasoningEffort }> | undefined,
  ): OpenAIResponsesReasoningEffort | undefined => {
    if (nonReasoningModel || option === undefined) return undefined
    if (grok) return grokEffort(grok, option)
    const effort = option.enabled ? option.effort : 'none'
    if (parameterPolicy) return projectOpenAIModelEffort(parameterPolicy, effort)
    if (config.provider === 'openai-codex' && effort === 'minimal') return 'low'
    if (features.responsesReasoning) return projectCompatibleEffort(features.responsesReasoning, effort)
    if (reasoningSupport !== undefined && (effort === 'minimal' || (effort === 'none' && reasoningSupport === 'mandatory'))) {
      return 'low'
    }
    return effort
  }
  const reasoningEffort = mapReasoningOptionEffort(request.reasoning)
  // GPT-6 standard/single-agent Responses supports append-only effort changes.
  // Other models and endpoints retain ordinary request parameters, without replay.
  // https://developers.openai.com/api/docs/guides/reasoning#change-reasoning-mid-conversation
  // Temperature is a request-level setting and requires a reasoning-free baseline.
  // Rebuild that baseline when a configured temperature starts or stops applying.
  const mimo = features.responsesReasoning?.mode === 'thinking-toggle'
  const fixedSampling = features.responsesReasoning?.omitTemperature || (mimo && reasoningEffort !== 'none')
  const omitTemperature = features.responsesReasoning?.mode === 'thinking-effort' && reasoningEffort !== 'none'
  const temperature = fixedSampling || omitTemperature ? undefined : projectOpenAIRequestTemperature(config, model, reasoningEffort)
  const topP = fixedSampling ? undefined : projectOpenAIRequestTopP(config, model, reasoningEffort)
  const hasCustomSampling = temperature !== undefined || topP !== undefined
  const reasoningSignature = reasoningSupport === 'mandatory' ? 'openai-responses-required-reasoning'
    : reasoningSupport === 'optional' && hasCustomSampling ? 'openai-responses-with-temperature'
      : 'openai-responses-standard'
  const supportsUpdates = !options.persistent && supportsReasoningUpdates(config, model)
  const resolveReplaySummary = (
    summary: HarnessReasoningSummary | undefined,
  ): OpenAIResponsesReasoningSummary | undefined => {
    if (parameterPolicy?.efforts.length === 0) return undefined
    if (summary === 'concise' || summary === 'detailed') {
      return allowExplicitOpenAISummary ? summary : 'auto'
    }
    if (summary === 'auto' || (supportsUpdates && !hasCustomSampling && summary === 'none')) {
      return defaultWireSummary
    }
    return undefined
  }
  let lastForkMessageIndex = 0
  const forkBaselines = supportsUpdates && Array.isArray(request.context) ? request.context.flatMap(entry => {
    if (entry?.metadata?.placement !== 'fork_prefix') return []
    const messageIndex = entry.metadata.forkMessageIndex
    if (typeof messageIndex !== 'number' || !Number.isSafeInteger(messageIndex) || messageIndex < 0) return []
    lastForkMessageIndex = Math.max(lastForkMessageIndex, messageIndex)
    const raw = entry.metadata.parentReasoningBaseline
    if (!isJsonObject(raw) || typeof raw.enabled !== 'boolean' || typeof raw.effort !== 'string') {
      return []
    }
    const effort = mapReasoningOptionEffort({
      enabled: raw.enabled,
      effort: raw.effort as HarnessReasoningEffort,
    })
    if (!effort) return []
    const summary = resolveReplaySummary(
      raw.summary === 'auto' || raw.summary === 'concise' || raw.summary === 'detailed' || raw.summary === 'none'
        ? raw.summary
        : undefined,
    )
    return [{ messageIndex, effort, ...(summary ? { summary } : {}) }]
  }).sort((left, right) => left.messageIndex - right.messageIndex) : []
  const replaySummary = legacyCodex
    ? (request.reasoning && reasoningEffort !== 'none' && request.reasoning.summary && request.reasoning.summary !== 'none'
        ? (request.reasoning.summary === 'auto' ? defaultWireSummary : request.reasoning.summary)
        : undefined)
    : resolveReplaySummary(mimo || (config.provider === 'qwen' && (!features.encryptedSummary || reasoningEffort === 'none'))
        ? undefined : request.reasoning?.summary)
  const reasoningReplay = options.reasoningReplay ?? planProviderReasoningReplay(request, scope, {
    supported: supportsUpdates, canUpdate: true,
    effort: reasoningEffort,
    ...(replaySummary ? { summary: replaySummary } : {}),
    signature: reasoningSignature,
    forkBaselines, lastForkMessageIndex,
  })
  return {
    reasoningReplay, temperature, topP, nonReasoningModel, legacyCodex,
    allowEncryptedReasoning: !nonReasoningModel && parameterPolicy?.efforts.length !== 0
      && (!grok || Boolean(request.reasoning?.enabled) || grok.encryptedByDefault),
  }
}
