// SPDX-License-Identifier: MPL-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CHAT_CONTEXT_RESET_METADATA_KEY, type ChatContextResetResult } from '@shared/chat/chatContextReset'
import { isConversationContextMetadata } from '@shared/chat/conversationContext'
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import * as tokenEstimate from '@shared/runtime/context/providerTextTokenEstimate'
import type { RuntimeContextLedger } from '@shared/runtime/runtimeContextLedger'
import { createDefaultRuntimeContextPolicy } from '@shared/runtime/runtimeContextPolicy'
import { initialState, useWorkbenchStore } from '@/store'
import { createChatInputContextBudgetPreparer, estimateChatInputContextBudget, prepareChatInputContextBudget } from './chatInputContextBudget'
import { createConversationContext } from './conversationContext'
import { describeManualContextCompactionResult, runManualContextCompaction } from './manualContextCompaction'
import {
  __manualContextCompactionActivityTestHooks,
  beginManualContextCompactionActivity,
  finishManualContextCompactionActivity,
  getManualContextCompactionActivitySnapshot,
} from './manualContextCompactionActivity'
import { resetChatContext } from './resetChatContext'
import { readSessionContextDrawerRuntimeLedger } from './runtimeContextLedgerRead'
import { buildRuntimePolicyFromLedger, withRuntimePolicySource } from './sessionContextPolicy'

describe('chat input context budget estimation', () => {
  const identity = {
    provider: 'openai',
    backendType: 'native_agent',
    productRoute: 'openai',
    endpointFingerprint: 'ep_0000000000000001',
    model: 'model-a',
    modelVersion: 'model-a',
  }

  const model = {
    modelId: 'model-a',
    backendType: 'native_agent',
    providerId: 'openai',
    contextWindow: 8_192,
    advertisedContextWindow: 8_192,
    contextWindowStatus: 'known' as const,
    contextWindowSource: 'provider_catalog' as const,
    contextWindowIdentity: identity,
  }

  const runtimeContextBudget = {
    version: 1 as const,
    source: 'chat_handler' as const,
    contextWindowTokens: 8_192,
    contextWindowStatus: 'known' as const,
    contextWindowSource: 'provider_catalog' as const,
    contextWindowIdentity: identity,
    availableHistoryBudgetTokens: 4_000,
    overheadTokens: 4_192,
    estimatedHistoryTokens: 2_000,
    estimatedPromptTokens: 6_192,
    systemPromptTokenEstimate: 1_000,
    liveToolsSchemaTokenEstimate: 1_192,
    reasoningTier: 'mid' as const,
    toolSurfacePlanMode: false,
  }

  function assistant(meta: Record<string, unknown>, content = 'completed response'): ChatMessage {
    return { id: 'assistant-1', role: 'assistant', content, timestamp: 1, isComplete: true, meta }
  }

  function estimate(overrides: Partial<Parameters<typeof estimateChatInputContextBudget>[0]> = {}) {
    return estimateChatInputContextBudget({
      messages: [],
      draft: '',
      model,
      currentModelId: model.modelId,
      selectedBackendType: model.backendType,
      reasoningTier: 'mid',
      toolSurfacePlanMode: false,
      visibleHistoryComplete: true,
      label: 'Context',
      ...overrides,
    })
  }

  function compactedAssistant(input: {
    sequence?: number
    replacementTokens?: number
    createdAt?: string
    sourceMessageCount?: number
  } = {}): ChatMessage {
    return {
      ...assistant({
        runtimeContextBudget: { ...runtimeContextBudget, estimatedPromptTokens: 7_293 },
        contextAccounting: {
          source: 'chat_handler', stage: 'usage', anchorTokens: 7_189,
          requestId: 'request-before-compaction', model: model.modelId,
          backendType: model.backendType, contextWindowIdentity: identity,
          assistantDeltaCoverage: 'whole_message',
        },
        contextCompactionFold: {
          id: 'harness-core-context-compaction:checkpoint-1',
          trigger: 'manual', summary: 'Continue the current task.',
          createdAt: input.createdAt ?? '2026-09-05T10:00:00Z',
          replacementTokens: input.replacementTokens ?? 6_817,
          ...(input.sourceMessageCount === undefined ? {} : { sourceMessageCount: input.sourceMessageCount }),
        },
        contextCompactionTelemetry: { summaryUsage: { inputTokens: 7_513, outputTokens: 100 } },
      }, 'old assistant output '.repeat(1_000)),
      ...(input.sequence === undefined ? {} : { historySequence: input.sequence }),
    }
  }

  it('caches retained history across draft edits, stream updates, and model family switches', () => {
    let reads = 0
    const lazyMessage: ChatMessage = { id: 'history', role: 'user', get content() { reads += 1; return '保留的较长历史正文。'.repeat(2000) }, timestamp: 1, isComplete: true }
    const prepared = prepareChatInputContextBudget({ messages: [lazyMessage], model, currentModelId: model.modelId, selectedBackendType: model.backendType, reasoningTier: 'mid', toolSurfacePlanMode: false, visibleHistoryComplete: true, label: 'Context' })
    expect(reads).toBeGreaterThan(0)
    reads = 0
    const empty = prepared('')
    const first = prepared('继续')
    const second = prepared('继续检查完整行为')
    expect(reads).toBe(0)
    expect(first.visibleMessageTokens).toBeGreaterThan(empty.visibleMessageTokens)
    expect(second.estimatedProviderPromptTokens).toBeGreaterThan(first.estimatedProviderPromptTokens)
    expect(prepared('')).toEqual(empty)

    const prepare = createChatInputContextBudgetPreparer()
    const scan = vi.spyOn(tokenEstimate, 'estimateModelTextTokens')
    const user: ChatMessage = { id: 'user', role: 'user', content: '历史正文 🐈', timestamp: 1, isComplete: true }
    const reply = { ...assistant({}, '流式追加'), isComplete: false }
    const check = (messages: ChatMessage[]) => {
      const input = { messages, model, reasoningTier: 'mid' as const, toolSurfacePlanMode: false, visibleHistoryComplete: true, label: 'Context' }
      const expected = prepareChatInputContextBudget(input)('草稿')
      scan.mockClear()
      expect(prepare(input)('草稿')).toEqual(expected)
      return scan.mock.calls.map(([content]) => content)
    }
    try {
      expect(check([user, reply])).toContain(user.content)
      const completed = { ...reply, content: '流式追加完成', isComplete: true }
      expect(check([user, { ...completed, isComplete: false }])).not.toContain(user.content)
      expect(check([user, completed])).toContain(completed.content)
      const edited = { ...user, content: '同一条消息的新正文' }
      const scanned = check([edited, completed])
      expect(scanned).toContain(edited.content)
      expect(scanned).not.toContain(completed.content)
      expect(check([user, completed])).toContain(user.content)
    } finally {
      scan.mockRestore()
    }

    const familyPreparer = createChatInputContextBudgetPreparer()
    const familyMessages = [assistant({}, '中文😀')]
    for (const [modelId, expected] of [['gpt-6', 3], ['google/gemini-4-hydrogen', 6], ['anthropic/claude-opus-4', 1]] as const) {
      expect(familyPreparer({
        messages: familyMessages, model: { modelId }, currentModelId: modelId,
        reasoningTier: 'mid', toolSurfacePlanMode: false, visibleHistoryComplete: true, label: 'Context',
      })('').visibleMessageTokens).toBe(expected)
    }
  })

  it('applies changed windows to the next turn while preserving active turns, wire dispatch schemas, and usage floors', () => {
    const changed = {
      ...model, contextWindow: 475_000, advertisedContextWindow: 500_000, contextWindowSource: 'user_override' as const,
      contextWindowOptions: { defaultTokens: 272_000, selection: { mode: 'custom' as const, tokens: 500_000 } },
    }
    const baseMessages = [assistant({ runtimeContextBudget })]
    const idle = estimate({ model: changed, messages: baseMessages, generating: false })
    expect(idle.contextWindowTokens).toBe(475_000)
    expect(idle.estimatedProviderPromptTokens).toBe(runtimeContextBudget.estimatedPromptTokens)
    expect(estimate({ model: changed, messages: baseMessages, generating: true }).contextWindowTokens).toBe(8_192)
    expect(estimate({
      model: { ...changed, contextWindow: undefined, contextWindowStatus: 'unknown' as const, contextWindowSource: 'unknown' as const, contextWindowOptions: { defaultTokens: 272_000, selection: { mode: 'maximum' as const } } },
      messages: baseMessages,
    }).contextWindowStatus).toBe('unknown')

    const wire = {
      source: 'openai_responses', stage: 'request', operation: 'responses.create', model: model.modelId,
      backendType: model.backendType, contextWindowIdentity: identity, systemPromptTokens: 6254,
      toolsSchemaTokens: 13234, visibleMessageTokens: 1516, estimatedPromptTokens: 21058,
    }
    const saved = assistant({
      runtimeContextBudget: { ...runtimeContextBudget, systemPromptTokenEstimate: 6437, liveToolsSchemaTokenEstimate: 2460 },
      contextAccounting: {
        source: 'chat_handler', stage: 'usage', requestId: 'same-request', model: model.modelId,
        backendType: model.backendType, contextWindowIdentity: identity, assistantDeltaCoverage: 'whole_message', anchorTokens: 16339,
      },
      providerDispatchRecord: wire,
    }, 'abcd')
    const corrected = estimate({ messages: [saved], draft: '下一轮' })
    expect(corrected).toMatchObject({ systemPromptTokens: 6254, liveToolsSchemaTokens: 13234, estimatedProviderPromptTokens: 16343, usageSource: 'provider_usage_with_estimated_delta' })
    expect(Object.fromEntries(corrected.breakdown.map(row => [row.category, row.tokens]))).toEqual({
      system: 4865, tools: 10295, otherMessages: 1179, conversation: 0, results: 0, summary: 0, additional: 4,
    })
    const noDraft = estimate({ messages: [saved] })
    expect(noDraft.breakdown.filter(row => row.category !== 'additional')).toEqual(corrected.breakdown.filter(row => row.category !== 'additional'))
    expect(noDraft.breakdown.find(row => row.category === 'additional')?.tokens).toBe(1)
    saved.meta = { ...saved.meta, providerDispatchRecord: { ...wire, contextWindowIdentity: { ...identity, endpointFingerprint: 'ep_other' } } }
    expect(estimate({ messages: [saved] }).liveToolsSchemaTokens).toBe(2460)

    for (const measured of [0, 200, 12_000]) {
      const toolLoop = assistant({
        runtimeContextBudget,
        contextAccounting: {
          source: 'chat_handler', stage: 'usage', requestId: 'tool-request', model: model.modelId,
          backendType: model.backendType, contextWindowIdentity: identity, assistantDeltaCoverage: 'unbounded_tool_loop', anchorTokens: measured,
        },
      }, 'Merged output across tool requests. '.repeat(100))
      const next: ChatMessage = { id: 'next', role: 'user', content: 'abcd', timestamp: 2, isComplete: true }
      const floored = estimate({ messages: [toolLoop, next], draft: 'abcdefgh' })
      expect(floored.estimatedProviderPromptTokens).toBe(measured + 3)
      expect(floored.usageSource).toBe('provider_usage_floor')
      expect(floored.breakdown.find(row => row.category === 'additional')?.tokens).toBe(3)
      expect(floored.breakdown.reduce((sum, row) => sum + row.tokens, 0)).toBe(measured + 3)
    }

    const legacy = assistant({
      runtimeContextBudget: { ...runtimeContextBudget, systemPromptTokenEstimate: 0, liveToolsSchemaTokenEstimate: 0, estimatedHistoryTokens: 0 },
      contextAccounting: { source: 'chat_handler', stage: 'usage', requestId: 'legacy', model: model.modelId, backendType: model.backendType, contextWindowIdentity: identity, anchorTokens: 11 },
    }, '')
    const legacyResult = estimate({ messages: [legacy], draft: 'abcd' })
    expect(legacyResult.estimatedProviderPromptTokens).toBe(12)
    expect(legacyResult.breakdown).toEqual([{ category: 'input', tokens: 11 }, { category: 'additional', tokens: 1 }])

    const common = { model: model.modelId, backendType: model.backendType, contextWindowIdentity: identity, stage: 'request' }
    const preUsage = assistant({
      runtimeContextBudget,
      contextAccounting: { ...common, source: 'chat_handler', estimatedPromptTokens: 4000 },
      providerDispatchRecord: { ...common, source: 'openai_responses', estimatedPromptTokens: 300, systemPromptTokens: 100, toolsSchemaTokens: 120, visibleMessageTokens: 80 },
    }, '')
    expect(estimate({ messages: [preUsage], draft: 'abcd' })).toMatchObject({ estimatedProviderPromptTokens: 301, usageSource: 'estimated' })
  })

  it('respects tool-only checkpoints, context resets, and repeated compaction boundaries', () => {
    const previous = compactedAssistant({ sequence: 3, sourceMessageCount: 3, replacementTokens: 100 })
    const fold = previous.meta!.contextCompactionFold as Record<string, unknown>
    previous.meta = { ...previous.meta, contextCompactionFold: { ...fold, sourceProjection: 'tool_results' } }
    previous.toolCalls = [{ id: 'tool-result', name: 'read_file', status: 'completed', arguments: { path: 'a.txt' }, result: 'covered tool output '.repeat(3000) }]
    previous.content = 'Exact assistant conversation remains.'
    const user: ChatMessage = { id: 'user-1', historySequence: 1, role: 'user', content: 'Exact user instruction remains.', timestamp: 0, isComplete: true }
    const toolOnly = estimate({ messages: [user, previous] })
    expect(toolOnly.estimatedProviderPromptTokens).toBe(100)
    expect(toolOnly.visibleMessageTokens).toBeGreaterThan(0)
    expect(toolOnly.nativeToolResultTokens).toBeLessThan(500)
    expect(previous.toolCalls[0].result).toContain('covered tool output '.repeat(3000))

    const cleared = {
      ...assistant({
        runtimeContextBudget,
        [CHAT_CONTEXT_RESET_METADATA_KEY]: {
          version: 1, requestId: 'clear', checkpointId: 'clear-point', boundaryMessageId: 'assistant-1',
          anchorMessageId: 'assistant-1', boundaryHistorySequence: 2, sourceMessageCount: 2, createdAt: 2,
        },
      }, 'old context '.repeat(2000)),
      historySequence: 2,
    }
    const next = { id: 'next-user', role: 'user' as const, content: 'new task', timestamp: 3, isComplete: true, historySequence: 3 }
    const resetMessages = [cleared, next]
    const snapshot = structuredClone(resetMessages)
    expect(estimate({ messages: resetMessages, draft: 'continue' })).toEqual(estimate({ messages: [next], draft: 'continue' }))
    expect(resetMessages).toEqual(snapshot)

    for (const visibleHistoryComplete of [true, false]) {
      const messages = [compactedAssistant({ sequence: 2, sourceMessageCount: 2 })]
      const result = estimate({ messages, visibleHistoryComplete })
      expect(result).toMatchObject({
        estimatedProviderPromptTokens: 6_817,
        usageSource: 'estimated',
        systemPromptTokens: runtimeContextBudget.systemPromptTokenEstimate,
        liveToolsSchemaTokens: runtimeContextBudget.liveToolsSchemaTokenEstimate,
        visibleMessageTokens: 0,
      })
      expect(result.compactionSummaryTokens).toBeGreaterThan(0)
      expect(estimate({ messages, draft: 'next task' }).estimatedProviderPromptTokens).toBeGreaterThan(6_817)
    }

    const first = compactedAssistant({ sequence: 2, sourceMessageCount: 2 })
    const second = { ...compactedAssistant({ sequence: 4, sourceMessageCount: 5, replacementTokens: 6_843, createdAt: '2026-09-05T10:05:00Z' }), id: 'assistant-2' }
    const coveredUser: ChatMessage = { id: 'user-covered', role: 'user', content: 'also covered '.repeat(1_000), historySequence: 5, timestamp: 2, isComplete: true }
    expect(estimate({ messages: [first, second, coveredUser] }).estimatedProviderPromptTokens).toBe(6_843)
    expect(estimate({ messages: [compactedAssistant()] })).toMatchObject({ estimatedProviderPromptTokens: 6_817, usageSource: 'estimated' })

    const later = {
      ...assistant({
        runtimeContextBudget: { ...runtimeContextBudget, estimatedPromptTokens: 6_900 },
        contextAccounting: {
          source: 'chat_handler', stage: 'usage', anchorTokens: 7_000,
          requestId: 'request-after-compaction', model: model.modelId,
          observedAt: Date.parse('2026-09-05T10:01:00Z'),
          backendType: model.backendType, contextWindowIdentity: identity,
          assistantDeltaCoverage: 'whole_message',
        },
      }, 'done'),
      id: 'assistant-later', historySequence: 4, timestamp: Date.parse('2026-09-05T10:01:00Z'),
    }
    const postCompaction = estimate({ messages: [first, later] })
    expect(postCompaction.estimatedProviderPromptTokens).toBe(estimate({ messages: [later] }).estimatedProviderPromptTokens)
    expect(postCompaction.usageSource).toBe('provider_usage_with_estimated_delta')
    expect(postCompaction.estimatedProviderPromptTokens).toBeLessThan(7_100)
  })

  it('handles automatic compaction timestamps, pre-checkpoint accounting discard, and selection changes', () => {
    const live = compactedAssistant()
    ;(live.meta?.contextCompactionFold as Record<string, unknown>).trigger = 'auto_budget'
    ;(live.meta?.contextCompactionFold as Record<string, unknown>).sourceMessageCount = 12
    ;(live.meta?.contextAccounting as Record<string, unknown>).observedAt = Date.parse('2026-09-05T10:01:00Z')
    const liveResult = estimate({ messages: [live] })
    const withoutFold = estimate({ messages: [{ ...live, meta: { ...live.meta, contextCompactionFold: undefined } }] })
    expect(liveResult.estimatedProviderPromptTokens).toBe(withoutFold.estimatedProviderPromptTokens)
    expect(liveResult.usageSource).toBe('provider_usage_with_estimated_delta')

    for (const kind of ['old_observation', 'canonical_legacy_usage', 'canonical_legacy_request', 'late_terminal_legacy_usage'] as const) {
      const checkpoint = compactedAssistant({ sequence: 2, sourceMessageCount: 2 })
      ;(checkpoint.meta!.contextCompactionFold as Record<string, unknown>).trigger = 'auto_budget'
      const oldAccounting = {
        source: 'chat_handler', stage: kind === 'canonical_legacy_request' ? 'request' : 'usage',
        anchorTokens: 100_000, estimatedPromptTokens: 100_000,
        requestId: 'request-before-checkpoint', model: model.modelId,
        backendType: model.backendType, contextWindowIdentity: identity,
        assistantDeltaCoverage: 'whole_message',
        ...(kind === 'old_observation' ? { observedAt: Date.parse('2026-09-05T09:59:00Z') } : {}),
      }
      const retainedAssistant: ChatMessage = {
        ...assistant({ runtimeContextBudget: { ...runtimeContextBudget, estimatedPromptTokens: 100_000 }, contextAccounting: oldAccounting }, 'Retained recent assistant text.'),
        id: 'retained-assistant', historySequence: 4,
        timestamp: Date.parse(kind === 'canonical_legacy_usage' ? '2026-09-05T09:59:00Z' : '2026-09-05T10:01:00Z'),
      }
      const failedAssistant: ChatMessage = { id: 'failed-after-compaction', role: 'assistant', content: '', isComplete: true, historySequence: 6, timestamp: Date.parse('2026-09-05T10:02:00Z') }
      const result = estimate({ messages: [checkpoint, retainedAssistant, failedAssistant] })
      expect(result.estimatedProviderPromptTokens).toBeLessThan(100_000)
      expect(result.usageSource).toBe('estimated')
      expect(result.visibleMessageTokens).toBeGreaterThan(0)
      expect(result.compactionSummaryTokens).toBeGreaterThan(0)
      expect(result.runtimeContextBudget).toBeUndefined()
      expect(retainedAssistant.meta?.contextAccounting).toBe(oldAccounting)
    }

    const optimistic = compactedAssistant()
    ;(optimistic.meta!.contextCompactionFold as Record<string, unknown>).trigger = 'auto_budget'
    optimistic.timestamp = Date.parse('2026-09-05T10:01:00Z')
    expect(estimate({ messages: [optimistic] }).usageSource).toBe('estimated')

    const noCreatedAt = compactedAssistant()
    const noCreatedAtFold = noCreatedAt.meta!.contextCompactionFold as Record<string, unknown>
    noCreatedAtFold.trigger = 'auto_budget'
    delete noCreatedAtFold.createdAt
    ;(noCreatedAt.meta!.contextAccounting as Record<string, unknown>).observedAt = Date.parse('2026-09-05T10:01:00Z')
    expect(estimate({ messages: [noCreatedAt] }).usageSource).toBe('estimated')

    for (const selection of [
      { reasoningTier: 'high' as const },
      { toolSurfacePlanMode: true },
      { model: { ...model, contextWindowIdentity: { ...identity, endpointFingerprint: 'ep_0000000000000002' } } },
      { model: { ...model, modelId: 'model-b', contextWindowIdentity: { ...identity, model: 'model-b', modelVersion: 'model-b' } }, currentModelId: 'model-b' },
    ]) {
      const result = estimate({ messages: [compactedAssistant()], ...selection })
      expect(result.estimatedProviderPromptTokens).toBeLessThan(6_817)
      expect(result.compactionSummaryTokens).toBeGreaterThan(0)
      expect(result.visibleMessageTokens).toBe(0)
      expect(result.usageSource).toBe('estimated')
    }
  })

  it.each([
    ['deepseek', 'deepseek-v4-flash-vision-exp', 1_024],
    ['xai', 'grok-future', 765],
    ['custom', 'future-vision', 1_844],
  ] as const)('uses %s image accounting in Renderer history and measured usage deltas', (provider, modelId, tokens) => {
    const imageModel = { ...model, providerId: provider, modelId, contextWindowIdentity: { ...identity, provider, model: modelId, modelVersion: modelId } }
    const imageMessage: ChatMessage = {
      id: 'user-image', role: 'user', content: '', timestamp: 2, isComplete: true,
      attachments: [{ type: 'image', name: 'image.png', mimeType: 'image/png', content: 'AA==' }],
    }
    const withoutAnchor = estimate({ messages: [imageMessage], model: imageModel, currentModelId: modelId })
    expect(withoutAnchor.estimatedProviderPromptTokens).toBe(tokens)
    expect(withoutAnchor.imageTokenEstimates?.[0]?.tokens).toBe(tokens)

    const anchor = assistant({
      runtimeContextBudget: { ...runtimeContextBudget, contextWindowIdentity: imageModel.contextWindowIdentity },
      contextAccounting: {
        source: 'chat_handler', stage: 'usage', anchorTokens: 7_000,
        requestId: 'request-1', model: modelId, backendType: model.backendType,
        contextWindowIdentity: imageModel.contextWindowIdentity, assistantDeltaCoverage: 'whole_message',
      },
    }, 'done')
    const withoutImage = estimate({ messages: [anchor], model: imageModel, currentModelId: modelId })
    const withImage = estimate({ messages: [anchor, imageMessage], model: imageModel, currentModelId: modelId })
    expect(withImage.estimatedProviderPromptTokens - withoutImage.estimatedProviderPromptTokens).toBe(tokens)
    expect(withImage.usageSource).toBe('provider_usage_with_estimated_delta')
  })

  it('reconciles partial pages, request/usage anchors, selection invalidation, and Vertex capacity recovery', () => {
    const baseMessages = [assistant({ runtimeContextBudget })]
    const withoutDraft = estimate({ messages: baseMessages, visibleHistoryComplete: false })
    const withDraft = estimate({ messages: baseMessages, draft: 'new user request '.repeat(40), visibleHistoryComplete: false })
    expect(withoutDraft.estimatedProviderPromptTokens).toBe(runtimeContextBudget.estimatedPromptTokens)
    expect(withDraft.estimatedProviderPromptTokens).toBeGreaterThan(withoutDraft.estimatedProviderPromptTokens)
    expect(withDraft.contextWindowStatus).toBe('known')
    expect(withDraft.runtimeContextBudget).toMatchObject({ estimatedPromptTokens: 6_192 })

    for (const [contextAccounting, expectedUsageSource] of [
      [{ source: 'chat_handler', stage: 'request', estimatedPromptTokens: runtimeContextBudget.estimatedPromptTokens, requestId: 'request-1', model: model.modelId, backendType: model.backendType, contextWindowIdentity: identity }, 'estimated'] as const,
      [{ source: 'chat_handler', stage: 'usage', anchorTokens: 7_000, requestId: 'request-1', model: model.modelId, backendType: model.backendType, contextWindowIdentity: identity, assistantDeltaCoverage: 'whole_message' }, 'provider_usage_with_estimated_delta'] as const,
    ]) {
      const anchored = [assistant({ runtimeContextBudget, contextAccounting }, 'assistant output '.repeat(80))]
      const base = estimate({ messages: anchored, visibleHistoryComplete: false })
      const drafted = estimate({ messages: anchored, draft: 'follow-up request '.repeat(40), visibleHistoryComplete: false })
      expect(base.estimatedProviderPromptTokens).toBeGreaterThan(contextAccounting.stage === 'usage' ? contextAccounting.anchorTokens : runtimeContextBudget.estimatedPromptTokens)
      expect(drafted.estimatedProviderPromptTokens).toBeGreaterThan(base.estimatedProviderPromptTokens)
      expect(drafted.usageSource).toBe(expectedUsageSource)
    }

    const partialNoSnapshot = estimate({
      messages: [{ id: 'user-1', role: 'user', content: 'visible tail '.repeat(20), timestamp: 1, isComplete: true }],
      visibleHistoryComplete: false,
    })
    expect(partialNoSnapshot).toMatchObject({ contextWindowStatus: 'unknown', contextWindowTokens: 0 })
    expect(partialNoSnapshot.runtimeContextBudget).toBeUndefined()
    expect(partialNoSnapshot.estimatedProviderPromptTokens).toBeGreaterThan(0)

    const completeNoSnapshot = estimate({
      messages: [{ id: 'user-1', role: 'user', content: 'complete history', timestamp: 1, isComplete: true }],
      visibleHistoryComplete: true,
    })
    expect(completeNoSnapshot).toMatchObject({ contextWindowStatus: 'known', contextWindowTokens: 8_192, usageSource: 'estimated' })

    for (const selection of [
      { reasoningTier: 'high' as const },
      { toolSurfacePlanMode: true },
      { model: { ...model, contextWindowIdentity: { ...identity, endpointFingerprint: 'ep_0000000000000002' } } },
    ]) {
      const result = estimate({
        messages: [assistant({
          runtimeContextBudget,
          contextAccounting: { source: 'chat_handler', stage: 'usage', anchorTokens: 7_500, model: model.modelId, backendType: model.backendType, contextWindowIdentity: identity, assistantDeltaCoverage: 'whole_message' },
        })],
        visibleHistoryComplete: false,
        ...selection,
      })
      expect(result).toMatchObject({ usageSource: 'estimated', contextWindowStatus: 'unknown' })
      expect(result.runtimeContextBudget).toBeUndefined()
      expect(result.estimatedProviderPromptTokens).toBeLessThan(7_500)
    }

    const oldProjectIdentity = { provider: 'google-vertex', backendType: 'native_agent', productRoute: 'google-vertex', endpointFingerprint: 'ep_aaaaaaaaaaaaaaaa', model: 'google/gemini-4-argon', modelVersion: 'google/gemini-4-argon' }
    const refreshedVertexModel = {
      modelId: 'google/gemini-4-argon', backendType: 'native_agent', providerId: 'google-vertex',
      contextWindow: 996_147, advertisedContextWindow: 1_048_576, contextWindowStatus: 'known' as const, contextWindowSource: 'provider_metadata' as const,
      contextWindowOptions: { defaultTokens: 1_048_576, defaultEffectiveTokens: 996_147, maximumTokens: 1_048_576 },
      contextWindowIdentity: { provider: 'google-vertex', backendType: 'native_agent', productRoute: 'google-vertex', endpointFingerprint: 'ep_bbbbbbbbbbbbbbbb', model: 'google/gemini-4-argon', modelVersion: '001' },
    }
    const oldShortSession = estimate({
      model: refreshedVertexModel, currentModelId: 'google/gemini-4-argon', visibleHistoryComplete: true, reasoningTier: 'mid',
      messages: [assistant({ runtimeContextBudget: { ...runtimeContextBudget, contextWindowTokens: 0, contextWindowStatus: 'unknown', contextWindowSource: 'unknown', contextWindowIdentity: oldProjectIdentity, estimatedPromptTokens: 18_400 } })],
    })
    expect(oldShortSession).toMatchObject({ contextWindowStatus: 'known', contextWindowTokens: 996_147, estimatedProviderPromptTokens: 18_400 })

    const compactedTail = compactedAssistant({ sequence: 2_085, sourceMessageCount: 2_085, replacementTokens: 526_300 })
    compactedTail.meta = {
      ...compactedTail.meta,
      runtimeContextBudget: { ...runtimeContextBudget, contextWindowTokens: 0, contextWindowStatus: 'unknown', contextWindowSource: 'unknown', contextWindowIdentity: oldProjectIdentity },
      contextAccounting: { ...(compactedTail.meta?.contextAccounting as Record<string, unknown>), model: 'google/gemini-4-argon', contextWindowIdentity: oldProjectIdentity },
    }
    const paginatedCompacted = estimate({ model: refreshedVertexModel, currentModelId: 'google/gemini-4-argon', visibleHistoryComplete: false, reasoningTier: 'low', messages: [compactedTail] })
    expect(paginatedCompacted).toMatchObject({ contextWindowStatus: 'known', contextWindowTokens: 996_147 })
    expect(paginatedCompacted.compactionSummaryTokens).toBeGreaterThan(0)

    const maintainedCatalogIdentity = { provider: 'google-vertex', backendType: 'native_agent', productRoute: 'google-vertex', endpointFingerprint: 'ep_7cd4441284650b89', model: 'google/gemini-4-argon', modelVersion: '2026-10-13' }
    const paginatedOffPage = estimate({
      model: refreshedVertexModel, currentModelId: 'google/gemini-4-argon', visibleHistoryComplete: false, reasoningTier: 'low',
      messages: [assistant({
        runtimeContextBudget: { ...runtimeContextBudget, contextWindowTokens: 996_147, contextWindowStatus: 'known', contextWindowSource: 'maintained_catalog', contextWindowIdentity: maintainedCatalogIdentity, estimatedPromptTokens: 558_392, reasoningTier: 'low', toolSurfacePlanMode: false },
        contextAccounting: { source: 'chat_handler', stage: 'usage', anchorTokens: 641_488, requestId: 'req-ea0bc7ff', model: 'google/gemini-4-argon', backendType: 'native_agent', contextWindowIdentity: maintainedCatalogIdentity, assistantDeltaCoverage: 'unbounded_tool_loop' },
      })],
    })
    expect(paginatedOffPage).toMatchObject({ contextWindowStatus: 'known', contextWindowTokens: 996_147, estimatedProviderPromptTokens: 641_488, usageSource: 'provider_usage_floor' })

    const earlierManual = compactedAssistant({ sequence: 943, sourceMessageCount: 943, replacementTokens: 24_015 })
    const earlierIdentity = { ...maintainedCatalogIdentity, endpointFingerprint: 'ep_495721172f663016' }
    earlierManual.meta = {
      ...earlierManual.meta,
      runtimeContextBudget: { ...runtimeContextBudget, contextWindowTokens: 996_147, contextWindowStatus: 'known', contextWindowSource: 'maintained_catalog', contextWindowIdentity: earlierIdentity, reasoningTier: 'low', toolSurfacePlanMode: false },
      contextAccounting: { ...(earlierManual.meta?.contextAccounting as Record<string, unknown>), model: 'google/gemini-4-argon', contextWindowIdentity: earlierIdentity },
    }
    expect(estimate({ model: refreshedVertexModel, currentModelId: 'google/gemini-4-argon', visibleHistoryComplete: false, reasoningTier: 'low', messages: [earlierManual] }))
      .toMatchObject({ contextWindowStatus: 'known', contextWindowTokens: 996_147, estimatedProviderPromptTokens: 24_015 })
  })
})

describe('manual context compaction lifecycle and activity tracking', () => {
  beforeEach(() => {
    __manualContextCompactionActivityTestHooks.reset()
  })

  it('commits compaction, clears activity on settle or rejection, and maps result notices', async () => {
    let resolveRequest!: (value: { status: 'compacted'; sourceTokens: number; replacementTokens: number; savedTokens: number; checkpointId: string }) => void
    const request = vi.fn(() => new Promise<{ status: 'compacted'; sourceTokens: number; replacementTokens: number; savedTokens: number; checkpointId: string }>((resolve) => { resolveRequest = resolve }))
    const pending = runManualContextCompaction('session-1', request)
    let settled = false
    void pending.then(() => { settled = true })

    await Promise.resolve()
    expect(settled).toBe(false)
    expect(getManualContextCompactionActivitySnapshot().bySession['session-1']).toMatchObject({ sessionId: 'session-1' })
    expect(request).toHaveBeenCalledWith({ sessionId: 'session-1', mode: 'commit' })

    resolveRequest({ status: 'compacted', sourceTokens: 5_000, replacementTokens: 1_000, savedTokens: 4_000, checkpointId: 'checkpoint-1' })
    await expect(pending).resolves.toMatchObject({ status: 'compacted', checkpointId: 'checkpoint-1' })
    expect(getManualContextCompactionActivitySnapshot().bySession['session-1']).toBeUndefined()

    await expect(runManualContextCompaction('session-1', vi.fn().mockRejectedValue(new Error('bridge failed')))).rejects.toThrow('bridge failed')
    expect(getManualContextCompactionActivitySnapshot().bySession['session-1']).toBeUndefined()

    expect(describeManualContextCompactionResult({ status: 'compacted', sourceTokens: 5_000, replacementTokens: 1_000, savedTokens: 4_000, checkpointId: 'checkpoint-1' }))
      .toEqual({ type: 'success', messageKey: 'chatSlash.compactDone' })
    expect(describeManualContextCompactionResult({ status: 'not_viable', sourceTokens: 400, replacementTokens: 350, savedTokens: 50, reason: 'insufficient_savings' }))
      .toEqual({ type: 'warning', messageKey: 'chatSlash.compactNotViable', detail: 'insufficient_savings' })
    expect(describeManualContextCompactionResult({ status: 'failed', sourceTokens: 0, replacementTokens: 0, savedTokens: 0, reason: 'checkpoint_write_failed' }))
      .toEqual({ type: 'error', messageKey: 'chatSlash.compactFailed', detail: 'checkpoint_write_failed' })
  })

  it('tracks independent sessions and keeps the owning compaction activity across concurrent rejections', async () => {
    const first = beginManualContextCompactionActivity('session-1', 100)
    const second = beginManualContextCompactionActivity('session-2', 200)
    expect(getManualContextCompactionActivitySnapshot().bySession).toEqual({ 'session-1': first, 'session-2': second })
    const rejectedHandle = beginManualContextCompactionActivity('session-1', 200)
    expect(rejectedHandle).toEqual(first)
    expect(rejectedHandle).not.toBe(first)
    finishManualContextCompactionActivity(rejectedHandle)
    expect(getManualContextCompactionActivitySnapshot().bySession['session-1']).toBe(first)
    finishManualContextCompactionActivity(first)
    finishManualContextCompactionActivity(second)
    expect(getManualContextCompactionActivitySnapshot().bySession).toEqual({})

    let resolveOwner!: (result: { status: 'compacted'; sourceTokens: number; replacementTokens: number; savedTokens: number; checkpointId: string }) => void
    const ownerRun = runManualContextCompaction('session-1', () => new Promise((resolve) => { resolveOwner = resolve }))
    const ownerActivity = getManualContextCompactionActivitySnapshot().bySession['session-1']
    await expect(runManualContextCompaction('session-1', async () => ({
      status: 'failed', sourceTokens: 0, replacementTokens: 0, savedTokens: 0, reason: 'compaction_already_in_progress',
    }))).resolves.toMatchObject({ status: 'failed', reason: 'compaction_already_in_progress' })
    expect(getManualContextCompactionActivitySnapshot().bySession['session-1']).toBe(ownerActivity)
    resolveOwner({ status: 'compacted', sourceTokens: 5_000, replacementTokens: 1_000, savedTokens: 4_000, checkpointId: 'checkpoint-1' })
    await ownerRun
    expect(getManualContextCompactionActivitySnapshot().bySession['session-1']).toBeUndefined()
  })
})

describe('context reset, conversation metadata, runtime ledger reads, and session context policy', () => {
  afterEach(() => {
    useWorkbenchStore.setState(initialState)
    vi.unstubAllGlobals()
  })

  it('keeps loaded history intact when Host returns a latest-page context reset boundary', async () => {
    const sessionId = 'reset-renderer'
    const messages = Array.from({ length: 100 }, (_, index) => ({
      id: `message-${index}`, role: index % 2 ? 'assistant' as const : 'user' as const,
      content: `original ${index}`, timestamp: index + 1, historySequence: index + 1, isComplete: true,
    }))
    const reset = { version: 1 as const, requestId: 'reset', checkpointId: 'reset-point', boundaryMessageId: 'message-99', anchorMessageId: 'message-99', boundaryHistorySequence: 100, sourceMessageCount: 100, createdAt: 101 }
    const result: ChatContextResetResult = {
      ok: true,
      value: {
        sessionId, changed: true, contextReset: reset, historyRevision: 11, messageCount: 100,
        session: { id: sessionId, title: 'Same history', createdAt: 1, updatedAt: 101, messageCount: 100 },
        messagePage: {
          historyRevision: 11, hasMore: true, firstHistorySequence: 37, lastHistorySequence: 100,
          messages: messages.slice(-64).map((message) => (message.id === reset.anchorMessageId ? { ...message, meta: { [CHAT_CONTEXT_RESET_METADATA_KEY]: reset } } : message)),
        },
      },
    }
    const invoke = vi.fn(async () => result)
    vi.stubGlobal('window', { workbench: { resetChatSessionContext: invoke } })
    useWorkbenchStore.setState({
      ...initialState,
      currentSessionId: sessionId,
      messages,
      messagesBySession: { [sessionId]: messages },
      messageHistoryBySession: { [sessionId]: { hasMore: false, loading: false, oldestMessageId: messages[0].id, firstHistorySequence: 1, lastHistorySequence: 100, historyRevision: 10 } },
    })
    expect(await resetChatContext(sessionId)).toEqual(result)
    expect(invoke).toHaveBeenCalledWith({ sessionId, requestId: expect.any(String), expectedHistoryRevision: 10 })
    expect(useWorkbenchStore.getState().messages.map((message) => message.content)).toEqual(messages.map((message) => message.content))
    expect(useWorkbenchStore.getState().messages.at(-1)?.meta?.[CHAT_CONTEXT_RESET_METADATA_KEY]).toEqual(reset)
    expect(useWorkbenchStore.getState().messageHistoryBySession[sessionId]).toMatchObject({ hasMore: false, firstHistorySequence: 1, historyRevision: 11 })
  })

  it('validates conversation context metadata, strict runtime ledger reads, and session context policy normalization', async () => {
    expect(isConversationContextMetadata(createConversationContext({
      channel: 'general.chat', surface: 'full-chat', now: '2026-08-01T00:00:00.000Z',
    }))).toBe(true)

    const createLedger = (sessionId = 'session-1'): RuntimeContextLedger => ({
      version: 1, detailLevel: 'summary', generatedAt: '2026-08-30T00:00:00.000Z',
      session: { id: sessionId, title: 'Session', messageCount: 0 },
      workspace: { path: null }, route: { backendType: null, apiProvider: null, model: null },
      contextPolicy: { profileId: null, profileName: null, scope: 'profile', globalTokenBudget: 8_000, activeSources: [], sources: [], updatedAt: null },
      stats: { estimatedTotalTokens: 0, contextScopeTokens: 0, promptAppendTokens: 0, promptBlockTokens: 0, documentTokens: 0, historyTokens: 0, historyMessages: 0 },
      prompt: { profileId: null, profileName: null, libraryAccessEnabled: true, resolvedPromptModuleIds: [], unresolvedPromptModuleIds: [], disabledPromptModuleIds: [], hashes: null, blocks: [], chatDispatchSystemPromptMirror: null, providerTurnSettlementProjection: null },
      documents: { manifestPath: null, pinned: [], excluded: [] },
      plan: { includedInContextScope: false, assignedPlanId: null, assignedStepId: null, sessionPlan: null, globalPlan: null, scope: null },
      tools: {
        requestSnapshot: null, allowedTools: [],
        compiledSurface: { schemaVersion: 'runtime-tools.v1', source: 'runtime-context-ledger', toolsSourceEnabled: false, visible: 0, executable: 0, visibleToolNames: [], executableToolNames: [] },
        commandSurface: null, toolScopes: [], mcpServers: [],
        capabilitySummary: { total: 0, availability: { ready: 0, unavailable: 0 }, risk: {} },
        capabilities: [], channels: [],
      },
    })
    const readLedger = vi.fn(async () => createLedger())
    await expect(readSessionContextDrawerRuntimeLedger({ sessionId: 'session-1', detailLevel: 'summary', readLedger })).resolves.toEqual(createLedger())
    expect(readLedger).toHaveBeenCalledWith({ sessionId: 'session-1', detailLevel: 'summary' })
    await expect(readSessionContextDrawerRuntimeLedger({ sessionId: 'session-1', detailLevel: 'summary', readLedger: vi.fn(async () => createLedger('session-2')) })).rejects.toThrow('invalid runtime context ledger')
    const ledger = createLedger()
    const { backendType: _dropped, ...routeWithoutBackend } = ledger.route
    await expect(readSessionContextDrawerRuntimeLedger({ sessionId: 'session-1', detailLevel: 'summary', readLedger: vi.fn(async () => ({ ...ledger, route: routeWithoutBackend })) })).rejects.toThrow('invalid runtime context ledger')

    const defaults = createDefaultRuntimeContextPolicy()
    expect(buildRuntimePolicyFromLedger(null)).toEqual(defaults)
    expect(buildRuntimePolicyFromLedger({ contextPolicy: { globalTokenBudget: 12_345, sources: defaults.sources, updatedAt: '2026-08-02T00:00:00.000Z' } }))
      .toMatchObject({ globalTokenBudget: 12_345, updatedAt: '2026-08-02T00:00:00.000Z', sources: defaults.sources })

    for (const strategy of ['auto', 'conservative', 'aggressive']) {
      const compaction = {
        enabled: false, strategy, triggerRatio: 0.7, summaryPrompt: 'Keep user corrections.',
        summaryModel: { backendType: 'native_agent', apiProvider: 'fixture', model: 'summary' },
        summaryReasoning: 'low' as const, future: { keep: true },
      }
      const normalized = buildRuntimePolicyFromLedger({ contextPolicy: { ...defaults, compaction } })
      const expected = { ...compaction } as Record<string, unknown>
      delete expected.strategy
      delete expected.triggerRatio
      expect(normalized.compaction).toEqual(expected)
      expect(compaction.strategy).toBe(strategy)
    }

    const updated = withRuntimePolicySource(defaults, 'documents', (source) => ({ ...source, enabled: false }))
    expect(updated.sources.find((source) => source.id === 'documents')?.enabled).toBe(false)
  })
})
