// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'

import type { McpServerAsset } from '@shared/assets/assetContracts'
import type { ContextWindowCapabilityIdentity } from '@shared/providers/modelCapabilities'
import type { ProviderCacheAttributionMetadata, ProviderRequestUsageMetadata } from '@shared/providers/messageMetadata'
import { hashText, stableJson } from '@shared/prompts/prompt-envelope/hash'
import type { ReasoningRuntimeConfigPayload } from '@shared/runtime/reasoningRuntime'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import type { RuntimeContextPolicy } from '@shared/runtime/runtimeContextPolicy'
import type { RuntimePromptMessage } from '@shared/runtime/context/runtimePromptTokenEstimate'
import { BoundedLruMap } from '@shared/runtime/boundedLruMap'
import type { TurnIntent } from '../../ai/types'
import type { ProviderRequestManifest } from '../../providers/protocol/provider-request-manifest'

type ChatDispatchProviderPayloadSection =
  | 'tools'
  | 'system'
  | 'messages'
  | 'provider_options'

interface ChatDispatchProviderMessageSignature {
  index: number
  role: string
  hash: string
}

interface ChatDispatchProviderPayloadSignature {
  toolsHash: string
  systemHash: string
  messagesHash: string
  providerOptionsHash: string
  wireOptionsWithKeyHash?: string
  messageSignatures: ChatDispatchProviderMessageSignature[]
}

export interface ChatDispatchProviderPayloadManifest {
  /** Filled only by a caller with a wire-level hosted manifest; absence means unmeasured. */
  hostedItemCount?: number
  declaredHostedToolCount?: number
  messagesHash: string
  messageCount: number
  serializedMessageChars: number
  toolCallCount: number
}

export interface ChatDispatchProviderPayloadFirstDiff {
  firstDifferentSection: ChatDispatchProviderPayloadSection
  firstDifferentMessageIndex?: number
  firstDifferentMessageRole?: string
  /**
   * Distinguishes a normal append-only history extension from a rewrite of an
   * existing provider-visible message. This is a local payload observation,
   * not a claim about the Provider's cache result.
   */
  messagePrefixStatus?: 'append_only' | 'rewritten'
  previousSectionHash: string
  currentSectionHash: string
  previousMessageHash?: string
  currentMessageHash?: string
}

export interface ChatDispatchProviderPayloadSignatureInput {
  sessionId: string
  messages: RuntimePromptMessage[]
  systemPrompt: string
  allowedTools: string[]
  capabilityEntries: RuntimeCapabilityEntry[]
  mcpServerAssets?: McpServerAsset[]
  model?: string
  apiProvider?: string
  backendType?: string
  turnIntent: TurnIntent
  reasoningConfig?: ReasoningRuntimeConfigPayload
  runtimeContextPolicy?: RuntimeContextPolicy | null
}

const MAX_CHAT_DISPATCH_PROVIDER_PAYLOAD_SIGNATURE_SESSIONS = 8
const chatDispatchProviderPayloadSignatures = new BoundedLruMap<
  string,
  ChatDispatchProviderPayloadSignature
>(MAX_CHAT_DISPATCH_PROVIDER_PAYLOAD_SIGNATURE_SESSIONS)
interface WireSample {
  sessionId: string
  usageGeneration?: number
  signature: ChatDispatchProviderPayloadSignature
  optionHashes?: Readonly<Record<string, string>>
  optionsHash?: string
  cacheKeyHash?: string
  startedAt?: number
  inputTokens?: number
  tier?: ReasoningRuntimeConfigPayload['tier']
  cacheMeasuredInputTokens?: number
  cacheReadInputTokens?: number
}
const chatDispatchProviderWirePayloadSignatures = new BoundedLruMap<
  string,
  WireSample
>(MAX_CHAT_DISPATCH_PROVIDER_PAYLOAD_SIGNATURE_SESSIONS)

function stableHash(value: unknown): string {
  return hashText(stableJson(value) ?? 'undefined')
}

function readProviderMessageRole(message: RuntimePromptMessage): string {
  const role = (message as { role?: unknown }).role
  return typeof role === 'string' && role.trim() ? role.trim() : 'unknown'
}

function buildChatDispatchProviderPayloadSignature(
  input: ChatDispatchProviderPayloadSignatureInput,
): ChatDispatchProviderPayloadSignature {
  const messageSignatures = input.messages.map((message, index) => ({
    index,
    role: readProviderMessageRole(message),
    hash: stableHash(message),
  }))
  return {
    toolsHash: stableHash({
      allowedTools: input.allowedTools,
      capabilityEntries: input.capabilityEntries,
      mcpServerAssets: input.mcpServerAssets,
    }),
    systemHash: hashText(input.systemPrompt),
    messagesHash: stableHash(messageSignatures.map(({ index, role, hash }) => ({ index, role, hash }))),
    providerOptionsHash: stableHash({
      model: input.model,
      apiProvider: input.apiProvider,
      backendType: input.backendType,
      turnIntent: input.turnIntent,
      reasoningConfig: input.reasoningConfig,
      runtimeContextPolicy: input.runtimeContextPolicy,
    }),
    messageSignatures,
  }
}

export function buildChatDispatchProviderPayloadManifest(
  input: Pick<ChatDispatchProviderPayloadSignatureInput, 'messages'>,
): ChatDispatchProviderPayloadManifest {
  const hash = createHash('sha256')
  hash.update('[')
  let serializedMessageChars = 2
  let toolCallCount = 0
  for (let index = 0; index < input.messages.length; index += 1) {
    if (index > 0) {
      hash.update(',')
      serializedMessageChars += 1
    }
    const message = input.messages[index]!
    const serializedMessage = stableJson(message)
    hash.update(serializedMessage)
    serializedMessageChars += serializedMessage.length
    toolCallCount += message.toolCalls?.length ?? 0
  }
  hash.update(']')
  return {
    messagesHash: `sha256:${hash.digest('hex')}`,
    messageCount: input.messages.length,
    serializedMessageChars,
    toolCallCount,
  }
}

function sectionHashesForProviderPayloadSignature(
  signature: ChatDispatchProviderPayloadSignature,
  section: ChatDispatchProviderPayloadSection,
) {
  switch (section) {
    case 'tools':
      return signature.toolsHash
    case 'system':
      return signature.systemHash
    case 'messages':
      return signature.messagesHash
    case 'provider_options':
      return signature.providerOptionsHash
  }
}

function diffChatDispatchProviderPayloadSignatures(
  previous: ChatDispatchProviderPayloadSignature | undefined,
  current: ChatDispatchProviderPayloadSignature,
): ChatDispatchProviderPayloadFirstDiff | undefined {
  if (!previous) {
    return undefined
  }

  for (const section of ['tools', 'system'] as const) {
    const previousSectionHash = sectionHashesForProviderPayloadSignature(previous, section)
    const currentSectionHash = sectionHashesForProviderPayloadSignature(current, section)
    if (previousSectionHash !== currentSectionHash) {
      return {
        firstDifferentSection: section,
        previousSectionHash,
        currentSectionHash,
      }
    }
  }

  if (previous.messagesHash !== current.messagesHash) {
    let stableMessagePrefixCount = 0
    const sharedLength = Math.min(previous.messageSignatures.length, current.messageSignatures.length)
    while (
      stableMessagePrefixCount < sharedLength
      && previous.messageSignatures[stableMessagePrefixCount]!.hash === current.messageSignatures[stableMessagePrefixCount]!.hash
      && previous.messageSignatures[stableMessagePrefixCount]!.role === current.messageSignatures[stableMessagePrefixCount]!.role
    ) {
      stableMessagePrefixCount += 1
    }
    const messagePrefixStatus = stableMessagePrefixCount === previous.messageSignatures.length
      && current.messageSignatures.length > previous.messageSignatures.length
      ? 'append_only'
      : 'rewritten'
    const previousMessage = previous.messageSignatures[stableMessagePrefixCount]
    const currentMessage = current.messageSignatures[stableMessagePrefixCount]
    return {
      firstDifferentSection: 'messages',
      messagePrefixStatus,
      previousSectionHash: previous.messagesHash,
      currentSectionHash: current.messagesHash,
      ...(previousMessage || currentMessage ? {
        firstDifferentMessageIndex: stableMessagePrefixCount,
        firstDifferentMessageRole: currentMessage?.role ?? previousMessage?.role,
      } : {}),
      ...(previousMessage ? { previousMessageHash: previousMessage.hash } : {}),
      ...(currentMessage ? { currentMessageHash: currentMessage.hash } : {}),
    }
  }

  const compareWireOptions = previous.wireOptionsWithKeyHash !== undefined && current.wireOptionsWithKeyHash !== undefined
  const previousOptions = compareWireOptions ? previous.wireOptionsWithKeyHash! : previous.providerOptionsHash
  const currentOptions = compareWireOptions ? current.wireOptionsWithKeyHash! : current.providerOptionsHash
  if (previousOptions !== currentOptions) {
    return {
      firstDifferentSection: 'provider_options',
      previousSectionHash: previousOptions,
      currentSectionHash: currentOptions,
    }
  }

  return undefined
}

export function observeChatDispatchProviderPayloadSignature(
  input: ChatDispatchProviderPayloadSignatureInput,
): ChatDispatchProviderPayloadFirstDiff | undefined {
  const current = buildChatDispatchProviderPayloadSignature(input)
  const firstDiff = diffChatDispatchProviderPayloadSignatures(
    chatDispatchProviderPayloadSignatures.get(input.sessionId),
    current,
  )
  chatDispatchProviderPayloadSignatures.set(input.sessionId, current)
  return firstDiff
}

/**
 * Compares the complete Provider input (including server-retained history) and a
 * separate route/options fingerprint. The result identifies HBS-observed
 * changes against the last request on the same session and model route.
 */
type WireInput = {
  sessionId: string
  usageGeneration?: number
  routeIdentity?: ContextWindowCapabilityIdentity
  manifest: Pick<
    ProviderRequestManifest,
    'protocol' | 'messagesHash' | 'systemHash' | 'toolsHash' | 'messageSignatures' | 'continuationHistory'
    | 'wireOptionsHash' | 'wireOptionHashes' | 'promptCacheKeyHash'
  >
  /**
   * HBS routing settings that cannot be recovered from the redacted manifest.
   * They distinguish route/model changes but are not treated as wire-byte
   * cache-causality evidence.
   */
  providerOptions?: Pick<
    ChatDispatchProviderPayloadSignatureInput,
    'model' | 'apiProvider' | 'backendType' | 'turnIntent' | 'reasoningConfig' | 'runtimeContextPolicy'
  >
}

export function observeChatDispatchProviderWirePayloadSignature(input: WireInput) {
  const { key, sample, comparison } = compareWire(input)
  chatDispatchProviderWirePayloadSignatures.set(key, sample)
  return comparison
}

export function previewChatDispatchProviderWirePayloadSignature(input: WireInput) {
  return compareWire(input).comparison
}

function compareWire(input: WireInput) {
  const history = input.manifest.continuationHistory ?? input.manifest
  const current: ChatDispatchProviderPayloadSignature = {
    toolsHash: input.manifest.toolsHash,
    systemHash: input.manifest.systemHash,
    messagesHash: history.messagesHash,
    providerOptionsHash: stableHash({
      protocol: input.manifest.protocol,
      ...(input.providerOptions ?? {}),
    }),
    ...(input.manifest.wireOptionsHash ? { wireOptionsWithKeyHash: stableHash([
      input.manifest.wireOptionsHash, input.manifest.promptCacheKeyHash ?? null,
    ]) } : {}),
    messageSignatures: history.messageSignatures.map((message) => ({ ...message })),
  }
  const route = input.routeIdentity
  const key = JSON.stringify([input.sessionId, input.manifest.protocol, route?.provider ?? input.providerOptions?.apiProvider,
    route?.model ?? input.providerOptions?.model, route?.backendType ?? input.providerOptions?.backendType,
    route?.productRoute, route?.endpointFingerprint, route?.modelVersion])
  const previous = chatDispatchProviderWirePayloadSignatures.peek(key)
  const sample: WireSample = { sessionId: input.sessionId, signature: current,
    usageGeneration: input.usageGeneration,
    tier: input.providerOptions?.reasoningConfig?.tier,
    optionHashes: input.manifest.wireOptionHashes, optionsHash: input.manifest.wireOptionsHash, cacheKeyHash: input.manifest.promptCacheKeyHash }
  const before = previous?.optionHashes
  const after = sample.optionHashes
  const changedWireOptionKeys = before && after
    ? [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(name => before[name] !== after[name]).sort()
    : undefined
  const result = {
    firstDiff: diffChatDispatchProviderPayloadSignatures(previous?.signature, current),
    compareUsage(request?: ProviderRequestUsageMetadata, liveContextTokens?: number) {
      const comparison: Pick<ProviderCacheAttributionMetadata, 'previousWireRequestObserved' | 'changedWireOptionKeys' | 'wireOptionsChanged' | 'promptCacheKeyChanged'
        | 'previousRouteRequestIntervalMs' | 'previousRouteInputTokens' | 'unreusedPreviousInputTokens' | 'reasoningTierChange'> = { previousWireRequestObserved: Boolean(previous) }
      if (changedWireOptionKeys) comparison.changedWireOptionKeys = changedWireOptionKeys
      if (previous?.optionsHash && sample.optionsHash) comparison.wireOptionsChanged = previous.optionsHash !== sample.optionsHash
      if (previous && before && after && (previous.cacheKeyHash || sample.cacheKeyHash)) {
        comparison.promptCacheKeyChanged = previous.cacheKeyHash !== sample.cacheKeyHash
      }
      if (!request) return comparison
      if (request.startedAt !== undefined) sample.startedAt = request.startedAt
      const effectiveContextInputTokens = liveContextTokens !== undefined && Number.isFinite(liveContextTokens) && liveContextTokens >= 0
        ? liveContextTokens
        : request.inputTokens
      if (effectiveContextInputTokens !== undefined) sample.inputTokens = effectiveContextInputTokens
      // The cache denominator may cover only some hops. Live context size is
      // not a valid substitute for the provider's paired usage.
      const measured = request.cacheMeasuredInputTokens ?? request.inputTokens
      const cached = request.cacheReadInputTokens
      sample.cacheMeasuredInputTokens = undefined
      sample.cacheReadInputTokens = undefined
      if (measured !== undefined && cached !== undefined && Number.isSafeInteger(measured)
        && Number.isSafeInteger(cached) && cached >= 0 && cached <= measured
        && (request.inputTokens === undefined || measured <= request.inputTokens)) {
        sample.cacheMeasuredInputTokens = measured
        sample.cacheReadInputTokens = cached
      }
      if (previous?.startedAt !== undefined && sample.startedAt !== undefined) {
        if (sample.startedAt < previous.startedAt) return comparison
        comparison.previousRouteRequestIntervalMs = sample.startedAt - previous.startedAt
      }
      if (previous?.tier && sample.tier && previous.tier !== sample.tier && previous.usageGeneration === sample.usageGeneration) {
        comparison.reasoningTierChange = {
          from: previous.tier, to: sample.tier,
          ...(previous.cacheReadInputTokens !== undefined && {
            previousCacheMeasuredInputTokens: previous.cacheMeasuredInputTokens,
            previousCacheReadInputTokens: previous.cacheReadInputTokens,
          }),
        }
      }
      if (previous?.inputTokens !== undefined) {
        comparison.previousRouteInputTokens = previous.inputTokens
        if (request.cacheMeasuredInputTokens === undefined && request.cacheReadInputTokens !== undefined
          && request.inputTokens !== undefined && request.cacheReadInputTokens <= request.inputTokens) {
          comparison.unreusedPreviousInputTokens = Math.max(0, previous.inputTokens - request.cacheReadInputTokens)
        }
      }
      return comparison
    },
  }
  return { key, sample, comparison: result }
}

export function clearChatDispatchProviderPayloadSignature(sessionId: string) {
  chatDispatchProviderPayloadSignatures.delete(sessionId)
  chatDispatchProviderWirePayloadSignatures.deleteMatching(entry => entry.sessionId === sessionId)
}
