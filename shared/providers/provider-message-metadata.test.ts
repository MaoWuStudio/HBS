// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'

import { summarizeSessionCacheUsage } from '../chat/sessionCacheUsage'
import {
  normalizeContextCompactionFold,
  normalizeContextCompactionTelemetryMetadata,
  normalizeProviderCacheAttributionMetadata,
  normalizeProviderDispatchRecordMetadata,
  normalizeProviderMessageMetadata,
  normalizeProviderToolResultOptimizationMetadata,
  normalizeProviderUsageMetadata,
  normalizeRuntimeContextBudgetMetadata,
} from './messageMetadata'
import { mergeProviderMessageMetadata } from './messageMetadataMerge'
import { projectRequestRecovery } from './providerRecovery'

describe('request recovery metadata', () => {
  it('normalizes recovery state and preserves an explicit clear across Host/Renderer merges', () => {
    const waiting = { status: 'waiting', attempt: 2, retryAt: 12_000, code: 'http_429', message: 'Request throttled' }
    const normalized = normalizeProviderMessageMetadata({ providerRecovery: waiting })
    expect(normalized).toEqual({ providerRecovery: waiting })
    const cleared = normalizeProviderMessageMetadata({ providerRecovery: null })
    expect(cleared).toEqual({ providerRecovery: null })
    expect(mergeProviderMessageMetadata(normalized, cleared)).toEqual({ providerRecovery: null })
    expect(normalizeProviderMessageMetadata({ providerRecovery: { ...waiting, retryAt: Infinity } })).toBeUndefined()
    for (const status of ['sent', 'connected']) {
      const next = { providerRecovery: { status, attempt: 2, turnSequence: 1 } }
      expect(mergeProviderMessageMetadata(normalized, normalizeProviderMessageMetadata(next))).toEqual(next)
    }
    expect(normalizeProviderMessageMetadata({ providerRecovery: { status: 'done', attempt: 2 } })).toBeUndefined()
  })

  it('projects sent/connected progress only during an active scheduled retry and never after responding', () => {
    expect(projectRequestRecovery({ requestId: 'r1', turnSequence: 1, attempt: 1, wire: 1, status: 'sent' })).toBeNull()
    expect(projectRequestRecovery({ requestId: 'r1', turnSequence: 1, attempt: 1, wire: 1, status: 'connected' })).toBeNull()
    // Post-compaction attempt 2 has no scheduled retry state and must stay out of recovery UI.
    expect(projectRequestRecovery({ requestId: 'r2', turnSequence: 1, attempt: 2, wire: 1, status: 'connected' }, null)).toBeNull()
    const retrying = { status: 'retrying' as const, attempt: 2, turnSequence: 1 }
    const sent = projectRequestRecovery({ requestId: 'r2', turnSequence: 1, attempt: 2, wire: 1, status: 'sent' }, retrying)
    expect(sent).toEqual({ status: 'sent', attempt: 2, turnSequence: 1 })
    const connected = projectRequestRecovery({ requestId: 'r2', turnSequence: 1, attempt: 2, wire: 1, status: 'connected' }, sent)
    expect(connected).toEqual({ status: 'connected', attempt: 2, turnSequence: 1 })
    const cleared = projectRequestRecovery({ requestId: 'r2', turnSequence: 1, attempt: 2, wire: 1, status: 'responding' }, connected)
    expect(cleared).toBeNull()
    // Multi-wire long-decode continuation (wire 2) after output started must not re-enter recovery UI.
    expect(projectRequestRecovery({ requestId: 'r2', turnSequence: 1, attempt: 2, wire: 2, status: 'sent' }, cleared)).toBeNull()
    expect(projectRequestRecovery({ requestId: 'r2', turnSequence: 1, attempt: 2, wire: 2, status: 'connected' }, cleared)).toBeNull()
  })
})

describe('context compaction fold metadata', () => {
  it('preserves complete multiline summaries beyond generic metadata limits', () => {
    const summary = `# Continuity\n\n${'保留详细上下文。'.repeat(1_000)}`
    expect(normalizeContextCompactionFold({
      id: 'harness-core-context-compaction:checkpoint-1',
      summary,
    })).toEqual({
      id: 'harness-core-context-compaction:checkpoint-1',
      summary,
    })

    const oversized = ` ${'x'.repeat(70_000)}\0tail `
    expect(normalizeContextCompactionFold({
      id: 'harness-core-context-compaction:checkpoint-oversized',
      summary: oversized,
    })).toEqual({
      id: 'harness-core-context-compaction:checkpoint-oversized',
      summary: oversized,
    })
  })

  it('preserves every checkpoint fold from paged history and deduplicates live/reload projections', () => {
    const folds = Array.from({ length: 30 }, (_, index) => ({
      id: `checkpoint-${index}`,
      summary: `summary-${index}`,
    }))
    expect(normalizeProviderMessageMetadata({ contextCompactionFolds: folds })?.contextCompactionFolds).toEqual(folds)
    expect(mergeProviderMessageMetadata({}, { contextCompactionFolds: folds })?.contextCompactionFolds).toEqual(folds)

    const fold = {
      id: 'harness-core-context-compaction:checkpoint-1',
      summary: 'The same durable summary.',
      trigger: 'manual',
    }
    expect(mergeProviderMessageMetadata({ contextCompactionFolds: [fold] }, { contextCompactionFold: fold })).toEqual({
      contextCompactionFolds: [fold],
    })
  })
})

describe('Provider tool-result optimization metadata', () => {
  it('preserves exact cumulative projection accounting and enforces protocol call-id bounds', () => {
    const value = {
      version: 1,
      source: 'direct_api_tool_result_projection',
      callCount: 2,
      beforeBytes: 3_000,
      afterBytes: 300,
      beforeEstimatedTokens: 750,
      afterEstimatedTokens: 75,
      calls: [{
        callId: 'call-one',
        toolName: 'read_file',
        modelTurn: 1,
        beforeBytes: 1_000,
        afterBytes: 100,
        beforeEstimatedTokens: 250,
        afterEstimatedTokens: 25,
      }, {
        callId: 'call-two',
        toolName: 'web_search',
        modelTurn: 2,
        beforeBytes: 2_000,
        afterBytes: 200,
        beforeEstimatedTokens: 500,
        afterEstimatedTokens: 50,
      }],
    }
    expect(normalizeProviderToolResultOptimizationMetadata(value)).toEqual(value)
    expect(normalizeProviderMessageMetadata({ providerToolResultOptimization: value })).toEqual({
      providerToolResultOptimization: value,
    })

    const single = (callId: string) => ({
      version: 1,
      source: 'direct_api_tool_result_projection',
      callCount: 1,
      beforeBytes: 100,
      afterBytes: 10,
      beforeEstimatedTokens: 25,
      afterEstimatedTokens: 3,
      calls: [{ callId, toolName: 'read_file', modelTurn: 1, beforeBytes: 100, afterBytes: 10, beforeEstimatedTokens: 25, afterEstimatedTokens: 3 }],
    })
    expect(normalizeProviderToolResultOptimizationMetadata(single('c'.repeat(512)))).toBeDefined()
    expect(normalizeProviderToolResultOptimizationMetadata(single('c'.repeat(513)))).toBeUndefined()
  })

  it('rejects empty or non-reducing claims instead of creating a fake event', () => {
    expect(normalizeProviderToolResultOptimizationMetadata({
      version: 1,
      source: 'direct_api_tool_result_projection',
      callCount: 0,
      beforeBytes: 0,
      afterBytes: 0,
      beforeEstimatedTokens: 0,
      afterEstimatedTokens: 0,
      calls: [],
    })).toBeUndefined()
    expect(normalizeProviderMessageMetadata({
      providerToolResultOptimization: {
        version: 1,
        source: 'direct_api_tool_result_projection',
        callCount: 1,
        beforeBytes: 100,
        afterBytes: 100,
        beforeEstimatedTokens: 25,
        afterEstimatedTokens: 25,
        calls: [{
          callId: 'call-one',
          toolName: 'read_file',
          modelTurn: 1,
          beforeBytes: 100,
          afterBytes: 100,
          beforeEstimatedTokens: 25,
          afterEstimatedTokens: 25,
        }],
      },
    })).toBeUndefined()
  })
})

describe('provider usage metadata', () => {
  it('retains legacy rounded totals without treating malformed cache evidence as zero or full coverage', () => {
    const base = {
      source: 'google',
      scope: 'request',
      rawInputTokenSemantics: 'provider_defined',
      rawOutputTokenSemantics: 'provider_defined',
      totalTokenSemantics: 'provider_reported',
      inputTokens: 100.5,
      cacheReadInputTokens: 0,
    }
    expect(normalizeProviderUsageMetadata(base)).toMatchObject({ inputTokens: 100, cacheReadInputTokens: 0 })
    expect(normalizeProviderUsageMetadata({ ...base, cacheReadInputTokens: 0.4 })).not.toHaveProperty('cacheReadInputTokens')
    expect(normalizeProviderUsageMetadata({ ...base, cacheMeasuredInputTokens: -1 })).not.toHaveProperty('cacheReadInputTokens')
  })

  it('retains request measurements and classifications without retaining arbitrary request content', () => {
    const metadata = normalizeProviderUsageMetadata({
      source: 'anthropic_messages',
      scope: 'turn',
      rawInputTokenSemantics: 'provider_defined',
      rawOutputTokenSemantics: 'provider_defined',
      totalTokenSemantics: 'provider_reported',
      requestKind: 'retry',
      afterCompaction: true,
      requests: [
        {
          requestSequence: 1,
          provider: 'anthropic',
          model: 'claude-test',
          providerRequestId: 'request-1',
          requestKind: 'session_start',
          afterCompaction: false,
          inputTokens: 20,
          cacheReadInputTokens: 0,
          cacheWriteInputTokens: 20,
          prompt: 'private prompt',
          authorization: 'private credential',
        },
        { requestSequence: 2, requestKind: 'not-a-kind', afterCompaction: 'true', inputTokens: 30 },
        { requestSequence: -1, inputTokens: 40 },
      ],
    })
    expect(metadata).toMatchObject({ requestKind: 'retry', afterCompaction: true })
    expect(metadata?.requests).toEqual([
      {
        requestSequence: 1,
        provider: 'anthropic',
        model: 'claude-test',
        providerRequestId: 'request-1',
        requestKind: 'session_start',
        afterCompaction: false,
        inputTokens: 20,
        cacheReadInputTokens: 0,
        cacheWriteInputTokens: 20,
      },
      { requestSequence: 2, inputTokens: 30 },
    ])
  })

  it('preserves canonical provider usage and requires explicit live-context semantics', () => {
    const providerUsage = {
      source: 'anthropic_messages',
      scope: 'request',
      rawInputTokenSemantics: 'excludes_cache_read_and_creation',
      rawOutputTokenSemantics: 'provider_defined',
      totalTokenSemantics: 'disjoint_prompt_buckets_plus_output',
      inputTokens: 70,
      outputTokens: 20,
      cacheReadInputTokens: 30,
      cacheCreationInputTokens: 10,
      totalTokens: 90,
      liveContextTokens: 70,
      liveContextSemantics: 'current_request_input',
    }
    expect(normalizeProviderMessageMetadata({
      providerStats: { source: 'legacy', totalTokens: 90 },
      providerUsage,
    })).toEqual({
      providerStats: { source: 'legacy', totalTokens: 90 },
      providerUsage,
    })

    expect(normalizeProviderUsageMetadata({
      source: 'claude_cli',
      scope: 'operation',
      rawInputTokenSemantics: 'includes_cache_read_and_creation',
      rawOutputTokenSemantics: 'provider_defined',
      totalTokenSemantics: 'provider_reported',
      liveContextTokens: 123,
      raw: {
        nested: { ok: true, unsupported: () => undefined },
        infinite: Number.POSITIVE_INFINITY,
      },
    })).toEqual({
      source: 'claude_cli',
      scope: 'operation',
      rawInputTokenSemantics: 'includes_cache_read_and_creation',
      rawOutputTokenSemantics: 'provider_defined',
      totalTokenSemantics: 'provider_reported',
      raw: { nested: { ok: true } },
    })
  })

  it('preserves bounded request identity, large safe-integer usage, and caps high-cardinality raw maps', () => {
    expect(normalizeProviderUsageMetadata({
      source: 'openai_compatible',
      scope: 'request',
      rawInputTokenSemantics: 'includes_cache_read_and_creation',
      rawOutputTokenSemantics: 'includes_reasoning',
      totalTokenSemantics: 'input_plus_output',
      requestSequence: 3,
      providerRequestId: 'provider-request-3',
      usageEventSemantics: 'final_snapshot',
      inputTokens: 2_000_000_000_000,
      outputTokens: 8,
      liveContextTokens: 2_000_000_000_000,
      liveContextSemantics: 'current_request_input',
    })).toMatchObject({
      requestSequence: 3,
      providerRequestId: 'provider-request-3',
      usageEventSemantics: 'final_snapshot',
      inputTokens: 2_000_000_000_000,
      liveContextTokens: 2_000_000_000_000,
    })

    const invalidIdentity = normalizeProviderUsageMetadata({
      source: 'openai_compatible',
      scope: 'request',
      rawInputTokenSemantics: 'includes_cache_read_and_creation',
      rawOutputTokenSemantics: 'includes_reasoning',
      totalTokenSemantics: 'input_plus_output',
      requestSequence: 1.5,
      providerRequestId: 'x'.repeat(257),
      usageEventSemantics: 'unknown',
    })
    expect(invalidIdentity).not.toHaveProperty('requestSequence')
    expect(invalidIdentity).not.toHaveProperty('providerRequestId')
    expect(invalidIdentity).not.toHaveProperty('usageEventSemantics')

    const raw: Record<string, unknown> = {}
    const modelUsage: Record<string, unknown> = {}
    for (let index = 0; index < 10_000; index += 1) {
      raw[`raw-${index}`] = index
      modelUsage[`model-${index}`] = { inputTokens: index + 1 }
    }
    const entriesSpy = vi.spyOn(Object, 'entries')
    const normalized = normalizeProviderUsageMetadata({
      source: 'openai_compatible',
      scope: 'request',
      rawInputTokenSemantics: 'includes_cache_read_and_creation',
      rawOutputTokenSemantics: 'includes_reasoning',
      totalTokenSemantics: 'input_plus_output',
      raw,
      modelUsage,
    })
    const entriesCalls = entriesSpy.mock.calls.length
    entriesSpy.mockRestore()

    expect(entriesCalls).toBe(0)
    expect(Object.keys(normalized?.raw ?? {})).toHaveLength(48)
    expect(Object.keys(normalized?.modelUsage ?? {})).toHaveLength(24)
    expect(normalized?.raw).not.toHaveProperty('raw-48')
    expect(normalized?.modelUsage).not.toHaveProperty('model-24')
  })
})

describe('provider cache attribution, dispatch, telemetry, and budget metadata', () => {
  it('preserves derived cache ratios, SHA-256 hashes, and append-only prefix diagnostics', () => {
    const previousSectionHash = `sha256:${'a'.repeat(64)}`
    const currentSectionHash = `sha256:${'b'.repeat(64)}`
    expect(normalizeProviderCacheAttributionMetadata({
      source: 'chat_dispatch_provider_payload',
      cacheMissInputTokens: 2_000,
      cacheMissInputTokensSource: 'derived_from_input_minus_cache_read',
      cachedInputTokens: 8_000,
      cacheCreationInputTokens: 1_000,
      inputTokens: 10_000,
      cacheMissRatio: 0.2,
      cacheReadRatio: 0.8,
      previousSectionHash,
      currentSectionHash,
    })).toEqual({
      source: 'chat_dispatch_provider_payload',
      cacheMissInputTokens: 2_000,
      cacheMissInputTokensSource: 'derived_from_input_minus_cache_read',
      cachedInputTokens: 8_000,
      cacheCreationInputTokens: 1_000,
      inputTokens: 10_000,
      cacheMissRatio: 0.2,
      cacheReadRatio: 0.8,
      previousSectionHash,
      currentSectionHash,
    })

    expect(normalizeProviderMessageMetadata({
      providerCacheAttribution: {
        source: 'chat_dispatch_provider_payload',
        firstDifferentSection: 'messages',
        firstDifferentMessageIndex: 3,
        firstDifferentMessageRole: 'user',
        messagePrefixStatus: 'append_only',
      },
    })?.providerCacheAttribution).toMatchObject({ messagePrefixStatus: 'append_only', firstDifferentMessageIndex: 3 })

    expect(normalizeProviderCacheAttributionMetadata({
      source: 'chat_dispatch_provider_payload',
      messagePrefixStatus: 'unknown',
    })).toBeUndefined()

    const hashes = { promptCacheKeyHash: `sha256:${'a'.repeat(64)}`, wireOptionsHash: `sha256:${'b'.repeat(64)}` }
    expect(normalizeProviderCacheAttributionMetadata({ source: 'chat_dispatch_provider_payload', ...hashes }))
      .toEqual({ source: 'chat_dispatch_provider_payload', ...hashes })
    expect(normalizeProviderCacheAttributionMetadata({
      source: 'chat_dispatch_provider_payload',
      promptCacheKeyHash: 'PRIVATE CACHE KEY',
      wireOptionsHash: JSON.stringify({ private_option: 'PRIVATE OPTION' }),
    })).toBeUndefined()
  })

  it('preserves dispatch records, wire component hashes, and large safe-integer accounting values', () => {
    for (const tokenCountSource of ['utf8_approximation', 'codex_utf8_approximation']) {
      const metadata = {
        providerDispatchRecord: { source: 'chat_dispatch', stage: 'request', tokenCountSource, estimatedPromptTokens: 120 },
        contextAccounting: { source: 'chat_handler', stage: 'request', tokenCountSource, estimatedPromptTokens: 120 },
      }
      expect(normalizeProviderMessageMetadata(JSON.parse(JSON.stringify(metadata)))).toEqual(metadata)
    }

    expect(normalizeProviderDispatchRecordMetadata({
      source: 'openai_compatible',
      stage: 'request',
      requestMessagesHash: `sha256:${'a'.repeat(64)}`,
      requestSystemHash: `sha256:${'b'.repeat(64)}`,
      requestToolsHash: `sha256:${'c'.repeat(64)}`,
    })).toEqual({
      source: 'openai_compatible',
      stage: 'request',
      requestMessagesHash: `sha256:${'a'.repeat(64)}`,
      requestSystemHash: `sha256:${'b'.repeat(64)}`,
      requestToolsHash: `sha256:${'c'.repeat(64)}`,
    })

    expect(normalizeProviderMessageMetadata({
      providerDispatchRecord: {
        source: 'chat_dispatch',
        stage: 'request',
        estimatedPromptTokens: 1_800_000_000,
        contextWindowTokens: 2_000_000_000,
      },
      contextAccounting: {
        source: 'chat_handler',
        stage: 'usage',
        observedAt: 1_788_603_123_456,
        anchorTokens: 1_800_000_000,
        contextWindowTokens: 2_000_000_000,
      },
    })).toMatchObject({
      providerDispatchRecord: { estimatedPromptTokens: 1_800_000_000, contextWindowTokens: 2_000_000_000 },
      contextAccounting: { observedAt: 1_788_603_123_456, anchorTokens: 1_800_000_000, contextWindowTokens: 2_000_000_000 },
    })
  })

  it('bounds context compaction telemetry and strips prompt/summary text from identifiers and failures', () => {
    expect(normalizeContextCompactionTelemetryMetadata({
      attemptId: 'core-auto-budget-1',
      trigger: 'auto_budget',
      outcome: 'succeeded',
      checkpointStatus: 'not_attempted',
      summaryUsage: { inputTokens: 40, outputTokens: 5 },
    })).toMatchObject({ trigger: 'auto_budget', outcome: 'succeeded', summaryUsage: { inputTokens: 40, outputTokens: 5 } })

    expect(normalizeContextCompactionTelemetryMetadata({
      attemptId: 'compact-attempt-1',
      segmentId: 'segment-1',
      trigger: 'proactive',
      outcome: 'succeeded',
      failureReason: 'x'.repeat(300),
      tokenStats: {
        inputTokensBefore: 20_000.9,
        inputTokensAfter: 4_000,
        sourceTokens: 16_000,
        retainedTokens: 3_200,
        summaryTokens: 800,
        prompt: 'must not persist',
      },
      durationMs: 345.9,
      checkpointStatus: 'persisted',
      firstPostInputTokens: 4_250.7,
      summaryUsage: {
        inputTokens: 1_200.8,
        outputTokens: 320,
        totalTokens: 1_520,
        requestSequence: 1,
        providerRequestId: 'summary-request-1',
        usageEventSemantics: 'final_snapshot',
        raw: { prompt: 'must not persist' },
        summary: 'must not persist',
      },
      prompt: 'must not persist',
      summary: 'must not persist',
    })).toEqual({
      attemptId: 'compact-attempt-1',
      segmentId: 'segment-1',
      trigger: 'proactive',
      outcome: 'succeeded',
      tokenStats: {
        inputTokensBefore: 20_000,
        inputTokensAfter: 4_000,
        sourceTokens: 16_000,
        retainedTokens: 3_200,
        summaryTokens: 800,
      },
      durationMs: 345,
      checkpointStatus: 'persisted',
      firstPostInputTokens: 4_250,
      summaryUsage: {
        inputTokens: 1_200,
        outputTokens: 320,
        totalTokens: 1_520,
        requestSequence: 1,
        providerRequestId: 'summary-request-1',
        usageEventSemantics: 'final_snapshot',
      },
    })

    expect(normalizeContextCompactionTelemetryMetadata({
      attemptId: 'x'.repeat(129),
      trigger: 'proactive',
      outcome: 'succeeded',
      checkpointStatus: 'persisted',
    })).toBeUndefined()
    expect(normalizeProviderMessageMetadata({
      contextCompactionTelemetry: {
        attemptId: 'attempt-2',
        trigger: 'unknown',
        outcome: 'succeeded',
        checkpointStatus: 'persisted',
      },
    })).toBeUndefined()
    expect(normalizeContextCompactionTelemetryMetadata({
      attemptId: 'SYSTEM PROMPT SECRET with spaces',
      trigger: 'manual',
      outcome: 'failed',
      checkpointStatus: 'not_attempted',
    })).toBeUndefined()

    const telemetry = normalizeContextCompactionTelemetryMetadata({
      attemptId: 'attempt-safe-1',
      segmentId: 'PRIVATE SUMMARY BODY with spaces',
      trigger: 'manual',
      outcome: 'failed',
      failureReason: 'Provider returned PRIVATE PROMPT BODY',
      checkpointStatus: 'not_attempted',
      summaryUsage: { inputTokens: 10, providerRequestId: 'RAW TRANSCRIPT BODY with spaces' },
    })
    expect(telemetry).toEqual({
      attemptId: 'attempt-safe-1',
      trigger: 'manual',
      outcome: 'failed',
      checkpointStatus: 'not_attempted',
      summaryUsage: { inputTokens: 10 },
    })
    expect(JSON.stringify(telemetry)).not.toContain('PRIVATE')
    expect(JSON.stringify(telemetry)).not.toContain('RAW TRANSCRIPT')
  })

  it('normalizes runtime context budgets, drops retired fields, and retains tool-surface degradation across merges', () => {
    const legacyBudget = normalizeRuntimeContextBudgetMetadata({
      version: 1,
      source: 'chat_handler',
      historyMode: 'managed',
      contextWindowTokens: 32_000,
      contextWindowStatus: 'known',
      contextWindowSource: 'provider_catalog',
      availableHistoryBudgetTokens: 20_000,
      overheadTokens: 12_000,
      estimatedHistoryTokens: 10_000,
      estimatedPromptTokens: 22_000,
      outputReserveTokens: 8_000,
      reasoningReserveTokens: 1_000,
      safetyMarginTokens: 1_000,
      systemPromptTokenEstimate: 1_500,
      liveToolsSchemaTokenEstimate: 500,
      diagnosticThresholdRatio: 0.8,
      replacementThresholdRatio: 0.92,
      replacementEnabled: true,
      profile: 'balanced',
    })
    expect(legacyBudget).toMatchObject({ availableHistoryBudgetTokens: 20_000, contextWindowStatus: 'known' })
    for (const retired of ['historyMode', 'profile', 'replacementEnabled', 'replacementThresholdRatio', 'diagnosticThresholdRatio', 'outputReserveTokens', 'reasoningReserveTokens', 'safetyMarginTokens']) {
      expect(legacyBudget).not.toHaveProperty(retired)
    }

    expect(normalizeRuntimeContextBudgetMetadata({
      version: 1,
      source: 'chat_handler',
      contextWindowTokens: 1_900_000_000,
      baseContextWindowTokens: 2_000_000_000,
      autoCompactTriggerTokens: 1_800_000_000,
      autoCompactHistoryTriggerTokens: 1_799_000_000,
      contextWindowStatus: 'known',
      contextWindowSource: 'provider_metadata',
      availableHistoryBudgetTokens: 1_899_000_000,
      overheadTokens: 1_000_000,
      estimatedHistoryTokens: 1_700_000_000,
      estimatedPromptTokens: 1_701_000_000,
      systemPromptTokenEstimate: 800_000,
      liveToolsSchemaTokenEstimate: 200_000,
    })).toMatchObject({
      contextWindowTokens: 1_900_000_000,
      baseContextWindowTokens: 2_000_000_000,
      autoCompactTriggerTokens: 1_800_000_000,
      estimatedPromptTokens: 1_701_000_000,
    })

    expect(normalizeRuntimeContextBudgetMetadata({
      version: 1,
      source: 'chat_handler',
      contextWindowTokens: 256_000,
      contextWindowStatus: 'unknown',
      contextWindowSource: 'unknown',
      availableHistoryBudgetTokens: 0,
      overheadTokens: 0,
      estimatedHistoryTokens: 0,
      estimatedPromptTokens: 0,
      systemPromptTokenEstimate: 0,
      liveToolsSchemaTokenEstimate: 0,
    })).toBeUndefined()

    expect(normalizeProviderMessageMetadata({
      providerStats: {
        source: 'hbs_core_tool_surface',
        status: 'warning',
        runtimeStatus: 'model_only',
        toolSurfaceStatus: 'model_only',
        reasonCode: 'hbs_permission_turn_workspace_identity_changed',
        ignored: 'not-allowed',
      },
    })).toEqual({
      providerStats: {
        source: 'hbs_core_tool_surface',
        status: 'warning',
        runtimeStatus: 'model_only',
        toolSurfaceStatus: 'model_only',
        reasonCode: 'hbs_permission_turn_workspace_identity_changed',
      },
    })

    expect(mergeProviderMessageMetadata({
      providerStats: {
        source: 'hbs_core_tool_surface',
        status: 'warning',
        toolSurfaceStatus: 'model_only',
        reasonCode: 'hbs_permission_turn_environment_invalid',
      },
    }, {
      providerStats: { source: 'provider_after_stream', status: 'complete' },
    })).toEqual({
      providerStats: {
        source: 'provider_after_stream',
        status: 'complete',
        toolSurfaceStatus: 'model_only',
        reasonCode: 'hbs_permission_turn_environment_invalid',
      },
    })
  })
})

describe('request usage and prompt accounting merge', () => {
  const usage = (requestSequence: number, liveContextTokens?: number) => ({
    source: 'xai-responses',
    provider: 'xai',
    scope: 'request',
    requestSequence,
    usageEventSemantics: 'final_snapshot',
    rawInputTokenSemantics: 'provider_defined',
    rawOutputTokenSemantics: 'provider_defined',
    totalTokenSemantics: 'provider_reported',
    inputTokens: 6376,
    outputTokens: 575,
    totalTokens: 6951,
    ...(liveContextTokens === undefined ? {} : { liveContextTokens, liveContextSemantics: 'current_request_input' }),
  })
  const contextAccounting = { source: 'chat_handler', stage: 'usage', tokenCountSource: 'provider_usage', anchorTokens: 6376 }
  const observedUsage = (
    requestSequence: number,
    tokens: { inputTokens: number; cacheReadInputTokens?: number; cacheWriteInputTokens?: number },
    requestKind = 'continuation',
  ) => ({
    ...usage(requestSequence),
    ...tokens,
    requestKind,
    requests: [{ requestSequence, requestKind, ...tokens }],
  })

  it.each([true, false])('preserves per-request cache details and their denominators (request list %s)', withList => {
    const first = { requestSequence: 1, inputTokens: 100, cacheReadInputTokens: 20 }
    const next = {
      requestSequence: 2,
      inputTokens: 100,
      cacheReadInputTokens: 40,
      cacheMeasuredInputTokens: 50,
      cacheWriteInputTokens: 10,
      cacheWriteTokensByTtl: { '5m': 10 },
    }
    const meta = mergeProviderMessageMetadata(
      { providerUsage: { ...usage(1), ...first, ...(withList && { requests: [first] }) } },
      { providerUsage: { ...usage(2), ...next, ...(withList && { requests: [next] }) } },
    )
    expect(summarizeSessionCacheUsage([{ id: 'msg', role: 'assistant', meta }])).toMatchObject({
      cachedInputTokens: 60,
      cacheMeasuredInputTokens: 150,
      latest: { cacheMeasuredInputTokens: 50 },
    })
    expect(meta?.providerUsage).toMatchObject({ last: { cacheMeasuredInputTokens: 50, cacheWriteTokensByTtl: { '5m': 10 } } })
    expect(meta?.providerUsage).not.toHaveProperty('cacheWriteTokensByTtl')
  })

  it('retains the cold first request independently from warm cumulative usage and snapshot corrections', () => {
    const first = { providerUsage: observedUsage(1, { inputTokens: 2_000, cacheReadInputTokens: 0, cacheWriteInputTokens: 2_000 }, 'session_start') }
    const second = { providerUsage: observedUsage(2, { inputTokens: 2_500, cacheReadInputTokens: 2_000, cacheWriteInputTokens: 500 }) }
    const warmed = mergeProviderMessageMetadata(first, second)
    const restored = normalizeProviderMessageMetadata(JSON.parse(JSON.stringify(warmed)))
    const correction = { providerUsage: observedUsage(2, { inputTokens: 2_800, cacheReadInputTokens: 2_200, cacheWriteInputTokens: 600 }) }
    const corrected = mergeProviderMessageMetadata(restored, correction)
    const replayed = mergeProviderMessageMetadata(corrected, correction)

    expect(replayed).toEqual(corrected)
    expect(replayed?.providerUsage).toMatchObject({
      inputTokens: 4_800,
      cacheReadInputTokens: 2_200,
      cacheWriteInputTokens: 2_600,
      requests: [
        { requestSequence: 1, requestKind: 'session_start', inputTokens: 2_000, cacheReadInputTokens: 0, cacheWriteInputTokens: 2_000 },
        { requestSequence: 2, requestKind: 'continuation', inputTokens: 2_800, cacheReadInputTokens: 2_200, cacheWriteInputTokens: 600 },
      ],
    })
    expect(mergeProviderMessageMetadata(replayed, first)).toEqual(replayed)
  })

  it('retains missing cache measurements as unknown and merges deltas for the same request', () => {
    const first = { providerUsage: observedUsage(1, { inputTokens: 20 }, 'turn_start') }
    const delta = { providerUsage: { ...observedUsage(1, { inputTokens: 5 }), usageEventSemantics: 'delta' } }
    const result = normalizeProviderMessageMetadata(mergeProviderMessageMetadata(first, delta))
    expect(result?.providerUsage).toMatchObject({ inputTokens: 25, requests: [{ requestSequence: 1, inputTokens: 25 }] })
    expect(result?.providerUsage?.requests?.[0]).not.toHaveProperty('cacheReadInputTokens')
    expect(result?.providerUsage?.requests?.[0]).not.toHaveProperty('cacheWriteInputTokens')
  })

  it('removes a stale prompt anchor when the same billed snapshot is corrected after remote activity is observed', () => {
    const result = mergeProviderMessageMetadata({ providerUsage: usage(1, 6376), contextAccounting }, { providerUsage: usage(1) })
    expect(result?.providerUsage).toMatchObject({ inputTokens: 6376, outputTokens: 575, totalTokens: 6951 })
    expect(result?.providerUsage).not.toHaveProperty('liveContextTokens')
    expect(result).not.toHaveProperty('contextAccounting')
  })

  it('keeps mixed turn cache buckets unknown in summaries and restores totals on a complete correction', () => {
    const first = {
      providerUsage: observedUsage(1, { inputTokens: 2000, cacheReadInputTokens: 1800, cacheWriteInputTokens: 180 }),
      providerStats: { inputTokens: 2000, cachedInputTokens: 1800, cacheReadInputTokens: 1800, cacheWriteInputTokens: 180 },
      providerCacheAttribution: {
        source: 'chat_dispatch_provider_payload',
        inputTokens: 2000,
        cachedInputTokens: 1800,
        cacheMissInputTokens: 200,
        cacheReadRatio: 0.9,
        cacheMissRatio: 0.1,
        cacheCreationInputTokens: 180,
      },
    }
    const missing = { providerUsage: observedUsage(2, { inputTokens: 2000 }) }
    const merged = mergeProviderMessageMetadata(first, missing)
    const result = normalizeProviderMessageMetadata(JSON.parse(JSON.stringify(merged)))
    expect(result?.providerUsage?.inputTokens).toBe(4000)
    expect(result?.providerUsage?.requests?.map(request => request.cacheReadInputTokens)).toEqual([1800, undefined])
    expect(result?.providerUsage?.cumulative?.cacheReadInputTokens).toBeUndefined()
    expect(result?.providerStats?.cachedInputTokens).toBeUndefined()
    expect(result?.providerCacheAttribution).toEqual({ source: 'chat_dispatch_provider_payload', inputTokens: 4000 })
    const stale = normalizeProviderMessageMetadata({
      ...result,
      providerStats: first.providerStats,
      providerUsage: { ...result?.providerUsage, cacheReadInputTokens: 1800, cumulative: { inputTokens: 4000, cacheReadInputTokens: 1800 } },
      providerCacheAttribution: first.providerCacheAttribution,
    })
    expect(stale?.providerUsage?.cacheReadInputTokens).toBeUndefined()
    expect(stale?.providerStats?.cacheReadInputTokens).toBeUndefined()
    expect(stale?.providerCacheAttribution?.cacheReadRatio).toBeUndefined()
    const corrected = normalizeProviderMessageMetadata(mergeProviderMessageMetadata(result, {
      providerUsage: observedUsage(2, { inputTokens: 2000, cacheReadInputTokens: 0, cacheWriteInputTokens: 0 }),
    }))
    expect(corrected?.providerUsage?.cumulative?.cacheReadInputTokens).toBe(1800)
    expect(corrected?.providerCacheAttribution?.cacheReadRatio).toBe(0.45)
    const reloaded = normalizeProviderMessageMetadata({
      ...corrected,
      providerStats: first.providerStats,
      providerCacheAttribution: first.providerCacheAttribution,
    })
    expect(reloaded?.providerStats).toMatchObject({ inputTokens: 4000, cachedInputTokens: 1800, cacheReadInputTokens: 1800 })
    expect(reloaded?.providerCacheAttribution).toMatchObject({
      inputTokens: 4000,
      cachedInputTokens: 1800,
      cacheMissInputTokens: 2200,
      cacheReadRatio: 0.45,
      cacheMissRatio: 0.55,
    })
    const noDenominator = normalizeProviderMessageMetadata(mergeProviderMessageMetadata(first, {
      providerUsage: {
        ...observedUsage(2, { inputTokens: 2000, cacheReadInputTokens: 100 }),
        inputTokens: undefined,
        requests: [{ requestSequence: 2, cacheReadInputTokens: 100 }],
      },
    }))
    expect(noDenominator?.providerUsage?.cumulative?.inputTokens).toBeUndefined()
    expect(noDenominator?.providerStats?.inputTokens).toBeUndefined()
    expect(noDenominator?.providerCacheAttribution?.cacheReadRatio).toBeUndefined()
    expect(noDenominator?.providerCacheAttribution?.cachedInputTokens).toBe(1900)
    expect(noDenominator?.providerUsage?.cacheReadInputTokens).toBe(1900)
  })

  it('clears stale percentages when the final snapshot corrects input to zero and protects newer requests from older corrections', () => {
    const zeroed = normalizeProviderMessageMetadata(mergeProviderMessageMetadata({
      providerUsage: observedUsage(1, { inputTokens: 1000, cacheReadInputTokens: 750 }),
      providerCacheAttribution: {
        source: 'chat_dispatch_provider_payload',
        inputTokens: 1000,
        cachedInputTokens: 750,
        cacheMissInputTokens: 250,
        cacheReadRatio: 0.75,
        cacheMissRatio: 0.25,
      },
    }, { providerUsage: observedUsage(1, { inputTokens: 0, cacheReadInputTokens: 0 }) }))
    expect(zeroed?.providerUsage?.requests).toMatchObject([{ requestSequence: 1, inputTokens: 0, cacheReadInputTokens: 0 }])
    expect(zeroed?.providerCacheAttribution).toMatchObject({ inputTokens: 0, cachedInputTokens: 0, cacheMissInputTokens: 0 })
    expect(zeroed?.providerCacheAttribution).not.toHaveProperty('cacheReadRatio')
    expect(zeroed?.providerCacheAttribution).not.toHaveProperty('cacheMissRatio')

    const guarded = mergeProviderMessageMetadata({
      providerUsage: { ...usage(2, 6376), cacheReadInputTokens: 0 },
      contextAccounting,
    }, {
      providerUsage: { ...usage(1), cacheReadInputTokens: 5000 },
      providerStats: { cachedInputTokens: 5000 },
      providerCacheAttribution: { source: 'chat_dispatch_provider_payload', cachedInputTokens: 5000, cacheReadRatio: 0.78 },
    })
    expect(guarded?.contextAccounting).toEqual(contextAccounting)
    expect(guarded?.providerUsage).toMatchObject({ requestSequence: 2, liveContextTokens: 6376 })
    expect(guarded?.providerStats).toMatchObject({ cachedInputTokens: 0 })
    expect(guarded?.providerCacheAttribution).toMatchObject({ cachedInputTokens: 0, cacheReadRatio: 0 })

    const partialDelta = mergeProviderMessageMetadata({ providerUsage: usage(1, 6376), contextAccounting }, {
      providerUsage: { ...usage(1), usageEventSemantics: 'delta' },
    })
    expect(partialDelta?.contextAccounting).toEqual(contextAccounting)
  })
})
