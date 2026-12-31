// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from 'vitest'

import { isSessionToolSelected, supportsNativePatchToolRoute } from '../tools/toolConfiguration'
import {
  anthropicModelSpeedTiers,
  configuredAnthropicServiceTierRoute,
  projectAnthropicSpeed,
  resolveAnthropicServiceTierRoute,
} from './anthropicServiceTier'
import { chatRouteParameters, resolveCompatibleModelPolicy } from './capabilities/resolve'
import { recommendedTrack } from './catalogRecommendations'
import {
  normalizeEndpointScopedContextWindowOverrides,
  resolveModelContextWindow,
  setEndpointScopedContextWindowOverride,
} from './contextWindowOverrides'
import {
  isSameExecutionRoute,
  resolveExecutionRoute,
  resolveHarnessCoreMigrationScope,
} from './executionRoute'
import {
  googleBillingUrl,
  mergeGoogleBillingFrames,
  parseGoogleBillingCapture,
  parseGoogleBillingRequest,
} from './googleBilling'
import {
  isExplicitNonPatchModel,
  isModernOpenAIGptModel,
  normalizeCanonicalModelSlug,
  stripModelNamespacePrefix,
  supportsExplicitOpenAIPrefixCachingModel,
  supportsNativeApplyPatchModel,
} from './modelIdentity'
import {
  configuredModelServiceTierRoute,
  resolveModelServiceTierRoute,
  resolveSupportedModelSpeedTiers,
} from './modelServiceTier'
import {
  projectCompatibleEffort,
  projectOfficialCompatibleReasoning,
} from './openai-compatible/official-compatible-reasoning'
import { adapterCatalogCursor, parseProviderAdapterCatalog, projectAdapterCatalogPage } from './providerAdapterCatalog'
import { selectPoolCredential, type CredentialCandidate } from './providerCredentialPool'
import {
  resolveProviderModelCatalogEnabledIds,
  resolveProviderModelCatalogSelectionMode,
} from './providerModelCatalog'
import { allowsKeylessProviderAccess } from './providerSourceKind'
import { resolveEndpointScopedProviderVisionOverride } from './providerVisionOverrides'

describe('Anthropic fast speed tier routing', () => {
  it('resolves official Anthropic routes and excludes custom gateways or protocol adapters', () => {
    expect(resolveAnthropicServiceTierRoute({ provider: 'anthropic' })).toBe('anthropic_api')
    expect(resolveAnthropicServiceTierRoute({ provider: 'anthropic', baseUrl: 'https://api.anthropic.com/v1' })).toBe('anthropic_api')
    expect(resolveAnthropicServiceTierRoute({ provider: 'anthropic', baseUrl: 'https://relay.example/v1' })).toBeUndefined()
    expect(resolveAnthropicServiceTierRoute({ provider: 'anthropic', protocolAdapterId: 'kit:relay' })).toBeUndefined()
    expect(resolveModelServiceTierRoute({ provider: 'anthropic' })).toBe('anthropic_api')
    expect(configuredModelServiceTierRoute('anthropic', {
      baseUrl: 'https://api.anthropic.com',
      apiKeys: [{ id: 'k1', name: 'Primary', configured: true, enabled: true }],
      legacyContextWindowOverridesPresent: false,
    })).toBe('anthropic_api')
    expect(configuredAnthropicServiceTierRoute('anthropic', {
      baseUrl: 'https://api.anthropic.com',
      keyRotationMode: 'round_robin',
      apiKeys: [
        { id: 'k1', name: 'Official', configured: true, enabled: true },
        { id: 'k2', name: 'Relay', configured: true, enabled: true, baseUrl: 'https://relay.example/v1' },
      ],
      legacyContextWindowOverridesPresent: false,
    })).toBeUndefined()
  })

  it('exposes fast mode only for supported Claude 5.x models across direct Anthropic and Vertex global', () => {
    expect(anthropicModelSpeedTiers('claude-opus-5-6', 'anthropic_api')).toEqual([])
    expect(anthropicModelSpeedTiers('anthropic/claude-opus-5-6@default', 'google_vertex')).toEqual(['standard', 'fast'])
    expect(anthropicModelSpeedTiers('claude-sonnet-5-6', 'google_vertex')).toEqual([])
    for (const model of ['claude-opus-5-5', 'claude-opus-5-5-20260922', 'claude-fable-5-2', 'claude-mythos-5-2']) {
      expect(anthropicModelSpeedTiers(model, 'anthropic_api')).toEqual(['standard', 'fast'])
      expect(resolveSupportedModelSpeedTiers(`anthropic/${model}@default`, 'google_vertex')).toEqual(['standard', 'fast'])
      expect(projectAnthropicSpeed('fast', model, 'anthropic_api')).toBe('fast')
      expect(projectAnthropicSpeed('standard', model, 'anthropic_api')).toBeUndefined()
    }
    expect(anthropicModelSpeedTiers('claude-sonnet-4-6', 'anthropic_api')).toEqual([])
    expect(anthropicModelSpeedTiers('claude-sonnet-5-5', 'anthropic_api')).toEqual([])
    expect(() => projectAnthropicSpeed('fast', 'claude-sonnet-4-6', 'anthropic_api')).toThrow(/unavailable/u)
  })
})

describe('compatible models and endpoint capabilities', () => {
  it.each([
    ['muse-wonder-1.0', 'max'], ['muse-spark-1.3', 'max'], ['muse-ember-1.1', 'max'], ['muse-ember-1.0', 'max'],
    ['muse-spark-1.2', 'xhigh'], ['muse-spark-1.1', 'xhigh'],
  ])('uses the public Meta reasoning ladder for exact %s', (model, highest) => {
    const policy = resolveCompatibleModelPolicy({ provider: 'meta_muse', baseUrl: 'https://api.meta.ai/v1/' }, model)
    expect(policy).toMatchObject({
      vision: true,
      limits: { context: 1_048_576 },
      responsesPdf: true,
      responsesSearch: 'https://dev.meta.ai/docs/search-grounding',
    })
    expect(policy.responsesReasoning?.supportedTiers.at(-1)).toBe(highest)
    expect(projectCompatibleEffort(policy.responsesReasoning!, 'max')).toBe(highest)
    expect(projectCompatibleEffort(policy.responsesReasoning!, 'minimal')).toBe('minimal')
    expect(projectCompatibleEffort(policy.responsesReasoning!, 'none')).toBe('minimal')
  })

  it.each(['muse-spark-1.3-contributor', 'muse-spark-1.2-contributor'])('retires official capabilities for %s', model => {
    expect(resolveCompatibleModelPolicy({ provider: 'meta_muse' }, model)).toEqual({})
  })

  it('does not infer Muse capabilities for extensions, custom routes or unknown model IDs', () => {
    expect(chatRouteParameters({ provider: 'meta_muse', baseUrl: 'https://api.meta.ai/v1/' }))
      .toEqual({ outputLimit: 'max_completion_tokens', promptCacheKey: true })
    for (const change of [{ provider: 'meta' }, { baseUrl: 'https://api.meta.ai/proxy' }, { protocolAdapterId: 'plugin' }]) {
      expect(resolveCompatibleModelPolicy({ provider: 'meta_muse', ...change }, 'muse-wonder-1.0')).toEqual({})
      expect(chatRouteParameters({ provider: 'meta_muse', ...change })).toEqual({ outputLimit: 'max_tokens', promptCacheKey: false })
    }
    for (const model of ['muse-spark-1.4', 'muse-image-1.0', 'muse-wonder-full', 'relay/muse-wonder-1.0']) {
      expect(resolveCompatibleModelPolicy({ provider: 'meta_muse' }, model)).toEqual({})
    }
  })

  it.each([
    ['qwen', 'qwen4-max', 'qwen4-effort', 'encryptedSummary'],
    ['moonshotai', 'kimi-k3.1-pro-highspeed', 'kimi-effort', 'kimiImplicitCache'],
    ['zhipuai', 'glm-5.4', 'glm-effort', 'toolStream'],
    ['volcengine', 'doubao-seed-2-1-pro-260915', 'volcengine-effort-max', 'responsesPdf'],
  ] as const)('keeps %s model parameters separate from deployment features', (provider, model, mode, feature) => {
    const direct = resolveCompatibleModelPolicy({ provider }, model)
    expect(direct.reasoning?.mode).toBe(mode)
    expect(direct[feature]).toBe(true)
    for (const policy of [
      resolveCompatibleModelPolicy({ provider, baseUrl: 'https://relay.example/v1' }, model),
      resolveCompatibleModelPolicy({ provider, protocolAdapterId: 'local:adapter' }, model),
      resolveCompatibleModelPolicy({ provider }, 'vendor/' + model + ':free'),
    ]) {
      expect(policy.reasoning).toEqual(direct.reasoning)
      expect(policy[feature]).toBeUndefined()
      expect(policy.responsesSearch).toBeUndefined()
    }
    expect(resolveCompatibleModelPolicy({ provider: 'my-gateway' }, model)).toEqual({})
  })

  it.each(['vip', 'qwen/qwen4-max', 'kimi-k3.1-pro', 'deepseek-flash'])('keeps the gateway wire generic for %s', model => {
    expect(resolveCompatibleModelPolicy({ provider: 'private', baseUrl: 'https://relay.example/v1' }, model)).toEqual({})
  })

  it.each(['deepseek-v4-1-flash-261214', 'deepseek-v4-1-flash-economy-261214'])('scopes %s to the official Ark deployment', model => {
    const provider = 'volcengine'
    const policy = resolveCompatibleModelPolicy({ provider }, model)
    expect(policy.vision).toBe(true)
    expect(policy.limits).toEqual({ context: 1_048_576, input: 1_048_576, output: 393_216 })
    expect(policy.responsesSearch).toBeUndefined()
    expect(policy.responsesReasoning?.supportedTiers).toEqual(['low', 'high', 'max'])
    expect(projectOfficialCompatibleReasoning(policy.reasoning!, { enabled: true, effort: 'medium' }, false))
      .toEqual({ thinking: { type: 'enabled' }, reasoning_effort: 'high' })
    expect(resolveCompatibleModelPolicy({ provider, baseUrl: 'https://relay.example/v1' }, model)).toEqual({})
    expect(resolveCompatibleModelPolicy({ provider, protocolAdapterId: 'custom' }, model)).toEqual({})
    expect(resolveCompatibleModelPolicy({ provider: 'byteplus' }, model)).toEqual({})
    expect(resolveCompatibleModelPolicy({ provider }, model + '-preview')).toEqual({})
  })

  it('keeps Ark subscription names separate from metered Ark and direct Kimi models', () => {
    const ark = { provider: 'volcengine' }
    const plan = { ...ark, baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3' }
    const flash = 'kimi-k3.2-flash'
    for (const route of [ark, plan, { provider: 'moonshotai', baseUrl: 'https://relay.example/v1' }, { provider: 'qwen' }]) {
      expect(recommendedTrack(route.provider, { id: flash }, false)).toBeUndefined()
      expect(resolveCompatibleModelPolicy(route, flash)).toEqual({})
    }
    const direct = resolveCompatibleModelPolicy({ provider: 'moonshotai' }, flash)
    expect(direct).toMatchObject({
      reasoning: { offMode: 'unsupported', supportedTiers: ['low', 'mid', 'high', 'xhigh', 'max'] },
      kimiImplicitCache: true, vision: true,
    })
    expect(direct.responsesReasoning).toEqual(direct.reasoning)
    expect(resolveCompatibleModelPolicy({ provider: 'moonshotai', protocolAdapterId: 'custom' }, flash)).toEqual({})
    expect(resolveCompatibleModelPolicy({ provider: 'moonshotai' }, 'relay/' + flash)).toEqual({})
    const model = 'kimi-k3-1-pro-261024'
    const policy = resolveCompatibleModelPolicy(ark, model)
    expect(policy.reasoning).toMatchObject({ offMode: 'unsupported', supportedTiers: ['low', 'high', 'max'] })
    expect(policy.responsesReasoning).toEqual(policy.reasoning)
    expect(policy.kimiImplicitCache).toBeUndefined()
    expect(resolveCompatibleModelPolicy(ark, 'kimi-k3.1-pro')).toEqual({})
    expect(resolveCompatibleModelPolicy(ark, 'vendor/' + model)).toEqual({})
    expect(resolveCompatibleModelPolicy(plan, model)).toEqual({})
    expect(resolveCompatibleModelPolicy({ ...ark, protocolAdapterId: 'custom' }, model)).toEqual({})
    expect(chatRouteParameters(plan).promptCacheKey).toBe(false)
  })

  it('uses the shared effort mapping only on the applicable Responses routes', () => {
    const relay = { baseUrl: 'https://relay.example/v1' }
    const qwen = resolveCompatibleModelPolicy({ provider: 'bailian', ...relay }, 'qwen4-35b-a3b')
    expect(qwen.responsesReasoning?.mode).toBe('qwen4-effort')
    expect(qwen.encryptedSummary).toBeUndefined()
    expect(resolveCompatibleModelPolicy({ provider: 'moonshotai' }, 'kimi-k3-highspeed')).toEqual({})
    const kimi = resolveCompatibleModelPolicy({ provider: 'moonshotai', ...relay }, 'kimi-k3')
    expect(kimi.reasoning?.omitTemperature).toBe(true)
    expect(kimi.responsesReasoning).toBeUndefined()
    expect(resolveCompatibleModelPolicy({ provider: 'kimi' }, 'kimi-k3')).toEqual(kimi)
  })

  it('distinguishes neighboring models, endpoint paths and undeclared capabilities', () => {
    const glm = { provider: 'zhipuai', baseUrl: 'https://api.z.ai/api/paas/v4/' }
    expect(resolveCompatibleModelPolicy(glm, ' GLM-5.4 ').toolStream).toBe(true)
    expect(resolveCompatibleModelPolicy(glm, 'glm-5.3').toolStream).toBeUndefined()
    expect(resolveCompatibleModelPolicy({ ...glm, baseUrl: 'https://api.z.ai/api/v1' }, 'glm-5.4').toolStream).toBeUndefined()
    const qwen = { provider: 'qwen' }
    expect(resolveCompatibleModelPolicy(qwen, 'qwen3.8-max-0902').responsesSearch).toBeDefined()
    expect(resolveCompatibleModelPolicy(qwen, 'qwen3.8-27b').responsesSearch).toBeDefined()
    expect(resolveCompatibleModelPolicy(qwen, 'unknown-model')).toEqual({})
  })

  it.each(['qwen3.6-flash', 'qwen3.8-max-2026-09-02', 'qwen4-max-preview'])('keeps explicit Qwen Chat effort and budget exclusive on %s', model => {
    const policy = resolveCompatibleModelPolicy({ provider: 'qwen' }, model)
    const low = { enabled: true, effort: 'low' } as const
    expect(projectOfficialCompatibleReasoning(policy.reasoning!, low, false)).toEqual({ enable_thinking: true, reasoning_effort: 'low' })
    expect(projectOfficialCompatibleReasoning(policy.reasoning!, { ...low, budgetTokens: 512 }, false))
      .toEqual({ enable_thinking: true, thinking_budget: 512 })
    expect(policy.encryptedSummary).toBeUndefined()
  })
})

describe('endpoint-scoped context-window overrides', () => {
  const smallEndpoint = 'ep_0123456789abcdef'
  const largeEndpoint = 'ep_fedcba9876543210'

  it('keeps official defaults distinct from the selected maximum and custom base window', () => {
    const options = { defaultTokens: 272_000, defaultEffectiveTokens: 258_400, maximumTokens: 872_000, defaultAutoCompactTriggerTokens: 244_800 }
    expect(resolveModelContextWindow(options)).toEqual({ baseTokens: 272_000, effectiveTokens: 258_400, autoCompactTriggerTokens: 244_800 })
    expect(resolveModelContextWindow({ ...options, selection: { mode: 'maximum' } })).toEqual({ baseTokens: 872_000, effectiveTokens: 828_400, autoCompactTriggerTokens: 784_800 })
    expect(resolveModelContextWindow({ ...options, selection: { mode: 'custom', tokens: 500_000 } })).toEqual({ baseTokens: 500_000, effectiveTokens: 475_000, autoCompactTriggerTokens: 450_000 })
    expect(resolveModelContextWindow({ ...options, selection: { mode: 'custom', tokens: 1_000_000 } })?.effectiveTokens).toBe(828_400)
    expect(resolveModelContextWindow({ ...options, selection: 500_000 })?.effectiveTokens).toBe(500_000)
    expect(resolveModelContextWindow({ ...options, maximumTokens: undefined, selection: { mode: 'maximum' } })).toBeUndefined()
    expect(resolveModelContextWindow({ selection: { mode: 'custom', tokens: 1 } })).toMatchObject({ effectiveTokens: 1, autoCompactTriggerTokens: 1 })
  })

  it('persists the selection mode while retaining previous numeric preferences', () => {
    const saved = normalizeEndpointScopedContextWindowOverrides(JSON.parse(JSON.stringify({
      [smallEndpoint]: {
        legacy: 800_000,
        max: { mode: 'maximum' },
        custom: { mode: 'custom', tokens: 600_000 },
        bad: { mode: 'custom', tokens: -1 },
      },
    })))
    expect(saved[smallEndpoint]).toEqual({ legacy: 800_000, max: { mode: 'maximum' }, custom: { mode: 'custom', tokens: 600_000 } })
    expect(resolveModelContextWindow({ selection: { mode: 'custom', tokens: 2_000_000_000 } })?.baseTokens).toBe(2_000_000_000)
    expect(setEndpointScopedContextWindowOverride({
      overrides: { [smallEndpoint]: { future: { mode: 'future' }, valid: 320_000 } } as never,
      endpointFingerprint: smallEndpoint,
      modelKey: 'current',
      tokens: 500_000,
    })[smallEndpoint]).toEqual({ valid: 320_000, current: 500_000 })
  })

  it('keeps an 8K override bound to the exact endpoint and model and removes only the selected entry', () => {
    const overrides = setEndpointScopedContextWindowOverride({
      overrides: {},
      endpointFingerprint: smallEndpoint,
      modelKey: 'same-model',
      tokens: 8_000,
    })
    expect(overrides[smallEndpoint]?.['same-model']).toBe(8_000)
    expect(overrides[largeEndpoint]?.['same-model']).toBeUndefined()

    const pruned = setEndpointScopedContextWindowOverride({
      overrides: {
        [smallEndpoint]: { 'same-model': 8_000, sibling: 32_000 },
        [largeEndpoint]: { 'same-model': 128_000 },
      },
      endpointFingerprint: smallEndpoint,
      modelKey: 'same-model',
      tokens: undefined,
    })
    expect(pruned).toEqual({
      [smallEndpoint]: { sibling: 32_000 },
      [largeEndpoint]: { 'same-model': 128_000 },
    })
  })

  it('preserves large safe-integer windows and rejects malformed endpoint/model keys', () => {
    expect(normalizeEndpointScopedContextWindowOverrides({
      [smallEndpoint]: {
        large: 2_000_000_000,
        unsafe: Number.MAX_SAFE_INTEGER + 1,
      },
    })).toEqual({
      [smallEndpoint]: { large: 2_000_000_000 },
    })

    const hostile = JSON.parse(`{
      "legacy":{"model":256000},
      "${smallEndpoint}":{"":8000,"valid":0,"useful":32000,"__proto__":8000,"constructor":9000}
    }`)
    expect(normalizeEndpointScopedContextWindowOverrides(hostile)).toEqual({
      [smallEndpoint]: { useful: 32_000 },
    })
  })

  it('preserves all valid model selections in high-cardinality maps', () => {
    const models: Record<string, number> = {}
    for (let index = 0; index < 10_000; index += 1) {
      models[`model-${index}`] = index + 1
    }
    const input: Record<string, unknown> = { [smallEndpoint]: models }
    for (let index = 0; index < 10_000; index += 1) {
      input[`invalid-${index}`] = models
    }
    const normalized = normalizeEndpointScopedContextWindowOverrides(input)

    expect(Object.keys(normalized)).toEqual([smallEndpoint])
    expect(normalized[smallEndpoint]).toEqual(models)
  })
})

describe('execution route authority', () => {
  it('binds direct models to a Host-owned provider', () => {
    expect(resolveExecutionRoute({
      backendType: 'native_agent',
      apiProvider: ' OpenAI-Codex ',
      model: 'gpt-5.6',
    })).toEqual({
      kind: 'direct_model',
      backendType: 'native_agent',
      providerId: 'openai-codex',
      modelId: 'gpt-5.6',
      authOwner: 'host',
    })
  })

  it.each([
    ['claude_code', 'claude_cli'],
    ['codex', 'codex_app_server'],
    ['grok_build', 'acp'],
  ] as const)('binds %s to its runtime-owned transport', (backendType, transport) => {
    expect(resolveExecutionRoute({ backendType, apiProvider: 'must-be-ignored' })).toEqual({
      kind: 'external_agent',
      backendType,
      runtimeId: backendType,
      transport,
      authOwner: 'runtime',
    })
  })

  it('rejects incomplete and unknown routes instead of falling back', () => {
    expect(resolveExecutionRoute({ backendType: 'native_agent' })).toBeNull()
    expect(resolveExecutionRoute({ backendType: 'unknown', apiProvider: 'openai' })).toBeNull()
  })

  it('does not consider a direct provider and external runtime interchangeable', () => {
    const direct = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: 'openai' })!
    const external = resolveExecutionRoute({ backendType: 'codex' })!
    expect(isSameExecutionRoute(direct, external)).toBe(false)
  })

  it('requires Harness Core for every HBS-native direct model', () => {
    const direct = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: 'openai' })!
    expect(resolveHarnessCoreMigrationScope(direct)).toBe('core_required')

    const subscription = resolveExecutionRoute({
      backendType: 'native_agent',
      apiProvider: 'openai-codex',
    })!
    expect(resolveHarnessCoreMigrationScope(subscription)).toBe('core_required')

    for (const backendType of ['claude_code', 'codex', 'grok_build'] as const) {
      const external = resolveExecutionRoute({ backendType })!
      expect(resolveHarnessCoreMigrationScope(external)).toBe('legacy_compatibility')
    }
  })
})

describe('Google web billing contract', () => {
  const accountId = 'ABCDEF-123456-ABC123'

  it.each([
    ['US$11.17', 'zh', 'USD', '11.17'],
    ['US$0.00', 'en', 'USD', '0.00'],
    ['US$-1.20', 'en', 'USD', '-1.20'],
    ['1.234,56 €', 'de', 'EUR', '1234.56'],
    ['USD 12,345.60', 'en', 'USD', '12345.60'],
  ])('reads display amount %s without currency or zero guesses', (balanceText, locale, currency, amount) => {
    expect(parseGoogleBillingCapture({ accountId, balanceText, locale })).toEqual({ accountId, currency, amount })
  })

  it('rejects ambiguous currency, unrelated text and malformed accounts', () => {
    for (const balanceText of ['$11.17', '¥5.00', 'US$11.17 US$4.00', 'US$11,17', 'loading']) {
      expect(() => parseGoogleBillingCapture({ accountId, balanceText, locale: 'en' })).toThrow()
    }
    expect(() => parseGoogleBillingCapture({ accountId: 'wrong', balanceText: 'US$0.00', locale: 'en' })).toThrow()
  })

  it('does not attach the previous payment iframe to a newly selected account', () => {
    const balance = { kind: 'balance', accountId, balanceText: 'US$11.17', locale: 'zh' }
    expect(() => mergeGoogleBillingFrames([{ kind: 'billing', accountId: 'ABCDEF-123456-ABC124' }, balance])).toThrow('google_billing_account_mismatch')
    expect(() => mergeGoogleBillingFrames([{ kind: 'billing', accountId }, balance, balance])).toThrow('google_billing_page_not_ready')
    expect(mergeGoogleBillingFrames([{ kind: 'billing', accountId, projectId: 'my-project' }, balance, { kind: 'unrelated' }])).toEqual({ accountId, projectId: 'my-project', balanceText: 'US$11.17', locale: 'zh' })
    expect(parseGoogleBillingCapture({ accountId, projectId: 'example.com:my-proj', balanceText: 'US$11.17', locale: 'en' }))
      .toEqual({ accountId, projectId: 'example.com:my-proj', currency: 'USD', amount: '11.17' })
  })

  it('accepts only the control contract, never browser scripts or raw credentials', () => {
    expect(parseGoogleBillingRequest({ action: 'bind', accountId, connectionId: 'connection', keyIds: ['a', 'b'] })).toMatchObject({ accountId, keyIds: ['a', 'b'] })
    expect(() => parseGoogleBillingRequest({ action: 'capture', connectionId: 'a', script: 'read everything' })).toThrow()
    expect(() => parseGoogleBillingRequest({ action: 'pair_extension', cookie: 'private' })).toThrow()
    expect(() => parseGoogleBillingRequest({ action: 'pair_extension' })).toThrow('google_billing_input_invalid')
    expect(() => parseGoogleBillingRequest({ action: 'export_extension' })).toThrow('google_billing_input_invalid')
    expect(parseGoogleBillingRequest({ action: 'reconnect', connectionId: 'old', accountId })).toEqual({ action: 'reconnect', connectionId: 'old', accountId })
    expect(googleBillingUrl(accountId, 'my-project')).toBe('https://aistudio.google.com/billing?billing=ABCDEF-123456-ABC123&project=my-project')
  })
})

describe('modelIdentity', () => {
  it('strips arbitrary gateway, vendor, and channel prefixes while preserving display casing and tags', () => {
    expect(stripModelNamespacePrefix('opencode/gpt-6.2-sol')).toBe('gpt-6.2-sol')
    expect(stripModelNamespacePrefix('openrouter/openai/gpt-5.4:free')).toBe('gpt-5.4:free')
    expect(stripModelNamespacePrefix('publishers/anthropic/models/claude-opus-5-5@default')).toBe('claude-opus-5-5@default')
    expect(stripModelNamespacePrefix('api_openai::GPT-6.2-Sol')).toBe('GPT-6.2-Sol')
    expect(stripModelNamespacePrefix('ollama/qwen3:32b')).toBe('qwen3:32b')
    expect(stripModelNamespacePrefix('foo/')).toBe('foo/')
    expect(stripModelNamespacePrefix('  ')).toBe('')
    expect(stripModelNamespacePrefix(null)).toBe('')
  })

  it('normalizes canonical model slugs by removing prefixes and routing/version suffixes', () => {
    expect(normalizeCanonicalModelSlug('opencode/GPT-6.2-Sol:nitro')).toBe('gpt-6.2-sol')
    expect(normalizeCanonicalModelSlug('openrouter/openai/gpt-5.4:free')).toBe('gpt-5.4')
    expect(normalizeCanonicalModelSlug('publishers/anthropic/models/claude-opus-5-5@default')).toBe('claude-opus-5-5')
    expect(normalizeCanonicalModelSlug('anthropic/claude-sonnet-4-5@20250929')).toBe('claude-sonnet-4-5')
    expect(normalizeCanonicalModelSlug('claude-sonnet-4-5-20250929')).toBe('claude-sonnet-4-5-20250929')
    expect(normalizeCanonicalModelSlug('openai/gpt-oss:20b')).toBe('gpt-oss')
    expect(normalizeCanonicalModelSlug(':leading')).toBe(':leading')
  })

  it('identifies GPT-6+ models and native apply_patch models across gateways and exclusions', () => {
    expect(isModernOpenAIGptModel('gpt-6.2-sol')).toBe(true)
    expect(isModernOpenAIGptModel('opencode/gpt-6-astra:nitro')).toBe(true)
    expect(isModernOpenAIGptModel('gpt-5.4')).toBe(false)

    for (const model of [
      'gpt-5',
      'gpt-5.4',
      'gpt-6.2-sol',
      'gpt-10-turbo',
      'gpt-daybreak-1',
      'codex-auto-review',
      'openai-codex/gpt-6.2-sol',
      'opencode/gpt-5.4',
      'openrouter/openai/gpt-5.2-codex:free',
      'azure/GPT-5.4@2026-03-05',
    ]) {
      expect(supportsNativeApplyPatchModel(model), model).toBe(true)
    }

    for (const model of [
      '',
      'gpt-4.1',
      'gpt-4o',
      'gpt-4o-mini',
      'gpt-3.5-turbo',
      'o3',
      'o4-mini',
      'gpt-5.3-chat-latest',
      'opencode/gpt-5-chat-latest',
      'gpt-oss-120b',
      'openai/gpt-oss:20b',
      'claude-opus-5-5',
      'opencode/claude-sonnet-4-6',
      'gemini-4-neon',
      'deepseek-v4-pro',
    ]) {
      expect(supportsNativeApplyPatchModel(model), model).toBe(false)
    }
  })

  it('resolves supportsNativePatchToolRoute and apply_patch defaults cleanly across official routes and relays', () => {
    expect(supportsNativePatchToolRoute('opencode', 'opencode/gpt-5.4')).toBe(true)
    expect(supportsNativePatchToolRoute('openrouter', 'openai/gpt-6.2-sol:nitro')).toBe(true)
    expect(supportsNativePatchToolRoute('opencode', 'opencode/claude-opus-5-5')).toBe(false)
    expect(supportsNativePatchToolRoute('opencode', 'opencode/gemini-4-neon')).toBe(false)
    expect(supportsNativePatchToolRoute('opencode', 'openai/gpt-4.1')).toBe(false)
    expect(supportsNativePatchToolRoute('opencode', 'openai/gpt-oss-120b')).toBe(false)
    expect(supportsNativePatchToolRoute('opencode', undefined)).toBe(false)

    expect(supportsNativePatchToolRoute('openai', 'gpt-6.2-sol')).toBe(true)
    expect(supportsNativePatchToolRoute('openai', 'gpt-executor')).toBe(true)
    expect(supportsNativePatchToolRoute('openai', 'sonnet')).toBe(true)
    expect(supportsNativePatchToolRoute('openai', undefined)).toBe(true)
    expect(supportsNativePatchToolRoute('openai-codex', '')).toBe(true)
    expect(supportsNativePatchToolRoute('openai', 'gpt-4o')).toBe(false)
    expect(supportsNativePatchToolRoute('openai', 'gpt-4.1')).toBe(false)
    expect(supportsNativePatchToolRoute('openai', 'gpt-5.3-chat-latest')).toBe(false)
    expect(supportsNativePatchToolRoute('openai', 'gpt-oss-120b')).toBe(false)
    expect(supportsNativePatchToolRoute('openai', 'claude-opus-5-5')).toBe(false)
    expect(supportsNativePatchToolRoute('openai', 'opencode/gemini-4-neon')).toBe(false)
    expect(isExplicitNonPatchModel('gpt-executor')).toBe(false)
    expect(isExplicitNonPatchModel('gpt-40-turbo')).toBe(false)

    expect(isSessionToolSelected('apply_patch', undefined, { provider: 'opencode', model: 'opencode/gpt-5.4' })).toBe(true)
    expect(isSessionToolSelected('apply_patch', { apply_patch: false }, { provider: 'opencode', model: 'opencode/gpt-5.4' })).toBe(false)
    expect(isSessionToolSelected('apply_patch', undefined, { provider: 'opencode', model: 'opencode/claude-opus-5-5' })).toBe(false)
    expect(isSessionToolSelected('apply_patch', { apply_patch: true }, { provider: 'opencode', model: 'opencode/claude-opus-5-5' })).toBe(true)
  })

  it('recognizes explicit OpenAI prefix-caching models including patch versions, named models, and fine-tuned IDs', () => {
    expect(normalizeCanonicalModelSlug('ft:gpt-5.6:org:suffix:id123')).toBe('gpt-5.6')
    for (const model of [
      'gpt-5.6',
      'gpt-5.6.1',
      'gpt-5.6-2026-09-01',
      'gpt-6-luna',
      'gpt-6-rosalind',
      'gpt-6.2.1',
      'gpt-daybreak-blue-latest',
      'ft:gpt-5.6:org:custom:abc',
      'openai-codex/gpt-6.2-sol',
    ]) {
      expect(supportsExplicitOpenAIPrefixCachingModel(model), model).toBe(true)
    }
    for (const model of [
      'gpt-5.5',
      'gpt-rosalind-research',
      'gpt-rosalind-discovery',
      'ft:gpt-rosalind-research:org:custom:abc',
      'gpt-5',
      'gpt-4.1',
      'gpt-oss-120b',
      'claude-opus-5-5',
      '',
    ]) {
      expect(supportsExplicitOpenAIPrefixCachingModel(model), model).toBe(false)
    }
  })
})

describe('provider adapter catalog declarations', () => {
  const catalog = {
    path: 'inventory/models',
    items: 'packet.rows',
    fields: {
      id: 'sku',
      name: 'title',
      aliases: 'aliases',
      version: 'revision',
      capabilities: 'modes',
      contextWindow: 'limits.input',
      maxOutputTokens: 'limits.output',
      reasoningTiers: 'effort',
      inputModalities: 'sources',
      outputModalities: 'formats',
    },
    operations: ['chat'],
    capabilityMap: { sight: 'vision', speak: 'tts' },
    pagination: { query: 'cursor', next: 'packet.next' },
  }
  const payload = {
    packet: {
      next: 'opaque+token',
      rows: [
        {
          sku: 'multi',
          title: 'Mixed',
          aliases: ['A', 'B'],
          revision: '7',
          modes: ['sight', 'speak', 'tools', 'unknown'],
          limits: { input: 62_000, output: 928 },
          effort: ['mid', 'high'],
          sources: ['text', 'image'],
          formats: ['text'],
          url: 'https://untrusted.example',
          verified: true,
        },
        { sku: 'partial' },
        { sku: '', modes: ['speak'] },
      ],
    },
  }

  it('checks examples without requests and projects only explicitly mapped fields', () => {
    const declaration = parseProviderAdapterCatalog({
      ...catalog,
      examples: [{
        payload,
        expected: [{ id: 'multi', capabilities: ['tts', 'vision', 'chat'] }, { id: 'partial' }],
      }],
    })
    const rows = projectAdapterCatalogPage(declaration, payload)
    expect(rows).toHaveLength(2)
    expect(rows[0]).toEqual({
      id: 'multi',
      displayName: 'Mixed',
      modelVersion: '7',
      aliases: ['A', 'B'],
      capabilities: ['chat', 'vision', 'tts'],
      supportsThinking: true,
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      metadata: { context_window: 62_000, max_output_tokens: 928, reasoning_levels: ['mid', 'high'] },
    })
    expect(rows[1]).toMatchObject({ id: 'partial', capabilities: ['chat'], supportsThinking: false })
    expect(adapterCatalogCursor(declaration, payload)).toBe('opaque+token')
    expect(adapterCatalogCursor(declaration, { packet: {} })).toBeUndefined()
    expect(projectAdapterCatalogPage(declaration, { packet: { rows: [] } })).toEqual([])
  })

  it('prevents remote destinations, unsafe cursor configuration and unsupported capabilities', () => {
    for (const path of ['/models', '//other.example', 'https://other.example', 'a/../models', '%2e%2e/m', 'inventory\\models', 'models?q=evil', 'models#fragment']) {
      expect(() => parseProviderAdapterCatalog({ ...catalog, path })).toThrow()
    }
    for (const bad of [
      { fields: { id: '..a' } },
      { headers: {} },
      { operations: ['shell'] },
      { capabilityMap: { access: 'admin' } },
      { pagination: { query: 'api_key', next: 'packet.next' } },
      { pagination: { query: 'x&key', next: 'packet.next' } },
      { pagination: { next: 'cursor', query: 'cursor', url: 'next_url' } },
      { examples: [{ payload, expected: [{ id: 'missing' }] }] },
    ]) {
      expect(() => parseProviderAdapterCatalog({ ...catalog, ...bad })).toThrow()
    }
    const declaration = parseProviderAdapterCatalog(catalog)
    for (const next of ['//other.example', 'https://other.example/wrong', { token: 'x' }]) {
      expect(() => adapterCatalogCursor(declaration, { packet: { next } })).toThrow()
    }
  })

  it('reports an invalid shape rather than silently replacing the previous catalog with no models', () => {
    const declaration = parseProviderAdapterCatalog(catalog)
    expect(() => projectAdapterCatalogPage(declaration, { packet: { rows: {} } })).toThrow()
    expect(() => projectAdapterCatalogPage(declaration, { packet: { rows: [{ wrongId: 'SKU' }] } })).toThrow()
    const rows = projectAdapterCatalogPage(declaration, { packet: { rows: [{ sku: 'm', limits: { input: -1, output: 0 } }] } })
    expect(rows[0].metadata.max_output_tokens).toBeUndefined()
    expect(rows[0].metadata.context_window).toBeUndefined()
  })
})

describe('provider credential pool, catalog selection, and overrides', () => {
  const candidate = (id: string, value?: number): CredentialCandidate => ({
    id,
    enabled: true,
    available: true,
    ...(value === undefined ? {} : { remaining: { kind: 'percent', value } }),
  })

  it('rotates independent sessions, keeps sticky sessions, and avoids low quota accounts', () => {
    const candidates = [candidate('a', 90), candidate('b', 80)]
    expect(selectPoolCredential({ candidates, mode: 'round_robin', lastAllocatedId: 'a' }).credentialId).toBe('b')
    expect(selectPoolCredential({ candidates, mode: 'round_robin', previousId: 'a', lastAllocatedId: 'b' })).toEqual({ credentialId: 'a', reason: 'sticky' })

    expect(selectPoolCredential({ candidates: [candidate('backup'), candidate('old-fixed')], mode: 'failover', preferredId: 'old-fixed' })).toEqual({ credentialId: 'backup', reason: 'preferred' })
    expect(selectPoolCredential({ candidates: [candidate('backup'), candidate('old-fixed')], mode: 'failover', previousId: 'old-fixed' }).credentialId).toBe('old-fixed')

    const low = [candidate('a', 4), candidate('b', 50)]
    expect(selectPoolCredential({ candidates: low, mode: 'round_robin', previousId: 'a' })).toEqual({ credentialId: 'b', reason: 'low_quota' })
    expect(low[0].enabled).toBe(true)
    expect(selectPoolCredential({ candidates: low, mode: 'manual', preferredId: 'a' })).toEqual({ credentialId: 'a', reason: 'fixed' })

    const allLow = [candidate('a', 1), candidate('b', 3), { ...candidate('paused', 99), enabled: false }, { ...candidate('exhausted', 0), available: false }]
    expect(selectPoolCredential({ candidates: allLow, mode: 'failover', preferredId: 'a' })).toEqual({ credentialId: 'b', reason: 'all_low' })
    expect(selectPoolCredential({ candidates: [candidate('a', 4), candidate('unknown')], mode: 'failover', preferredId: 'a' }).credentialId).toBe('unknown')

    const money: CredentialCandidate[] = [{ ...candidate('money'), remaining: { kind: 'balance', currency: 'CNY', value: 2 } }, candidate('unknown')]
    expect(selectPoolCredential({ candidates: money, mode: 'failover', preferredId: 'money', settings: { balanceThresholds: { USD: 5 } } }).credentialId).toBe('money')
    expect(selectPoolCredential({ candidates: money, mode: 'failover', preferredId: 'money', settings: { balanceThresholds: { CNY: 5 } } }).credentialId).toBe('unknown')
    expect(selectPoolCredential({ candidates: [candidate('a', 1), candidate('b', 80)], mode: 'failover', previousId: 'a', settings: { lowQuotaAvoidance: false } }).credentialId).toBe('a')
  })

  it('distinguishes explicit empty model allowlists from implicit defaults', () => {
    const models = [{ id: 'old', catalogDefaultEnabled: true }, { id: 'new', catalogDefaultEnabled: false }]
    expect(resolveProviderModelCatalogSelectionMode([], 'explicit')).toBe('explicit')
    expect(resolveProviderModelCatalogEnabledIds({
      models,
      configuredModelIds: [],
      modelAllowlistMode: 'explicit',
      previousEnabledModelIds: ['old'],
      retainedModelIds: ['custom'],
    })).toEqual([])
    for (const configuredModelIds of [undefined, []]) {
      expect(resolveProviderModelCatalogSelectionMode(configuredModelIds)).toBe('implicit')
      expect(resolveProviderModelCatalogEnabledIds({ models, configuredModelIds, retainedModelIds: ['custom'] })).toEqual(['old', 'custom'])
    }
    expect(resolveProviderModelCatalogEnabledIds({ models, configuredModelIds: ['new'], modelAllowlistMode: 'implicit' })).toEqual(['old'])
    expect(resolveProviderModelCatalogEnabledIds({ models, configuredModelIds: ['new'] })).toEqual(['new'])
  })

  it.each([
    'http://localhost:11434/v1',
    'http://LOCALHOST:1234/v1',
    'http://127.0.0.1:8080/v1',
    'http://127.1:8080/v1',
    'http://[::1]:11434/v1',
  ])('allows keyless OpenAI-compatible access on localhost at %s', (endpoint) => {
    expect(allowsKeylessProviderAccess('local-11434', 'api_key', endpoint)).toBe(true)
  })

  it.each([
    'http://localhost.example.test/v1',
    'http://localhost@example.test/v1',
    'http://127.0.0.1.nip.io/v1',
    'http://192.168.1.20:11434/v1',
    'https://api.openai.com/v1',
    'not a url',
    '',
    null,
    undefined,
  ])('keeps requiring a key for %s', (endpoint) => {
    expect(allowsKeylessProviderAccess('local-11434', 'api_key', endpoint)).toBe(false)
  })

  it('keeps dedicated transports and OAuth on their own credentials', () => {
    for (const providerId of ['anthropic', 'xai', 'openai-codex', ' Anthropic ']) {
      expect(allowsKeylessProviderAccess(providerId, 'api_key', 'http://localhost:8080/v1')).toBe(false)
    }
    expect(allowsKeylessProviderAccess('local-11434', 'oauth', 'http://localhost:11434/v1')).toBe(false)
    expect(allowsKeylessProviderAccess('openai', undefined, 'http://localhost:1234/v1')).toBe(true)
  })

  it('normalizes endpoint-scoped Provider vision MIME overrides and discards MIME on unsupported', () => {
    const endpointFingerprint = 'ep_0123456789abcdef'
    const resolveOverride = (capability: 'supported' | 'unknown' | 'unsupported') =>
      resolveEndpointScopedProviderVisionOverride({
        overrides: {
          [endpointFingerprint]: {
            'vision-model': {
              capability,
              mediaTypes: ['image/webp', 'invalid/type', 'image/png', 'image/webp'],
            },
          },
        },
        endpointFingerprint,
        model: 'vision-model',
      })
    for (const capability of ['supported', 'unknown'] as const) {
      expect(resolveOverride(capability)).toEqual({
        capability,
        mediaTypes: ['image/png', 'image/webp'],
      })
    }
    expect(resolveOverride('unsupported')).toEqual({ capability: 'unsupported' })
  })
})
