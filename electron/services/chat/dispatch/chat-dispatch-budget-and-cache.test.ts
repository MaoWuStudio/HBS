// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import { stableJson } from '@shared/prompts/prompt-envelope/hash'
import { resolveExecutionRoute } from '@shared/providers/executionRoute'
import { normalizeProviderMessageMetadata, type ProviderMessageMetadata } from '@shared/providers/messageMetadata'
import { mergeProviderMessageMetadata } from '@shared/providers/messageMetadataMerge'
import type {
  ContextWindowCapability,
  ContextWindowCapabilityIdentity,
} from '@shared/providers/modelCapabilities'
import { estimateProviderVisibleContext } from '@shared/runtime/context/providerVisibleContextAccounting'
import type { RuntimePromptMessage } from '@shared/runtime/context/runtimePromptTokenEstimate'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import { createReasoningRuntimeConfig } from '@shared/runtime/reasoningRuntime'
import { RUNTIME_TOOL_SURFACE_COMPILER_SCHEMA_VERSION } from '@shared/tools/runtimeToolSurfaceCompiler'

import { buildChatDispatchSystemPromptEnvelope } from '../../harness/prompts/chat-dispatch-system-prompt-inventory'
import { buildProviderRequestManifest } from '../../providers/protocol/provider-request-manifest'
import { buildProviderRequestManifestMetadata } from '../providers/chat-provider-request-manifest-metadata'
import {
  resolveChatDispatchContextBudget,
  resolveChatDispatchInitialInputTokenEstimate,
  resolveChatDispatchProviderUsageBaseline,
} from './chat-dispatch-context-budget'
import { prepareHarnessCoreChatDispatchContext } from './chat-dispatch-harness-core-context-preparation'
import { deriveChatDispatchProviderCacheUsage } from './chat-dispatch-provider-cache-usage'
import {
  buildChatDispatchProviderPayloadManifest,
  clearChatDispatchProviderPayloadSignature,
  observeChatDispatchProviderPayloadSignature,
  observeChatDispatchProviderWirePayloadSignature as observeWireSample,
  previewChatDispatchProviderWirePayloadSignature as previewWireSample,
  type ChatDispatchProviderPayloadSignatureInput,
} from './chat-dispatch-provider-payload-signature'
import {
  bindMainOwnedReasoningRuntime,
  buildChatDispatchCacheAttributionMetadata,
  buildProviderUsageContextAccounting,
  resolveProviderDispatchRecordSourceFromManifestProtocol,
} from './chat-dispatch-support'

describe('chat dispatch Provider usage baseline and context preparation', () => {
  const ROUTE_IDENTITY: ContextWindowCapabilityIdentity = {
    provider: 'openai',
    backendType: 'native_agent',
    productRoute: 'openai',
    endpointFingerprint: 'ep_0000000000000001',
    model: 'model-a',
    modelVersion: 'model-a@2026-08-23',
  }

  const CONTEXT_WINDOW: ContextWindowCapability = {
    status: 'known',
    tokens: 1_100,
    autoCompactTriggerTokens: 990,
    source: 'provider_metadata',
    identity: ROUTE_IDENTITY,
  }

  const HISTORY_MESSAGES: RuntimePromptMessage[] = [
    { role: 'user', content: 'prior user request' },
    { role: 'assistant', content: 'assistant delta after the measured request' },
    { role: 'user', content: 'new user request' },
  ]

  const accountingMessage = (
    id: string,
    role: ChatMessage['role'],
    content: string,
    meta?: Record<string, unknown>,
  ): ChatMessage => ({ id, role, content, timestamp: 1, isComplete: true, ...(meta ? { meta } : {}) })

  function usageAnchorMeta(input: {
    anchorTokens?: number
    identity?: ContextWindowCapabilityIdentity
    priorSystemPromptTokens?: number
    priorToolsSchemaTokens?: number
  } = {}): Record<string, unknown> {
    const identity = input.identity ?? ROUTE_IDENTITY
    return {
      contextAccounting: {
        source: 'chat_handler',
        stage: 'usage',
        provider: identity.provider,
        model: identity.model,
        backendType: identity.backendType,
        requestId: 'request-1',
        contextWindowIdentity: identity,
        assistantDeltaCoverage: 'whole_message',
        anchorTokens: input.anchorTokens ?? 900,
      },
      ...(input.priorSystemPromptTokens !== undefined || input.priorToolsSchemaTokens !== undefined
        ? {
            providerDispatchRecord: {
              source: 'chat_dispatch',
              stage: 'request',
              model: identity.model,
              backendType: identity.backendType,
              contextWindowIdentity: identity,
              systemPromptTokens: input.priorSystemPromptTokens,
              toolsSchemaTokens: input.priorToolsSchemaTokens,
            },
          }
        : {}),
    }
  }

  const accountingHistory = (anchorMeta = usageAnchorMeta()): ChatMessage[] => [
    accountingMessage('user-1', 'user', HISTORY_MESSAGES[0]!.content),
    accountingMessage('assistant-1', 'assistant', HISTORY_MESSAGES[1]!.content, anchorMeta),
    accountingMessage('user-2', 'user', HISTORY_MESSAGES[2]!.content),
  ]

  const estimatedSuffixTokens = (startIndex: number): number => estimateProviderVisibleContext({
    messages: HISTORY_MESSAGES.slice(startIndex),
    systemPromptTokenEstimate: 0,
    liveToolsSchemaTokenEstimate: 0,
    contextWindowTokens: CONTEXT_WINDOW.tokens,
    contextWindowStatus: CONTEXT_WINDOW.status,
    contextWindowSource: CONTEXT_WINDOW.source,
  }).estimatedProviderPromptTokens

  const budgetInput = (overrides: Partial<Parameters<typeof resolveChatDispatchContextBudget>[0]> = {}) => ({
    historyMessages: HISTORY_MESSAGES,
    accountingMessages: accountingHistory(usageAnchorMeta({ priorSystemPromptTokens: 100, priorToolsSchemaTokens: 50 })),
    systemPrompt: 'system',
    systemPromptTokenEstimate: 180,
    liveToolsSchemaTokenEstimate: 40,
    contextWindowCapability: CONTEXT_WINDOW,
    params: {
      model: ROUTE_IDENTITY.model,
      modelLabel: 'Model A',
      providerLabel: 'OpenAI',
      apiProvider: ROUTE_IDENTITY.provider,
      backendType: ROUTE_IDENTITY.backendType,
    },
    configuredMaxOutputTokens: 1_000,
    ...overrides,
  })

  it('preserves the measured input when the same estimated prefix already exceeds it', () => {
    const input = budgetInput({
      systemPromptTokenEstimate: 6254,
      liveToolsSchemaTokenEstimate: 13234,
      accountingMessages: accountingHistory(usageAnchorMeta({ priorSystemPromptTokens: 6254, priorToolsSchemaTokens: 13234 })),
    })
    expect(resolveChatDispatchProviderUsageBaseline(input)?.tokens).toBe(900 + estimatedSuffixTokens(1))
  })

  it.each(['manual', 'auto_budget'] as const)('does not send pre-checkpoint %s usage back into Core planning', (trigger) => {
    const accountingMessages = [
      accountingMessage('u1', 'user', 'covered user'),
      accountingMessage('a1', 'assistant', 'covered answer', {
        ...usageAnchorMeta({ anchorTokens: 80_000 }),
        contextCompactionFold: {
          id: 'harness-core-context-compaction:checkpoint-1',
          trigger,
          summary: 'Summary',
          sourceMessageCount: trigger === 'manual' ? 4 : 2,
          createdAt: '2026-09-05T10:00:00Z',
          replacementTokens: 400,
        },
      }),
      accountingMessage('u2', 'user', 'retained user'),
      accountingMessage('a2', 'assistant', 'retained answer', usageAnchorMeta({ anchorTokens: 100_000 })),
      accountingMessage('u3', 'user', 'new request'),
      accountingMessage('a3', 'assistant', ''),
    ].map((message, index) => ({ ...message, historySequence: index + 1 }))
    const historyMessages = accountingMessages.map(({ role, content }) => ({ role, content }))
    const input = budgetInput({ accountingMessages, historyMessages })
    expect(resolveChatDispatchProviderUsageBaseline(input)).toBeUndefined()
    expect(resolveChatDispatchInitialInputTokenEstimate(resolveChatDispatchContextBudget(input).contextEstimate)).toBeUndefined()
  })

  it('keeps a fresh checkpoint usage anchor at the original Main history index', () => {
    const freshMeta = usageAnchorMeta({ anchorTokens: 900 })
    ;(freshMeta.contextAccounting as Record<string, unknown>).observedAt = Date.parse('2026-09-05T10:01:00Z')
    const accountingMessages = [
      accountingMessage('u1', 'user', 'old '.repeat(2_000)),
      accountingMessage('a1', 'assistant', 'covered answer', {
        contextCompactionFold: {
          id: 'harness-core-context-compaction:checkpoint-1',
          trigger: 'auto_budget',
          summary: 'Summary',
          sourceMessageCount: 2,
          createdAt: '2026-09-05T10:00:00Z',
        },
      }),
      accountingMessage('u2', 'user', 'retained user'),
      accountingMessage('a2', 'assistant', 'fresh answer', freshMeta),
      accountingMessage('u3', 'user', 'new request'),
    ].map((message, index) => ({ ...message, historySequence: index + 1 }))
    const historyMessages = accountingMessages.map(({ role, content }) => ({ role, content }))
    const result = resolveChatDispatchProviderUsageBaseline(budgetInput({
      accountingMessages,
      historyMessages,
      systemPromptTokenEstimate: 0,
      liveToolsSchemaTokenEstimate: 0,
    }))
    expect(result?.tokens).toBe(900 + estimateProviderVisibleContext({ messages: historyMessages.slice(3) }).estimatedProviderPromptTokens)
    expect(result?.source).toBe('provider_usage_with_estimated_delta')
  })

  it.each([
    ['deepseek', 'deepseek-v4-flash-vision-exp', 1024],
    ['xai', 'grok-future', 765],
    ['custom', 'future-vision', 1_844],
  ] as const)('adds only the %s image estimate after a measured usage anchor', (provider, model, imageTokens) => {
    const identity = { ...ROUTE_IDENTITY, provider, model, modelVersion: model }
    const baseline = resolveChatDispatchProviderUsageBaseline({
      historyMessages: [
        { role: 'assistant', content: '' },
        { role: 'user', content: '', images: [{ type: 'image', mediaType: 'image/png', data: 'AA==', detail: 'auto' }] },
      ],
      accountingMessages: [
        accountingMessage('assistant-1', 'assistant', '', usageAnchorMeta({ identity })),
        accountingMessage('user-2', 'user', ''),
      ],
      systemPromptTokenEstimate: 0,
      liveToolsSchemaTokenEstimate: 0,
      contextWindowCapability: { ...CONTEXT_WINDOW, identity },
      params: { model, apiProvider: provider, backendType: identity.backendType },
    })
    expect(baseline).toEqual({
      tokens: 900 + imageTokens,
      mode: 'authoritative',
      source: 'provider_usage_with_estimated_delta',
    })
  })

  it('uses authoritative Provider measurements, replaces fixed overhead, and treats legacy rows without fixed overhead as a floor', () => {
    expect(resolveChatDispatchProviderUsageBaseline({
      historyMessages: HISTORY_MESSAGES,
      accountingMessages: accountingHistory(),
      systemPromptTokenEstimate: 0,
      liveToolsSchemaTokenEstimate: 0,
      contextWindowCapability: CONTEXT_WINDOW,
      params: { model: ROUTE_IDENTITY.model, backendType: ROUTE_IDENTITY.backendType },
    })).toEqual({
      tokens: 900 + estimatedSuffixTokens(1),
      mode: 'authoritative',
      source: 'provider_usage_with_estimated_delta',
    })

    const replaced = resolveChatDispatchProviderUsageBaseline({
      historyMessages: HISTORY_MESSAGES,
      accountingMessages: accountingHistory(usageAnchorMeta({ priorSystemPromptTokens: 100, priorToolsSchemaTokens: 50 })),
      systemPromptTokenEstimate: 180,
      liveToolsSchemaTokenEstimate: 40,
      contextWindowCapability: CONTEXT_WINDOW,
      params: { model: ROUTE_IDENTITY.model, backendType: ROUTE_IDENTITY.backendType },
    })
    expect(replaced?.tokens).toBe(900 - 100 - 50 + 180 + 40 + estimatedSuffixTokens(1))
    expect(replaced?.mode).toBe('authoritative')

    const legacyFloor = resolveChatDispatchProviderUsageBaseline({
      historyMessages: HISTORY_MESSAGES,
      accountingMessages: accountingHistory(),
      systemPromptTokenEstimate: 180,
      liveToolsSchemaTokenEstimate: 40,
      contextWindowCapability: CONTEXT_WINDOW,
      params: { model: ROUTE_IDENTITY.model, backendType: ROUTE_IDENTITY.backendType },
    })
    expect(legacyFloor?.tokens).toBe(900 + estimatedSuffixTokens(1))
    expect(legacyFloor?.mode).toBe('floor')
  })

  it('retains wire fixed overhead after usage metadata replaces request accounting', () => {
    const input = budgetInput()
    const dispatchBudget = resolveChatDispatchContextBudget(input)
    const manifest = buildProviderRequestManifest({
      protocol: 'openai-compatible',
      operation: 'chat.completions',
      messages: [{ role: 'user', content: HISTORY_MESSAGES[0]!.content }],
      system: 'previous canonical system prompt',
      wireRequest: { max_completion_tokens: 1873 },
      tools: [{ type: 'function', function: { name: 'read_file' } }],
    })
    const requestMetadata = buildProviderRequestManifestMetadata({
      manifest,
      params: {
        sessionId: 'provider-usage-baseline-session',
        requestId: 'request-1',
        content: HISTORY_MESSAGES[0]!.content,
        model: ROUTE_IDENTITY.model,
        apiProvider: ROUTE_IDENTITY.provider,
        backendType: ROUTE_IDENTITY.backendType,
        providerHistorySource: 'persisted-merged',
      },
      runtimeMessages: [HISTORY_MESSAGES[0]!],
      retainedMessageCount: 1,
      compacted: false,
      providerVisibleContextEstimate: dispatchBudget.contextEstimate,
      runtimeContextBudget: dispatchBudget.budget,
      contextWindowCapability: CONTEXT_WINDOW,
    })
    const mergedMetadata = { ...requestMetadata, ...usageAnchorMeta() }
    const baseline = resolveChatDispatchProviderUsageBaseline({ ...input, accountingMessages: accountingHistory(mergedMetadata) })

    expect(mergedMetadata.providerDispatchRecord?.maxTokensSent).toBe(1873)
    expect(requestMetadata.providerDispatchRecord?.contextWindowIdentity).toEqual(ROUTE_IDENTITY)
    expect(requestMetadata.providerDispatchRecord?.tokenCountSource).toBe('utf8_approximation')
    expect(requestMetadata.contextAccounting?.observedAt).toEqual(expect.any(Number))
    expect(baseline).toEqual({
      tokens: 900 - manifest.promptTokenEstimate.systemTokens - manifest.promptTokenEstimate.toolsTokens + input.systemPromptTokenEstimate + input.liveToolsSchemaTokenEstimate + estimatedSuffixTokens(1),
      mode: 'authoritative',
      source: 'provider_usage_with_estimated_delta',
    })
  })

  it('rejects anchors from another route identity or across a synthetic compaction boundary', () => {
    const otherRoute: ContextWindowCapability = {
      ...CONTEXT_WINDOW,
      identity: { ...ROUTE_IDENTITY, endpointFingerprint: 'ep_0000000000000002' },
    }
    const otherInput = budgetInput({ contextWindowCapability: otherRoute })
    const otherResult = resolveChatDispatchContextBudget(otherInput)
    const localEstimate = estimateProviderVisibleContext({
      messages: HISTORY_MESSAGES,
      systemPromptTokenEstimate: otherInput.systemPromptTokenEstimate,
      liveToolsSchemaTokenEstimate: otherInput.liveToolsSchemaTokenEstimate,
      contextWindowTokens: otherRoute.tokens,
      contextWindowStatus: otherRoute.status,
      contextWindowSource: otherRoute.source,
    })
    expect(resolveChatDispatchProviderUsageBaseline(otherInput)).toBeUndefined()
    expect(otherResult.contextEstimate.usageSource).toBe('estimated')
    expect(otherResult.contextEstimate.estimatedProviderPromptTokens).toBe(localEstimate.estimatedProviderPromptTokens)

    const historyMessages: RuntimePromptMessage[] = [
      HISTORY_MESSAGES[0]!,
      HISTORY_MESSAGES[1]!,
      { role: 'user', content: '[HongBaoShu context compaction summary]\nsummary' },
      HISTORY_MESSAGES[2]!,
    ]
    const accountingMessages: ChatMessage[] = [
      accountingMessage('user-1', 'user', historyMessages[0]!.content),
      accountingMessage('assistant-1', 'assistant', historyMessages[1]!.content, usageAnchorMeta()),
      accountingMessage('context-compaction:segment-1', 'user', historyMessages[2]!.content, { contextCompaction: { segmentId: 'segment-1' } }),
      accountingMessage('user-2', 'user', historyMessages[3]!.content),
    ]
    const compactedInput = budgetInput({ historyMessages, accountingMessages })
    expect(resolveChatDispatchProviderUsageBaseline(compactedInput)).toBeUndefined()
    expect(resolveChatDispatchInitialInputTokenEstimate(resolveChatDispatchContextBudget(compactedInput).contextEstimate)).toBeUndefined()
  })

  it('exposes only Provider-anchored usage as Core evidence and respects configuredMaxOutputTokens without fabricating ceilings', () => {
    const input = budgetInput()
    const baseline = resolveChatDispatchProviderUsageBaseline(input)
    const result = resolveChatDispatchContextBudget(input)

    expect(baseline).toBeDefined()
    expect(result.contextEstimate.usageSource).toBe('provider_usage_with_estimated_delta')
    expect(resolveChatDispatchInitialInputTokenEstimate(result.contextEstimate)).toBe(Math.ceil(result.contextEstimate.estimatedProviderPromptTokens))
    expect(resolveChatDispatchInitialInputTokenEstimate({ estimatedProviderPromptTokens: 987.2, usageSource: 'provider_usage_floor' })).toBe(988)
    expect(resolveChatDispatchInitialInputTokenEstimate({ estimatedProviderPromptTokens: 987.2, usageSource: 'estimated' })).toBeUndefined()
    expect(result.budget.estimatedHistoryTokens).toBe(baseline!.tokens - input.systemPromptTokenEstimate - input.liveToolsSchemaTokenEstimate)
    expect(result.maxOutputTokens).toBe(1_000)

    const omitted = resolveChatDispatchContextBudget(budgetInput({ configuredMaxOutputTokens: undefined }))
    expect(omitted.maxOutputTokens).toBeUndefined()
    expect(omitted.budget.outputReserveTokens).toBeGreaterThan(0)
  })

  it('counts only exposed schemas in scoped Core preparation and leaves over-window history to Core', () => {
    const prepare = (description: string, programmaticToolsAvailable: boolean, name: 'configure_service' | 'generate_image' = 'configure_service') => {
      const capability = { ...createBuiltinCapability(name), inputSchema: { type: 'object', properties: { detail: { type: 'string', description } } } }
      return prepareHarnessCoreChatDispatchContext({
        params: { sessionId: 'disclosure-estimate', content: 'Inspect.' },
        messages: [],
        systemPrompt: '',
        providerAllowedTools: [name],
        capabilityEntries: [capability],
        programmaticToolsAvailable,
        programmaticToolNames: [name],
        compiledRuntimeToolSurface: {
          schemaVersion: RUNTIME_TOOL_SURFACE_COMPILER_SCHEMA_VERSION,
          source: 'test',
          generatedAt: '2026-10-28T00:00:00.000Z',
          toolsSourceEnabled: true,
          allowedTools: [name],
          capabilityEntries: [capability],
          visibleToolNames: [name],
          executableToolNames: [name],
        },
        mainContextWindowCapability: { status: 'known', tokens: 100_000, baseTokens: 100_000, autoCompactTriggerTokens: 90_000, source: 'user_override' },
        emitTelemetry: () => {},
      })
    }
    const small = prepare('Short field.', true)
    expect(prepare('Long private definition. '.repeat(2000), true).liveToolsSchemaTokenEstimate).toBe(small.liveToolsSchemaTokenEstimate)
    expect(small.liveToolsSchemaTokenEstimate).toBeGreaterThan(0)
    expect(prepare('Long private definition. '.repeat(2000), false).liveToolsSchemaTokenEstimate)
      .toBe(prepare('Short field.', false).liveToolsSchemaTokenEstimate)
    for (const scripts of [true, false]) {
      const catalog = prepare('Short field.', scripts, 'generate_image').liveToolsSchemaTokenEstimate
      expect(catalog).toBeGreaterThan(0)
      expect(prepare('Long image parameter description. '.repeat(2000), scripts, 'generate_image').liveToolsSchemaTokenEstimate).toBe(catalog)
    }

    const overWindow = Array.from({ length: 11 }, (_, index) => ({
      role: index % 2 === 0 ? 'user' as const : 'assistant' as const,
      content: `${index}:${'x'.repeat(2_000)}`,
    }))
    const emitTelemetry = vi.fn()
    const prepared = prepareHarnessCoreChatDispatchContext({
      params: { sessionId: 'core-owner-session', content: 'current user', backendType: 'native_agent', apiProvider: 'anthropic', model: 'claude-core-owner-test' },
      messages: overWindow,
      systemPrompt: '',
      providerAllowedTools: [],
      capabilityEntries: [],
      compiledRuntimeToolSurface: {
        schemaVersion: RUNTIME_TOOL_SURFACE_COMPILER_SCHEMA_VERSION,
        source: 'test',
        generatedAt: '2026-08-30T00:00:00.000Z',
        toolsSourceEnabled: false,
        allowedTools: [],
        capabilityEntries: [],
        visibleToolNames: [],
        executableToolNames: [],
      },
      mainContextWindowCapability: { status: 'known', tokens: 1_000, baseTokens: 1_000, autoCompactTriggerTokens: 800, source: 'user_override' },
      configuredMaxOutputTokens: 4_096,
      apiProviderConfig: { provider: 'anthropic', model: 'claude-core-owner-test', apiKey: 'test-key', maxTokens: 4_096 },
      emitTelemetry,
    })
    expect(prepared.runtimeContextBudget.estimatedPromptTokens).toBeGreaterThan(1_000)
    expect(prepared.runtimeContextBudget).not.toHaveProperty('replacementEnabled')
    expect(prepared.runtimeContextBudget.contextWindowTokens).toBe(1_000)
    expect(prepared.dispatchContextBudget.maxOutputTokens).toBe(4_096)
    expect(prepared.resolveDispatchContextBudget(overWindow).maxOutputTokens).toBe(4_096)
    expect(emitTelemetry).not.toHaveBeenCalled()
  })
})

describe('chat dispatch provider payload signature, cache usage, and attribution', () => {
  const sessionId = 'chat-dispatch-provider-payload-signature-test'
  const observeChatDispatchProviderWirePayloadSignature = (input: Parameters<typeof observeWireSample>[0]) => observeWireSample(input).firstDiff

  const payload = (overrides: Partial<ChatDispatchProviderPayloadSignatureInput> = {}): ChatDispatchProviderPayloadSignatureInput => ({
    sessionId,
    messages: [{ role: 'user', content: 'hello' }],
    systemPrompt: 'system',
    allowedTools: ['read_file'],
    capabilityEntries: [],
    turnIntent: 'generic_chat',
    ...overrides,
  })

  afterEach(() => {
    clearChatDispatchProviderPayloadSignature(sessionId)
    clearChatDispatchProviderPayloadSignature('inspect-only')
    for (let index = 0; index < 10; index += 1) {
      clearChatDispatchProviderPayloadSignature(`payload-lru-${index}`)
      clearChatDispatchProviderPayloadSignature(`wire-lru-${index}`)
    }
  })

  it('never commits a preview or its usage to the main baseline, even with identical cache keys', () => {
    const input = (system: string, messages: string[]) => ({
      sessionId: 'inspect-only',
      manifest: buildProviderRequestManifest({
        protocol: 'openai-responses',
        operation: 'responses.create',
        system,
        messages,
        tools: [],
        wireRequest: { input: messages, prompt_cache_key: 'same' },
      }),
    })
    const first = input('original', ['one'])
    expect(previewWireSample(first).compareUsage().previousWireRequestObserved).toBe(false)
    observeWireSample(first).compareUsage({ requestSequence: 1, startedAt: 50, inputTokens: 301 })
    for (const phase of ['success', 'failed', 'cancelled']) {
      expect(previewWireSample(input(phase, ['one'])).firstDiff?.firstDifferentSection).toBe('system')
      previewWireSample(input('original', ['one', phase])).compareUsage({ requestSequence: 1, startedAt: 60, inputTokens: 700 })
    }
    const next = observeWireSample(input('original', ['one', 'two']))
    expect(next.firstDiff?.messagePrefixStatus).toBe('append_only')
    expect(next.compareUsage({ requestSequence: 1, startedAt: 80 })).toMatchObject({ previousRouteInputTokens: 301, previousRouteRequestIntervalMs: 30 })
  })

  it('pairs cache reads with the selected tier on the same route even with a pinned wire effort', () => {
    const sample = (tier: 'mid' | 'high', model = 'gpt-6.1-terra') => observeWireSample({
      sessionId,
      providerOptions: { model, apiProvider: 'openai', turnIntent: 'generic_chat',
        reasoningConfig: createReasoningRuntimeConfig({ apiProvider: 'openai', model, tier }) },
      manifest: buildProviderRequestManifest({
        protocol: 'openai-responses', operation: 'responses.create', messages: ['one'], tools: [],
        wireRequest: { input: ['one'], reasoning: { effort: 'medium' } },
      }),
    })
    const receipt = { requestSequence: 1, inputTokens: 4000, cacheMeasuredInputTokens: 3000, cacheReadInputTokens: 0 }
    expect(sample('mid').compareUsage(receipt, 6000).reasoningTierChange).toBeUndefined()
    expect(sample('high', 'gpt-6.3-astra').compareUsage(receipt).reasoningTierChange).toBeUndefined()
    const change = sample('high').compareUsage({ requestSequence: 1, inputTokens: 5000, cacheReadInputTokens: 4800 })
    expect(change.wireOptionsChanged).toBe(false)
    expect(change.reasoningTierChange).toEqual({ from: 'mid', to: 'high',
      previousCacheMeasuredInputTokens: 3000, previousCacheReadInputTokens: 0 })
    const revised = sample('high')
    expect(revised.compareUsage(receipt).reasoningTierChange).toBeUndefined()
    revised.compareUsage({ ...receipt, inputTokens: 2000 })
    expect(sample('mid').compareUsage(receipt).reasoningTierChange).toEqual({ from: 'high', to: 'mid' })
    const clean = (value: unknown) => normalizeProviderMessageMetadata({ providerCacheAttribution: {
      source: 'chat_dispatch_provider_payload', reasoningTierChange: value,
    } })?.providerCacheAttribution?.reasoningTierChange
    expect(clean(change.reasoningTierChange)).toEqual(change.reasoningTierChange)
    expect(clean({ from: 'high', to: 'unknown' })).toBeUndefined()
    expect(clean({ from: 'mid', to: 'high', previousCacheMeasuredInputTokens: 1, previousCacheReadInputTokens: 2 }))
      .toEqual({ from: 'mid', to: 'high' })
  })

  it('attributes options independently of appended history and joins usage to the previous request on the same route', () => {
    const sample = (model: string, history: string[], options: Record<string, unknown>) => observeWireSample({
      sessionId,
      providerOptions: { model, turnIntent: 'generic_chat' },
      manifest: buildProviderRequestManifest({
        protocol: 'openai-responses',
        operation: 'responses.create',
        messages: history,
        tools: [],
        wireRequest: { input: history, ...options },
      }),
    })
    const first = sample('a', ['one'], { reasoning: { effort: 'low' }, prompt_cache_key: 'a' })
    expect(first.compareUsage({ requestSequence: 1, startedAt: 100, inputTokens: 1000 })).toEqual({ previousWireRequestObserved: false })
    sample('b', ['other'], {}).compareUsage({ requestSequence: 1, startedAt: 150, inputTokens: 8000 })
    const next = sample('a', ['one', 'two'], { reasoning: { effort: 'high' }, prompt_cache_key: 'b', 'private-extension': 'private-value' })
    expect(next.firstDiff).toMatchObject({ firstDifferentSection: 'messages', messagePrefixStatus: 'append_only' })
    expect(next.compareUsage({ requestSequence: 2, startedAt: 340, inputTokens: 1200, cacheReadInputTokens: 950 })).toEqual({
      previousWireRequestObserved: true,
      changedWireOptionKeys: ['other', 'reasoning'],
      wireOptionsChanged: true,
      promptCacheKeyChanged: true,
      previousRouteRequestIntervalMs: 240,
      previousRouteInputTokens: 1000,
      unreusedPreviousInputTokens: 50,
    })
    const noUsage = sample('a', ['one', 'two'], { prompt_cache_key: 'b' })
    expect(noUsage.firstDiff?.firstDifferentSection).toBe('provider_options')
    expect(noUsage.compareUsage()).toEqual({
      previousWireRequestObserved: true,
      changedWireOptionKeys: ['other', 'reasoning'],
      wireOptionsChanged: true,
      promptCacheKeyChanged: false,
    })
    const last = sample('a', ['one', 'two', 'three'], { prompt_cache_key: 'b' })
    expect(last.compareUsage({ requestSequence: 4, startedAt: 900, inputTokens: 1700, cacheReadInputTokens: 0 })).toEqual({
      previousWireRequestObserved: true,
      changedWireOptionKeys: [],
      wireOptionsChanged: false,
      promptCacheKeyChanged: false,
    })

    const multiHop = sample('c', ['m1'], { serviceTier: 'STANDARD' })
    multiHop.compareUsage({ requestSequence: 1, startedAt: 1000, inputTokens: 22000 }, 10000)
    const afterMultiHop = sample('c', ['m1', 'm2'], { serviceTier: 'PRIORITY' })
    expect(afterMultiHop.compareUsage({ requestSequence: 2, startedAt: 1200, inputTokens: 12000, cacheReadInputTokens: 9800 }, 12000)).toMatchObject({
      changedWireOptionKeys: ['serviceTier'],
      previousRouteInputTokens: 10000,
      unreusedPreviousInputTokens: 200,
    })
  })

  it('compares interleaved wire requests by model/provider and forgets state when session is cleared', () => {
    const observe = (provider: string, model: string, tool: string, messages: string[]) =>
      observeChatDispatchProviderWirePayloadSignature({
        sessionId,
        providerOptions: { apiProvider: provider, model, turnIntent: 'generic_chat' },
        manifest: buildProviderRequestManifest({
          protocol: 'openai-responses',
          operation: 'chat_stream',
          system: 'policy',
          tools: [{ type: 'function', name: tool }],
          messages: messages.map((content) => ({ role: 'user', content })),
        }),
      })
    expect(observe('openai-codex', 'sol', 'plan', ['task'])).toBeUndefined()
    expect(observe('openai-codex', 'luna', 'write', ['task', 'plan'])).toBeUndefined()
    expect(observe('openai', 'sol', 'another-tool', ['other'])).toBeUndefined()
    expect(observe('openai-codex', 'sol', 'plan', ['task', 'next'])).toMatchObject({ messagePrefixStatus: 'append_only' })
    expect(observe('openai-codex', 'luna', 'edit', ['task', 'plan'])).toMatchObject({ firstDifferentSection: 'tools' })
    clearChatDispatchProviderPayloadSignature(sessionId)
    expect(observe('openai-codex', 'sol', 'plan', ['fresh'])).toBeUndefined()
    expect(observe('openai-codex', 'luna', 'write', ['fresh'])).toBeUndefined()
  })

  it('builds deterministic manifests, reports changed sections, and tracks append-only vs rewritten history including post-compaction', () => {
    const messages = [{
      role: 'assistant' as const,
      content: 'working',
      toolCalls: [{ id: 'call-1', name: 'read', arguments: { path: 'README.md' }, status: 'completed' as const, result: 'ok' }],
    }, {
      role: 'user' as const,
      content: 'continue',
    }]
    const manifest = buildChatDispatchProviderPayloadManifest({ messages })
    const legacySerialized = stableJson(messages)
    expect(manifest).toMatchObject({ messageCount: 2, toolCallCount: 1, serializedMessageChars: legacySerialized.length })
    expect(manifest.messagesHash).toBe(`sha256:${createHash('sha256').update(legacySerialized).digest('hex')}`)

    expect(observeChatDispatchProviderPayloadSignature(payload())).toBeUndefined()
    expect(observeChatDispatchProviderPayloadSignature(payload())).toBeUndefined()
    expect(observeChatDispatchProviderPayloadSignature(payload({ systemPrompt: 'changed system' }))).toMatchObject({ firstDifferentSection: 'system' })
    expect(observeChatDispatchProviderPayloadSignature(payload({
      systemPrompt: 'changed system',
      messages: [{ role: 'assistant', content: 'changed message' }],
    }))).toMatchObject({ firstDifferentSection: 'messages', firstDifferentMessageIndex: 0, firstDifferentMessageRole: 'assistant' })
    expect(observeChatDispatchProviderPayloadSignature(payload({
      systemPrompt: 'changed system',
      messages: [{ role: 'assistant', content: 'changed message' }],
      model: 'changed-model',
    }))).toMatchObject({ firstDifferentSection: 'provider_options' })

    clearChatDispatchProviderPayloadSignature(sessionId)
    expect(observeChatDispatchProviderPayloadSignature(payload())).toBeUndefined()
    expect(observeChatDispatchProviderPayloadSignature(payload({
      messages: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'working' }],
    }))).toMatchObject({ firstDifferentSection: 'messages', firstDifferentMessageIndex: 1, messagePrefixStatus: 'append_only' })
    expect(observeChatDispatchProviderPayloadSignature(payload({
      messages: [{ role: 'user', content: 'rewritten hello' }, { role: 'assistant', content: 'working' }],
    }))).toMatchObject({ firstDifferentSection: 'messages', firstDifferentMessageIndex: 0, messagePrefixStatus: 'rewritten' })

    const compactedTurnMessages = [
      { role: 'user' as const, content: '[HongBaoShu context summary v2]\nstable synopsis' },
      { role: 'user' as const, content: '<runtime_context_hydration authority="host" version="2">\nstate\n</runtime_context_hydration>\ncurrent request' },
    ]
    expect(observeChatDispatchProviderPayloadSignature(payload({ messages: compactedTurnMessages }))).toMatchObject({ messagePrefixStatus: 'rewritten' })
    expect(observeChatDispatchProviderPayloadSignature(payload({
      messages: [...compactedTurnMessages, { role: 'assistant', content: 'post-compaction response' }, { role: 'user', content: 'next request' }],
    }))).toMatchObject({ firstDifferentSection: 'messages', firstDifferentMessageIndex: 2, messagePrefixStatus: 'append_only' })
  })

  it('attributes wire payload changes, tracks cursor deltas, and enforces an eight-session LRU', () => {
    const first = buildProviderRequestManifest({ protocol: 'openai-compatible', operation: 'chat_stream', system: 'system', tools: [{ type: 'function', function: { name: 'read_file' } }], messages: [{ role: 'user', content: 'hello' }] })
    const second = buildProviderRequestManifest({ protocol: 'openai-compatible', operation: 'chat_stream', system: 'system', tools: [{ type: 'function', function: { name: 'read_file' } }], messages: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'working' }] })
    const changedTools = buildProviderRequestManifest({ protocol: 'openai-compatible', operation: 'chat_stream', system: 'system', tools: [{ type: 'function', function: { name: 'write_file' } }], messages: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'working' }] })
    const providerOptions = { turnIntent: 'generic_chat' as const }
    expect(observeChatDispatchProviderWirePayloadSignature({ sessionId, manifest: first, providerOptions })).toBeUndefined()
    expect(observeChatDispatchProviderWirePayloadSignature({ sessionId, manifest: second, providerOptions })).toMatchObject({ firstDifferentSection: 'messages', messagePrefixStatus: 'append_only' })
    expect(observeChatDispatchProviderWirePayloadSignature({ sessionId, manifest: changedTools, providerOptions })).toMatchObject({ firstDifferentSection: 'tools' })
    expect(observeChatDispatchProviderWirePayloadSignature({ sessionId, manifest: changedTools, providerOptions: { turnIntent: 'tool_surface_diagnostic' } })).toMatchObject({ firstDifferentSection: 'provider_options' })

    clearChatDispatchProviderPayloadSignature(sessionId)
    const user = { type: 'user_input', content: [{ type: 'text', text: 'read files' }] }
    const call = { type: 'function_call', id: 'call-a', name: 'lookup' }
    const result = { type: 'function_result', call_id: 'call-a', result: ['ok'] }
    const interactionManifest = (msgs: unknown[], continuationHistory?: unknown[]) => buildProviderRequestManifest({
      protocol: 'google-interactions', operation: 'interactions.create', messages: msgs, continuationHistory,
    })
    expect(observeChatDispatchProviderWirePayloadSignature({ sessionId, manifest: interactionManifest([user]) })).toBeUndefined()
    const delta = interactionManifest([result], [user, call, result])
    expect(observeChatDispatchProviderWirePayloadSignature({ sessionId, manifest: delta })).toMatchObject({ messagePrefixStatus: 'append_only', firstDifferentMessageIndex: 1 })
    const appended = interactionManifest([user, call, result, { type: 'user_input', content: ['continue'] }])
    expect(observeChatDispatchProviderWirePayloadSignature({ sessionId, manifest: appended })).toMatchObject({ messagePrefixStatus: 'append_only', firstDifferentMessageIndex: 3 })
    const replay = interactionManifest([user, { ...call, name: 'other' }, result])
    expect(observeChatDispatchProviderWirePayloadSignature({ sessionId, manifest: replay })).toMatchObject({
      messagePrefixStatus: 'rewritten',
      firstDifferentMessageIndex: 1,
      firstDifferentMessageRole: 'function_call',
    })

    for (let index = 0; index < 8; index += 1) {
      expect(observeChatDispatchProviderPayloadSignature(payload({ sessionId: `payload-lru-${index}` }))).toBeUndefined()
    }
    expect(observeChatDispatchProviderPayloadSignature(payload({ sessionId: 'payload-lru-0' }))).toBeUndefined()
    observeChatDispatchProviderPayloadSignature(payload({ sessionId: 'payload-lru-8' }))
    expect(observeChatDispatchProviderPayloadSignature(payload({ sessionId: 'payload-lru-1', systemPrompt: 'evicted' }))).toBeUndefined()
    expect(observeChatDispatchProviderPayloadSignature(payload({ sessionId: 'payload-lru-0', systemPrompt: 'kept' }))).toMatchObject({ firstDifferentSection: 'system' })

    const baseWire = buildProviderRequestManifest({ protocol: 'openai-compatible', operation: 'chat_stream', system: 'system', tools: [], messages: [{ role: 'user', content: 'hello' }] })
    const changedWire = buildProviderRequestManifest({ protocol: 'openai-compatible', operation: 'chat_stream', system: 'changed', tools: [], messages: [{ role: 'user', content: 'hello' }] })
    for (let index = 0; index < 8; index += 1) observeChatDispatchProviderWirePayloadSignature({ sessionId: `wire-lru-${index}`, manifest: baseWire })
    observeChatDispatchProviderWirePayloadSignature({ sessionId: 'wire-lru-0', manifest: baseWire })
    observeChatDispatchProviderWirePayloadSignature({ sessionId: 'wire-lru-8', manifest: baseWire })
    expect(observeChatDispatchProviderWirePayloadSignature({ sessionId: 'wire-lru-1', manifest: changedWire })).toBeUndefined()
    expect(observeChatDispatchProviderWirePayloadSignature({ sessionId: 'wire-lru-0', manifest: changedWire })).toMatchObject({ firstDifferentSection: 'system' })
  })

  it('derives Provider cache usage ratios across reported, derived, Anthropic, empty, and overflow inputs', () => {
    expect(deriveChatDispatchProviderCacheUsage({
      providerStats: { inputTokens: 10_000, cachedInputTokens: 7_000, cacheMissInputTokens: 3_000 },
    })).toEqual({
      cacheMissInputTokens: 3_000,
      cacheMissInputTokensSource: 'provider_reported',
      cachedInputTokens: 7_000,
      inputTokens: 10_000,
      cacheMissRatio: 0.3,
      cacheReadRatio: 0.7,
    })

    expect(deriveChatDispatchProviderCacheUsage({
      providerUsage: {
        source: 'openai_compatible',
        scope: 'request',
        rawInputTokenSemantics: 'includes_cache_read_and_creation',
        rawOutputTokenSemantics: 'provider_defined',
        totalTokenSemantics: 'input_plus_output',
        inputTokens: 12_000,
        cacheReadInputTokens: 9_000,
      },
    })).toEqual({
      cacheMissInputTokens: 3_000,
      cacheMissInputTokensSource: 'derived_from_input_minus_cache_read',
      cachedInputTokens: 9_000,
      inputTokens: 12_000,
      cacheMissRatio: 0.25,
      cacheReadRatio: 0.75,
    })

    expect(deriveChatDispatchProviderCacheUsage({
      providerUsage: {
        source: 'anthropic_messages',
        scope: 'request',
        rawInputTokenSemantics: 'excludes_cache_read_and_creation',
        rawOutputTokenSemantics: 'provider_defined',
        totalTokenSemantics: 'disjoint_prompt_buckets_plus_output',
        inputTokens: 10_000,
        cacheReadInputTokens: 6_000,
        cacheCreationInputTokens: 2_000,
      },
    })).toEqual({
      cacheMissInputTokens: 4_000,
      cacheMissInputTokensSource: 'derived_from_input_minus_cache_read',
      cachedInputTokens: 6_000,
      cacheCreationInputTokens: 2_000,
      inputTokens: 10_000,
      cacheMissRatio: 0.4,
      cacheReadRatio: 0.6,
    })

    expect(deriveChatDispatchProviderCacheUsage({ providerStats: { inputTokens: 4_000 } })).toBeUndefined()
    expect(deriveChatDispatchProviderCacheUsage({ providerStats: { inputTokens: 4_000, cachedInputTokens: 5_000 } })).toEqual({
      cachedInputTokens: 5_000,
      inputTokens: 4_000,
    })
  })

  it('maps manifest protocols, retains per-request cache attribution, binds Host reasoning defaults, and marks authoritative usage accounting', () => {
    expect(resolveProviderDispatchRecordSourceFromManifestProtocol('openai-codex-responses')).toBe('openai_responses')
    expect(resolveProviderDispatchRecordSourceFromManifestProtocol('openai-responses')).toBe('openai_responses')
    expect(resolveProviderDispatchRecordSourceFromManifestProtocol('openai-compatible')).toBe('openai_compatible')
    const googleSource = resolveProviderDispatchRecordSourceFromManifestProtocol('google-interactions')
    expect(normalizeProviderMessageMetadata({ providerDispatchRecord: { source: googleSource, stage: 'request', operation: 'interactions.create' } })?.providerDispatchRecord?.source)
      .toBe('google_interactions')

    const { mirrorSnapshot } = buildChatDispatchSystemPromptEnvelope({ 'agent-preset': 'PRIVATE SYSTEM TEXT' })
    const usage = (sequence: number, read: number): ProviderMessageMetadata => ({
      providerUsage: {
        source: 'test',
        scope: 'request',
        requestSequence: sequence,
        rawInputTokenSemantics: 'provider_defined',
        rawOutputTokenSemantics: 'provider_defined',
        totalTokenSemantics: 'provider_reported',
        usageEventSemantics: 'final_snapshot',
        inputTokens: 1_000,
        cacheReadInputTokens: read,
        requests: [{ requestSequence: sequence, inputTokens: 1_000, cacheReadInputTokens: read }],
      },
    })
    const first = buildChatDispatchCacheAttributionMetadata(usage(1, 0), mirrorSnapshot, {
      firstDifferentSection: 'tools',
      previousSectionHash: 'sha256:before',
      currentSectionHash: 'sha256:after',
    }, { promptCacheKeyHash: `sha256:${'a'.repeat(64)}`, wireOptionsHash: `sha256:${'b'.repeat(64)}` })
    const next = buildChatDispatchCacheAttributionMetadata(usage(2, 950), mirrorSnapshot, {
      firstDifferentSection: 'messages',
      messagePrefixStatus: 'append_only',
      previousSectionHash: 'sha256:messages-before',
      currentSectionHash: 'sha256:messages-after',
    }, { promptCacheKeyHash: `sha256:${'c'.repeat(64)}`, wireOptionsHash: `sha256:${'b'.repeat(64)}` })
    const persisted = normalizeProviderMessageMetadata(JSON.parse(JSON.stringify(mergeProviderMessageMetadata(first, next))))
    expect(persisted?.providerUsage?.requests).toMatchObject([
      { requestSequence: 1, cacheReadInputTokens: 0, cacheAttribution: { firstDifferentSection: 'tools' } },
      { requestSequence: 2, cacheReadInputTokens: 950, cacheAttribution: { messagePrefixStatus: 'append_only' } },
    ])
    expect(persisted?.providerCacheAttribution).toMatchObject({
      messagePrefixStatus: 'append_only',
      inputTokens: 2_000,
      cachedInputTokens: 950,
      cacheMissInputTokens: 1_050,
      cacheReadRatio: 0.475,
      cacheMissRatio: 0.525,
    })
    expect(JSON.stringify(persisted)).not.toContain('PRIVATE SYSTEM TEXT')

    const executionRoute = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: 'deepseek' })!
    const boundParams = bindMainOwnedReasoningRuntime({
      sessionId: 'session-main-reasoning',
      content: 'hello',
      thinkingTier: 'high',
      reasoningConfig: { tier: 'off' } as never,
      externalAgentConfig: { runtimeId: 'codex', reasoningLevel: 'max' },
    }, executionRoute, 'deepseek-reasoner')
    expect(boundParams.reasoningConfig).toMatchObject({ tier: 'high', enabled: true, requestShape: 'deepseek-reasoning-content' })
    expect(boundParams).not.toHaveProperty('externalAgentConfig')

    const identity = {
      provider: 'deepseek',
      backendType: 'direct_api',
      productRoute: 'direct_model',
      endpointFingerprint: 'sha256:test',
      model: 'deepseek-v4-flash',
      modelVersion: 'deepseek-v4-flash',
    }
    expect(buildProviderUsageContextAccounting({
      providerUsage: {
        source: 'openai_compatible',
        scope: 'request',
        provider: 'deepseek',
        model: 'deepseek-v4-flash',
        rawInputTokenSemantics: 'includes_cache_read_and_creation',
        rawOutputTokenSemantics: 'includes_reasoning',
        totalTokenSemantics: 'input_plus_output',
        liveContextTokens: 12_345,
        liveContextSemantics: 'current_request_input',
      },
    }, {
      sessionId: 'session-usage',
      requestId: 'request-usage',
      content: 'hello',
      apiProvider: 'deepseek',
      backendType: 'direct_api',
      model: 'deepseek-v4-flash',
    }, { status: 'known', tokens: 128_000, source: 'provider_catalog', identity }, 'whole_message')).toMatchObject({
      stage: 'usage',
      observedAt: expect.any(Number),
      anchorTokens: 12_345,
      tokenCountSource: 'provider_usage',
      contextWindowIdentity: identity,
    })
  })
})
