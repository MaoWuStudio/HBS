// SPDX-License-Identifier: MPL-2.0
import { listenOnFetchLoopback } from '../testing/fetch-loopback-server'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const electronNetFetch = vi.hoisted(() => vi.fn<typeof fetch>())

vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock({
  net: { fetch: (...args: Parameters<typeof fetch>) => electronNetFetch(...args) },
}).electronMock)

import { supportsLiveModelForChannel } from '@shared/contracts/modalityRouting'
import { capabilityPlan, parseAuxiliarySettings, resolveAuxiliaryPlan } from '@shared/providers/auxiliaryRouting'
import { realtimeChannelForModel, realtimeModels, realtimePreset } from '@shared/providers/capabilities/realtimeVoice'
import { resolveDirectModelProtocol } from '@shared/providers/directModelProtocol'
import { decideModel, parseModelPolicy } from '@shared/providers/modelDirectory'
import { type ProviderCatalogModel } from '@shared/providers/providerModelCatalog'
import type { ProviderConfig } from '../../ai/types'
import { resolveApiProviderConfig } from '../../routing/api-provider-config'
import type { ApiProviderConfig, AppConfig } from '../../config/config-store'
import { preserveCapabilityRows, storedAuxiliarySettings } from '../../config/stored-capability-routes'
import { guardAuxiliaryProvider } from '../auxiliary-admission'
import { auxiliaryModels, auxiliaryPlan, inspectAuxiliaryTarget, originalPluginTarget } from '../auxiliary-models'
import { extensionModelRoute } from '../../extensions/extension-agent-inference'
import { modelRequestFetch } from '../protocol/host-fetch'
import { withProviderRequestFailure } from '../protocol/provider-request-failure'
import { createTestProviderConfig } from '../test-support'
import { automaticProviderModel, decideProviderModel, providerAdmission } from './model-admission'
import { excludedDiscoveryCredentials, rankedAutomaticModels, readModelDirectory, resolveModelTier } from './model-directory'
import { ModelFetcher } from './model-fetcher'
import { ProviderModelCatalogService, installProviderModelCatalogService } from './provider-model-catalog'
import { buildProviderModelSources } from './provider-model-catalog-sources'
import { FileProviderModelCatalogStorage } from './provider-model-catalog-storage'
import { supplementCatalog } from './catalog-recommendation-upgrade'

describe('model directory policy and auxiliary routing', () => {
  const provider = 'api_lab'
  const baseUrl = 'http://127.0.0.1:23001/v1'
  const model = (id: string, fields: Partial<ProviderCatalogModel> = {}): ProviderCatalogModel =>
    ({ provider, id, displayName: id, supportsThinking: false, ...fields })
  const config = (settings: ApiProviderConfig): AppConfig => ({ activeMode: 'api', providers: { [provider]: { baseUrl, ...settings } } })
  const cleanup: Array<() => void> = []

  function install(fetchModels: ConstructorParameters<typeof ProviderModelCatalogService>[0]['fetchModels']) {
    const catalog = new ProviderModelCatalogService({ fetchModels })
    cleanup.push(installProviderModelCatalogService(catalog))
    return catalog
  }

  it('preserves frozen allowlists and supplements only implicit selections once', () => {
    const prior: ApiProviderConfig = { defaultModel: 'private-model' }
    const snapshot = { direct: true, status: 'ready' as const, provider: 'google', checkedAt: 1, updatedAt: 1,
      enabledModelIds: ['private-model', 'gemini-helium'],
      models: ['gemini-helium', 'gemini-4-neon', 'gemini-4-carbon', 'gemini-4-argon'].map(id => model(id, { capabilities: ['chat'] })) }
    const frozen = { ...prior, modelAllowlist: [...snapshot.enabledModelIds] }
    expect(supplementCatalog(frozen, snapshot)).toBeUndefined()
    expect(supplementCatalog({ ...frozen, modelAllowlistMode: 'explicit' }, snapshot)).toBeUndefined()
    expect(supplementCatalog({ ...prior, modelAllowlistMode: 'explicit', modelAllowlist: [] }, snapshot)).toBeUndefined()
    const merged = supplementCatalog(prior, snapshot)!
    expect(merged).toMatchObject({ ...prior, catalogRecommendationsApplied: true,
      modelPolicy: { selection: { preset: 'recommended', pinned: ['private-model'] } } })
    expect(supplementCatalog({ ...merged, modelPolicy: undefined }, snapshot)).toBeUndefined()
    expect(supplementCatalog(prior, { ...snapshot, enabledModelIds: ['private', 'a', 'b'] })).toBeUndefined()
    expect(supplementCatalog(prior, { ...snapshot, enabledModelIds: [] })).toBeUndefined()
    expect(supplementCatalog({ ...prior, modelAllowlistUnavailable: true }, snapshot)).toBeUndefined()
    expect(supplementCatalog({ ...prior, modelPolicy: { disabled: true } }, snapshot)).toBeUndefined()
    expect(supplementCatalog(prior, { ...snapshot, status: 'stale' })).toBeUndefined()
    expect(supplementCatalog(prior, { ...snapshot, draft: true })).toBeUndefined()
    expect(supplementCatalog(prior, { ...snapshot, direct: false })).toBeUndefined()
    const policy = parseModelPolicy({ selection: { preset: 'rules', excluded: ['gemini-4-carbon'] }, favorites: ['private'] })
    expect(supplementCatalog({ modelPolicy: policy }, { ...snapshot, enabledModelIds: ['private'] })?.modelPolicy)
      .toEqual({ ...policy, selection: { ...policy.selection, pinned: ['gemini-helium', 'gemini-4-neon'] } })
  })

  it('selects only the 11 recommended OpenAI chat, image, call and transcript IDs from a full directory', async () => {
    const expected = ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna', 'gpt-image-2.6-flare',
      'gpt-image-2.6-sunburst', 'gpt-realtime-2.1', 'gpt-realtime-2.1-mini', 'gpt-live-1.2', 'gpt-transcribe', 'gpt-live-transcribe']
    const settings: ApiProviderConfig = { apiKey: 'fixture', modelPolicy: { selection: { preset: 'recommended' } } }
    const catalog = install(async () => [...expected, 'gpt-6.2-astra', 'gpt-6.4-sol-preview', 'gpt-6.3-astra-healthcare',
      'gpt-image-2.5-flare', 'gpt-realtime-translate'].map(id => model(id, { provider: 'openai' })))
    const snapshot = await catalog.read('openai', buildProviderModelSources('openai', settings), { force: true })
    expect(snapshot.enabledModelIds?.sort()).toEqual(expected.sort())
    expect(snapshot.models.some(row => row.id === 'gpt-6.2-astra')).toBe(true)
    expect(automaticProviderModel('openai', settings, 'live', 'gpt-realtime-2.1')).toBe('gpt-realtime-2.1')
  })

  it.each([
    ['qwen', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen4-max', 'qwen3.5-omni-flash-realtime'],
    ['qwen', 'https://ws-123.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1', 'qwen4-max', 'qwen3.8-omni-flash-realtime'],
    ['xai', 'https://api.x.ai/v1', 'grok-4.7', 'grok-voice-3.0'],
  ])('recommends callable voice services independently of the %s chat listing on %s', async (provider, baseUrl, chat, live) => {
    const { discoverModalityCatalog } = await import('./modality-model-discovery')
    const { previewAutomaticModalityModels } = await import('./agent-model-routes')
    const { toModalitySettingsSnapshotDto } = await import('../../config/modality-settings')
    const settings: ApiProviderConfig = { apiKey: 'fixture', baseUrl, modelPolicy: { selection: { preset: 'recommended' } } }
    const app: AppConfig = { activeMode: 'api', providers: { [provider]: settings } }
    const catalog = install(async () => [model(chat, { provider })])
    const snapshot = await catalog.read(provider, buildProviderModelSources(provider, settings), { force: true })
    const audio = provider === 'qwen' ? ['qwen-audio-3.1-realtime-plus', 'qwen-audio-3.1-realtime-flash'] : []
    if (provider === 'qwen' && baseUrl.includes('.maas.aliyuncs.com')) audio.push('qwen-audio-4-live')
    const image = provider === 'qwen' ? ['qwen-image-3.5'] : []
    expect(snapshot.enabledModelIds?.sort()).toEqual([chat, live, ...audio, ...image].sort())
    const directory = readModelDirectory(app, provider)
    expect(directory.find(row => row.model === live)).toMatchObject({ automatic: true, visible: true, capabilities: ['live'] })
    expect(toModalitySettingsSnapshotDto(app).voice?.automaticByChannel?.[provider]).toMatchObject({ live: true, stt: false })
    expect(previewAutomaticModalityModels(app, {}, provider).live).toEqual({ channelId: provider, model: live })
    const discovery = await discoverModalityCatalog({ configSnapshot: app })
    const channel = discovery.channels.find(c => c.channelId === provider)!
    expect(channel).toMatchObject({ providerFamily: provider, supportsLiveVoice: true, isRelay: false })
    expect(channel.models.filter(m => m.capabilities.includes('live')).map(m => m.id).sort()).toEqual([live, ...audio].sort())
    settings.modelPolicy!.selection!.excluded = [live]
    if (provider === 'qwen') {
      expect(previewAutomaticModalityModels(app, {}, provider).live).toEqual({ channelId: provider, model: 'qwen-audio-3.1-realtime-flash' })
      expect(readModelDirectory(app, provider).filter(row => row.visible).map(row => row.model).sort()).toEqual([chat, ...audio, ...image].sort())
      expect(directory.find(row => row.model === image[0])?.capabilities).toEqual(expect.arrayContaining(['image', 'image-edit']))
      expect(channel.models.find(row => row.id === image[0])?.capabilities).toContain('image')
    }
    settings.modelPolicy!.selection!.excluded = [live, ...audio]
    expect(previewAutomaticModalityModels(app, {}, provider).live).toBeFalsy()
    expect(readModelDirectory(app, provider).some(row => row.visible && row.capabilities.includes('live'))).toBe(false)
  })

  it.each([
    ['openai', 'gpt-realtime-99.9', true],
    ['google', 'gemini-99.9-live', false],
    ['google-vertex', 'gemini-99.9-live', true],
  ] as const)('keeps new %s live IDs selectable while respecting automatic routing', async (provider, next, automatic) => {
    const { sessionModelScope } = await import('./agent-model-routes')
    const settings = {
      apiKey: 'AQ.fixture', modelAllowlistMode: 'explicit' as const,
      modelAllowlist: provider === 'openai' ? [next, 'gpt-transcribe'] : [next],
      ...(provider === 'google-vertex' && { baseUrl: 'https://us-central1-aiplatform.googleapis.com/v1/projects/hbs-test/locations/us-central1/endpoints/openapi' }),
    }
    const app = { activeMode: 'api' as const, providers: { [provider]: settings } }
    const route = { channelId: provider, model: next }
    const selected = () => sessionModelScope(app, { liveVoiceRoute: route }).preference('live').target
    const auto = () => sessionModelScope(app, { liveVoiceRoute: 'auto' }, { provider }).preference('live').target
    expect(selected()).toEqual({ provider, model: next })
    // Developer Bidi pins gemini-live-1 in auto, even when a different live ID is enabled.
    expect(auto()).toEqual(automatic ? { provider, model: next } : { reason: 'missing_model' })
    settings.modelAllowlist = settings.modelAllowlist.filter(id => id !== next)
    expect(selected().model).toBeUndefined()
  })

  it.each(['qwen', 'xai', 'doubao_voice'] as const)('requires a registered %s wire profile for automatic and fixed calls', async provider => {
    const { sessionModelScope } = await import('./agent-model-routes')
    for (const { id } of realtimeModels[provider]) {
      const settings: ApiProviderConfig = {
        apiKey: 'fixture', modelAllowlistMode: 'explicit', modelAllowlist: [id],
        ...(provider === 'qwen' && { baseUrl: 'https://ws-test.cn-beijing.maas.aliyuncs.com/compatible-mode/v1' }),
      }
      const app = { activeMode: 'api' as const, providers: { [provider]: settings } }
      const selected = (model?: string) => sessionModelScope(app, {
        liveVoiceRoute: model ? { channelId: provider, model } : 'auto',
      }, { provider }).preference('live').target
      expect(realtimeChannelForModel(id)).toBe(provider)
      expect(supportsLiveModelForChannel('openai', id)).toBe(false)
      expect(providerAdmission(provider, settings).resolve('live', realtimePreset(provider))).toBe(id)
      expect(selected(id)).toEqual({ provider, model: id })
      expect(selected()).toEqual({ provider, model: id })

      // A lookalike ID has no known handshake, even if explicitly enabled.
      const unknown = id + '-unregistered'
      settings.modelAllowlist = [unknown]
      expect(selected(unknown).model).toBeUndefined()
      expect(selected().model).toBeUndefined()
    }
  })

  it('persists a manual Qwen voice without altering another channel or leaking a session override', async () => {
    const { prepareModalitySettingsUpdate, toModalitySettingsSnapshotDto } = await import('../../config/modality-settings')
    const { scopedVoiceConfig } = await import('../../persistence/session-modality-preferences')
    const live = { execution: 'qwen', channelId: 'qwen', qwenModel: 'qwen-audio-3.1-realtime-plus' }
    const previous = { voiceSettings: { live: { openaiModel: 'gpt-realtime-2.1-mini' } } }
    const saved = prepareModalitySettingsUpdate({ voice: { live } }, previous, { ...previous })
    const app: AppConfig = { activeMode: 'api', providers: {}, ...saved }
    expect(toModalitySettingsSnapshotDto(app).voice?.live).toMatchObject({ ...previous.voiceSettings.live, ...live })
    const temporary = scopedVoiceConfig(app, { liveVoiceRoute: { channelId: 'qwen', model: 'qwen3.8-omni-flash-realtime' } })
    expect(temporary.voiceSettings?.live).toMatchObject({ ...previous.voiceSettings.live, qwenModel: 'qwen3.8-omni-flash-realtime' })
    expect(app.voiceSettings?.live).toMatchObject(live)
    expect(() => prepareModalitySettingsUpdate({ voice: { live: { ...live, qwenModel: 'grok-voice-3.0' } } }, {}, {})).toThrow()
  })

  it('lists Doubao Voice without probing chat, follows Ark for live calls only and respects opt-outs', async () => {
    const { previewAutomaticModalityModels } = await import('./agent-model-routes')
    const { toModalitySettingsSnapshotDto, prepareModalitySettingsUpdate } = await import('../../config/modality-settings')
    const { discoverModalityCatalog } = await import('./modality-model-discovery')
    const { supportsLiveVideoInput } = await import('@shared/contracts/modalityRouting')
    const provider = 'doubao_voice'
    const audio = 'doubao-seeduplex-3.0', video = 'doubao-seed-realtime-1.0'
    const app: AppConfig = { activeMode: 'api', providers: { volcengine: { apiKey: 'ark-only' } } }
    expect(previewAutomaticModalityModels(app, {}, 'volcengine').unavailable?.live?.reason).toBe('doubao_voice_key')
    const settings: ApiProviderConfig = { apiKey: 'speech-only', modelPolicy: { selection: { preset: 'recommended' } } }
    app.providers[provider] = settings
    const fetcher = new ModelFetcher({ maintainedCatalog: null })
    const catalog = install((name, config) => fetcher.fetchProviderCatalog(name, config))
    const sources = buildProviderModelSources(provider, settings)
    const snapshot = await catalog.read(provider, sources, { force: true })
    expect(snapshot.enabledModelIds?.sort()).toEqual([audio, video].sort())
    expect(await catalog.testConnection(provider, sources)).toMatchObject({ status: 'not_verified', success: false })
    expect(resolveApiProviderConfig(provider, audio, app)).toBeNull()
    expect(resolveApiProviderConfig(provider, 'invented', app)).toBeNull()
    expect(supportsLiveVideoInput(provider, audio)).toBe(false)
    expect(supportsLiveVideoInput(provider, video)).toBe(true)
    expect(toModalitySettingsSnapshotDto(app).voice?.automaticByChannel?.volcengine).toEqual({ stt: false, live: true })
    const found = (await discoverModalityCatalog({ configSnapshot: app })).channels.find(c => c.channelId === provider)!
    expect(found.models.map(m => m.id).sort()).toEqual([audio, video].sort())
    expect(found.models.every(m => m.capabilities.join() === 'live')).toBe(true)
    const preview = () => previewAutomaticModalityModels(app, {}, 'volcengine').live
    expect(preview()).toEqual({ channelId: provider, model: audio })
    settings.modelPolicy!.selection!.excluded = [audio]
    expect(preview()).toEqual({ channelId: provider, model: video })
    const live = { execution: provider, channelId: provider, doubaoVoiceModel: video }
    const saved = prepareModalitySettingsUpdate({ voice: { live } }, {}, {})
    expect(toModalitySettingsSnapshotDto({ ...app, ...saved }).voice?.live).toMatchObject(live)
    settings.modelPolicy!.selection!.excluded = [audio, video]
    expect(preview()).toBeFalsy()
    expect(electronNetFetch).not.toHaveBeenCalled()
  })

  it.each([
    ['minimax', 'MiniMax-M4', ['speech-2.8-hd', 'speech-2.8-turbo']],
    ['xiaomi_mimo', 'mimo-v2.6-pro', ['mimo-v2.5-tts', 'mimo-v2.5-asr']],
  ] as const)('recommends only executable speech models for %s and honors exclusions', async (provider, chat, services) => {
    const { previewAutomaticModalityModels } = await import('./agent-model-routes')
    const { discoverModalityCatalog } = await import('./modality-model-discovery')
    const settings: ApiProviderConfig = { apiKey: 'test', modelPolicy: { selection: { preset: 'recommended' } } }
    const config: AppConfig = { activeMode: 'api', providers: { [provider]: settings } }
    const catalog = install(async () => [model(chat, { provider })])
    const snapshot = await catalog.read(provider, buildProviderModelSources(provider, settings), { force: true })
    expect(snapshot.enabledModelIds?.sort()).toEqual([chat, ...services].sort())
    const channel = (await discoverModalityCatalog({ configSnapshot: config })).channels.find(row => row.channelId === provider)!
    expect(channel.models.map(row => row.id).sort()).toEqual([...services].sort())
    const preview = () => previewAutomaticModalityModels(config, {}, provider)
    const tts = provider === 'minimax' ? 'speech-2.8-turbo' : 'mimo-v2.5-tts'
    expect(preview().tts).toEqual({ channelId: provider, model: tts })
    expect(preview().stt?.model).toBe(provider === 'minimax' ? undefined : 'mimo-v2.5-asr')
    expect(preview().live).toBeFalsy()
    settings.modelPolicy!.selection!.excluded = [tts]
    expect(preview().tts?.model).toBe(provider === 'minimax' ? 'speech-2.8-hd' : undefined)
  })

  it('allows recommended DeepSeek services through both directory and speech dispatch only for the official channel', async () => {
    const { voiceDestination } = await import('../../extensions/background-modality-routing')
    const settings: ApiProviderConfig = { apiKey: 'fixture', modelPolicy: parseModelPolicy({ selection: { preset: 'recommended' } }) }
    const app: AppConfig = { activeMode: 'api', providers: { deepseek: settings } }
    const catalog = install(async () => [model('deepseek-flash', { provider: 'deepseek' })])
    await catalog.read('deepseek', buildProviderModelSources('deepseek', settings), { force: true })
    expect(readModelDirectory(app).filter(row => row.automatic).map(row => row.model).sort())
      .toEqual(['deepseek-asr', 'deepseek-flash', 'deepseek-tts'])
    expect(voiceDestination(app, 'stt')).toMatchObject({ provider: 'deepseek', model: 'deepseek-asr', reason: undefined })
    settings.modelPolicy!.selection!.excluded = ['deepseek-asr']
    expect(voiceDestination(app, 'stt').reason).toBeTruthy()
    settings.baseUrl = 'https://relay.example/v1'
    expect(readModelDirectory(app).filter(row => row.automatic)).toEqual([])
  })

  async function listen(server: Server) {
    const address = await listenOnFetchLoopback(server)
    cleanup.push(() => { server.closeAllConnections(); server.close() })
    return 'http://127.0.0.1:' + address.port
  }

  afterEach(() => {
    while (cleanup.length) cleanup.pop()!()
  })

  it('preserves the OpenAI image selection when enabling Muse and scopes explicit image bindings', async () => {
    const { generationUpdate, generationScope } = await import('@shared/contracts/generationScopes')
    const { prepareModalitySettingsUpdate, generationSettingsSnapshot } = await import('../../config/modality-settings')
    const { scopedGenerationConfig } = await import('../../persistence/session-generation')
    const { resolveImageRoute } = await import('../../tools/image-generation/runtime-image-generation-service')
    const original = { execution: 'openai', openaiModel: 'gpt-image-2.6-sunburst' }
    const current = { imageGenerationSettings: original }
    const choice = { channelId: 'meta_muse', model: 'muse-image-2.0' }
    const patch = prepareModalitySettingsUpdate({ ...generationUpdate('image', choice) }, current, current)
    expect(patch.imageGenerationSettings).toMatchObject({ openaiModel: original.openaiModel, metaModel: choice.model })
    expect(generationScope('image', generationSettingsSnapshot(patch), null, null).global).toEqual(choice)
    const app: AppConfig = { ...patch, activeMode: 'api', providers: { openai: { apiKey: 'test' }, meta_muse: { apiKey: 'key' } } }
    expect(resolveImageRoute(scopedGenerationConfig(app, {}))).toMatchObject({ provider: 'meta_muse', model: choice.model })
    const restored = prepareModalitySettingsUpdate({ imageGeneration: { execution: 'openai', channelId: null } }, patch, { ...patch })
    expect(resolveImageRoute({ ...app, ...restored })).toMatchObject({ provider: 'openai', model: original.openaiModel })
    expect(resolveImageRoute(scopedGenerationConfig(app, { imageGenerationRoute: { ...choice, model: 'wrong' } }))).toHaveProperty('reason', 'missing_model')
  })

  it('keeps mixed Meta credentials scoped to the active key or eligible pool', async () => {
    const { inspectConfiguredVoiceChannel } = await import('../../voice/runtime-voice-service')
    const { toModalitySettingsSnapshotDto } = await import('../../config/modality-settings')
    const { discoverModalityCatalog } = await import('./modality-model-discovery')
    const { inspectConfiguredModalityChannel } = await import('../../tools/modality-provider-credentials')
    const provider: ApiProviderConfig = { apiKeys: [
      { id: 'relay', name: 'Relay', apiKey: 'test1', baseUrl: 'https://gateway.test/v1' },
      { id: 'native', name: 'Native', apiKey: 'test2', baseUrl: 'https://api.meta.ai/v1' },
    ], activeApiKeyId: 'relay' }
    const app: AppConfig = { activeMode: 'api', providers: { meta_muse: provider } }
    const live = async () => (await discoverModalityCatalog({ configSnapshot: app })).channels.find(c => c.channelId === 'meta_muse')?.supportsLiveVoice
    expect(inspectConfiguredModalityChannel('meta_muse', app)?.endpoint.protocol).toBe('openai_compatible_relay')
    expect(inspectConfiguredVoiceChannel('meta_muse', app)?.endpoint.supportsLiveVoice).toBe(false)
    expect(await live()).toBe(false)
    expect(toModalitySettingsSnapshotDto(app).voice?.channels.meta_muse?.supportsLiveVoice).toBe(false)
    expect(toModalitySettingsSnapshotDto(app).channels.meta_muse?.supportsImageEdit).toBe(false)
    provider.activeApiKeyId = 'native'
    expect(inspectConfiguredModalityChannel('meta_muse', app)?.endpoint.protocol).toBe('meta_official')
    expect(inspectConfiguredVoiceChannel('meta_muse', app)?.endpoint.supportsLiveVoice).toBe(true)
    expect(await live()).toBe(true)
    expect(toModalitySettingsSnapshotDto(app).voice?.channels.meta_muse?.supportsLiveVoice).toBe(true)
    expect(toModalitySettingsSnapshotDto(app).channels.meta_muse?.supportsImageEdit).toBe(true)
    provider.keyRotationMode = 'failover'
    expect(toModalitySettingsSnapshotDto(app).voice?.automaticAvailability?.live).toBe(true)
    expect(inspectConfiguredVoiceChannel('meta_muse', app)?.endpoint.supportsLiveVoice).toBe(true)
    expect(await live()).toBe(true)
  })

  it('round trips the Meta backend and only offers enabled reasoning models from its channel', async () => {
    const { prepareModalitySettingsUpdate, toModalitySettingsSnapshotDto } = await import('../../config/modality-settings')
    const { discoverModalityCatalog } = await import('./modality-model-discovery')
    const model = 'muse-spark-1.3'
    const app: AppConfig = { activeMode: 'api', providers: { meta_muse: { apiKey: 'fixture',
      modelAllowlistMode: 'explicit', modelAllowlist: [model, 'muse-video-2.0', 'muse-realtime-voice-1.0', 'muse-spark-1.3-contributor'] } } }
    const catalog = await discoverModalityCatalog({ configSnapshot: app })
    expect(catalog.channels.find(c => c.channelId === 'meta_muse')?.metaResponsesModels?.map(item => item.id)).toEqual([model])
    const live = { execution: 'meta_muse', metaResponsesModel: model, metaResponsesWebSearch: true }
    const settings = prepareModalitySettingsUpdate({ voice: { live } }, {}, {})
    expect(toModalitySettingsSnapshotDto({ ...app, ...settings }).voice?.live).toMatchObject(live)
    const reset = prepareModalitySettingsUpdate({ voice: { live: { metaResponsesModel: null } } }, settings, { ...settings })
    expect(reset.voiceSettings?.live).not.toHaveProperty('metaResponsesModel')
    expect(reset.voiceSettings?.live).not.toHaveProperty('metaResponsesWebSearch')
    for (const invalid of ['muse-image-2.0', 'muse-spark-1.3-contributor', 'gpt-4.1', 1]) {
      expect(() => prepareModalitySettingsUpdate({ voice: { live: { metaResponsesModel: invalid } } }, {}, {})).toThrow()
    }
  })

  it('keeps distinct audio and video live model selections on the configured provider', async () => {
    const { toModalitySettingsSnapshotDto } = await import('../../config/modality-settings')
    const settings: ApiProviderConfig = { apiKey: 'fixture', modelAllowlistMode: 'explicit', modelAllowlist: ['gpt-realtime-2.1-mini', 'gpt-live-3.1'] }
    const app: AppConfig = { activeMode: 'api', providers: { openai: settings },
      voiceSettings: { live: { execution: 'openai', openaiModel: 'gpt-realtime-2.1-mini', videoModel: 'gpt-live-3.1', speechEagerness: 'high' } } }
    expect(toModalitySettingsSnapshotDto(app).voice?.live).toMatchObject({
      openaiModel: 'gpt-realtime-2.1-mini', videoModel: 'gpt-live-3.1', speechEagerness: 'high',
    })
    const { prepareModalitySettingsUpdate } = await import('../../config/modality-settings')
    const reset = prepareModalitySettingsUpdate({ voice: { live: { speechEagerness: null } } }, app, { ...app })
    expect(reset.voiceSettings?.live).not.toHaveProperty('speechEagerness')
    expect(toModalitySettingsSnapshotDto({ ...app, ...reset }).voice?.live).not.toHaveProperty('speechEagerness')
    expect(() => prepareModalitySettingsUpdate({ voice: { live: { speechEagerness: 'auto' } } }, app, { ...app })).toThrow('invalid_speech_eagerness')
    expect(decideProviderModel('openai', settings, 'gpt-live-3.1', 'live').available).toBe(true)
  })

  it('reuses one read per channel for voice settings and resolves automatic media in the background', async () => {
    const { toModalitySettingsSnapshotDto } = await import('../../config/modality-settings')
    const { voiceDestination } = await import('../../extensions/background-modality-routing')
    const settings: ApiProviderConfig = { apiKey: 'fixture', modelPolicy: { selection: { preset: 'current' } } }
    const app: AppConfig = { activeMode: 'api', providers: { openai: settings } }
    const projectModels = vi.fn((_: string, _config: unknown, rows: ProviderCatalogModel[]) => rows)
    const catalog = new ProviderModelCatalogService({
      projectModels, fetchModels: async () => ['gpt-realtime-3-mini', 'gpt-realtime-3', 'gpt-transcribe'].map(id => model(id, { provider: 'openai' })),
    })
    cleanup.push(installProviderModelCatalogService(catalog))
    await catalog.read('openai', buildProviderModelSources('openai', settings), { force: true })
    projectModels.mockClear()
    expect(toModalitySettingsSnapshotDto(app).voice?.automaticAvailability).toEqual({ tts: true, stt: true, live: true })
    expect(projectModels).toHaveBeenCalledTimes(1)
    expect(voiceDestination(app, 'tts')).toMatchObject({ provider: 'openai', model: 'gpt-realtime-3-mini', reason: undefined })
    expect(voiceDestination(app, 'stt')).toMatchObject({ provider: 'openai', model: 'gpt-transcribe', reason: undefined })
    settings.modelPolicy!.manualOnly = ['gpt-realtime-3-mini']
    expect(toModalitySettingsSnapshotDto(app).voice?.automaticAvailability?.tts).toBe(false)
    expect(voiceDestination(app, 'tts').reason).toBeTruthy()
    expect(voiceDestination(app, 'tts', { provider: 'openai', modelId: 'gpt-realtime-3-mini' }).reason).toBeUndefined()
  })

  it('keeps reference-only rows out of a mixed subscription and separates per-key projection from discovery', async () => {
    const settings: ApiProviderConfig = {
      modelPolicy: { selection: { preset: 'current' } }, activeApiKeyId: 'A',
      apiKeys: ['A', 'B'].map(id => ({ id, name: id, enabled: true, apiKey: 'fixture-' + id })),
    }
    const catalog = install(async (provider, source) => [
      'gpt-6.2-sol', source.credentialIdentity === 'A' ? 'gpt-6.3-astra' : 'gpt-6-luna',
    ].map(id => model(id, { provider })))
    const read = () => catalog.snapshot('openai', buildProviderModelSources('openai', settings))
    const a = await catalog.read('openai', buildProviderModelSources('openai', settings), { force: true })
    expect(a.models.some(row => row.catalogSource === 'official_reference')).toBe(true)
    const frozen = { ...settings, modelAllowlistMode: 'explicit' as const, modelAllowlist: ['gpt-realtime-2.1'] }
    expect(decideProviderModel('openai', frozen, 'gpt-realtime-2.1', 'chat').reason).toBe('unsupported_capability')
    expect(decideProviderModel('openai', frozen, 'gpt-realtime-2.1', 'live').available).toBe(true)
    expect(a.enabledModelIds).toEqual(['gpt-6.2-sol', 'gpt-6.3-astra'])
    expect(a.models.find(row => row.id === 'gpt-6-luna')?.incompleteScope).toBe(true)
    expect(decideProviderModel('openai', settings, 'gpt-6.3-astra').automatic).toBe(true)
    settings.activeApiKeyId = 'B'
    expect(read().enabledModelIds).toEqual(['gpt-6-luna', 'gpt-6.2-sol'])
    expect(decideProviderModel('openai', { ...settings, modelAllowlistMode: 'explicit', modelAllowlist: ['gpt-6.3-astra'] },
      'gpt-6.3-astra').reason).toBe('credential_scope_mismatch')
    for (const mode of ['round_robin', 'failover'] as const) {
      settings.keyRotationMode = mode
      expect(read().enabledModelIds).toEqual(['gpt-6.2-sol'])
      expect(decideProviderModel('openai', { ...settings, modelAllowlistMode: 'explicit', modelAllowlist: ['gpt-6-luna'] },
        'gpt-6-luna').reason).toBe('credential_scope_mismatch')
    }
  })

  it('preserves an authorized dependency across refresh and restart, never reauthorizes a historical or excluded target', async () => {
    const old = 'gpt-6.3-astra', next = 'gpt-6.4-astra', ignored = 'gpt-6.2-astra'
    const settings: ApiProviderConfig = { apiKey: 'fixture', modelPolicy: { selection: { preset: 'current' } } }
    const sources = buildProviderModelSources('openai', settings)
    const folder = path.resolve('.tmp/test-artifacts')
    mkdirSync(folder, { recursive: true })
    const storage = new FileProviderModelCatalogStorage(mkdtempSync(path.join(folder, 'retained-')))
    let ids = [old, ignored]
    const make = () => new ProviderModelCatalogService({
      storage, fetchModels: async () => ids.map(id => model(id, { provider: 'openai' })),
      dependencies: () => [{ id: old, kinds: ['session', 'task', 'profile', 'plugin'] }, { id: ignored, kinds: ['profile'] }],
    })
    const catalog = make()
    const read = () => catalog.read('openai', sources, { force: true })
    expect((await read()).newModelIds).toEqual([])
    ids.push(next)
    expect(await read()).toMatchObject({ enabledModelIds: [old, next], newModelIds: [next], changes: { added: [next], removed: [] } })
    expect((await read()).newModelIds).toEqual([])
    const reopened = make()
    const snapshot = reopened.snapshot('openai', sources)
    expect(snapshot.enabledModelIds).toEqual([old, next])
    expect(snapshot.models.find(row => row.id === old)?.retainedBy).toContain('plugin')
    cleanup.push(installProviderModelCatalogService(reopened))
    expect(decideProviderModel('openai', settings, old).available).toBe(true)
    settings.modelPolicy!.selection!.excluded = [old]
    expect(decideProviderModel('openai', settings, old).reason).toBe('model_not_allowed')
    ids = [next]
    await reopened.read('openai', sources, { force: true })
    expect(reopened.snapshot('openai', sources).enabledModelIds).toEqual([next])
  })

  it('uses the same allowed voice for settings and connection without borrowing a chat or transcription model', async () => {
    const { discoverModalityCatalog } = await import('./modality-model-discovery')
    const { toModalitySettingsSnapshotDto } = await import('../../config/modality-settings')
    const settings: ApiProviderConfig = {
      apiKey: 'fixture', modelAllowlistMode: 'explicit', modelAllowlist: ['gpt-7-astra', 'gpt-live-transcribe', 'gpt-live-1.3'],
    }
    const app: AppConfig = { activeMode: 'api', providers: { openai: settings } }
    const catalog = install(async () => settings.modelAllowlist!.map(id => model(id, { provider: 'openai' })))
    await catalog.read('openai', buildProviderModelSources('openai', settings), { force: true })
    const targets = async () => (await discoverModalityCatalog({ configSnapshot: app })).channels
      .find(channel => channel.channelId === 'openai')?.automaticTargets
    expect((await targets())?.['gpt-realtime-2.1']).toBe('gpt-live-1.3')
    expect(automaticProviderModel('openai', settings, 'live', 'gpt-realtime-2.1')).toBe('gpt-live-1.3')
    expect(toModalitySettingsSnapshotDto(app).voice?.automaticAvailability?.live).toBe(true)
    settings.modelPolicy = { manualOnly: ['gpt-live-1.3'] }
    expect((await targets())?.['gpt-realtime-2.1']).toBeUndefined()
    expect(toModalitySettingsSnapshotDto(app).voice?.automaticAvailability?.live).toBe(false)
  })

  it('matches per-channel button eligibility to Realtime + companion ASR or an eligible native Live route', async () => {
    const { toModalitySettingsSnapshotDto } = await import('../../config/modality-settings')
    const { previewAutomaticModalityModels } = await import('./agent-model-routes')
    const settings: ApiProviderConfig = { apiKey: 'fixture', modelAllowlistMode: 'explicit' }
    const app: AppConfig = { activeMode: 'api', providers: { openai: settings, deepseek: { apiKey: 'deepseek' } } }
    const voice = () => toModalitySettingsSnapshotDto(app).voice!
    const preview = () => previewAutomaticModalityModels(app, {}, 'openai')
    settings.modelAllowlist = ['gpt-realtime-2.1-mini', 'gpt-live-1.2']
    expect(voice().automaticByChannel?.deepseek?.live).toBe(false)
    expect(voice().automaticByChannel?.openai?.live).toBe(true)
    expect(preview().live?.model).toBe('gpt-live-1.2')
    settings.modelPolicy = { manualOnly: ['gpt-live-1.2'] }
    expect(voice().automaticByChannel?.openai?.live).toBe(false)
    expect(preview().live).toBeUndefined()
    settings.modelAllowlist.push('gpt-live-transcribe')
    expect(voice().automaticByChannel?.openai?.live).toBe(true)
    expect(preview().live?.model).toBe('gpt-realtime-2.1-mini')
    expect(previewAutomaticModalityModels(app, { apiProvider: 'openai' }, 'deepseek').live).toBeUndefined()
  })

  it('keeps a retiring voice available for a pin without reselecting it as the automatic preset', async () => {
    const id = 'gpt-realtime-2.1'
    const settings: ApiProviderConfig = { apiKey: 'fixture', modelPolicy: { selection: { preset: 'current', pinned: [id] } } }
    const catalog = install(async () => [model(id, { provider: 'openai', shutdownDate: '2099-01-01' })])
    await catalog.read('openai', buildProviderModelSources('openai', settings), { force: true })
    const policy = { automatic: false, available: true }
    expect(decideProviderModel('openai', settings, id, 'live')).toMatchObject(policy)
    expect(readModelDirectory({ providers: { openai: settings } }).find(item => item.model === id)).toMatchObject(policy)
  })

  it('follows confirmed product lines for automatic executors and respects exclusions, pins and fixed lists', async () => {
    const settings: ApiProviderConfig = { apiKey: 'fixture', modelPolicy: { selection: { preset: 'current' } } }
    const catalog = install(async () => [
      model('gpt-realtime-2.1'), model('gpt-realtime-2.2'), model('gpt-realtime-2.2-mini'),
      model('gpt-live-1.3'), model('gpt-live-1.4-preview'), model('gpt-transcribe'),
      model('sonata', { productLine: 'gpt-realtime', modelVersion: '3', declaredOperations: { live: true } }),
      model('unrelated-99', { declaredOperations: { live: true } }),
      model('gpt-image-2.6-flare', { productLine: 'illustration', modelVersion: '2' }),
      model('new-painter', { productLine: 'illustration', modelVersion: '3', declaredOperations: { image: true } }),
    ])
    await catalog.read('openai', buildProviderModelSources('openai', settings), { force: true })
    const live = () => automaticProviderModel('openai', settings, 'live', 'gpt-realtime-2.1')
    expect(live()).toBe('sonata')
    expect(automaticProviderModel('openai', settings, 'live', 'gpt-live-1.2')).toBe('gpt-live-1.3')
    expect(automaticProviderModel('openai', settings, 'tts', 'gpt-realtime-2.1-mini')).toBe('gpt-realtime-2.2-mini')
    expect(automaticProviderModel('openai', settings, 'image', 'gpt-image-2.6-flare')).toBe('new-painter')
    settings.modelPolicy!.selection!.excluded = ['sonata']
    expect(live()).toBe('gpt-realtime-2.2')
    settings.modelPolicy!.selection!.excluded.push('gpt-realtime-2.2')
    expect(live()).toBe('gpt-realtime-2.1')
    expect(decideProviderModel('openai', settings, live(), 'live').automatic).toBe(true)
    settings.modelPolicy!.selection = { preset: 'current', pinned: ['gpt-realtime-2.1'] }
    settings.modelPolicy!.favorites = ['gpt-realtime-2.1']
    expect(live()).toBe('gpt-realtime-2.1')
    settings.modelPolicy!.favorites = []
    settings.modelAllowlistMode = 'explicit'
    settings.modelAllowlist = ['gpt-realtime-2.1']
    expect(live()).toBe('gpt-realtime-2.1')
  })

  it('recomputes subscriptions on refresh, keeps discovery separate and rechecks execution without fetching', async () => {
    const settings: ApiProviderConfig = {
      apiKey: 'fixture', defaultModel: 'gpt-6.1-sol',
      modelPolicy: parseModelPolicy({ selection: { preset: 'current', pinned: ['my-private'], excluded: ['gpt-6-luna'] } }),
    }
    let revision = 1
    const fetchModels = vi.fn(async () => [
      'gpt-6.1-sol', 'gpt-6-luna', 'gpt-6.2-astra', 'gpt-6.3-astra-healthcare', 'gpt-realtime-whisper',
      'gpt-realtime-translate', 'gpt-live-transcribe', 'gpt-realtime-2.1-mini', 'gpt-realtime-2.1',
      'gpt-image-2.6-flare', 'gpt-image-2.6-sunburst',
      ...(revision === 1 ? [] : ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-realtime-3', 'gpt-realtime-3-mini', 'gpt-image-2.7-flare']),
    ].map(id => model(id, { provider: 'openai', modelVersion: String(revision) })))
    const catalog = install(fetchModels)
    const app: AppConfig = { activeMode: 'api', providers: { openai: settings } }
    const read = () => catalog.read('openai', buildProviderModelSources('openai', settings), { force: true })
    const first = await read()
    expect(first.enabledModelIds).toEqual(expect.arrayContaining(['gpt-6.2-astra', 'my-private', 'gpt-6.1-sol',
      'gpt-realtime-2.1', 'gpt-realtime-2.1-mini', 'gpt-image-2.6-flare', 'gpt-image-2.6-sunburst']))
    for (const id of ['gpt-realtime-translate', 'gpt-realtime-whisper', 'gpt-live-transcribe']) {
      expect(first.models.find(row => row.id === id)?.capabilities).toEqual([])
      expect(first.enabledModelIds).not.toContain(id)
    }
    const fixed = () => readModelDirectory(app).find(item => item.model === settings.defaultModel)!
    const saved = fixed()
    revision++
    const next = await read()
    expect(next.dynamicSelection).toBe(true)
    expect(automaticProviderModel('openai', settings, 'live', 'gpt-realtime-2.1')).toBe('gpt-realtime-3')
    expect(automaticProviderModel('openai', settings, 'tts', 'gpt-realtime-2.1-mini')).toBe('gpt-realtime-3-mini')
    expect(automaticProviderModel('openai', settings, 'image', 'gpt-image-2.6-flare')).toBe('gpt-image-2.7-flare')
    expect(next.enabledModelIds).toEqual(expect.arrayContaining(['my-private', 'gpt-6.1-sol', 'gpt-6.2-sol', 'gpt-6.3-astra']))
    for (const id of ['gpt-6-luna', 'gpt-6.2-astra', 'gpt-6.3-astra-healthcare']) {
      expect(next.models.find(row => row.id === id)?.catalogDefaultEnabled).toBe(false)
      expect(readModelDirectory(app).some(row => row.model === id)).toBe(false)
      expect(resolveApiProviderConfig('openai', id, app)).toBeNull()
    }
    expect(fixed().identity).not.toBe(saved.identity)
    expect(fixed().targetId).toBe(saved.targetId)
    expect(decideProviderModel('openai', settings, 'arbitrary')).toMatchObject({ reason: 'model_not_allowed' })
    expect(decideProviderModel('openai', settings, 'gpt-6.3-astra').available).toBe(true)
    expect(rankedAutomaticModels(app, readModelDirectory(app).reverse())[0]?.model).toBe('gpt-6.1-sol')
    settings.modelPolicy!.selection!.excluded!.push('gpt-6.1-sol')
    expect(resolveApiProviderConfig('openai', 'gpt-6.1-sol', app)).toBeNull()
    expect(fetchModels).toHaveBeenCalledTimes(2)
  })

  it('keeps evidence per credential, matches common support and separates removal from a temporary 403', async () => {
    const settings: ApiProviderConfig = {
      baseUrl,
      keyRotationMode: 'round_robin',
      modelAllowlist: ['both', 'primary'],
      apiKeys: ['one', 'two'].map(id => ({ id, name: id, apiKey: 'secret-' + id, enabled: true })),
    }
    let denied = false, removed = false
    const fetchModels = vi.fn(async (_: string, source: { credentialIdentity?: string }) => {
      if (source.credentialIdentity === 'one') {
        if (denied) throw new Error('HTTP 403 secret-one')
        return [model('both', { inputModalities: ['text', 'image'], maxOutputTokens: 900 }), ...removed ? [] : [model('primary')]]
      }
      return [model('both', { inputModalities: ['text'], maxOutputTokens: 500 })]
    })
    const catalog = install(fetchModels)
    const read = () => catalog.read(provider, buildProviderModelSources(provider, settings), { force: true })
    const snapshot = await read()
    expect(snapshot.models[0].origins?.map(e => e.capabilities)).toEqual([['chat', 'vision'], ['chat']])
    expect(snapshot.models[0].maxOutputTokens).toBeUndefined()
    const pooled = readModelDirectory(config(settings))
    expect(pooled[0]).toMatchObject({ source: 'remote', capabilities: ['chat'], available: true })
    expect(pooled[1].reason).toBe('credential_scope_mismatch')
    const manual = { ...settings, activeApiKeyId: 'one', keyRotationMode: 'manual' as const }
    const fixed = readModelDirectory(config(manual))
    expect(fixed[0].capabilities).toContain('vision')
    expect(fixed[0].identity).not.toBe(pooled[0].identity)
    expect(fixed[1].available).toBe(true)
    expect(fetchModels).toHaveBeenCalledTimes(2)
    denied = true
    const stale = await read()
    expect(stale.status).toBe('stale')
    expect(stale.models[1].availability).toBe('stale')
    expect(JSON.stringify(stale)).not.toContain('secret-one')
    expect(readModelDirectory(config(manual))[1]).toMatchObject({ available: true, automatic: false })
    expect(decideProviderModel(provider, manual, 'primary')).toMatchObject({ available: true, automatic: false })
    denied = false
    removed = true
    expect((await read()).models[1].availability).toBe('removed')
    expect(readModelDirectory(config(manual))[1].reason).toBe('model_removed')
    expect(decideProviderModel(provider, manual, 'primary')).toMatchObject({ available: false, reason: 'model_removed' })
    expect(resolveApiProviderConfig(provider, 'primary', config(manual))).toBeNull()
    expect(decideProviderModel(provider, { ...manual, modelAllowlist: ['private'] }, 'private').available).toBe(true)
    removed = false
    await read()
    expect(readModelDirectory(config(manual))[1].available).toBe(true)
  })

  it('isolates a cold 403 without treating a lone denied login as an inactive subscription', async () => {
    const settings: ApiProviderConfig = {
      baseUrl,
      keyRotationMode: 'failover',
      modelAllowlist: ['both'],
      apiKeys: ['one', 'two'].map(id => ({ id, name: id, apiKey: 'secret-' + id })),
    }
    const catalog = install(async (_provider, source) => {
      if (source.credentialIdentity === 'one') throw new Error('HTTP 403')
      return [model('both', { capabilities: ['chat'] })]
    })
    const all = buildProviderModelSources(provider, settings)
    const snapshot = await catalog.read(provider, all, { force: true })
    expect(snapshot.status).toBe('stale')
    expect(excludedDiscoveryCredentials(provider, settings)).toEqual(['one'])
    expect(readModelDirectory(config(settings))[0].available).toBe(true)
    const single = { ...settings, apiKeys: settings.apiKeys?.slice(0, 1) }
    expect(excludedDiscoveryCredentials(provider, single)).toEqual([])
    expect(readModelDirectory(config(single))[0].available).toBe(true)
    expect(single.modelAllowlist).toEqual(['both'])
  })

  it('publishes native Ollama chat tags, keeps the compatible catalog separate and treats cloud aliases as manual remote targets', async () => {
    const settings: ApiProviderConfig = {
      baseUrl, localRuntime: { engine: 'ollama', startup: 'connect' },
      modelPolicy: { hidden: ['small:latest'], autoInclude: { families: ['lab-'] } },
    }
    const files = [
      { name: 'small:latest' }, { name: 'nomic-embed-text:latest' },
      { name: 'alias:7b', remote_host: 'https://private.invalid', remote_model: 'larger-model' },
      { name: 'large:cloud' },
    ]
    const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (String(url) === baseUrl.replace('/v1', '/api/tags')) return Response.json({ models: files })
      if (String(url) === baseUrl + '/models') return Response.json({ data: [{ id: 'compatible-model' }] })
      return new Response(null, { status: 404 })
    })
    cleanup.push(() => send.mockRestore())
    const fetcher = new ModelFetcher({ maintainedCatalog: null })
    const folder = path.resolve('.tmp/test-artifacts')
    mkdirSync(folder, { recursive: true })
    const disk = new FileProviderModelCatalogStorage(mkdtempSync(path.join(folder, 'ollama-catalog-')))
    const create = () => new ProviderModelCatalogService({
      fetchModels: (name, input) => fetcher.fetchProviderCatalog(name, input),
      projectModels: (name, input, rows) => fetcher.projectProviderCatalog(name, input, rows),
      storage: disk,
    })
    const catalog = create()
    cleanup.push(installProviderModelCatalogService(catalog))
    const sources = buildProviderModelSources(provider, settings)
    const compatible = buildProviderModelSources(provider, { baseUrl, localRuntime: { engine: 'compatible', startup: 'connect' } })
    expect((await catalog.read(provider, compatible, { force: true })).enabledModelIds).toEqual([])
    expect(catalog.snapshot(provider, sources).models).toEqual([])
    const first = await catalog.read(provider, sources, { force: true })
    expect(first.defaultModelIds).toEqual(['small:latest', 'alias:7b', 'large:cloud'])
    expect(first.enabledModelIds).toEqual(first.defaultModelIds)
    expect(JSON.stringify(first)).not.toContain('private.invalid')
    expect(readModelDirectory(config(settings))).toMatchObject([
      { model: 'small:latest', source: 'local', visible: false },
      { model: 'alias:7b', source: 'remote', visible: true, automatic: false },
      { model: 'large:cloud', source: 'remote', visible: true, automatic: false },
    ])
    expect(inspectAuxiliaryTarget(config(settings), { provider, modelId: 'alias:7b' }, true).reason).toBe('local_only')
    files.push({ name: 'downloaded:latest' })
    const updated = await catalog.read(provider, sources, { force: true })
    expect(updated.enabledModelIds).toContain('downloaded:latest')
    expect(updated.models.find(row => row.id === 'downloaded:latest')?.catalogDefaultEnabled).toBe(true)
    const manual = { ...settings, modelAllowlistMode: 'explicit' as const, modelAllowlist: ['downloaded:latest'] }
    expect(readModelDirectory(config(manual)).map(row => row.model)).toEqual(['downloaded:latest'])
    expect(readModelDirectory(config({ ...manual, modelAllowlist: [] }))).toEqual([])
    expect(readModelDirectory(config({ ...settings, modelPolicy: { hidden: [] } }))[0]?.visible).toBe(true)
    const restored = create()
    expect(restored.snapshot(provider, compatible).models.map(row => row.id)).toEqual(['compatible-model'])
    const cached = restored.snapshot(provider, sources)
    expect(cached.models.find(row => row.id === 'alias:7b')?.ollamaCloud).toBe(true)
    expect(cached.enabledModelIds).toEqual(updated.enabledModelIds)
    expect(send).toHaveBeenCalledTimes(3)
  })

  it('rechecks native tags after downloads complete while an older forced inventory is in flight', async () => {
    const settings: ApiProviderConfig = { baseUrl, localRuntime: { engine: 'ollama', startup: 'connect' } }
    const sources = buildProviderModelSources(provider, settings)
    let finish!: () => void
    const transfer = new Promise<void>(resolve => { finish = resolve })
    const fetchModels = vi.fn(async () => [model('downloaded:latest')]).mockImplementationOnce(async () => {
      await transfer
      return []
    })
    const catalog = install(fetchModels)
    const refresh = () => catalog.read(provider, sources, { force: true })
    const first = refresh()
    await vi.waitFor(() => expect(fetchModels).toHaveBeenCalledTimes(1))
    const completions = [refresh(), refresh()]
    finish()
    for (const snapshot of await Promise.all([first, ...completions])) {
      expect(snapshot.enabledModelIds).toEqual(['downloaded:latest'])
    }
    expect(fetchModels).toHaveBeenCalledTimes(2)
  })

  it('keeps implicit rules out of restore defaults and never opts an explicit empty set in', async () => {
    const policy = parseModelPolicy({ autoInclude: { capabilities: ['vision'], families: ['story-'], versions: ['r2'] } })
    const settings = { defaultModel: 'saved', baseUrl, modelPolicy: policy }
    const catalog = install(async () => [
      model('art', { outputModalities: ['image'] }),
      model('visual', { inputModalities: ['image'] }),
      model('Story-a'),
      model('versioned', { modelVersion: 'r2' }),
      model('other'),
      model('editable', { inputModalities: ['image'], outputModalities: ['image'] }),
    ])
    const snapshot = await catalog.read(provider, buildProviderModelSources(provider, settings), { force: true })
    expect(snapshot.defaultModelIds).toEqual(['saved'])
    expect(snapshot.enabledModelIds).toEqual(['visual', 'Story-a', 'versioned', 'saved'])
    expect(snapshot.newModelIds).toEqual([])
    expect(snapshot.models[0].capabilities).toEqual(['image'])
    expect(snapshot.models[5].capabilities).toEqual(expect.arrayContaining(['image', 'image-edit']))
    const empty = config({ ...settings, modelAllowlist: [], modelAllowlistMode: 'explicit' })
    expect(readModelDirectory(empty).some(row => row.available)).toBe(false)
    expect(resolveApiProviderConfig(provider, 'saved', empty)).toBeNull()
    const restored = config({ ...settings, modelPolicy: {} })
    expect(readModelDirectory(restored).filter(row => row.available).map(row => row.model)).toEqual(['saved'])
  })

  it('separates hidden fixed targets, manual-only selection, model tier and request budget', () => {
    const settings = {
      baseUrl,
      modelAllowlist: ['x', 'y'],
      maxTokens: 500,
      modelPolicy: parseModelPolicy({
        favorites: ['y'],
        manualOnly: ['y'],
        hidden: ['x'],
        maxTokensByModel: { y: 800 },
      }),
    }
    const app = {
      ...config(settings),
      auxiliaryRouting: parseAuxiliarySettings({ groups: [], tasks: {}, modelTiers: { fast: { provider, modelId: 'y' } } }),
    }
    expect(readModelDirectory(app)).toMatchObject([
      { model: 'y', available: true, automatic: false, visible: true },
      { model: 'x', available: true, visible: false },
    ])
    expect(resolveModelTier(app, 'fast')).toEqual({ provider, model: 'y' })
    expect(resolveModelTier(app, 'deep')).toBeUndefined()
    expect(resolveApiProviderConfig(provider, 'x', app)?.maxTokens).toBe(500)
    expect(resolveApiProviderConfig(provider, 'y', app)?.maxTokens).toBe(800)
    expect(resolveApiProviderConfig(provider, 'y', app, undefined, { maxOutputTokens: 150 })?.maxTokens).toBe(150)
    settings.modelPolicy.disabled = true
    expect(resolveModelTier(app, 'fast')).toBeUndefined()
    expect(resolveApiProviderConfig(provider, 'y', app)).toBeNull()
    settings.modelPolicy.disabled = false
    expect(resolveModelTier(app, 'fast')?.model).toBe('y')
    expect(resolveApiProviderConfig(provider, 'z', app)).toBeNull()
    expect(decideModel({ modelAllowlistUnavailable: true }, 'x').available).toBe(false)
    for (const input of [{ maxTokensByModel: { x: 0 } }, { hidden: [false] }, { autoInclude: { capabilities: ['invented'] } }]) {
      expect(() => parseModelPolicy(input)).toThrow()
    }
  })

  it('prevents loopback escape on redirect and rechecks revocation before an SDK retry', async () => {
    let attempts = 0, other = 0, disabled = false
    const second = await listen(createServer((_req, res) => { other++; res.end() }))
    const first = await listen(createServer((_req, res) => { attempts++; res.writeHead(307, { location: second }); res.end() }))
    const send = modelRequestFetch({ baseUrl: first, modelPolicyIssue: () => disabled ? 'channel_disabled' : undefined }, fetch)
    await expect(send(first)).rejects.toThrow()
    await expect(send(second)).rejects.toThrow('local_endpoint_changed')
    disabled = true
    await expect(send(first)).rejects.toThrow('channel_disabled')
    expect([attempts, other]).toEqual([1, 0])
  })

  describe('auxiliary routing settings and safe admission', () => {
    const a = { provider: 'channel-a', modelId: 'm' }
    const b = { provider: 'channel-b', modelId: 'm' }
    const c = { provider: 'channel-b', modelId: 'other' }
    const group = { id: 'id', name: 'Group', targets: [a, b, c] }
    const base = {
      groups: [group],
      default: { mode: 'group', groupId: 'id', localOnly: true, thinkingTier: 'mid' },
      tasks: {
        dream: { mode: 'inherit', thinkingTier: 'low', localOnly: false },
        research: { mode: 'original' },
        compaction: { mode: 'inherit' },
        prediction: { mode: 'inherit' },
      },
    }
    const local = 'http://127.0.0.1:1234/v1'
    const remote = 'https://remote.example/v1'

    it('isolates corrupt and future capability rows without losing them on unrelated edits', () => {
      const binding = { capability: 'text.extract', installationId: 'i', taskId: 'dream' }
      const routes = [{ ...binding, mode: 'model', target: false }, { capability: 'future', keep: 1 }, null]
      const settings = storedAuxiliarySettings({ ...base, routes })
      expect(capabilityPlan(settings, binding).reason).toBe('disabled')
      expect(capabilityPlan(settings, { ...binding, taskId: 'other' }).targets[0]).toMatchObject(a)
      expect(auxiliaryPlan({ auxiliaryRouting: { ...base, routes } }, 'dream')?.targets).toHaveLength(3)
      expect(preserveCapabilityRows(routes, settings.routes!)).toEqual(routes)
      expect(() => parseAuxiliarySettings({ ...base, routes })).toThrow()
    })

    it('retains explicit precedence and endpoint-qualified order, never treating a deleted group as implicit', () => {
      expect(auxiliaryPlan({}, 'dream')).toBeUndefined()
      const settings = parseAuxiliarySettings(base)
      expect(settings.tasks.discovery).toEqual({ mode: 'inherit' })
      expect(resolveAuxiliaryPlan(settings, 'discovery')).toEqual({
        localOnly: true, targets: group.targets.map(target => ({ ...target, thinkingTier: 'mid' })),
      })
      expect(resolveAuxiliaryPlan(parseAuxiliarySettings(), 'discovery')).toBeUndefined()
      expect(resolveAuxiliaryPlan(settings, 'research')).toBeUndefined()
      expect(resolveAuxiliaryPlan(settings, 'dream')).toEqual({
        localOnly: true, targets: group.targets.map(target => ({ ...target, thinkingTier: 'low' })),
      })
      for (const task of ['compaction', 'prediction'] as const) {
        expect(resolveAuxiliaryPlan(settings, task)).toEqual({ localOnly: true, targets: [a] })
      }
      settings.groups = []
      expect(resolveAuxiliaryPlan(settings, 'dream')?.targets).toEqual([])
      settings.default = { mode: 'original' }
      settings.tasks.dream.localOnly = true
      expect(resolveAuxiliaryPlan(settings, 'dream')).toEqual({ localOnly: true, targets: [] })
    })

    it('resolves live tier assignments and never bypasses an inherited stop or local restriction', () => {
      const task = { capability: 'text.extract', installationId: 'reader', taskId: 'summary' }
      const settings = parseAuxiliarySettings({ groups: [], tasks: {}, modelTiers: { fast: a },
        routes: [{ ...task, mode: 'tier', tier: 'fast' }, { capability: 'text.extract', mode: 'inherit', localOnly: true }] })
      expect(capabilityPlan(settings, task)).toMatchObject({ localOnly: true, source: 'task', targets: [a] })
      settings.modelTiers = {}
      expect(capabilityPlan(settings, task, a)).toMatchObject({ reason: 'missing_model', targets: [] })
      settings.modelTiers = { fast: a }
      settings.routes!.push({ capability: 'text.extract', installationId: 'reader', mode: 'off' })
      expect(capabilityPlan(settings, task).reason).toBe('disabled')
      expect(() => parseAuxiliarySettings({ groups: [], tasks: {}, routes: [{ ...task, mode: 'tier', tier: 'unknown' }] })).toThrow()
      expect(() => parseAuxiliarySettings({ groups: [], tasks: {}, routes: [{ capability: 'video.generate', mode: 'tier', tier: 'fast' }] })).toThrow()
    })

    it('rejects duplicates, nested references, malformed flags and CLI-only targets', () => {
      for (const groups of [[group, group], [{ ...group, targets: [a, a] }], [{ ...group, targets: [{ groupId: 'id' }] }]]) {
        expect(() => parseAuxiliarySettings({ ...base, groups })).toThrow()
      }
      expect(() => parseAuxiliarySettings({ ...base, default: { mode: 'model', target: a, localOnly: 'false' } })).toThrow()
      expect(() => parseAuxiliarySettings({ ...base, tasks: { discovery: { mode: 'model', target: a, thinkingTier: 'invalid' } } })).toThrow()
      expect(inspectAuxiliaryTarget({ providers: {} }, { provider: 'codex', modelId: 'cli' }, false).reason).toBe('missing_model')
    })

    it('checks active and rotating key endpoints, even when the channel itself is loopback', () => {
      const apiKeys = [
        { id: 'local', name: 'local', apiKey: 'x', baseUrl: local },
        { id: 'remote', name: 'remote', apiKey: 'y', baseUrl: remote },
      ]
      const entry = { baseUrl: local, defaultModel: 'm', apiKeys, activeApiKeyId: 'local' }
      const appConfig = { providers: { [a.provider]: entry } }
      expect(auxiliaryModels(appConfig)[0].local).toBe(false)
      expect(inspectAuxiliaryTarget(appConfig, a, true).reason).toBe('local_only')
      Object.assign(entry, { localRuntime: { engine: 'compatible', startup: 'connect' } })
      expect(auxiliaryModels(appConfig)[0].local).toBe(true)
      expect(inspectAuxiliaryTarget({ providers: { [a.provider]: { ...entry, keyRotationMode: 'failover' } } }, a, true).reason).toBe('local_only')
      entry.activeApiKeyId = 'remote'
      expect(inspectAuxiliaryTarget(appConfig, a, true).reason).toBe('local_only')
      expect(inspectAuxiliaryTarget(appConfig, a, false).reason).toBeUndefined()
    })

    it('ignores unconfigured stock anthropic sonnet placeholders while preserving configured fallbacks and explicit routes', () => {
      expect(originalPluginTarget({ providers: {} })).toBeUndefined()

      const deepseekOnly = {
        providers: {
          deepseek: {
            apiKeys: [{ id: 'k1', name: 'DeepSeek', apiKey: 'sk-test', enabled: true }],
            modelAllowlistMode: 'explicit' as const,
            modelAllowlist: ['deepseek-chat'],
          },
        },
      }
      expect(originalPluginTarget(deepseekOnly)).toEqual({ provider: 'deepseek', modelId: 'deepseek-chat' })
      expect(extensionModelRoute({ sessionKey: 's', inputText: 'hi' }, { activeMode: 'api', ...deepseekOnly })).toMatchObject({
        apiProvider: 'deepseek',
        model: 'deepseek-chat',
      })

      const withOfficialAnthropic = {
        providers: {
          ...deepseekOnly.providers,
          anthropic: {
            apiKeys: [{ id: 'k2', name: 'Anthropic', apiKey: 'sk-ant', enabled: true }],
            modelAllowlistMode: 'explicit' as const,
            modelAllowlist: ['claude-sonnet-4-6'],
          },
        },
      }
      expect(originalPluginTarget(withOfficialAnthropic)).not.toEqual({ provider: 'anthropic', modelId: 'sonnet' })

      expect(originalPluginTarget({
        providers: {
          anthropic: {
            apiKeys: [{ id: 'k3', name: 'Relay', apiKey: 'sk-relay', enabled: true, baseUrl: remote }],
            defaultModel: 'sonnet',
          },
        },
      })).toEqual({ provider: 'anthropic', modelId: 'sonnet' })
    })

    it('blocks late remote selection and does not bypass a held identity under another channel name', () => {
      const key: ProviderConfig = createTestProviderConfig({ provider: 'local', apiKey: 'key', baseUrl: local, localRuntime: { engine: 'compatible', startup: 'connect' } })
      const choose = vi.fn((exclude: readonly string[]) => exclude.includes('alias') ? null
        : { config: { ...key, provider: 'alias' }, credentialId: 'alias', reason: 'fixed' as const })
      const holds = new Map<string, number>()
      const first = guardAuxiliaryProvider({ ...key, credentialRouting: { select: choose } }, true, () => true, holds)
      first.credentialRouting!.onFailure!(key, withProviderRequestFailure(
        { type: 'error', message: 'wait', retryAfterMs: 20000 }, { status: 429, retryAfterMs: 20000 }))
      const second = guardAuxiliaryProvider({ ...key, provider: 'alias', credentialRouting: { select: choose } }, true, () => true, holds)
      expect(second.credentialRouting!.select([])).toBeNull()
      expect(second.credentialRouting!.unavailable!().retryAt).toBeGreaterThan(Date.now())
      choose.mockReturnValue({ config: { ...key, baseUrl: remote }, credentialId: 'elsewhere', reason: 'fixed' })
      expect(guardAuxiliaryProvider({ ...key, credentialRouting: { select: choose } }, true, () => true).credentialRouting!.select([])).toBeNull()
      expect(() => guardAuxiliaryProvider(key, true, () => false)).toThrow('auxiliary_route_revoked')

      // Ollama localRuntime stays on openai-chat-completions (so send-time isCloudModel runs) regardless of openaiProtocol,
      // and compatible local runtimes mark *-cloud / *:cloud models as remote & non-automatic.
      expect(resolveDirectModelProtocol({
        provider: 'api_local_ollama',
        baseUrl: local,
        model: 'gpt-5-local',
        openaiProtocol: 'responses',
        localRuntime: { engine: 'ollama' },
      })).toBe('openai-chat-completions')

      const compatibleCloudDir = readModelDirectory({
        providers: {
          api_compat_local: {
            baseUrl: local,
            localRuntime: { engine: 'compatible', startup: 'connect' },
            keyless: true,
            modelAllowlistMode: 'explicit',
            modelAllowlist: ['qwen3:8b', 'deepseek-v3.1:671b-cloud'],
          },
        },
      } as unknown as AppConfig, 'api_compat_local')
      expect(compatibleCloudDir.find(row => row.model === 'qwen3:8b')).toMatchObject({ source: 'local' })
      expect(compatibleCloudDir.find(row => row.model === 'deepseek-v3.1:671b-cloud')).toMatchObject({
        source: 'remote',
        automatic: false,
      })
    })
  })
})
