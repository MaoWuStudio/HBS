// SPDX-License-Identifier: MPL-2.0
import { assertNormalizedHarnessIdentifier } from '../protocol/harness-model-primitives'
import { createHash } from 'node:crypto'
import type Anthropic from '@anthropic-ai/sdk'
import type { BetaMessage } from '@anthropic-ai/sdk/resources/beta/messages/messages'
import { isJsonObject, type HarnessModelRequest, type HarnessToolCall } from '@hongbaoshu/harness-core'
import { ANTHROPIC_MESSAGES_DEFAULT_BASE_URL, MINIMAX_DEFAULT_MODEL, resolveProviderRouteBaseUrl } from '@shared/providers/providerDefaults'
import { GOOGLE_VERTEX_PROVIDER_ID, stripGoogleVertexAnthropicModelPrefix } from '@shared/providers/googleVertex'
import { isProviderToolWireName } from '@shared/providers/providerToolProtocol'
import type { ProviderConfig } from '../../ai/types'
import { type ProviderContinuationScope } from '../protocol/provider-continuation'
import { isMiniMaxMessagesProvider } from './minimax-messages-policy'
import { DEFAULT_VERTEX_ANTHROPIC_MODEL, isGoogleVertexProvider, usesOfficialGoogleVertexAnthropic } from './vertex-anthropic-endpoint'

type WireMessage = Anthropic.Messages.Message | BetaMessage
export type AnthropicMessage = Pick<WireMessage, 'id' | 'model' | 'stop_reason' | 'stop_details' | 'usage' | 'container'> & {
  content: Array<WireMessage['content'][number]>
  incomplete_content?: BetaMessage['incomplete_content']
}

export type AnthropicMessageParam = Anthropic.Messages.MessageParam

export type AnthropicContentBlockParam = Anthropic.Messages.ContentBlockParam

export type AnthropicPortableContentBlockParam =
  | Anthropic.Messages.TextBlockParam
  | Anthropic.Messages.ImageBlockParam
  | Anthropic.Messages.DocumentBlockParam

export interface AnthropicHarnessMessageStream extends AsyncIterable<unknown> {
  finalMessage(): Promise<AnthropicMessage>
}

// Some Messages endpoints own their output default. Keep the field absent
// through projection, accounting and transport when no limit was resolved.
type WithOptionalOutputLimit<T> = Omit<T, 'max_tokens'> & { max_tokens?: number }
export type AnthropicWireRequest = WithOptionalOutputLimit<Anthropic.Messages.MessageStreamParams>

export interface AnthropicHarnessModelTransport {
  resolveMaxOutputTokens?(model: string, signal: AbortSignal): Promise<number | undefined>
  create?(
    request: WithOptionalOutputLimit<Anthropic.Messages.MessageCreateParamsNonStreaming>,
    options: Readonly<{ signal: AbortSignal; maxRetries: 0; headers?: Readonly<Record<string, string>> }>,
  ): PromiseLike<AnthropicMessage>
  stream(
    request: AnthropicWireRequest,
    options: Readonly<{ signal: AbortSignal; maxRetries: 0; headers?: Readonly<Record<string, string>> }>,
  ): AnthropicHarnessMessageStream
}

export interface CreateAnthropicHarnessModelOptions {
  readonly getTransport: (
    request: HarnessModelRequest,
    wrapFetch?: (send: typeof fetch) => typeof fetch,
    observeAuthHeaders?: (headers: Headers) => void,
  ) => Readonly<AnthropicHarnessModelTransport> | null
  readonly getConfig: () => Readonly<ProviderConfig>
  readonly registerAbortController: (
    sessionId: string,
    controller: AbortController,
  ) => (() => void)
}

const DEFAULT_ANTHROPIC_MODEL = 'claude-sonnet-4-6'

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function isMessagesErrorBody(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && value.type === 'error' && isRecord(value.error)
}

export function integrationError(path: string, message: string): never {
  throw new TypeError(`Invalid Harness Core Anthropic projection at ${path}: ${message}`)
}

export function requiredIdentifier(value: unknown, path: string): string {
  return assertNormalizedHarnessIdentifier(value, path, integrationError)
}

export function configuredAnthropicModel(config: Readonly<ProviderConfig>): string {
  return config.model?.trim()
    || (isMiniMaxMessagesProvider(config.provider)
      ? MINIMAX_DEFAULT_MODEL
      : isGoogleVertexProvider(config)
        ? DEFAULT_VERTEX_ANTHROPIC_MODEL
        : DEFAULT_ANTHROPIC_MODEL)
}

export function supportsAnthropicFinalOutputJsonSchema(
  config: Readonly<ProviderConfig>,
): boolean {
  if (config.finalOutputJsonSchemaCapabilityOverride !== undefined) {
    return config.finalOutputJsonSchemaCapabilityOverride === true
  }
  // This adapter can encode output_config.format on Anthropic and official Vertex AI Claude routes.
  // A missing model alias or a custom endpoint is not evidence of rejection; preserve the Provider's reply.
  return config.provider.trim().toLowerCase() === 'anthropic'
    || usesOfficialGoogleVertexAnthropic(config)
}

function wireToolCallId(transaction: number, index: number, callId: string): string {
  const digest = createHash('sha256').update(callId).digest('hex').slice(0, 24)
  return `hbs_core_${transaction.toString(36)}_${index.toString(36)}_${digest}`
}

export function projectHistoricalToolCall(
  call: Readonly<HarnessToolCall>,
  transaction: number,
  index: number,
  path: string,
  preserveId = false,
): Readonly<{ rawId: string; wireId: string; name: string; block: Anthropic.Messages.ToolUseBlockParam | Anthropic.Messages.TextBlockParam }> {
  const rawId = requiredIdentifier(call.id, `${path}.id`)
  const name = requiredIdentifier(call.name, `${path}.name`)
  if (!isProviderToolWireName(name)) {
    integrationError(`${path}.name`, 'tool name is not valid on the Anthropic wire.')
  }
  const wireId = preserveId ? rawId : wireToolCallId(transaction, index, rawId)
  if (call.arguments === null) {
    let input: unknown
    try { input = JSON.parse(call.argumentsJson) as unknown } catch { /* The original invalid text is retained below. */ }
    if (isJsonObject(input)) integrationError(`${path}.arguments`, 'invalid arguments marker disagrees with object JSON.')
    // Anthropic's tool_use input is structured. Preserve an invalid-argument
    // call as attributed evidence rather than fabricating an object or invalid wire input.
    return Object.freeze({ rawId, wireId, name, block: Object.freeze({ type: 'text' as const,
      text: `[Invalid-argument tool call: ${JSON.stringify({ id: rawId, name, argumentsJson: call.argumentsJson })}]`,
    }) })
  } else if (!isJsonObject(call.arguments)) {
    integrationError(`${path}.arguments`, 'tool arguments must be a JSON object.')
  }
  return Object.freeze({
    rawId,
    wireId,
    name,
    block: Object.freeze({
      type: 'tool_use' as const,
      id: wireId,
      name,
      input: call.arguments,
    }),
  })
}

export function anthropicContinuationScope(
  config: Readonly<ProviderConfig>,
  modelId: string,
  adapterFingerprint?: string,
): ProviderContinuationScope {
  const normalizedProvider = config.provider.trim().toLowerCase()
  const normalizedModelId = normalizedProvider === GOOGLE_VERTEX_PROVIDER_ID
    ? stripGoogleVertexAnthropicModelPrefix(modelId)
    : modelId
  const baseEndpoint = resolveProviderRouteBaseUrl(config.provider, config.baseUrl) || ANTHROPIC_MESSAGES_DEFAULT_BASE_URL
  return {
    provider: normalizedProvider,
    protocol: 'anthropic-messages',
    modelId: normalizedModelId,
    endpoint: config.protocolAdapterId
      ? `${baseEndpoint}#adapter=${config.protocolAdapterId}:${adapterFingerprint ?? 'unresolved'}`
      : baseEndpoint,
  }
}

export class AnthropicReasoningConfigurationError extends Error {}
