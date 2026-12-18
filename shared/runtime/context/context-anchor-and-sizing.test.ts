// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'

import type { ChatMessage } from '../../chat/workbenchMessageProtocol'
import type { ContextWindowCapability } from '../../providers/modelCapabilities'
import { measureJsonSerializedChars } from '../jsonSerializedChars'
import type { RuntimeContextAuditExecutionRecord } from '../runtimeContextAudit'
import {
  formatRuntimeContextAuditExecutionRecordSummary,
  normalizeRuntimeContextAuditExecutionHistoryLimit,
  normalizeRuntimeContextAuditExecutionHistoryTimestamp,
  parseRuntimeContextAuditExecutionHistoryEntries,
  parseRuntimeContextAuditExecutionRecordJson,
  resolveRuntimeContextAuditExecutionHistoryRuntimeEventRefs,
} from '../runtimeContextAuditExecutionHistory'
import {
  estimateTextTokens,
  estimateUtf8Bytes,
  estimateUtf8Tokens,
  sliceTextToEstimatedTokenBudget,
} from '../tokenEstimate'
import {
  messageInvalidatesPriorProviderUsageAnchor,
  providerUsageMatchesContextWindowIdentity,
  providerVisibleRuntimeContextBudgetConflictsWithCapability,
  resolveProviderUsageAnchorTokens,
  resolveProviderVisibleContextAnchor,
  resolveProviderVisibleContextFixedOverhead,
  resolveProviderVisibleRuntimeContextBudget,
} from './providerVisibleContextAnchor'

describe('provider-visible context anchor and budget reconciliation', () => {
  const IDENTITY = { modelId: 'deepseek-chat', backendType: 'native_agent' }
  const ROUTE_IDENTITY = {
    provider: 'deepseek',
    backendType: 'native_agent',
    productRoute: 'deepseek',
    endpointFingerprint: 'ep_0000000000000001',
    model: IDENTITY.modelId,
    modelVersion: IDENTITY.modelId,
  }
  const FULL_IDENTITY = { ...IDENTITY, contextWindowIdentity: ROUTE_IDENTITY }

  function assistantMessage(
    id: string,
    meta?: Record<string, unknown>,
    overrides: Partial<ChatMessage> = {},
  ): ChatMessage {
    return {
      id,
      role: 'assistant',
      content: `assistant ${id}`,
      timestamp: 0,
      isComplete: true,
      ...(meta ? { meta } : {}),
      ...overrides,
    }
  }

  function userMessage(id: string): ChatMessage {
    return {
      id,
      role: 'user',
      content: `user ${id}`,
      timestamp: 0,
      isComplete: true,
    }
  }

  function usageAccounting(anchorTokens: number, identityComplete = true) {
    return {
      contextAccounting: {
        source: 'chat_handler',
        stage: 'usage',
        anchorTokens,
        ...(identityComplete
          ? {
              requestId: `req-${anchorTokens}`,
              model: IDENTITY.modelId,
              backendType: IDENTITY.backendType,
              contextWindowIdentity: ROUTE_IDENTITY,
              assistantDeltaCoverage: 'whole_message',
            }
          : {}),
      },
    }
  }

  function requestAccounting(estimatedPromptTokens: number) {
    return {
      contextAccounting: {
        source: 'chat_handler',
        stage: 'request',
        estimatedPromptTokens,
        requestId: `req-est-${estimatedPromptTokens}`,
        model: IDENTITY.modelId,
        backendType: IDENTITY.backendType,
        contextWindowIdentity: ROUTE_IDENTITY,
      },
    }
  }

  describe('resolveProviderUsageAnchorTokens', () => {
    it('accepts only explicitly scoped live-context telemetry', () => {
      expect(resolveProviderUsageAnchorTokens({
        scope: 'request',
        liveContextTokens: 120_000,
        liveContextSemantics: 'current_request_input',
        totalTokens: 131_000,
      })).toBe(120_000)
    })

    it('rejects generic and cumulative totals as prompt anchors', () => {
      expect(resolveProviderUsageAnchorTokens({
        scope: 'request',
        totalTokens: 131_000,
        inputTokens: 120_000,
        outputTokens: 11_000,
      })).toBeUndefined()
      expect(resolveProviderUsageAnchorTokens({
        scope: 'cumulative',
        liveContextTokens: 120_000,
        liveContextSemantics: 'billing_cumulative',
      })).toBeUndefined()
    })

    it('returns undefined without any usable counter', () => {
      expect(resolveProviderUsageAnchorTokens({ summary: '0 in' })).toBeUndefined()
      expect(resolveProviderUsageAnchorTokens(undefined)).toBeUndefined()
    })
  })

  describe('resolveProviderVisibleContextAnchor', () => {
    it('keeps the usage anchor when a newer request estimate exists', () => {
      const messages: ChatMessage[] = [
        userMessage('u1'),
        assistantMessage('a1', usageAccounting(131_000)),
        userMessage('u2'),
        assistantMessage('a2', requestAccounting(70_000)),
      ]

      const anchor = resolveProviderVisibleContextAnchor(messages, FULL_IDENTITY)

      expect(anchor).toMatchObject({
        stage: 'usage',
        countSource: 'provider_usage',
        tokens: 131_000,
        mode: 'authoritative',
        index: 1,
        includeAnchorMessageInDelta: true,
      })
    })

    it('uses the newest usage anchor when several exist', () => {
      const messages: ChatMessage[] = [
        assistantMessage('a1', usageAccounting(40_000)),
        userMessage('u2'),
        assistantMessage('a2', usageAccounting(94_000)),
      ]

      expect(resolveProviderVisibleContextAnchor(messages, IDENTITY)).toMatchObject({
        stage: 'usage',
        tokens: 94_000,
        index: 2,
      })
    })

    it('falls back to a request estimate only when no usage anchor is available', () => {
      const messages: ChatMessage[] = [
        userMessage('u1'),
        assistantMessage('a1', requestAccounting(12_500)),
      ]

      expect(resolveProviderVisibleContextAnchor(messages, FULL_IDENTITY)).toMatchObject({
        stage: 'request',
        countSource: 'request_estimate',
        tokens: 12_500,
        mode: 'floor',
        includeAnchorMessageInDelta: true,
      })
    })

    it('rejects an anchor when its full route identity is incomplete', () => {
      const messages: ChatMessage[] = [
        assistantMessage('a1', usageAccounting(80_000, false)),
      ]

      expect(resolveProviderVisibleContextAnchor(messages, FULL_IDENTITY)).toBeUndefined()
    })

    it('rejects an anchor recorded under a different model', () => {
      const messages: ChatMessage[] = [
        assistantMessage('a1', usageAccounting(80_000)),
      ]

      expect(resolveProviderVisibleContextAnchor(messages, {
        modelId: 'some-other-model',
        backendType: IDENTITY.backendType,
        contextWindowIdentity: {
          ...ROUTE_IDENTITY,
          model: 'some-other-model',
          modelVersion: 'some-other-model',
        },
      })).toBeUndefined()
    })

    it('stops trusting anchors that sit behind a compaction fold', () => {
      const messages: ChatMessage[] = [
        assistantMessage('a1', usageAccounting(180_000)),
        assistantMessage('a2', { contextCompactionFold: { summary: 'folded' } }),
        userMessage('u3'),
      ]

      expect(resolveProviderVisibleContextAnchor(messages, FULL_IDENTITY)).toBeUndefined()
    })

    it('prefers a post-compaction request estimate over a pre-compaction usage anchor', () => {
      const messages: ChatMessage[] = [
        assistantMessage('a1', usageAccounting(180_000)),
        assistantMessage('a2', { contextCompactionFold: { summary: 'folded' } }),
        userMessage('u3'),
        assistantMessage('a4', requestAccounting(24_000)),
      ]

      expect(resolveProviderVisibleContextAnchor(messages, FULL_IDENTITY)).toMatchObject({
        stage: 'request',
        tokens: 24_000,
        index: 3,
      })
    })

    it('treats a context retry record as invalidating', () => {
      const messages: ChatMessage[] = [
        assistantMessage('a1', usageAccounting(150_000)),
        assistantMessage('a2', {
          contextAccounting: { source: 'chat_handler', stage: 'context_retry', contextRetryUsed: true },
        }),
      ]

      expect(resolveProviderVisibleContextAnchor(messages, FULL_IDENTITY)).toBeUndefined()
    })

    it('returns nothing for a history without accounting metadata', () => {
      expect(resolveProviderVisibleContextAnchor([userMessage('u1')], IDENTITY)).toBeUndefined()
    })

    it('keeps tool-loop usage as a floor when the covered assistant boundary is unknown', () => {
      const metadata = usageAccounting(94_000)
      metadata.contextAccounting.assistantDeltaCoverage = 'unbounded_tool_loop'
      const messages = [assistantMessage('a1', metadata)]

      expect(resolveProviderVisibleContextAnchor(messages, FULL_IDENTITY)).toMatchObject({
        stage: 'usage',
        tokens: 94_000,
        mode: 'floor',
        includeAnchorMessageInDelta: false,
      })
    })

    it('rejects a usage anchor from the same model on another endpoint', () => {
      const messages = [assistantMessage('a1', usageAccounting(80_000))]
      expect(resolveProviderVisibleContextAnchor(messages, {
        ...FULL_IDENTITY,
        contextWindowIdentity: {
          ...ROUTE_IDENTITY,
          endpointFingerprint: 'ep_0000000000000002',
        },
      })).toBeUndefined()
    })

    it('rejects telemetry whose actual provider/model conflicts with the Main route', () => {
      expect(providerUsageMatchesContextWindowIdentity({
        provider: 'openai',
        model: 'same-model',
      }, {
        ...ROUTE_IDENTITY,
        provider: 'openai',
        model: 'same-model',
        modelVersion: 'same-model',
      })).toBe(true)
      expect(providerUsageMatchesContextWindowIdentity({
        provider: 'different-gateway',
        model: 'same-model',
      }, ROUTE_IDENTITY)).toBe(false)
    })
  })

  describe('messageInvalidatesPriorProviderUsageAnchor', () => {
    it('detects a compaction segment without meta and leaves ordinary messages alone', () => {
      const message = assistantMessage('a1', undefined, {
        segments: [{ type: 'context-compaction', fold: { summary: 'folded' } } as never],
      })
      expect(messageInvalidatesPriorProviderUsageAnchor(message)).toBe(true)
      expect(messageInvalidatesPriorProviderUsageAnchor(userMessage('u1'))).toBe(false)
    })
  })

  describe('resolveProviderVisibleContextFixedOverhead', () => {
    it('recovers the fixed overhead computed by the main process', () => {
      const messages: ChatMessage[] = [
        assistantMessage('a1', {
          contextAccounting: {
            source: 'chat_handler',
            stage: 'request',
            systemPromptTokens: 5_100,
            toolsSchemaTokens: 11_100,
          },
        }),
      ]

      expect(resolveProviderVisibleContextFixedOverhead(messages)).toEqual({
        systemPromptTokens: 5_100,
        toolsSchemaTokens: 11_100,
      })
    })

    it('falls back to the dispatch record', () => {
      const messages: ChatMessage[] = [
        assistantMessage('a1', {
          providerDispatchRecord: {
            source: 'chat_dispatch',
            stage: 'request',
            systemPromptTokens: 4_200,
            toolsSchemaTokens: 9_000,
          },
        }),
      ]

      expect(resolveProviderVisibleContextFixedOverhead(messages)).toEqual({
        systemPromptTokens: 4_200,
        toolsSchemaTokens: 9_000,
      })
    })

    it('returns undefined when no dispatch ever recorded overhead', () => {
      expect(resolveProviderVisibleContextFixedOverhead([userMessage('u1')])).toBeUndefined()
    })

    it('does not reuse fixed overhead from another selected model or endpoint', () => {
      const messages: ChatMessage[] = [
        assistantMessage('a1', {
          contextAccounting: {
            source: 'chat_handler',
            stage: 'request',
            model: IDENTITY.modelId,
            backendType: IDENTITY.backendType,
            contextWindowIdentity: ROUTE_IDENTITY,
            systemPromptTokens: 5_100,
            toolsSchemaTokens: 11_100,
          },
        }),
      ]

      expect(resolveProviderVisibleContextFixedOverhead(messages, {
        modelId: 'different-model',
        backendType: IDENTITY.backendType,
      })).toBeUndefined()
      expect(resolveProviderVisibleContextFixedOverhead(messages, {
        ...FULL_IDENTITY,
        contextWindowIdentity: {
          ...ROUTE_IDENTITY,
          endpointFingerprint: 'ep_0000000000000002',
        },
      })).toBeUndefined()
    })
  })

  describe('resolveProviderVisibleRuntimeContextBudget', () => {
    const identity = {
      provider: 'openai',
      backendType: 'native_agent',
      productRoute: 'openai',
      endpointFingerprint: 'ep_0000000000000001',
      model: 'model-a',
      modelVersion: 'model-a',
    }
    const capability: ContextWindowCapability = {
      status: 'known',
      tokens: 8_192,
      source: 'provider_catalog',
      identity,
    }
    const budget = {
      version: 1,
      source: 'chat_handler',
      contextWindowTokens: 8_192,
      contextWindowStatus: 'known',
      contextWindowSource: 'provider_catalog',
      contextWindowIdentity: identity,
      availableHistoryBudgetTokens: 4_000,
      overheadTokens: 4_192,
      estimatedHistoryTokens: 2_000,
      estimatedPromptTokens: 6_192,
      systemPromptTokenEstimate: 1_000,
      liveToolsSchemaTokenEstimate: 1_192,
      reasoningTier: 'mid',
      toolSurfacePlanMode: false,
    }

    it('accepts only a budget snapshot for the exact current route identity', () => {
      const messages = [assistantMessage('a1', { runtimeContextBudget: budget })]
      expect(resolveProviderVisibleRuntimeContextBudget(messages, capability)).toMatchObject({
        contextWindowTokens: 8_192,
        availableHistoryBudgetTokens: 4_000,
      })
    })

    it('fails closed after switching model or endpoint', () => {
      const messages = [assistantMessage('a1', { runtimeContextBudget: budget })]
      expect(resolveProviderVisibleRuntimeContextBudget(messages, {
        ...capability,
        identity: { ...identity, model: 'model-b', modelVersion: 'model-b' },
      })).toBeUndefined()
      expect(resolveProviderVisibleRuntimeContextBudget(messages, {
        ...capability,
        identity: { ...identity, endpointFingerprint: 'ep_0000000000000002' },
      })).toBeUndefined()
    })

    it('preserves the matched route snapshot when only the capability numeric tokens changed', () => {
      const messages = [assistantMessage('a1', { runtimeContextBudget: budget })]
      expect(resolveProviderVisibleRuntimeContextBudget(messages, {
        ...capability,
        tokens: 32_768,
      })).toMatchObject({ contextWindowTokens: 8_192 })
    })

    it('detects endpoint/version disagreement for the same logical selection', () => {
      const messages = [assistantMessage('a1', { runtimeContextBudget: budget })]
      const changedEndpoint = {
        ...capability,
        identity: { ...identity, endpointFingerprint: 'ep_0000000000000002' },
      } as ContextWindowCapability
      expect(providerVisibleRuntimeContextBudgetConflictsWithCapability(messages, changedEndpoint)).toBe(true)
      expect(providerVisibleRuntimeContextBudgetConflictsWithCapability(messages, {
        ...capability,
        identity: { ...identity, model: 'model-b', modelVersion: 'model-b' },
      })).toBe(false)
    })

    it('does not scan past the latest Main dispatch to reuse an older route budget', () => {
      const otherIdentity = {
        ...identity,
        model: 'model-b',
        modelVersion: 'model-b',
      }
      const messages = [
        assistantMessage('a1', { runtimeContextBudget: budget }),
        assistantMessage('a2', {
          runtimeContextBudget: {
            ...budget,
            contextWindowIdentity: otherIdentity,
          },
        }),
      ]

      expect(resolveProviderVisibleRuntimeContextBudget(messages, capability)).toBeUndefined()
    })

    it('does not reuse a pre-compaction budget before Main emits a new snapshot', () => {
      const messages = [
        assistantMessage('a1', { runtimeContextBudget: budget }),
        assistantMessage('a2', { contextCompactionFold: { summary: 'folded history' } }),
        userMessage('u3'),
      ]

      expect(resolveProviderVisibleRuntimeContextBudget(messages, capability)).toBeUndefined()
    })

    it('rejects the last-dispatch budget after composer budget inputs change', () => {
      const messages = [assistantMessage('a1', { runtimeContextBudget: budget })]
      expect(resolveProviderVisibleRuntimeContextBudget(messages, capability, {
        reasoningTier: 'high',
        toolSurfacePlanMode: false,
      })).toBeUndefined()
      expect(resolveProviderVisibleRuntimeContextBudget(messages, capability, {
        reasoningTier: 'mid',
        toolSurfacePlanMode: false,
      })).toMatchObject({ availableHistoryBudgetTokens: 4_000 })
    })

    it('matches official Google Vertex AI and refreshed catalogs across cross-source modelVersion metadata while rejecting endpoint or route mismatches', () => {
      const maintainedCatalogVertexIdentity = {
        provider: 'google-vertex',
        backendType: 'native_agent',
        productRoute: 'google-vertex',
        endpointFingerprint: 'ep_1111111111111111',
        model: 'google/gemini-4-argon',
        modelVersion: '2026-10-13',
      }
      const activeVertexCapability: ContextWindowCapability = {
        status: 'known',
        tokens: 996_147,
        source: 'provider_metadata',
        identity: {
          provider: 'google-vertex',
          backendType: 'native_agent',
          productRoute: 'google-vertex',
          endpointFingerprint: 'ep_2222222222222222',
          model: 'google/gemini-4-argon',
          modelVersion: '001',
        },
      }
      const vertexMessages = [assistantMessage('a-vertex', {
        runtimeContextBudget: {
          ...budget,
          contextWindowTokens: 996_147,
          contextWindowSource: 'maintained_catalog',
          contextWindowIdentity: maintainedCatalogVertexIdentity,
        },
        contextAccounting: {
          source: 'chat_handler',
          stage: 'usage',
          anchorTokens: 641_488,
          requestId: 'req-vertex-1',
          model: 'google/gemini-4-argon',
          backendType: 'native_agent',
          contextWindowIdentity: maintainedCatalogVertexIdentity,
          assistantDeltaCoverage: 'unbounded_tool_loop',
        },
      })]

      expect(providerVisibleRuntimeContextBudgetConflictsWithCapability(
        vertexMessages,
        activeVertexCapability,
      )).toBe(false)
      expect(resolveProviderVisibleRuntimeContextBudget(
        vertexMessages,
        activeVertexCapability,
      )).toMatchObject({ contextWindowTokens: 996_147 })
      expect(resolveProviderVisibleContextAnchor(vertexMessages, {
        modelId: 'google/gemini-4-argon',
        backendType: 'native_agent',
        contextWindowIdentity: activeVertexCapability.identity,
      })).toMatchObject({ tokens: 641_488, mode: 'floor' })

      const codexMessages = [assistantMessage('a-codex', {
        runtimeContextBudget: {
          ...budget,
          contextWindowIdentity: {
            provider: 'openai-codex',
            backendType: 'native_agent',
            productRoute: 'openai-codex',
            endpointFingerprint: 'ep_3333333333333333',
            model: 'gpt-6.1-terra',
            modelVersion: '0.160.0',
          },
        },
      })]
      const refreshedCodexCapability: ContextWindowCapability = {
        status: 'known',
        tokens: 258_400,
        source: 'provider_catalog',
        identity: {
          provider: 'openai-codex',
          backendType: 'native_agent',
          productRoute: 'openai-codex',
          endpointFingerprint: 'ep_3333333333333333',
          model: 'gpt-6.1-terra',
          modelVersion: '0.166.0',
        },
      }
      expect(providerVisibleRuntimeContextBudgetConflictsWithCapability(
        codexMessages,
        refreshedCodexCapability,
      )).toBe(false)
      expect(providerVisibleRuntimeContextBudgetConflictsWithCapability(codexMessages, {
        ...refreshedCodexCapability,
        identity: {
          ...refreshedCodexCapability.identity!,
          endpointFingerprint: 'ep_4444444444444444',
        },
      })).toBe(true)
    })
  })
})

describe('runtime context audit execution history', () => {
  function executionRecord(): RuntimeContextAuditExecutionRecord {
    const entry = {
      id: 'entry-1',
      actionId: 'action-1',
      auditItemId: 'audit-1',
      lane: 'diagnostics-audit' as const,
      status: 'applied' as const,
    }
    return {
      id: 'record-1',
      auditViewId: 'view-1',
      generatedAt: '2026-08-01T00:00:00.000Z',
      runtimeEventRefs: [{ eventId: 'runtime-event:event-1' }],
      entries: [entry],
      byItemId: { 'audit-1': [entry] },
      summary: {
        totalEntries: 1,
        plannedEntries: 0,
        appliedEntries: 1,
        skippedEntries: 0,
        blockedEntries: 0,
        failedEntries: 0,
        observedEntries: 0,
        affectedAnnotations: 0,
      },
    }
  }

  it('normalizes limits and timestamps deterministically', () => {
    expect(normalizeRuntimeContextAuditExecutionHistoryLimit(undefined)).toBe(20)
    expect(normalizeRuntimeContextAuditExecutionHistoryLimit(0)).toBe(1)
    expect(normalizeRuntimeContextAuditExecutionHistoryLimit(500)).toBe(200)
    expect(normalizeRuntimeContextAuditExecutionHistoryTimestamp('invalid', 0)).toBe('1970-01-01T00:00:00.000Z')
  })

  it('rejects malformed JSON and rebuilds record summaries from valid entries', () => {
    expect(parseRuntimeContextAuditExecutionRecordJson('{')).toBeNull()
    const parsed = parseRuntimeContextAuditExecutionRecordJson(JSON.stringify({
      ...executionRecord(),
      summary: { appliedEntries: 99 },
      entries: [
        executionRecord().entries[0],
        { id: '', actionId: 'invalid', auditItemId: 'invalid', lane: 'focus-target', status: 'failed' },
      ],
    }))

    expect(parsed?.entries).toHaveLength(1)
    expect(parsed?.summary).toMatchObject({ totalEntries: 1, appliedEntries: 1 })
    expect(formatRuntimeContextAuditExecutionRecordSummary(parsed)).toBe('applied=1')
  })

  it('keeps runtime-event refs only for a producer authorized in the same scope', () => {
    const record = executionRecord()
    expect(resolveRuntimeContextAuditExecutionHistoryRuntimeEventRefs({
      record,
      producerId: 'runtime-context-audit-persisted-append',
      scopeKind: 'runtime',
    })).toEqual([{ eventId: 'runtime-event:event-1' }])
    expect(resolveRuntimeContextAuditExecutionHistoryRuntimeEventRefs({
      record,
      producerId: 'document-annotation-governance-ui-history',
      scopeKind: 'document',
    })).toEqual([])
  })

  it('normalizes persisted entries and drops invalid rows', () => {
    const entries = parseRuntimeContextAuditExecutionHistoryEntries([
      {
        id: 'history-1',
        version: 1,
        scope: { kind: 'runtime', sessionId: ' session-1 ' },
        createdAt: '2026-08-01T00:00:00.000Z',
        producerId: 'runtime-context-audit-persisted-append',
        runtimeEventRefs: [
          { eventId: 'runtime-event:event-1' },
          { eventId: 'runtime-event:event-1' },
          { eventId: 'invalid' },
        ],
        record: executionRecord(),
      },
      { id: 'invalid', version: 2 },
    ])

    expect(entries).toHaveLength(1)
    expect(entries[0].scope).toEqual({ kind: 'runtime', sessionId: 'session-1' })
    expect(entries[0].runtimeEventRefs).toEqual([{ eventId: 'runtime-event:event-1' }])
    expect(entries[0].record.runtimeEventRefs).toEqual([{ eventId: 'runtime-event:event-1' }])
  })
})

describe('estimated token budget slicing', () => {
  function longestBruteForcePrefix(value: string, budget: number): string {
    let prefix = ''
    let accepted = ''
    for (const character of value) {
      prefix += character
      if (estimateTextTokens(prefix) <= budget) accepted = prefix
    }
    return accepted
  }

  it('provides a separate UTF-8 bytes/4 Provider fallback', () => {
    expect(estimateUtf8Bytes('abc中文😀')).toBe(13)
    expect(estimateUtf8Bytes('\ud800')).toBe(3)
    expect(estimateUtf8Tokens('abc中文😀')).toBe(4)
    expect(estimateUtf8Tokens('')).toBe(0)
  })

  it('keeps the legacy whitespace-normalized estimate without allocating a normalized copy', () => {
    const legacyEstimate = (value: string) => {
      const normalized = value.replace(/\s+/g, ' ').trim()
      if (!normalized) return 0
      let cjkChars = 0
      let nonCjkCodeUnits = 0
      for (const character of normalized) {
        if (/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/.test(character)) {
          cjkChars += 1
        } else {
          nonCjkCodeUnits += character.length
        }
      }
      return Math.max(1, cjkChars + Math.ceil(nonCjkCodeUnits / 4))
    }
    for (const value of [
      '',
      ' \n\t\u00a0 ',
      '  alpha   beta\n gamma  ',
      '中文  mixed\t🙂 text',
      `prefix\u2028${'界'.repeat(10)}\r\nsuffix`,
      '\ud83d broken-surrogate',
    ]) {
      expect(estimateTextTokens(value)).toBe(legacyEstimate(value))
    }
  })

  it('matches exhaustive scalar-aligned prefixes across mixed text and whitespace', () => {
    const values = [
      '  alpha   beta gamma  ',
      '前缀 mixed 🙂 text 后缀',
      `${'a'.repeat(17)}\n\t${'界'.repeat(6)}😀`,
    ]
    for (const value of values) {
      for (let budget = 0; budget <= estimateTextTokens(value); budget += 1) {
        expect(sliceTextToEstimatedTokenBudget(value, budget)).toBe(
          longestBruteForcePrefix(value, budget),
        )
      }
    }
  })

  it('preserves identity when the full value fits and never splits an emoji', () => {
    const value = 'abc😀def'
    expect(sliceTextToEstimatedTokenBudget(value, estimateTextTokens(value))).toBe(value)
    const truncated = sliceTextToEstimatedTokenBudget(value, 1)
    expect(truncated.endsWith('\ud83d')).toBe(false)
  })
})

describe('measureJsonSerializedChars', () => {
  it.each([
    null,
    true,
    false,
    0,
    -0,
    123.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    '',
    'plain',
    'quote" slash\\ controls\b\t\n\f\r\u0000\u001f',
    '中文🙂',
    '\ud800',
    '\udc00',
    '\ud83d\ude42',
    [1, undefined, 'x', null],
    { a: 1, omitted: undefined, nested: { text: '中文🙂' } },
    { 'quote"': 'slash\\', array: [{ ok: true }, false] },
  ])('matches JSON.stringify for %#', (value) => {
    expect(measureJsonSerializedChars(value)).toBe(JSON.stringify(value)!.length)
  })

  it('preserves circular and bigint failures', () => {
    const circular: Record<string, unknown> = {}
    circular.self = circular
    expect(() => measureJsonSerializedChars(circular)).toThrow(TypeError)
    expect(() => measureJsonSerializedChars(1n)).toThrow(TypeError)
  })

  it('measures high-cardinality plain objects without a separate key array', () => {
    const value = Object.fromEntries(Array.from({ length: 10_000 }, (_, index) => [
      `key${index}`,
      index,
    ]))
    const expected = JSON.stringify(value).length
    const objectKeys = vi.spyOn(Object, 'keys')

    try {
      expect(measureJsonSerializedChars(value)).toBe(expected)
      expect(objectKeys).not.toHaveBeenCalled()
    } finally {
      objectKeys.mockRestore()
    }
  })
})
