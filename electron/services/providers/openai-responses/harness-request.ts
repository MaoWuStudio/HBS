// SPDX-License-Identifier: MPL-2.0
import { isAstra63 } from '@shared/providers/openaiAstra'
import { applyAstraReasoning, astraToolReads, resolveAstraTurn } from './astra-turn'
import { providerVisionCapabilityAllowsImageAttempt } from '@shared/providers/providerVisionCapability'
import { resolveProviderPromptImageSupport } from '../capabilities/provider-vision-capability'
import { isSessionPrefixExternalContext } from '../protocol/external-context-placement'
import {
  cloneFrozenJsonValue,
  isJsonObject,
  type HarnessModelRequest,
  type JsonObject,
} from '@hongbaoshu/harness-core'
import { isKnownEncryptedReasoningGatewayEndpoint } from '@shared/providers/openaiProtocol'
import { isNonOpenAIModelFamily, normalizeCanonicalModelSlug } from '@shared/providers/modelIdentity'
import { resolveCompatibleModelPolicy } from '@shared/providers/capabilities/resolve'
import type { ProviderConfig } from '../../ai/types'
import { buildOpenAIResponsesRequest, type OpenAIResponsesReasoningEffort } from './index'
import { resolveProviderMaxOutputTokensForDispatch } from '../protocol/provider-tool-result-budget'
import { isOfficialMetaEndpoint } from '@shared/providers/capabilities/meta'
import { assertMimoRequestRanges, isOfficialMimoRoute } from '@shared/providers/capabilities/xiaomi'
import { isOfficialHunyuanEndpoint } from '@shared/providers/capabilities/hunyuan'
import { isGrokMultiAgentApi, isOfficialXaiEndpoint } from '@shared/providers/capabilities/xai'
import { projectXaiResponsesInputItems } from '../xai/xai-responses-input-projection'
import type { ProviderReasoningReplay } from '../protocol/provider-reasoning-replay'
import { replayImageCompression } from './image-context-compression'
import { resolveResponsesSampling } from './sampling-policy'
import {
  isModernOpenAIGptModel,
  isOfficialOpenAIAPIRoute,
  isOfficialOpenAICodexRoute,
  supportsOpenAIFreeformApplyPatchRoute,
} from './model-policy'
import { APPLY_PATCH_TOOL_NAME, buildOpenAIFreeformApplyPatchTool } from './apply-patch-tool'
import { projectOpenAIServiceTier, resolveOpenAIServiceTierRoute } from '@shared/providers/openaiServiceTier'
import {
  applyOpenAIResponsesPromptCachePolicy,
  arkPromptCacheKey,
  resolveOpenAIResponsesExplicitBreakpoint,
  resolveQwenPromptCacheOptions,
  resolveOpenAISystemCacheBoundary,
} from './prompt-cache-policy'
import { lowerOpenAIFinalOutputJsonSchema } from '../protocol/openai-final-output-schema'
import {
  continuationScope,
  integrationError,
  configuredResponsesModel,
  requiredIdentifier,
  supportsResponsesFinalOutputJsonSchema,
  usesOpenAIResponsesFormat,
  type ResponsesHarnessWireRequest,
} from './harness-contract'
import { projectHarnessModelRequestToResponses, projectXaiToolInputSchema } from './harness-history'

const XAI_FINAL_OUTPUT_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u

const NON_ENCRYPTED_REASONING_RESPONSES_PROVIDERS = new Set(['deepseek', 'qwen', 'moonshotai', 'kimi_code', 'zhipuai', 'volcengine'])

const MAX_UNSUPPORTED_ENCRYPTED_REASONING_CACHE_SIZE = 128

const unsupportedEncryptedReasoningEndpoints = new Set<string>()

function isOfficialMuseRoute(config: Readonly<ProviderConfig>): boolean {
  return config.provider === 'meta_muse' && !config.protocolAdapterId && isOfficialMetaEndpoint(config.baseUrl)
}

function isConfirmedEncryptedReasoningRoute(config: Readonly<ProviderConfig>): boolean {
  return isOfficialOpenAIAPIRoute(config)
    || isOfficialOpenAICodexRoute(config)
    || isOfficialMuseRoute(config)
    || (config.provider === 'tencent_hunyuan' && !config.protocolAdapterId && isOfficialHunyuanEndpoint(config.baseUrl))
    || isKnownEncryptedReasoningGatewayEndpoint(config.baseUrl)
}

function projectMuseCallIds(input: ResponsesHarnessWireRequest['input']) {
  // Reserve even later IDs before assigning wire-only aliases to imported calls.
  const ids = new Set(input.flatMap(item => item.type === 'function_call' ? [item.call_id] : []))
  const aliases = new Map<string, string>()
  let next = 1
  for (const id of ids) {
    // Meta counts characters, not UTF-16 code units.
    if (!/^.{65}/su.test(id)) continue
    let alias: string
    do { alias = `call_hbs_${next++}` } while (ids.has(alias))
    aliases.set(id, alias)
  }
  if (!aliases.size) return input
  return input.map(item => {
    if ((item.type !== 'function_call' && item.type !== 'function_call_output') || typeof item.call_id !== 'string') return item
    const alias = aliases.get(item.call_id)
    return alias ? { ...item, call_id: alias } : item
  })
}

function encryptedReasoningEndpointKey(config: Readonly<ProviderConfig>, model: string): string {
  const scope = continuationScope(config, model)
  return JSON.stringify([
    scope.endpoint.replace(/\/+$/u, '').toLowerCase(),
    normalizeCanonicalModelSlug(model) || model.trim().toLowerCase(),
  ])
}

/** Only unconfirmed routes can drop the optional encrypted-reasoning include. */
export function encryptedReasoningFallbackKey(config: Readonly<ProviderConfig>, wire: ResponsesHarnessWireRequest) {
  if (!usesOpenAIResponsesFormat(config.provider) || isConfirmedEncryptedReasoningRoute(config)
    || NON_ENCRYPTED_REASONING_RESPONSES_PROVIDERS.has(config.provider)
    || !wire.include?.includes('reasoning.encrypted_content')) return undefined
  return encryptedReasoningEndpointKey(config, wire.model)
}

export function rememberUnsupportedEncryptedReasoningEndpoint(key: string): void {
  if (unsupportedEncryptedReasoningEndpoints.has(key)) return
  if (unsupportedEncryptedReasoningEndpoints.size >= MAX_UNSUPPORTED_ENCRYPTED_REASONING_CACHE_SIZE) {
    const oldest = unsupportedEncryptedReasoningEndpoints.values().next().value
    if (oldest !== undefined) unsupportedEncryptedReasoningEndpoints.delete(oldest)
  }
  unsupportedEncryptedReasoningEndpoints.add(key)
}

export function clearUnsupportedEncryptedReasoningCacheForTests(): void {
  unsupportedEncryptedReasoningEndpoints.clear()
}

function supportsResponsesEncryptedReasoning(config: Readonly<ProviderConfig>, model: string): boolean {
  if (NON_ENCRYPTED_REASONING_RESPONSES_PROVIDERS.has(config.provider) || isOfficialMimoRoute(config)) return false
  if (isConfirmedEncryptedReasoningRoute(config)) return true
  if (isNonOpenAIModelFamily(model)) return false
  return !unsupportedEncryptedReasoningEndpoints.has(encryptedReasoningEndpointKey(config, model))
}

function validateCodexRequest(config: Readonly<ProviderConfig>, model: string, request: Readonly<HarnessModelRequest>): void {
  const reasoning = request.reasoning
  if (reasoning && (typeof reasoning.enabled !== 'boolean' || reasoning.budgetTokens !== undefined
    || !['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(reasoning.effort)
    || (reasoning.summary !== undefined && !['auto', 'concise', 'detailed', 'none'].includes(reasoning.summary)))) {
    integrationError('reasoning', 'unsupported OpenAI Codex reasoning option.')
  }
  const configured = config.model?.replace(/^openai-codex\//u, '') === model
  let vision: ReturnType<typeof resolveProviderPromptImageSupport> | undefined
  for (const message of [...request.messages, ...request.context]) {
    for (const part of message.content) {
      if (part.type !== 'image') continue
      vision ??= resolveProviderPromptImageSupport({ enabled: true, provider: config.provider, model, endpoint: config.baseUrl,
        capabilityOverride: configured ? config.visionCapabilityOverride : undefined,
        mediaTypesOverride: configured ? config.visionMediaTypesOverride : undefined })
      if (!providerVisionCapabilityAllowsImageAttempt(vision.capability)
        || (vision.mediaTypes && !vision.mediaTypes.some(type => type === part.source.mediaType))) {
        integrationError('image', 'image exceeds the resolved OpenAI Codex capability.')
      }
    }
  }
}

export function resolveResponsesRequestModel(config: Readonly<ProviderConfig>, request: Readonly<HarnessModelRequest>) {
  const model = request.modelId === undefined
    ? configuredResponsesModel(config)
    : requiredIdentifier(request.modelId, 'modelId')
  if (!model) integrationError('modelId', 'Choose a model for this OpenAI channel.')
  return { model, features: resolveCompatibleModelPolicy(config, model) }
}

export function prepareResponsesHarnessModelRequest(
  config: Readonly<ProviderConfig>,
  request: Readonly<HarnessModelRequest>,
  route: ReturnType<typeof resolveResponsesRequestModel>,
  options?: Readonly<{ allowEmptyHistory?: boolean; reasoningReplay?: ProviderReasoningReplay }>,
) {
  const { model, features } = route
  const multiAgent = isGrokMultiAgentApi(config, model)
  if (multiAgent && request.tools.length > 0) {
    integrationError('tools', 'Grok 4.20 Multi Agent does not support local function tools. Disable them or choose a different model.')
  }
  if (config.provider === 'openai-codex') validateCodexRequest(config, model, request)
  const scope = continuationScope(config, model)
  const finalOutputJsonSchema = (() => {
    if (request.finalOutput === undefined) return undefined
    if (!supportsResponsesFinalOutputJsonSchema(config, model)) {
      integrationError(
        'finalOutput',
        'the pinned Responses endpoint and model have no confirmed native JSON-schema capability.',
      )
    }
    const name = requiredIdentifier(request.finalOutput.name, 'finalOutput.name')
    if (!XAI_FINAL_OUTPUT_NAME_PATTERN.test(name)) {
      integrationError(
        'finalOutput.name',
        'expected 1-64 ASCII letters, digits, underscores, or hyphens.',
      )
    }
    if (!isJsonObject(request.finalOutput.jsonSchema)) {
      integrationError('finalOutput.jsonSchema', 'expected a JSON object schema.')
    }
    return Object.freeze({
      name,
      strict: true as const,
      schema: usesOpenAIResponsesFormat(config.provider)
        ? lowerOpenAIFinalOutputJsonSchema(request.finalOutput.jsonSchema)
        : cloneFrozenJsonValue(request.finalOutput.jsonSchema),
    })
  })()
  const officialOpenAIRoute = isOfficialOpenAIAPIRoute(config)
  const officialMuse = isOfficialMuseRoute(config)
  const astra = resolveAstraTurn(request, config, scope)
  const { reasoningReplay, temperature, topP, nonReasoningModel, legacyCodex, allowEncryptedReasoning } =
    resolveResponsesSampling(config, request, scope, features, {
      persistent: Boolean(astra?.options.persistent), reasoningReplay: options?.reasoningReplay,
    })
  const freeformApplyPatchRoute = supportsOpenAIFreeformApplyPatchRoute(config, model)
  const sharedPrefixCacheBreakpoint = resolveOpenAIResponsesExplicitBreakpoint(config, model)
    ?? (resolveQwenPromptCacheOptions(config, model) ? { mode: 'explicit' as const } : undefined)
  const projection = projectHarnessModelRequestToResponses(request, scope, reasoningReplay, {
    ...options,
    allowPdf: features.responsesPdf,
    museToolCommentary: officialMuse,
    protocolAdapterId: config.protocolAdapterId,
    oauth: Boolean(config.oauthCredentials),
    freeformApplyPatch: freeformApplyPatchRoute,
    ...(sharedPrefixCacheBreakpoint ? { sharedPrefixCacheBreakpoint } : {}),
  })
  const maxOutputTokens = resolveProviderMaxOutputTokensForDispatch({
    hostMaxOutputTokens: request.maxOutputTokens,
    configuredMaxTokens: config.maxTokens,
  })
  // The Core boundary belongs to systemPrompt, before the separately appended
  // leading system messages. Translate its UTF-16 offset through wire trimming.
  const { prefixLength: instructionsCachePrefixLength } = resolveOpenAISystemCacheBoundary(
    request.systemPrompt,
    request.systemPromptCachePrefixLength,
    projection.instructions,
  )
  const separateSystemPromptCacheBlocks = request.context.some(entry =>
    entry.metadata?.separateSystemPromptCacheBlocks === true && isSessionPrefixExternalContext(entry))
  const applyPatchTool = freeformApplyPatchRoute
    ? projection.tools.find(tool => tool.name === APPLY_PATCH_TOOL_NAME)
    : undefined
  const customTools = applyPatchTool
    ? {
        [APPLY_PATCH_TOOL_NAME]: buildOpenAIFreeformApplyPatchTool({
          async: (config.provider === 'openai' || config.provider === 'openai-codex')
            && isModernOpenAIGptModel(model)
            && applyPatchTool.async === true,
        }),
      }
    : undefined
  const wireRequest = applyOpenAIResponsesPromptCachePolicy(config, buildOpenAIResponsesRequest({
    model,
    promptCacheKey: arkPromptCacheKey(config, model, request.sessionId) ?? request.cacheHint.key,
    history: projection.history,
    ...(projection.tools.length === 0 && projection.hostedTools.length === 0
      ? {}
      : {
          tools: projection.tools.map(tool => {
            const { async: requestedAsync, ...definition } = tool
            if (config.provider === 'xai') return { ...definition, inputSchema: projectXaiToolInputSchema(definition.inputSchema) }
            return (config.provider === 'openai' || config.provider === 'openai-codex') && isModernOpenAIGptModel(model) && requestedAsync
              ? { ...definition, async: true } : definition
          }),
          ...(customTools ? { customTools } : {}),
          hostedTools: projection.hostedTools,
          toolChoice: 'auto' as const,
          ...(!isOfficialMimoRoute(config) && { parallelToolCalls: true }),
        }),
    ...(projection.hostedTools.length > 0 && (config.provider === 'openai' || config.provider === 'moonshotai'
      || (config.provider === 'xai' && !config.oauthCredentials && !config.protocolAdapterId && isOfficialXaiEndpoint(config.baseUrl)))
      ? { includeHostedToolSources: true }
      : {}),
    ...(projection.instructions ? { instructions: projection.instructions } : {}),
    ...(nonReasoningModel || (reasoningReplay.baselineEffort === undefined && reasoningReplay.baselineSummary === undefined)
      ? {}
      : {
          reasoning: {
            ...(reasoningReplay.baselineEffort === undefined ? {} : { effort: reasoningReplay.baselineEffort as OpenAIResponsesReasoningEffort }),
            ...(reasoningReplay.baselineSummary === undefined ? {} : { summary: reasoningReplay.baselineSummary }),
          },
        }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    ...(finalOutputJsonSchema ? { finalOutputJsonSchema } : {}),
    ...(temperature === undefined ? {} : { temperature }),
    ...(topP === undefined ? {} : { topP }),
    ...((multiAgent || allowEncryptedReasoning) && (!usesOpenAIResponsesFormat(config.provider) || supportsResponsesEncryptedReasoning(config, model))
      ? { includeEncryptedReasoning: true }
      : {}),
  }), instructionsCachePrefixLength, separateSystemPromptCacheBlocks)
  if (!Array.isArray(wireRequest.input)) {
    integrationError('input', 'expected an ordered Responses input array.')
  }
  const serviceTier = projectOpenAIServiceTier(request.speedTier, model, resolveOpenAIServiceTierRoute(config))
  let input = wireRequest.input
  if (officialMuse) input = projectMuseCallIds(input)
  else if (config.provider === 'openai-codex') {
    input = input.map(item => {
      // Older subscription transcripts stored call_id and item id as one Core id.
      if ((item.type === 'function_call' || item.type === 'function_call_output') && typeof item.call_id === 'string' && item.call_id.includes('|')) {
        return { ...item, call_id: item.call_id.split('|', 1)[0]! }
      }
      return item
    })
  } else if (!usesOpenAIResponsesFormat(config.provider)) input = projectXaiResponsesInputItems(input)
  const compression = !config.protocolAdapterId && officialOpenAIRoute && !config.oauthCredentials
    ? replayImageCompression(request, scope) : undefined
  const wire: ResponsesHarnessWireRequest = {
    ...wireRequest,
    ...(compression && !wireRequest.image ? { image: { context_compression: compression } } : {}),
    ...(legacyCodex ? { tool_choice: 'auto' as const, parallel_tool_calls: true } : {}),
    ...(serviceTier === undefined ? {} : { service_tier: serviceTier }),
    model,
    input,
  }
  assertMimoRequestRanges(config, features, wire)
  const reads = !astra?.options.media && officialOpenAIRoute ? astraToolReads(request, config, model) : undefined
  return {
    wire: officialOpenAIRoute && isAstra63(model) ? applyAstraReasoning(wire, astra, Boolean(reads?.size)) : wire,
    reads, prefixItems: projection.prefixItems, turnContext: projection.turnContext, mediaBatches: projection.mediaBatches, reasoningReplay, astra,
  }
}

export function createResponsesHarnessModelRequest(
  config: Readonly<ProviderConfig>,
  request: Readonly<HarnessModelRequest>,
  onReasoningReplay?: (state: JsonObject | undefined, plan?: ProviderReasoningReplay) => void,
  options?: Readonly<{ allowEmptyHistory?: boolean; reasoningReplay?: ProviderReasoningReplay }>,
): ResponsesHarnessWireRequest {
  const prepared = prepareResponsesHarnessModelRequest(config, request, resolveResponsesRequestModel(config, request), options)
  onReasoningReplay?.(prepared.reasoningReplay.state, prepared.reasoningReplay)
  return prepared.wire
}
