// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from 'vitest'

import { createProviderToolCallReference } from '../../providers/providerToolCallReference'
import { normalizeRuntimeContextPolicy } from '../runtimeContextPolicy'
import {
  estimateProviderVisibleContext,
  prepareProviderVisibleContext,
  projectProviderVisibleHistoryFromChatMessages,
} from './providerVisibleContextAccounting'
import {
  estimateVisibleRuntimeContextBudget,
  resolveModelAwareRuntimeContextBudget,
  resolveRuntimeContextWindowCapability,
  resolveRuntimeContextWindowTokens,
} from './runtimeContextBudget'
import {
  estimateRuntimePromptImageTokens,
  estimateRuntimePromptImagesTokens,
  parseRuntimePromptImages,
  projectRuntimePromptMessageForProviderVision,
  RUNTIME_PROMPT_IMAGE_MAX_BYTES,
  RUNTIME_PROMPT_IMAGE_OMITTED_TEXT,
  RUNTIME_PROMPT_RESIZED_IMAGE_TOKEN_ESTIMATE,
  runtimePromptImageBase64ByteLength,
  type RuntimePromptImage,
} from './runtimePromptImage'
import { estimateRuntimePromptMessageTokens } from './runtimePromptTokenEstimate'

describe('provider-visible context accounting', () => {
  it.each(['floor', 'authoritative'] as const)('prepared history keeps all accounting fields while adding a draft (%s anchor)', (mode) => {
    const messages = [
      { role: 'user' as const, content: '历史正文', images: [{ type: 'image' as const, mediaType: 'image/png' as const, data: 'AA==', detail: 'auto' as const }] },
      { role: 'assistant' as const, content: '工具结果', toolCalls: [{ id: 'read', name: 'read_file', arguments: { path: 'a.txt' }, status: 'completed' as const, result: 'retained result' }] },
      { role: 'user' as const, content: '保留摘要', isCompactionSummary: true },
    ]
    const input = { messages, imageTokenModel: { provider: 'openai', model: 'gpt-5.6' }, contextWindowTokens: 8192, systemPromptTokenEstimate: 20, liveToolsSchemaTokenEstimate: 30, label: 'Context' }
    const prepared = prepareProviderVisibleContext(input)
    for (const text of ['', '继续工作', 'longer new draft '.repeat(20)]) {
      const additional = text ? [{ role: 'user' as const, content: text }] : []
      const anchor = { providerUsageAnchorTokens: 300, providerUsageAnchorMode: mode, providerUsageAnchorSource: 'provider_usage' as const }
      expect(prepared(additional, anchor)).toEqual(estimateProviderVisibleContext({ ...input, ...anchor, messages: [...messages, ...additional] }))
    }
  })

  describe('Provider-aware image accounting', () => {
    it.each([
      ['google', 'gemini-helium', 1_120, 'provider_documented_rule', 'approximate'],
      ['google-vertex', 'google/gemini-helium', 1_120, 'provider_documented_rule', 'approximate'],
      ['deepseek', 'deepseek-v4-flash-vision-exp', 1024, 'provider_documented_rule', 'upper_bound'],
      ['xai', 'grok-future', 765, 'provider_client_estimate', 'heuristic'],
      ['custom', 'future-vision', 1_844, 'generic_fallback', 'heuristic'],
    ] as const)('uses the same image estimate for %s history, workset, and prompt planning', (
      provider, model, tokens, source, confidence,
    ) => {
      const messages = [{
        role: 'user' as const,
        content: '',
        images: [{ type: 'image' as const, mediaType: 'image/png' as const, data: 'AA==', detail: 'auto' as const }],
      }]
      const imageTokenModel = { provider, model }
      const estimate = estimateProviderVisibleContext({ messages, activeWorksetMessages: messages, imageTokenModel })

      expect(estimate.estimatedProviderPromptTokens).toBe(tokens)
      expect(estimate.activeWorksetTokens).toBe(tokens)
      expect(estimate.imageTokenEstimates).toEqual([{ tokens, source, confidence }])
      expect(estimateRuntimePromptMessageTokens(messages, imageTokenModel)).toBe(tokens)
    })

    it('keeps measured usage authoritative even when a local image estimate is larger', () => {
      const estimate = estimateProviderVisibleContext({
        messages: [{
          role: 'user',
          content: '',
          images: [{ type: 'image', mediaType: 'image/png', data: 'AA==', detail: 'auto' }],
        }],
        imageTokenModel: { provider: 'openai', model: 'gpt-5.6' },
        providerUsageAnchorTokens: 300,
        providerUsageAnchorMode: 'authoritative',
        providerUsageAnchorSource: 'provider_usage',
      })
      expect(estimate.estimatedProviderPromptTokens).toBe(300)
      expect(estimate.usageSource).toBe('provider_usage')
      expect(estimate.imageTokenEstimates).toEqual([{
        tokens: 36_000, source: 'provider_documented_rule', confidence: 'upper_bound',
      }])
    })
  })

  describe('provider-visible history ordering', () => {
    it('keeps displayed program children out of Provider history and context estimates', () => {
      const history = projectProviderVisibleHistoryFromChatMessages([{
        id: 'a',
        role: 'assistant',
        content: '',
        timestamp: 1,
        isComplete: true,
        toolCalls: [
          { id: 'program', name: 'run_tool_script', arguments: { code: 'return 1' }, status: 'completed', result: '1' },
          { id: 'child', parentCallId: 'program', name: 'read', arguments: { path: 'a' }, status: 'completed', result: 'intermediate-must-stay-out' },
        ],
      }])
      expect(JSON.stringify(history)).not.toContain('intermediate-must-stay-out')
      expect(JSON.stringify(history)).toContain('run_tool_script')
    })

    it('preserves bounded tool references and text/tool segment order', () => {
      const providerToolCallRef = createProviderToolCallReference({
        protocol: 'anthropic-messages',
        transcriptKey: `sha256:${'a'.repeat(64)}`,
        turnSequence: 2,
        toolCallId: 'toolu-1',
      })

      expect(projectProviderVisibleHistoryFromChatMessages([{
        id: 'assistant-1',
        role: 'assistant',
        content: 'Inspecting.Done.',
        timestamp: 1,
        isComplete: true,
        toolCalls: [{
          id: 'toolu-1',
          name: 'file_read',
          arguments: { path: 'README.md' },
          status: 'completed',
          result: '{"ok":true}',
          providerToolCallRef,
        }],
        segments: [
          { type: 'text', content: 'Inspecting.' },
          { type: 'tool', toolCallId: 'toolu-1', providerToolCallRef },
          { type: 'text', content: 'Done.' },
        ],
      }])).toEqual([{
        id: 'assistant-1',
        role: 'assistant',
        content: 'Inspecting.Done.',
        toolCalls: [{
          id: 'toolu-1',
          name: 'file_read',
          arguments: { path: 'README.md' },
          status: 'completed',
          result: '{"ok":true}',
          providerToolCallRef,
        }],
        segments: [
          { type: 'text', content: 'Inspecting.' },
          { type: 'tool', toolCallId: 'toolu-1', providerToolCallRef },
          { type: 'text', content: 'Done.' },
        ],
      }])
    })

    it('keeps reused raw ids distinct by Provider turn and drops unscoped ambiguity', () => {
      const reference = (turnSequence: number) => createProviderToolCallReference({
        protocol: 'anthropic-messages',
        transcriptKey: `sha256:${'b'.repeat(64)}`,
        turnSequence,
        toolCallId: 'reused',
      })
      const first = reference(1)
      const second = reference(2)
      const call = (name: string, providerToolCallRef?: typeof first) => ({
        id: 'reused',
        name,
        arguments: {},
        status: 'completed' as const,
        result: `{"name":"${name}"}`,
        ...(providerToolCallRef ? { providerToolCallRef } : {}),
      })

      expect(projectProviderVisibleHistoryFromChatMessages([{
        id: 'assistant-scoped',
        role: 'assistant',
        content: 'Scoped.',
        timestamp: 1,
        isComplete: true,
        toolCalls: [call('file_read', first), call('file_write', second)],
        segments: [
          { type: 'tool', toolCallId: 'reused', providerToolCallRef: first },
          { type: 'tool', toolCallId: 'reused', providerToolCallRef: second },
        ],
      }])[0]).toMatchObject({
        toolCalls: [{ providerToolCallRef: first }, { providerToolCallRef: second }],
        segments: [{ providerToolCallRef: first }, { providerToolCallRef: second }],
      })

      expect(projectProviderVisibleHistoryFromChatMessages([{
        id: 'assistant-ambiguous',
        role: 'assistant',
        content: 'Legacy.',
        timestamp: 2,
        isComplete: true,
        toolCalls: [call('file_read'), call('file_write')],
        segments: [{ type: 'tool', toolCallId: 'reused' }],
      }])).toEqual([{
        id: 'assistant-ambiguous',
        role: 'assistant',
        content: 'Legacy.',
      }])

      const contradictoryReference = createProviderToolCallReference({
        protocol: 'anthropic-messages',
        transcriptKey: `sha256:${'b'.repeat(64)}`,
        turnSequence: 3,
        toolCallId: 'different-id',
      })
      expect(projectProviderVisibleHistoryFromChatMessages([{
        id: 'assistant-contradictory',
        role: 'assistant',
        content: 'Contradictory.',
        timestamp: 3,
        isComplete: true,
        toolCalls: [call('file_read', contradictoryReference)],
        segments: [{
          type: 'tool',
          toolCallId: 'reused',
          providerToolCallRef: contradictoryReference,
        }],
      }])).toEqual([{
        id: 'assistant-contradictory',
        role: 'assistant',
        content: 'Contradictory.',
      }])
    })

    it('does not downgrade a malformed-present reference to legacy history', () => {
      expect(projectProviderVisibleHistoryFromChatMessages([{
        id: 'assistant-malformed-reference',
        role: 'assistant',
        content: 'Readable fallback.',
        timestamp: 4,
        isComplete: true,
        toolCalls: [{
          id: 'call-1',
          name: 'file_read',
          arguments: {},
          status: 'completed',
          result: 'ok',
          providerToolCallRef: undefined,
        }],
        segments: [{
          type: 'tool',
          toolCallId: 'call-1',
          providerToolCallRef: { malformed: true },
        }],
      } as unknown as Parameters<typeof projectProviderVisibleHistoryFromChatMessages>[0][number]]))
        .toEqual([{
          id: 'assistant-malformed-reference',
          role: 'assistant',
          content: 'Readable fallback.',
        }])
    })

    it('keeps canonical Provider references when an old runtime result body is unavailable', () => {
      const reference = (toolCallId: string, turnSequence: number) => (
        createProviderToolCallReference({
          transcriptKey: `sha256:${'c'.repeat(64)}`,
          turnSequence,
          toolCallId,
        })
      )
      const validReference = reference('call-valid', 0)
      const missingReference = reference('call-missing', 1)

      const projected = projectProviderVisibleHistoryFromChatMessages([{
        id: 'assistant-partial',
        role: 'assistant',
        content: 'Before valid.Before missing.Final.',
        timestamp: 1,
        isComplete: true,
        meta: {
          runtimeCapabilityChain: {
            items: [{
              id: 'chain-valid',
              capabilityId: 'builtin:run_command',
              capabilityName: 'run_command',
              status: 'completed',
              ok: true,
              providerToolCallRef: validReference,
              modelVisibleResult: {
                schemaVersion: 1,
                type: 'runtime_capability_result',
                source: 'runtime_capability_execution',
                messageId: 'assistant-partial',
                chainItemId: 'chain-valid',
                capabilityId: 'builtin:run_command',
                capabilityName: 'run_command',
                status: 'completed',
                ok: true,
                recordedAt: 1,
                resultState: 'content-cleared',
                truncated: true,
                marker: 'Compacted result.',
              },
            }, {
              id: 'chain-missing',
              capabilityId: 'builtin:run_command',
              capabilityName: 'run_command',
              status: 'completed',
              ok: true,
              providerToolCallRef: missingReference,
            }],
          },
        },
        segments: [
          { type: 'text', content: 'Before valid.' },
          { type: 'runtime-capability', itemId: 'chain-valid' },
          { type: 'text', content: 'Before missing.' },
          { type: 'runtime-capability', itemId: 'chain-missing' },
          { type: 'text', content: 'Final.' },
        ],
      }])

      expect(projected).toHaveLength(1)
      expect(projected[0]).toMatchObject({
        id: 'assistant-partial',
        role: 'assistant',
        content: 'Before valid.Before missing.Final.',
      })
      expect(projected[0]?.toolCalls?.map((toolCall) => toolCall.providerToolCallRef)).toEqual([
        validReference,
        missingReference,
      ])
      expect(projected[0]?.segments?.filter((segment) => segment.type === 'tool')).toEqual([
        { type: 'tool', toolCallId: 'call-valid', providerToolCallRef: validReference },
        { type: 'tool', toolCallId: 'call-missing', providerToolCallRef: missingReference },
      ])
    })
  })

  describe('provider-visible token estimate provenance', () => {
    it('keeps a request-stage anchor labelled as an estimate even with a complete identity', () => {
      const estimate = estimateProviderVisibleContext({
        messages: [{ role: 'user', content: 'next' }],
        providerUsageAnchorTokens: 12_500,
        providerUsageAnchorMode: 'authoritative',
        providerUsageAnchorSource: 'request_estimate',
        contextWindowTokens: 32_000,
      })

      expect(estimate.usageSource).toBe('estimated')
      expect(estimate.tooltip).toContain('request_estimate')
    })

    it('does not treat an unproven anchor as provider telemetry', () => {
      const estimate = estimateProviderVisibleContext({
        messages: [],
        providerUsageAnchorTokens: 9_000,
        providerUsageAnchorMode: 'authoritative',
        contextWindowTokens: 32_000,
      })

      expect(estimate.usageSource).toBe('estimated')
    })

    it('keeps provider telemetry distinct from an estimated post-usage delta', () => {
      const estimate = estimateProviderVisibleContext({
        messages: [],
        providerUsageAnchorTokens: 9_500,
        providerUsageAnchorMode: 'authoritative',
        providerUsageAnchorSource: 'provider_usage_with_estimated_delta',
        contextWindowTokens: 32_000,
      })

      expect(estimate.usageSource).toBe('provider_usage_with_estimated_delta')
    })

    it('uses the default four UTF-8 bytes per token for 4,000 Han characters', () => {
      const estimate = estimateProviderVisibleContext({
        messages: [{ role: 'user', content: '汉'.repeat(4_000) }],
        contextWindowTokens: 32_000,
      })

      expect(estimate.visibleMessageTokens).toBe(3_000)
      expect(estimate.usageSource).toBe('estimated')
    })

    it.each([
      ['google/gemini-4-hydrogen', 6000],
      ['models/gemini-3.8-flash', 6000],
      ['api_custom::anthropic/claude-sonnet-4-6', 1000],
      ['us.anthropic.claude-opus-4-1-v1:0', 1000],
      ['google/gemma-3', 3000],
      ['other-model', 3000],
    ])('selects text accounting by model for %s on a compatible route', (model, expected) => {
      const estimate = estimateProviderVisibleContext({
        messages: [{ role: 'user', content: '汉'.repeat(4000) }],
        imageTokenModel: { provider: 'custom', model },
      })
      expect(estimate.visibleMessageTokens).toBe(expected)
    })

    it('keeps a missing route capability explicitly unknown', () => {
      const estimate = estimateProviderVisibleContext({
        messages: [{ role: 'user', content: 'custom endpoint' }],
      })

      expect(estimate.contextWindowStatus).toBe('unknown')
      expect(estimate.contextWindowTokens).toBe(0)
      expect(estimate.contextWindowSource).toBe('unknown')
      expect(estimate.shortLabel).toContain('/unknown')
      expect(estimate.tone).toBe('unknown')
    })

    it('shows complete provider prompt pressure against the effective window', () => {
      const estimate = estimateProviderVisibleContext({
        messages: [{ role: 'user', content: '汉'.repeat(1_000) }],
        runtimeContextBudget: {
          version: 1,
          source: 'chat_handler',
          contextWindowTokens: 8_000,
          contextWindowStatus: 'known',
          contextWindowSource: 'provider_catalog',
          availableHistoryBudgetTokens: 0,
          overheadTokens: 9_000,
          estimatedHistoryTokens: 1_000,
          estimatedPromptTokens: 10_000,
          systemPromptTokenEstimate: 2_000,
          liveToolsSchemaTokenEstimate: 2_000,
          providerHistoryOwnership: 'host_full',
        },
      })

      expect(estimate).toMatchObject({
        budgetBasis: 'context_window',
        availableHistoryBudgetTokens: 0,
        ratio: 1.25,
        percentLabel: '125%',
        tone: 'critical',
      })
      expect(estimate.shortLabel).toContain('10k/8.0k (125%)')
    })

    it('includes completed view_image and generate_image tool images in tool result breakdown while excluding deliver_artifact', () => {
      const viewImageCall = {
        id: 'tc-view-1',
        name: 'view_image',
        status: 'completed' as const,
        arguments: { path: '01.png', detail: 'high' },
        result: JSON.stringify({
          ok: true,
          status: 'completed',
          data: {
            imageAvailable: true,
            width: 1075,
            height: 1512,
            detail: 'high',
            mediaType: 'image/png',
          },
        }),
      }
      const generateImageCall = {
        id: 'tc-gen-1',
        name: 'generate_image',
        status: 'completed' as const,
        arguments: { prompt: 'localized bubble' },
        result: JSON.stringify({
          ok: true,
          status: 'completed',
          data: {
            artifact: { id: 'art-1', kind: 'image', path: 'E:/ws/out.png', name: 'out.png' },
          },
        }),
      }
      const deliverArtifactCall = {
        id: 'tc-deliver-1',
        name: 'deliver_artifact',
        status: 'completed' as const,
        arguments: { path: 'E:/ws/out.png' },
        result: JSON.stringify({
          ok: true,
          status: 'completed',
          data: {
            artifacts: [{ id: 'art-1', kind: 'image', path: 'E:/ws/out.png', name: 'out.png' }],
          },
        }),
      }

      const withToolImages = estimateProviderVisibleContext({
        messages: [
          { role: 'user', content: 'localize images' },
          { role: 'assistant', content: '', toolCalls: [viewImageCall, generateImageCall, deliverArtifactCall] },
        ],
        imageTokenModel: { provider: 'api_google', model: 'gemini-4-carbon' },
        contextWindowTokens: 1_000_000,
      })

      const textOnlyBaseline = estimateProviderVisibleContext({
        messages: [
          { role: 'user', content: 'localize images' },
          {
            role: 'assistant',
            content: '',
            toolCalls: [
              { ...viewImageCall, result: viewImageCall.result.replace('"imageAvailable":true', '"imageAvailable":false') },
              { ...generateImageCall, name: 'write_file' },
              deliverArtifactCall,
            ],
          },
        ],
        imageTokenModel: { provider: 'api_google', model: 'gemini-4-carbon' },
        contextWindowTokens: 1_000_000,
      })

      expect(withToolImages.imageTokenEstimates).toHaveLength(2)
      const imageTokensSum = (withToolImages.imageTokenEstimates ?? []).reduce((sum, item) => sum + item.tokens, 0)
      expect(imageTokensSum).toBeGreaterThan(2_000)
      expect(withToolImages.nativeToolResultTokens - textOnlyBaseline.nativeToolResultTokens).toBeGreaterThanOrEqual(
        imageTokensSum - 4,
      )
    })
  })
})

describe('model-aware runtime context budget', () => {
  it('includes attached images with the selected model estimate before usage is available', () => {
    const estimate = estimateVisibleRuntimeContextBudget({
      model: { providerId: 'deepseek', modelId: 'deepseek-v4-flash-vision-exp' },
      messages: [{
        id: 'image-message',
        role: 'user',
        content: '',
        timestamp: 1,
        isComplete: true,
        attachments: [{ type: 'image', name: 'image.png', mimeType: 'image/png', content: 'AA==' }],
      }],
    })
    expect(estimate.estimatedTokens).toBe(1024)
    expect(estimate.contextWindowStatus).toBe('unknown')
  })

  it('does not infer capacity from a static model name', () => {
    expect(resolveRuntimeContextWindowTokens({ provider: 'xai', modelId: 'grok-4.5' })).toBe(0)
    expect(resolveRuntimeContextWindowCapability({
      provider: 'openai',
      modelId: 'gpt-5.6-sol',
    })).toMatchObject({ status: 'unknown', tokens: 0, source: 'unknown' })
    expect(resolveRuntimeContextWindowTokens({ provider: 'anthropic', modelId: 'claude-future' })).toBe(0)
  })

  it('preserves low-window routes without a 256k floor', () => {
    expect(resolveRuntimeContextWindowCapability({
      provider: 'custom',
      modelId: 'small-model',
      contextWindow: 8_000,
    })).toMatchObject({ status: 'known', tokens: 8_000, source: 'provider_metadata' })
  })

  it('uses route, provider catalog, maintained catalog, then scoped user override', () => {
    const model = {
      provider: 'custom',
      modelId: 'same-name',
      contextWindow: 32_000,
      contextWindowSource: 'provider_catalog' as const,
    }
    expect(resolveRuntimeContextWindowCapability(model, {
      routeContextWindowTokens: 8_000,
      maintainedCatalogContextWindowTokens: 64_000,
      userOverrideContextWindowTokens: 128_000,
    })).toMatchObject({ tokens: 8_000, source: 'provider_metadata' })
    expect(resolveRuntimeContextWindowCapability(model, {
      maintainedCatalogContextWindowTokens: 64_000,
      userOverrideContextWindowTokens: 128_000,
    })).toMatchObject({ tokens: 128_000, source: 'user_override' })
    expect(resolveRuntimeContextWindowCapability({ provider: 'custom', modelId: 'same-name' }, {
      maintainedCatalogContextWindowTokens: 64_000,
      userOverrideContextWindowTokens: 128_000,
    })).toMatchObject({ tokens: 128_000, source: 'user_override' })
    expect(resolveRuntimeContextWindowCapability(model)).toMatchObject({
      tokens: 32_000,
      source: 'provider_catalog',
    })
    expect(resolveRuntimeContextWindowCapability({ provider: 'custom', modelId: 'same-name' }, {
      userOverrideContextWindowTokens: 128_000,
    })).toMatchObject({ tokens: 128_000, source: 'user_override' })
  })

  it('partitions the same provider and model across route endpoints', () => {
    const first = resolveRuntimeContextWindowCapability({
      providerId: 'openai',
      backendType: 'native_agent',
      productRoute: 'responses',
      endpointFingerprint: 'ep_0000000000000001',
      modelId: 'same-model',
      modelVersion: '2026-08-10',
      contextWindow: 8_000,
    })
    const second = resolveRuntimeContextWindowCapability({
      providerId: 'openai',
      backendType: 'native_agent',
      productRoute: 'responses',
      endpointFingerprint: 'ep_0000000000000002',
      modelId: 'same-model',
      modelVersion: '2026-08-10',
      contextWindow: 32_000,
    })
    expect(first.identity?.endpointFingerprint).not.toBe(second.identity?.endpointFingerprint)
  })

  it('uses one 95/90 capacity contract without deducting response reserves from input twice', () => {
    const resolved = resolveModelAwareRuntimeContextBudget({
      model: {
        contextWindow: 258_400,
        advertisedContextWindow: 272_000,
        autoCompactTriggerTokens: 244_800,
      },
      systemPromptTokenEstimate: 10_000,
      liveToolsSchemaTokenEstimate: 5_000,
      outputReserveTokenEstimate: 40_000,
      reasoningReserveTokenEstimate: 20_000,
      historyMessageTokenEstimate: 200_000,
    })

    expect(resolved).toMatchObject({
      baseContextWindowTokens: 272_000,
      contextWindowTokens: 258_400,
      autoCompactTriggerTokens: 244_800,
      autoCompactHistoryTriggerTokens: 229_800,
      overheadTokens: 15_000,
      availableHistoryBudgetTokens: 243_400,
      estimatedPromptTokens: 215_000,
    })
  })

  it('derives the same trigger relation from an explicit provider-effective capacity', () => {
    const capability = resolveRuntimeContextWindowCapability({
      contextWindow: 828_000,
      advertisedContextWindow: 1_000_000,
      contextWindowSource: 'provider_metadata',
    })

    expect(capability).toMatchObject({
      status: 'known',
      baseTokens: 1_000_000,
      tokens: 828_000,
      autoCompactTriggerTokens: 784_421,
    })
  })

  it('does not recreate a hidden profile from context-window ratios', () => {
    const resolved = resolveModelAwareRuntimeContextBudget({
      historyMessageTokenEstimate: 190_000,
      model: { contextWindow: 200_000 },
    })

    expect(resolved).toMatchObject({
      outputReserveTokens: 0,
      reasoningReserveTokens: 0,
    })
    expect(resolved).not.toHaveProperty('historyMode')
    expect(resolved).not.toHaveProperty('profile')
    expect(resolved).not.toHaveProperty('replacementEnabled')
  })

  it('ignores legacy persisted context-budget policy while preserving active sources', () => {
    const normalized = normalizeRuntimeContextPolicy({
      version: 1,
      globalTokenBudget: 128_000,
      contextBudget: {
        historyMode: 'full',
        profile: 'custom',
        customContextWindowTokens: 8_000,
        proactiveReplacementEnabled: false,
      },
      sources: [{ id: 'documents', enabled: false, priority: 20, tokenBudget: 4_200 }],
    })

    expect(normalized.globalTokenBudget).toBe(128_000)
    expect(normalized.sources.find((source) => source.id === 'documents')?.enabled).toBe(false)
    expect(normalized).not.toHaveProperty('contextBudget')
  })

  it('keeps unknown route capacity unknown', () => {
    expect(resolveModelAwareRuntimeContextBudget({
      historyMessageTokenEstimate: 190_000,
      model: { provider: 'anthropic', modelId: 'claude-future' },
    })).toMatchObject({
      contextWindowStatus: 'unknown',
      contextWindowTokens: 0,
      availableHistoryBudgetTokens: 0,
    })
  })

  it('does not invent a history budget when fixed overhead exhausts a low window', () => {
    expect(resolveModelAwareRuntimeContextBudget({
      model: { provider: 'custom', modelId: 'tiny-route', contextWindow: 8_000 },
      systemPromptTokenEstimate: 5_000,
      liveToolsSchemaTokenEstimate: 4_000,
    })).toMatchObject({
      availableHistoryBudgetTokens: 0,
    })
  })
})

describe('runtime prompt image tokens, vision projection, and parsing', () => {
  function promptImage(overrides: Partial<RuntimePromptImage> = {}): RuntimePromptImage {
    return {
      type: 'image',
      mediaType: 'image/png',
      data: 'AA==',
      detail: 'auto',
      ...overrides,
    }
  }

  describe('token estimates', () => {
    it('counts padded base64 and rejects interior padding or non-alphabet characters', () => {
      for (const [value, length] of [['+/ab', 3], ['ab8=', 2], ['ab==', 1]] as const) {
        expect(runtimePromptImageBase64ByteLength(value)).toBe(length)
      }
      for (const value of ['', 'a===', 'ab=c', '=abc', '====', 'aa-/', 'a\na=', 'abc']) {
        expect(runtimePromptImageBase64ByteLength(value)).toBeNull()
      }
    })

    it('uses the resized-image estimate for non-original detail', () => {
      for (const detail of ['auto', 'low', 'high'] as const) {
        expect(estimateRuntimePromptImageTokens(promptImage({
          detail,
          width: 8_192,
          height: 8_192,
        }))).toBe(RUNTIME_PROMPT_RESIZED_IMAGE_TOKEN_ESTIMATE)
      }
      expect(RUNTIME_PROMPT_RESIZED_IMAGE_TOKEN_ESTIMATE).toBe(1_844)
    })

    it('counts original-detail 32px patches and caps extreme dimensions', () => {
      expect(estimateRuntimePromptImageTokens(promptImage({ detail: 'original', width: 64, height: 96 }))).toBe(6)
      expect(estimateRuntimePromptImageTokens(promptImage({ detail: 'original', width: 8_192, height: 8_192 }))).toBe(10_000)
      expect(estimateRuntimePromptImageTokens(promptImage({ detail: 'original' }))).toBe(RUNTIME_PROMPT_RESIZED_IMAGE_TOKEN_ESTIMATE)
    })

    it('adds estimates across all images', () => {
      expect(estimateRuntimePromptImagesTokens([
        promptImage(),
        promptImage({ detail: 'original', width: 32, height: 64 }),
      ])).toBe(RUNTIME_PROMPT_RESIZED_IMAGE_TOKEN_ESTIMATE + 2)
      expect(estimateRuntimePromptImagesTokens(undefined)).toBe(0)
    })
  })

  describe('provider-vision projection', () => {
    it('replaces unsupported images with stable placeholders without mutating history', () => {
      const images = [promptImage(), promptImage({ mediaType: 'image/gif' })]
      const message = { role: 'user' as const, content: 'Compare these', images }

      const projected = projectRuntimePromptMessageForProviderVision(message, 'unsupported')

      expect(projected).toEqual({
        role: 'user',
        content: `Compare these\n\n${RUNTIME_PROMPT_IMAGE_OMITTED_TEXT}\n${RUNTIME_PROMPT_IMAGE_OMITTED_TEXT}`,
        images: undefined,
      })
      expect(message.images).toBe(images)
      expect(message.content).toBe('Compare these')
    })

    it('retains images for an explicitly unknown model capability', () => {
      const image = promptImage()
      const message = { role: 'user' as const, content: 'Inspect this', images: [image] }

      const projected = projectRuntimePromptMessageForProviderVision(message, 'unknown')

      expect(projected).toBe(message)
      expect(projected.images).toBe(message.images)
    })

    it('fails closed when the capability plumbing is absent', () => {
      const image = promptImage()

      expect(projectRuntimePromptMessageForProviderVision(
        { role: 'user' as const, content: 'Inspect this', images: [image] },
        undefined,
      )).toEqual({
        role: 'user',
        content: `Inspect this\n\n${RUNTIME_PROMPT_IMAGE_OMITTED_TEXT}`,
        images: undefined,
      })
    })

    it('applies an exact media subset while capability remains unknown', () => {
      const png = promptImage({ mediaType: 'image/png' })
      const jpeg = promptImage({ mediaType: 'image/jpeg' })

      expect(projectRuntimePromptMessageForProviderVision(
        { role: 'user' as const, content: '', images: [png, jpeg] },
        'unknown',
        ['image/jpeg'],
      )).toEqual({
        role: 'user',
        content: RUNTIME_PROMPT_IMAGE_OMITTED_TEXT,
        images: [jpeg],
      })
    })

    it('retains supported media and inserts a placeholder for each omitted image', () => {
      const png = promptImage({ mediaType: 'image/png' })
      const gif = promptImage({ mediaType: 'image/gif' })
      const message = { role: 'user' as const, content: '', images: [png, gif] }

      const projected = projectRuntimePromptMessageForProviderVision(message, 'supported', ['image/png'])

      expect(projected.content).toBe(RUNTIME_PROMPT_IMAGE_OMITTED_TEXT)
      expect(projected.images).toEqual([png])
      expect(projected.images).not.toBe(message.images)
    })

    it('treats an explicit empty media-type set as supporting no images', () => {
      const image = promptImage({ mediaType: 'image/png' })

      expect(projectRuntimePromptMessageForProviderVision(
        { role: 'user' as const, content: 'Inspect this', images: [image] },
        'supported',
        [],
      )).toEqual({
        role: 'user',
        content: `Inspect this\n\n${RUNTIME_PROMPT_IMAGE_OMITTED_TEXT}`,
        images: undefined,
      })
    })
  })

  it('accepts a valid durable image above the separate upload limit', () => {
    const oversizedData = 'AAAA'.repeat(Math.ceil((RUNTIME_PROMPT_IMAGE_MAX_BYTES + 1) / 3))

    expect(parseRuntimePromptImages([promptImage({ data: oversizedData })])).toHaveLength(1)
  })
})
