// SPDX-License-Identifier: MPL-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createHarnessCore,
  decodeHarnessContent,
  decodeHarnessSessionSnapshot,
  DEFAULT_HARNESS_CONFIG,
  HARNESS_TOOL_SIZED_IMAGE_INDICES,
  projectCompactionSourceMessages,
  projectModelMessages,
  readToolSizedImageHint,
  type HarnessEvent,
  type HarnessImagePart,
  type HarnessModel,
  type HarnessModelEvent,
  type HarnessModelMessage,
  type HarnessModelRequest,
} from '@hongbaoshu/harness-core'

vi.mock('electron', async () => (await import('../../test-support/electron-mock')).createElectronMock().electronMock)
vi.mock('../providers/testing/provider-vcr-harness', async importOriginal => ({
  ...await importOriginal<typeof import('../providers/testing/provider-vcr-harness')>(),
  runProviderVcr: async (input: { create: () => Promise<unknown> }) => input.create(),
}))

import type { ProviderConfig } from './types'
import { OFFICIAL_API_PROVIDER_PRESETS } from '@shared/providers/providerDefaults'
import { resolveComputerUseVisionBudget } from '../computer-use/vision-budget-adapter'
import {
  estimateProviderImageTokens,
  type ProviderImageMediaResolution,
} from '@shared/runtime/context/providerImageTokenEstimate'
import {
  createProviderVisionProjectionIdentity,
  isProviderImageMediaTypeSupported,
  resolveProviderPromptImageSupport,
  resolveProviderVisionCapability,
} from '../providers/capabilities/provider-vision-capability'
import { createProviderImagePreparation } from './provider-manager-image-preparation'
import { SessionRegexRuntime } from '../harness/regex/session-regex-runtime'
import { bindAnswerProjection } from '../harness/sessions/repeated-context'
import { observeProviderRequestManifests, providerPreparationTiming } from '../providers/protocol/provider-request-manifest-observer'
import { readBundledMaintainedModelCatalogSnapshot } from '../providers/catalog/bundled-maintained-model-catalog'
import { clearMainContextCapabilitySnapshotForTest } from '../providers/capabilities/main-context-capability-registry'
import { replaceMainMaintainedModelCatalogForTest } from '../providers/catalog/main-maintained-model-catalog'
import { createMaintainedModelCatalogSnapshot } from '../providers/catalog/maintained-model-catalog'
import * as imagePrepModule from '../providers/assets/provider-image-preparation'
import { readProviderRequestFailure, withProviderRequestFailure } from '../providers/protocol/provider-request-failure'
import { encodeFixture, fixtureMetadata } from '../providers/assets/test-support/image-fixtures.mts'
import { paddedPng } from '../providers/assets/test-support/padded-png'
import {
  createProviderImageSidecar,
  projectRuntimeImagePart,
  takeProviderImageSidecarRuntimePromptImage,
} from '../providers/assets/provider-image-sidecar'
import { projectHbsHostToolOutcomeToHarnessToolResult } from '../harness/tool-bindings/tool-resolver'
import { createAnthropicHarnessModel, type AnthropicHarnessModelTransport } from '../providers/anthropic/anthropic-harness-model'
import {
  createOpenAICompatibleHarnessModel,
  type OpenAICompatibleHarnessModelClient,
} from '../providers/openai-compatible/openai-compatible-harness-model'
import { createResponsesHarnessModel, type ResponsesHarnessModelTransport } from '../providers/openai-responses/harness-model'
import { providerWireImageBytes } from '../providers/assets/provider-image-request-budget'
import { createTestHarnessModelRequest, createTestProviderConfig, textPart } from '../providers/test-support'

async function collectEvents(events: AsyncIterable<HarnessEvent>) {
  const result: HarnessEvent[] = []
  for await (const event of events) result.push(event)
  return result
}

describe('estimateProviderImageTokens', () => {
  const AUTO_IMAGE = Object.freeze({ detail: 'auto' as const })

  it('covers every API preset with one desktop policy and a traceable planning estimate', () => {
    // Width/height are the actual 16:9 outputs after Windows grid snapping.
    const cases = [
      ['openai', 'gpt-6.3-astra', 1056, 576, 'original', 713, 'provider_documented_rule'],
      ['deepseek', 'deepseek-flash', 1280, 720, 'high', 578, 'provider_documented_rule'],
      ['anthropic', 'claude-sonnet-5-6', 1568, 896, 'auto', 1792, 'provider_documented_rule'],
      ['google', 'gemini-4-neon', 1920, 1080, 'original', 2240, 'provider_documented_rule'],
      ['google-vertex', 'google/gemini-3-pro', 1920, 1080, 'original', 2240, 'provider_documented_rule'],
      ['qwen', 'qwen4-max', 1280, 720, 'high', 882, 'provider_documented_rule'],
      ['volcengine', 'doubao-seed-2-1-pro-260915', 1280, 720, 'high', 1280, 'provider_documented_rule'],
      ['zhipuai', 'glm-5.4', 1344, 756, 'high', 1296, 'provider_client_estimate'],
      ['xai', 'grok-4.5', 1280, 720, 'high', 765, 'provider_client_estimate'],
      ['moonshotai', 'kimi-k3', 1280, 720, 'high', 2000, 'provider_client_estimate'],
      ['tencent_hunyuan', 'hy4', 1280, 720, 'high', 1844, 'generic_fallback'],
      ['minimax', 'MiniMax-M3.1-Flash', 1280, 720, 'high', 1844, 'generic_fallback'],
      ['xiaomi_mimo', 'mimo-v2.6-pro', 1280, 720, 'high', 1844, 'generic_fallback'],
      ['meta_muse', 'muse-spark-1.1', 1280, 720, 'high', 1844, 'generic_fallback'],
    ] as const
    expect(cases.map(([id]) => id).sort()).toEqual(OFFICIAL_API_PROVIDER_PRESETS.map(item => item.id).sort())
    for (const [provider, model, width, height, detail, tokens, source] of cases) {
      const { targetSizing } = resolveComputerUseVisionBudget({ provider, model })
      expect(targetSizing, provider).toMatchObject({ max_long_edge: width, detail_hint: detail })
      expect(estimateProviderImageTokens({ provider, model, image: { width, height, detail: targetSizing.detail_hint } }),
        provider).toMatchObject({ tokens, source })
    }
  })

  it.each(['deepseek-flash', 'deepseek-v4-flash', ' DEEPSEEK-V4-FLASH-VISION-EXP '])('uses the Flash vision upper bound for %s', model => {
    expect(estimateProviderImageTokens({ provider: ' DeepSeek ', model, image: AUTO_IMAGE })).toEqual({
      tokens: 1024,
      source: 'provider_documented_rule',
      confidence: 'upper_bound',
    })
    expect(estimateProviderImageTokens({
      provider: 'deepseek',
      model: 'deepseek-v4-flash-vision-exp-preview',
      image: AUTO_IMAGE,
    })).toEqual({
      tokens: 1_844,
      source: 'generic_fallback',
      confidence: 'heuristic',
    })
  })

  it.each([
    [1024, 576, 366], [1280, 720, 578], [720, 1280, 591],
    [1600, 900, 882], [1920, 1080, 968], [3840, 2160, 968],
    [512, 512, 184],
  ])('matches the Flash calculator at %d × %d without charging the full cap', (width, height, tokens) => {
    for (const model of ['deepseek-flash', 'deepseek-v4.1-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp']) {
      for (const detail of ['auto', 'high', 'original'] as const) {
        expect(estimateProviderImageTokens({ provider: 'deepseek', model, image: { width, height, detail } }))
          .toMatchObject({ tokens, confidence: 'approximate' })
      }
    }
  })

  it.each([
    ['anthropic', 'claude-opus-4-6', 1075, 1520, 1551],
    ['anthropic', 'claude-opus-4-7', 1075, 1520, 2145],
    ['anthropic', 'claude-opus-4-6-20260501', 3840, 2160, 1560],
    ['anthropic', 'claude-sonnet-5-6', 3840, 2160, 4784],
    ['google-vertex', 'publishers/anthropic/models/claude-opus-5-6@default', 2048, 1152, 3108],
    ['google-vertex', 'anthropic/claude-sonnet-4-6@20260205', 2000, 1500, 1564],
    ['google-vertex', 'publishers/google/models/gemini-3.1-pro', 1024, 768, 2240],
    ['google', 'models/gemini-3.8-flash', 1280, 720, 2240],
    ['qwen', 'qwen4-max', 1280, 720, 882],
    ['qwen', 'qwen4-plus', 1280, 752, 962],
    ['qwen', 'qwen4-flash', 32, 32, 66],
    ['qwen', 'qwen4-max', 8192, 8192, 16386],
    ['qwen', 'qwen3.8-plus', 8192, 8192, 2502],
    ['volcengine', 'doubao-seed-2-1-pro-260915', 1280, 960, 1280],
    ['volcengine', 'doubao-seed-2.2-turbo', 3840, 2160, 1280],
    ['tencent_hunyuan', 'hy-vision', 768, 768, 602],
    ['tencent_hunyuan', 'hunyuan-vision', 1024, 1024, 1058],
  ] as const)('uses model-specific geometry for %s / %s at %d × %d', (provider, model, width, height, tokens) => {
    expect(estimateProviderImageTokens({ provider, model, image: { width, height, detail: 'original' } }))
      .toMatchObject({ tokens, source: 'provider_documented_rule' })
  })

  it('uses low detail only where its meaning is documented and leaves other identities alone', () => {
    const low = (provider: string, model: string) =>
      estimateProviderImageTokens({ provider, model, image: { detail: 'low', width: 1280, height: 960 } })
    expect(low('deepseek', 'deepseek-flash').tokens).toBe(184)
    expect(low('volcengine', 'doubao-seed-2-0-pro').tokens).toBe(697)
    expect(low('volcengine', 'doubao-seed-2-2-pro').tokens).toBe(300)
    for (const [provider, model] of [
      ['tencent_hunyuan', 'hy-vision'], ['tencent_hunyuan', 'deepseek-flash'], ['volcengine', 'ep-123'],
      ['volcengine', 'doubao-seed-2-12-pro'], ['qwen', 'qwen40-max'], ['deepseek', 'deepseek-v4.1-flash-other'],
    ] as const) expect(low(provider, model).source).toBe('generic_fallback')
  })

  it.each([
    ['low', 280],
    ['medium', 560],
    ['high', 1_120],
    ['ultra_high', 2_240],
  ] as const)('uses the Gemini 4 %s media-resolution estimate', (mediaResolution, tokens) => {
    expect(estimateProviderImageTokens({
      provider: ' GOOGLE ',
      model: ' GEMINI-4-HYDROGEN ',
      image: AUTO_IMAGE,
      mediaResolution,
    })).toEqual({
      tokens,
      source: 'provider_documented_rule',
      confidence: 'approximate',
    })
  })

  it('handles Gemini 4 media-resolution fallbacks and AI Studio / Vertex prefixed models', () => {
    expect(estimateProviderImageTokens({ provider: 'google', model: 'gemini-4-neon', image: AUTO_IMAGE }).tokens).toBe(1_120)
    expect(estimateProviderImageTokens({
      provider: 'google',
      model: 'gemini-4-hydrogen',
      image: AUTO_IMAGE,
      mediaResolution: 'future' as ProviderImageMediaResolution,
    }).tokens).toBe(1_120)
    expect(estimateProviderImageTokens({ provider: 'google', model: 'gemini-4-carbon', image: { detail: 'low' } }).tokens).toBe(280)
    expect(estimateProviderImageTokens({
      provider: 'google-vertex',
      model: 'google/gemini-4-carbon',
      image: { detail: 'original' },
    }).tokens).toBe(2_240)
    expect(estimateProviderImageTokens({ provider: 'google', model: 'gemini-4-argon', image: AUTO_IMAGE })).toEqual({
      tokens: 1_120,
      source: 'provider_documented_rule',
      confidence: 'approximate',
    })
    expect(estimateProviderImageTokens({
      provider: 'google',
      model: 'models/gemini-4-carbon',
      image: AUTO_IMAGE,
      mediaResolution: 'low',
    }).tokens).toBe(280)
    expect(estimateProviderImageTokens({
      provider: 'google-vertex',
      model: 'google/gemini-4-neon',
      image: AUTO_IMAGE,
      mediaResolution: 'medium',
    }).tokens).toBe(560)
    expect(estimateProviderImageTokens({
      provider: 'google-vertex',
      model: 'google/gemini-4-argon',
      image: AUTO_IMAGE,
      mediaResolution: 'ultra_high',
    }).tokens).toBe(2_240)
  })

  it('does not broaden Gemini rules to another provider or an unrelated generation', () => {
    for (const input of [
      { provider: 'custom', model: 'gemini-4-hydrogen' },
      { provider: 'custom', model: 'gemini-4-argon' },
      { provider: 'google', model: 'gemini-30-flash' },
      { provider: 'google', model: 'gemini-40-argon' },
      { provider: 'google-vertex', model: 'google/gemini-40-argon' },
    ]) {
      expect(estimateProviderImageTokens({ ...input, image: AUTO_IMAGE })).toEqual({
        tokens: 1_844,
        source: 'generic_fallback',
        confidence: 'heuristic',
      })
    }
  })

  it.each([
    ['low', 1_024, 1_024, 308],
    ['low', 3840, 2160, 173],
    ['high', 4096, 512, 2458],
    ['high', 2048, 2048, 3000],
    ['high', 1_600, 1_600, 3_000],
    ['original', 3_200, 3_200, 12_000],
    ['auto', 6_400, 4_800, 36_000],
  ] as const)('applies the GPT-6 32x32 patch rule for %s detail', (detail, width, height, tokens) => {
    expect(estimateProviderImageTokens({
      provider: 'openai',
      model: 'gpt-6',
      image: { detail, width, height },
    })).toEqual({
      tokens,
      source: 'provider_documented_rule',
      confidence: 'upper_bound',
    })
  })

  it('rounds GPT-6 patch multipliers upward, accepts exact family suffixes, and defaults omitted detail to auto', () => {
    expect(estimateProviderImageTokens({
      provider: ' OPENAI-CODEX ',
      model: ' GPT-6.2-SOL ',
      image: { detail: 'original', width: 33, height: 32 },
    })).toEqual({
      tokens: 3,
      source: 'provider_documented_rule',
      confidence: 'upper_bound',
    })
    expect(estimateProviderImageTokens({
      provider: 'openai',
      model: 'gpt-6-luna',
      image: { width: 3_200, height: 3_200 },
    })).toEqual({
      tokens: 12_000,
      source: 'provider_documented_rule',
      confidence: 'upper_bound',
    })
  })

  it.each([
    ['low', 308],
    ['high', 3_000],
    ['original', 36_000],
    ['auto', 36_000],
  ] as const)('uses the GPT-6 %s cap when dimensions are absent or incomplete', (detail, tokens) => {
    expect(estimateProviderImageTokens({
      provider: 'openai',
      model: 'gpt-6.1-terra',
      image: { detail, width: 640 },
    }).tokens).toBe(tokens)
    expect(estimateProviderImageTokens({
      provider: 'openai-codex',
      model: 'gpt-6.3-astra',
      image: { detail, data: 'AAAA' },
    })).toMatchObject({ tokens, confidence: 'upper_bound' })
  })

  it('uses each model’s actual detail caps and keeps independent provider heuristics', () => {
    const estimate = (provider: string, model: string) => estimateProviderImageTokens({
      provider, model, image: { detail: 'original', width: NaN, height: 16 },
    })
    expect(estimate('openai', 'gpt-5.4').tokens).toBe(12_000)
    expect(estimate('openai', 'gpt-5-nano').tokens).toBe(2_304)
    expect(estimate('qwen', 'qwen3-vl')).toMatchObject({ tokens: 2562, confidence: 'upper_bound' })
    expect(estimate('anthropic', 'claude-sonnet-4-6').tokens).toBe(1_568)
    expect(estimate('anthropic', 'claude-sonnet-5-6').tokens).toBe(4_784)
  })

  it.each(['png', 'jpeg', 'gif', 'webp'] as const)('recovers legacy %s attachment size from inline bytes', async format => {
    const bytes = await encodeFixture(
      { create: { width: 97, height: 65, channels: 4, background: 'blue' } },
      format === 'gif' ? { format, delay: [100] } : { format },
    )
    const model = { provider: 'openai', model: 'gpt-6.1-terra' }
    const image = { data: bytes.toString('base64'), detail: 'original' as const }
    expect(estimateProviderImageTokens({ ...model, image }).tokens).toBe(15)
    expect(estimateProviderImageTokens({ ...model, image: { ...image, width: 1600, height: 896 } }).tokens).toBe(1_680)
    expect(estimateProviderImageTokens({ ...model, image: { ...image, data: image.data.slice(0, 12) } }).tokens).toBe(36_000)
  })

  it.each([
    ['openai', 'gpt-4o', 1024, 1024, 765],
    ['openai', 'gpt-4o', 512, 512, 255],
    ['openai', 'gpt-4o', 4096, 512, 765],
    ['google', 'gemini-2.5-pro', 384, 384, 258],
    ['google-vertex', 'google/gemini-2.5-flash', 960, 540, 1548],
    ['qwen', 'qwen3.5-plus', 32, 32, 66],
    ['openai', 'gpt-4.1-mini', 32, 32, 2],
    ['openai', 'gpt-5.1', 1024, 1024, 630],
    ['qwen', 'qwen2.5-vl', 280, 280, 102],
  ] as const)('estimates %s %s from known dimensions', (provider, model, width, height, tokens) => {
    expect(estimateProviderImageTokens({ provider, model, image: { width, height } }).tokens).toBe(tokens)
  })

  it('does not apply GPT-6 rules to lookalike models or unrelated providers', () => {
    for (const input of [
      { provider: 'openai', model: 'gpt-60' },
      { provider: 'custom', model: 'gpt-6' },
    ]) {
      expect(estimateProviderImageTokens({ ...input, image: AUTO_IMAGE })).toEqual({
        tokens: 1_844,
        source: 'generic_fallback',
        confidence: 'heuristic',
      })
    }
  })

  it('distinguishes client estimates for xAI, Kimi and GLM from official GPT and Claude rules', () => {
    expect(estimateProviderImageTokens({ provider: ' XAI ', model: ' Grok-4.5 ', image: AUTO_IMAGE })).toEqual({
      tokens: 765,
      source: 'provider_client_estimate',
      confidence: 'heuristic',
    })
    expect(estimateProviderImageTokens({ provider: ' MOONSHOTAI ', model: ' KIMI-K2.5 ', image: AUTO_IMAGE })).toEqual({
      tokens: 2_000,
      source: 'provider_client_estimate',
      confidence: 'heuristic',
    })
    expect(estimateProviderImageTokens({
      provider: 'openai',
      model: 'gpt-6-mini',
      image: { detail: 'original', width: 2_048, height: 1_024 },
    })).toEqual({
      tokens: Math.ceil(64 * 32 * 1.2),
      source: 'provider_documented_rule',
      confidence: 'upper_bound',
    })
    expect(estimateProviderImageTokens({
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      image: { detail: 'auto', width: 1_568, height: 896 },
    })).toEqual({
      tokens: 1_560,
      source: 'provider_documented_rule',
      confidence: 'approximate',
    })
    expect(estimateProviderImageTokens({
      provider: 'zhipuai',
      model: 'glm-4.6v',
      image: { detail: 'high', width: 1_344, height: 756 },
    })).toEqual({
      tokens: 48 * 27,
      source: 'provider_client_estimate',
      confidence: 'heuristic',
    })
  })

  it('uses the generic heuristic for unknown or incomplete identities without admitting images', () => {
    for (const input of [
      { provider: 'zhipuai', model: 'glm-future-vision' },
      { provider: 'x-ai', model: 'grok-4.5' },
      { provider: 'xai', model: '   ' },
      { provider: undefined, model: 'future-model' },
    ]) {
      const estimate = estimateProviderImageTokens({ ...input, image: AUTO_IMAGE })
      expect(estimate).toEqual({
        tokens: 1_844,
        source: 'generic_fallback',
        confidence: 'heuristic',
      })
      expect(estimate).not.toHaveProperty('supported')
    }
  })
})

describe('resolveProviderVisionCapability', () => {
  beforeEach(() => {
    clearMainContextCapabilitySnapshotForTest()
    const snapshot = readBundledMaintainedModelCatalogSnapshot()
    replaceMainMaintainedModelCatalogForTest({
      peek: () => snapshot,
      get: async () => snapshot,
    })
  })

  afterEach(() => {
    replaceMainMaintainedModelCatalogForTest(undefined)
    clearMainContextCapabilitySnapshotForTest()
  })

  it('prefers exact Provider model metadata over maintained catalog data', () => {
    expect(resolveProviderVisionCapability({ provider: 'openai', model: 'gpt-5', inputModalities: ['text', 'image'] })).toBe('supported')
    expect(resolveProviderVisionCapability({
      provider: 'openai-codex',
      model: 'gpt-6.2-sol',
      endpoint: 'https://chatgpt.com/backend-api',
      inputModalities: ['image', 'text'],
    })).toBe('supported')
    expect(resolveProviderVisionCapability({
      provider: 'anthropic',
      model: 'claude-sonnet-4',
      endpoint: 'https://api.anthropic.com/v1/messages',
      inputModalities: ['text', 'image'],
    })).toBe('supported')
    expect(resolveProviderVisionCapability({
      provider: 'deepseek',
      model: 'deepseek-v4-flash-vision-exp',
      inputModalities: ['text'],
    })).toBe('unsupported')
  })

  it('uses exact models.dev input modalities on official endpoints and observes live catalog refreshes', () => {
    expect(resolveProviderVisionCapability({
      provider: 'deepseek',
      model: 'deepseek-v4-flash-vision-exp',
      endpoint: 'https://api.deepseek.com/v1',
    })).toBe('supported')
    for (const endpoint of ['https://api.minimax.cn/anthropic', 'https://api.minimaxi.com/anthropic', 'https://api.minimax.io/v1']) {
      expect(resolveProviderVisionCapability({ provider: 'minimax', model: 'MiniMax-M4', endpoint })).toBe('supported')
    }

    const snapshot = createMaintainedModelCatalogSnapshot([{
      providerId: 'deepseek',
      modelId: 'future-vision-without-context',
      inputModalities: ['text', 'image'],
    }], {
      sourceUrl: 'https://models.dev/api.json',
      identity: 'models-dev:future-vision',
      loadedAt: 123,
    })
    replaceMainMaintainedModelCatalogForTest({ peek: () => snapshot, get: async () => snapshot })
    expect(resolveProviderVisionCapability({
      provider: 'deepseek',
      model: 'future-vision-without-context',
      endpoint: 'https://api.deepseek.com/v1',
    })).toBe('supported')
  })

  it('keeps exact Codex fallbacks image-capable before model discovery', () => {
    clearMainContextCapabilitySnapshotForTest()
    replaceMainMaintainedModelCatalogForTest({ peek: () => null, get: async () => null })
    expect(resolveProviderVisionCapability({
      provider: 'openai-codex',
      model: 'gpt-6.2-sol',
      endpoint: 'https://chatgpt.com/backend-api',
    })).toBe('supported')
  })

  it('keeps custom endpoints, incomplete identities, text-only, and unknown models cleanly separated', () => {
    expect(resolveProviderVisionCapability({ provider: 'openai', model: 'gpt-6-sol', endpoint: 'https://example.com/v1' })).toBe('unknown')
    expect(resolveProviderVisionCapability({ provider: 'openai', model: null })).toBe('unknown')
    expect(resolveProviderVisionCapability({ provider: 'xai', model: 'grok-4.5', endpoint: 'https://example.com/v1' })).toBe('unknown')
    expect(resolveProviderVisionCapability({
      provider: 'openai-codex',
      model: 'gpt-6.2-sol',
      endpoint: 'https://example.com/backend-api',
    })).toBe('unknown')
    expect(resolveProviderVisionCapability({ provider: 'deepseek', model: 'deepseek-chat', inputModalities: ['text'] })).toBe('unsupported')
    expect(resolveProviderVisionCapability({ provider: 'deepseek', model: 'deepseek-future-model' })).toBe('unknown')
  })

  it('accepts Host-readable originals and resolves prompt image support, overrides, and projection identity', () => {
    expect(isProviderImageMediaTypeSupported({ provider: 'xai', model: 'grok-4.5', inputModalities: ['text', 'image'], mediaType: 'image/png' })).toBe(true)
    expect(isProviderImageMediaTypeSupported({ provider: 'xai', model: 'grok-4.5', inputModalities: ['text', 'image'], mediaType: 'image/webp' })).toBe(true)
    expect(isProviderImageMediaTypeSupported({ provider: 'openai', model: 'gpt-5', inputModalities: ['text', 'image'], mediaType: 'image/webp' })).toBe(true)

    expect(resolveProviderPromptImageSupport({
      enabled: true,
      provider: 'xai',
      model: 'grok-4.5',
      inputModalities: ['text', 'image'],
    })).toEqual({
      capability: 'supported',
      mediaTypes: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'],
    })
    expect(resolveProviderPromptImageSupport({
      enabled: true,
      provider: 'xai',
      model: 'grok-4.5',
      inputModalities: ['text', 'image'],
      capabilityOverride: 'supported',
      mediaTypesOverride: ['image/webp', 'image/png'],
    })).toEqual({
      capability: 'supported',
      mediaTypes: ['image/png', 'image/webp'],
    })
    expect(resolveProviderPromptImageSupport({
      enabled: false,
      provider: 'openai',
      model: 'gpt-5',
      inputModalities: ['text', 'image'],
    })).toEqual({ capability: 'unsupported' })

    for (const provider of ['xai', 'custom-openai-compatible']) {
      expect(resolveProviderPromptImageSupport({
        enabled: true,
        provider,
        model: 'future-vision-model',
        endpoint: 'https://models.example.test/v1',
      })).toEqual({
        capability: 'unknown',
        mediaTypes: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'],
      })
    }

    expect(resolveProviderPromptImageSupport({
      enabled: true,
      provider: 'custom-openai-compatible',
      model: 'vision-model',
      endpoint: 'https://models.example.test/v1',
      inputModalities: ['text'],
      capabilityOverride: 'supported',
      mediaTypesOverride: ['image/webp', 'image/png'],
    })).toEqual({
      capability: 'supported',
      mediaTypes: ['image/png', 'image/webp'],
    })
    expect(resolveProviderPromptImageSupport({
      enabled: true,
      provider: 'custom-openai-compatible',
      model: 'vision-model',
      endpoint: 'https://models.example.test/v1',
      capabilityOverride: 'supported',
      mediaTypesOverride: [],
    })).toEqual({
      capability: 'supported',
      mediaTypes: [],
    })

    expect(createProviderVisionProjectionIdentity({ capability: 'supported', mediaTypes: ['image/webp', 'image/png'] }))
      .toBe('vision-projection@3:supported:image/png,image/webp')
    expect(createProviderVisionProjectionIdentity({ capability: 'supported', mediaTypes: [] }))
      .toBe('vision-projection@3:supported:none')
    expect(createProviderVisionProjectionIdentity({ capability: 'unknown', mediaTypes: ['image/png'] }))
      .toBe('vision-projection@3:unknown:image/png')
    expect(createProviderVisionProjectionIdentity({ capability: 'unknown' }))
      .toBe('vision-projection@3:unknown:*')
    expect(createProviderVisionProjectionIdentity({ capability: undefined }))
      .toBe('vision-projection@3:unsupported:none')
  })
})

describe('image adaptation at the pinned model lease', () => {
  const boundary = { sessionId: 'image-turn', modelIdentity: 'vision' }
  const config = createTestProviderConfig({ provider: 'custom', baseUrl: 'https://vision.example/v1', model: 'vision' })
  const prepareHarnessModelLeaseImages: ReturnType<typeof createProviderImagePreparation>['wrap'] = (...args) =>
    createProviderImagePreparation().wrap(...args)
  const failure = (status: number, message: string) =>
    withProviderRequestFailure({ type: 'error' as const, code: `http_${status}`, message, retryable: false }, Object.assign(new Error(message), { status }))

  async function picture(width = 320, height = 160) {
    const data = await encodeFixture({ create: { width, height, channels: 4, background: 'blue' } })
    return { type: 'image' as const, source: { type: 'base64' as const, mediaType: 'image/png', data: data.toString('base64') } }
  }

  it('overlaps preparation only for the current delegated frame, not a file with the same name or a later turn', async () => {
    const frame = { ...await picture(), name: 'live.png' }
    const order: string[] = []
    const raw: HarnessModel = { async *stream(request) {
      order.push('sample')
      expect(providerPreparationTiming(request.cacheHint)?.imageInputMs).toEqual(expect.any(Number))
      yield { type: 'text_delta', delta: 'Done' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    const lease = prepareHarnessModelLeaseImages({ model: raw, release() {} }, config, boundary, raw,
      (_session, _model, _signal, turn) => { order.push('prepare:' + turn) })
    const projection = bindAnswerProjection('openai', lease.model!, new SessionRegexRuntime(boundary.sessionId, {}, []), undefined)
    const adapter: HarnessModel = { async *stream(request) {
      const detach = observeProviderRequestManifests(request.cacheHint, vi.fn(), vi.fn())
      try { yield* projection.answerModel.stream(request) } finally { detach() }
    } }
    const core = createHarnessCore({ model: adapter, compactor: null })
    try {
      for (const turnId of ['upload', 'delegation', 'later']) {
        const events = await collectEvents(core.runTurn({
          sessionId: boundary.sessionId, turnId, lifecycle: projection.lifecycle, modelId: boundary.modelIdentity,
          message: turnId === 'later' ? [textPart('Next')] : [textPart('Inspect'), frame],
          ...(turnId === 'delegation' && { metadata: { hbsVoiceDelegatedTurnV1: { schemaVersion: 1, internal: true, callId: 'call' } } }),
        }))
        expect(events.at(-1)?.type).toBe('turn_completed')
      }
      expect(order).toEqual(['sample', 'prepare:delegation', 'sample', 'sample'])
    } finally { lease.release() }
  })

  it.each(['google', 'openai'] as const)('strips trailing bytes only on the %s send copy, including original images', async provider => {
    const create = { width: 22, height: 16, channels: 3 as const, background: 'blue' }
    const jpeg = await encodeFixture({ create }, { format: 'jpeg' })
    const png = await encodeFixture({ create })
    const attached = (bytes: Buffer) => Buffer.concat([bytes, Buffer.alloc(1_604, 123)]).toString('base64')
    const originals = [attached(jpeg), attached(png)]
    const calls: HarnessModelRequest[] = []
    const lease = prepareHarnessModelLeaseImages({
      model: { async *stream(request) { calls.push(request); yield { type: 'done' } } }, release() {},
    }, createTestProviderConfig({ provider }), boundary)
    const request = createTestHarnessModelRequest({
      sessionId: boundary.sessionId, modelId: 'vision', turnId: 'attachments',
      messages: [{ role: 'user', content: [
        { type: 'image', detail: 'original', source: { type: 'base64', mediaType: 'image/jpeg', data: originals[0]! } },
        { type: 'image', detail: 'high', source: { type: 'base64', mediaType: 'image/png', data: originals[1]! } },
      ] }],
    })
    const images = (input: HarnessModelRequest) => input.messages[0]!.content.flatMap(part =>
      part.type === 'image' && part.source.type === 'base64' ? [part.source.data] : [])
    try {
      for (let i = 0; i < 2; i++) {
        for await (const event of lease.model!.stream(request)) expect(event.type).toBe('done')
        expect(images(calls[i]!)).toEqual([jpeg.toString('base64'), png.toString('base64')])
        expect(images(request)).toEqual(originals)
      }
    } finally { lease.release() }
  })

  it('keeps only receipts for prior tool images on replay without changing the original or active observations', async () => {
    const image = await picture()
    const calls: HarnessModelRequest[] = []
    const lease = prepareHarnessModelLeaseImages({
      model: { async *stream(request) { calls.push(request); yield { type: 'done' } } }, release() {},
    }, config, boundary)
    const messages = ['generate_image', 'view_image', 'run_tool_script', 'access_tool_catalog', 'observe', 'generate_image'].map((toolName, i) => ({
      role: 'tool' as const, content: [textPart('receipt'), image],
      toolResult: { callId: 'call' + i, status: 'completed' as const, toolName, isError: false },
    }))
    const request = createTestHarnessModelRequest({ ...boundary, turnId: 'later', modelId: 'vision', messages, turnStartMessageIndex: 5 })
    for await (const _event of lease.model!.stream(request)) { /* inspect actual model input */ }
    expect(calls[0]!.messages.map(m => m.content.some(p => p.type === 'image'))).toEqual([false,false,false,false,true,true])
    expect(request.messages.every(m => m.content.some(p => p.type === 'image'))).toBe(true)
    lease.release()
  })

  it.each([[8_193, 1], [1, 8_193], [900, 9_000]])('prepares a stable 2048px copy of a %s x %s original on inline endpoints and retains the source', async (width, height) => {
    const bytes = await encodeFixture({ create: { width, height, channels: 4, background: 'blue' } })
    const original = { type: 'image' as const, source: { type: 'base64' as const, mediaType: 'image/png', data: bytes.toString('base64') } }
    for (const baseUrl of ['https://api.anthropic.com', 'https://gateway.example/anthropic']) {
      const calls: HarnessModelRequest[] = []
      const lease = prepareHarnessModelLeaseImages(
        { model: { async *stream(request) { calls.push(request); yield { type: 'done' } } }, release() {} },
        createTestProviderConfig({ provider: 'anthropic', baseUrl }),
        boundary,
      )
      const core = createHarnessCore({ model: lease.model!, compactor: null })
      for (const message of [[original], [textPart('Inspect the original again.')]]) {
        expect((await collectEvents(core.runTurn({ sessionId: boundary.sessionId, message }))).at(-1)?.type).toBe('turn_completed')
      }
      expect(calls).toHaveLength(2)
      for (const call of calls) {
        const sent = call.messages.flatMap(message => message.content).find(part => part.type === 'image')!
        if (sent.type !== 'image' || sent.source.type !== 'base64') throw new Error('Missing image')
        expect(Math.max(sent.width!, sent.height!)).toBeLessThanOrEqual(2048)
        expect((await fixtureMetadata(Buffer.from(sent.source.data, 'base64'))).width).toBe(sent.width)
      }
      expect(calls[1]!.messages[0]).toEqual(calls[0]!.messages[0])
      expect((await core.getSession(boundary.sessionId))!.messages[0]!.content[0]).toEqual(original)
      lease.release()
    }
  })

  it('uses Core retry policy after an explicit image rejection and preserves original history', async () => {
    const original = await picture()
    const calls: HarnessModelRequest[] = []
    const releaseTurn = vi.fn()
    const raw: HarnessModel = {
      releaseTurn,
      async *stream(request) {
        calls.push(request)
        yield { type: 'usage', final: false, usage: { inputTokens: 5 } }
        yield { type: 'metadata', metadata: { requestObservation: calls.length } }
        if (calls.length === 1) yield failure(400, 'Image dimensions exceed max allowed size of 64 pixels')
        else { yield { type: 'text_delta', delta: 'Seen.' }; yield { type: 'done' } }
      },
    }
    const lease = prepareHarnessModelLeaseImages({ model: raw, release() {} }, config, boundary)
    const core = createHarnessCore({ model: lease.model!, config: { retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 } } })
    const events = await collectEvents(core.runTurn({ sessionId: boundary.sessionId, message: [original, textPart('Inspect.')] }))
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(calls).toHaveLength(2)
    expect(calls[0]!.messages[0]!.content[0]).toEqual(original)
    expect(calls[1]!.messages[0]!.content[0]).toMatchObject({ type: 'image', width: 64, height: 32 })
    expect(events.find(event => event.type === 'model_metadata' && event.metadata.imagePreparation)).toMatchObject({
      metadata: { imagePreparation: { count: 1, originalsRetained: true } },
    })
    expect((await core.getSession(boundary.sessionId))?.messages[0]?.content[0]).toEqual(original)
    expect(releaseTurn).toHaveBeenCalledOnce()
    expect(releaseTurn).toHaveBeenCalledWith(boundary.sessionId, expect.any(String))
  })

  it.each([
    ['openai', 'gpt-5.5', 'auto', 2560, 2560, 2560],
    ['openai-codex', 'gpt-5.5', 'high', 2560, 2560, 2560],
    ['openai-codex', 'gpt-6.2-sol', 'auto', 4096, 4096, 3200],
    ['openai', 'gpt-5.6-sol', 'original', 4096, 4096, 3200],
    ['openai', 'gpt-6.3-astra', 'auto', 8192, 512, 6000],
  ] as const)('uses the original-detail grid for %s / %s / %s, keeping the source intact', async (provider, model, detail, width, height, edge) => {
    const image = { ...await picture(width, height), width, height, detail }
    const calls: HarnessModelRequest[] = []
    const lease = prepareHarnessModelLeaseImages({
      model: { async *stream(request) { calls.push(request); yield { type: 'done' } } }, release() {},
    }, createTestProviderConfig({ provider, model }), { ...boundary, modelIdentity: model })
    const core = createHarnessCore({ model: lease.model!, compactor: null })
    expect((await collectEvents(core.runTurn({ sessionId: boundary.sessionId, message: [image] }))).at(-1)?.type).toBe('turn_completed')
    const sent = calls[0]!.messages[0]!.content[0]!
    if (sent.type !== 'image' || sent.source.type !== 'base64') throw new Error('Missing image')
    expect(sent.width).toBe(edge)
    expect(Math.ceil(sent.width! / 32) * Math.ceil(sent.height! / 32)).toBeLessThanOrEqual(10_000)
    const planned = estimateProviderImageTokens({ provider, model, image })
    const onWire = estimateProviderImageTokens({ provider, model, image: { width: sent.width, height: sent.height, detail: 'original' } })
    expect(planned.tokens).toBe(onWire.tokens)
    if (edge === width) expect(sent.source).toEqual(image.source)
    else expect((await fixtureMetadata(Buffer.from(sent.source.data, 'base64'))).width).toBe(edge)
    expect((await core.getSession(boundary.sessionId))!.messages[0]!.content[0]).toEqual(image)
    lease.release()
  })

  it.each([
    { provider: 'openai-codex', model: 'gpt-5.3-codex', edge: 1600 },
    { provider: 'openai', baseUrl: 'https://gateway.example/v1', model: 'gpt-6', edge: 1600 },
    { provider: 'openai', baseUrl: 'https://gateway.example/v1', model: 'gpt-5.4', edge: 1600 },
    { provider: 'xai', model: 'grok', edge: 2048 },
    { provider: 'google', baseUrl: 'https://gateway.example/google', model: 'gemini', edge: 2048 },
    { provider: 'google-vertex', model: 'gemini', edge: 2048 },
  ])('keeps the first $provider browsing copy and its coordinate guidance stable after another tool step', async route => {
    const original = await picture(2560, 2560)
    const calls: HarnessModelRequest[] = []
    const lease = prepareHarnessModelLeaseImages({
      model: {
        async *stream(request) {
          calls.push(request)
          if (calls.length === 1) yield { type: 'tool_call', call: { id: 'tool', name: 'view_image', arguments: {}, argumentsJson: '{}' } }
          yield { type: 'done' }
        },
      },
      release() {},
    }, createTestProviderConfig({ provider: route.provider, model: route.model, ...('baseUrl' in route ? { baseUrl: route.baseUrl } : {}) }), { ...boundary, modelIdentity: route.model })
    const core = createHarnessCore({
      model: lease.model!,
      tools: [{
        name: 'view_image',
        inputSchema: { type: 'object', properties: {} },
        execute: () => ({ status: 'completed', content: [original] }),
      }],
    })
    const events = await collectEvents(core.runTurn({ sessionId: boundary.sessionId, message: [original] }))
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(calls).toHaveLength(2)
    const first = calls[0]!.messages[0]!.content
    expect(first[0]).toMatchObject({ width: route.edge, height: route.edge })
    expect(first[1]).toMatchObject({ text: expect.stringContaining(`send copy ${route.edge}×${route.edge}, original display size 2560×2560`) })
    expect(first[1]).toMatchObject({ text: expect.stringMatching(/pixel coordinates.*original display dimensions.*Normalized coordinates \(0–1000\).*no conversion/u) })
    expect(calls[1]!.messages[0]!.content).toEqual(first)
    expect(calls[1]!.messages.at(-1)?.content).toEqual(first)
    expect((await core.getSession(boundary.sessionId))?.messages[0]?.content).toEqual([original])
    lease.release()
  })

  it('keeps tool-managed desktop pixels and their auto detail through a mixed script, Core projection and session reload', async () => {
    const original = await picture(8000, 200)
    const sidecar = createProviderImageSidecar(Buffer.from(original.source.data, 'base64'), 'auto')
    const observation = projectRuntimeImagePart(takeProviderImageSidecarRuntimePromptImage(sidecar)!)
    const mixed = projectHbsHostToolOutcomeToHarnessToolResult({
      status: 'completed',
      toolSizedImageIndex: 1,
      content: [textPart('Compared.'), observation, { ...original, detail: 'auto' }],
    })
    const calls: HarnessModelRequest[] = []
    const args = { code: 'await tools.hbs.observe({}); return tools.hbs[imageTool]({path:"image.png"})' }
    const lease = prepareHarnessModelLeaseImages({
      model: {
        async *stream(request) {
          calls.push(request)
          if (calls.length === 1) {
            yield { type: 'tool_call', call: { id: 'script', name: 'run_tool_script', arguments: args, argumentsJson: JSON.stringify(args) } }
          }
          yield { type: 'done' }
        },
      },
      release() {},
    }, createTestProviderConfig({ provider: 'openai-codex', model: 'gpt-6' }), { ...boundary, modelIdentity: 'gpt-6' })
    const core = createHarnessCore({
      model: lease.model!,
      tools: [{
        name: 'run_tool_script',
        inputSchema: { type: 'object', properties: { code: { type: 'string' } } },
        execute: () => mixed,
      }],
    })
    const events = await collectEvents(core.runTurn({ sessionId: boundary.sessionId, message: [textPart('Compare both.')] }))
    const terminal = events.at(-1)
    expect(terminal?.type, terminal?.type === 'turn_failed' ? terminal.message : undefined).toBe('turn_completed')
    const images = calls[1]!.messages.at(-1)?.content.filter(part => part.type === 'image')
    expect(images?.[0]).toEqual(observation)
    expect(images?.[1]).toMatchObject({ width: 6000 })
    const restored = decodeHarnessSessionSnapshot(JSON.parse(JSON.stringify(await core.getSession(boundary.sessionId))))
    const result = restored.messages.find(message => message.role === 'tool')!
    expect(result.metadata?.[HARNESS_TOOL_SIZED_IMAGE_INDICES]).toEqual([1])
    expect(result.content[1]).toEqual(observation)
    expect(Object.keys(result.content[1]!).sort()).toEqual(['detail', 'height', 'source', 'type', 'width'])
    expect(decodeHarnessContent(result.content)).toEqual(mixed.content)
    const reloaded = projectModelMessages(restored, DEFAULT_HARNESS_CONFIG).find(message => message.role === 'tool')!
    expect(reloaded.content.filter(part => part.type === 'image').map(readToolSizedImageHint)).toEqual([true, false])
    lease.release()
  })

  it('honors original detail, direct observations, and crop or desktop script provenance in older requests', async () => {
    const original: HarnessImagePart = { ...await picture(2560, 100), width: 2560, height: 100, detail: 'auto' }
    const messages: HarnessModelMessage[] = [
      { role: 'user', content: [{ ...original, detail: 'original' }] },
      { role: 'assistant', content: [], toolCalls: [{ id: 'invalid', name: 'view_image', arguments: null, argumentsJson: '{' }] },
      { role: 'tool', content: [textPart('Invalid JSON.')], toolResult: { callId: 'invalid', toolName: 'view_image', status: 'failed', isError: true } },
    ]
    for (const [id, name, args] of [
      ['observe', 'observe', {}], ['inspect', 'inspect_visual', {}], ['act', 'act', {}], ['window', 'window_manage', {}],
      ['desktop', 'run_tool_script', { code: 'return await tools.hbs["window_manage"]({})' }],
      ['browse', 'run_tool_script', { code: 'return await tools.hbs.view_image({path:"diagram.png"})' }],
      ['crop', 'view_image', { crop: { x: 1, y: 2, width: 2560, height: 100, unit: 'px' }, detail: 'high' }],
      ['crop', 'view_image', { path: 'full.png' }],
    ] as const) {
      messages.push(
        { role: 'assistant', content: [], toolCalls: [{ name, id, arguments: args, argumentsJson: JSON.stringify(args) }] },
        { role: 'tool', toolResult: { callId: id, toolName: name, status: 'completed', isError: false }, content: [original] },
      )
    }
    const calls: HarnessModelRequest[] = []
    const lease = prepareHarnessModelLeaseImages({ model: { async *stream(request) { calls.push(request); yield { type: 'done' } } }, release() {} }, config, boundary)
    for await (const event of lease.model!.stream(createTestHarnessModelRequest({
      sessionId: boundary.sessionId,
      modelId: undefined,
      messages,
      turnId: 'history',
      cacheHint: { key: 'key', stablePrefixMessageCount: 0 },
    }))) expect(event.type).not.toBe('error')
    const sentMessages = calls[0]!.messages
    for (const sent of sentMessages) {
      const part = sent.content[0]
      if (part?.type === 'image') {
        if (sent.toolResult?.callId === 'browse' || sent === sentMessages.at(-1)) expect(part.width).toBe(2048)
        else expect(part.source).toEqual(original.source)
      }
    }
    lease.release()
  })

  it('prepares large originals for the official endpoint but preserves an unknown gateway attempt', async () => {
    const original = {
      type: 'image' as const,
      source: { type: 'base64' as const, mediaType: 'image/png', data: paddedPng(20 * 1024 * 1024).toString('base64') },
    }
    for (const baseUrl of ['https://api.anthropic.com', 'https://gateway.example/anthropic']) {
      const calls: HarnessModelRequest[] = []
      const lease = prepareHarnessModelLeaseImages(
        { model: { async *stream(request) { calls.push(request); yield { type: 'done' } } }, release() {} },
        createTestProviderConfig({ provider: 'anthropic', baseUrl }),
        boundary,
      )
      const core = createHarnessCore({ model: lease.model! })
      expect((await collectEvents(core.runTurn({ sessionId: boundary.sessionId, message: [original] }))).at(-1)?.type).toBe('turn_completed')
      const sent = calls[0]!.messages[0]!.content[0]
      if (sent?.type !== 'image' || sent.source.type !== 'base64') throw new Error('Missing image.')
      if (baseUrl === 'https://api.anthropic.com') expect(sent.source.data.length).toBeLessThanOrEqual(10_000_000)
      else expect(sent.source.data).toBe(original.source.data)
    }
  })

  it('reuses only the image copy and keeps the current credential continuation and context metadata', async () => {
    const scope = createProviderImagePreparation()
    const original = await picture()
    const ownerOverrides = (owner: string): Partial<HarnessModelRequest> => ({
      sessionId: boundary.sessionId,
      turnId: 'same-turn',
      modelId: undefined,
      cacheHint: { key: 'prefix', stablePrefixMessageCount: 0 },
      messages: [
        {
          role: 'assistant',
          content: [textPart('Previous answer.')],
          providerContinuation: { schemaVersion: 1, provider: 'custom', protocol: 'test-fixture', data: { credential: owner } },
        },
        { role: 'user', content: [original] },
      ],
      context: [{ id: 'context', content: [textPart('Same visible context.')], metadata: { owner } }],
    })
    const first = scope.wrap({ model: { async *stream() { yield failure(400, 'Image dimensions exceed max allowed size of 64 pixels') } }, release() {} }, config, boundary)
    const firstEvents = []
    for await (const event of first.model!.stream(createTestHarnessModelRequest(ownerOverrides('first-credential')))) firstEvents.push(event)
    expect(firstEvents.at(-1)).toMatchObject({ type: 'error', retryable: true })
    first.release()
    const observed: HarnessModelRequest[] = []
    const second = scope.wrap({
      model: { async *stream(current) { observed.push(current); yield { type: 'done' } } },
      release() {},
    }, config, boundary)
    for await (const event of second.model!.stream(createTestHarnessModelRequest(ownerOverrides('current-credential')))) expect(event.type).not.toBe('error')
    expect(observed[0]!.messages[1]!.content[0]).toMatchObject({ type: 'image', width: 64, height: 32 })
    expect(observed[0]!.messages[0]!.providerContinuation?.data).toEqual({ credential: 'current-credential' })
    expect(observed[0]!.context[0]!.metadata).toEqual({ owner: 'current-credential' })
    const later = createTestHarnessModelRequest(ownerOverrides('current-credential'))
    for await (const event of second.model!.stream(createTestHarnessModelRequest({ ...later, messages: [...later.messages, { role: 'user', content: [original] }] }))) {
      expect(event.type).not.toBe('error')
    }
    expect(observed[1]!.messages.at(-1)!.content[0]).toMatchObject({ type: 'image', width: 64, height: 32 })
    const other = scope.wrap({ model: { async *stream(current) { observed.push(current); yield { type: 'done' } } }, release() {} },
      createTestProviderConfig({ ...config, baseUrl: 'https://other-vision.example/v1' }), boundary)
    for await (const event of other.model!.stream(later)) expect(event.type).not.toBe('error')
    expect(observed[2]!.messages[1]!.content[0]).toEqual(original)
    other.release()
    second.release()
    scope.dispose()
  })

  it('corrects an explicitly encoded byte limit and an official OpenAI patch rejection', async () => {
    for (const testCase of [
      {
        config,
        original: { type: 'image' as const, source: { type: 'base64' as const, mediaType: 'image/png', data: paddedPng(10_000).toString('base64') } },
        message: 'messages.0.content.0.image.source.base64: image exceeds 1000 bytes maximum',
      },
      {
        config: createTestProviderConfig({ provider: 'openai', baseUrl: 'https://api.openai.com/v1' }),
        original: await picture(),
        message: 'Image exceeds maximum of 10 patches',
      },
    ]) {
      const calls: HarnessModelRequest[] = []
      const lease = prepareHarnessModelLeaseImages({
        model: {
          async *stream(request) {
            calls.push(request)
            if (calls.length === 1) yield failure(400, testCase.message)
            else yield { type: 'done' }
          },
        },
        release() {},
      }, testCase.config, boundary)
      const core = createHarnessCore({ model: lease.model!, config: { retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 } } })
      const events = await collectEvents(core.runTurn({ sessionId: boundary.sessionId, message: [testCase.original] }))
      expect(events.at(-1)?.type).toBe('turn_completed')
      expect(calls).toHaveLength(2)
      const sent = calls[1]!.messages[0]!.content[0]
      if (sent.type !== 'image' || sent.source.type !== 'base64') throw new Error('Missing image.')
      if (testCase.config.provider === 'openai') expect(Math.ceil(sent.width! / 32) * Math.ceil(sent.height! / 32)).toBeLessThanOrEqual(10)
      else expect(sent.source.data.length).toBeLessThanOrEqual(1000)
    }
  })

  it('cancels before an image retry and never executes another model request', async () => {
    let requests = 0
    const lease = prepareHarnessModelLeaseImages({
      model: { async *stream() { requests += 1; yield failure(400, 'Image dimensions exceed max allowed size of 64 pixels') } },
      release() {},
    }, config, boundary)
    const core = createHarnessCore({ model: lease.model!, config: { retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 1 } } })
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({ sessionId: boundary.sessionId, message: [await picture()] })) {
      events.push(event)
      if (event.type === 'retry_scheduled') core.cancelTurn(boundary.sessionId)
    }
    expect(events.at(-1)?.type).toBe('turn_cancelled')
    expect(requests).toBe(1)
  })

  it.each(['generic', 'started', 'original', 'budget', 'tiny'])('does not replay an unsafe or unsupported correction: %s', async mode => {
    const original = { ...await picture(), ...(mode === 'original' ? { detail: 'original' as const } : {}) }
    let requests = 0
    const lease = prepareHarnessModelLeaseImages({
      model: {
        async *stream() {
          requests += 1
          if (mode === 'started') yield { type: 'text_delta', delta: 'Already generating.' }
          yield failure(
            mode === 'generic' ? 413 : 400,
            mode === 'generic'
              ? 'Request too large'
              : mode === 'tiny'
                ? 'Image file exceeds 1 bytes maximum'
                : 'Image dimensions exceed max allowed size of 64 pixels',
          )
        },
      },
      release() {},
    }, config, boundary)
    const core = createHarnessCore({ model: lease.model!, config: { retry: { maxAttempts: mode === 'budget' ? 1 : 3, baseDelayMs: 1, maxDelayMs: 1 } } })
    const events = await collectEvents(core.runTurn({ sessionId: boundary.sessionId, message: [original] }))
    expect(events.at(-1)?.type).toBe('turn_failed')
    expect(requests).toBe(1)
    expect((await core.getSession(boundary.sessionId))?.messages[0]?.content).toEqual([original])
  })

  it('retains transport evidence when unadaptable, delegates owner rejection, and skips official Google Files API prep', async () => {
    const originalFailure = failure(400, 'Image file exceeds 1 bytes maximum')
    const failLease = prepareHarnessModelLeaseImages({ model: { async *stream() { yield originalFailure } }, release() {} }, config, boundary)
    const failReq = createTestHarnessModelRequest({
      sessionId: boundary.sessionId,
      turnId: 'turn',
      modelId: undefined,
      cacheHint: { key: 'key', stablePrefixMessageCount: 0 },
      messages: [{ role: 'user', content: [await picture()] }],
    })
    const failEvents = []
    for await (const event of failLease.model!.stream(failReq)) failEvents.push(event)
    expect(failEvents).toMatchObject([{ type: 'error', code: 'http_400', retryable: false, message: expect.stringContaining('original is retained') }])
    expect(readProviderRequestFailure(failEvents[0]!)).toEqual(readProviderRequestFailure(originalFailure))

    const release = vi.fn()
    const raw: HarnessModel = { async *stream() { yield { type: 'error', code: 'owner_rejected', message: 'Owner rejected.' } } }
    const ownerLease = prepareHarnessModelLeaseImages({ model: raw, release }, createTestProviderConfig({ provider: 'anthropic' }), boundary)
    const ownerEvents = []
    for await (const event of ownerLease.model!.stream(createTestHarnessModelRequest({
      sessionId: 'wrong-session',
      turnId: 'turn',
      modelId: undefined,
      cacheHint: { key: 'key', stablePrefixMessageCount: 0 },
      messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'invalid' } }] }],
    }))) ownerEvents.push(event)
    expect(ownerEvents).toMatchObject([{ type: 'error', code: 'owner_rejected' }])
    ownerLease.release()
    expect(release).toHaveBeenCalledOnce()

    const prepare = vi.spyOn(imagePrepModule, 'prepareProviderImage')
    try {
      const messages = [{ role: 'user' as const, content: [await picture(3000, 100)] }]
      const googleLease = prepareHarnessModelLeaseImages({
        model: { async *stream(request) { expect(request.messages).toBe(messages); yield { type: 'done' } } },
        release() {},
      }, createTestProviderConfig({ provider: 'google' }), boundary)
      for await (const event of googleLease.model!.stream(createTestHarnessModelRequest({
        sessionId: boundary.sessionId,
        modelId: undefined,
        messages,
        turnId: 'native',
        cacheHint: { key: 'key', stablePrefixMessageCount: 0 },
      }))) expect(event.type).toBe('done')
      expect(prepare).not.toHaveBeenCalled()
      googleLease.release()
    } finally {
      prepare.mockRestore()
    }
  })

  it('evicts prepared copies by encoded bytes and reuses adapted WebP->PNG copies across multi-step tool iterations', async () => {
    const scope = createProviderImagePreparation()
    const prepare = vi.spyOn(imagePrepModule, 'prepareProviderImage').mockImplementation(async part => ({
      image: { ...part, width: 90, height: 90, source: { type: 'base64', mediaType: 'image/png', data: 'A'.repeat(65 * 1024 * 1024) } },
      changed: true,
      originalWidth: 100,
      originalHeight: 100,
      originalBytes: 200,
      sentBytes: 150,
    }))
    const lease = scope.wrap({ model: { async *stream() { yield { type: 'done' } } }, release() {} }, createTestProviderConfig({ ...config, baseUrl: 'https://api.x.ai' }), boundary)
    try {
      const first = (await picture(10, 10)).source.data
      const second = (await picture(12, 10)).source.data
      for (const data of [first, second, second, first]) {
        const events = []
        for await (const event of lease.model!.stream(createTestHarnessModelRequest({
          sessionId: boundary.sessionId,
          turnId: 'cache-budget',
          modelId: undefined,
          cacheHint: { key: 'cache', stablePrefixMessageCount: 0 },
          messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', mediaType: 'image/png', data } }] }],
        }))) events.push(event)
        expect(events.at(-1)?.type).toBe('done')
      }
      expect(prepare).toHaveBeenCalledTimes(3)
    } finally {
      prepare.mockRestore()
      lease.release()
      scope.dispose()
    }

    const webpBytes = await encodeFixture({ create: { width: 120, height: 80, channels: 4, background: 'green' } }, { format: 'webp' })
    const webpPart = { type: 'image' as const, source: { type: 'base64' as const, mediaType: 'image/webp', data: webpBytes.toString('base64') } }
    const spy = vi.spyOn(imagePrepModule, 'prepareProviderImage')
    try {
      const webpScope = createProviderImagePreparation()
      const calls: HarnessModelRequest[] = []
      const webpLease = webpScope.wrap({
        model: {
          async *stream(req) {
            calls.push(req)
            yield { type: 'text_delta', delta: 'ok' }
            yield { type: 'done' }
          },
        },
        release() {},
      }, createTestProviderConfig({ provider: 'xai', baseUrl: 'https://api.x.ai/v1' }), boundary)

      for (let step = 1; step <= 4; step += 1) {
        for await (const _ of webpLease.model!.stream(createTestHarnessModelRequest({
          sessionId: boundary.sessionId,
          turnId: 'turn-multi',
          modelId: undefined,
          cacheHint: { key: 'k', stablePrefixMessageCount: 0 },
          messages: [{ role: 'user', content: [webpPart] }, { role: 'assistant', content: [textPart(`step-${step}`)] }],
        }))) { /* drain */ }
      }

      expect(calls).toHaveLength(4)
      expect(spy).toHaveBeenCalledTimes(1)
      for (const call of calls) {
        expect(call.messages[0]!.content[0]).toMatchObject({ type: 'image', source: { type: 'base64', mediaType: 'image/png' } })
      }
      webpLease.release()
      webpScope.dispose()
    } finally {
      spy.mockRestore()
    }
  })
})

describe('Provider request-body image budgets', () => {
  type Protocol = 'anthropic' | 'chat' | 'responses'

  const image = (bytes = 5_000, detail?: HarnessImagePart['detail']): HarnessImagePart => ({
    type: 'image',
    source: { type: 'base64', mediaType: 'image/png', data: paddedPng(bytes).toString('base64') },
    ...(detail ? { detail } : {}),
  })

  const tooLarge = (message: string) => Object.assign(new Error(message), { status: 413 })

  function fixture(protocol: Protocol, overrides: Partial<ProviderConfig> = {}, rejected?: (index: number, body: object) => Error | undefined) {
    const config = createTestProviderConfig({
      provider: protocol === 'anthropic' ? 'anthropic' : 'openai',
      model: protocol === 'anthropic' ? 'claude-sonnet-4-6' : 'gpt-5',
      baseUrl: 'https://images.example/v1',
      maxTokens: 512,
      ...overrides,
    })
    const bodies: object[] = []
    const observe = (body: object) => {
      bodies.push(body)
      const error = rejected?.(bodies.length, body)
      if (error) throw error
    }
    const options = { getConfig: () => config, registerAbortController: () => () => {} }
    let raw: HarnessModel
    if (protocol === 'anthropic') {
      const transport: AnthropicHarnessModelTransport = {
        stream: body => {
          observe(body)
          return {
            async *[Symbol.asyncIterator]() {},
            finalMessage: async () => ({
              id: 'msg-1', type: 'message', role: 'assistant', model: config.model,
              content: [{ type: 'text', text: 'Seen.' }], stop_reason: 'end_turn', stop_sequence: null,
              usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
            }) as never,
          } as ReturnType<AnthropicHarnessModelTransport['stream']>
        },
      }
      raw = createAnthropicHarnessModel({ ...options, getTransport: () => transport })
    } else if (protocol === 'responses') {
      const transport: ResponsesHarnessModelTransport = {
        stream: async body => {
          observe(body)
          return {
            async *[Symbol.asyncIterator]() {
              yield {
                type: 'response.completed', sequence_number: 0,
                response: {
                  id: 'resp-1', object: 'response', model: config.model, status: 'completed',
                  output: [{ type: 'message', id: 'message-1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Seen.', annotations: [] }] }],
                  error: null, incomplete_details: null,
                },
              } as never
            },
          }
        },
      }
      raw = createResponsesHarnessModel({ ...options, getTransport: () => transport })
    } else {
      const client = {
        chat: {
          completions: {
            create: async (body: object) => {
              observe(body)
              return {
                async *[Symbol.asyncIterator]() {
                  yield { id: 'chat-1', object: 'chat.completion.chunk', model: config.model, created: 0, choices: [{ index: 0, delta: { content: 'Seen.' }, finish_reason: null }] }
                  yield { id: 'chat-1', object: 'chat.completion.chunk', model: config.model, created: 0, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }
                },
              }
            },
          },
        },
      } as unknown as OpenAICompatibleHarnessModelClient
      raw = createOpenAICompatibleHarnessModel({ ...options, getClient: () => client })
    }
    const scope = createProviderImagePreparation()
    const lease = scope.wrap({ model: raw, release() {} }, config, { sessionId: 'budget', modelIdentity: config.model })
    return { model: lease.model!, bodies, dispose: () => { lease.release(); scope.dispose() } }
  }

  it.each(['anthropic', 'chat', 'responses'] as const)('fits %s JSON including Unicode text, context, tools and image notices before its first send', async protocol => {
    const f = fixture(protocol, { imageRequestMaxBytes: 8_000 })
    const original = image()
    const content = '中文😀'.repeat(100)
    const core = createHarnessCore({
      model: f.model,
      config: { retry: { maxAttempts: 1 } },
      tools: [{
        name: 'observe',
        description: 'Tool description '.repeat(30),
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        execute: async () => ({ status: 'completed', content: [textPart('Unused.')] }),
      }],
    })
    const events = await collectEvents(core.runTurn({ sessionId: 'budget', message: [textPart(content), original], context: [{ id: 'reference', content: [original] }] }))
    expect(events.at(-1), JSON.stringify(events.at(-1))).toMatchObject({ type: 'turn_completed' })
    expect(f.bodies).toHaveLength(1)
    const serialized = JSON.stringify(f.bodies[0])
    expect(Buffer.byteLength(serialized)).toBeLessThanOrEqual(8_000)
    expect(serialized).toContain(content)
    expect(serialized).toContain('Tool description ')
    expect(serialized).toContain('send copy')
    expect(providerWireImageBytes(f.bodies[0]!)).toBeGreaterThan(0)
    expect(serialized.match(/"type":"(?:image|image_url|input_image)"/gu)).toHaveLength(2)
    expect(events.find(event => event.type === 'model_metadata' && event.metadata.imagePreparation)).toMatchObject({
      metadata: { imagePreparation: { originalsRetained: true, count: 2 } },
    })
    expect((await core.getSession('budget'))?.messages[0]?.content[1]).toEqual(original)
    f.dispose()
  })

  it('uses the official Anthropic body target, preserves original detail, and leaves custom gateway attempts untouched', async () => {
    const official = fixture('anthropic', { baseUrl: 'https://api.anthropic.com' })
    const originals = Array.from({ length: 6 }, () => image(4 * 1024 * 1024))
    const officialCore = createHarnessCore({ model: official.model })
    expect((await collectEvents(officialCore.runTurn({ sessionId: 'budget', message: originals }))).at(-1)).toMatchObject({ type: 'turn_completed' })
    expect(official.bodies).toHaveLength(1)
    expect(Buffer.byteLength(JSON.stringify(official.bodies[0]))).toBeLessThanOrEqual(32_000_000)
    expect((await officialCore.getSession('budget'))?.messages[0]?.content).toEqual(originals)
    expect(JSON.stringify(official.bodies[0]).match(/"type":"image"/gu)).toHaveLength(6)
    official.dispose()

    const mixed = fixture('anthropic', { imageRequestMaxBytes: 9_000 })
    const originalDetail = image(5_000, 'original')
    const mixedCore = createHarnessCore({ model: mixed.model })
    const mixedEvents = await collectEvents(mixedCore.runTurn({ sessionId: 'budget', message: [originalDetail, { ...originalDetail, detail: 'auto' }] }))
    expect(mixedEvents.at(-1)).toMatchObject({ type: 'turn_completed' })
    const mixedBody = JSON.stringify(mixed.bodies[0])
    expect(Buffer.byteLength(mixedBody)).toBeLessThanOrEqual(9_000)
    expect(mixedBody.split(originalDetail.source.type === 'base64' ? originalDetail.source.data : '').length - 1).toBe(1)
    expect(mixedEvents.find(event => event.type === 'model_metadata' && event.metadata.imagePreparation)).toMatchObject({
      metadata: { imagePreparation: { count: 1 } },
    })
    mixed.dispose()

    const chatGateway = fixture('chat')
    const largePair = [image(11 * 1024 * 1024), image(11 * 1024 * 1024)]
    const chatEvents = await collectEvents(createHarnessCore({ model: chatGateway.model }).runTurn({ sessionId: 'budget', message: largePair }))
    expect(chatEvents.at(-1)).toMatchObject({ type: 'turn_completed' })
    expect(chatGateway.bodies).toHaveLength(1)
    expect(providerWireImageBytes(chatGateway.bodies[0]!)).toBe(largePair.reduce((sum, part) => sum + (part.source.type === 'base64' ? part.source.data.length : 0), 0))
    expect(chatEvents.some(event => event.type === 'model_metadata' && event.metadata.imagePreparation)).toBe(false)
    chatGateway.dispose()

    const xaiGateway = fixture('responses', { provider: 'xai', model: 'grok-4.5' })
    const huge = image(21 * 1024 * 1024)
    expect((await collectEvents(createHarnessCore({ model: xaiGateway.model }).runTurn({ sessionId: 'budget', message: [huge] }))).at(-1)).toMatchObject({ type: 'turn_completed' })
    expect(providerWireImageBytes(xaiGateway.bodies[0]!)).toBe(huge.source.type === 'base64' ? huge.source.data.length : -1)
    xaiGateway.dispose()
  })

  it.each(['anthropic', 'chat', 'responses'] as const)('corrects an explicit %s whole-body rejection using Core retry ownership', async protocol => {
    const f = fixture(protocol, {}, (_, body) => Buffer.byteLength(JSON.stringify(body)) > 8000 ? tooLarge('Request body exceeds 8000 bytes maximum') : undefined)
    const original = image()
    const core = createHarnessCore({ model: f.model, config: { retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 } } })
    const events = await collectEvents(core.runTurn({ sessionId: 'budget', message: [original, original] }))
    expect(events.at(-1), JSON.stringify(events.at(-1))).toMatchObject({ type: 'turn_completed' })
    expect(f.bodies).toHaveLength(2)
    expect(Buffer.byteLength(JSON.stringify(f.bodies[0]))).toBeGreaterThan(8_000)
    expect(Buffer.byteLength(JSON.stringify(f.bodies[1]))).toBeLessThanOrEqual(8_000)
    expect(events.filter(event => event.type === 'retry_scheduled')).toHaveLength(1)
    expect((await core.getSession('budget'))?.messages[0]?.content).toEqual([original, original])
    const followup = createTestHarnessModelRequest({
      sessionId: 'budget',
      turnId: events[0]!.turnId,
      modelId: undefined,
      cacheHint: { key: 'budget', stablePrefixMessageCount: 0 },
      messages: [
        { role: 'user', content: [original, original] },
        { role: 'assistant', content: [], toolCalls: [{ id: 'next', name: 'view_image', arguments: {}, argumentsJson: '{}' }] },
        { role: 'tool', content: [original], toolResult: { callId: 'next', toolName: 'view_image', status: 'completed', isError: false } },
      ],
    })
    const next: HarnessModelEvent[] = []
    for await (const event of f.model.stream(followup)) next.push(event)
    expect(next.at(-1)?.type).toBe('done')
    expect(f.bodies).toHaveLength(3)
    expect(Buffer.byteLength(JSON.stringify(f.bodies[2]))).toBeLessThanOrEqual(8_000)
    f.dispose()
  })

  it('keeps settled prefix image bytes cache-identical when a follow-up step appends a new image within budget', async () => {
    const f = fixture('anthropic', { imageRequestMaxBytes: 12_000 })
    const first = image(8_000)
    const second = image(8_000)
    const step1 = createTestHarnessModelRequest({
      sessionId: 'budget', turnId: 't1', modelId: undefined,
      cacheHint: { key: 'budget', stablePrefixMessageCount: 0 },
      messages: [{ role: 'user', content: [first] }],
    })
    for await (const _event of f.model.stream(step1)) { /* consume */ }
    const step2 = createTestHarnessModelRequest({
      ...step1,
      cacheHint: { key: 'budget', stablePrefixMessageCount: 1 },
      messages: [
        { role: 'user', content: [first] },
        { role: 'assistant', content: [], toolCalls: [{ id: 'c1', name: 'view_image', arguments: {}, argumentsJson: '{}' }] },
        { role: 'tool', content: [second], toolResult: { callId: 'c1', toolName: 'view_image', status: 'completed', isError: false } },
      ],
    })
    const events: HarnessModelEvent[] = []
    for await (const event of f.model.stream(step2)) events.push(event)
    expect(events.at(-1)?.type).toBe('done')
    expect(f.bodies).toHaveLength(2)
    expect(Buffer.byteLength(JSON.stringify(f.bodies[0]))).toBeLessThanOrEqual(12_000)
    expect(Buffer.byteLength(JSON.stringify(f.bodies[1]))).toBeLessThanOrEqual(12_000)
    expect((f.bodies[1] as { messages: unknown[] }).messages[0]).toEqual((f.bodies[0] as { messages: unknown[] }).messages[0])
    f.dispose()
  })

  it('adapts tool-managed screenshots only for the measured whole-body limit', async () => {
    const screenshot = image(10_000, 'auto')
    const f = fixture('chat', {}, (_, body) => Buffer.byteLength(JSON.stringify(body)) > 8000 ? tooLarge('Request body exceeds 8000 bytes maximum') : undefined)
    const toolCalls = [{ id: 'script', name: 'run_tool_script', arguments: {}, argumentsJson: '{}' }]
    const request = createTestHarnessModelRequest({
      sessionId: 'budget', turnId: 'desktop', modelId: undefined,
      cacheHint: { key: 'desktop', stablePrefixMessageCount: 0 },
      messages: projectCompactionSourceMessages([
        { id: 'user', role: 'user', createdAt: 1, content: [textPart('Inspect.')] },
        { id: 'call', role: 'assistant', createdAt: 2, content: [], toolCalls },
        {
          id: 'result', role: 'tool', createdAt: 3, content: [screenshot],
          metadata: { [HARNESS_TOOL_SIZED_IMAGE_INDICES]: [0] },
          toolResult: { callId: 'script', toolName: 'run_tool_script', status: 'completed', isError: false },
        },
      ], DEFAULT_HARNESS_CONFIG),
    })
    const events: HarnessModelEvent[] = []
    for await (const event of f.model.stream(request)) events.push(event)
    expect(events.at(-1)).toMatchObject({ type: 'error', retryable: true })
    for await (const event of f.model.stream(request)) events.push(event)
    expect(events.at(-1)?.type).toBe('done')
    expect(f.bodies).toHaveLength(2)
    expect(providerWireImageBytes(f.bodies[0]!)).toBe(screenshot.source.type === 'base64' ? screenshot.source.data.length : -1)
    expect(Buffer.byteLength(JSON.stringify(f.bodies[1]))).toBeLessThanOrEqual(8_000)
    expect(request.messages.at(-1)?.content).toEqual([screenshot])
    f.dispose()
  })

  it.each(['generic', 'observed-size', 'activity', 'original', 'fixed-content', 'retry-disabled'] as const)('does not replay or discard content for %s', async mode => {
    const f = fixture('chat', mode === 'fixed-content' ? { imageRequestMaxBytes: 8_000 } : {}, () => Object.assign(
      tooLarge(mode === 'generic' ? 'Request too large' : mode === 'observed-size' ? 'Request body exceeds 8000 bytes in this observation' : 'Request body exceeds 8000 bytes maximum'),
      { activityObserved: mode === 'activity' },
    ))
    const original = image(10_000, mode === 'original' ? 'original' : undefined)
    const content = [textPart(mode === 'fixed-content' ? 'x'.repeat(10_000) : 'Inspect.'), original]
    const core = createHarnessCore({ model: f.model, config: { retry: { maxAttempts: mode === 'retry-disabled' ? 1 : 2, baseDelayMs: 1, maxDelayMs: 1 } } })
    const events = await collectEvents(core.runTurn({ sessionId: 'budget', message: content }))
    expect(events.at(-1)?.type).toBe('turn_failed')
    expect(f.bodies).toHaveLength(1)
    expect((await core.getSession('budget'))?.messages[0]?.content).toEqual(content)
    f.dispose()
  })

  it('uses a larger reported limit after fixed content overflow and honors cancellation before retry', async () => {
    const larger = fixture('chat', { imageRequestMaxBytes: 8_000 }, index => index === 1 ? tooLarge('Request body exceeds 16000 bytes maximum') : undefined)
    const content = 'x'.repeat(9_000)
    const largerEvents = await collectEvents(createHarnessCore({ model: larger.model, config: { retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 } } })
      .runTurn({ sessionId: 'budget', message: [textPart(content), image(10_000)] }))
    expect(largerEvents.at(-1)).toMatchObject({ type: 'turn_completed' })
    expect(larger.bodies).toHaveLength(2)
    expect(Buffer.byteLength(JSON.stringify(larger.bodies[1]))).toBeLessThanOrEqual(16_000)
    expect(JSON.stringify(larger.bodies[1])).toContain(content)
    larger.dispose()

    const cancel = fixture('chat', {}, () => tooLarge('Request body exceeds maximum size of 8000 bytes'))
    const cancelCore = createHarnessCore({ model: cancel.model, config: { retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 } } })
    const cancelEvents: HarnessEvent[] = []
    for await (const event of cancelCore.runTurn({ sessionId: 'budget', message: [image(10_000)] })) {
      cancelEvents.push(event)
      if (event.type === 'retry_scheduled') cancelCore.cancelTurn('budget')
    }
    expect(cancelEvents.at(-1)?.type).toBe('turn_cancelled')
    expect(cancel.bodies).toHaveLength(1)
    cancel.dispose()
  })

  it.each(['anthropic', 'chat', 'responses'] as const)('keeps all five %s tool images and the tool transaction intact', async protocol => {
    const f = fixture(protocol, { imageRequestMaxBytes: 8_000 })
    const originals = Array.from({ length: 5 }, () => image())
    const request = createTestHarnessModelRequest({
      sessionId: 'budget', turnId: 'tool-images', modelId: undefined,
      cacheHint: { key: 'tool-images', stablePrefixMessageCount: 0 },
      messages: [
        { role: 'user', content: [textPart('Read the pages.')] },
        { role: 'assistant', content: [], toolCalls: [{ id: 'pages', name: 'read_pages', arguments: {}, argumentsJson: '{}' }] },
        { role: 'tool', content: originals, toolResult: { callId: 'pages', toolName: 'read_pages', status: 'completed', isError: false } },
      ],
    })
    const events: HarnessModelEvent[] = []
    for await (const event of f.model.stream(request)) events.push(event)
    expect(events.at(-1), JSON.stringify(events.at(-1))).toMatchObject({ type: 'done' })
    const serialized = JSON.stringify(f.bodies[0])
    expect(Buffer.byteLength(serialized)).toBeLessThanOrEqual(8_000)
    expect(serialized.match(/"type":"(?:image|image_url|input_image)"/gu)).toHaveLength(5)
    expect(serialized).toContain('pages')
    expect(request.messages[2]!.content).toEqual(originals)
    f.dispose()
  })
})
