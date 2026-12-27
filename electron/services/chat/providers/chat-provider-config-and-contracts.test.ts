// SPDX-License-Identifier: MPL-2.0
import { listenOnFetchLoopback } from '../../providers/testing/fetch-loopback-server'
import http from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer } from 'ws'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHarnessCore, type HarnessModelEvent } from '@hongbaoshu/harness-core'

import { googleVertexBaseUrl } from '@shared/providers/googleVertex'
import { fingerprintProviderEndpoint } from '@shared/providers/modelCapabilities'
import { UNREADABLE_PROVIDER_ROUTE_ENDPOINT } from '@shared/providers/providerDefaults'
import { createProviderErrorRecoveryPolicy } from '@shared/runtime/recoveryPolicy'
import { RUNTIME_TOOL_SURFACE_COMPILER_SCHEMA_VERSION } from '@shared/tools/runtimeToolSurfaceCompiler'
import type { AppConfig } from '../../config/config-store'
import type { ProviderOAuthCredentials } from '../../providers/auth/provider-oauth'

const harness = vi.hoisted(() => ({
  config: null as AppConfig | null,
  credentials: null as ProviderOAuthCredentials | null,
  loadConfig: vi.fn(),
  updateConfig: vi.fn(),
  createXaiOAuthFetch: vi.fn(() => vi.fn()),
  activeApiKey: null as { apiKey: string } | null,
  select: vi.fn(),
}))

const runtimeMocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  patchMainSessionMetadataFields: vi.fn(),
}))

vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock({ net: { fetch: runtimeMocks.fetch } }).electronMock)

vi.mock('../../persistence/database/app-database', () => ({
  patchMainSessionMetadataFields: (...args: unknown[]) => runtimeMocks.patchMainSessionMetadataFields(...args),
}))

vi.mock('../../config/config-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../config/config-store')>(),
  getActiveProviderApiKeyEntry: vi.fn((config) => config?.apiKeys?.find((entry: { enabled?: boolean }) => entry.enabled !== false) ?? (harness.activeApiKey ? { id: 'legacy', ...harness.activeApiKey } : null)),
  getProviderApiKeyEntries: vi.fn((config) => config?.apiKeys ?? (harness.activeApiKey ? [{ id: 'legacy', ...harness.activeApiKey }] : [])),
  loadConfig: harness.loadConfig,
  saveConfigOrThrow: harness.updateConfig,
}))

vi.mock('../../providers/auth/provider-credential-pool-service', () => ({
  selectProviderCredential: harness.select,
}))

vi.mock('../../providers/auth/provider-auth-store', () => ({
  loadProviderOAuthCredentials: vi.fn(() => harness.credentials),
  listProviderOAuthCredentials: vi.fn(() => harness.credentials ? [harness.credentials] : []),
}))

vi.mock('../../providers/auth/xai-oauth-fetch', () => ({
  createXaiOAuthFetch: harness.createXaiOAuthFetch,
  XAI_OAUTH_SDK_DUMMY_KEY: 'oauth-dummy-key',
}))

import { projectHbsHarnessReasoningOptions } from '../../harness/model-adapters/harness-reasoning'
import { AnthropicMessagesProvider } from '../../providers/anthropic/anthropic-messages'
import { createAnthropicHarnessModelRequest } from '../../providers/anthropic/harness-request'
import { createOpenAICompatibleHarnessModelRequest } from '../../providers/openai-compatible/harness-request'
import { createResponsesHarnessModelRequest } from '../../providers/openai-responses/harness-request'
import { createTestHarnessModelRequest } from '../../providers/test-support/harness-request-builder'
import { createOpenAICodexHarnessModel } from '../../providers/openai-codex/openai-codex-harness-model'
import { connectLoopbackResponsesSocket } from '../../providers/openai-responses/test-support/loopback-responses-socket'
import { prepareHarnessCoreChatDispatchContext } from '../dispatch/chat-dispatch-harness-core-context-preparation'
import type { DispatchChatParams } from '../dispatch/chat-dispatch-support'
import { resolveApiProviderConfig, resolveApprovalReviewerProvider } from '../../routing/api-provider-config'
import { bindMainChatSpeedTier } from './main-chat-speed-tier'
import { bindMainOwnedReasoningRuntime, projectMainReasoningRuntimeConfig } from '../../routing/main-reasoning-runtime-config'

function credentials(overrides: Partial<ProviderOAuthCredentials> = {}): ProviderOAuthCredentials {
  return {
    provider: 'xai',
    access: 'access-token',
    refresh: 'refresh-token',
    expires: 1_000,
    credentialId: 'credential-id',
    ...overrides,
  }
}

function config(authType: 'api_key' | 'oauth'): AppConfig {
  return {
    activeMode: 'api',
    providers: {
      xai: {
        authType,
        apiKey: 'preserved-api-key',
        oauthAccountId: 'display-account',
        oauthExpires: 1_000,
      },
    },
  } as AppConfig
}

describe('API provider OAuth status persistence', () => {
  it('keeps legacy compatible endpoints opt-in and resolves per-model sampling over the persona', () => {
    const provider = 'local-11434', app = config('api_key')
    const baseUrl = 'http://127.0.0.1:11434/v1'
    const persona = { temperature: 0.8, topP: 0.7 }
    app.providers[provider] = { baseUrl }
    const resolve = (id = 'local') => resolveApiProviderConfig(provider, id, app, undefined, persona)
    expect(resolve()).not.toHaveProperty('localRuntime')
    app.providers[provider].localRuntime = { engine: 'ollama', startup: 'on-demand', models: {
      'local:latest': { temperature: 0, numCtx: 8096, keepAlive: 0 },
    } }
    expect(resolve()).toMatchObject({ provider, baseUrl, temperature: 0, topP: 0.7, openaiProtocol: 'chat_completions',
      localRuntime: { engine: 'ollama', startup: 'on-demand' } })
    expect(resolve('other')).toMatchObject(persona)
  })

  it('carries the native resumption budget only into the Claude channel', () => {
    const channel = { apiKeys: [{ id: 'a', name: 'A', apiKey: 'key-a', enabled: true }], anthropicResumptionTokens: 24000 }
    harness.select.mockReturnValue({ credentialId: 'a', reason: 'fixed' })
    const app: AppConfig = { ...config('api_key'), providers: { anthropic: channel, openai: channel } }
    expect(resolveApiProviderConfig('anthropic', 'claude-sonnet-5-6', app)?.anthropicResumptionTokens).toBe(24000)
    expect(resolveApiProviderConfig('openai', 'gpt-5.6', app)).not.toHaveProperty('anthropicResumptionTokens')
  })

  it('only carries the selected cache lifetime into a chat request', () => {
    const entry = { id: 'a', name: 'A', apiKey: 'key-a', enabled: true }
    const channel = { apiKeys: [entry], kimiPromptCacheTtl: '5m' as const, kimiMessagesPromptCacheTtl: '1h' as const, openaiPromptCacheTtl: '12h_prefix' as const }
    const app: AppConfig = { ...config('api_key'), providers: {
      moonshotai: { ...channel, baseUrl: 'https://gateway.example/v1', apiKeys: [{ ...entry, baseUrl: 'https://api.moonshot.ai/v1' }] },
      openai: { ...channel },
    } }
    harness.select.mockReturnValue({ credentialId: 'a', reason: 'fixed' })
    const kimi = resolveApiProviderConfig('moonshotai', 'kimi-k3', app)
    expect(kimi?.baseUrl).toBe('https://api.moonshot.ai/v1')
    expect(kimi?.kimiPromptCacheTtl).toBe('5m')
    expect(kimi?.kimiMessagesPromptCacheTtl).toBe('1h')
    expect(kimi).not.toHaveProperty('openaiPromptCacheTtl')
    const openai = resolveApiProviderConfig('openai', 'gpt-5.6', app)
    expect(openai?.openaiPromptCacheTtl).toBe('12h_prefix')
    expect(openai).not.toHaveProperty('kimiPromptCacheTtl')
    expect(openai).not.toHaveProperty('kimiMessagesPromptCacheTtl')
  })

  it('keeps a paused fixed key unavailable for no-session reviewers and for actual sampling', () => {
    harness.config = { activeMode: 'api', providers: { custom: {
      baseUrl: 'https://review.example/v1', defaultModel: 'review-model', keyRotationMode: 'manual', activeApiKeyId: 'paused',
      apiKeys: [{ id: 'paused', name: 'Paused', apiKey: 'paused-key', enabled: false }, { id: 'other', name: 'Other', apiKey: 'other-key', enabled: true }],
    } } } as AppConfig
    harness.select.mockReturnValue({ reason: 'unavailable' })
    expect(resolveApiProviderConfig('custom', undefined, harness.config)).toBeNull()
    const executionRoute = { kind: 'direct_model', backendType: 'native_agent', providerId: 'custom', modelId: 'main-model', authOwner: 'host' } as const
    expect(() => resolveApprovalReviewerProvider({ selection: { providerId: 'custom', modelId: 'review-model' }, executionRoute, providerConfig: { provider: 'custom', apiKey: 'main-key' }, config: harness.config! })).toThrow('approval_reviewer_model_unavailable')
    expect(harness.select.mock.calls.every(call => call[2] === undefined)).toBe(true)
    const bootstrap = resolveApiProviderConfig('custom', undefined, harness.config, 'session')!
    expect(bootstrap.apiKey).toBe('paused-key')
    expect(bootstrap.credentialRouting!.select([])).toBeNull()
    expect(bootstrap.credentialRouting!.selectForLegacyContinuation!([])).toBeNull()
  })

  it('uses the selected API entry while preserving the admitted model, endpoint and vision on later sampling', () => {
    const endpoint = 'https://route.example/v1'
    harness.config = { activeMode: 'api', providers: { custom: { baseUrl: endpoint, defaultModel: 'vision-model', maxTokens: 2048,
      apiKeys: [{ id: 'a', name: 'A', apiKey: 'key-a', enabled: true }, { id: 'b', name: 'B', apiKey: 'key-b', enabled: true }],
      visionOverridesByEndpoint: { [fingerprintProviderEndpoint(endpoint)]: { 'vision-model': { capability: 'supported', mediaTypes: ['image/png'] } } },
    } } } as AppConfig
    harness.select.mockReturnValue({ credentialId: 'a', credentialFingerprint: 'captured-a', reason: 'round_robin' })
    const resolved = resolveApiProviderConfig('custom', undefined, harness.config, 'task-session', { temperature: 0.2, topP: 0.8, maxOutputTokens: 3072 })!
    expect(resolved).toMatchObject({ apiKey: 'key-a', baseUrl: endpoint, model: 'vision-model', maxTokens: 3072, temperature: 0.2, topP: 0.8, visionMediaTypesOverride: ['image/png'] })
    harness.config.providers.custom.baseUrl = 'https://changed.example/v1'
    harness.config.providers.custom.defaultModel = 'changed-model'
    harness.select.mockReturnValue({ credentialId: 'b', credentialFingerprint: 'captured-b', reason: 'low_quota' })
    const selected = resolved.credentialRouting!.select(['a'])!
    expect(selected.config).toMatchObject({ apiKey: 'key-b', baseUrl: endpoint, model: 'vision-model', maxTokens: 3072, temperature: 0.2, topP: 0.8, visionMediaTypesOverride: ['image/png'] })
    expect(harness.select).toHaveBeenLastCalledWith('custom', expect.objectContaining({ baseUrl: endpoint }), 'task-session', { exclude: ['a'] })
  })

  it.each(['replace', 'add'] as const)('keeps a %s key off the frozen relay and keeps the old turn off the new default', change => {
    const relay = 'https://original.example/v1'
    const original = { id: 'a', name: 'A', apiKey: 'fixture-a', enabled: true }
    const sibling = { id: 'b', name: 'B', apiKey: 'fixture-b', enabled: true }
    const app: AppConfig = { ...config('api_key'), providers: { openai: { baseUrl: relay, keyRotationMode: 'failover', apiKeys: [original, sibling] } } }
    harness.config = app
    harness.select.mockReturnValue({ credentialId: original.id, reason: 'fixed' })
    const routing = resolveApiProviderConfig('openai', 'model', app, 'session')!.credentialRouting!
    const changed = { ...original, id: change === 'replace' ? original.id : 'added', apiKey: 'fixture-new' }
    app.providers.openai = { ...app.providers.openai, apiKeys: [changed, sibling] }
    harness.select.mockReturnValue({ credentialId: changed.id, reason: 'round_robin' })
    expect(routing.select([])?.config).toMatchObject({ apiKey: changed.apiKey, baseUrl: relay })
    app.providers.openai.baseUrl = ''
    expect(routing.select([])).toBeNull()
    expect(resolveApiProviderConfig('openai', 'model', app)).toMatchObject({ apiKey: changed.apiKey, baseUrl: 'https://api.openai.com/v1' })
    harness.select.mockReturnValue({ credentialId: 'b', reason: 'low_quota' })
    expect(routing.select([])?.config).toMatchObject({ apiKey: sibling.apiKey, baseUrl: relay })
    expect(harness.select).toHaveBeenLastCalledWith('openai', expect.anything(), 'session', { exclude: [changed.id] })

    const explicit = 'https://key-owned.example/v1'
    app.providers.openai.apiKeys = [{ ...changed, baseUrl: explicit }, sibling]
    harness.select.mockReturnValue({ credentialId: changed.id, reason: 'round_robin' })
    expect(routing.select([])?.config).toMatchObject({ apiKey: changed.apiKey, baseUrl: explicit })
  })

  it('honors an unreadable live channel and keeps independently addressed credentials usable', () => {
    const relay = 'https://original.example/v1', dedicated = 'https://independent.example/v1'
    const app: AppConfig = { ...config('api_key'), providers: { custom: { baseUrl: relay, keyRotationMode: 'round_robin', apiKeys: [
      { id: 'a', name: 'A', apiKey: 'fixture-a', enabled: true }, { id: 'b', name: 'B', apiKey: 'fixture-b', baseUrl: dedicated, enabled: true },
    ] } } }
    harness.config = app
    harness.select.mockReturnValue({ credentialId: 'a', reason: 'fixed' })
    const routing = resolveApiProviderConfig('custom', 'model', app, 'session')!.credentialRouting!
    app.providers.custom.baseUrl = UNREADABLE_PROVIDER_ROUTE_ENDPOINT
    expect(routing.select([])).toBeNull()
    harness.select.mockReturnValue({ credentialId: 'b', reason: 'round_robin' })
    expect(routing.select([])?.config).toMatchObject({ apiKey: 'fixture-b', baseUrl: dedicated })
    expect(resolveApiProviderConfig('custom', 'model', app, 'next')?.baseUrl).toBe(dedicated)
    app.providers.custom.baseUrl = 'https://replacement.example/v1'
    delete app.providers.custom.apiKeys![1]!.baseUrl
    expect(routing.select([])).toBeNull()
  })

  it('keeps OAuth refresh on its admitted account and excludes new accounts across a changed channel', () => {
    const app = config('oauth'), relay = 'https://oauth-relay.example/v1'
    app.providers.xai.baseUrl = relay
    harness.config = app
    const routing = resolveApiProviderConfig('xai', 'model', app, 'session')!.credentialRouting!
    app.providers.xai.baseUrl = ''
    harness.credentials = credentials({ access: 'fresh-test-token' })
    expect(routing.select([])?.config).toMatchObject({ authToken: 'fresh-test-token', baseUrl: relay })
    harness.credentials = credentials({ credentialId: 'added', access: 'new-test-token' })
    harness.select.mockReturnValue({ credentialId: 'added', reason: 'round_robin' })
    expect(routing.select([])).toBeNull()
  })

  it.each([undefined, 'kit:messages'])('requires a destination for a named channel with adapter %s on admission and sampling', protocolAdapterId => {
    const key = { id: 'a', name: 'Key', apiKey: 'fixture-key', enabled: true, baseUrl: '' }
    const channel = { baseUrl: '  ', apiKeys: [key], activeApiKeyId: key.id, protocolAdapterId }
    const app = { ...config('api_key'), providers: { 'my-relay': channel } }
    harness.config = app
    harness.select.mockReturnValue({ credentialId: key.id, reason: 'fixed' })
    expect(() => resolveApiProviderConfig('my-relay', 'model', app)).toThrow('provider_endpoint_invalid')
    expect(() => resolveApiProviderConfig('my-relay', 'model', app, 'session')).toThrow('provider_endpoint_invalid')

    key.baseUrl = 'https://chosen.example/v1'
    const admitted = resolveApiProviderConfig('my-relay', 'model', app, 'session')!
    expect(admitted.credentialRouting!.select([])?.config.baseUrl).toBe(key.baseUrl)
    key.baseUrl = ''
    expect(() => admitted.credentialRouting!.select([])).toThrow('provider_endpoint_invalid')
  })

  it('keeps reviewer/catalog resolution stable and leaves sampling routing out of the reviewer snapshot', () => {
    const providerConfig = resolveApiProviderConfig('xai', undefined, harness.config!, 'session')!
    const executionRoute = { kind: 'direct_model', backendType: 'native_agent', authOwner: 'host', providerId: 'xai' } as const
    expect(resolveApprovalReviewerProvider({ selection: null, executionRoute, providerConfig, config: harness.config! }).providerConfig).not.toHaveProperty('credentialRouting')
    expect(resolveApiProviderConfig('xai', undefined, harness.config!)).not.toHaveProperty('credentialRouting')
    expect(harness.select.mock.calls.at(-1)?.[2]).toBeUndefined()
  })

  it('selects an independent reviewer provider and model without changing the main route or requiring a catalog entry', () => {
    const main = { provider: 'openai', model: 'main-model', apiKey: 'main-key' }
    const executionRoute = { kind: 'direct_model' as const, backendType: 'native_agent' as const, providerId: 'openai', modelId: 'main-model', authOwner: 'host' as const }
    harness.activeApiKey = { apiKey: 'reviewer-key' }
    const app = { ...config('api_key'), providers: { custom: { apiKey: 'reviewer-key', baseUrl: 'https://review.example/v1' } } } as AppConfig
    const selected = resolveApprovalReviewerProvider({ selection: { providerId: 'custom', modelId: 'new-model-not-in-catalog' }, config: app, executionRoute, providerConfig: main })
    expect(selected).toMatchObject({ executionRoute: { providerId: 'custom', modelId: 'new-model-not-in-catalog' }, providerConfig: { provider: 'custom', model: 'new-model-not-in-catalog', apiKey: 'reviewer-key' } })
    expect(main).toEqual({ provider: 'openai', model: 'main-model', apiKey: 'main-key' })
    expect(resolveApprovalReviewerProvider({ selection: null, config: app, executionRoute, providerConfig: main }).providerConfig).toBe(main)
    harness.activeApiKey = null
    expect(() => resolveApprovalReviewerProvider({ selection: { providerId: 'custom', modelId: 'unavailable' }, config: app, executionRoute, providerConfig: main })).toThrow('approval_reviewer_model_unavailable')
  })
  beforeEach(() => {
    vi.clearAllMocks()
    harness.credentials = credentials()
    harness.activeApiKey = null
    harness.config = config('oauth')
    harness.loadConfig.mockImplementation(() => harness.config)
    harness.select.mockImplementation((_provider, config) => ({ credentialId: config.authType === 'oauth' ? 'credential-id' : 'legacy', reason: 'fixed' }))
  })

  it('does not let a late refresh callback switch API-key mode back to OAuth', () => {
    const resolved = resolveApiProviderConfig('xai', undefined, harness.config!)
    expect(resolved?.onOauthCredentialsUpdated).toBeTypeOf('function')

    harness.config = config('api_key')
    resolved?.onOauthCredentialsUpdated?.(credentials({
      accountId: 'late-oauth-account',
      expires: 2_000,
    }))

    expect(harness.updateConfig).not.toHaveBeenCalled()
    expect(harness.config.providers.xai).toMatchObject({
      authType: 'api_key',
      apiKey: 'preserved-api-key',
      oauthExpires: 1_000,
    })
  })

  it('carries the selected endpoint request mode into API-key, OAuth and keyless sampling configs', () => {
    const endpoint = 'https://api.x.ai/v1'
    harness.config!.providers.xai.requestModesByEndpoint = { [fingerprintProviderEndpoint(endpoint)]: 'non_streaming' }
    expect(resolveApiProviderConfig('xai', undefined, harness.config!)?.requestMode).toBe('non_streaming')
    harness.config!.providers.xai.authType = 'api_key'; harness.activeApiKey = { apiKey: 'key' }
    expect(resolveApiProviderConfig('xai', undefined, harness.config!)?.requestMode).toBe('non_streaming')
    harness.config!.providers.xai.baseUrl = 'https://other.test/v1'
    expect(resolveApiProviderConfig('xai', undefined, harness.config!)?.requestMode).toBeUndefined()
    harness.activeApiKey = null
    harness.config!.providers.local = { baseUrl: 'http://localhost:1234/v1', requestModesByEndpoint: { [fingerprintProviderEndpoint('http://localhost:1234/v1')]: 'non_streaming' } }
    expect(resolveApiProviderConfig('local', undefined, harness.config!)?.requestMode).toBe('non_streaming')
  })

  it('uses the saved adapter for verify, keyless inference and the admitted credential-pool request', () => {
    const local = { baseUrl: 'http://localhost:11434/v1', protocolAdapterId: 'kit:gateway' }
    const app = { ...harness.config!, providers: { local } }
    harness.config = app
    expect(resolveApiProviderConfig('local', 'm', app)).toMatchObject({ keyless: true, protocolAdapterId: 'kit:gateway' })
    harness.activeApiKey = { apiKey: 'fixture' }
    expect(resolveApiProviderConfig('local', 'm', app)).toMatchObject({ apiKey: 'fixture', protocolAdapterId: 'kit:gateway' })
    const admitted = resolveApiProviderConfig('local', 'm', app, 'session')!
    local.protocolAdapterId = 'kit:next'
    expect(admitted.credentialRouting?.select([])?.config.protocolAdapterId).toBe('kit:gateway')
    expect(resolveApiProviderConfig('local', 'm', app)?.protocolAdapterId).toBe('kit:next')
    expect(() => resolveApiProviderConfig('local', 'm', { ...app, providers: { local: { ...local, protocolAdapterId: 'damaged' } } })).toThrow('protocolAdapterId')
  })

  it('preserves saved sampling temperature for keyed and keyless routes, including zero', () => {
    harness.activeApiKey = { apiKey: 'key' }
    harness.config!.providers.xai.authType = 'api_key'
    harness.config!.providers.xai.temperature = 0.35
    expect(resolveApiProviderConfig('xai', undefined, harness.config!)?.temperature).toBe(0.35)
    harness.activeApiKey = null
    harness.config!.providers.local = { baseUrl: 'http://localhost:1234/v1', temperature: 0 }
    expect(resolveApiProviderConfig('local', undefined, harness.config!)?.temperature).toBe(0)
  })

  it('updates display metadata while OAuth is still the selected auth type', () => {
    const resolved = resolveApiProviderConfig('xai', undefined, harness.config!)

    resolved?.onOauthCredentialsUpdated?.(credentials({
      accountId: 'refreshed-display-account',
      expires: 2_000,
    }))

    expect(harness.updateConfig).toHaveBeenCalledOnce()
    expect(harness.updateConfig.mock.calls[0][1]).toEqual({ id: 'xai', persistApiKeys: false })
    expect(harness.updateConfig.mock.calls[0][0].providers.xai).toMatchObject({
      authType: 'oauth',
      oauthAccountId: 'refreshed-display-account',
      oauthExpires: 2_000,
    })
  })

  it('does not turn an OAuth display write failure into a credential refresh failure', () => {
    const resolved = resolveApiProviderConfig('xai', undefined, harness.config!)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    harness.updateConfig.mockImplementationOnce(() => { throw new Error('display write unavailable') })
    try {
      expect(() => resolved?.onOauthCredentialsUpdated?.(credentials({ expires: 2_000 }))).not.toThrow()
      expect(warn).toHaveBeenCalledWith('[Provider] Could not update OAuth display metadata.')
    } finally { warn.mockRestore() }
  })

  it('projects a normalized provider-neutral vision override for custom endpoints', () => {
    harness.activeApiKey = { apiKey: 'custom-api-key' }
    const endpoint = 'https://models.example.test/v1'
    const customConfig = {
      activeMode: 'api',
      providers: {
        custom: {
          baseUrl: endpoint,
          defaultModel: 'vision-model',
          visionOverridesByEndpoint: {
            [fingerprintProviderEndpoint(endpoint)]: {
              'vision-model': {
                capability: 'supported',
                mediaTypes: ['image/webp', 'invalid/type', 'image/png', 'image/webp'],
              },
              'unknown-vision-model': {
                capability: 'unknown',
                mediaTypes: ['image/webp', 'invalid/type', 'image/png', 'image/webp'],
              },
              'unsupported-vision-model': {
                capability: 'unsupported',
                mediaTypes: ['image/png'],
              },
            },
          },
        },
      },
    } as unknown as AppConfig

    expect(resolveApiProviderConfig('custom', undefined, customConfig)).toMatchObject({
      provider: 'custom',
      apiKey: 'custom-api-key',
      baseUrl: endpoint,
      model: 'vision-model',
      visionCapabilityOverride: 'supported',
      visionMediaTypesOverride: ['image/png', 'image/webp'],
    })

    expect(resolveApiProviderConfig('custom', 'unknown-vision-model', customConfig))
      .toMatchObject({
        visionCapabilityOverride: 'unknown',
        visionMediaTypesOverride: ['image/png', 'image/webp'],
      })
    const unsupported = resolveApiProviderConfig(
      'custom',
      'unsupported-vision-model',
      customConfig,
    )
    expect(unsupported).toMatchObject({ visionCapabilityOverride: 'unsupported' })
    expect(unsupported).not.toHaveProperty('visionMediaTypesOverride')

    expect(resolveApiProviderConfig('custom', 'text-model', customConfig)).not.toHaveProperty(
      'visionCapabilityOverride',
    )
    const changedEndpointConfig = {
      ...customConfig,
      providers: {
        custom: {
          ...customConfig.providers.custom,
          baseUrl: 'https://other.example.test/v1',
        },
      },
    } as unknown as AppConfig
    expect(resolveApiProviderConfig('custom', 'vision-model', changedEndpointConfig)).not.toHaveProperty(
      'visionCapabilityOverride',
    )
  })

  it('resolves a local OpenAI-compatible service without a key and keeps refusing other keyless providers', () => {
    const app = {
      activeMode: 'api',
      providers: {
        'local-11434': { authType: 'api_key', baseUrl: 'http://localhost:11434/v1' },
        'remote-relay': { authType: 'api_key', baseUrl: 'https://relay.example/v1' },
        anthropic: { authType: 'api_key', baseUrl: 'http://localhost:8082' },
      },
    } as unknown as AppConfig

    const local = resolveApiProviderConfig('local-11434', 'llama3.2:latest', app)
    expect(local).toEqual({
      provider: 'local-11434',
      keyless: true,
      baseUrl: 'http://localhost:11434/v1',
      model: 'llama3.2:latest',
    })
    expect(local).not.toHaveProperty('apiKey')
    expect(resolveApiProviderConfig('remote-relay', 'relay-model', app)).toBeNull()
    expect(resolveApiProviderConfig('anthropic', 'claude-test', app)).toBeNull()

    harness.activeApiKey = { apiKey: 'local-server-token' }
    const keyed = resolveApiProviderConfig('local-11434', 'llama3.2:latest', app)
    expect(keyed).toMatchObject({ apiKey: 'local-server-token' })
    expect(keyed).not.toHaveProperty('keyless')
  })

  it('routes multi-project Vertex credentials to each credential endpoint and isolates damaged key endpoints', () => {
    const saProjectA = JSON.stringify({
      type: 'service_account',
      project_id: 'example-channel-one',
      client_email: 'test-client@example-channel-one.iam.gserviceaccount.com',
      private_key: 'fixture-a',
    })
    const saProjectB = JSON.stringify({
      type: 'service_account',
      project_id: 'example-channel-two',
      client_email: 'test-client@example-channel-two.iam.gserviceaccount.com',
      private_key: 'fixture-b',
    })
    const channelEndpoint = googleVertexBaseUrl('example-channel-one', 'europe-west4')
    const saProjectBEndpoint = googleVertexBaseUrl('example-channel-two', 'europe-west4')
    const cloudKeyEndpoint = googleVertexBaseUrl('cloud-key-project', 'us-central1')
    const importedSaEndpoint = googleVertexBaseUrl('imported-sa-project', 'europe-west4')
    harness.config = {
      activeMode: 'api',
      providers: {
        'google-vertex': {
          baseUrl: channelEndpoint,
          defaultModel: 'google/gemini-3.8-flash',
          keyRotationMode: 'failover',
          apiKeys: [
            { id: 'sa-a', name: 'SA A', apiKey: saProjectA, enabled: true },
            { id: 'sa-b', name: 'SA B', apiKey: saProjectB, enabled: true },
            { id: 'sa-imported', name: 'SA Imported', apiKey: saProjectB, baseUrl: importedSaEndpoint, enabled: true },
            { id: 'cloud-c', name: 'Cloud C', apiKey: 'AIzaSy-cloud-c', baseUrl: cloudKeyEndpoint, enabled: true },
            { id: 'damaged-d', name: 'Damaged D', apiKey: 'AIzaSy-damaged', baseUrl: UNREADABLE_PROVIDER_ROUTE_ENDPOINT, enabled: true },
          ],
          requestModesByEndpoint: {
            [fingerprintProviderEndpoint(channelEndpoint)]: 'non_streaming',
            [fingerprintProviderEndpoint(cloudKeyEndpoint)]: 'streaming',
          },
          visionOverridesByEndpoint: {
            [fingerprintProviderEndpoint(cloudKeyEndpoint)]: {
              'google/gemini-3.8-flash': { capability: 'supported', mediaTypes: ['image/webp'] },
            },
          },
        },
      },
    } as AppConfig

    harness.select.mockReturnValue({ credentialId: 'sa-b', credentialFingerprint: 'fp-b', reason: 'sticky' })
    const resolved = resolveApiProviderConfig('google-vertex', undefined, harness.config, 'vertex-session')!
    expect(resolved).toMatchObject({
      provider: 'google-vertex',
      apiKey: saProjectB,
      baseUrl: saProjectBEndpoint,
      model: 'google/gemini-3.8-flash',
      requestMode: 'non_streaming',
    })

    harness.select.mockReturnValue({ credentialId: 'sa-imported', credentialFingerprint: 'fp-imported', reason: 'failover' })
    expect(resolved.credentialRouting!.select(['sa-b'])?.config).toMatchObject({
      apiKey: saProjectB,
      baseUrl: importedSaEndpoint,
      requestMode: 'non_streaming',
    })

    harness.select.mockReturnValue({ credentialId: 'sa-a', credentialFingerprint: 'fp-a', reason: 'failover' })
    expect(resolved.credentialRouting!.select(['sa-b'])?.config).toMatchObject({
      apiKey: saProjectA,
      baseUrl: channelEndpoint,
      requestMode: 'non_streaming',
    })

    harness.select.mockReturnValue({ credentialId: 'cloud-c', credentialFingerprint: 'fp-c', reason: 'failover' })
    const failedOver = resolved.credentialRouting!.select(['sa-b'])!
    expect(failedOver.config).toMatchObject({
      apiKey: 'AIzaSy-cloud-c',
      baseUrl: cloudKeyEndpoint,
      visionCapabilityOverride: 'supported',
      visionMediaTypesOverride: ['image/webp'],
    })
    expect(failedOver.config.requestMode).toBeUndefined()

    // Switching channel request mode back to streaming applies to auto-derived SA routes even if historical map entries exist.
    harness.config.providers['google-vertex'] = {
      ...harness.config.providers['google-vertex'],
      requestModesByEndpoint: {
        [fingerprintProviderEndpoint(channelEndpoint)]: 'streaming',
        [fingerprintProviderEndpoint(saProjectBEndpoint)]: 'non_streaming',
        [fingerprintProviderEndpoint(cloudKeyEndpoint)]: 'non_streaming',
      },
    }
    harness.select.mockReturnValue({ credentialId: 'sa-b', credentialFingerprint: 'fp-b', reason: 'sticky' })
    const switchedToStreaming = resolveApiProviderConfig('google-vertex', undefined, harness.config, 'vertex-session')!
    expect(switchedToStreaming.requestMode).toBeUndefined()

    harness.select.mockReturnValue({ credentialId: 'cloud-c', credentialFingerprint: 'fp-c', reason: 'failover' })
    expect(switchedToStreaming.credentialRouting!.select(['sa-b'])?.config).toMatchObject({
      apiKey: 'AIzaSy-cloud-c',
      baseUrl: cloudKeyEndpoint,
      requestMode: 'non_streaming',
    })

    harness.select.mockReturnValue({ credentialId: 'damaged-d', credentialFingerprint: 'fp-d', reason: 'failover' })
    expect(resolved.credentialRouting!.select(['sa-b', 'cloud-c'])).toBeNull()
  })
})


describe('Main reasoning runtime config and speed tier binding', () => {
  const dispatchParams = (overrides: Partial<DispatchChatParams> = {}): DispatchChatParams => ({
    sessionId: 'session-1',
    requestId: 'req-1',
    content: 'Hello',
    ...overrides,
  })

  beforeEach(() => {
    runtimeMocks.patchMainSessionMetadataFields.mockReset()
  })

  it.each([
    ['openai', 'new-reasoning-model', 'openai-responses-reasoning', true],
    ['anthropic', 'claude-test', 'claude-effort', false],
    ['google', 'gemini-test', 'gemini-thinking-budget', true],
    ['custom-compatible', 'unlisted-model', 'openai-chat-reasoning', false],
  ])('retains selected reasoning for the %s direct API route without externalAgentConfig', (apiProvider, model, requestShape, summary) => {
    const result = projectMainReasoningRuntimeConfig({ backendType: 'native_agent', apiProvider, model, thinkingTier: 'high' })
    expect(result.reasoningConfig).toMatchObject({ enabled: true, tier: 'high', requestShape, summary: { requested: true, supported: summary } })
    expect(result).not.toHaveProperty('externalAgentConfig')
  })

  it('builds Main-owned Claude and Codex runtime payloads including explicit off intent', () => {
    expect(projectMainReasoningRuntimeConfig({ backendType: 'claude_code', model: 'claude-test', thinkingTier: 'high' })).toMatchObject({
      externalAgentConfig: { runtimeId: 'claude_code', model: 'claude-test', extendedThinking: true, effort: 'high' },
    })
    expect(projectMainReasoningRuntimeConfig({ backendType: 'claude_code', model: 'claude-test', thinkingTier: 'xhigh' })).toMatchObject({
      externalAgentConfig: { runtimeId: 'claude_code', model: 'claude-test', extendedThinking: true, effort: 'xhigh' },
    })
    expect(projectMainReasoningRuntimeConfig({ backendType: 'codex', model: 'codex-test', thinkingTier: 'mid' })).toMatchObject({
      externalAgentConfig: { runtimeId: 'codex', model: 'codex-test', reasoningLevel: 'medium' },
    })
    expect(projectMainReasoningRuntimeConfig({ backendType: 'codex', model: 'codex-test', thinkingTier: 'xhigh' })).toMatchObject({
      externalAgentConfig: { runtimeId: 'codex', model: 'codex-test', reasoningLevel: 'xhigh' },
    })
    expect(projectMainReasoningRuntimeConfig({ backendType: 'codex', model: 'codex-test', thinkingTier: 'off' })).toMatchObject({
      reasoningConfig: { tier: 'off', enabled: false, codexReasoningLevel: 'none' },
      externalAgentConfig: { runtimeId: 'codex', model: 'codex-test', reasoningLevel: 'none' },
    })
  })

  it.each([
    ['mid', 'medium'],
    ['xhigh', 'xhigh'],
    ['max', 'xhigh'],
  ] as const)('keeps Grok Build reasoning at %s when the runtime owns the default model', (tier, level) => {
    const projected = projectMainReasoningRuntimeConfig({ backendType: 'grok_build', thinkingTier: tier })
    expect(projected).toMatchObject({
      reasoningConfig: {
        tier,
        enabled: true,
        codexReasoningLevel: level,
        requestShape: 'openai-responses-reasoning',
        capability: { supportedTiers: ['low', 'mid', 'high', 'xhigh', 'max'] },
      },
      externalAgentConfig: { runtimeId: 'grok_build' },
    })
    expect(projected.externalAgentConfig).not.toHaveProperty('model')
  })

  it('honors Main-owned model budget caps and tier mappings', () => {
    expect(projectMainReasoningRuntimeConfig({ backendType: 'claude_code', model: 'claude-limited', thinkingTier: 'high' }, {
      modelReasoningCapability: { source: 'provider_metadata', supportedTiers: ['low', 'mid', 'high'], maxBudgetTokens: 6_000 },
    })).toMatchObject({
      reasoningConfig: { tier: 'high', budgetTokens: 6_000 },
      externalAgentConfig: { thinkingBudget: 6_000 },
    })

    expect(projectMainReasoningRuntimeConfig({ backendType: 'codex', model: 'codex-mapped', thinkingTier: 'high' }, {
      modelReasoningCapability: {
        source: 'provider_metadata',
        supportedTiers: ['high'],
        codexReasoningLevelByTier: { high: 'xhigh' },
        supportsReasoningSummary: true,
      },
    })).toMatchObject({
      reasoningConfig: { tier: 'high', codexReasoningLevel: 'xhigh', summary: { supported: true, streaming: true } },
      externalAgentConfig: { reasoningLevel: 'xhigh' },
    })
  })

  it.each([
    { provider: 'openai', model: 'gpt-6.2-sol', route: 'responses' },
    { provider: 'openai', model: 'gpt-6.2-sol', route: 'chat_completions', openaiProtocol: 'chat_completions' as const },
    { provider: 'openai-codex', model: 'gpt-6.2-sol', route: 'subscription' },
    { provider: 'anthropic', model: 'claude-opus-5-5', route: 'anthropic_api' },
    { provider: 'google', model: 'gemini-4-hydrogen', route: 'google_ai_studio' },
    { provider: 'google-vertex', model: 'google/gemini-4-hydrogen', route: 'google_vertex', baseUrl: googleVertexBaseUrl('hbs-project', 'global') },
  ])('binds voice, watch, scheduled, child and resumed delivery to the actual $route speed', config => {
    const { model, route } = config
    const previous = { lastChatSpeedSelection: { route, model, tier: 'fast' } }
    const voice = { model, userMessageId: 'voice-user-1' }
    expect(bindMainChatSpeedTier(dispatchParams({ ...voice, speedTier: 'fast' }), config, null)).toBe('fast')
    expect(runtimeMocks.patchMainSessionMetadataFields).toHaveBeenCalledWith('session-1', { set: previous })
    for (const source of [voice, { scheduledDelivery: true as const }, { inheritSessionSpeed: true }]) {
      expect(bindMainChatSpeedTier(dispatchParams({ model, ...source }), config, previous)).toBe('fast')
    }
    expect(bindMainChatSpeedTier(dispatchParams({ model, agentTaskWork: {} as NonNullable<DispatchChatParams['agentTaskWork']> }), config, null, previous)).toBe('fast')
    expect(bindMainChatSpeedTier(dispatchParams(voice), config, { lastChatSpeedSelection: { route: 'other', model, tier: 'fast' } })).toBeUndefined()
    expect(bindMainChatSpeedTier(dispatchParams({ model }), config, { ...previous, secretaryBackground: false })).toBe('fast')
    expect(bindMainChatSpeedTier(dispatchParams({ model, speedTier: 'fast' }), config, { ...previous, secretaryBackground: true })).toBe('standard')
    expect(bindMainChatSpeedTier(dispatchParams({ ...voice, speedTier: 'standard' }), config, previous)).toBe('standard')
  })

  it('persists and restores Google AI Studio speed tiers across host-initiated continuations', () => {
    const config = { provider: 'google', model: 'gemini-4-hydrogen' }
    expect(bindMainChatSpeedTier(dispatchParams({ model: 'gemini-4-hydrogen', speedTier: 'flex' }), config, null)).toBe('flex')
    expect(runtimeMocks.patchMainSessionMetadataFields).toHaveBeenCalledWith('session-1', {
      set: { lastChatSpeedSelection: { route: 'google_ai_studio', model: 'gemini-4-hydrogen', tier: 'flex' } },
    })

    const savedMetadata = { lastChatSpeedSelection: { route: 'google_ai_studio', model: 'gemini-4-hydrogen', tier: 'flex' } }
    expect(bindMainChatSpeedTier(dispatchParams({ model: 'gemini-4-hydrogen', goalContinuation: { goalId: 'goal-1', allowInterrupted: false } }), config, savedMetadata)).toBe('flex')
    expect(bindMainChatSpeedTier(dispatchParams({ model: 'gemini-4-hydrogen', orchestratorContinuation: { fromTurnId: 'plan-turn-1', phase: 'executing', handoffDepth: 1 } }), config, savedMetadata)).toBe('flex')
    expect(bindMainChatSpeedTier(dispatchParams({ model: 'gemini-4-hydrogen' }), config, savedMetadata)).toBeUndefined()
  })

  it('persists Vertex AI global speed tiers and ignores regional Vertex or custom Google relays', () => {
    const globalVertex = { provider: 'google-vertex', baseUrl: googleVertexBaseUrl('hbs-project', 'global'), model: 'google/gemini-4-hydrogen' }
    expect(bindMainChatSpeedTier(dispatchParams({ model: 'google/gemini-4-hydrogen', speedTier: 'fast' }), globalVertex, null)).toBe('fast')
    expect(runtimeMocks.patchMainSessionMetadataFields).toHaveBeenCalledWith('session-1', {
      set: { lastChatSpeedSelection: { route: 'google_vertex', model: 'google/gemini-4-hydrogen', tier: 'fast' } },
    })

    runtimeMocks.patchMainSessionMetadataFields.mockClear()
    expect(bindMainChatSpeedTier(dispatchParams({ model: 'google/gemini-4-hydrogen', speedTier: 'flex' }), globalVertex, null)).toBeUndefined()
    expect(runtimeMocks.patchMainSessionMetadataFields).not.toHaveBeenCalled()

    expect(bindMainChatSpeedTier(
      dispatchParams({ model: 'google/gemini-4-hydrogen', speedTier: 'fast' }),
      { provider: 'google-vertex', baseUrl: googleVertexBaseUrl('hbs-project', 'us'), model: 'google/gemini-4-hydrogen' },
      null,
    )).toBe('fast')

    runtimeMocks.patchMainSessionMetadataFields.mockClear()
    expect(bindMainChatSpeedTier(
      dispatchParams({ model: 'gemini-4-carbon', speedTier: 'flex' }),
      { provider: 'google-vertex', baseUrl: googleVertexBaseUrl('hbs-project', 'us-central1'), model: 'gemini-4-carbon' },
      null,
    )).toBeUndefined()
    expect(bindMainChatSpeedTier(
      dispatchParams({ model: 'gemini-4-carbon', speedTier: 'flex' }),
      { provider: 'google', baseUrl: 'https://relay.example.test/v1beta', model: 'gemini-4-carbon' },
      null,
    )).toBeUndefined()
    expect(runtimeMocks.patchMainSessionMetadataFields).not.toHaveBeenCalled()
  })
})

describe('Main Provider wire contracts (Anthropic reasoning and Codex WebSocket budget)', () => {
  const jwt = `e30.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'synthetic-account' } })).toString('base64url')}.synthetic`
  const textPart = (value: string) => ({ type: 'text' as const, text: value })

  function anthropicSuccess(model: string) {
    const message = {
      id: 'msg-synthetic',
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    }
    const events = [
      { type: 'message_start', message },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ]
    return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
      headers: { 'content-type': 'text/event-stream' },
    })
  }

  function codexResponseEvents(model: string) {
    const item = { id: 'message', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'OK', annotations: [] }] }
    const response = { id: 'response', model, status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }
    return [
      { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
      { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'OK' },
      { type: 'response.output_text.done', output_index: 0, content_index: 0, text: 'OK' },
      { type: 'response.content_part.done', output_index: 0, content_index: 0, part: item.content[0] },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response },
    ]
  }

  function deferred<T>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((settle) => { resolve = settle })
    return { promise, resolve }
  }

  async function heldUpgrade() {
    const httpServer = http.createServer()
    const socketServer = new WebSocketServer({ noServer: true })
    const upgraded = deferred<{ request: http.IncomingMessage; socket: Duplex; head: Buffer }>()
    const pending = new Set<Duplex>()
    const frames: string[] = []
    httpServer.on('upgrade', (request, socket, head) => {
      pending.add(socket)
      socket.once('end', () => socket.destroy())
      socket.once('close', () => pending.delete(socket))
      socket.resume()
      upgraded.resolve({ request, socket, head })
    })
    const { port } = await listenOnFetchLoopback(httpServer)
    const baseUrl = `http://127.0.0.1:${port}/backend-api/codex`
    return {
      baseUrl,
      upgraded: upgraded.promise,
      frames,
      async allow() {
        const { request, socket, head } = await upgraded.promise
        socketServer.handleUpgrade(request, socket, head, (client) => client.on('message', (raw) => {
          frames.push(raw.toString())
          for (const event of codexResponseEvents('gpt-5.5')) client.send(JSON.stringify(event))
        }))
      },
      async close() {
        for (const socket of socketServer.clients) socket.terminate()
        for (const socket of pending) socket.destroy()
        await new Promise<void>((resolve) => httpServer.close(() => resolve()))
        await new Promise<void>((resolve) => socketServer.close(() => resolve()))
      },
    }
  }

  async function sampleHeldUpgrade(baseUrl: string, signal: AbortSignal, streamIdleTimeoutMs?: number) {
    const sessionId = 'held-upgrade-fixture'
    const model = createOpenAICodexHarnessModel({
      getConfig: () => ({ provider: 'openai-codex', model: 'gpt-5.5', baseUrl, streamIdleTimeoutMs }),
      resolveCredentials: async () => ({
        provider: 'openai-codex',
        credentialId: 'synthetic',
        accountId: 'synthetic-account',
        access: jwt,
        refresh: 'synthetic',
        expires: Date.now() + 60_000,
      }),
      registerAbortController: () => () => {},
      connectResponsesSocket: connectLoopbackResponsesSocket,
    })
    const events: HarnessModelEvent[] = []
    try {
      for await (const event of model.stream({
        sessionId,
        turnId: 'turn',
        messages: [{ role: 'user', content: [textPart('Hello')] }],
        context: [],
        tools: [],
        cacheHint: { key: sessionId, stablePrefixMessageCount: 0 },
        signal,
      })) events.push(event)
      return events
    } finally {
      model.close()
    }
  }

  afterEach(() => {
    vi.useRealTimers()
    runtimeMocks.fetch.mockReset()
  })

  it.each([undefined, 'off', 'max'] as const)('preserves DeepSeek thinking intent across all three protocols (%s)', thinkingTier => {
    const model = 'deepseek-flash'
    const route = { kind: 'direct_model' as const, backendType: 'native_agent' as const, providerId: 'deepseek', modelId: model, authOwner: 'host' as const }
    const params = bindMainOwnedReasoningRuntime({ sessionId: 'ds', content: 'Hello', thinkingTier }, route)
    const request = createTestHarnessModelRequest({ modelId: model, reasoning: projectHbsHarnessReasoningOptions(params.reasoningConfig) })
    const config = { provider: 'deepseek', model, baseUrl: 'https://api.deepseek.com' }
    const chat = createOpenAICompatibleHarnessModelRequest(config, request)
    const responses = createResponsesHarnessModelRequest(config, request)
    const messages = createAnthropicHarnessModelRequest({ ...config, baseUrl: 'https://api.deepseek.com/anthropic' }, request)
    if (thinkingTier === undefined) {
      expect(chat).not.toHaveProperty('thinking')
      expect(chat).not.toHaveProperty('reasoning_effort')
      expect(responses).not.toHaveProperty('reasoning.effort')
      expect(messages).not.toHaveProperty('thinking')
      expect(messages).not.toHaveProperty('output_config.effort')
    } else {
      expect(chat).toMatchObject({ thinking: { type: thinkingTier === 'off' ? 'disabled' : 'enabled' } })
      expect(responses.reasoning?.effort).toBe(thinkingTier === 'off' ? 'none' : 'max')
      expect(messages.thinking?.type).toBe(thinkingTier === 'off' ? 'disabled' : 'adaptive')
    }
  })

  it.each(['claude-opus-5-6', 'claude-sonnet-5-6'])('distinguishes a missing preference from explicit off on %s', modelId => {
    const route = { kind: 'direct_model' as const, backendType: 'native_agent' as const, providerId: 'anthropic', modelId, authOwner: 'host' as const }
    const params = { content: 'Hi', sessionId: 'claude-default' }
    expect(bindMainOwnedReasoningRuntime(params, route).reasoningConfig).toBeUndefined()
    expect(bindMainOwnedReasoningRuntime({ ...params, thinkingTier: 'off' }, route).reasoningConfig).toMatchObject({ tier: 'off' })
    expect(bindMainOwnedReasoningRuntime(params, route, modelId, 'https://example.com').reasoningConfig).toBeUndefined()
  })

  it.each([
    { model: 'claude-opus-5-5', off: 'unsupported' },
    { model: 'claude-mythos-preview', off: 'unsupported' },
    { model: 'claude-sonnet-5-5', off: 'between_tools' },
    { model: 'claude-sonnet-4-6', off: 'disabled' },
    { model: 'claude-future', off: 'disabled' },
    { model: 'claude-opus-5-5', off: 'disabled', baseUrl: 'https://gateway.example/v1' },
  ])('preserves off and explicit low for $model ($off, $baseUrl)', async ({ model, off, baseUrl }) => {
    const frames: Array<{ url: string; body: Record<string, unknown> }> = []
    runtimeMocks.fetch.mockImplementation(async (resource: RequestInfo | URL, init?: RequestInit) => {
      frames.push({ url: String(resource), body: JSON.parse(String(init?.body)) })
      return anthropicSuccess(model)
    })
    const provider = new AnthropicMessagesProvider({ provider: 'anthropic', model, apiKey: 'synthetic-only', maxTokens: 4096, ...(baseUrl ? { baseUrl } : {}) })
    const core = createHarnessCore({ model: provider.harnessModel, compactor: null })
    const sessionId = `reasoning-${model}`
    try {
      for (const thinkingTier of [undefined, 'off', 'low'] as const) {
        const route = { kind: 'direct_model' as const, backendType: 'native_agent' as const, providerId: 'anthropic', modelId: model, authOwner: 'host' as const }
        const params = bindMainOwnedReasoningRuntime({ content: 'Hi', sessionId, ...(thinkingTier ? { thinkingTier } : {}) }, route)
        const events = []
        const before = frames.length
        for await (const event of core.runTurn({
          sessionId,
          message: [{ type: 'text', text: 'Hi' }],
          modelId: model,
          reasoning: projectHbsHarnessReasoningOptions(params.reasoningConfig),
        })) events.push(event)
        if (thinkingTier === undefined) {
          expect(params.reasoningConfig).toBeUndefined()
          expect(events.at(-1)?.type).toBe('turn_completed')
          expect(frames).toHaveLength(before + 1)
          expect(frames.at(-1)!.body).not.toHaveProperty('thinking')
          expect(frames.at(-1)!.body).not.toHaveProperty('output_config.effort')
          continue
        }
        expect(params.reasoningConfig).toMatchObject({ tier: thinkingTier, enabled: thinkingTier === 'low' })
        if (thinkingTier === 'off' && off === 'unsupported') {
          expect(frames).toHaveLength(before)
          expect(events.at(-1)).toMatchObject({
            type: 'turn_failed',
            code: 'anthropic_reasoning_configuration_invalid',
            retryable: false,
            message: expect.stringContaining('No request was sent'),
          })
          const failure = events.at(-1)!
          if (failure.type !== 'turn_failed') throw new Error('Missing local configuration failure')
          expect(createProviderErrorRecoveryPolicy(failure)).toMatchObject({
            kind: 'model_configuration_invalid',
            details: { source: 'local_configuration', requestSent: false },
            retryable: false,
          })
        } else {
          expect(events.at(-1)?.type).toBe('turn_completed')
          expect(frames).toHaveLength(before + 1)
          const body = frames.at(-1)!.body
          const binding = !baseUrl && (model === 'claude-opus-5-5' || model === 'claude-sonnet-5-5')
            ? { block_binding: { prefix_mismatch_behavior: 'drop_block' } }
            : {}
          expect(body.thinking).toEqual(thinkingTier === 'low'
            ? { type: 'adaptive', display: 'summarized', ...binding }
            : { type: off })
          if (thinkingTier === 'low' || off === 'between_tools') expect(body.output_config).toMatchObject({ effort: 'low' })
          expect(frames.at(-1)!.url).toBe(`${(baseUrl || 'https://api.anthropic.com').replace(/\/v1\/?$/u, '')}/v1/messages`)
        }
      }
      expect((await core.getSession(sessionId))?.turns.at(-1)?.status).toBe('completed')
      expect(frames).toHaveLength(off === 'unsupported' ? 2 : 3)
    } finally {
      provider.destroy()
    }
  })

  it('projects explicit xhigh through Main reasoning runtime and the Anthropic SDK', async () => {
    const frames: Array<{ url: string; body: Record<string, unknown> }> = []
    runtimeMocks.fetch.mockImplementation(async (resource: RequestInfo | URL, init?: RequestInit) => {
      frames.push({ url: String(resource), body: JSON.parse(String(init?.body)) })
      return anthropicSuccess('claude-opus-5-5')
    })
    const provider = new AnthropicMessagesProvider({ provider: 'anthropic', model: 'claude-opus-5-5', apiKey: 'synthetic-only', maxTokens: 4096 })
    const core = createHarnessCore({ model: provider.harnessModel, compactor: null })
    try {
      const route = { kind: 'direct_model' as const, backendType: 'native_agent' as const, providerId: 'anthropic', modelId: 'claude-opus-5-5', authOwner: 'host' as const }
      const params = bindMainOwnedReasoningRuntime({ content: 'Hi', sessionId: 'reasoning-xhigh', thinkingTier: 'xhigh' }, route)
      expect(params.reasoningConfig).toMatchObject({ tier: 'xhigh', enabled: true, claudeEffort: 'xhigh' })
      const events = []
      for await (const event of core.runTurn({
        sessionId: 'reasoning-xhigh',
        message: [{ type: 'text', text: 'Hi' }],
        modelId: 'claude-opus-5-5',
        reasoning: projectHbsHarnessReasoningOptions(params.reasoningConfig),
      })) events.push(event)
      expect(events.at(-1)?.type).toBe('turn_completed')
      expect(frames).toHaveLength(1)
      expect(frames[0]!.body).toMatchObject({
        thinking: { type: 'adaptive', display: 'summarized' },
        output_config: { effort: 'xhigh' },
      })
    } finally {
      provider.destroy()
    }
  })

  it('accepts a delayed subscription Responses WebSocket upgrade past 15 seconds and submits exactly one sample', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const upstream = await heldUpgrade()
    const controller = new AbortController()
    const sampling = sampleHeldUpgrade(upstream.baseUrl, controller.signal)
    const settled = vi.fn()
    void sampling.then(settled, settled)
    try {
      const { socket } = await upstream.upgraded
      await vi.advanceTimersByTimeAsync(15_001)
      expect(settled).not.toHaveBeenCalled()
      expect(socket.destroyed).toBe(false)
      expect(upstream.frames).toHaveLength(0)
      await upstream.allow()
      const events = await sampling
      expect(events).toContainEqual({ type: 'text_delta', delta: 'OK' })
      expect(events.at(-1)).toMatchObject({ type: 'done' })
      expect(upstream.frames).toHaveLength(1)
    } finally {
      controller.abort()
      vi.useRealTimers()
      await upstream.close()
      await sampling.catch(() => undefined)
    }
  })

  it.each(['explicit timeout', 'caller cancellation'] as const)('retains %s while the WebSocket upgrade is pending', async (mode) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const upstream = await heldUpgrade()
    const controller = new AbortController()
    const deadline = mode === 'explicit timeout' ? 75 : undefined
    const sampling = sampleHeldUpgrade(upstream.baseUrl, controller.signal, deadline)
    const observed = sampling.then((events) => events, (error) => error as unknown)
    try {
      const { socket } = await upstream.upgraded
      const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()))
      if (deadline === undefined) {
        controller.abort()
        expect(await observed).toMatchObject({ name: 'HarnessAbortError' })
      } else {
        await vi.advanceTimersByTimeAsync(deadline)
        expect(await observed).toContainEqual(expect.objectContaining({ type: 'error', code: 'openai_codex_stream_idle_timeout' }))
      }
      await closed
      expect(upstream.frames).toHaveLength(0)
    } finally {
      controller.abort()
      vi.useRealTimers()
      await upstream.close()
      await observed
    }
  })

  it.each([
    { modelId: 'gpt-5.5', asyncTool: false },
    { modelId: 'unknown-subscription-model', asyncTool: false },
    { modelId: 'gpt-6-unknown', asyncTool: false },
    { modelId: 'gpt-6-unknown', asyncTool: true },
  ])('retains the caller output ceiling through WebSocket transport for $modelId with async=$asyncTool', async ({ modelId, asyncTool }) => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise<void>((resolve) => server.once('listening', resolve))
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/backend-api/codex`
    const frames: Record<string, unknown>[] = []
    server.on('connection', (socket) => socket.on('message', (raw) => {
      frames.push(JSON.parse(raw.toString()) as Record<string, unknown>)
      for (const event of codexResponseEvents(modelId)) socket.send(JSON.stringify(event))
    }))
    try {
      for (const selected of [undefined, 512, 129_024]) {
        const config = { provider: 'openai-codex', model: modelId, baseUrl, maxTokens: selected, streamIdleTimeoutMs: 1_000 }
        const prepared = prepareHarnessCoreChatDispatchContext({
          params: { sessionId: 'budget', content: 'Hello', backendType: 'native_agent', apiProvider: config.provider, model: modelId },
          messages: [{ role: 'user', content: 'Hello' }],
          systemPrompt: '',
          providerAllowedTools: [],
          capabilityEntries: [],
          compiledRuntimeToolSurface: {
            schemaVersion: RUNTIME_TOOL_SURFACE_COMPILER_SCHEMA_VERSION,
            source: 'fixture',
            generatedAt: '2026-10-21T00:00:00Z',
            toolsSourceEnabled: false,
            allowedTools: [],
            capabilityEntries: [],
            visibleToolNames: [],
            executableToolNames: [],
          },
          mainContextWindowCapability: { status: 'unknown', tokens: 0, source: 'unknown' },
          configuredMaxOutputTokens: selected,
          apiProviderConfig: config,
          emitTelemetry() {},
        })
        expect(prepared.dispatchContextBudget.maxOutputTokens).toBe(selected)
        const sessionId = `${modelId}-${asyncTool}-${selected}`
        const model = createOpenAICodexHarnessModel({
          getConfig: () => config,
          resolveCredentials: async () => ({
            provider: 'openai-codex',
            credentialId: 'synthetic',
            accountId: 'synthetic-account',
            access: jwt,
            refresh: 'synthetic',
            expires: Date.now() + 60_000,
          }),
          registerAbortController: () => () => {},
          connectResponsesSocket: connectLoopbackResponsesSocket,
        })
        const events: HarnessModelEvent[] = []
        try {
          for await (const event of model.stream({
            sessionId,
            turnId: 'turn',
            modelId,
            messages: [{ role: 'user', content: [textPart('Hello')] }],
            context: [],
            tools: asyncTool ? [{ name: 'observe', async: true, inputSchema: { type: 'object', properties: {}, additionalProperties: false } }] : [],
            maxOutputTokens: prepared.dispatchContextBudget.maxOutputTokens,
            cacheHint: { key: 'budget', stablePrefixMessageCount: 0 },
            signal: new AbortController().signal,
          })) events.push(event)
          expect(events.at(-1)?.type).toBe('done')
          expect(frames.at(-1)?.max_output_tokens).toBe(selected)
          expect(frames.at(-1)?.model).toBe(modelId)
          expect(frames.at(-1)).not.toHaveProperty('outputCapacitySource')
        } finally {
          model.close()
        }
      }
      expect(frames).toHaveLength(3)
    } finally {
      for (const socket of server.clients) socket.terminate()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
