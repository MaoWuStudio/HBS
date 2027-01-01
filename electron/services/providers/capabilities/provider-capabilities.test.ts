// SPDX-License-Identifier: MPL-2.0
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import { resolveExecutionRoute } from '@shared/providers/executionRoute'
import {
  normalizeProviderContextAccountingMetadata,
  normalizeProviderDispatchRecordMetadata,
} from '@shared/providers/messageMetadata'
import {
  buildContextWindowCapabilityIdentity,
  fingerprintProviderEndpoint,
  type ContextWindowCapabilityIdentity,
} from '@shared/providers/modelCapabilities'
import { resolveProviderVisibleContextAnchor } from '@shared/runtime/context/providerVisibleContextAnchor'
import type { ModelReasoningCapability } from '@shared/runtime/reasoningRuntime'
import { readBundledMaintainedModelCatalogSnapshot } from '../catalog/bundled-maintained-model-catalog'
import { lookupMaintainedModel } from '../catalog/maintained-model-catalog'
import type { ModelEntry } from '../catalog/model-fetcher'
import {
  clearContextWindowOverflowObservationsForTest,
  rememberContextWindowOverflowObservation,
  resolveContextWindowOverflowObservation,
} from './context-window-overflow-observation-store'
import {
  clearMainContextCapabilitySnapshotForTest,
  replaceMainContextCapabilitySnapshot,
  resolveMainContextCapability,
  resolveMainModelInputModalities,
  resolveMainModelReasoningCapability,
} from './main-context-capability-registry'
import { resolveMainDispatchContextWindowCapability } from './main-context-capability-resolution'
import {
  beginProviderStructuredToolsAttempt,
  clearProviderStructuredToolsCapabilitiesForTest,
  configureProviderStructuredToolsCapabilityStore,
  createProviderStructuredToolsIdentity,
  markProviderStructuredToolsSupported,
  readProviderStructuredToolsCapability,
  recordProviderStructuredToolsEvidence,
  resetProviderStructuredToolsCapabilityMemoryForTest,
} from './provider-structured-tools-capability'
import {
  ProviderStructuredToolsCapabilityStore,
  type ProviderStructuredToolsCapabilityStorageAdapter,
  type ProviderStructuredToolsCapabilityStoredEntry,
  type ProviderStructuredToolsStoredIdentity,
} from './provider-structured-tools-capability-store'

describe('complete model and usage identities', () => {
  const endpoint = 'https://gateway.invalid/v1'
  const identity = (model: string) => buildContextWindowCapabilityIdentity({ provider: 'openai', backendType: 'native_agent', productRoute: 'openai', endpoint, model })!
  const resolve = (model: string) => resolveMainDispatchContextWindowCapability({ executionRoute: resolveExecutionRoute({ backendType: 'native_agent', apiProvider: 'openai', model })!, modelId: model, canonicalBaseUrl: endpoint })

  beforeEach(() => {
    clearMainContextCapabilitySnapshotForTest()
    clearContextWindowOverflowObservationsForTest()
  })

  it('retains catalog capacity for long model IDs through canonical route registration', () => {
    const model = `${'m'.repeat(700)}末尾`
    const stats = replaceMainContextCapabilitySnapshot({ 'api:openai': [{ id: model, displayName: model, provider: 'openai', supportsThinking: false, contextWindowStatus: 'known', contextWindow: 128000, contextWindowSource: 'provider_catalog', contextWindowIdentity: identity(model) }] })
    expect(stats).toMatchObject({ entryCount: 1, skippedEntryCount: 0 })
    expect(resolve(model)).toMatchObject({ status: 'known', tokens: 128000, identity: { model } })
  })

  it('partitions overflow observations by the complete identity', () => {
    const prefix = 'm'.repeat(256)
    rememberContextWindowOverflowObservation(resolve(`${prefix}A`).identity!, { schemaVersion: 1, adapter: 'openai-compatible', evidenceKind: 'structured_field', limitKind: 'input', maximumTokens: 8000, requestedTokens: 9000 })
    expect(resolve(`${prefix}A`)).toMatchObject({ status: 'known', tokens: 8000 })
    expect(resolve(`${prefix}B`).status).toBe('unknown')
  })

  it('keeps authoritative usage anchors and request identities through metadata normalization', () => {
    const model = `${'m'.repeat(128)}模型`
    const accounting = { source: 'chat_handler', stage: 'usage', provider: 'openai', backendType: 'native_agent', model, requestId: 'r'.repeat(300), contextWindowIdentity: identity(model), assistantDeltaCoverage: 'whole_message', anchorTokens: 100000, tokenCountSource: 'provider_usage' }
    const normalized = normalizeProviderContextAccountingMetadata(accounting)!
    expect(normalized.model).toBe(model)
    expect(normalized.requestId).toBe(accounting.requestId)
    const message: ChatMessage = { id: 'usage', role: 'assistant', content: 'answer', timestamp: 1, meta: { contextAccounting: normalized } }
    const expected = { modelId: model, backendType: 'native_agent', contextWindowIdentity: identity(model) }
    expect(resolveProviderVisibleContextAnchor([message], expected)).toMatchObject({ tokens: 100000, mode: 'authoritative' })
    expect(resolveProviderVisibleContextAnchor([message], { ...expected, modelId: `${model}other` })).toBeUndefined()
    expect(normalizeProviderDispatchRecordMetadata({ source: 'chat_dispatch', stage: 'request', model, provider: 'openai', firstMessageId: 'id'.repeat(200) })).toMatchObject({ model, firstMessageId: 'id'.repeat(200) })
  })
})

describe('context-window overflow observation store', () => {
  const identity: ContextWindowCapabilityIdentity = {
    provider: 'openai',
    backendType: 'native_agent',
    productRoute: 'openai',
    endpointFingerprint: 'ep_0123456789abcdef',
    model: 'test-model',
    modelVersion: 'test-model@1',
  }

  beforeEach(() => clearContextWindowOverflowObservationsForTest())

  it('keeps the smallest observed bound for one exact route identity', () => {
    rememberContextWindowOverflowObservation(identity, {
      schemaVersion: 1,
      adapter: 'openai-compatible',
      evidenceKind: 'structured_field',
      limitKind: 'total',
      maximumTokens: 128_000,
      requestedTokens: 140_000,
    }, 1_000)
    rememberContextWindowOverflowObservation(identity, {
      schemaVersion: 1,
      adapter: 'openai-compatible',
      evidenceKind: 'structured_field',
      limitKind: 'total',
      maximumTokens: 256_000,
      requestedTokens: 300_000,
    }, 2_000)

    expect(resolveContextWindowOverflowObservation(identity, 3_000)).toMatchObject({
      maximumTokens: 128_000,
      limitKind: 'total',
    })
  })

  it('isolates endpoint and model version and expires observations', () => {
    rememberContextWindowOverflowObservation(identity, {
      schemaVersion: 1,
      adapter: 'anthropic-messages',
      evidenceKind: 'strict_message',
      limitKind: 'input',
      maximumTokens: 200_000,
      requestedTokens: 210_000,
    }, 1_000)

    expect(resolveContextWindowOverflowObservation({
      ...identity,
      endpointFingerprint: 'ep_fedcba9876543210',
    }, 2_000)).toBeUndefined()
    expect(resolveContextWindowOverflowObservation({
      ...identity,
      modelVersion: 'test-model@2',
    }, 2_000)).toBeUndefined()
    expect(resolveContextWindowOverflowObservation(identity, 8 * 24 * 60 * 60 * 1000))
      .toBeUndefined()
  })

  it('bounds thousands of dynamic route identities by evicting the oldest observation', () => {
    for (let index = 0; index < 2_050; index += 1) {
      rememberContextWindowOverflowObservation({
        ...identity,
        model: `dynamic-model-${index}`,
        modelVersion: `dynamic-model-${index}@1`,
      }, {
        schemaVersion: 1,
        adapter: 'openai-compatible',
        evidenceKind: 'structured_field',
        limitKind: 'total',
        maximumTokens: 128_000,
        requestedTokens: 140_000,
      }, index + 1)
    }

    expect(resolveContextWindowOverflowObservation({
      ...identity,
      model: 'dynamic-model-0',
      modelVersion: 'dynamic-model-0@1',
    }, 3_000)).toBeUndefined()
    expect(resolveContextWindowOverflowObservation({
      ...identity,
      model: 'dynamic-model-2049',
      modelVersion: 'dynamic-model-2049@1',
    }, 3_000)).toMatchObject({ maximumTokens: 128_000 })
  })
})

describe('Main context capability registry', () => {
  const ENDPOINT_FINGERPRINT = 'ep_0123456789abcdef'

  function contextIdentity(
    model: string,
    overrides: Partial<ContextWindowCapabilityIdentity> = {},
  ): ContextWindowCapabilityIdentity {
    return {
      provider: 'openai',
      backendType: 'native_agent',
      productRoute: 'responses',
      endpointFingerprint: ENDPOINT_FINGERPRINT,
      model,
      modelVersion: '2026-08-10',
      ...overrides,
    }
  }

  function modelEntry(input: {
    id: string
    identity?: ContextWindowCapabilityIdentity
    contextWindow?: number
    advertisedContextWindow?: number
    source?: ModelEntry['contextWindowSource']
    status?: ModelEntry['contextWindowStatus']
    catalogIdentity?: string
    reasoningCapability?: ModelReasoningCapability
    inputModalities?: readonly string[]
  }): ModelEntry {
    return {
      id: input.id,
      displayName: input.id,
      supportsThinking: false,
      provider: input.identity?.provider ?? 'openai',
      ...(input.contextWindow ? { contextWindow: input.contextWindow } : {}),
      ...(input.advertisedContextWindow
        ? { advertisedContextWindow: input.advertisedContextWindow }
        : {}),
      ...(input.source ? { contextWindowSource: input.source } : {}),
      ...(input.status ? { contextWindowStatus: input.status } : {}),
      ...(input.identity ? { contextWindowIdentity: input.identity } : {}),
      ...(input.catalogIdentity
        ? { contextWindowCatalogIdentity: input.catalogIdentity }
        : {}),
      ...(input.reasoningCapability ? { reasoningCapability: input.reasoningCapability } : {}),
      ...(input.inputModalities === undefined ? {} : { inputModalities: input.inputModalities }),
    }
  }

  beforeEach(() => {
    clearMainContextCapabilitySnapshotForTest()
  })

  it('keeps one canonical route record and ignores compatibility aliases', () => {
    const entry = modelEntry({
      id: 'gpt-exact',
      identity: contextIdentity('gpt-exact'),
      contextWindow: 32_000,
      status: 'known',
      source: 'provider_metadata',
    })

    const stats = replaceMainContextCapabilitySnapshot({
      'api:openai': [entry],
      openai: [entry],
    })

    expect(stats).toMatchObject({
      revision: 1,
      routeCount: 1,
      entryCount: 1,
      ignoredAliasCount: 1,
      skippedEntryCount: 0,
    })
    const resolved = resolveMainContextCapability(
      'api:openai',
      'gpt-exact',
      contextIdentity('gpt-exact'),
    )
    expect(resolved).toMatchObject({
      routeKey: 'api:openai',
      modelId: 'gpt-exact',
      status: 'known',
      tokens: 32_000,
      source: 'provider_metadata',
      identity: contextIdentity('gpt-exact'),
    })
    expect(Object.isFrozen(resolved)).toBe(true)
    expect(Object.isFrozen(resolved?.identity)).toBe(true)
    expect(resolveMainContextCapability(
      'openai',
      'gpt-exact',
      contextIdentity('gpt-exact'),
    )).toBeUndefined()
  })

  it('partitions the same exact model id by API and CLI route', () => {
    replaceMainContextCapabilitySnapshot({
      'api:openai': [modelEntry({
        id: 'shared-model',
        identity: contextIdentity('shared-model'),
        contextWindow: 8_000,
        status: 'known',
        source: 'provider_metadata',
      })],
      'cli:codex': [modelEntry({
        id: 'shared-model',
        identity: contextIdentity('shared-model', {
          backendType: 'codex',
          productRoute: 'codex-app-server',
          endpointFingerprint: 'ep_fedcba9876543210',
        }),
        contextWindow: 128_000,
        status: 'known',
        source: 'provider_catalog',
      })],
    })

    expect(resolveMainContextCapability(
      'api:openai',
      'shared-model',
      contextIdentity('shared-model'),
    )?.tokens).toBe(8_000)
    expect(resolveMainContextCapability(
      'cli:codex',
      'shared-model',
      contextIdentity('shared-model', {
        backendType: 'codex',
        productRoute: 'codex-app-server',
        endpointFingerprint: 'ep_fedcba9876543210',
      }),
    )?.tokens).toBe(128_000)
  })

  it('resolves frozen reasoning metadata from the exact Main-owned route snapshot', () => {
    const reasoningCapability: ModelReasoningCapability = {
      source: 'provider_metadata',
      supportedTiers: ['low', 'mid', 'high'],
      codexReasoningLevelByTier: { high: 'xhigh' },
      maxBudgetTokens: 6_000,
      supportsReasoningSummary: true,
    }
    replaceMainContextCapabilitySnapshot({
      'api:openai': [modelEntry({
        id: 'reasoning-model',
        identity: contextIdentity('reasoning-model'),
        status: 'unknown',
        source: 'fallback',
        reasoningCapability,
      })],
    })

    const resolved = resolveMainModelReasoningCapability({
      backendType: 'native_agent',
      apiProvider: 'openai',
      model: 'reasoning-model',
    })
    expect(resolved).toEqual(reasoningCapability)
    expect(Object.isFrozen(resolved)).toBe(true)
    expect(Object.isFrozen(resolved?.supportedTiers)).toBe(true)
    expect(Object.isFrozen(resolved?.codexReasoningLevelByTier)).toBe(true)
    expect(resolveMainModelReasoningCapability({
      backendType: 'native_agent',
      apiProvider: 'anthropic',
      model: 'reasoning-model',
    })).toBeUndefined()
  })

  it('resolves frozen input modalities only for the exact Provider route and endpoint', () => {
    replaceMainContextCapabilitySnapshot({
      'api:openai': [modelEntry({
        id: 'vision-model',
        identity: contextIdentity('vision-model', {
          productRoute: 'openai',
          endpointFingerprint: fingerprintProviderEndpoint('https://api.openai.com/v1'),
        }),
        status: 'unknown',
        inputModalities: ['image', 'text'],
      })],
    })

    const modalities = resolveMainModelInputModalities({
      provider: 'openai',
      model: 'vision-model',
      endpoint: 'https://api.openai.com/v1',
    })
    expect(modalities).toEqual(['image', 'text'])
    expect(Object.isFrozen(modalities)).toBe(true)
    expect(resolveMainModelInputModalities({
      provider: 'openai',
      model: 'vision-model',
      endpoint: 'https://proxy.example.test/v1',
    })).toBeUndefined()
  })

  it('represents unknown as zero even when a legacy estimate is present', () => {
    replaceMainContextCapabilitySnapshot({
      'api:openai': [modelEntry({
        id: 'unreported-model',
        identity: contextIdentity('unreported-model'),
        contextWindow: 256_000,
        status: 'unknown',
        source: 'fallback',
      })],
    })

    expect(resolveMainContextCapability(
      'api:openai',
      'unreported-model',
      contextIdentity('unreported-model'),
    )).toEqual({
      routeKey: 'api:openai',
      modelId: 'unreported-model',
      status: 'unknown',
      tokens: 0,
      source: 'unknown',
      identity: contextIdentity('unreported-model'),
    })
  })

  it('preserves maintained-catalog provenance and advertised limits', () => {
    replaceMainContextCapabilitySnapshot({
      'api:openai': [modelEntry({
        id: 'catalog-model',
        identity: contextIdentity('catalog-model'),
        contextWindow: 32_000,
        advertisedContextWindow: 64_000,
        status: 'known',
        source: 'maintained_catalog',
        catalogIdentity: 'models-dev:0123456789abcdef',
      })],
    })

    expect(resolveMainContextCapability(
      'api:openai',
      'catalog-model',
      contextIdentity('catalog-model'),
    )).toMatchObject({
      status: 'known',
      tokens: 32_000,
      source: 'maintained_catalog',
      advertisedContextWindow: 64_000,
      catalogIdentity: 'models-dev:0123456789abcdef',
    })
  })

  it('rejects incomplete, route-mismatched, and unproven maintained records', () => {
    const stats = replaceMainContextCapabilitySnapshot({
      'api:openai': [
        modelEntry({
          id: 'missing-identity',
          contextWindow: 8_000,
          status: 'known',
          source: 'provider_metadata',
        }),
        modelEntry({
          id: 'wrong-route',
          identity: contextIdentity('wrong-route', { provider: 'anthropic' }),
          contextWindow: 8_000,
          status: 'known',
          source: 'provider_metadata',
        }),
        modelEntry({
          id: 'unproven-catalog',
          identity: contextIdentity('unproven-catalog'),
          contextWindow: 8_000,
          status: 'known',
          source: 'maintained_catalog',
        }),
        modelEntry({
          id: 'unknown-route',
          identity: contextIdentity('unknown-route', { productRoute: 'unknown-route' }),
          contextWindow: 8_000,
          status: 'known',
          source: 'provider_metadata',
        }),
      ],
      'api:OPENAI': [modelEntry({
        id: 'non-canonical-route',
        identity: contextIdentity('non-canonical-route'),
        contextWindow: 8_000,
        status: 'known',
        source: 'provider_metadata',
      })],
    })

    expect(stats).toMatchObject({
      routeCount: 1,
      entryCount: 0,
      ignoredAliasCount: 1,
      skippedEntryCount: 4,
    })
  })

  it('publishes a replacement atomically and removes records absent from the next snapshot', () => {
    replaceMainContextCapabilitySnapshot({
      'api:openai': [modelEntry({
        id: 'old-model',
        identity: contextIdentity('old-model'),
        contextWindow: 8_000,
        status: 'known',
        source: 'provider_metadata',
      })],
    })

    let first = true
    const throwingModels = {
      [Symbol.iterator]() {
        return {
          next() {
            if (first) {
              first = false
              return {
                done: false,
                value: modelEntry({
                  id: 'partial-model',
                  identity: contextIdentity('partial-model'),
                  contextWindow: 32_000,
                  status: 'known',
                  source: 'provider_metadata',
                }),
              }
            }
            throw new Error('catalog iteration failed')
          },
        }
      },
    } as unknown as readonly ModelEntry[]

    expect(() => replaceMainContextCapabilitySnapshot({
      'api:openai': throwingModels,
    })).toThrow('catalog iteration failed')
    expect(resolveMainContextCapability(
      'api:openai',
      'old-model',
      contextIdentity('old-model'),
    )?.tokens).toBe(8_000)
    expect(resolveMainContextCapability(
      'api:openai',
      'partial-model',
      contextIdentity('partial-model'),
    )).toBeUndefined()

    const stats = replaceMainContextCapabilitySnapshot({
      'api:openai': [modelEntry({
        id: 'new-model',
        identity: contextIdentity('new-model'),
        contextWindow: 32_000,
        status: 'known',
        source: 'provider_metadata',
      })],
    })
    expect(stats.revision).toBe(2)
    expect(resolveMainContextCapability(
      'api:openai',
      'old-model',
      contextIdentity('old-model'),
    )).toBeUndefined()
    expect(resolveMainContextCapability(
      'api:openai',
      'new-model',
      contextIdentity('new-model'),
    )?.tokens).toBe(32_000)
  })

  it('rejects a stale record when the same provider and model use another endpoint', () => {
    replaceMainContextCapabilitySnapshot({
      'api:openai': [modelEntry({
        id: 'same-model',
        identity: contextIdentity('same-model'),
        contextWindow: 32_000,
        status: 'known',
        source: 'provider_metadata',
      })],
    })

    expect(resolveMainContextCapability(
      'api:openai',
      'same-model',
      contextIdentity('same-model', {
        endpointFingerprint: 'ep_aaaaaaaaaaaaaaaa',
      }),
    )).toBeUndefined()
  })
})

describe('Main dispatch context-window capability', () => {
  function directIdentity(endpoint: string) {
    return buildContextWindowCapabilityIdentity({
      provider: 'openai',
      backendType: 'native_agent',
      productRoute: 'openai',
      endpoint,
      model: 'same-model',
      modelVersion: 'same-model@2026-08-10',
    })!
  }

  beforeEach(() => {
    clearMainContextCapabilitySnapshotForTest()
    clearContextWindowOverflowObservationsForTest()
  })

  it.each([
    ['openai', 'gpt-6.1-terra', 'https://api.openai.com/v1', 272_000, 1_050_000],
    ['openai', 'gpt-5.4-pro', 'https://api.openai.com/v1', 272_000, 1_050_000],
    ['google', 'gemini-3.1-pro-preview', 'https://generativelanguage.googleapis.com/v1beta', 200_000, 1_048_576],
    ['google-vertex', 'google/gemini-3.1-pro-preview', 'https://aiplatform.googleapis.com/v1/projects/test/locations/global/endpoints/openapi', 200_000, 1_048_576],
  ] as const)('uses the standard tier for %s %s before discovery and honors explicit choices', (provider, model, endpoint, base, max) => {
    const input = {
      executionRoute: resolveExecutionRoute({ backendType: 'native_agent', apiProvider: provider, model })!,
      modelId: model, canonicalBaseUrl: endpoint,
    }
    const resolve = resolveMainDispatchContextWindowCapability
    expect(resolve(input)).toMatchObject({ baseTokens: base, tokens: base * .95, autoCompactTriggerTokens: base * .9 })
    expect(resolve({ ...input, endpointScopedOverrides: { [model]: { mode: 'maximum' } } }))
      .toMatchObject({ source: 'user_override', baseTokens: max, tokens: Math.floor(max * .95) })
    expect(resolve({ ...input, endpointScopedOverrides: { [model]: { mode: 'custom', tokens: 500_000 } } }))
      .toMatchObject({ source: 'user_override', baseTokens: 500_000, tokens: Math.floor(500_000 * (Math.floor(max * .95) / max)) })
    expect(resolve({ ...input, endpointScopedOverrides: { [model]: 650_000 } }).tokens).toBe(650_000)
  })

  it.each([
    ['gpt-6.1-terra', 'plugin:gateway'],
    ['gpt-5.4-mini', undefined],
  ])('releases a stale standard-rate window when %s no longer uses tiered pricing', (model, protocolAdapterId) => {
    const provider = 'openai'
    const endpoint = 'https://api.openai.com/v1'
    const identity = buildContextWindowCapabilityIdentity({ provider, backendType: 'native_agent', productRoute: provider, endpoint, model })!
    replaceMainContextCapabilitySnapshot({
      'api:openai': [{
        id: model, displayName: model, supportsThinking: true, provider, contextWindowIdentity: identity,
        contextWindow: 258_400, advertisedContextWindow: 272_000, autoCompactTriggerTokens: 244_800,
        contextWindowSource: 'provider_metadata', contextWindowStatus: 'known',
        contextWindowOptions: { defaultTokens: 1_050_000, maximumTokens: 1_050_000, longContextThresholdTokens: 272_000 },
      }],
    })
    const input = {
      executionRoute: resolveExecutionRoute({ backendType: 'native_agent', apiProvider: provider, model })!,
      modelId: model, canonicalBaseUrl: endpoint, protocolAdapterId,
    }
    expect(resolveMainDispatchContextWindowCapability(input)).toMatchObject({
      baseTokens: 1_050_000, tokens: 997_500, autoCompactTriggerTokens: 945_000,
    })
    expect(resolveMainDispatchContextWindowCapability({ ...input, endpointScopedOverrides: { [model]: 120_000 } }))
      .toMatchObject({ tokens: 120_000, source: 'user_override' })
  })

  it.each(['xai', 'xai_api'])('resolves the official Grok 5 Beta window before discovery on %s without affecting relays', provider => {
    const model = 'grok-5-beta'
    const input = {
      executionRoute: resolveExecutionRoute({ backendType: 'native_agent', apiProvider: provider, model })!,
      modelId: model, canonicalBaseUrl: 'https://api.x.ai/v1',
    }
    expect(resolveMainDispatchContextWindowCapability(input)).toMatchObject({
      baseTokens: 576_000, tokens: 547_200, source: 'provider_catalog',
    })
    expect(resolveMainDispatchContextWindowCapability({ ...input, canonicalBaseUrl: 'https://relay.example/v1' }).status).toBe('unknown')
    expect(resolveMainDispatchContextWindowCapability({ ...input, endpointScopedOverrides: { [model]: 120_000 } }))
      .toMatchObject({ tokens: 120_000, source: 'user_override' })
  })

  it.each([
    ['https://dashscope.aliyuncs.com/compatible-mode/v1', 800_000],
    ['https://dashscope-intl.aliyuncs.com/compatible-mode/v1', 800_000],
    ['https://relay.example/compatible-mode/v1', 991_808],
  ] as const)('reserves input for Bailian Responses only on the final route %s', (endpoint, tokens) => {
    const model = 'qwen3.8-max'
    const provider = 'qwen'
    const identity = buildContextWindowCapabilityIdentity({ provider, backendType: 'native_agent', productRoute: provider, endpoint, model })!
    replaceMainContextCapabilitySnapshot({
      'api:qwen': [{
        id: model, displayName: model, supportsThinking: true, provider, advertisedContextWindow: 1_000_000,
        contextWindow: 991_808, contextWindowStatus: 'known', contextWindowSource: 'provider_metadata',
        contextWindowIdentity: identity,
      }],
    })
    const input = {
      executionRoute: resolveExecutionRoute({ backendType: 'native_agent', apiProvider: provider, model })!,
      modelId: model, canonicalBaseUrl: endpoint,
    }
    const resolve = resolveMainDispatchContextWindowCapability
    expect(resolve(input)).toMatchObject({ tokens, baseTokens: 1_000_000, autoCompactTriggerTokens: Math.floor(tokens * (0.9 / 0.95)) })
    expect(resolve({ ...input, protocolConfig: { openaiProtocol: 'chat_completions' } }).tokens).toBe(991_808)
    expect(resolve({ ...input, protocolConfig: { openaiProtocol: 'responses', modelProtocols: { [model]: 'chat_completions' } } }).tokens).toBe(991_808)
    expect(resolve({ ...input, protocolConfig: { openaiProtocol: 'chat_completions', modelProtocols: { [model]: 'responses' } } }).tokens).toBe(tokens)
    expect(resolve({ ...input, protocolAdapterId: 'plugin:test' }).tokens).toBe(991_808)
    expect(resolve({ ...input, endpointScopedOverrides: { [model]: 64_000 } }).tokens).toBe(64_000)
    const apiKeys = [{ id: 'b', name: 'secondary', apiKey: 'fixture', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' }]
    expect(resolve({ ...input, protocolConfig: { keyRotationMode: 'failover', apiKeys: [{ ...apiKeys[0], apiKey: '' }] } }).tokens).toBe(tokens)
    expect(resolve({ ...input, protocolConfig: { keyRotationMode: 'failover', apiKeys } }).tokens).toBe(800_000)
    expect(resolve({ ...input, protocolConfig: { keyRotationMode: 'manual', apiKeys } }).tokens).toBe(tokens)
    expect(resolve({ ...input, protocolConfig: { keyRotationMode: 'round_robin', apiKeys: [{ ...apiKeys[0], enabled: false }] } }).tokens).toBe(tokens)
    rememberContextWindowOverflowObservation(identity, {
      schemaVersion: 1, adapter: 'openai-compatible', evidenceKind: 'structured_field', limitKind: 'total', maximumTokens: 500_000,
    })
    expect(resolve(input).tokens).toBe(tokens === 800_000 ? 400_000 : 475_000)
    clearContextWindowOverflowObservationsForTest()
    rememberContextWindowOverflowObservation(identity, {
      schemaVersion: 1, adapter: 'openai-compatible', evidenceKind: 'structured_field', limitKind: 'input', maximumTokens: 500_000,
    })
    expect(resolve(input).tokens).toBe(500_000)
  })

  it.each(['failover', 'round_robin'] as const)('budgets each Bailian endpoint independently before %s', keyRotationMode => {
    const provider = 'qwen'
    const model = 'qwen-plus'
    const relay = 'https://relay.example/v1'
    const official = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
    const primary = { id: 'a', name: 'relay', apiKey: 'fixture', baseUrl: relay }
    const secondary = { id: 'b', name: 'official', apiKey: 'fixture' }
    const channel = { keyRotationMode, baseUrl: official, apiKeys: [primary, secondary] }
    const route = {
      executionRoute: resolveExecutionRoute({ backendType: 'native_agent', apiProvider: provider, model })!,
      modelId: model, canonicalBaseUrl: relay,
    }
    const resolve = resolveMainDispatchContextWindowCapability
    const small = { [model]: { mode: 'custom' as const, tokens: 64_000 } }
    const large = { [model]: { mode: 'custom' as const, tokens: 1_200_000 } }
    const input = { ...route, endpointScopedOverrides: large, protocolConfig: channel }
    const officialBudget = resolve({ ...route, canonicalBaseUrl: official })
    expect(officialBudget.tokens).toBe(800_000)
    expect(resolve({ ...input, endpointScopedOverrides: small })).toMatchObject({
      tokens: 60_800, autoCompactTriggerTokens: 57_600, source: 'user_override',
    })
    expect(resolve(input)).toMatchObject({
      tokens: 800_000, autoCompactTriggerTokens: 757_894, identity: { endpointFingerprint: fingerprintProviderEndpoint(relay) },
    })
    const poolOnly = resolve({ ...route, protocolConfig: channel })
    expect(poolOnly.tokens).toBe(800_000)
    expect(poolOnly).not.toHaveProperty('baseTokens')
    expect(resolve(route).status).toBe('unknown')
    expect(resolve({ ...input, protocolConfig: { ...channel, modelProtocols: { [model]: 'chat_completions' } } }).tokens).toBe(950_000)
    expect(resolve({ ...input, protocolConfig: { ...channel, contextWindowOverridesByEndpoint: {
      [fingerprintProviderEndpoint(official)]: small,
    } } }).tokens).toBe(60_800)
    for (const excluded of [{ enabled: false }, { apiKey: ' ' }]) {
      expect(resolve({ ...input, protocolConfig: { ...channel, apiKeys: [primary, { ...secondary, ...excluded }] } }).tokens).toBe(1_140_000)
    }
    replaceMainContextCapabilitySnapshot({
      'api:qwen': [{
        id: model, displayName: model, supportsThinking: true, provider, advertisedContextWindow: 1_000_000,
        contextWindow: 700_000, contextWindowStatus: 'known', contextWindowSource: 'provider_metadata',
        contextWindowIdentity: officialBudget.identity!,
      }],
    })
    expect(resolve(input).tokens).toBe(700_000)
    rememberContextWindowOverflowObservation(officialBudget.identity!, {
      schemaVersion: 1, adapter: 'openai-compatible', evidenceKind: 'structured_field', limitKind: 'total', maximumTokens: 500_000,
    })
    expect(resolve(input).tokens).toBe(400_000)
    rememberContextWindowOverflowObservation(resolve(input).identity!, {
      schemaVersion: 1, adapter: 'openai-compatible', evidenceKind: 'structured_field', limitKind: 'total', maximumTokens: 300_000,
    })
    expect(resolve(input).tokens).toBe(285_000)
  })

  it('honors the Ollama engine window without expanding a smaller host budget', () => {
    const model = 'local-test:latest', baseUrl = 'http://localhost:11434/v1'
    const input = {
      executionRoute: resolveExecutionRoute({ backendType: 'native_agent', apiProvider: 'local-11434', model })!,
      canonicalBaseUrl: baseUrl, modelId: model, protocolConfig: {
        baseUrl, localRuntime: { engine: 'ollama' as const, startup: 'manual' as const, models: { 'local-test': { numCtx: 32000 } } },
      },
    }
    expect(resolveMainDispatchContextWindowCapability(input)).toMatchObject({ status: 'known', tokens: 30_400 })
    for (const tokens of [16000, 64000]) {
      const endpointScopedOverrides = { [model]: { mode: 'custom' as const, tokens } }
      expect(resolveMainDispatchContextWindowCapability({ ...input, endpointScopedOverrides }).tokens).toBe(Math.min(tokens, 32000) * 0.95)
    }
  })

  it('does not infer a Bailian window from a user selection or an unrelated relay model', () => {
    const model = 'unknown-model'
    const official = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
    const input = {
      executionRoute: resolveExecutionRoute({ backendType: 'native_agent', apiProvider: 'qwen', model })!,
      canonicalBaseUrl: 'https://relay.example/v1', modelId: model,
      protocolConfig: { keyRotationMode: 'failover' as const, apiKeys: [{ id: 'b', name: 'official', apiKey: 'fixture', baseUrl: official }] },
    }
    expect(resolveMainDispatchContextWindowCapability(input).status).toBe('unknown')
    const endpointScopedOverrides = { [model]: { mode: 'custom' as const, tokens: 64_000 } }
    for (const canonicalBaseUrl of [input.canonicalBaseUrl, official]) {
      expect(resolveMainDispatchContextWindowCapability({ ...input, canonicalBaseUrl, endpointScopedOverrides }).tokens).toBe(60_800)
    }
  })

  it('uses tokens only from the exact Main registry record', () => {
    const endpoint = 'https://small.example/v1'
    const identity = directIdentity(endpoint)
    replaceMainContextCapabilitySnapshot({
      'api:openai': [{
        id: 'same-model',
        displayName: 'Same model',
        supportsThinking: false,
        provider: 'openai',
        contextWindow: 8_000,
        contextWindowStatus: 'known',
        contextWindowSource: 'provider_catalog',
        contextWindowIdentity: identity,
      }],
    })

    expect(resolveMainDispatchContextWindowCapability({
      executionRoute: resolveExecutionRoute({
        backendType: 'native_agent',
        apiProvider: 'openai',
        model: 'same-model',
      })!,
      modelId: 'same-model',
      canonicalBaseUrl: endpoint,
    })).toMatchObject({ status: 'known', tokens: 8_000, source: 'provider_catalog' })
  })

  it('rejects a stale record after the configured endpoint changes', () => {
    const oldEndpoint = 'https://small.example/v1'
    const oldIdentity = directIdentity(oldEndpoint)
    replaceMainContextCapabilitySnapshot({
      'api:openai': [{
        id: 'same-model',
        displayName: 'Same model',
        supportsThinking: false,
        provider: 'openai',
        contextWindow: 1_000_000,
        contextWindowStatus: 'known',
        contextWindowSource: 'provider_catalog',
        contextWindowIdentity: oldIdentity,
      }],
    })

    expect(resolveMainDispatchContextWindowCapability({
      executionRoute: resolveExecutionRoute({
        backendType: 'native_agent',
        apiProvider: 'openai',
        model: 'same-model',
      })!,
      modelId: 'same-model',
      canonicalBaseUrl: 'https://new.example/v1',
    })).toMatchObject({ status: 'unknown', tokens: 0, source: 'unknown' })
  })

  it('uses only an override already selected for the current endpoint', () => {
    const endpoint = 'https://small.example/v1'
    const capability = resolveMainDispatchContextWindowCapability({
      executionRoute: resolveExecutionRoute({
        backendType: 'native_agent',
        apiProvider: 'openai',
        model: 'same-model',
      })!,
      modelId: 'same-model',
      canonicalBaseUrl: endpoint,
      endpointScopedOverrides: { 'same-model': 8_000 },
    })

    expect(capability).toMatchObject({
      status: 'known',
      tokens: 8_000,
      autoCompactTriggerTokens: 7_578,
      source: 'user_override',
    })
    expect(capability).not.toHaveProperty('baseTokens')
    expect(capability.identity?.endpointFingerprint).toBe(fingerprintProviderEndpoint(endpoint))
  })

  it('lets an exact effective override outrank a registered public catalog value', () => {
    const endpoint = 'https://small.example/v1'
    const identity = directIdentity(endpoint)
    replaceMainContextCapabilitySnapshot({
      'api:openai': [{
        id: 'same-model',
        displayName: 'Same model',
        supportsThinking: false,
        provider: 'openai',
        contextWindow: 258_400,
        advertisedContextWindow: 272_000,
        autoCompactTriggerTokens: 244_800,
        contextWindowStatus: 'known',
        contextWindowSource: 'provider_catalog',
        contextWindowIdentity: identity,
      }],
    })

    const capability = resolveMainDispatchContextWindowCapability({
      executionRoute: resolveExecutionRoute({
        backendType: 'native_agent',
        apiProvider: 'openai',
        model: 'same-model',
      })!,
      modelId: 'same-model',
      canonicalBaseUrl: endpoint,
      endpointScopedOverrides: { 'same-model': 828_000 },
    })

    expect(capability).toMatchObject({
      status: 'known',
      tokens: 828_000,
      autoCompactTriggerTokens: 784_421,
      source: 'user_override',
    })
    expect(capability).not.toHaveProperty('baseTokens')
  })

  it('lets an exact effective override correct registered provider metadata', () => {
    const endpoint = 'https://small.example/v1'
    const identity = directIdentity(endpoint)
    replaceMainContextCapabilitySnapshot({
      'api:openai': [{
        id: 'same-model',
        displayName: 'Same model',
        supportsThinking: false,
        provider: 'openai',
        contextWindow: 128_000,
        contextWindowStatus: 'known',
        contextWindowSource: 'provider_metadata',
        contextWindowIdentity: identity,
      }],
    })

    const capability = resolveMainDispatchContextWindowCapability({
      executionRoute: resolveExecutionRoute({
        backendType: 'native_agent',
        apiProvider: 'openai',
        model: 'same-model',
      })!,
      modelId: 'same-model',
      canonicalBaseUrl: endpoint,
      endpointScopedOverrides: { 'same-model': 64_000 },
    })

    expect(capability).toMatchObject({
      status: 'known',
      tokens: 64_000,
      source: 'user_override',
    })
    expect(capability).not.toHaveProperty('baseTokens')
  })

  it('does not reuse a stale registered override after the current override is removed', () => {
    const endpoint = 'https://small.example/v1'
    const identity = directIdentity(endpoint)
    replaceMainContextCapabilitySnapshot({
      'api:openai': [{
        id: 'same-model',
        displayName: 'Same model',
        supportsThinking: false,
        provider: 'openai',
        contextWindow: 128_000,
        contextWindowStatus: 'known',
        contextWindowSource: 'user_override',
        contextWindowIdentity: identity,
      }],
    })

    expect(resolveMainDispatchContextWindowCapability({
      executionRoute: resolveExecutionRoute({
        backendType: 'native_agent',
        apiProvider: 'openai',
        model: 'same-model',
      })!,
      modelId: 'same-model',
      canonicalBaseUrl: endpoint,
      endpointScopedOverrides: {},
    })).toMatchObject({ status: 'unknown', tokens: 0, source: 'unknown' })
  })

  it('uses an exact natural overflow observation to clamp a larger capability', () => {
    const endpoint = 'https://small.example/v1'
    const identity = directIdentity(endpoint)
    replaceMainContextCapabilitySnapshot({
      'api:openai': [{
        id: 'same-model',
        displayName: 'Same model',
        supportsThinking: false,
        provider: 'openai',
        contextWindow: 256_000,
        contextWindowStatus: 'known',
        contextWindowSource: 'provider_metadata',
        contextWindowIdentity: identity,
      }],
    })
    rememberContextWindowOverflowObservation(identity, {
      schemaVersion: 1,
      adapter: 'openai-compatible',
      evidenceKind: 'structured_field',
      limitKind: 'total',
      maximumTokens: 128_000,
      requestedTokens: 140_000,
    })

    expect(resolveMainDispatchContextWindowCapability({
      executionRoute: resolveExecutionRoute({
        backendType: 'native_agent',
        apiProvider: 'openai',
        model: 'same-model',
      })!,
      modelId: 'same-model',
      canonicalBaseUrl: endpoint,
    })).toMatchObject({
      status: 'known',
      tokens: 121_600,
      baseTokens: 128_000,
      autoCompactTriggerTokens: 115_200,
      source: 'provider_overflow_observation',
    })
  })

  it('never raises a lower manual override from an overflow observation', () => {
    const endpoint = 'https://small.example/v1'
    const identity = directIdentity(endpoint)
    rememberContextWindowOverflowObservation(identity, {
      schemaVersion: 1,
      adapter: 'anthropic-messages',
      evidenceKind: 'strict_message',
      limitKind: 'input',
      maximumTokens: 200_000,
      requestedTokens: 210_000,
    })

    expect(resolveMainDispatchContextWindowCapability({
      executionRoute: resolveExecutionRoute({
        backendType: 'native_agent',
        apiProvider: 'openai',
        model: 'same-model',
      })!,
      modelId: 'same-model',
      canonicalBaseUrl: endpoint,
      endpointScopedOverrides: { 'same-model': 64_000 },
    })).toMatchObject({
      status: 'known',
      tokens: 64_000,
      source: 'user_override',
    })
  })

  it('keeps a registry miss unknown instead of inventing a fallback', () => {
    expect(resolveMainDispatchContextWindowCapability({
      executionRoute: resolveExecutionRoute({
        backendType: 'codex',
        model: 'future-model',
      })!,
      modelId: 'future-model',
    })).toMatchObject({ status: 'unknown', tokens: 0, source: 'unknown' })
  })

  it('uses the bundled maintained catalog before Renderer model discovery completes', () => {
    const capability = resolveMainDispatchContextWindowCapability({
      executionRoute: resolveExecutionRoute({
        backendType: 'native_agent',
        apiProvider: 'deepseek',
        model: 'deepseek-v4-flash',
      })!,
      modelId: 'deepseek-v4-flash',
      canonicalBaseUrl: 'https://api.deepseek.com',
    })

    expect(capability).toMatchObject({
      status: 'known',
      tokens: 996_147,
      baseTokens: 1_048_576,
      autoCompactTriggerTokens: 943_718,
      source: 'maintained_catalog',
    })
    expect(capability.identity).toMatchObject({
      provider: 'deepseek',
      productRoute: 'deepseek',
      model: 'deepseek-v4-flash',
      modelVersion: lookupMaintainedModel(readBundledMaintainedModelCatalogSnapshot(), 'deepseek', 'deepseek-v4-flash')!.modelVersion ?? 'deepseek-v4-flash',
    })
  })

  it('uses an exact vendor namespace for auxiliary capacity data without changing the route or opaque IDs', () => {
    const resolve = (modelId: string, protocolAdapterId?: string) => resolveMainDispatchContextWindowCapability({
      executionRoute: resolveExecutionRoute({ backendType: 'native_agent', apiProvider: 'gateway', model: modelId })!,
      canonicalBaseUrl: 'https://relay.example/v1', modelId, protocolAdapterId,
    })
    expect(resolve('deepseek/deepseek-flash')).toMatchObject({
      status: 'known',
      baseTokens: 1_048_576,
      identity: { provider: 'gateway', model: 'deepseek/deepseek-flash', modelVersion: 'deepseek/deepseek-flash' },
    })
    expect(resolve('my-flash').status).toBe('unknown')
    expect(resolve('deepseek/deepseek-flash', 'plugin:gateway').status).toBe('unknown')
  })

  it('does not apply the bundled provider catalog to a custom gateway', () => {
    expect(resolveMainDispatchContextWindowCapability({
      executionRoute: resolveExecutionRoute({
        backendType: 'native_agent',
        apiProvider: 'deepseek',
        model: 'deepseek-v4-flash',
      })!,
      modelId: 'deepseek-v4-flash',
      canonicalBaseUrl: 'https://gateway.example/v1',
    })).toMatchObject({ status: 'unknown', tokens: 0, source: 'unknown' })
  })

  it('does not apply the bundled provider catalog to a different product route', () => {
    expect(resolveMainDispatchContextWindowCapability({
      executionRoute: resolveExecutionRoute({
        backendType: 'native_agent',
        apiProvider: 'deepseek',
        model: 'deepseek-v4-flash',
      })!,
      modelId: 'deepseek-v4-flash',
      canonicalBaseUrl: 'https://api.deepseek.com',
      actualProductRoute: 'hosted-agent',
    })).toMatchObject({ status: 'unknown', tokens: 0, source: 'unknown' })
  })

  it('reuses registered Google Vertex Model Garden capabilities across multi-project official Vertex credentials while rejecting relays', () => {
    const catalogEndpoint = 'https://aiplatform.googleapis.com/v1/projects/studied-source-486701-n4/locations/global/endpoints/openapi'
    const failoverEndpoint = 'https://europe-west4-aiplatform.googleapis.com/v1/projects/project-failover-2/locations/europe-west4/endpoints/openapi'
    const vertexIdentity = buildContextWindowCapabilityIdentity({
      provider: 'google-vertex',
      backendType: 'native_agent',
      productRoute: 'google-vertex',
      endpoint: catalogEndpoint,
      model: 'google/gemini-5-experimental',
      modelVersion: '001',
    })!
    replaceMainContextCapabilitySnapshot({
      'api:google-vertex': [{
        id: 'google/gemini-5-experimental',
        displayName: 'Gemini 5 Experimental',
        supportsThinking: true,
        provider: 'google-vertex',
        contextWindow: 1_992_294,
        advertisedContextWindow: 2_097_152,
        contextWindowStatus: 'known',
        contextWindowSource: 'provider_metadata',
        contextWindowIdentity: vertexIdentity,
      }],
    })

    const resolved = resolveMainDispatchContextWindowCapability({
      executionRoute: resolveExecutionRoute({
        backendType: 'native_agent',
        apiProvider: 'google-vertex',
        model: 'google/gemini-5-experimental',
      })!,
      modelId: 'google/gemini-5-experimental',
      canonicalBaseUrl: failoverEndpoint,
    })
    expect(resolved).toMatchObject({
      status: 'known',
      tokens: 1_992_294,
      baseTokens: 2_097_152,
      source: 'provider_metadata',
      identity: {
        provider: 'google-vertex',
        endpointFingerprint: fingerprintProviderEndpoint(failoverEndpoint),
        model: 'google/gemini-5-experimental',
        modelVersion: '001',
      },
    })

    expect(resolveMainDispatchContextWindowCapability({
      executionRoute: resolveExecutionRoute({
        backendType: 'native_agent',
        apiProvider: 'google-vertex',
        model: 'google/gemini-5-experimental',
      })!,
      modelId: 'google/gemini-5-experimental',
      canonicalBaseUrl: 'https://relay.example/v1',
    })).toMatchObject({ status: 'unknown', tokens: 0, source: 'unknown' })
  })
})

describe('Provider structured tools capability', () => {
  function identity() {
    return createProviderStructuredToolsIdentity({
      provider: 'deepseek',
      model: 'deepseek-chat',
      endpoint: 'https://api.deepseek.com/v1',
    })
  }

  beforeEach(() => {
    configureProviderStructuredToolsCapabilityStore(null)
  })

  afterEach(() => {
    clearProviderStructuredToolsCapabilitiesForTest()
  })

  describe('结构化工具能力：只观测，不裁决', () => {
    it('bounds hundreds of dynamic provider route identities by observation age', () => {
      const identities = Array.from({ length: 600 }, (_, index) => (
        createProviderStructuredToolsIdentity({
          provider: `provider-${index}`,
          model: `model-${index}`,
          endpoint: `https://provider-${index}.example/v1`,
        })
      ))
      identities.forEach((candidate, index) => {
        recordProviderStructuredToolsEvidence(candidate, 'tools_rejected', index + 1)
      })

      expect(readProviderStructuredToolsCapability(identities[0]!).structuredToolsAvailability)
        .toBe('unknown')
      expect(readProviderStructuredToolsCapability(identities.at(-1)!).structuredToolsAvailability)
        .toBe('unavailable')
    })

    it('从不因为「本回合没有调用工具」而降级通道', () => {
      const id = identity()
      recordProviderStructuredToolsEvidence(id, 'tools_rejected')
      expect(readProviderStructuredToolsCapability(id).structuredToolsAvailability).toBe('unavailable')

      for (let turn = 0; turn < 5; turn += 1) {
        beginProviderStructuredToolsAttempt(id)
      }

      expect(readProviderStructuredToolsCapability(id).structuredToolsAvailability).toBe('unavailable')
    })

    it('降级过的通道下一次成功调用即恢复', () => {
      const id = identity()
      recordProviderStructuredToolsEvidence(id, 'tools_rejected')
      expect(readProviderStructuredToolsCapability(id).structuredToolsAvailability).toBe('unavailable')

      const attempt = beginProviderStructuredToolsAttempt(id)
      expect(attempt.priorAvailability).toBe('unavailable')

      const recovered = markProviderStructuredToolsSupported(attempt)
      expect(recovered.structuredToolsAvailability).toBe('available')
      expect(readProviderStructuredToolsCapability(id).structuredToolsAvailability).toBe('available')
    })

    it('请求进行中记录的硬失败不会被迟到的成功覆盖', () => {
      const id = identity()
      const attempt = beginProviderStructuredToolsAttempt(id, 1_000)
      recordProviderStructuredToolsEvidence(id, 'schema_incompatible', 2_000)

      markProviderStructuredToolsSupported(attempt, 3_000)

      expect(readProviderStructuredToolsCapability(id).structuredToolsAvailability).toBe('unavailable')
    })

    it('两次软失败才降级，一次只算存疑', () => {
      const id = identity()
      recordProviderStructuredToolsEvidence(id, 'malformed_tool_call', 1_000)
      expect(readProviderStructuredToolsCapability(id).structuredToolsAvailability).toBe('unknown')

      recordProviderStructuredToolsEvidence(id, 'malformed_tool_call', 2_000)
      expect(readProviderStructuredToolsCapability(id).structuredToolsAvailability).toBe('unavailable')
    })

    it('文本伪调用是响应内安全观测，不写入能力证据', () => {
      const id = identity()
      recordProviderStructuredToolsEvidence(id, 'structured_tool_calls_success')

      recordProviderStructuredToolsEvidence(id, 'textual_pseudo_tool_call')

      expect(readProviderStructuredToolsCapability(id).structuredToolsAvailability).toBe('available')
    })
  })

  describe('旧持久化记录的读回', () => {
    it('把遗留的 probing 租约读成待复核而不是不可用', () => {
      const id = identity()
      const stored: ProviderStructuredToolsCapabilityStoredEntry = {
        schemaVersion: 1,
        identity: id,
        availability: 'probing',
        observedAt: 1_000,
        probeToken: 7,
        reprobeAfter: 999_999,
      }
      const store: ProviderStructuredToolsCapabilityStore = {
        load: () => stored,
        commit: () => {},
        clear: () => {},
      } as unknown as ProviderStructuredToolsCapabilityStore
      configureProviderStructuredToolsCapabilityStore(store)
      resetProviderStructuredToolsCapabilityMemoryForTest()

      expect(readProviderStructuredToolsCapability(id).structuredToolsAvailability).toBe('unknown')
      expect(beginProviderStructuredToolsAttempt(id).priorAvailability).toBe('suspect')
    })

    it('evicts oldest persisted capability entries by LRU budget instead of throwing', () => {
      const persisted = new Map<string, { identity: ProviderStructuredToolsStoredIdentity; serialized: string; updatedAt: number }>()
      const adapter: ProviderStructuredToolsCapabilityStorageAdapter = {
        load: (target) => persisted.get(target.key)?.serialized ?? null,
        upsert: (target, serialized, updatedAt) => {
          persisted.set(target.key, { identity: target, serialized, updatedAt })
        },
        deleteIdentity: (target) => {
          persisted.delete(target.key)
        },
        clear: () => {
          persisted.clear()
        },
      }
      const store = new ProviderStructuredToolsCapabilityStore(adapter, {
        maxTotalChars: 900,
        maxEntries: 3,
      })
      for (let index = 0; index < 5; index += 1) {
        const candidate = createProviderStructuredToolsIdentity({
          provider: `provider-${index}`,
          model: `model-${index}`,
          endpoint: `https://provider-${index}.example/v1`,
        })
        store.commit({
          schemaVersion: 1,
          identity: candidate,
          availability: 'available',
          observedAt: (index + 1) * 1_000,
        })
      }
      expect(persisted.size).toBeLessThanOrEqual(3)
      const oldest = createProviderStructuredToolsIdentity({
        provider: 'provider-0',
        model: 'model-0',
        endpoint: 'https://provider-0.example/v1',
      })
      const newest = createProviderStructuredToolsIdentity({
        provider: 'provider-4',
        model: 'model-4',
        endpoint: 'https://provider-4.example/v1',
      })
      expect(store.load(oldest)).toBeNull()
      expect(store.load(newest)?.availability).toBe('available')
    })
  })
})
