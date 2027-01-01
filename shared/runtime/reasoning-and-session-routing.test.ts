// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from 'vitest'

import {
  describeGoogleReasoningCapability,
  isGeminiHeliumModel,
  isGoogleAlwaysOnThinkingModel,
  isGoogleNonThinkingLegacyModel,
  resolveGoogleHostedSearchModelSupport,
  resolveGoogleThinkingLevel,
  resolveGoogleThinkingLevelFromBudget,
  shouldOmitGoogleTemperature,
  supportsGeminiCatalogThinking,
  supportsGeminiWriteControl,
  supportsGoogleMinimalThinkingLevel,
} from '../providers/capabilities/google'
import { fingerprintProviderEndpoint } from '../providers/modelCapabilities'
import {
  createReasoningRuntimeConfig,
  resolveEffectiveReasoningTier,
  resolveReasoningCapability,
} from './reasoningRuntime'
import { createWorkspaceFileObservationRequiredRecoveryPolicy } from './recoveryPolicy'
import {
  createSessionExecutionRoute,
  readPreferredSessionExecutionRoute,
  readSessionExecutionRoute,
  resolveSessionExecutionRoute,
  SESSION_EXECUTION_ROUTE_METADATA_KEY,
  stripSessionExecutionRouteAuthorityMetadata,
  writeSessionExecutionRouteMetadata,
} from './sessionExecutionRoute'

describe('reasoning runtime capability and tier resolution', () => {
  describe('OpenAI GPT-5 and GPT-6 reasoning capability', () => {
    it.each([
      'gpt-6-astra',
      'gpt-6.1-sol',
      'gpt-6.1-sol-2026-10-20',
      'gpt-6.2-sol',
      'gpt-6.2-astra',
      'gpt-6.3-astra',
    ])('disables the Off control and clamps Off to Low on official OpenAI and Codex routes for %s', (model) => {
      const endpoint = 'https://eu.api.openai.com/v1/'
      const provider = 'openai'
      const capability = resolveReasoningCapability({
        provider: 'DeepSeek backup',
        apiProvider: provider,
        model,
        endpointFingerprint: fingerprintProviderEndpoint(endpoint),
      })
      expect(capability).toMatchObject({ offMode: 'unsupported', minimumTier: 'low' })
      expect(resolveEffectiveReasoningTier('off', capability)).toBe('low')
      expect(createReasoningRuntimeConfig({ provider, model, endpoint, tier: 'off' }))
        .toMatchObject({ enabled: true, tier: 'low', codexReasoningLevel: 'low', capability: { offMode: 'unsupported', minimumTier: 'low' } })

      const codexEndpoint = 'https://chatgpt.com/backend-api/codex'
      const codexCapability = resolveReasoningCapability({
        provider: 'openai-codex',
        model,
        endpointFingerprint: fingerprintProviderEndpoint(codexEndpoint),
      })
      expect(codexCapability).toMatchObject({ offMode: 'unsupported', minimumTier: 'low' })
      expect(resolveEffectiveReasoningTier('off', codexCapability)).toBe('low')
      expect(createReasoningRuntimeConfig({ provider: 'openai-codex', model, endpoint: codexEndpoint, tier: 'off' }))
        .toMatchObject({ enabled: true, tier: 'low', codexReasoningLevel: 'low' })
    })

    it('preserves the Off control on an optional model or custom relay', () => {
      const official = { provider: 'openai', endpoint: 'https://api.openai.com/v1' }
      for (const route of [
        { ...official, model: 'gpt-6.1-terra' },
        { provider: 'openai-codex', model: 'gpt-6-luna', endpoint: 'https://chatgpt.com/backend-api/codex' },
        { ...official, model: 'gpt-6-astra', endpoint: 'https://relay.example/v1' },
        { ...official, apiProvider: 'compatible', model: 'gpt-6-astra' },
        { provider: 'openai-codex', model: 'gpt-6.2-sol', endpoint: 'https://relay.example/backend-api/codex' },
      ]) {
        expect(createReasoningRuntimeConfig({ ...route, tier: 'off' })).toMatchObject({ enabled: false, tier: 'off' })
      }
    })

    it.each([
      ['gpt-5', 'off', 'low', ['low', 'mid', 'high']],
      ['gpt-5.4-pro-2026-03-05', 'low', 'mid', ['mid', 'high', 'xhigh']],
      ['gpt-4.1', 'high', 'off', []],
      ['gpt-5.3-codex', 'off', 'low', ['low', 'mid', 'high', 'xhigh']],
      ['gpt-5-search-api', 'high', 'off', []],
      ['gpt-5.5', 'max', 'xhigh', ['low', 'mid', 'high', 'xhigh']],
      ['gpt-5.6-luna', 'off', 'off', ['low', 'mid', 'high', 'xhigh', 'max']],
    ] as const)('exposes the official effort range for %s in channel settings while keeping gateways open', (model, tier, effective, supportedTiers) => {
      const config = createReasoningRuntimeConfig({ apiProvider: 'openai', endpoint: 'https://eu.api.openai.com/v1', model, tier })
      expect(config.tier).toBe(effective)
      expect(config.capability.supportedTiers).toEqual(supportedTiers)
      expect(createReasoningRuntimeConfig({ apiProvider: 'openai', endpoint: 'https://gateway.example/v1', model, tier: 'xhigh' }).tier).toBe('xhigh')
    })

    it('exposes configurable effort, distinct xhigh/max wire values, and catalog summary suppression on ChatGPT subscription Responses', () => {
      expect(resolveReasoningCapability({
        backendType: 'native_agent',
        apiProvider: 'openai-codex',
        model: 'gpt-5.6-sol',
      })).toMatchObject({
        requestShape: 'codex-responses-reasoning',
        supportedTiers: ['low', 'mid', 'high', 'xhigh', 'max'],
        supportsEffort: true,
        supportsReasoningLevel: true,
        supportsReasoningSummary: true,
        supportsStreamingReasoningSummary: true,
        exposesProviderReasoning: true,
      })

      expect(createReasoningRuntimeConfig({
        backendType: 'native_agent',
        apiProvider: 'openai-codex',
        model: 'gpt-5.6-sol',
        tier: 'xhigh',
      })).toMatchObject({
        tier: 'xhigh',
        enabled: true,
        requestShape: 'codex-responses-reasoning',
        codexReasoningLevel: 'xhigh',
        summary: { requested: true, supported: true, streaming: true },
      })

      expect(createReasoningRuntimeConfig({
        backendType: 'native_agent',
        apiProvider: 'openai-codex',
        model: 'gpt-5.6-sol',
        tier: 'max',
      })).toMatchObject({
        tier: 'max',
        enabled: true,
        requestShape: 'codex-responses-reasoning',
        codexReasoningLevel: 'max',
        summary: { requested: true, supported: true, streaming: true },
      })

      expect(resolveReasoningCapability({
        backendType: 'native_agent',
        apiProvider: 'openai-codex',
        model: 'summary-disabled-model',
        modelCapability: {
          source: 'provider_metadata',
          supportedTiers: ['low', 'mid', 'high'],
          supportsReasoningSummary: false,
        },
      })).toMatchObject({
        supportsReasoningSummary: false,
        supportsStreamingReasoningSummary: false,
      })
    })
  })

  describe('official compatible model reasoning contracts', () => {
    it.each([
      ['moonshotai', 'kimi-k3.1-pro'],
      ['zhipuai', 'glm-5.3'],
      ['minimax', 'MiniMax-M4'],
      ['minimax', 'MiniMax-M3.1-Flash'],
      ['zhipuai', 'glm-5.4'],
      ['minimax', 'MiniMax-M4-Highspeed'],
    ])('describes %s %s as always thinking without silently turning off intent into a paid request', (provider, model) => {
      const capability = resolveReasoningCapability({ provider, model })
      expect(capability).toMatchObject({ offMode: 'unsupported', supportsEffort: true })
      if (provider === 'minimax') {
        expect(capability.supportedTiers).toEqual(['low', 'mid', 'high', 'xhigh', 'max'])
      }
      expect(createReasoningRuntimeConfig({ provider, model, tier: 'off' })).toMatchObject({ enabled: false, tier: 'off' })
    })

    it.each([
      ['moonshotai', 'kimi-k2.6'],
      ['moonshotai', 'kimi-k2.7-code'],
      ['minimax', 'MiniMax-M3'],
    ])('exposes one on setting for %s %s and preserves existing non-off preferences', (provider, model) => {
      expect(resolveReasoningCapability({ provider, model })).toMatchObject({ supportedTiers: ['high'], supportsEffort: false })
      for (const tier of ['low', 'mid', 'high', 'xhigh', 'max']) {
        expect(createReasoningRuntimeConfig({ provider, model, tier })).toMatchObject({ enabled: true, tier: 'high' })
      }
      expect(createReasoningRuntimeConfig({ provider, model, tier: 'off' }).enabled).toBe(false)
    })

    it('uses both GLM-5.2 efforts without losing saved on/off preferences', () => {
      const route = { provider: 'zhipuai', model: 'glm-5.2' }
      expect(resolveReasoningCapability(route)).toMatchObject({ supportedTiers: ['high', 'max'], supportsEffort: true, offMode: 'disabled' })
      for (const [tier, expected] of [['off', 'off'], ['low', 'high'], ['mid', 'high'], ['high', 'high'], ['xhigh', 'max'], ['max', 'max']]) {
        expect(createReasoningRuntimeConfig({ ...route, tier })).toMatchObject({ enabled: tier !== 'off', tier: expected })
      }
    })

    it('keeps Qwen effort tiers on model aliases without advertising an unavailable summary', () => {
      const direct = resolveReasoningCapability({ provider: 'qwen', model: 'qwen4-max' })
      expect(direct.supportsReasoningSummary).toBe(true)
      for (const model of ['gateway/qwen4-max', 'qwen4-max:free']) {
        expect(resolveReasoningCapability({ provider: 'qwen', model })).toMatchObject({
          supportedTiers: direct.supportedTiers,
          supportsReasoningSummary: false,
          supportsStreamingReasoningSummary: false,
        })
      }
    })

    it('uses Qwen native efforts without imposing a token budget for ordinary reasoning tiers', () => {
      expect(resolveReasoningCapability({ provider: 'qwen', model: 'qwen3.8-max' })).toMatchObject({
        supportedTiers: ['low', 'mid', 'xhigh'],
        supportsBudgetTokens: false,
      })
      expect(createReasoningRuntimeConfig({ provider: 'qwen', model: 'qwen3.8-max', tier: 'xhigh' })).toMatchObject({
        tier: 'xhigh', enabled: true, codexReasoningLevel: 'xhigh', capability: { supportsBudgetTokens: false },
      })
      expect(createReasoningRuntimeConfig({ provider: 'qwen', model: 'qwen3.8-max', tier: 'max' })).toMatchObject({
        tier: 'xhigh', enabled: true, codexReasoningLevel: 'xhigh', capability: { supportsBudgetTokens: false },
      })
    })

    it.each(['qwen', 'moonshotai', 'zhipuai', 'minimax'])('keeps unlisted %s model effort and off attempts available', (provider) => {
      const capability = resolveReasoningCapability({ provider, model: 'future-model' })
      expect(capability).toMatchObject({ supportedTiers: ['low', 'mid', 'high', 'xhigh', 'max'] })
      expect(capability.offMode).not.toBe('unsupported')
    })

    it.each([
      undefined,
      { source: 'provider_metadata', supportedTiers: ['low', 'high', 'max'] },
      {
        source: 'provider_metadata', supportedTiers: ['low', 'high', 'max'],
        codexReasoningLevelByTier: { low: 'low', high: 'high', max: 'max' },
      },
    ] as const)('resolves DeepSeek effort aliases before tier fallback with metadata %j', (modelCapability) => {
      for (const [tier, expected] of [['low', 'low'], ['mid', 'high'], ['high', 'high'], ['xhigh', 'high'], ['max', 'max']]) {
        expect(createReasoningRuntimeConfig({ provider: 'deepseek', model: 'deepseek-v4-pro', tier, modelCapability })).toMatchObject({
          tier: expected, enabled: true, deepseekReasoningEffort: expected, codexReasoningLevel: expected,
        })
      }
    })

    it('does not promote DeepSeek effort to an unavailable tier', () => {
      const modelCapability = { source: 'provider_metadata', supportedTiers: ['low', 'max'] } as const
      expect(createReasoningRuntimeConfig({ provider: 'deepseek', model: 'deepseek-flash', tier: 'mid', modelCapability }).tier).toBe('low')
    })
  })

  describe('Google Gemini reasoning capability and off contracts', () => {
    it('honors an explicit no-thinking declaration even on normally always-on Google models', () => {
      const input = {
        provider: 'google',
        model: 'gemini-4-hydrogen',
        modelCapability: { source: 'provider_metadata', supportedTiers: [], supportsReasoningSummary: false },
      } as const
      const capability = resolveReasoningCapability(input)
      expect(capability).toMatchObject({
        source: 'provider_metadata',
        supportedTiers: [],
        supportsEffort: false,
        supportsStreamingThinking: false,
        exposesProviderReasoning: false,
        requestShape: 'none',
      })
      expect(capability.offMode).toBeUndefined()
      expect(createReasoningRuntimeConfig({ ...input, tier: 'high' })).toMatchObject({ enabled: false, tier: 'off' })
    })

    it.each([
      ['google', 'gemini-4-argon'],
      ['google', 'models/gemini-4-carbon'],
      ['google-vertex', 'google/gemini-4-argon'],
      ['google-vertex', 'google/gemini-4-carbon'],
      ['google', 'gemini-robotics-er-2-preview'],
      ['google', 'gemini-nano-banana-2.1'],
    ])('describes %s %s as always thinking with three effort tiers without promoting off intent', (provider, model) => {
      const capability = resolveReasoningCapability({ provider, model })
      expect(capability).toMatchObject({
        offMode: 'unsupported',
        requestShape: 'gemini-thinking-budget',
        supportedTiers: ['low', 'mid', 'high'],
        supportsEffort: true,
      })
      expect(createReasoningRuntimeConfig({ provider, model, tier: 'off' })).toMatchObject({ tier: 'off', enabled: false })
      expect(createReasoningRuntimeConfig({ provider, model, tier: 'max' })).toMatchObject({ tier: 'high', enabled: true, codexReasoningLevel: 'high' })
    })

    it.each([
      ['google', 'gemini-helium'],
      ['google', 'models/gemini-helium'],
      ['google-vertex', 'google/gemini-helium'],
      ['google', 'gemini-4-neon'],
      ['google', 'models/gemini-4-neon'],
      ['google-vertex', 'google/gemini-4-neon'],
      ['google', 'gemini-4-hydrogen'],
      ['google-vertex', 'google/gemini-4-hydrogen'],
    ])('exposes xhigh effort on %s %s while keeping offMode unsupported', (provider, model) => {
      const capability = resolveReasoningCapability({ provider, model })
      expect(capability).toMatchObject({
        offMode: 'unsupported',
        requestShape: 'gemini-thinking-budget',
        supportedTiers: ['low', 'mid', 'high', 'xhigh'],
        supportsEffort: true,
      })
      expect(createReasoningRuntimeConfig({ provider, model, tier: 'xhigh' })).toMatchObject({ tier: 'xhigh', enabled: true, codexReasoningLevel: 'xhigh' })
      expect(createReasoningRuntimeConfig({ provider, model, tier: 'max' })).toMatchObject({ tier: 'xhigh', enabled: true, codexReasoningLevel: 'xhigh' })
    })

    it('narrows gemini-3.1-flash-lite-image to its documented low and high tiers', () => {
      expect(resolveReasoningCapability({ provider: 'google', model: 'gemini-3.1-flash-lite-image' })).toMatchObject({
        offMode: 'unsupported',
        supportedTiers: ['low', 'high'],
      })
      expect(createReasoningRuntimeConfig({ provider: 'google', model: 'gemini-3.1-flash-lite-image', tier: 'mid' })).toMatchObject({
        tier: 'low', enabled: true, codexReasoningLevel: 'low',
      })
    })

    it('keeps unlisted Gemini models open for effort and off attempts while capping wire effort at high', () => {
      const capability = resolveReasoningCapability({ provider: 'google', model: 'gemini-test' })
      expect(capability).toMatchObject({
        requestShape: 'gemini-thinking-budget',
        supportedTiers: ['low', 'mid', 'high', 'xhigh', 'max'],
      })
      expect(capability.offMode).not.toBe('unsupported')
      expect(createReasoningRuntimeConfig({ provider: 'google', model: 'gemini-test', tier: 'max' })).toMatchObject({
        tier: 'max', enabled: true, codexReasoningLevel: 'high',
      })
    })

    it('excludes Gemma, utility, and pre-Gemini-4 chat models while clamping Gemini 4 and specialized image levels accurately', () => {
      expect(isGoogleNonThinkingLegacyModel('gemma-4-31b-it')).toBe(true)
      expect(isGoogleNonThinkingLegacyModel('models/gemma-4-26b-a4b-it')).toBe(true)
      expect(isGoogleNonThinkingLegacyModel('gemini-3.8-flash-tts')).toBe(true)
      expect(isGoogleNonThinkingLegacyModel('gemini-4-neon')).toBe(false)

      expect(resolveGoogleThinkingLevel('minimal', 'gemini-4-hydrogen')).toBe('low')
      expect(resolveGoogleThinkingLevel('low', 'gemini-nano-banana-2.1')).toBe('minimal')
      expect(resolveGoogleThinkingLevel('medium', 'gemini-nano-banana-2.1')).toBe('medium')
      expect(resolveGoogleThinkingLevel('low', 'gemini-3.1-flash-lite-image')).toBe('minimal')
      expect(resolveGoogleThinkingLevel('medium', 'gemini-3.1-flash-lite-image')).toBe('high')

      expect(supportsGoogleMinimalThinkingLevel('gemini-nano-banana-2.1')).toBe(true)
      expect(supportsGoogleMinimalThinkingLevel('gemini-robotics-er-2-preview')).toBe(true)
      expect(supportsGoogleMinimalThinkingLevel('gemini-3.1-flash-lite-image')).toBe(true)
      expect(supportsGoogleMinimalThinkingLevel('gemini-4-carbon')).toBe(false)
      expect(supportsGoogleMinimalThinkingLevel('gemini-3.6-flash')).toBe(true)
      expect(resolveGoogleThinkingLevel('minimal', 'google/gemini-3.5-flash')).toBe('minimal')
      expect(resolveGoogleThinkingLevel('minimal', 'google/gemini-3.7-flash')).toBe('low')

      expect(isGoogleAlwaysOnThinkingModel('gemini-4-hydrogen')).toBe(true)
      expect(isGoogleAlwaysOnThinkingModel('gemini-4-carbon')).toBe(true)
      expect(isGoogleAlwaysOnThinkingModel('gemini-nano-banana-2.1')).toBe(true)
      expect(isGoogleAlwaysOnThinkingModel('gemini-3.1-flash-lite-image')).toBe(true)
      expect(isGoogleAlwaysOnThinkingModel('gemini-3.8-flash')).toBe(true)
      expect(isGoogleAlwaysOnThinkingModel('gemini-2.5-pro')).toBe(true)
      expect(isGoogleAlwaysOnThinkingModel('gemini-3.8-flash-tts')).toBe(false)

      expect(resolveGoogleThinkingLevelFromBudget(256, 'gemini-nano-banana-2.1')).toBe('minimal')
      expect(resolveGoogleThinkingLevelFromBudget(256, 'gemini-4-hydrogen')).toBe('low')
      expect(resolveGoogleThinkingLevelFromBudget(4096, 'gemini-4-argon')).toBe('medium')
      expect(resolveGoogleThinkingLevelFromBudget(32768, 'gemini-4-neon')).toBe('xhigh')
      expect(resolveGoogleThinkingLevelFromBudget(32768, 'gemini-4-carbon')).toBe('high')

      expect(shouldOmitGoogleTemperature('google', 'gemini-4-hydrogen')).toBe(true)
      expect(shouldOmitGoogleTemperature('google-vertex', 'google/gemini-4-argon')).toBe(true)
      expect(isGeminiHeliumModel('google/gemini-helium')).toBe(true)
      expect(supportsGeminiCatalogThinking('gemini-helium')).toBe(true)
      expect(isGoogleAlwaysOnThinkingModel('gemini-helium')).toBe(true)
      expect(supportsGoogleMinimalThinkingLevel('gemini-helium')).toBe(true)
      expect(resolveGoogleThinkingLevel('minimal', 'gemini-helium')).toBe('minimal')
      expect(resolveGoogleThinkingLevel('xhigh', 'gemini-helium')).toBe('xhigh')
      expect(resolveGoogleThinkingLevelFromBudget(256, 'gemini-helium')).toBe('minimal')
      expect(resolveGoogleThinkingLevelFromBudget(32768, 'gemini-helium')).toBe('xhigh')
      expect(shouldOmitGoogleTemperature('google', 'gemini-helium')).toBe(true)
      expect(shouldOmitGoogleTemperature('google-vertex', 'google/gemini-helium')).toBe(true)
      expect(supportsGeminiWriteControl('gemini-helium')).toBe(true)
      expect(supportsGeminiWriteControl('models/gemini-helium')).toBe(true)
      expect(resolveGoogleHostedSearchModelSupport('gemini-helium', 'google').support).toBe('supported')
      expect(resolveGoogleHostedSearchModelSupport('google/gemini-helium', 'google-vertex').support).toBe('supported')
      expect(shouldOmitGoogleTemperature('google', 'gemini-nano-banana-2.1')).toBe(true)
      expect(shouldOmitGoogleTemperature('google', 'gemini-3.8-flash')).toBe(true)
      expect(shouldOmitGoogleTemperature('google', 'gemini-2.5-flash')).toBe(false)
      expect(shouldOmitGoogleTemperature('google', 'gemini-3.5-transcribe')).toBe(false)

      expect(describeGoogleReasoningCapability('gemma-4-31b-it')).toEqual({ supportedTiers: [], codexReasoningLevelByTier: {} })
      expect(describeGoogleReasoningCapability('gemini-3.8-flash-tts')).toEqual({ supportedTiers: [], codexReasoningLevelByTier: {} })
      expect(supportsGeminiCatalogThinking('gemma-4-31b-it')).toBe(false)
      expect(supportsGeminiCatalogThinking('gemini-3.1-flash-lite-image')).toBe(true)
      expect(supportsGeminiCatalogThinking('gemini-3-pro-image')).toBe(true)
      expect(supportsGeminiCatalogThinking('gemini-3.8-live-extended-thinking')).toBe(true)
      expect(supportsGeminiCatalogThinking('gemini-4-hydrogen')).toBe(true)
    })
  })

  describe('Anthropic off intent and effort tiers', () => {
    it.each([
      ['claude-opus-5-5', 'unsupported'],
      ['claude-opus-5-6', 'unsupported'],
      ['claude-sonnet-5-6', 'unsupported'],
      ['claude-mythos-preview', 'unsupported'],
      ['claude-sonnet-5-5', 'between_tools'],
      ['claude-sonnet-4-6', 'disabled'],
      ['claude-opus-4-6', 'disabled'],
      ['claude-future', 'unknown'],
      ['claude-haiku-4-8', 'unknown'],
    ] as const)('describes %s without automatically promoting off to a paid effort', (model, offMode) => {
      const capability = resolveReasoningCapability({ provider: 'anthropic', model, endpoint: 'https://api.anthropic.com' })
      expect(capability.offMode).toBe(offMode)
      const lacksXhigh = ['claude-opus-4-6', 'claude-sonnet-4-6', 'claude-mythos-preview'].includes(model)
      expect(capability.supportedTiers).toEqual(lacksXhigh ? ['low', 'mid', 'high', 'max'] : ['low', 'mid', 'high', 'xhigh', 'max'])
      expect(resolveEffectiveReasoningTier('off', capability)).toBe('off')
      expect(createReasoningRuntimeConfig({ provider: 'anthropic', model, tier: 'off' })).toMatchObject({ tier: 'off', enabled: false })
      expect(createReasoningRuntimeConfig({ provider: 'anthropic', model, tier: 'xhigh' })).toMatchObject({
        tier: lacksXhigh ? 'high' : 'xhigh', enabled: true, claudeEffort: lacksXhigh ? 'high' : 'xhigh',
      })
      expect(resolveReasoningCapability({ provider: 'anthropic', model, endpoint: 'https://gateway.example/v1' }).offMode).toBe('unknown')
    })

    it('prefers explicit Claude capability evidence and isolates relay fingerprints', () => {
      const source = { provider: 'anthropic', model: 'claude-opus-4-6' }
      const metadata = { source: 'provider_metadata', supportedTiers: ['high', 'xhigh'], anthropicOffMode: 'unsupported' } as const
      expect(resolveReasoningCapability({ ...source, modelCapability: metadata })).toMatchObject({
        supportedTiers: ['high', 'xhigh'], offMode: 'unsupported',
      })
      const relay = { ...source, endpointFingerprint: fingerprintProviderEndpoint('https://relay.example/v1') }
      expect(resolveReasoningCapability(relay).supportedTiers).toContain('xhigh')
      expect(resolveReasoningCapability({ ...relay, modelCapability: metadata }).offMode).toBe('unknown')
      expect(resolveReasoningCapability({ ...source, endpointFingerprint: fingerprintProviderEndpoint('https://api.anthropic.com/v1') })
        .supportedTiers).not.toContain('xhigh')
    })

    it('keeps Claude Code CLI tiers aligned with its supported --effort flags', () => {
      expect(resolveReasoningCapability({ backendType: 'claude_code', model: 'claude-opus-5-5' })).toMatchObject({
        supportedTiers: ['low', 'mid', 'high', 'xhigh', 'max'],
      })
      expect(createReasoningRuntimeConfig({ backendType: 'claude_code', model: 'claude-opus-5-5', tier: 'xhigh' })).toMatchObject({
        tier: 'xhigh', enabled: true, claudeEffort: 'xhigh',
      })
      expect(createReasoningRuntimeConfig({ backendType: 'claude_code', model: 'claude-sonnet-4-6', tier: 'xhigh' })).toMatchObject({
        tier: 'high', enabled: true, claudeEffort: 'high',
      })
    })

    it('uses canonical apiProvider over display labels and identifies official Vertex AI always-on models in Renderer', () => {
      expect(resolveReasoningCapability({
        backendType: 'native_agent',
        provider: 'Google Vertex AI',
        apiProvider: 'google-vertex',
        model: 'anthropic/claude-opus-5-5@default',
      })).toMatchObject({
        requestShape: 'claude-effort',
        offMode: 'unsupported',
        supportsBudgetTokens: false,
      })

      expect(resolveReasoningCapability({
        backendType: 'native_agent',
        provider: 'Claude 生产',
        apiProvider: 'anthropic',
        model: 'claude-opus-5-5',
        endpointFingerprint: fingerprintProviderEndpoint('https://api.anthropic.com'),
      })).toMatchObject({
        requestShape: 'claude-effort',
        offMode: 'unsupported',
      })
    })

    it('bounds legacy Claude manual-thinking tiers below output limits, handles custom relays, and excludes non-thinking Claude 3/3.5', () => {
      expect(resolveReasoningCapability({ provider: 'anthropic', model: 'claude-opus-4-1-20250805' })).toMatchObject({
        supportsBudgetTokens: true, supportedTiers: ['low', 'mid'],
      })
      expect(createReasoningRuntimeConfig({ provider: 'anthropic', model: 'claude-opus-4-1', tier: 'high' })).toMatchObject({
        tier: 'mid', budgetTokens: 10_000,
      })

      expect(resolveReasoningCapability({ provider: 'anthropic', model: 'claude-sonnet-4-5-20250929' })).toMatchObject({
        supportsBudgetTokens: true, supportedTiers: ['low', 'mid', 'high'],
      })
      expect(createReasoningRuntimeConfig({ provider: 'anthropic', model: 'claude-haiku-4-5', tier: 'xhigh' })).toMatchObject({
        tier: 'high', budgetTokens: 32_000,
      })

      expect(resolveReasoningCapability({
        backendType: 'native_agent', apiProvider: 'custom_relay', model: 'anthropic/claude-sonnet-4.5',
      })).toMatchObject({ supportsBudgetTokens: true, supportedTiers: ['low', 'mid', 'high'] })

      expect(resolveReasoningCapability({
        backendType: 'native_agent', apiProvider: 'opencode', model: 'opencode/claude-sonnet-4.5:thinking',
      })).toMatchObject({ supportsBudgetTokens: true, supportedTiers: ['low', 'mid', 'high'] })

      expect(resolveReasoningCapability({
        backendType: 'native_agent', apiProvider: 'opencode', model: 'opencode/gemini-4-neon:free',
      })).toMatchObject({ offMode: 'unsupported', requestShape: 'gemini-thinking-budget', supportedTiers: ['low', 'mid', 'high', 'xhigh'] })

      expect(resolveReasoningCapability({
        backendType: 'native_agent', apiProvider: 'opencode', model: 'opencode/gpt-5.4:nitro',
      })).toMatchObject({ requestShape: 'openai-responses-reasoning', supportsReasoningSummary: true, supportedTiers: ['low', 'mid', 'high', 'xhigh', 'max'] })

      expect(resolveReasoningCapability({
        backendType: 'native_agent', apiProvider: 'opencode', model: 'opencode/grok-4.6',
      })).toMatchObject({ requestShape: 'openai-responses-reasoning', supportedTiers: ['low', 'mid', 'high', 'xhigh'] })

      expect(resolveReasoningCapability({ provider: 'anthropic', model: 'claude-3-5-haiku-20241022' })).toMatchObject({
        supportsBudgetTokens: false, supportedTiers: [],
      })
      expect(createReasoningRuntimeConfig({ provider: 'anthropic', model: 'claude-3-5-haiku-20241022', tier: 'mid' })).toMatchObject({
        tier: 'off', enabled: false,
      })
    })
  })

  describe('xAI Responses reasoning capability', () => {
    it.each(['xai', 'xai_api'])('keeps Grok 5 Beta reasoning enabled with a native max tier on %s', provider => {
      const input = { provider, model: 'grok-5-beta' }
      expect(resolveReasoningCapability(input)).toMatchObject({
        supportedTiers: ['low', 'mid', 'high', 'max'], offMode: 'unsupported', minimumTier: 'low',
      })
      expect(createReasoningRuntimeConfig(input)).toMatchObject({ enabled: true, tier: 'mid', codexReasoningLevel: 'medium' })
      expect(createReasoningRuntimeConfig({ ...input, tier: 'off' })).toMatchObject({ enabled: true, tier: 'low' })
      expect(createReasoningRuntimeConfig({ ...input, tier: 'max' })).toMatchObject({ tier: 'max', codexReasoningLevel: 'max' })
      expect(createReasoningRuntimeConfig({ ...input, endpoint: 'https://relay.example/v1', tier: 'off' }).enabled).toBe(false)
    })

    it.each(['grok-4.6', 'grok-4.7'])('caps known Grok 4.6/4.7 tiers at xhigh and downgrades max to xhigh for %s', (model) => {
      expect(resolveReasoningCapability({ provider: 'xai', model }).supportedTiers).toEqual(['low', 'mid', 'high', 'xhigh'])
      expect(createReasoningRuntimeConfig({ provider: 'xai', model, tier: 'xhigh' })).toMatchObject({
        tier: 'xhigh', enabled: true, codexReasoningLevel: 'xhigh',
      })
      expect(createReasoningRuntimeConfig({ provider: 'xai', model, tier: 'max' })).toMatchObject({
        tier: 'xhigh', enabled: true, codexReasoningLevel: 'xhigh',
      })
    })

    it('preserves the maximum tier as xhigh for unlisted future Grok models', () => {
      expect(createReasoningRuntimeConfig({ provider: 'xai', model: 'future-grok-model', tier: 'max' })).toMatchObject({
        tier: 'max', enabled: true, codexReasoningLevel: 'xhigh', capability: { supportedTiers: ['low', 'mid', 'high', 'xhigh', 'max'] },
      })
    })

    it('uses advertised Grok efforts and only exposes streamed summaries on confirmed official models', () => {
      const input = { provider: 'xai', model: 'grok-4.7-latest', tier: 'off' }
      expect(createReasoningRuntimeConfig(input)).toMatchObject({
        tier: 'low', summary: { supported: true, streaming: true }, capability: { offMode: 'unsupported' },
      })
      expect(createReasoningRuntimeConfig({ ...input, endpoint: 'https://relay.example/v1', tier: 'high' }).summary.supported).toBe(false)
      const modelCapability = { source: 'provider_metadata' as const, supportedTiers: ['low', 'mid'] as const, xaiAllowsOff: true }
      expect(createReasoningRuntimeConfig({ ...input, modelCapability }).tier).toBe('off')
      expect(resolveReasoningCapability({ ...input, endpointFingerprint: fingerprintProviderEndpoint('https://api.x.ai/v1/') }))
        .toMatchObject({ supportsStreamingReasoningSummary: true, offMode: 'unsupported' })
      const relay = resolveReasoningCapability({ ...input, modelCapability, endpointFingerprint: fingerprintProviderEndpoint('https://relay.example/v1') })
      expect(relay.supportsStreamingReasoningSummary).toBe(false)
      expect(relay.source).toBe('provider_family')
      expect(relay.offMode).toBeUndefined()
      expect(createReasoningRuntimeConfig({ ...input, modelCapability, tier: 'max' }).tier).toBe('mid')
      expect(createReasoningRuntimeConfig({
        ...input,
        model: 'grok-4.3',
        modelCapability: { ...modelCapability, xaiAllowsOff: false, supportedTiers: ['mid', 'high'] },
      }).tier).toBe('mid')
    })

    it('maps Grok 4.5 to native Responses reasoning-effort requests', () => {
      expect(resolveReasoningCapability({
        backendType: 'native_agent',
        provider: 'xai',
        model: 'grok-4.5',
      })).toMatchObject({
        requestShape: 'openai-responses-reasoning',
        supportedTiers: ['low', 'mid', 'high'],
        supportsEffort: true,
        supportsReasoningLevel: true,
        supportsReasoningSummary: false,
        exposesProviderReasoning: true,
      })

      expect(createReasoningRuntimeConfig({
        backendType: 'native_agent',
        apiProvider: 'xai',
        model: 'grok-4.5',
        tier: 'max',
      })).toMatchObject({
        tier: 'high',
        enabled: true,
        requestShape: 'openai-responses-reasoning',
        codexReasoningLevel: 'high',
        summary: { requested: true, supported: false, streaming: false },
      })
    })
  })
})

describe('session execution route', () => {
  const deepSeekRoute = {
    version: 1 as const,
    backendType: 'native_agent',
    apiProvider: 'deepseek',
    model: 'deepseek-v4-pro',
    selectionId: 'api_deepseek::deepseek-v4-pro',
  }

  it('does not resolve unsupported backend IDs as chat models', () => {
    expect(createSessionExecutionRoute({ backendType: 'retired', model: 'm' })).toBeNull()
    expect(createSessionExecutionRoute({ backendType: 'native_agent', apiProvider: 'custom', selectionId: 'retired::m' })).toBeNull()
    expect(resolveSessionExecutionRoute({ existingRoute: { ...deepSeekRoute, backendType: 'retired' } })).toBeNull()
    expect(createSessionExecutionRoute({ selectionId: 'grok_build::m' })?.backendType).toBe('grok_build')
  })

  it('creates a native route only from an exact provider/model pair', () => {
    expect(createSessionExecutionRoute({
      backendType: 'native_agent',
      model: 'api_deepseek::deepseek-v4-pro',
    })).toEqual(deepSeekRoute)
    expect(createSessionExecutionRoute({
      backendType: 'native_agent',
      model: 'deepseek-v4-pro',
    })).toBeNull()
  })

  it('survives an empty async model catalog without guessing another provider', () => {
    expect(resolveSessionExecutionRoute({
      existingRoute: deepSeekRoute,
      backendType: 'native_agent',
      model: 'deepseek-v4-pro',
    })).toEqual(deepSeekRoute)
    expect(resolveSessionExecutionRoute({
      existingRoute: deepSeekRoute,
      backendType: 'native_agent',
      model: 'different-model',
    })).toBeNull()
  })

  it('prefers the atomic route over stale legacy fields', () => {
    expect(readSessionExecutionRoute({
      [SESSION_EXECUTION_ROUTE_METADATA_KEY]: deepSeekRoute,
      preferredApiProvider: 'wrong-provider',
      preferredModelId: 'api_wrong-provider::wrong-model',
    })).toEqual(deepSeekRoute)
  })

  it('does not assemble a route by mixing incomplete legacy generations', () => {
    expect(readSessionExecutionRoute({
      lastExecutionBackendType: 'native_agent',
      lastExecutionModel: 'deepseek-v4-pro',
      preferredApiProvider: 'deepseek',
    })).toBeNull()
  })

  it('keeps compatibility fields as a projection of the same atomic route', () => {
    const metadata = writeSessionExecutionRouteMetadata({
      preferredApiProvider: 'stale-native-provider',
      lastExecutionApiProvider: 'stale-native-provider',
    }, {
      version: 1,
      backendType: 'codex',
      model: 'gpt-5.6-codex',
      selectionId: 'codex::gpt-5.6-codex',
    })

    expect(metadata[SESSION_EXECUTION_ROUTE_METADATA_KEY]).toEqual({
      version: 1,
      backendType: 'codex',
      model: 'gpt-5.6-codex',
      selectionId: 'codex::gpt-5.6-codex',
    })
    expect(metadata).not.toHaveProperty('preferredApiProvider')
    expect(metadata).not.toHaveProperty('lastExecutionApiProvider')
  })

  it('strips Main-owned admitted-route fields while retaining Renderer preferences', () => {
    expect(stripSessionExecutionRouteAuthorityMetadata({
      [SESSION_EXECUTION_ROUTE_METADATA_KEY]: deepSeekRoute,
      lastExecutionBackendType: 'native_agent',
      lastExecutionApiProvider: 'deepseek',
      lastExecutionModel: 'deepseek-v4-pro',
      lastExecutionPreferredModelId: 'api_deepseek::deepseek-v4-pro',
      lastExecutionModelLabel: 'DeepSeek V4 Pro',
      lastExecutionProviderLabel: 'DeepSeek API',
      preferredBackendType: 'native_agent',
      preferredApiProvider: 'deepseek',
      preferredModelId: 'api_deepseek::deepseek-v4-pro',
    })).toEqual({
      preferredBackendType: 'native_agent',
      preferredApiProvider: 'deepseek',
      preferredModelId: 'api_deepseek::deepseek-v4-pro',
    })
  })

  it('reads user-selected preferred route ahead of the previous turn admitted route', () => {
    expect(readPreferredSessionExecutionRoute({
      [SESSION_EXECUTION_ROUTE_METADATA_KEY]: deepSeekRoute,
      preferredBackendType: 'native_agent',
      preferredApiProvider: 'google-vertex',
      preferredModelId: 'api_google-vertex::google/gemini-4-argon',
    })).toEqual({
      version: 1,
      backendType: 'native_agent',
      apiProvider: 'google-vertex',
      model: 'google/gemini-4-argon',
      selectionId: 'api_google-vertex::google/gemini-4-argon',
    })
    expect(readPreferredSessionExecutionRoute({
      [SESSION_EXECUTION_ROUTE_METADATA_KEY]: deepSeekRoute,
    })).toEqual(deepSeekRoute)
  })
})

describe('workspace file observation recovery policy', () => {
  it('treats a bounded read as a valid recovery path for file edits', () => {
    const policy = createWorkspaceFileObservationRequiredRecoveryPolicy({
      toolName: 'file_edit',
      path: 'large-one-line.json',
      reason: 'partial_observation',
      sizeBytes: 2 * 1024 * 1024,
    })

    expect(policy).toMatchObject({
      retryable: true,
      action: 'read_file_then_retry_write',
      suggestedTools: [{
        toolName: 'read',
        args: { path: 'large-one-line.json' },
      }],
    })
    expect(policy.ui.nextStep?.trim().length).toBeGreaterThan(0)
    expect(policy.summary).toContain('bounded or truncated read is sufficient')
    expect(policy.modelInstruction).toContain('shell command output does not establish')
  })

  it('uses the same explicit read-state recovery for full-file overwrites', () => {
    const policy = createWorkspaceFileObservationRequiredRecoveryPolicy({
      toolName: 'file_write',
      path: 'large.json',
      reason: 'snapshot_limit_exceeded',
    })

    expect(policy).toMatchObject({
      retryable: true,
      action: 'read_file_then_retry_write',
      suggestedTools: [{
        toolName: 'read',
        args: { path: 'large.json' },
      }],
    })
  })
})
