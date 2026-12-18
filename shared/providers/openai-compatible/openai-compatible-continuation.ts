// SPDX-License-Identifier: MPL-2.0
import {
  cloneFrozenJsonValue,
  isJsonObject,
  type JsonObject,
} from '../providerContinuationJson'
import {
  OPENAI_COMPATIBLE_DEFAULT_BASE_URL,
  resolveProviderRouteBaseUrl,
} from '../providerDefaults'

import type { ProviderTurn } from './openai-compatible-provider-turn'
import { resolveOpenAICompatibleProviderProfile } from './openai-compatible-provider-profile'

const PROTOCOL = 'openai-compatible-chat-completions'

export interface OpenAICompatibleContinuationScope {
  readonly provider: string
  readonly protocol: string
  readonly modelId: string
  readonly endpointScope: string
  readonly protocolAdapterId?: string
  readonly protocolAdapterFingerprint?: string
}

/** Structurally compatible with the durable Harness continuation envelope. */
export interface OpenAICompatibleContinuation {
  readonly schemaVersion: 1
  readonly provider: string
  readonly protocol: string
  readonly modelId?: string
  readonly data: JsonObject
}

function createProviderContinuation(
  scope: Readonly<OpenAICompatibleContinuationScope>,
  data: JsonObject,
): OpenAICompatibleContinuation {
  return Object.freeze({
    schemaVersion: 1 as const,
    provider: scope.provider,
    protocol: scope.protocol,
    modelId: scope.modelId,
    data: cloneFrozenJsonValue({
      ...data, endpointScope: scope.endpointScope,
      ...(scope.protocolAdapterId ? { protocolAdapterId: scope.protocolAdapterId } : {}),
      ...(scope.protocolAdapterFingerprint ? { protocolAdapterFingerprint: scope.protocolAdapterFingerprint } : {}),
    }),
  })
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function readProviderContinuation(
  message: Readonly<{ providerContinuation?: OpenAICompatibleContinuation }>,
  scope: Readonly<OpenAICompatibleContinuationScope>,
): JsonObject | undefined {
  const continuation = message.providerContinuation
  if (!continuation
    || continuation.schemaVersion !== 1
    || continuation.provider !== scope.provider
    || continuation.protocol !== scope.protocol
    || continuation.modelId !== scope.modelId
    || continuation.data.endpointScope !== scope.endpointScope
    || continuation.data.protocolAdapterId !== scope.protocolAdapterId
    || (scope.protocolAdapterId && !scope.protocolAdapterFingerprint)
    || continuation.data.protocolAdapterFingerprint !== scope.protocolAdapterFingerprint) return undefined
  return continuation.data
}

/** Caller computes the endpoint fingerprint; desktop retains its SHA-256 format. */
export function resolveOpenAICompatibleContinuationScope(
  config: Readonly<{ provider: string; baseUrl?: string; protocolAdapterId?: string | null }>,
  modelId: string,
  fingerprintEndpoint: (endpoint: string) => string,
  adapterFingerprint?: string,
): OpenAICompatibleContinuationScope {
  const endpoint = config.baseUrl?.trim()
    || resolveOpenAICompatibleProviderProfile(config)?.endpointPolicy.defaultBaseUrl
    || resolveProviderRouteBaseUrl(config.provider, undefined)
    || OPENAI_COMPATIBLE_DEFAULT_BASE_URL
  return {
    provider: config.provider.trim().toLowerCase(), protocol: PROTOCOL, modelId, endpointScope: fingerprintEndpoint(endpoint),
    ...(config.protocolAdapterId ? { protocolAdapterId: config.protocolAdapterId } : {}),
    ...(config.protocolAdapterId && adapterFingerprint ? { protocolAdapterFingerprint: adapterFingerprint } : {}),
  }
}

function mergeExtension(current: JsonObject | undefined, value: unknown): JsonObject | undefined {
  if (value === undefined || value === null || !isJsonObject(value)) return current
  const next = cloneFrozenJsonValue(value)
  if (!current) return next
  return cloneFrozenJsonValue(Object.fromEntries([
    ...Object.entries(current),
    ...Object.entries(next).map(([key, entry]) => [
      key,
      isJsonObject(entry) && isJsonObject(current[key])
        ? mergeExtension(current[key], entry)!
        : entry,
    ]),
  ]))
}

/** Captures wire-only extension fields; visible reasoning is assembled separately. */
export class OpenAICompatibleContinuationCollector {
  private encryptedContent?: string
  private extraContent: JsonObject | undefined
  private readonly reasoningDetails: JsonObject[] = []
  private serverToolCalls: readonly JsonObject[] | undefined
  private serverReasoningBoundary: { step: number; offset: number } | undefined
  private readonly reasoning: Partial<Record<'reasoning_content' | 'reasoning' | 'reasoning_text' | 'thinking', string>> = {}
  private readonly calls = new Map<number, JsonObject>()
  private readonly callIdsBySlot = new Map<number, string>()
  private readonly streamSlotById = new Map<string, number>()
  private activeRemappedZeroSlot: number | undefined

  ingest(payload: unknown, streaming: boolean, nativeReasoningField?: 'reasoning_text' | 'thinking'): void {
    if (!isPlainRecord(payload) || !Array.isArray(payload.choices)) return
    // Match the assembler's positional fallback only when the wire index is absent.
    const choice = payload.choices.find((entry, offset) => isPlainRecord(entry)
      && (entry.index === undefined ? offset : entry.index) === 0)
    if (!isPlainRecord(choice)) return
    const event = choice.server_tool_event
    if (streaming && isPlainRecord(event) && event.type === 'step_reasoning_done'
      && typeof event.step === 'number' && Number.isSafeInteger(event.step) && event.step >= 0) {
      this.serverReasoningBoundary = { step: event.step, offset: this.reasoning.reasoning_content?.length ?? 0 }
    }
    const message = streaming ? choice.delta : choice.message
    if (!isPlainRecord(message)) return
    // Ark and Qwen send a complete opaque value, sometimes in a text-free
    // delta. Never concatenate ciphertext or expose it as display reasoning.
    if (typeof message.encrypted_content === 'string' && message.encrypted_content.length > 0) {
      this.encryptedContent = message.encrypted_content
    }
    // Ollama uses reasoning on both the response and the next request. Keep
    // each observed wire field separate from the assembled display text.
    for (const key of ['reasoning_content', 'reasoning'] as const) {
      const value = message[key]
      const wireKey = key === 'reasoning_content' ? nativeReasoningField ?? key : key
      if (typeof value === 'string') this.reasoning[wireKey] = (this.reasoning[wireKey] ?? '') + value
    }
    if (Array.isArray(message.reasoning_details) && message.reasoning_details.every(isJsonObject)) {
      for (const detail of message.reasoning_details) this.reasoningDetails.push(cloneFrozenJsonValue(detail))
    }
    this.extraContent = mergeExtension(this.extraContent, message.extra_content)
    if (Array.isArray(message.server_tool_calls) && message.server_tool_calls.every(isJsonObject)) {
      this.serverToolCalls = cloneFrozenJsonValue(message.server_tool_calls)
      if (!streaming || !choice.finish_reason) this.serverReasoningBoundary = undefined
    }
    if (!Array.isArray(message.tool_calls)) return
    for (const [offset, call] of message.tool_calls.entries()) {
      if (!isPlainRecord(call)) continue
      const rawIndex = streaming ? call.index : offset
      if (typeof rawIndex !== 'number' || !Number.isSafeInteger(rawIndex) || rawIndex < 0) continue
      let index = rawIndex
      if (streaming) {
        const rawId = typeof call.id === 'string' && call.id ? call.id : undefined
        const rawFnName = isPlainRecord(call.function) && typeof call.function.name === 'string' && call.function.name
          ? call.function.name
          : undefined
        if (rawId) {
          const knownSlot = this.streamSlotById.get(rawId)
          if (knownSlot !== undefined) {
            index = knownSlot
          } else {
            const existingId = this.callIdsBySlot.get(index)
            if (existingId && existingId !== rawId && rawFnName) {
              let nextSlot = index + 1
              while (this.callIdsBySlot.has(nextSlot)) nextSlot += 1
              if (index === 0) this.activeRemappedZeroSlot = nextSlot
              index = nextSlot
            }
            this.streamSlotById.set(rawId, index)
            this.callIdsBySlot.set(index, rawId)
          }
        } else if (index === 0 && this.activeRemappedZeroSlot !== undefined) {
          index = this.activeRemappedZeroSlot
        }
      }
      const extension = mergeExtension(this.calls.get(index), call.extra_content)
      if (extension) this.calls.set(index, extension)
    }
  }

  finish(scope: Readonly<OpenAICompatibleContinuationScope>, turn: Readonly<ProviderTurn>): OpenAICompatibleContinuation | undefined {
    const ciphertext = supportsEncryptedChatReplay(scope.provider) ? this.encryptedContent : undefined
    const toolCalls = turn.toolCalls.flatMap((call) => {
      const extraContent = this.calls.get(call.index)
      return extraContent ? [{ id: call.id, extra_content: extraContent }] : []
    })
    if (
      Object.keys(this.reasoning).length === 0
      && !ciphertext
      && this.reasoningDetails.length === 0
      && !this.extraContent
      && !this.serverToolCalls
      && toolCalls.length === 0
    ) return undefined
    // DeepSeek streams all steps together, but the final server_tool_calls
    // already carry earlier reasoning. Keep the full text on incomplete evidence.
    const boundary = this.serverReasoningBoundary
    const reasoning = this.reasoning.reasoning_content ?? ''
    const split = scope.provider === 'deepseek' && boundary && this.serverToolCalls?.length === boundary.step + 1
      && this.serverToolCalls.every((step, index) => step.index === index && typeof step.reasoning_content === 'string')
      && this.serverToolCalls.map(step => step.reasoning_content).join('') === reasoning.slice(0, boundary.offset)
    return createProviderContinuation(scope, {
      ...this.reasoning,
      ...(split ? { reasoning_content: reasoning.slice(boundary.offset) } : {}),
      ...(ciphertext ? { encrypted_content: ciphertext } : {}),
      ...(this.reasoningDetails.length ? { reasoning_details: this.reasoningDetails } : {}),
      ...(this.extraContent ? { extra_content: this.extraContent } : {}),
      ...(this.serverToolCalls ? { server_tool_calls: this.serverToolCalls } : {}),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
    })
  }
}

function supportsEncryptedChatReplay(provider: string): boolean {
  return provider === 'qwen' || provider === 'volcengine'
}

/** Native fields are replayed only to their original route, never from display text. */
export function projectOpenAICompatibleContinuation(
  message: Readonly<{ providerContinuation?: OpenAICompatibleContinuation }>,
  scope: Readonly<OpenAICompatibleContinuationScope>,
  wire: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const data = readProviderContinuation(message, scope)
  if (!data) return wire
  const extensions = new Map(Array.isArray(data.toolCalls)
    ? data.toolCalls.flatMap((call) => isJsonObject(call) && typeof call.id === 'string' && isJsonObject(call.extra_content)
      ? [[call.id, call.extra_content] as const] : [])
    : [])
  return Object.freeze({
    ...wire,
    ...(supportsEncryptedChatReplay(scope.provider) && typeof data.encrypted_content === 'string' && data.encrypted_content
      ? { encrypted_content: data.encrypted_content } : {}),
    ...(typeof data.reasoning_content === 'string' ? { reasoning_content: data.reasoning_content } : {}),
    ...(typeof data.reasoning === 'string' ? { reasoning: data.reasoning } : {}),
    ...(typeof data.reasoning_text === 'string' ? { reasoning_text: data.reasoning_text } : {}),
    ...(typeof data.thinking === 'string' ? { thinking: data.thinking } : {}),
    ...(Array.isArray(data.reasoning_details) && data.reasoning_details.every(isJsonObject)
      ? { reasoning_details: cloneFrozenJsonValue(data.reasoning_details) } : {}),
    ...(isJsonObject(data.extra_content) ? { extra_content: data.extra_content } : {}),
    ...(Array.isArray(data.server_tool_calls) && data.server_tool_calls.every(isJsonObject)
      ? { server_tool_calls: cloneFrozenJsonValue(data.server_tool_calls) }
      : {}),
    ...(Array.isArray(wire.tool_calls) ? {
      tool_calls: wire.tool_calls.map((call: unknown) => {
        if (!isJsonObject(call) || typeof call.id !== 'string') return call
        const extraContent = extensions.get(call.id)
        return extraContent ? Object.freeze({ ...call, extra_content: extraContent }) : call
      }),
    } : {}),
  })
}
