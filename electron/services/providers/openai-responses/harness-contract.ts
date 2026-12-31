// SPDX-License-Identifier: MPL-2.0
import { isOfficialMimoRoute } from '@shared/providers/capabilities/xiaomi'
import { assertNormalizedHarnessIdentifier, validateReplayableHarnessToolCall } from '../protocol/harness-model-primitives'
import {
  type HarnessExternalContext,
  type HarnessModelCapabilities,
  type HarnessModelRequest,
  type HarnessToolCall,
} from '@hongbaoshu/harness-core'
import { matchesOfficialAutoResponsesAllowlist, resolvesToOpenAIResponses } from '@shared/providers/openaiProtocol'
import { isOfficialGlmChatEndpoint } from '@shared/providers/capabilities/zhipuai'
import { isGrokMultiAgentApi } from '@shared/providers/capabilities/xai'
import {
  resolveProviderRouteBaseUrl,
  XAI_DEFAULT_MODEL,
  OPENAI_COMPATIBLE_DEFAULT_BASE_URL,
  OPENAI_CODEX_DEFAULT_BASE_URL,
  OPENAI_CODEX_MODEL,
  OPENAI_COMPATIBLE_LEGACY_FALLBACK_MODEL,
} from '@shared/providers/providerDefaults'
import { type ProviderToolDefinition, type ProviderToolTranscriptCall } from '@shared/providers/providerToolProtocol'
import type { ProviderConfig } from '../../ai/types'
import {
  type OpenAIResponsesHistoryEntry,
  type OpenAIResponsesHostedTool,
  type OpenAIResponsesInputItem,
  type OpenAIResponsesRequestBody,
  type OpenAIResponsesStreamEvent,
} from './index'
import { type ProviderContinuationScope } from '../protocol/provider-continuation'
import { isModernOpenAIGptModel, isOfficialOpenAIAPIRoute } from './model-policy'
import { type ProviderTransportProgress } from '../protocol/provider-request-manifest-observer'
import type { ResponsesWebSocketSample } from '@shared/providers/messageMetadata'

export interface ResponsesHarnessModelTransport {
  stream(
    request: Readonly<OpenAIResponsesRequestBody>,
    options: Readonly<{
      signal: AbortSignal
      maxRetries: 0
      sessionId: string
      turnId: string
      requestId?: string
      subscription?: boolean
      allowEffortConfigUpdate?: boolean
      historyInput: readonly unknown[]
      turnContext?: ReadonlyMap<OpenAIResponsesInputItem, HarnessExternalContext>
      steering?: HarnessModelRequest['steering']
      onWebSocketSubmission?: (submitted: boolean) => void
      onTransportProgress?: ProviderTransportProgress
      onWebSocketSample?: (sample: ResponsesWebSocketSample, previousResponseId?: string) => void
      onMetadataEvent?: (event: Readonly<Record<string, unknown>>) => void
      onHttpSizeFallbackSubmission?: () => void
      onHttpSizeFallbackResponse?: (status: number) => void
    }>,
  ): PromiseLike<AsyncIterable<OpenAIResponsesStreamEvent>>
}

export interface CreateResponsesHarnessModelOptions {
  readonly releaseTurn?: (sessionId: string, turnId: string) => void
  readonly onStreamIdleTimeout?: () => void
  readonly getTransport: () => Readonly<ResponsesHarnessModelTransport> | null
  readonly getConfig: () => Readonly<ProviderConfig>
  readonly registerAbortController: (
    sessionId: string,
    controller: AbortController,
  ) => (() => void)
}

export interface ResponsesHarnessModelProjection {
  readonly history: readonly Readonly<OpenAIResponsesHistoryEntry>[]
  readonly mediaBatches?: ReadonlyMap<OpenAIResponsesInputItem, number>
  readonly prefixItems?: ReadonlySet<OpenAIResponsesInputItem>
  readonly turnContext?: ReadonlyMap<OpenAIResponsesInputItem, HarnessExternalContext>
  readonly tools: readonly Readonly<ProviderToolDefinition>[]
  readonly hostedTools: readonly Readonly<OpenAIResponsesHostedTool>[]
  readonly instructions?: string
}

export function integrationError(path: string, message: string): never {
  throw new TypeError(`Invalid Harness Core xAI Responses projection at ${path}: ${message}`)
}

export function requiredIdentifier(value: unknown, path: string): string {
  return assertNormalizedHarnessIdentifier(value, path, integrationError)
}

export function usesOpenAIResponsesFormat(provider: string): boolean { return provider !== 'xai' }

export function configuredResponsesModel(config: Readonly<ProviderConfig>): string | undefined {
  const model = config.model?.trim()
  if (config.provider === 'openai-codex') return model || OPENAI_CODEX_MODEL
  if (model || isOfficialOpenAIAPIRoute(config) || resolvesToOpenAIResponses(config.provider, config.baseUrl, config.openaiProtocol)) return model || undefined
  return usesOpenAIResponsesFormat(config.provider) ? OPENAI_COMPATIBLE_LEGACY_FALLBACK_MODEL : XAI_DEFAULT_MODEL
}

export function continuationScope(config: Readonly<ProviderConfig>, modelId: string): ProviderContinuationScope {
  return {
    provider: config.provider.trim().toLowerCase(),
    protocol: 'openai-responses',
    modelId,
    endpoint: config.baseUrl?.trim() || (config.provider === 'openai-codex' ? OPENAI_CODEX_DEFAULT_BASE_URL
      : resolveProviderRouteBaseUrl(config.provider, undefined) ?? OPENAI_COMPATIBLE_DEFAULT_BASE_URL),
  }
}

export function supportsResponsesFinalOutputJsonSchema(
  config: Readonly<ProviderConfig>,
  model = configuredResponsesModel(config),
): boolean {
  if (config.provider === 'openai-codex' && !isModernOpenAIGptModel(model ?? OPENAI_CODEX_MODEL)) return false
  if (isOfficialMimoRoute(config)) return config.finalOutputJsonSchemaCapabilityOverride === true
  // JSON object mode alone cannot enforce the schema required by approval responses.
  if (!config.protocolAdapterId && !config.oauthCredentials) {
    const { provider, baseUrl } = config
    const glm = provider === 'zhipuai' && (isOfficialGlmChatEndpoint(baseUrl) || matchesOfficialAutoResponsesAllowlist(provider, baseUrl))
    const bailianV41 = provider === 'qwen' && matchesOfficialAutoResponsesAllowlist(provider, baseUrl)
      && /^deepseek-v4\.1-flash(?:-\d{4})?$/u.test(model ?? '')
    if (glm || bailianV41) return config.finalOutputJsonSchemaCapabilityOverride === true
  }
  if (usesOpenAIResponsesFormat(config.provider)) return config.finalOutputJsonSchemaCapabilityOverride !== false
  const configuredModel = configuredResponsesModel(config)
  if (configuredModel !== undefined && model !== configuredModel) return false
  return config.finalOutputJsonSchemaCapabilityOverride !== false
}

export function projectHistoricalToolCall(
  call: Readonly<HarnessToolCall>,
  path: string,
): Readonly<ProviderToolTranscriptCall> {
  return validateReplayableHarnessToolCall(call, path, integrationError)
}

export type ResponsesHarnessWireRequest = OpenAIResponsesRequestBody & { model: string; input: OpenAIResponsesInputItem[] }

export function harnessModelCapabilities(
  config: Readonly<ProviderConfig>,
): Readonly<HarnessModelCapabilities> {
  const model = configuredResponsesModel(config)
  return Object.freeze({
    toolCalls: !isGrokMultiAgentApi(config, model),
    reasoning: true,
    ...((config.provider === 'openai' || config.provider === 'openai-codex') && model && isModernOpenAIGptModel(model) ? { asyncToolCalls: true } : {}),
    ...(supportsResponsesFinalOutputJsonSchema(config)
      ? { finalOutputJsonSchema: true as const }
      : {}),
  })
}
