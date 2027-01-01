// SPDX-License-Identifier: MPL-2.0
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHarnessCore, type HarnessModelRequest, type JsonObject } from '@hongbaoshu/harness-core'
import { googleVertexBaseUrl } from '@shared/providers/googleVertex'

const host = vi.hoisted(() => ({ root: '' }))
const browserMock = vi.hoisted(() => ({ download: vi.fn(), read: vi.fn() }))

vi.mock('electron', async () => (
  await import('../../test-support/electron-mock')
).createElectronMock({
  app: {
    getPath: () => path.join(host.root, 'user-data'),
    getAppPath: () => path.join(host.root, 'app'),
  },
  net: { fetch: globalThis.fetch },
}).electronMock)
vi.mock('../tools/permissions/session-security-instance', async () => (
  (await import('../tools/permissions/test-support/session-security-instance-stub')).sessionSecurityInstanceModuleStub
))
vi.mock('../browser/browser-credential-source', () => ({
  BrowserCredentialSource: class {
    download = browserMock.download
    read = browserMock.read
  },
}))

import type { SettingsExecutionContext } from './app-settings-service'
import { ConfigStorePersistenceError, getProviderApiKeyEntries, loadConfig, loadModalitySettings, saveConfigOrThrow } from './config-store'
import { supplementCatalog } from '../providers/catalog/catalog-recommendation-upgrade'
import { readCredentialSource, type CredentialSourceReadContext } from './credential-source-reader'
import * as providerStore from './provider-configuration-store'
import { applyProviderConfiguration } from './provider-configuration-store'
import { installProviderManagementService, ProviderManagementService } from './provider-management'
import { installServiceConfigurationService, ServiceConfigurationService } from './service-configuration'
import { createHbsHarnessSettingsToolResolver } from '../harness/tool-bindings/settings-tools'
import {
  listProviderOAuthCredentials,
  providerAuthStoreTestHooks,
  saveProviderOAuthCredentials,
} from '../providers/auth/provider-auth-store'
import type { ProviderOAuthCredentials } from '../providers/auth/provider-oauth'
import { googleServiceAccountFixture } from '../providers/auth/test-support/google-service-account'
import { installProviderModelCatalogService, ProviderModelCatalogService } from '../providers/catalog/provider-model-catalog'
import { issueMainWorkspaceToolExecutionContext } from '../sandbox/execution-context/tool-execution-context'
import { resolveMainHbsWorkspaceBinding } from '../tools/permissions/main-workspace-binding'
import { createHbsTurnPermissionState } from '../tools/permissions/test-support/create-turn-permission-state'

describe('provider management through shared Host owners', () => {
  const parent = path.resolve('.tmp/test-artifacts/provider-management')
  let root: string
  let service: ProviderManagementService
  let releaseInput: () => void
  let releaseCatalog: () => void
  const approve = vi.fn()
  const changed = vi.fn()
  const credential = vi.fn()
  const select = vi.fn()
  const login = vi.fn()
  const discover = vi.fn()
  const context = (): SettingsExecutionContext => ({ sessionId: 's', invocationId: 'i', assertCurrent: () => {}, approve })

  beforeEach(() => {
    mkdirSync(parent, { recursive: true })
    root = mkdtempSync(path.join(parent, 'run-'))
    host.root = root
    mkdirSync(path.join(root, 'app'))
    mkdirSync(path.join(root, 'user-data/.config'), { recursive: true })
    vi.stubEnv('HBS_LOCAL_SPACE_ROOT', path.join(root, 'space'))
    providerAuthStoreTestHooks.setAuthStorePath(path.join(root, 'user-data/.config/auth.json'))
    providerAuthStoreTestHooks.setWindowsAclHardener(vi.fn())
    approve.mockReset().mockResolvedValue({ approved: true })
    changed.mockReset()
    credential.mockReset().mockResolvedValue('private-provider-key')
    select.mockReset()
    login.mockReset()
    discover.mockReset().mockResolvedValue([])
    service = new ProviderManagementService({ changed, selectModel: select, readSelection: () => 'old', login })
    releaseInput = installServiceConfigurationService(new ServiceConfigurationService({
      changed, credential, openAuthorization: async () => {}, inventory: vi.fn(), writeAsset: vi.fn(), deleteAsset: vi.fn(),
    }))
    releaseCatalog = installProviderModelCatalogService(new ProviderModelCatalogService({
      fetchModels: discover, storage: { read: () => null, write: () => {} },
    }))
  })

  afterEach(async () => {
    service.dispose()
    releaseInput()
    releaseCatalog()
    providerAuthStoreTestHooks.setAuthStorePath()
    providerAuthStoreTestHooks.setWindowsAclHardener()
    vi.unstubAllEnvs()
    if (path.dirname(root) !== parent) throw new Error('Unexpected test artifact directory')
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  it('preserves the metered xAI configuration through Grok login, editing and logout', () => {
    const key = { action: 'replace' as const, id: 'paid', enabled: true, name: 'API', apiKey: 'test-key' }
    applyProviderConfiguration({ provider: 'xai', displayName: 'Paid', authType: 'api_key', baseUrl: 'https://relay.example/v1', apiKeyMutations: [key] })
    const original = loadConfig().providers.xai
    const login: ProviderOAuthCredentials = { provider: 'xai', credentialId: 'grok-account', access: 'access', refresh: 'refresh', expires: Date.now() + 60000 }
    saveProviderOAuthCredentials(login)
    providerStore.applyProviderOAuthLogin('xai', login)
    expect(loadConfig().providers.xai).toEqual(original)
    const projected = providerStore.projectConfigForRenderer(loadConfig()).providers
    expect(projected.xai.oauthAccounts).toBeUndefined()
    expect(projected.grok_subscription).toMatchObject({ authType: 'oauth', baseUrl: 'https://api.x.ai/v1',
      apiKeys: [], oauthAccounts: [{ id: 'grok-account' }] })
    applyProviderConfiguration({ provider: 'grok_subscription', activeOAuthCredentialId: 'grok-account', displayName: 'Subscription' })
    providerStore.removeProviderOAuthAccount('xai', 'grok-account')
    expect(loadConfig().providers.xai).toEqual(original)
    expect(getProviderApiKeyEntries(loadConfig().providers.xai)[0].apiKey).toBe('test-key')
    expect(listProviderOAuthCredentials('xai')).toEqual([])
  })

  it('does not accept a metered endpoint on either a subscription or its individual key', () => {
    const provider = 'volcengine_coding_plan'
    const baseUrl = 'https://ark.cn-beijing.volces.com/api/v3'
    const key = { action: 'replace' as const, id: 'ark', enabled: true, name: 'Plan', apiKey: 'plan-fixture' }
    expect(() => applyProviderConfiguration({ provider, baseUrl, apiKeyMutations: [key] })).toThrow('provider_endpoint_invalid')
    expect(() => applyProviderConfiguration({ provider, apiKeyMutations: [{ ...key, baseUrl }] })).toThrow('provider_endpoint_invalid')
    expect(loadConfig().providers[provider]).toBeUndefined()
  })

  it('keeps an existing Grok account when an xAI API key is added afterwards', () => {
    const login: ProviderOAuthCredentials = { provider: 'xai', credentialId: 'earlier', access: 'access', refresh: 'refresh', expires: Date.now() + 60000 }
    saveProviderOAuthCredentials(login)
    providerStore.applyProviderOAuthLogin('xai', login)
    const key = { action: 'replace' as const, id: 'new-key', enabled: true, name: 'API', apiKey: 'paid-secret-fixture' }
    applyProviderConfiguration({ provider: 'xai_api', displayName: 'Paid', authType: 'api_key', apiKeyMutations: [key] })
    const config = loadConfig()
    const renderer = providerStore.projectConfigForRenderer(config).providers
    expect(renderer.xai).toMatchObject({ authType: 'oauth', oauthConfigured: true, apiKeys: [] })
    expect(renderer.xai_api).toMatchObject({ authType: 'api_key', apiKeys: [{ id: key.id }] })
    expect(getProviderApiKeyEntries(config.providers.xai_api)[0].apiKey).toBe(key.apiKey)
    expect(renderer.xai_api.oauthAccounts).toBeUndefined()
  })

  it('stores Doubao Voice credentials independently and rejects channel or credential URL changes', () => {
    const provider = 'doubao_voice'
    const mode = loadConfig().activeMode
    const key = { action: 'replace' as const, id: 'voice', enabled: true, name: 'voice', apiKey: 'speech-only-secret-fixture' }
    const saved = applyProviderConfiguration({ provider, apiKeyMutations: [key] })
    expect(JSON.stringify(saved)).not.toContain(key.apiKey)
    const config = loadConfig()
    expect(config.activeMode).toBe(mode)
    expect(getProviderApiKeyEntries(config.providers[provider])[0]?.apiKey).toBe(key.apiKey)
    expect(getProviderApiKeyEntries(config.providers.volcengine)).toHaveLength(0)
    const baseUrl = 'https://relay.example/v1'
    expect(() => applyProviderConfiguration({ provider, baseUrl })).toThrow('provider_endpoint_invalid')
    expect(() => applyProviderConfiguration({ provider, apiKeyMutations: [{ ...key, baseUrl }] })).toThrow('provider_endpoint_invalid')
    expect(getProviderApiKeyEntries(loadConfig().providers[provider])[0]?.baseUrl).toBeFalsy()
  })

  it('binds stock roles and voice defaults to the first approved directory without overriding later choices', async () => {
    const { discoverModalityCatalog } = await import('../providers/catalog/modality-model-discovery')
    const { originalPluginTarget, auxiliaryModels } = await import('../providers/auxiliary-models')
    applyProviderConfiguration({ provider: 'deepseek', apiKeyMutations: [
      { action: 'replace', id: 'test', apiKey: 'fixture', name: 'test', enabled: true },
    ] })
    const request = { provider: 'deepseek', modelAllowlistMode: 'explicit', initializeChatDefaults: true,
      model: 'deepseek-flash', modelAllowlist: ['deepseek-flash', 'deepseek-asr', 'deepseek-tts'] } as const
    const save = (model: string, modelAllowlist = [...request.modelAllowlist] as string[]) =>
      applyProviderConfiguration({ ...request, model, modelAllowlist })
    expect(() => save('deepseek-tts')).toThrow('provider_chat_default_unavailable')
    expect(() => save('not-allowed')).toThrow('provider_chat_default_unavailable')
    expect(loadConfig().providers.deepseek.defaultModel).toBeUndefined()
    save('deepseek-flash')
    const config = loadConfig()
    expect(originalPluginTarget(config)).toEqual({ provider: 'deepseek', modelId: 'deepseek-flash' })
    expect(auxiliaryModels(config).map(row => row.modelId)).toEqual(['deepseek-flash'])
    const voice = async () => (await discoverModalityCatalog({ configSnapshot: loadConfig() })).channels.find(row => row.channelId === 'deepseek')
    expect(await voice()).toMatchObject({ automaticDefaults: ['deepseek-asr', 'deepseek-tts'], supportsLiveVoice: false })
    expect(loadModalitySettings().voice?.automaticAvailability).toEqual({ stt: true, tts: true, live: false })
    save('deepseek-v4-pro', ['deepseek-v4-pro', 'deepseek-flash'])
    expect(originalPluginTarget(loadConfig())).toEqual({ provider: 'deepseek', modelId: 'deepseek-flash' })
    expect(await voice()).toMatchObject({ automaticDefaults: [] })
    expect(loadModalitySettings().voice?.automaticAvailability).toEqual({ stt: false, tts: false, live: false })
    expect(discover).not.toHaveBeenCalled()
  })

  it('persists the recommendation upgrade once while keeping keys and subsequent manual edits intact', () => {
    const provider = 'deepseek'
    applyProviderConfiguration({ provider, apiKeyMutations: [
      { action: 'replace', id: 'first', apiKey: 'fixture', name: 'first', enabled: true },
    ], modelPolicy: { selection: { preset: 'recommended' } } })
    const config = loadConfig()
    const prior = config.providers[provider]
    expect(prior.modelPolicy?.selection).toEqual({ preset: 'recommended' })
    const snapshot = { provider, direct: true, status: 'ready' as const, updatedAt: 42, checkedAt: 42,
      enabledModelIds: ['deepseek-flash'],
      models: ['deepseek-flash', 'deepseek-v4-pro'].map(id => ({ id, displayName: id, provider, supportsThinking: false })) }
    const legacy = { ...prior, modelAllowlistMode: 'explicit' as const, modelAllowlist: ['deepseek-flash'],
      modelPolicy: undefined, catalogRecommendationsApplied: undefined }
    config.providers[provider] = legacy
    saveConfigOrThrow(config, { id: provider, persistApiKeys: false })
    const saved = loadConfig().providers[provider]
    expect(saved.modelAllowlist).toEqual(['deepseek-flash'])
    expect(supplementCatalog(saved, snapshot)).toBeUndefined()
    config.providers[provider] = supplementCatalog({ ...legacy, modelAllowlistMode: 'implicit', modelAllowlist: [] }, snapshot)!
    saveConfigOrThrow(config, { id: provider, persistApiKeys: false })
    expect(loadConfig().providers[provider]).toMatchObject({ catalogRecommendationsApplied: true,
      modelPolicy: { selection: { preset: 'recommended' } } })
    applyProviderConfiguration({ provider, modelAllowlist: ['deepseek-flash'] })
    const reloaded = loadConfig().providers[provider]
    expect(getProviderApiKeyEntries(reloaded)[0].apiKey).toBe('fixture')
    expect(supplementCatalog(reloaded, snapshot)).toBeUndefined()
  })

  it('round trips a current subscription and independent manual exceptions through the configuration store', () => {
    const selection = { preset: 'current' as const, pinned: ['private'], excluded: ['deepseek-asr'] }
    applyProviderConfiguration({ provider: 'deepseek', apiKeyMutations: [
      { action: 'replace', id: 'first', apiKey: 'fixture', name: 'first', enabled: true },
    ], modelPolicy: { selection }, modelAllowlistMode: 'implicit', modelAllowlist: [], model: 'deepseek-flash', initializeChatDefaults: true })
    expect(loadConfig().providers.deepseek).toMatchObject({ modelPolicy: { selection }, modelAllowlist: [], defaultModel: 'deepseek-flash' })
    // The unlisted TTS reference alone does not authorize automatic inference.
    expect(loadModalitySettings().voice?.automaticAvailability).toEqual({ stt: false, tts: false, live: false })
    expect(applyProviderConfiguration({ provider: 'deepseek', displayName: 'Renamed' }).modelPolicy?.selection).toEqual(selection)
    expect(applyProviderConfiguration({ provider: 'deepseek', modelAllowlistMode: 'explicit',
      modelAllowlist: ['deepseek-flash'] }).modelPolicy?.selection).toBeUndefined()
    expect(discover).not.toHaveBeenCalled()
  })

  it('only exposes callable voice models and checks Realtime transcription separately from video', async () => {
    const { toModalitySettingsSnapshotDto } = await import('./modality-settings')
    const live = 'gpt-live-1.2'
    const audio = 'gpt-realtime-2.1'
    const mini = 'gpt-realtime-2.1-mini'
    const models = (modelAllowlist: string[], apiKey = 'fixture') => toModalitySettingsSnapshotDto({
      providers: { openai: { apiKey, modelAllowlistMode: 'explicit', modelAllowlist } },
      voiceSettings: { live: { execution: 'openai', openaiModel: mini, videoModel: live } },
    }).voice?.liveCallModels?.map(item => item.model)
    expect(models([audio, live, mini, 'gpt-live-transcribe', 'gpt-6.1-terra'])).toEqual([mini, live, audio])
    expect(models([audio, live])).toEqual([live])
    expect(models([audio, mini, 'gpt-transcribe'])).toEqual([mini, audio])
    expect(models([live, audio, 'gpt-transcribe'], '')).toEqual([])
  })

  it('distinguishes Google streaming transcription from batch and live conversation approvals', async () => {
    const { toModalitySettingsSnapshotDto } = await import('./modality-settings')
    const voice = (model: string) => toModalitySettingsSnapshotDto({
      providers: { google: { apiKey: 'fixture', modelAllowlistMode: 'explicit', modelAllowlist: [model] } },
      voiceSettings: { speechToText: { execution: 'auto', streaming: true } },
    }).voice
    expect(voice('gemini-transcribe-live-1')).toMatchObject({
      automaticAvailability: { stt: true, live: false }, speechToText: { effectiveStreaming: true },
    })
    expect(voice('gemini-transcribe-1')).toMatchObject({
      automaticAvailability: { stt: true, live: false }, speechToText: { effectiveStreaming: false },
    })
    expect(voice('gemini-live-1')).toMatchObject({ automaticAvailability: { stt: false, live: true } })
    expect(voice('gemini-4-live')).toMatchObject({ automaticAvailability: { stt: false, live: false } })
  })

  it('registers only generation models on a pinned loopback endpoint without chat probes or process settings', async () => {
    const provider = 'local-art'
    const args = { action: 'register_generation', provider, baseUrl: 'http://127.0.0.1:9091/v1',
      model: 'studio', name: 'Studio', generationKind: 'image-edit' }
    expect((await service.execute({ ...args, executable: 'unexpected' }, context())).status).toBe('failed')
    expect((await service.execute({ ...args, baseUrl: 'https://example.org' }, context())).status).toBe('failed')
    expect(loadConfig().providers[provider]).toBeUndefined()
    expect(await service.execute(args, context())).toMatchObject({ status: 'completed', configurationSaved: true })
    expect(await service.execute({ ...args, model: 'video1', generationKind: 'video' }, context())).toMatchObject({ status: 'completed' })
    expect((await service.execute({ ...args, baseUrl: 'http://localhost:8081/v1' }, context())).status).toBe('failed')
    expect(loadConfig().providers[provider]?.localRuntime).toEqual({
      engine: 'generation', generationProtocol: 'openai', startup: 'connect', generationModels: {
        studio: { name: 'Studio', enabled: true, kind: 'image-edit' },
        video1: { name: 'Studio', enabled: true, kind: 'video' },
      },
    })
    const { readModelDirectory } = await import('../providers/catalog/model-directory')
    const { discoverModalityCatalog } = await import('../providers/catalog/modality-model-discovery')
    const directory = readModelDirectory(loadConfig(), provider)
    expect(directory.map(row => row.capabilities)).toEqual([['image', 'image-edit'], ['video']])
    const catalog = await discoverModalityCatalog({ configSnapshot: loadConfig() })
    expect(catalog.channels.find(row => row.channelId === provider)).toMatchObject({
      local: true, generationOnly: true, supportsVideoGeneration: true, supportsImageGeneration: true,
      supportsModel3dGeneration: false, supportsTextToSpeech: false,
    })
    expect(discover).not.toHaveBeenCalled()
  })

  it('binds protocolAdapterId, persists Messages output budgets, and rejects retired overrides', async () => {
    const configure = (patch: object) => service.execute({ action: 'configure', provider: 'custom', ...patch }, context())
    for (const clear of [null, '  ']) {
      expect(await configure({ protocolAdapterId: ' Kit:Gateway ', openaiProtocol: 'responses' }))
        .toMatchObject({ status: 'completed', provider: { protocolAdapterId: 'Kit:Gateway', openaiProtocol: 'responses' } })
      expect((await configure({ displayName: 'Renamed' })).provider?.protocolAdapterId).toBe('Kit:Gateway')
      expect(applyProviderConfiguration({ provider: 'other' })).not.toHaveProperty('protocolAdapterId')
      expect((await configure({ protocolAdapterId: clear })).status).toBe('completed')
      expect(loadConfig().providers.custom.protocolAdapterId).toBeUndefined()
      expect(loadConfig().providers.custom.openaiProtocol).toBe('responses')
    }
    expect((await configure({ protocolAdapterId: 'broken/path' })).status).toBe('failed')
    expect(applyProviderConfiguration({ provider: 'anthropic', protocolAdapterId: 'Kit:Gateway' }).protocolAdapterId).toBe('Kit:Gateway')
    expect(() => applyProviderConfiguration({ provider: 'openai-codex', protocolAdapterId: 'Kit:Gateway' })).toThrow('does not support')

    const filename = path.join(root, 'user-data/.config/settings.json')
    const onDisk = JSON.parse(readFileSync(filename, 'utf8'))
    onDisk.providers.custom.protocolAdapterId = { future: 'opaque' }
    writeFileSync(filename, JSON.stringify(onDisk))
    const projection = applyProviderConfiguration({ provider: 'custom', displayName: 'Repair next' })
    expect(projection.protocolAdapterIdUnavailable).toBe(true)
    expect(projection).not.toHaveProperty('protocolAdapterId')
    expect(JSON.parse(readFileSync(filename, 'utf8')).providers.custom.protocolAdapterId).toEqual({ future: 'opaque' })
    expect((await configure({ protocolAdapterId: null })).provider).not.toHaveProperty('protocolAdapterIdUnavailable')

    expect(applyProviderConfiguration({ provider: 'anthropic', maxTokens: 24_000 }).maxTokens).toBe(24_000)
    expect(applyProviderConfiguration({ provider: 'anthropic', displayName: 'Anthropic fixture' }).maxTokens).toBe(24_000)
    expect(() => applyProviderConfiguration({ provider: 'anthropic', maxTokens: 1.5 })).toThrow('provider_max_output_tokens_invalid')
    expect(loadConfig().providers.anthropic?.maxTokens).toBe(24_000)
    expect(applyProviderConfiguration({ provider: 'anthropic', maxTokens: null }).maxTokens).toBeUndefined()

    const before = loadConfig().providers.custom
    expect((await service.execute({
      action: 'configure', provider: 'custom',
      compatibility: [{ model: 'vip', referenceProvider: 'qwen', referenceModel: 'qwen4-max' }],
    }, context())).status).toBe('failed')
    expect(loadConfig().providers.custom).toEqual(before)
  })

  it('configures and clears a gateway wire protocol through the public management contract', async () => {
    for (const openaiProtocol of ['responses', 'chat_completions', 'anthropic_messages', 'google_generate_content', 'by_model', 'auto'] as const) {
      const result = await service.execute({ action: 'configure', provider: 'custom', openaiProtocol }, context())
      expect(result).toMatchObject({ status: 'completed', provider: { openaiProtocol } })
      expect(loadConfig().providers.custom.openaiProtocol).toBe(openaiProtocol)
    }
    const overrides = {
      'gpt-5.4': 'responses',
      'claude-opus-4-6': 'anthropic_messages',
      'gemini-4-hydrogen': 'google_generate_content',
    } as const
    expect(await service.execute({
      action: 'configure',
      provider: 'custom',
      modelProtocols: [
        { model: 'gpt-5.4', protocol: 'responses' },
        { model: 'claude-opus-4-6', protocol: 'anthropic_messages' },
        { model: 'gemini-4-hydrogen', protocol: 'google_generate_content' },
      ],
    }, context())).toMatchObject({ status: 'completed', provider: { modelProtocols: overrides } })
    expect(loadConfig().providers.custom.modelProtocols).toEqual(overrides)
    expect(await service.execute({ action: 'configure', provider: 'custom', modelProtocols: [] }, context())).toMatchObject({ status: 'completed' })
    expect(loadConfig().providers.custom.modelProtocols).toBeUndefined()
    expect(await service.execute({ action: 'configure', provider: 'custom', openaiProtocol: 'unsupported' }, context()))
      .toMatchObject({ status: 'failed', message: 'provider_arguments_invalid' })
    expect(await service.execute({ action: 'configure', provider: 'custom', modelProtocols: [{ model: 'gpt-5.4', protocol: 'invalid' }] }, context()))
      .toMatchObject({ status: 'failed', message: 'provider_arguments_invalid' })

    const validIcon = 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA='
    expect(applyProviderConfiguration({ provider: 'custom', customIcon: validIcon })).toMatchObject({ customIcon: validIcon })
    expect(loadConfig().providers.custom.customIcon).toBe(validIcon)
    expect(() => applyProviderConfiguration({ provider: 'custom', customIcon: 'https://evil.example/icon.svg' })).toThrow('provider_custom_icon_invalid')
    expect(loadConfig().providers.custom.customIcon).toBe(validIcon)
    expect(applyProviderConfiguration({ provider: 'custom', customIcon: null }).customIcon).toBeUndefined()
    expect(loadConfig().providers.custom.customIcon).toBeUndefined()
  })

  it('imports Vertex JSON, browser fields, and secure input by reference without disclosing secrets', async () => {
    await service.execute({ action: 'configure', provider: 'google-vertex' }, context())
    const readCredentialSource = vi.fn(async () => googleServiceAccountFixture.json)
    const imported = await service.execute(
      { action: 'credential', provider: 'google-vertex', source: { kind: 'file', path: 'service-account.json' }, name: 'Cloud' },
      { ...context(), readCredentialSource },
    )
    expect(imported).toMatchObject({ status: 'completed', configurationSaved: true, credentialId: expect.any(String), provider: {
      baseUrl: googleVertexBaseUrl('hbs-test'), modelPolicy: { selection: { preset: 'recommended' } },
    } })
    expect(getProviderApiKeyEntries(loadConfig().providers['google-vertex'])[0].apiKey).toBe(googleServiceAccountFixture.json)
    expect(JSON.stringify([imported, approve.mock.calls, await service.execute({ action: 'list' }, context())])).not.toMatch(/private_key|BEGIN PRIVATE KEY/)
    expect(credential).not.toHaveBeenCalled()

    await service.execute({ action: 'configure', provider: 'google-vertex', baseUrl: googleVertexBaseUrl('another-project', 'europe-west4') }, context())
    expect(await service.execute(
      { action: 'credential', provider: 'google-vertex', keyId: imported.credentialId, source: { kind: 'file', path: 'service-account.json' } },
      { ...context(), readCredentialSource },
    )).toMatchObject({ status: 'completed', provider: { baseUrl: googleVertexBaseUrl('another-project', 'europe-west4') } })

    // Browser field inspection, import, and inference verification without changing selection.
    const target = { engine: 'embedded' as const, tabId: 'tab' }
    const fields = { target, url: 'https://console.example/keys', documentRevision: 1, fields: [{ fieldId: 'opaque', label: 'Cloud key', populated: true }] }
    const inspectCredentialFields = vi.fn(async () => fields)
    expect(await service.execute({ action: 'credential_fields', provider: 'google-vertex', target }, { ...context(), inspectCredentialFields })).toMatchObject({ credentialFields: fields })
    const browserSource = { kind: 'browser_field', target, url: fields.url, documentRevision: 1, fieldId: 'opaque' }
    const browserResult = await service.execute(
      { action: 'credential', provider: 'google-vertex', source: browserSource },
      { ...context(), readCredentialSource: vi.fn(async () => 'fixture-bound-key') },
    )
    expect(browserResult.status).toBe('completed')
    expect(JSON.stringify(browserResult)).not.toContain('fixture-bound-key')
    const inference = { model: 'google/gemini-3.8-flash', harnessCompleted: true, toolCalled: true, toolResultConsumed: true, ok: true }
    const verify = vi.fn(async () => inference)
    const owner = new ProviderManagementService({ changed, selectModel: select, readSelection: () => 'old', verify })
    expect(await owner.execute({ action: 'verify', provider: 'google-vertex', model: inference.model, keyId: browserResult.credentialId }, context())).toMatchObject({ inference })
    expect(verify).toHaveBeenCalledWith('google-vertex', inference.model, browserResult.credentialId, undefined)
    expect(select).not.toHaveBeenCalled()

    // Secure input preserves sibling keys and rejects raw secret arguments.
    applyProviderConfiguration({ provider: 'custom', baseUrl: 'https://models.example/v1', apiKeyMutations: [{ action: 'replace', id: 'old', apiKey: 'existing-secret', name: 'old', enabled: true }] })
    const result = await service.execute({ action: 'credential', provider: 'custom' }, context())
    expect(result).toMatchObject({ status: 'completed' })
    expect(getProviderApiKeyEntries(loadConfig().providers.custom).map(key => key.apiKey)).toEqual(['existing-secret', 'private-provider-key'])
    expect(JSON.stringify([result, approve.mock.calls, await service.execute({ action: 'list' }, context())])).not.toMatch(/existing-secret|private-provider-key/)
    expect(await service.execute({ action: 'configure', provider: 'custom', apiKey: 'raw-secret' }, context())).toMatchObject({ status: 'failed', message: 'provider_arguments_invalid' })
  })

  it('blocks before reading or mutating on denial, conflicts, stale config, or uncertain persistence', async () => {
    applyProviderConfiguration({ provider: 'custom', baseUrl: 'https://example.test/v1' })
    const readCredentialSource = vi.fn(async () => 'fixture-secret')
    const input = { action: 'credential', provider: 'custom', source: { kind: 'file', path: 'key.txt' } }
    approve.mockResolvedValueOnce({ approved: false })
    expect(await service.execute(input, { ...context(), readCredentialSource })).toMatchObject({ status: 'blocked' })
    expect(readCredentialSource).not.toHaveBeenCalled()
    expect(await service.execute({ ...input, environmentVariable: 'TOKEN' }, context())).toMatchObject({ status: 'failed', message: 'provider_credential_source_conflict' })
    expect(await service.execute({ ...input, source: { kind: 'file', path: 'key.txt', value: 'raw-secret' } }, context())).toMatchObject({ status: 'failed' })
    readCredentialSource.mockImplementationOnce(async () => { applyProviderConfiguration({ provider: 'custom', baseUrl: 'https://changed.test' }); return 'must-not-save' })
    expect(await service.execute(input, { ...context(), readCredentialSource })).toMatchObject({ status: 'failed', message: 'provider_changed_since_review' })
    expect(getProviderApiKeyEntries(loadConfig().providers.custom)).toEqual([])

    approve.mockResolvedValueOnce({ approved: false })
    expect(await service.execute({ action: 'configure', provider: 'denied', model: 'm' }, context())).toMatchObject({ status: 'blocked' })
    expect(loadConfig().providers.denied).toBeUndefined()
    credential.mockImplementationOnce(async () => { applyProviderConfiguration({ provider: 'custom', baseUrl: 'https://new.example/v1' }); return 'must-not-save' })
    expect(await service.execute({ action: 'credential', provider: 'custom' }, context())).toMatchObject({ status: 'failed', message: 'provider_changed_since_review' })

    changed.mockImplementationOnce(() => { throw new Error('window closed') })
    expect(await service.execute({ action: 'configure', provider: 'saved', model: 'm' }, context())).toMatchObject({ status: 'partial', configurationSaved: true })
    expect(loadConfig().providers.saved.defaultModel).toBe('m')

    const save = vi.spyOn(providerStore, 'applyProviderConfiguration').mockImplementationOnce(() => { throw new ConfigStorePersistenceError('config_store_write_failed') })
    try {
      const uncertain = await service.execute({ action: 'configure', provider: 'uncertain', model: 'm' }, context())
      expect(uncertain.status).toBe('completion_unknown')
      expect(uncertain.configurationSaved).toBeUndefined()
      expect(save).toHaveBeenCalledTimes(1)
    } finally { save.mockRestore() }
  })

  it('exposes configure_provider through Core, discovers local channels, selects models by scope, and manages OAuth logins', async () => {
    const workspace = resolveMainHbsWorkspaceBinding({ sessionId: 's', selectors: [root], platform: 'win32', registeredWorkspaces: [{ id: 'w', path: root, sessionId: 's' }] })
    if (workspace.status !== 'ready') throw new Error(workspace.reasonCode)
    const permission = createHbsTurnPermissionState({
      sessionId: 's', turnId: 'permission', workspaceBinding: workspace.binding,
      selection: { schemaVersion: 1, sessionId: 's', profileId: ':workspace', revision: 1, source: 'session-metadata' }, platform: 'win32', sourceEnvironment: {},
    })
    if (permission.status !== 'ready') throw new Error(permission.reasonCode)
    const release = installProviderManagementService(service)
    const requests: HarnessModelRequest[] = []
    const actions: JsonObject[] = [
      { action: 'configure', provider: 'local-core', baseUrl: 'http://localhost:11434/v1' },
      { action: 'configure', provider: 'local-core', apiKey: 'not-allowed' },
      { action: 'list' },
    ]
    const core = createHarnessCore({
      compactor: null,
      resolveTools: createHbsHarnessSettingsToolResolver({
        sessionId: 's', turnId: 't', runtimeAuthorityGeneration: 0, settingsEnabled: false,
        providerManagementEnabled: true, permissionState: () => permission.state, requestApproval: approve,
      }),
      model: {
        async *stream(request) {
          requests.push(request)
          const args = actions[requests.length - 1]
          if (args) yield { type: 'tool_call', call: { id: `c${requests.length}`, name: 'configure_provider', arguments: args, argumentsJson: JSON.stringify(args) } }
          yield { type: 'done' }
        },
      },
    })
    try {
      for await (const _event of core.runTurn({ sessionId: 's', turnId: 't', message: [{ type: 'text', text: 'Configure the requested channel and verify the public result.' }] })) { /* public tool path */ }
      expect(requests).toHaveLength(4)
      expect(requests[2]!.messages.find(message => message.toolResult?.callId === 'c2')?.toolResult?.status).toBe('failed')
      expect(loadConfig().providers['local-core'].baseUrl).toBe('http://localhost:11434/v1')
      expect(approve).toHaveBeenCalledTimes(1)
    } finally { release() }

    // Local discovery without a key and scoped model selection.
    expect(await service.execute({ action: 'configure', provider: 'local-test', baseUrl: 'http://localhost:11434/v1', model: 'explicit-model' }, context())).toMatchObject({ status: 'completed', configurationSaved: true })
    expect(await service.execute({ action: 'models', provider: 'local-test' }, context())).toMatchObject({ status: 'completed', catalog: { status: 'empty' } })
    expect(discover).toHaveBeenCalledWith('local-test', expect.objectContaining({ keyless: true, baseUrl: 'http://localhost:11434/v1' }))
    expect(await service.execute({ action: 'test', provider: 'local-test' }, context())).toMatchObject({ verification: { success: true } })
    expect(select).not.toHaveBeenCalled()

    select.mockReturnValue({ sessionId: 's', provider: 'local-test', model: 'new', selectionId: 'api_local-test::new', updatedAt: 2 })
    expect(await service.execute({ action: 'select_model', provider: 'local-test', model: 'new', scope: 'session' }, context())).toMatchObject({ status: 'completed', effective: 'next_turn' })
    expect(loadConfig().providers['local-test'].defaultModel).toBe('explicit-model')
    expect(select).toHaveBeenCalledWith('s', 'local-test', 'new')
    await service.execute({ action: 'select_model', provider: 'local-test', model: 'future', scope: 'provider_default' }, context())
    expect(loadConfig().providers['local-test'].defaultModel).toBe('future')
    expect(select).toHaveBeenCalledTimes(1)

    const approveCallsBeforeReject = approve.mock.calls.length
    for (const nonChatModel of ['gpt-realtime-2.1', 'gpt-realtime-2.1-mini', 'gpt-live-1.2', 'gemini-4-live', 'gemini-transcribe-1', 'deepseek-tts', 'gpt-image-1']) {
      expect(await service.execute({ action: 'select_model', provider: 'local-test', model: nonChatModel, scope: 'session' }, context()))
        .toMatchObject({ status: 'failed', configurationSaved: false, message: expect.stringContaining('provider_model_not_chat_capable') })
      expect(await service.execute({ action: 'select_model', provider: 'local-test', model: nonChatModel, scope: 'provider_default' }, context()))
        .toMatchObject({ status: 'failed', configurationSaved: false, message: expect.stringContaining('provider_model_not_chat_capable') })
    }
    expect(approve.mock.calls).toHaveLength(approveCallsBeforeReject)
    expect(loadConfig().providers['local-test'].defaultModel).toBe('future')
    expect(select).toHaveBeenCalledTimes(1)

    // OAuth login cancellation, completion, redaction, and single-account logout.
    login.mockImplementationOnce((_provider, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })
    }))
    const started = await service.execute({ action: 'authenticate', provider: 'xai' }, context())
    expect(started).toMatchObject({ status: 'needs_input', login: { state: 'authorizing' } })
    const state = JSON.parse(JSON.stringify(started)).login
    expect(await service.execute({ action: 'cancel_auth', provider: 'xai', operationId: state.operationId }, context())).toMatchObject({ login: { state: 'cancelled' } })
    expect(listProviderOAuthCredentials('xai')).toEqual([])

    const credentials: ProviderOAuthCredentials = { provider: 'xai', credentialId: 'one', access: 'access-private', refresh: 'refresh-private', expires: Date.now() + 60000 }
    saveProviderOAuthCredentials({ ...credentials, credentialId: 'keep', accountId: 'other' })
    login.mockImplementationOnce(async (_provider, options) => { options.beforeCommit(); saveProviderOAuthCredentials(credentials); return credentials })
    await service.execute({ action: 'authenticate', provider: 'xai' }, context())
    await vi.waitFor(async () => expect(await service.execute({ action: 'list' }, context())).toMatchObject({ logins: expect.arrayContaining([expect.objectContaining({ state: 'completed' })]) }))
    expect(JSON.stringify(await service.execute({ action: 'list' }, context()))).not.toMatch(/access-private|refresh-private/)
    expect(await service.execute({ action: 'logout', provider: 'xai', credentialId: 'one' }, context())).toMatchObject({ status: 'completed' })
    expect(listProviderOAuthCredentials('xai').map(entry => entry.credentialId)).toEqual(['keep'])
  })

  it('auto-binds additional Vertex JSON projects, accepts explicit per-credential endpoints, and preserves damaged key routes', async () => {
    const channelEndpoint = googleVertexBaseUrl('hbs-test', 'europe-west4')
    await service.execute({ action: 'configure', provider: 'google-vertex', baseUrl: channelEndpoint }, context())
    const first = await service.execute(
      { action: 'credential', provider: 'google-vertex', source: { kind: 'file', path: 'first.json' }, name: 'First SA' },
      { ...context(), readCredentialSource: vi.fn(async () => googleServiceAccountFixture.json) },
    )
    expect(first).toMatchObject({ status: 'completed', provider: { baseUrl: channelEndpoint } })

    const secondSaJson = JSON.stringify({ ...JSON.parse(googleServiceAccountFixture.json), project_id: 'project-second', client_email: 'runner@project-second.iam.gserviceaccount.com' })
    expect(await service.execute(
      { action: 'credential', provider: 'google-vertex', source: { kind: 'file', path: 'second.json' }, name: 'Second SA' },
      { ...context(), readCredentialSource: async () => secondSaJson },
    )).toMatchObject({ status: 'completed', provider: { baseUrl: channelEndpoint } })

    const cloudKeyEndpoint = googleVertexBaseUrl('cloud-api-project')
    credential.mockResolvedValueOnce('AIzaSy-bound-cloud-key')
    expect(await service.execute({ action: 'credential', provider: 'google-vertex', name: 'Cloud Key', baseUrl: cloudKeyEndpoint }, context())).toMatchObject({ status: 'completed' })

    const entries = getProviderApiKeyEntries(loadConfig().providers['google-vertex'])
    expect(entries.map(entry => ({ name: entry.name, baseUrl: entry.baseUrl }))).toEqual([
      { name: 'First SA', baseUrl: undefined },
      { name: 'Second SA', baseUrl: googleVertexBaseUrl('project-second', 'europe-west4') },
      { name: 'Cloud Key', baseUrl: cloudKeyEndpoint },
    ])

    const projected = providerStore.projectConfigForRenderer(loadConfig()).providers['google-vertex']
    expect(projected.apiKeys.map(entry => ({ name: entry.name, baseUrl: entry.baseUrl, serviceAccountProjectId: entry.serviceAccountProjectId }))).toEqual([
      { name: 'First SA', baseUrl: undefined, serviceAccountProjectId: 'hbs-test' },
      { name: 'Second SA', baseUrl: googleVertexBaseUrl('project-second', 'europe-west4'), serviceAccountProjectId: 'project-second' },
      { name: 'Cloud Key', baseUrl: cloudKeyEndpoint, serviceAccountProjectId: undefined },
    ])
    expect(JSON.stringify(projected)).not.toMatch(/private_key|BEGIN PRIVATE KEY|AIzaSy-bound-cloud-key/)
    const listed = await service.execute({ action: 'list' }, context())
    expect(JSON.stringify(listed)).toContain('cloud-api-project')
    expect(JSON.stringify(listed)).not.toMatch(/private_key|BEGIN PRIVATE KEY|AIzaSy-bound-cloud-key/)

    const settingsPath = path.join(root, 'user-data/.config/settings.json')
    const rawBefore = JSON.parse(readFileSync(settingsPath, 'utf-8')) as Record<string, any>
    rawBefore.providers['google-vertex'].apiKeys[2].baseUrl = 'ftp://damaged-route.invalid/vertex'
    writeFileSync(settingsPath, JSON.stringify(rawBefore, null, 2), 'utf-8')

    const afterDamage = providerStore.projectConfigForRenderer(loadConfig()).providers['google-vertex']
    expect(afterDamage.apiKeys[2]).toMatchObject({ name: 'Cloud Key', baseUrlUnavailable: true })
    expect(afterDamage.apiKeys[2].baseUrl).toBeUndefined()
    applyProviderConfiguration({ provider: 'google-vertex', displayName: 'Renamed Vertex' })
    expect((JSON.parse(readFileSync(settingsPath, 'utf-8')) as Record<string, any>).providers['google-vertex'].apiKeys[2].baseUrl).toBe('ftp://damaged-route.invalid/vertex')

    const repaired = applyProviderConfiguration({
      provider: 'google-vertex',
      apiKeyMutations: afterDamage.apiKeys.map((item, idx) => ({
        action: 'preserve' as const, id: item.id, name: item.name, enabled: item.enabled,
        ...(idx === 2 ? { baseUrl: null } : item.baseUrl ? { baseUrl: item.baseUrl } : {}),
      })),
    })
    expect(repaired.apiKeys[2]).toMatchObject({ name: 'Cloud Key' })
    expect(repaired.apiKeys[2].baseUrl).toBeUndefined()
    expect(repaired.apiKeys[2].baseUrlUnavailable).toBeUndefined()
  })
})

describe('credential source reader authority checks', () => {
  const parent = path.resolve('.tmp/test-artifacts/credential-import')
  let root: string
  let current: boolean
  let context: CredentialSourceReadContext

  beforeEach(() => {
    mkdirSync(parent, { recursive: true })
    root = mkdtempSync(path.join(parent, 'read-'))
    current = true
    context = {
      sessionId: 'session',
      browserAllowed: () => true,
      assertCurrent: () => { if (!current) throw new Error('turn_retired') },
      assertLocalRead: vi.fn(),
      executionContext: issueMainWorkspaceToolExecutionContext({
        workspaceId: 'workspace', rootPath: root, accessMode: 'read-only', sessionId: 'session', revalidateRegistration: () => current,
      }),
    }
    browserMock.download.mockReset()
    browserMock.read.mockReset()
  })

  afterEach(async () => {
    if (path.dirname(root) !== parent) throw new Error('Invalid cleanup')
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  it('imports UTF-8 files and browser downloads through canonical read permissions and rejects retired sessions', async () => {
    const file = path.join(root, 'credential.json')
    const secret = '{"type":"service_account","private_key":"fixture"}'
    writeFileSync(file, secret)
    expect(await readCredentialSource({ kind: 'file', path: 'credential.json' }, context)).toBe(secret)
    expect(context.assertLocalRead).toHaveBeenCalledWith(file)
    expect(browserMock.read).not.toHaveBeenCalled()

    const dlFile = path.join(root, 'download.json')
    writeFileSync(dlFile, 'download-secret')
    browserMock.download.mockReturnValue(dlFile)
    const deniedContext = { ...context, assertLocalRead: () => { throw new Error('hbs_permission_profile_read_denied') } }
    await expect(readCredentialSource({ kind: 'browser_download', downloadId: 'download' }, deniedContext)).rejects.toThrow('hbs_permission_profile_read_denied')
    expect(browserMock.download).toHaveBeenCalledWith('download', deniedContext)

    writeFileSync(path.join(root, 'key.txt'), 'never-return-this')
    ;(context.assertLocalRead as ReturnType<typeof vi.fn>).mockClear()
    await expect(readCredentialSource({ kind: 'file', path: 'key.txt' }, { ...context, sessionId: 'other' })).rejects.toThrow('credential_file_authority_unavailable')
    current = false
    await expect(readCredentialSource({ kind: 'file', path: 'key.txt' }, context)).rejects.toThrow('turn_retired')
    expect(context.assertLocalRead).not.toHaveBeenCalled()
  })
})
